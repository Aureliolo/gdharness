import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { alive } from '../../src/alive.js';
import { SLOT_COUNT_VARIABLE } from '../../src/engine-slots.js';
import { startTimesOf } from '../../src/process-children.js';
import {
  clearRunRecord,
  couldStillBeTheRecordedRun,
  judgeRun,
  readRunRecord,
  readWindowsCommandLine,
  runningAs,
  runRecordPath,
  whyNotStillTheRecordedRun,
  whyNotTheRun,
  writeLatestRun,
  writeRunRecord,
} from '../../src/run-record.js';
import { RUNTIME_PROTOCOL } from '../../src/runtime-client.js';
import { writeProfileFile } from '../../src/script-profile.js';
import { transcriptNote } from '../../src/server/run-output.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess, SpawnSyncReturns } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { asArray, asNumber, asObject, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { jsonOf, killTheTree } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay, isAlive } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { slotCountForEngines } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

/**
 * A pid is not an identity, and the one thing here that kills asks for an identity.
 * The OS hands a pid out again once it is free, so a stale record could name a stranger's process.
 * Driven against a real process, because a mocked asking would pass on all three platforms.
 */
export async function testAPidIsNotAnIdentity(): Promise<void> {
  const stillTheRecordedRun = async (
    record: Parameters<typeof whyNotStillTheRecordedRun>[0],
  ): Promise<boolean> => (await whyNotStillTheRecordedRun(record)) === null;
  const marker = join(tmpdir(), `gdharness-identity-${process.pid}`);
  // Something that stays up with the engine's path and the project on its command line, as a real run
  // has. The long spelling of the eval flag, because `-e` makes a stand-in count as an editor.
  const held = spawnHidden(process.execPath, ['--eval', 'setTimeout(() => {}, 120_000)', marker], {
    stdio: 'ignore',
  });
  const pid = held.pid ?? 0;
  assert.ok(pid > 0, 'the fixture needs a process to ask about');
  const record = {
    pid,
    transcript: join(tmpdir(), 'none.log'),
    startedAt: Date.now(),
    startedBy: Date.now(),
    projectPath: marker,
    arguments: [marker],
    command: process.execPath,
  };
  try {
    // A pid exists when spawn returns it, but the OS may not answer about it yet on a loaded Windows
    // runner. Waited for, and the failure says the platform never answered.
    const until = Date.now() + 10_000;
    while ((await runningAs(pid)) === null && Date.now() < until) {
      await delay(100);
    }
    assert.ok(
      (await runningAs(pid)) !== null,
      `this platform never answered about pid ${pid}, so nothing below is askable`,
    );

    // And answered when it started, the part of identity a recycled number cannot carry. Asserted here
    // because the judging cases hand the start time in and would pass on a platform that never gives one.
    const began = (await runningAs(pid))?.startedAt;
    assert.ok(
      began !== undefined && Date.now() - began >= 0 && Date.now() - began < 120_000,
      `this platform should say when pid ${pid} started; it said ${String(began)}`,
    );

    // macOS's ps prints lstart in the caller's locale, which Date.parse cannot read. Russian, because
    // no month of it is spelt as in English.
    const locale = { all: process.env['LC_ALL'], lang: process.env['LANG'] };
    process.env['LC_ALL'] = 'ru_RU.UTF-8';
    process.env['LANG'] = 'ru_RU.UTF-8';
    try {
      assert.equal(
        (await runningAs(pid))?.startedAt,
        began,
        'and says it the same way under a locale whose dates are not in English',
      );
    } finally {
      for (const [name, value] of [
        ['LC_ALL', locale.all],
        ['LANG', locale.lang],
      ] as const) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }

    assert.equal(
      await stillTheRecordedRun(record),
      true,
      'the process the record describes is the one running',
    );
    assert.equal(
      await couldStillBeTheRecordedRun(record),
      true,
      'and it is one to go on calling running, which is the weaker question',
    );
    assert.equal(
      await stillTheRecordedRun({ ...record, command: join('nowhere', 'godot.exe') }),
      false,
      'a pid running something else is not this run, however alive it is',
    );
    // Only where the whole command line can be read: a Windows process this server cannot open is named
    // by tasklist alone, and CI runners exist where the interpreter does not answer.
    if ((await runningAs(pid))?.kind === 'commandLine') {
      assert.equal(
        await stillTheRecordedRun({ ...record, projectPath: join(tmpdir(), 'another-project') }),
        false,
        'nor is the same engine on another project, which shares this record directory',
      );
    }
    assert.equal(
      await stillTheRecordedRun({ ...record, pid: 999_999_999 }),
      false,
      'and a pid nobody holds is nothing to signal',
    );

    // Every answer the OS can give, judged apart from asking it. The image case once confirmed a record
    // naming a project against an answer carrying none.
    const answers = { image: { kind: 'image', text: basename(process.execPath) } } as const;
    const elsewhere = { ...record, projectPath: join(tmpdir(), 'another-project') };
    assert.equal(
      judgeRun(elsewhere, answers.image, 'confirmed'),
      false,
      'an executable name is not a confirmation of which project it was started for',
    );
    assert.equal(
      judgeRun(elsewhere, answers.image, 'possible'),
      true,
      'and picking a run back up asks the weaker question, so a bench stays running',
    );
    assert.equal(
      judgeRun(elsewhere, null, 'possible'),
      false,
      'and an operating system that will not answer is never a yes',
    );
  } finally {
    held.kill();
    await new Promise((done) => {
      held.once('exit', done);
    });
  }

  assert.equal(await stillTheRecordedRun(record), false, 'a run that has ended is not still the run');
}

