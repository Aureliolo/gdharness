import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alive } from '../../src/alive.js';
import { RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { HIDDEN_SPAWN_PRELUDE } from '../support/hidden-spawn.js';
import { asNumber, get, text } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

export async function testAStopCanEndWhatTheGameStarted(): Promise<void> {
  const held: { bench: ChildProcess | null } = { bench: null };
  let worker = 0;
  let other = 0;
  const met = new MetProcesses();
  let announceWorker = (): void => {
    throw new Error('the play should have set up the worker before the body announces it');
  };
  try {
    await withAPlayingEditor(
      ({ adapter, project, runtimeDir }) =>
        async (tool) => {
          if (tool === 'play_scene') {
            const benchPid = await startABenchWithTwoChildren(met, held, (pids) => {
              worker = pids.worker;
              other = pids.other;
            });
            const announce = (pid: number): void => {
              announcePlayedRun(runtimeDir, project, pid);
            };
            setTimeout(() => {
              announce(benchPid);
            }, 100);
            announceWorker = () => {
              announce(worker);
            };
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          if (tool === 'playing_status') {
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          if (tool === 'stop_playing') {
            if (worker > 0) {
              await endTheWorkerWithTheStop(met, worker);
            }
            return { ok: true };
          }
          return { ok: true };
        },
      async ({ server, runtimeDir, start }) => {
        const started = await start(3_000);
        const benchPid = held.bench?.pid;
        assert.ok(typeof benchPid === 'number', 'the play should have started the bench');
        assert.equal(get(started.answer, 'runtime', 'pid'), benchPid, JSON.stringify(started.answer));
        announceWorker();
        assert.ok(existsSync(join(runtimeDir, `runtime-${worker}.json`)), 'the worker has announced');
        const stopped = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'editor_run', arguments: { op: 'stop', andChildren: true } },
            60_000,
          ),
        );
        assert.equal(get(stopped, 'stopped'), false, JSON.stringify(stopped));
        assert.equal(get(stopped, 'stillGoing'), benchPid, JSON.stringify(stopped));
        assert.equal(get(stopped, 'endedPid'), undefined, JSON.stringify(stopped));
        assert.deepEqual(
          get(stopped, 'endedChildren'),
          [worker],
          `the child announced as a game of the project is ended: ${JSON.stringify(stopped)}`,
        );
        assert.deepEqual(
          get(stopped, 'childrenLeft'),
          [other],
          `and the child that is not is left and named: ${JSON.stringify(stopped)}`,
        );
        assert.match(
          text(get(stopped, 'note')),
          /1 process the game had started for itself.*was ended with it/,
        );
        assert.match(
          text(get(stopped, 'note')),
          /1 process it had started was left, named under childrenLeft/,
        );
        assert.ok(await met.gone(worker, 5_000), 'the worker is gone');
        assert.equal(await met.runs(other), true, 'and the other child is still there');
        assert.ok(alive(benchPid), 'the bench is still there');
        assert.ok(
          existsSync(join(runtimeDir, `runtime-${benchPid}.json`)),
          'and a stop that did not end the process leaves its announcement',
        );
      },
      { env: { GDHARNESS_STOP_WAIT_MS: '2000' } },
    );
  } finally {
    await met.end();
    if (held.bench?.exitCode === null) {
      held.bench.kill();
    }
  }
}

