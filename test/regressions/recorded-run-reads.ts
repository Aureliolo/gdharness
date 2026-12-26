import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTimesOf } from '../../src/process-children.js';
import { writeProfileFile } from '../../src/profile-files.js';
import { runRecordPath, writeRunRecord } from '../../src/run-record.js';
import { transcriptNote } from '../../src/server/run-output.js';
import type { SpawnSyncReturns } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { jsonOf } from '../support/regression/other-project-editor.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export async function testAPickedUpRunKeepsItsProfile(): Promise<void> {
  const gone: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert.ok(gone.pid > 0, 'the fixture needs a process that has been and gone');
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-picked-up-profile-'));
  const project = join(runtimeDir, 'project');
  try {
    mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
    mkdirSync(project);
    const startedAt = Date.now() - 60_000;
    const transcript = join(runtimeDir, 'runs', `run-${startedAt}.log`);
    writeFileSync(transcript, 'a profiled run\n');
    const profile = join(runtimeDir, 'runs', `run-${startedAt}.profile.json`);
    writeProfileFile(profile, {
      connected: true,
      startedAt,
      lastFrameAt: startedAt + 2000,
      frames: 40,
      complete: false,
      unreadable: 0,
      functions: {
        'res://main.gd::12::Main.each_frame': { calls: 40, selfSeconds: 0.004, totalSeconds: 0.004 },
      },
    });
    const had = process.env['GDHARNESS_RUNTIME_DIR'];
    process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
    try {
      writeRunRecord({
        pid: gone.pid,
        transcript,
        startedAt,
        startedBy: startedAt,
        projectPath: project,
        profile,
        arguments: ['--path', project],
        command: join(runtimeDir, 'godot.exe'),
        exitCode: 0,
        endedAt: startedAt + 2500,
      });
    } finally {
      if (had === undefined) {
        delete process.env['GDHARNESS_RUNTIME_DIR'];
      } else {
        process.env['GDHARNESS_RUNTIME_DIR'] = had;
      }
    }
    await withStdioServer(
      async (call) => {
        const answered = jsonOf(await call('editor_run', { op: 'profile' }), 'editor_run profile');
        const shown = JSON.stringify(answered);
        assert.deepEqual(
          [
            get(answered, 'running'),
            get(answered, 'frames'),
            asArray(get(answered, 'functions')).map((one) => [get(one, 'function'), get(one, 'calls')]),
          ],
          [false, 40, [['Main.each_frame', 40]]],
          `the profile the note named: ${shown}`,
        );
        assert.match(
          String(get(answered, 'note')),
          /These are the 40 frames that arrived, summed, without the engine's own totals, which it sends only when the profiler is switched off\. The run's project is no longer at its path, so whether it had the gdharness runtime addon, .* cannot be read\./,
          shown,
        );
        assert.match(
          await call('editor_run', { op: 'profile', callersOf: 'each_frame' }),
          /^callersOf reads the project's scripts, and the run's project at .* has no project\.godot any more\./,
        );
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    );
  } finally {
    sweep(runtimeDir);
  }
}

export async function testARecordedEndingIsReadBack(): Promise<void> {
  const ended: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert.ok(ended.pid > 0, 'the fixture needs a process that has been and gone');
  const endings = [
    { recorded: { exitSignal: 'SIGKILL' }, exitCode: null, exitSignal: 'SIGKILL', said: /sent it SIGKILL/ },
    { recorded: { exitCode: 3 }, exitCode: 3, exitSignal: undefined, said: /stopped on its own/ },
  ];
  const startedAt = Date.now() - 3 * 60 * 60 * 1000;
  const endedAt = startedAt + 20_000;
  for (const ending of endings) {
    const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-recorded-ending-'));
    try {
      const runs = join(runtimeDir, 'runs');
      mkdirSync(runs, { recursive: true });
      const transcript = join(runs, 'run-1.log');
      writeFileSync(transcript, 'row 1: 42 wins\n');
      writeFileSync(
        runRecordPath(join(runtimeDir, 'project'), runtimeDir),
        JSON.stringify({
          pid: ended.pid,
          transcript,
          startedAt,
          startedBy: startedAt,
          projectPath: join(runtimeDir, 'project'),
          arguments: ['--headless', '--path', join(runtimeDir, 'project')],
          command: process.execPath,
          ...ending.recorded,
          endedAt,
        }),
        'utf8',
      );
      await withStdioServer(
        async (call) => {
          const output: unknown = jsonOf(await call('editor_output', { limit: 200 }), 'editor_output');
          assert.deepEqual(
            [get(output, 'startedAt'), get(output, 'endedAt'), get(output, 'elapsedMs')],
            [new Date(startedAt).toISOString(), new Date(endedAt).toISOString(), 20_000],
            `how long it ran, not how long ago it began: ${JSON.stringify(output)}`,
          );
          const run = get(jsonOf(await call('editor_status', {}), 'editor_status'), 'game', 'run');
          assert.deepEqual(
            [get(run, 'pid'), get(run, 'adopted'), get(run, 'startedAt'), get(run, 'endedAt')],
            [ended.pid, true, new Date(startedAt).toISOString(), new Date(endedAt).toISOString()],
            `the status says when the run it names began and ended: ${JSON.stringify(run)}`,
          );
          assert.equal(get(output, 'running'), false, JSON.stringify(output));
          assert.equal(get(output, 'exitCode'), ending.exitCode, JSON.stringify(output));
          assert.equal(get(output, 'exitSignal'), ending.exitSignal, JSON.stringify(output));
          assert.equal(
            get(output, 'endedUnwatched'),
            undefined,
            `its ending was recorded: ${JSON.stringify(output)}`,
          );
          assert.match(text(get(output, 'note')), ending.said, JSON.stringify(output));
        },
        { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: join(runtimeDir, 'project') },
      );
    } finally {
      sweep(runtimeDir);
    }
  }
}