/**
 * A command line PowerShell did not give in time is asked for again, with longer.
 * The first question can spend its budget on the interpreter starting, so the stop had the
 * executable's name alone and refused its own game. The asker is handed in to make it a case.
 */
export async function testACommandLineNotGivenInTimeIsAskedAgain(): Promise<void> {
  const answer = '1790690400000\nGodot.exe --path C:/game res://main.tscn';
  const budgets: number[] = [];
  const slowThenAnswering = (_script: string, withinMs: number): Promise<string> => {
    budgets.push(withinMs);
    return budgets.length === 1
      ? Promise.reject(new Error(`PowerShell did not answer within ${withinMs}ms`))
      : Promise.resolve(answer);
  };
  assert.deepEqual(
    await readWindowsCommandLine(4242, slowThenAnswering),
    { answer },
    'a question that ran out of time is asked again and its answer taken',
  );
  assert.ok(
    budgets.length === 2 && (budgets[1] ?? 0) > (budgets[0] ?? 0),
    `the second with longer, since the first showed the machine is slow: ${budgets.join(', ')}`,
  );

  const never = (_script: string, withinMs: number): Promise<string> =>
    Promise.reject(new Error(`PowerShell did not answer within ${withinMs}ms`));
  assert.deepEqual(
    await readWindowsCommandLine(4242, never),
    { unread: 'PowerShell did not answer within 45000ms' },
    'and when neither answers, why is kept for the refusal to say',
  );

  let asked = 0;
  const empty = (): Promise<string> => {
    asked += 1;
    return Promise.resolve('');
  };
  assert.deepEqual(await readWindowsCommandLine(4242, empty), {
    unread: 'Windows gave no command line for it',
  });
  assert.equal(asked, 1, 'an empty answer is Windows answering, so it is not asked again');
}

/**
 * The editor holding a project is not a run of that project, however exactly the record fits it.
 * An editor carries the same binary and `--path`, and a restart frees a pid seconds before an
 * editor opens, so a recycled pid lands on one. Judged against command-line strings, not a spawned editor.
 */
export function testTheEditorHoldingAProjectIsNotARunOfIt(): void {
  const project = join(tmpdir(), 'gdharness-editor-vs-run');
  const engine = join(tmpdir(), 'engines', 'Godot_v4.5-stable_win64.exe');
  // One moment for both: read twice, a millisecond could fall between them.
  const now = Date.now();
  const record = {
    pid: 4242,
    transcript: join(tmpdir(), 'none.log'),
    startedAt: now,
    startedBy: now,
    projectPath: project,
    arguments: ['--path', project],
    command: engine,
  };
  const asked = (line: string): { kind: 'commandLine'; text: string } => ({
    kind: 'commandLine',
    text: line,
  });

  // The positive first, from the same record, so an instrument that judges nothing is caught.
  assert.equal(
    judgeRun(record, asked(`${engine} --path ${project} res://main.tscn`), 'confirmed'),
    true,
    'a game of this project under this record is the run, which is what makes the refusals below mean anything',
  );

  for (const flag of ['-e', '--editor']) {
    assert.equal(
      judgeRun(
        record,
        asked(`${engine} ${flag} --path ${project} --lsp-port 6005 --dap-port 6006`),
        'confirmed',
      ),
      false,
      `an editor of the same project (${flag}) is not the run, so nothing may be signalled at its pid`,
    );
    assert.equal(
      judgeRun(record, asked(`${engine} ${flag} --path ${project}`), 'possible'),
      false,
      `nor is it a run to be picked back up and reported as the game (${flag})`,
    );
  }

  // A worker engine of the same project, where a recycled number more often lands: same executable and
  // `--path`, no `-e`. It has no start at the run's moment, and the gap is at least the run's length.
  const worker = `${engine} --headless --log-file user://slices/slice-7.log --path ${project} res://bench.tscn`;
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 600_000 }, 'confirmed'),
    false,
    'a worker engine that started ten minutes into this run is not this run, so nothing may be signalled at it',
  );
  // The same process as the run it is, so the assertion above is not satisfied by a check that
  // refuses everything.
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 200 }, 'confirmed'),
    true,
    'and a process that started when this run did is still the run, whatever else it carries',
  );
  // The weaker question too: a process that began after the record cannot be the run it describes,
  // so a worker holding a recycled number must not be adopted.
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 600_000 }, 'possible'),
    false,
    'nor is it a run to be picked back up and reported as still going',
  );
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 200 }, 'possible'),
    true,
    'while the run itself is still one to pick back up',
  );
  // The short run, which a generous window misses: the gap a recycle leaves is the run's whole length.
  assert.equal(
    judgeRun(record, { ...asked(worker), startedAt: record.startedAt + 30_000 }, 'confirmed'),
    false,
    'a worker that took the number half a minute in is not a five-second run, so nothing may be signalled at it',
  );
  assert.equal(
    judgeRun(record, asked(worker), 'confirmed'),
    true,
    'and a platform that gives no start time is no worse off than before it was asked',
  );

  // A slow launch. startedAt is when the start was asked for, and a windowed run on Windows goes
  // through a helper compiled on first use, so the engine can begin more than the window after it.
  // The process's own start is held against the moment the pid came back.
  const slow = { ...record, startedBy: record.startedAt + 14_000 };
  const launchedLate = { ...asked(worker), startedAt: record.startedAt + 13_500 };
  assert.equal(
    judgeRun(record, launchedLate, 'confirmed'),
    false,
    'measured from the ask alone, an engine a slow launch started late reads as another process',
  );
  assert.equal(
    judgeRun(slow, launchedLate, 'confirmed'),
    true,
    'and measured from when its pid came back it is the run, so its own stop ends it',
  );
  assert.equal(
    judgeRun(slow, { ...asked(worker), startedAt: slow.startedBy + 30_000 }, 'confirmed'),
    false,
    'while a process that took the number after the run is still not the run',
  );
  assert.match(
    whyNotTheRun(record, launchedLate, 'confirmed') ?? '',
    /^that process started 14 seconds after the run had$/,
    'and a refusal on the start says that is the property that disagreed',
  );

  // A refusal on an executable-only answer says why the command line was missing.
  assert.match(
    whyNotTheRun(
      record,
      { kind: 'image', text: engine, unread: 'PowerShell did not answer within 15000ms' },
      'confirmed',
    ) ?? '',
    /named only its executable and not its command line \(PowerShell did not answer within 15000ms\)/,
    'the refusal carries why the command line was not read',
  );

  // The flag as a whole word: a project whose directory spells one is still a project.
  const named = join(tmpdir(), 'gdharness--editor-demo');
  assert.equal(
    judgeRun(
      { ...record, projectPath: named, arguments: ['--path', named] },
      asked(`${engine} --path ${named} res://main.tscn`),
      'confirmed',
    ),
    true,
    'a project named for the flag is not an editor, and its game is still endable',
  );
}

