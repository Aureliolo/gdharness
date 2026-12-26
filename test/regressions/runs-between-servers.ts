import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SLOT_COUNT_VARIABLE } from '../../src/engine-slots.js';
import { clearRunRecord, readRunRecord, writeLatestRun, writeRunRecord } from '../../src/run-record.js';
import { RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess, SpawnSyncReturns } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { asNumber, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { jsonOf, killTheTree } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay, isAlive } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { slotCountForEngines } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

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