export async function testARestartBeingLookedForIsWaitedFor(): Promise<void> {
  const ended: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert.ok(ended.pid > 0, 'the fixture needs a process that has been and gone');
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-restart-sought-'));
  const project = join(runtimeDir, 'project');
  const successor = spawnHidden(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)', '--', '--path', project],
    {
      stdio: 'ignore',
    },
  );
  try {
    const pid = successor.pid ?? 0;
    assert.ok(pid > 0, 'the stand-in successor should have started');
    const began = (await startTimesOf([pid])).get(pid);
    assert.ok(began !== undefined, 'the platform should date the stand-in successor');
    const runs = join(runtimeDir, 'runs');
    mkdirSync(runs, { recursive: true });
    const transcript = join(runs, 'run-1.log');
    writeFileSync(transcript, 'the first process restarts\n');
    const startedAt = Date.now() - 10_000;
    const note = {
      pid: ended.pid,
      transcript,
      startedAt,
      startedBy: startedAt,
      projectPath: project,
      arguments: ['--headless', '--path', project],
      command: process.execPath,
    };
    const where = runRecordPath(project, runtimeDir);
    const exitedAt = Date.now();
    writeFileSync(where, JSON.stringify({ ...note, endingAt: exitedAt }), 'utf8');
    await withStdioServer(
      async (call) => {
        const answered = delay(3_000).then(() => {
          writeFileSync(
            where,
            JSON.stringify({
              ...note,
              pid,
              startedBy: began,
              restartedFrom: [{ pid: ended.pid, exitCode: 0, endedAt: exitedAt }],
            }),
            'utf8',
          );
        });
        const output: unknown = jsonOf(await call('editor_output', {}), 'editor_output');
        await answered;
        assert.equal(
          get(output, 'running'),
          true,
          `waited for the keeper's answer: ${JSON.stringify(output)}`,
        );
        assert.equal(get(output, 'pid'), pid, JSON.stringify(output));
        assert.equal(get(output, 'endedUnwatched'), undefined, JSON.stringify(output));
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    );
  } finally {
    successor.kill();
    sweep(runtimeDir);
  }
}

export async function testAnExitTheKeeperIsStillWritingIsWaitedFor(): Promise<void> {
  const ended: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert.ok(ended.pid > 0, 'the fixture needs a process that has been and gone');
  const goneKeeper: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], {
    encoding: 'utf8',
  });
  const keeper = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exit-written-'));
  try {
    for (const [keeperPid, writtenAfter] of [
      [keeper.pid ?? 0, 4_000],
      [goneKeeper.pid, null],
    ] as const) {
      const project = join(runtimeDir, `project-${String(keeperPid)}`);
      const runs = join(runtimeDir, 'runs');
      mkdirSync(runs, { recursive: true });
      const transcript = join(runs, `run-${String(keeperPid)}.log`);
      writeFileSync(transcript, 'the game quits\n');
      const startedAt = Date.now() - 10_000;
      const note = {
        pid: ended.pid,
        transcript,
        startedAt,
        startedBy: startedAt,
        projectPath: project,
        keeperPid,
        arguments: ['--headless', '--path', project],
        command: process.execPath,
      };
      const where = runRecordPath(project, runtimeDir);
      writeFileSync(where, JSON.stringify(note), 'utf8');
      await withStdioServer(
        async (call) => {
          const written =
            writtenAfter === null
              ? Promise.resolve()
              : delay(writtenAfter).then(() => {
                  writeFileSync(where, JSON.stringify({ ...note, exitCode: 3, endedAt: Date.now() }), 'utf8');
                });
          const asked = Date.now();
          const output: unknown = jsonOf(await call('editor_output', {}), 'editor_output');
          const took = Date.now() - asked;
          await written;
          if (writtenAfter === null) {
            assert.deepEqual(
              [get(output, 'running'), get(output, 'exitCode'), get(output, 'endedUnwatched')],
              [false, null, true],
              `a keeper that has gone writes nothing, and the run is settled: ${JSON.stringify(output)}`,
            );
            assert.ok(took < 10_000, `without waiting the twenty seconds out: ${String(took)}ms`);
          } else {
            assert.deepEqual(
              [get(output, 'running'), get(output, 'exitCode'), get(output, 'endedUnwatched')],
              [false, 3, undefined],
              `the exit the live keeper wrote late: ${JSON.stringify(output)}`,
            );
          }
        },
        { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
      );
    }
  } finally {
    keeper.kill();
    sweep(runtimeDir);
  }
}