/**
 * A successor adopts the run its project's servers started last, not the newest note it can find.
 * A worktree's run left a note naming the project, and a later stop removes only the project's own
 * note, so the older worktree note must not be named as the run.
 */
export async function testTheRunAdoptedIsTheLatestStarted(): Promise<void> {
  const ended = (): number => {
    const gone: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], {
      encoding: 'utf8',
    });
    assert.ok(gone.pid > 0, 'the fixture needs processes that have been and gone');
    return gone.pid;
  };
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-latest-run-'));
  const project = join(runtimeDir, 'game-b');
  const worktree = join(runtimeDir, 'game-b-next');
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
  try {
    mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
    const morning = Date.now() - 10 * 60 * 60 * 1000;
    const afternoon = Date.now() - 60 * 60 * 1000;
    const transcript = join(runtimeDir, 'runs', 'run-1.log');
    writeFileSync(transcript, 'the worktree run\n');
    const worktreeRun = ended();
    const command = join(runtimeDir, 'godot.exe');
    writeRunRecord({
      pid: worktreeRun,
      transcript,
      startedAt: morning,
      startedBy: morning,
      projectPath: worktree,
      servedBy: project,
      arguments: ['--path', worktree],
      command,
    });
    const stopped = ended();
    writeLatestRun(project, { projectPath: project, pid: stopped, startedAt: afternoon });
    const env = { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project };
    const runOf = async (call: (name: string, args: Record<string, unknown>) => Promise<string>) =>
      get(jsonOf(await call('editor_status', {}), 'editor_status'), 'game', 'run');

    await withStdioServer(async (call) => {
      assert.equal(
        await runOf(call),
        null,
        'the run started last was stopped and its note taken away, so there is no run to name',
      );
    }, env);

    const ownTranscript = join(runtimeDir, 'runs', 'run-2.log');
    writeFileSync(ownTranscript, 'the run of its own\n');
    writeRunRecord({
      pid: stopped,
      transcript: ownTranscript,
      startedAt: afternoon,
      startedBy: afternoon,
      projectPath: project,
      arguments: ['--path', project],
      command,
    });
    await withStdioServer(async (call) => {
      const run = await runOf(call);
      assert.deepEqual(
        [get(run, 'pid'), get(run, 'startedAt')],
        [stopped, new Date(afternoon).toISOString()],
        `the run started last is the one named: ${JSON.stringify(run)}`,
      );
    }, env);

    // A server that could not write down a latest run still adopts the newest note.
    clearRunRecord(project);
    rmSync(join(runtimeDir, 'runs'), { recursive: true, force: true });
    mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
    writeFileSync(transcript, 'the worktree run\n');
    writeRunRecord({
      pid: worktreeRun,
      transcript,
      startedAt: morning,
      startedBy: morning,
      projectPath: worktree,
      servedBy: project,
      arguments: ['--path', worktree],
      command,
    });
    await withStdioServer(async (call) => {
      assert.equal(
        get(await runOf(call), 'pid'),
        worktreeRun,
        'with nothing written down, the newest note is the run',
      );
    }, env);
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    sweep(runtimeDir);
  }
}