async function startABenchWithTwoChildren(
  met: MetProcesses,
  held: { bench: ChildProcess | null },
  settle: (pids: { worker: number; other: number }) => void,
): Promise<number> {
  const started = spawnHidden(
    process.execPath,
    [
      '-e',
      HIDDEN_SPAWN_PRELUDE +
        "const child = () => spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });" +
        'const worker = child(); const other = child();' +
        "process.stdout.write(JSON.stringify({ worker: worker.pid, other: other.pid }) + '\\n');" +
        'setInterval(() => {}, 1000);',
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  held.bench = started;
  const benchPid = started.pid;
  assert.ok(typeof benchPid === 'number', 'the fixture needs a live bench');
  const printed = await new Promise<string>((done) => {
    let said = '';
    started.stdout.setEncoding('utf8');
    started.stdout.on('data', (chunk: string) => {
      said += chunk;
      if (said.includes('\n')) done(said);
    });
  });
  const pids: unknown = JSON.parse(printed.trim());
  const worker = asNumber(get(pids, 'worker'), 'the worker pid printed');
  const other = asNumber(get(pids, 'other'), 'the other pid printed');
  settle({ worker, other });
  await met.meet(worker, other);
  return benchPid;
}

function announcePlayedRun(runtimeDir: string, project: string, pid: number): void {
  writeFileSync(
    join(runtimeDir, `runtime-${pid}.json`),
    JSON.stringify({
      protocol: RUNTIME_PROTOCOL,
      pid,
      port: 51_997,
      address: '127.0.0.1',
      project: { name: 'Played', path: project },
      editor_pid: FAKE_EDITOR_PID,
      addon_version: SERVER_VERSION,
      addon_digest: shippedRuntimeDigest(),
    }),
    'utf8',
  );
}

async function endTheWorkerWithTheStop(met: MetProcesses, worker: number): Promise<void> {
  if ((await met.runs(worker)) === true) {
    process.kill(worker);
  }
  assert.ok(await met.gone(worker, 5_000), 'the worker went with the stop');
}

export async function testAStopTakesTheEndedGamesAnnouncementDown(): Promise<void> {
  const held: { game: ChildProcess | null } = { game: null };
  await withAPlayingEditor(
    ({ adapter, project, runtimeDir }) =>
      (tool) => {
        if (tool === 'play_scene') {
          const game = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
            stdio: 'ignore',
          });
          held.game = game;
          const pid = game.pid;
          assert.ok(typeof pid === 'number', 'the fixture needs a live game');
          setTimeout(() => {
            writeFileSync(
              join(runtimeDir, `runtime-${pid}.json`),
              JSON.stringify({
                protocol: RUNTIME_PROTOCOL,
                pid,
                port: 51_998,
                address: '127.0.0.1',
                project: { name: 'Played', path: project },
                addon_version: SERVER_VERSION,
                addon_digest: shippedRuntimeDigest(),
                editor_pid: FAKE_EDITOR_PID,
              }),
              'utf8',
            );
          }, 100);
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          const playing = held.game?.exitCode === null;
          return { ok: true, playing, scenePath: playing ? 'res://main.tscn' : '', debugPort: adapter };
        }
        if (tool === 'stop_playing') {
          held.game?.kill();
          return { ok: true };
        }
        return { ok: true };
      },
    async ({ server, runtimeDir, start }) => {
      const started = await start(3_000);
      const pid = held.game?.pid;
      assert.ok(typeof pid === 'number', 'the play should have started the game');
      assert.equal(get(started.answer, 'runtime', 'pid'), pid, JSON.stringify(started.answer));
      const announcement = join(runtimeDir, `runtime-${pid}.json`);
      assert.ok(existsSync(announcement), 'the announcement is there for the stop to take');

      const stopped = parseTextContent(
        await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } }, 60_000),
      );
      assert.equal(get(stopped, 'endedPid'), pid, JSON.stringify(stopped));
      assert.equal(get(stopped, 'exitedBeforeStop'), false, JSON.stringify(stopped));
      assert.equal(alive(pid), false, 'the game is gone by the time the stop answers');
      assert.equal(
        existsSync(announcement),
        false,
        'and its announcement went with it, before anything else looked',
      );
    },
    { held },
  );
}

export async function testAConsoleWrapperRunsAsTheEngineBesideIt(): Promise<void> {
  const godotPath = resolveGodotPath();
  const wrapper = godotPath === null ? null : godotPath.replace(/\.exe$/i, '_console.exe');
  if (
    process.platform !== 'win32' ||
    godotPath === null ||
    wrapper === godotPath ||
    !existsSync(wrapper ?? '')
  ) {
    console.log('wrapped engine stop regression skipped (no console build beside GODOT_PATH)');
    return;
  }
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-wrapped-runtime-'));
  const project = mkdtempSync(join(tmpdir(), 'gdharness-wrapped-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Wrapped"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await withStdioServer(
      async (call) => {
        const started: unknown = JSON.parse(
          await call(
            'editor_run',
            { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 60_000 },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
        const runPid = asNumber(get(started, 'pid'), 'the run holds a process');
        const gamePid = asNumber(get(started, 'runtime', 'pid'), 'the game announced under a number');
        assert.equal(
          runPid,
          gamePid,
          'the run holds the engine beside the console build, which announces under its own number',
        );
        const announcement = join(runtimeDir, `runtime-${gamePid}.json`);
        assert.ok(existsSync(announcement), 'the announcement is there for the stop to take');

        const stopped: unknown = JSON.parse(await call('editor_run', { op: 'stop' }, 60_000));
        assert.equal(get(stopped, 'endedPid'), runPid, JSON.stringify(stopped));
        assert.ok(await cameTrue(() => !alive(gamePid), 5_000), 'the engine goes with its wrapper');
        assert.equal(
          existsSync(announcement),
          false,
          'and its announcement went with it, taken by the number it announced under',
        );
      },
      { GODOT_PATH: wrapper ?? '', GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    );
  } finally {
    sweep(project);
    sweep(runtimeDir);
  }
}