export async function testARunEndedUnwatchedIsStillReadable(): Promise<void> {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-unwatched-'));
  try {
    const runs = join(runtimeDir, 'runs');
    mkdirSync(runs, { recursive: true });
    const transcript = join(runs, 'run-1.log');
    writeFileSync(
      transcript,
      'row 1: 42 wins\nERROR: the bench fell over\n   at: res://bench.gd:12\nrow 2: 17 wins\n',
    );

    const ended: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], {
      encoding: 'utf8',
    });
    assert.ok(ended.pid > 0, 'the fixture needs a process that has been and gone');

    writeFileSync(
      runRecordPath(join(runtimeDir, 'project'), runtimeDir),
      JSON.stringify({
        pid: ended.pid,
        transcript,
        startedAt: Date.now() - 60_000,
        startedBy: Date.now() - 60_000,
        projectPath: join(runtimeDir, 'project'),
        arguments: ['--headless', '--path', join(runtimeDir, 'project')],
        command: process.execPath,
      }),
      'utf8',
    );

    await withStdioServer(
      async (call) => {
        const answered = await call('editor_output', { limit: 200 });
        assert.doesNotMatch(
          answered,
          /No game/,
          `a run the server did not start is still a run it can answer about: ${answered}`,
        );
        const output: unknown = jsonOf(answered, 'editor_output');
        assert.equal(get(output, 'running'), false, JSON.stringify(output));
        assert.equal(get(output, 'endedUnwatched'), true, JSON.stringify(output));
        assert.deepEqual(
          [typeof get(output, 'startedAt'), get(output, 'endedAt'), get(output, 'elapsedMs')],
          ['string', undefined, undefined],
          `a run whose end nobody saw has no length: ${JSON.stringify(output)}`,
        );
        assert.equal(
          get(output, 'exitCode'),
          null,
          `nobody was waiting on it, so there is no code to report: ${JSON.stringify(output)}`,
        );
        assert.match(
          text(get(output, 'note')),
          /^This run was started by another server, the one this server replaced, and it ended with nothing here waiting on it/,
          `saying whose run it was: ${text(get(output, 'note'))}`,
        );
        assert.equal(get(output, 'errors'), 1, JSON.stringify(output));
        assert.equal(
          get(output, 'transcript'),
          transcript,
          `the file holding the whole run is named, since the entries are capped and it is not: ${JSON.stringify(output)}`,
        );

        const capped: unknown = JSON.parse(await call('editor_output', { limit: 1 }));
        assert.ok(asNumber(get(capped, 'omitted')) > 0, JSON.stringify(capped));
        assert.match(
          text(get(capped, 'note')),
          /Everything this run printed is in .*run-1\.log, uncapped and complete, since the run is over\./,
          `a capped answer points at the uncapped file, whole now the run is over: ${JSON.stringify(capped)}`,
        );
        assert.match(
          transcriptNote('run-2.log', true),
          /^Everything this run has printed is in run-2\.log, uncapped and still being written\. Read it for output, not for whether the run is alive/,
          'while the run goes on, the file is still being written and is no reading of whether it is alive',
        );

        const printed = asArray(get(output, 'entries')).map((entry) => text(get(entry, 'text')));
        assert.ok(
          printed.some((line) => line.includes('row 1: 42 wins')),
          `every row it printed is still readable:\n${JSON.stringify(output, null, 2)}`,
        );
        assert.ok(
          printed.some((line) => line.includes('row 2: 17 wins')),
          `including the ones after the error:\n${JSON.stringify(output, null, 2)}`,
        );
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: join(runtimeDir, 'project') },
    );

    await withStdioServer(
      async (call) => {
        const said = await call('editor_output', { limit: 200 });
        assert.match(
          said,
          /No game of this server's is running/,
          'a server with no project of its own owns no run it merely found',
        );
        assert.match(said, /is recorded on this machine/, `the run that is there is named: ${said}`);
        assert.match(said, /without GDHARNESS_PROJECT/, `and why it is not this server's: ${said}`);
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir },
    );

    await withStdioServer(
      async (call) => {
        const said = await call('editor_output', { limit: 200 });
        assert.match(
          said,
          /No game of this server's is running/,
          'a run recorded against another project is not this server’s to report',
        );
        assert.match(said, /this server serves .*elsewhere/, `naming what it does serve: ${said}`);
        const refused = await call('editor_run', { op: 'stop' });
        assert.match(refused, /not this server's to answer for or to end/, refused);
        assert.match(refused, /No editor is connected/, `the reason it cannot see one: ${refused}`);
        assert.match(
          refused,
          /editor_status says whether one is on its way/,
          `and what to read to know when it can: ${refused}`,
        );
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: join(runtimeDir, 'elsewhere') },
    );
  } finally {
    sweep(runtimeDir);
  }
}