/**
 * A server answers for the games it started and for those of a server that has gone, never for a
 * game another live server started. Each call is refused with the folder of the server that holds it.
 */
export async function testAServerLeavesAnotherLiveServersGameAlone(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-live-server-'));
  const project = join(root, 'project');
  const runtimeDir = join(root, 'runtime');
  mkdirSync(project);
  mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Live server"\n',
  );
  const standIn = (): ChildProcess =>
    spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const game = standIn();
  const otherServer = standIn();
  const pid = game.pid ?? 0;
  assert.ok(pid > 0 && (otherServer.pid ?? 0) > 0, 'the fixture needs two stand-in processes');
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
  try {
    writeFileSync(
      join(runtimeDir, `runtime-${pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid,
        port: 51_997,
        address: '127.0.0.1',
        project: { name: 'Stand-in', path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );
    const transcript = join(runtimeDir, 'runs', 'run-1.log');
    writeFileSync(transcript, "the other server's game\n");
    const startedAt = Date.now() - 5_000;
    writeRunRecord({
      pid,
      transcript,
      startedAt,
      startedBy: startedAt,
      projectPath: project,
      servedBy: project,
      serverPid: otherServer.pid ?? 0,
      arguments: ['--path', project],
      command: process.execPath,
    });
    await withStdioServer(
      async (call) => {
        const calls: [string, Record<string, unknown>][] = [
          ['editor_run', { op: 'stop', pid }],
          ['editor_run', { op: 'stop' }],
          ['editor_run', { op: 'wait', timeoutMs: 500 }],
          ['editor_run', { op: 'profile' }],
          ['editor_output', { op: 'run' }],
          ['runtime_inspect', { op: 'tree' }],
          ['runtime_inspect', { op: 'tree', pid }],
        ];
        for (const [name, args] of calls) {
          const said = await call(name, args);
          assert.ok(
            said.includes(
              `The game with pid ${pid} was started by the server of ${project}, which is running`,
            ) && said.includes(`Make this call in the session serving ${project}`),
            `${name} ${JSON.stringify(args)} is refused with the folder of the server holding the game: ${said}`,
          );
        }
        const status = jsonOf(await call('editor_status', {}), 'editor_status');
        assert.equal(get(status, 'game', 'run'), null, 'the game is not held here');
        assert.ok(isAlive(pid), 'no call ended it');
        assert.equal(readRunRecord(project)?.pid, pid, 'and none took its note away');
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    );
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    game.kill();
    otherServer.kill();
    sweep(root);
  }
}

/**
 * A game another live server started and that has ended names nothing, though its server runs on.
 * Windows hands its pid to a later game, which must not be refused as the other server's.
 */
export async function testAnEndedGameOfAnotherLiveServerHoldsNothing(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ended-other-'));
  const project = join(root, 'project');
  const runtimeDir = join(root, 'runtime');
  mkdirSync(project);
  mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Ended game"\n',
  );
  const standIn = (): ChildProcess =>
    spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const reused = standIn();
  const otherServer = standIn();
  const pid = reused.pid ?? 0;
  assert.ok(pid > 0 && (otherServer.pid ?? 0) > 0, 'the fixture needs two stand-in processes');
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
  try {
    const transcript = join(runtimeDir, 'runs', 'run-1.log');
    writeFileSync(transcript, "the other server's game, long over\n");
    const startedAt = Date.now() - 60_000;
    writeRunRecord({
      pid,
      transcript,
      startedAt,
      startedBy: startedAt,
      projectPath: join(root, 'elsewhere'),
      servedBy: join(root, 'elsewhere'),
      serverPid: otherServer.pid ?? 0,
      arguments: ['--path', join(root, 'elsewhere')],
      command: process.execPath,
      exitCode: 0,
      endedAt: startedAt + 30_000,
    });
    await withStdioServer(
      async (call) => {
        for (const [name, args] of [
          ['editor_run', { op: 'stop', pid }],
          ['runtime_inspect', { op: 'tree', pid }],
        ] as const) {
          const said = await call(name, args);
          assert.ok(
            !said.includes('was started by the server of'),
            `${name} ${JSON.stringify(args)} is not refused as the other server's game: ${said}`,
          );
        }
        assert.ok(isAlive(pid), 'no call ended the process');
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    );
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    reused.kill();
    otherServer.kill();
    sweep(root);
  }
}

/**
 * A run noted as started by a gone server is taken over by the next server of its folder, and one
 * noted as started by a running server is not read at all.
 */
export async function testAGoneServersRunIsTakenOverAndALiveOnesIsNot(): Promise<void> {
  const gone = (): number => {
    const done: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], {
      encoding: 'utf8',
    });
    assert.ok(done.pid > 0, 'the fixture needs processes that have been and gone');
    return done.pid;
  };
  const live = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gone-server-'));
  const project = join(root, 'project');
  const had = process.env['GDHARNESS_RUNTIME_DIR'];
  try {
    mkdirSync(project);
    const answers: [string, number | undefined][] = [
      ['gone', gone()],
      ['live', live.pid],
      ['unnamed', undefined],
    ];
    const run = gone();
    const seen: Record<string, unknown> = {};
    for (const [label, serverPid] of answers) {
      const runtimeDir = join(root, `runtime-${label}`);
      mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
      const transcript = join(runtimeDir, 'runs', 'run-1.log');
      writeFileSync(transcript, 'a run\n');
      const startedAt = Date.now() - 60_000;
      process.env['GDHARNESS_RUNTIME_DIR'] = runtimeDir;
      writeRunRecord({
        pid: run,
        transcript,
        startedAt,
        startedBy: startedAt,
        projectPath: project,
        servedBy: project,
        ...(serverPid === undefined ? {} : { serverPid }),
        arguments: ['--path', project],
        command: join(root, 'godot.exe'),
        exitCode: 0,
        endedAt: startedAt + 2_000,
      });
      await withStdioServer(
        async (call) => {
          seen[label] = get(jsonOf(await call('editor_status', {}), 'editor_status'), 'game', 'run');
        },
        { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
      );
    }
    assert.equal(
      get(seen['gone'], 'pid'),
      run,
      `the run of a server that has gone is taken over: ${JSON.stringify(seen['gone'])}`,
    );
    assert.equal(get(seen['gone'], 'adopted'), true, 'and said to be taken over');
    assert.equal(
      get(seen['unnamed'], 'pid'),
      run,
      'a note naming no server is read as one whose server has gone',
    );
    assert.equal(seen['live'], null, 'the run of a server that is running is not held here');
  } finally {
    if (had === undefined) {
      delete process.env['GDHARNESS_RUNTIME_DIR'];
    } else {
      process.env['GDHARNESS_RUNTIME_DIR'] = had;
    }
    live.kill();
    sweep(root);
  }
}

/**
 * The pid argument picks among the games this server holds. A second server's start is refused while
 * the first runs a game in the same place, and takes the game over once the first has gone.
 */
export async function testASecondServerOfAFolderLeavesTheFirstsGameAndTakesItOnceItIsGone(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('second server of a folder regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-second-server-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-second-server-runtime-'));
  const env = {
    GODOT_PATH: godotPath,
    GDHARNESS_RUNTIME_DIR: runtime,
    GDHARNESS_PROJECT: project,
    [SLOT_COUNT_VARIABLE]: slotCountForEngines(2),
  };
  const first = new ServerProcess({ env });
  const second = new ServerProcess({ env });
  const met = new MetProcesses();
  const run = async (
    server: ServerProcess,
    args: Record<string, unknown>,
  ): ReturnType<ServerProcess['request']> =>
    await server.request('tools/call', { name: 'editor_run', arguments: args }, ENGINE_CALL_TIMEOUT_MS);
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Second server"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    await first.initialize('regression-test');
    await second.initialize('regression-test');
    const started = await run(first, {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    const game = asNumber(get(parseTextContent(started), 'runtime', 'pid'));
    await met.meet(game);

    const refusedStart = textOf(await run(second, { projectPath: project, op: 'start', headless: true }));
    assert.match(
      refusedStart ?? '',
      new RegExp(`The game with pid ${game} was started by the server of .*, which is running`),
      `a start over a live server's game is refused: ${refusedStart}`,
    );
    for (const args of [{ op: 'stop', pid: game }, { op: 'stop' }]) {
      const refused = textOf(await run(second, args));
      assert.match(refused ?? '', /was started by the server of/, `${JSON.stringify(args)}: ${refused}`);
    }
    assert.ok(isAlive(game), 'the first server keeps its game');

    const firstPid = first.child.pid;
    assert.ok(firstPid !== undefined, 'the server should have a pid');
    await killTheTree(firstPid);
    await delay(1_000);
    assert.ok(isAlive(game), 'a game outlives its server');
    const taken = parseTextContent(await run(second, { op: 'stop' }));
    assert.deepEqual(
      [get(taken, 'stopped'), get(taken, 'endedPid')],
      [true, game],
      `the next server of the folder takes the game over: ${JSON.stringify(taken)}`,
    );
    assert.equal(await met.gone(game, 10_000), true, `pid ${game} should be gone`);
  } finally {
    await met.end();
    await first.stop().catch(() => undefined);
    await second.stop();
    sweep(project);
    sweep(runtime);
  }
}

/**
 * A profiled run picked up from its note keeps its profile, since a stop takes the note away.
 */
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
        // No project.godot, as after a removed git worktree: the profile is still answered and what only
        // the project could say is said as unknown.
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

/**
 * The ending another server wrote into the note is the one this server answers with, code or signal.
 */
export async function testARecordedEndingIsReadBack(): Promise<void> {
  const ended: SpawnSyncReturns<string> = spawnSyncHidden(process.execPath, ['-e', ''], { encoding: 'utf8' });
  assert.ok(ended.pid > 0, 'the fixture needs a process that has been and gone');
  const endings = [
    { recorded: { exitSignal: 'SIGKILL' }, exitCode: null, exitSignal: 'SIGKILL', said: /sent it SIGKILL/ },
    { recorded: { exitCode: 3 }, exitCode: 3, exitSignal: undefined, said: /stopped on its own/ },
  ];
  // Hours before this server starts: the run stays named after it is over, so the answer must say
  // when, and elapsedMs must not be counted to now.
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

/**
 * A run whose keeper is still looking for the process its game restarted into is waited for.
 * The keeper writes `endingAt` at exit and may take fifteen seconds to list processes on a loaded
 * Windows machine, so the run is not settled in the two seconds an exit takes to be written.
 */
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

/**
 * A run whose keeper is alive and has not yet written the exit is waited for. One whose keeper has
 * gone is settled after the two seconds an exit takes to be written.
 * A Windows keeper hears of the exit only after the desktop helper's PowerShell has gone.
 */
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

/**
 * A run whose server went away is answered with what it printed, not with "No game is running".
 * Asserted from the disk side with no engine: a fresh server reads the note and the transcript.
 * A run that ended with nobody waiting has no exit code, and saying so beats reporting a zero.
 */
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

    // A process that has certainly ended, so the number names nothing when the server reads it.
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
        // Nobody saw it end, so how long it ran is left out rather than counted to now.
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

        // When the cap drops something, the answer says where the rest is, since every engine start rotates
        // the engine's own log away.
        const capped: unknown = JSON.parse(await call('editor_output', { limit: 1 }));
        assert.ok(asNumber(get(capped, 'omitted')) > 0, JSON.stringify(capped));
        // Over, so the file is whole, and the note must not say the transcript is still being written.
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

    // A server that cannot name a project does not claim this one either: read as "any record is mine"
    // it would adopt and end another project's bench. The note says whose the run is.
    await withStdioServer(
      async (call) => {
        const said = await call('editor_output', { limit: 200 });
        assert.match(
          said,
          /No game of this server's is running/,
          'a server with no project of its own owns no run it merely found',
        );
        // And says which of the two it is: "No game is running" is true about this server and false about
        // the machine.
        assert.match(said, /is recorded on this machine/, `the run that is there is named: ${said}`);
        assert.match(said, /without GDHARNESS_PROJECT/, `and why it is not this server's: ${said}`);
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir },
    );

    // The note is per machine, not per project, so a server serving something else must not answer about
    // this run.
    await withStdioServer(
      async (call) => {
        const said = await call('editor_output', { limit: 200 });
        assert.match(
          said,
          /No game of this server's is running/,
          'a run recorded against another project is not this server’s to report',
        );
        assert.match(said, /this server serves .*elsewhere/, `naming what it does serve: ${said}`);
        // Ending it is the half that matters. Without a projectPath, because the refusal comes from whose
        // the recorded run is, not from what the caller said.
        const refused = await call('editor_run', { op: 'stop' });
        assert.match(refused, /not this server's to answer for or to end/, refused);
        // A game the editor is playing is reached by asking the editor, so with none connected a live run
        // is invisible here. The addon takes up to half a minute to dial back in after a reconnect.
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

/**
 * A live run belonging to somewhere else is still printing after a start that is not its own.
 * A dead pid is refused by every guard, so only a live foreign run proves the ownership guard.
 * Alive is judged by what the bench writes, not by `alive()`, which would answer about itself.
 */
export async function testAForeignRunSurvivesAStart(): Promise<void> {
  const theirs = await benchThroughAStart('theirs');
  assert.doesNotMatch(
    theirs.answer,
    /endedPreviousRun/,
    `a start of this server's own project ends no run of anybody else's: ${theirs.answer}`,
  );
  assert.ok(
    theirs.keptPrinting,
    `a bench recorded against another project should still be printing (exit code ${String(theirs.exitCode)}, stderr: ${theirs.said || 'nothing'})`,
  );
  assert.equal(theirs.exitCode, null, 'and should not have been signalled');

  // The same instrument against a run this server owns, so the assertions above are not satisfied by
  // a start that ends nothing at all.
  const ours = await benchThroughAStart('mine');
  assert.match(ours.answer, /endedPreviousRun/, `a start does end this server's own run: ${ours.answer}`);
  assert.equal(ours.keptPrinting, false, 'and the bench standing in for it stops printing');
}

/**
 * A live bench recorded as belonging to `owner`, put through one `editor_run start` of `mine`.
 * Alive is judged by what the bench writes, since a pid can be a corpse not yet buried.
 */
async function benchThroughAStart(
  owner: 'mine' | 'theirs',
): Promise<{ answer: string; keptPrinting: boolean; exitCode: number | null; said: string }> {
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-foreign-runtime-'));
  const mine = join(runtimeDir, 'mine');
  const ticks = join(runtimeDir, 'bench.log');
  mkdirSync(join(runtimeDir, 'runs'), { recursive: true });
  mkdirSync(mine, { recursive: true });
  mkdirSync(join(runtimeDir, 'theirs'), { recursive: true });
  // A runnable project: a start refused for want of a main scene never reaches the block that ends
  // the recorded run.
  writeFileSync(
    join(mine, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Mine"\n' +
      'run/main_scene="res://main.tscn"\n',
  );
  writeFileSync(join(mine, 'main.gd'), 'extends Node\n');
  writeFileSync(
    join(mine, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );

  // It prints as it goes, the only witness to being alive. The recorded project is on its command
  // line so the identity check does not disown it.
  const recorded = join(runtimeDir, owner);
  const benchErrors = join(runtimeDir, 'bench.err');
  const bench = spawnHidden(
    process.execPath,
    [
      // The long spelling of the eval flag, since `-e` would get it disowned as an editor.
      '--eval',
      // A write refused while the file is read or scanned is skipped, since a throw from a timer ends the
      // bench and reads like a kill.
      "const {appendFileSync}=require('node:fs');" +
        `setInterval(() => { try { appendFileSync(${JSON.stringify(ticks)}, 'tick\\n'); } catch {} }, 25);`,
      recorded,
    ],
    { stdio: ['ignore', 'ignore', openSync(benchErrors, 'w')] },
  );
  const benchPid = bench.pid;
  assert.ok(benchPid !== undefined, 'the fixture needs a live process to stand in for the bench');
  // The real start time: the identity check reads the gap between a note and its process, so a
  // backdated note would be disowned for the wrong reason.
  const startedAt = Date.now();

  try {
    writeFileSync(
      runRecordPath(recorded, runtimeDir),
      JSON.stringify({
        pid: benchPid,
        command: process.execPath,
        transcript: join(runtimeDir, 'recorded-run.log'),
        startedAt,
        startedBy: startedAt,
        projectPath: recorded,
        arguments: ['--headless', '--path', recorded],
      }),
      'utf8',
    );

    let lastSize = 0;
    const printed = (): number => {
      try {
        lastSize = statSync(ticks).size;
      } catch {
        // Not written yet, or held by the bench's own write.
      }
      return lastSize;
    };
    // Waited for, since a bench that has not yet written would read as dead.
    for (let waited = 0; printed() === 0 && waited < 2000; waited += 25) await delay(25);
    assert.ok(printed() > 0, 'the bench should be printing before anything is asked of the server');

    let answer = '';
    await withStdioServer(
      async (call) => {
        answer = await call('editor_run', { op: 'start', projectPath: mine, headless: true });
      },
      { GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: mine, GODOT_PATH: standInEngine() },
    );

    // Waited up to three seconds for one more line: a descheduled bench prints within that and a killed
    // one never does.
    const afterwards = printed();
    for (let waited = 0; printed() <= afterwards && waited < 3000; waited += 25) await delay(25);
    const keptPrinting = printed() > afterwards;
    return {
      answer,
      keptPrinting,
      exitCode: bench.exitCode,
      said: existsSync(benchErrors) ? readFileSync(benchErrors, 'utf8') : '',
    };
  } finally {
    bench.kill('SIGKILL');
    sweep(runtimeDir);
  }
}

/**
 * The run keeps going when the server that started it is killed, and the next one picks it up.
 */
export async function testARunOutlivesItsServer(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('run-outlives-server regression skipped (Godot not found)');
    return;
  }

  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-outlives-runtime-'));
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-outlives-'));
  // The project is named, as every configured server names it, since picking a run up claims whose it is.
  const env = {
    GODOT_PATH: godotPath,
    GDHARNESS_RUNTIME_DIR: runtimeDir,
    GDHARNESS_PROJECT: projectDir,
  };
  let gamePid: number | null = null;
  const met = new MetProcesses();
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Outlives"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(projectDir, 'main.gd'),
      'extends Node\n\nvar rows := 0\n\n\nfunc _process(_delta: float) -> void:\n\trows += 1\n\tif rows % 30 == 0:\n\t\tprint("row %d" % [rows / 30])\n',
    );
    writeFileSync(
      join(projectDir, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );

    const first = new ServerProcess({ env });
    try {
      await first.initialize('regression-test');
      const started: unknown = parseTextContent(
        await first.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: { projectPath: projectDir, op: 'start', headless: true },
          },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.equal(get(started, 'started'), true, JSON.stringify(started));
      gamePid = asNumber(get(started, 'pid'), 'the run needs a process of its own');
      await met.meet(gamePid);
      assert.ok(gamePid > 0, `the run needs a process: ${JSON.stringify(started)}`);
    } finally {
      // A reconnect as the harness performs one: stdin ends and the server shuts down through the same
      // path as SIGINT. A kill runs no shutdown, so it could not catch the server ending the game in its
      // own cleanup. Ending stdin is the only portable graceful stop, as a Windows SIGTERM runs no handlers.
      first.child.stdin?.end();
    }
    await new Promise<void>((gone) => {
      if (first.exited) {
        gone();
        return;
      }
      first.child.once('exit', () => {
        gone();
      });
      // Not left to hang if the shutdown path broke, so the assertions below can say why.
      setTimeout(() => {
        first.child.kill();
        gone();
      }, 15_000);
    });
    await delay(1500);

    assert.ok(
      alive(gamePid),
      'the game is the operating system’s, not the server’s: killing the server must not take it',
    );

    await withStdioServer(async (call) => {
      let output: unknown = null;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        await delay(200);
        const answered = await call('editor_output', { limit: 200 }, ENGINE_CALL_TIMEOUT_MS);
        assert.doesNotMatch(
          answered,
          /No game is running/,
          'the run the previous server started is the run this one answers about',
        );
        output = JSON.parse(answered);
        if (asArray(get(output, 'entries')).length > 0) {
          break;
        }
      }

      assert.equal(get(output, 'running'), true, JSON.stringify(output));
      // Only a live run has processor time, so only then could an unasked read fetch it. That costs a
      // PowerShell start on Windows and slowed other calls. A finished run has the field absent either way.
      assert.ok(
        !Object.hasOwn(asObject(output, 'the output read'), 'cpuSeconds'),
        `a read that did not ask for processor time does not go and get it: ${JSON.stringify(output)}`,
      );
      const printed = asArray(get(output, 'entries')).map((entry) => text(get(entry, 'text')));
      assert.ok(
        printed.some((line) => /row \d+/.test(line)),
        `what it printed while no server was reading is there too:\n${JSON.stringify(output, null, 2)}`,
      );

      const stopped: unknown = JSON.parse(await call('editor_run', { op: 'stop' }, ENGINE_CALL_TIMEOUT_MS));
      assert.equal(get(stopped, 'stopped'), true, JSON.stringify(stopped));
      assert.equal(
        get(stopped, 'exitedBeforeStop'),
        false,
        `a run that was going when the stop came is said to have been ended by it: ${JSON.stringify(stopped)}`,
      );
    }, env);

    await delay(1000);
    assert.equal(await met.runs(gamePid), false, 'and a run with no handle is still one that stop can end');
    gamePid = null;
  } finally {
    await met.end();
    sweep(projectDir, runtimeDir);
  }
}

/**
 * A run of another project, started by naming its projectPath, is still the run of the server that
 * replaces the one that started it, since its note is under that project. A third project's server is refused.
 */
export async function testARunOfAnotherProjectOutlivesItsServer(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('run-of-another-project regression skipped (Godot not found)');
    return;
  }
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-beside-runtime-'));
  const serves = mkdtempSync(join(tmpdir(), 'gdharness-beside-serves-'));
  const beside = mkdtempSync(join(tmpdir(), 'gdharness-beside-run-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'gdharness-beside-elsewhere-'));
  const godot =
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Beside"\nrun/main_scene="res://main.tscn"\n';
  for (const directory of [serves, beside, elsewhere]) {
    writeFileSync(join(directory, 'project.godot'), godot);
  }
  writeFileSync(
    join(beside, 'main.gd'),
    'extends Node\n\nvar rows := 0\n\n\nfunc _process(_delta: float) -> void:\n\trows += 1\n\tif rows % 30 == 0:\n\t\tprint("row %d" % [rows / 30])\n',
  );
  writeFileSync(
    join(beside, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  const env = { GODOT_PATH: godotPath, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: serves };
  let gamePid: number | null = null;
  const met = new MetProcesses();
  try {
    const first = new ServerProcess({ env });
    try {
      await first.initialize('regression-test');
      const started: unknown = parseTextContent(
        await first.request(
          'tools/call',
          { name: 'editor_run', arguments: { projectPath: beside, op: 'start', headless: true } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.equal(get(started, 'started'), true, JSON.stringify(started));
      gamePid = asNumber(get(started, 'pid'), 'the run needs a process of its own');
      await met.meet(gamePid);
    } finally {
      first.child.stdin?.end();
    }
    await new Promise<void>((gone) => {
      if (first.exited) {
        gone();
        return;
      }
      first.child.once('exit', () => {
        gone();
      });
      setTimeout(() => {
        first.child.kill();
        gone();
      }, 15_000);
    });
    assert.ok(alive(gamePid), 'the run outlives the server that started it');

    await withStdioServer(
      async (call) => {
        const answered = await call('editor_output', { limit: 50 }, ENGINE_CALL_TIMEOUT_MS);
        assert.match(
          answered,
          /not this server's to answer for or to end/,
          `a third project's server: ${answered}`,
        );
      },
      { ...env, GDHARNESS_PROJECT: elsewhere },
    );

    await withStdioServer(async (call) => {
      const answered = await call('editor_output', { limit: 50 }, ENGINE_CALL_TIMEOUT_MS);
      assert.doesNotMatch(answered, /not this server's/, `the successor answers for its run: ${answered}`);
      const output: unknown = JSON.parse(answered);
      assert.equal(get(output, 'running'), true, answered);
      assert.equal(get(output, 'pid'), gamePid, answered);

      const stopped: unknown = JSON.parse(await call('editor_run', { op: 'stop' }, ENGINE_CALL_TIMEOUT_MS));
      assert.equal(get(stopped, 'stopped'), true, `and ends it: ${JSON.stringify(stopped)}`);
    }, env);

    await delay(1000);
    assert.equal(await met.runs(gamePid), false, 'the stop ended the game');
    gamePid = null;
  } finally {
    await met.end();
    sweep(serves, beside, elsewhere, runtimeDir);
  }
}
