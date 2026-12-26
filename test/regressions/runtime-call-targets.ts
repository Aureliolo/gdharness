import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import type { Server } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { asNumber, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { portOf } from '../support/regression/fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS, stopItsRun } from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { listenOnAReservedPort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAServerOnlyAnswersAboutItsOwnGame(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-own-'));
  const announced = join(root, 'announced');
  const mine = join(root, 'mine');
  mkdirSync(announced, { recursive: true });
  mkdirSync(mine, { recursive: true });
  writeFileSync(
    join(announced, `runtime-${process.pid}.json`),
    JSON.stringify({
      protocol: RUNTIME_PROTOCOL,
      pid: process.pid,
      port: 51_234,
      address: '127.0.0.1',
      project: { name: 'Elsewhere', path: join(root, 'elsewhere') },
      addon_version: SERVER_VERSION,
      addon_digest: shippedRuntimeDigest(),
    }),
    'utf8',
  );

  const server = new ServerProcess({
    env: {
      GDHARNESS_PROJECT: mine,
      GDHARNESS_RUNTIME_DIR: announced,
      GDHARNESS_RUNTIME_TIMEOUT_MS: '1500',
    },
  });
  try {
    await server.initialize('regression-test');
    const said = textOf(await server.request('tools/call', { name: 'runtime_inspect', arguments: {} })) ?? '';
    assert.match(
      said,
      /No running game is from /,
      `the one game running is another project's and should not be answered about: ${said}`,
    );
    assert.match(said, /Elsewhere/, 'and the refusal names the game that is running');
  } finally {
    await server.stop();
    sweep(root);
  }
}

export async function testARuntimeCallReachesTheGameStartedFromAWorktree(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('worktree runtime call regression skipped (Godot not found)');
    return;
  }
  const checkout = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-checkout-'));
  const worktree = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-worktree-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-worktree-rt-'));
  writeFileSync(
    join(runtime, `runtime-${process.pid}.json`),
    JSON.stringify({
      protocol: RUNTIME_PROTOCOL,
      pid: process.pid,
      port: 51_235,
      address: '127.0.0.1',
      project: { name: 'Checkout', path: checkout },
      addon_version: SERVER_VERSION,
      addon_digest: shippedRuntimeDigest(),
    }),
    'utf8',
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: checkout,
      GDHARNESS_RUNTIME_DIR: runtime,
      GDHARNESS_RUNTIME_TIMEOUT_MS: '3000',
    },
  });
  const games = new MetProcesses();
  try {
    writeFileSync(
      join(worktree, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Checkout"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(join(worktree, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(worktree, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    await server.initialize('regression-test');
    const started = parseTextContent(
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: worktree, op: 'start', headless: true } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
    const game = asNumber(get(started, 'runtime', 'pid'));
    await games.meet(game);
    const answers: string[] = [];
    for (const which of [{}, { pid: game }, { projectPath: worktree }]) {
      const said =
        textOf(
          await server.request(
            'tools/call',
            { name: 'runtime_inspect', arguments: { depth: 1, ...which } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        ) ?? '';
      answers.push(`${JSON.stringify(which)}: ${said}`);
    }
    await stopItsRun(server);
    for (const answer of answers) {
      assert.match(answer, /"type":\s*"tree"/, `each call is answered by the worktree's game: ${answer}`);
    }
  } finally {
    await games.end();
    await server.stop();
    sweep(checkout);
    sweep(worktree);
    sweep(runtime);
  }
}

export async function testARuntimeCallReachesThisServersOwnGame(): Promise<void> {
  const processes: ChildProcess[] = [];
  const sockets: Server[] = [];
  const aGame = async (name: string): Promise<{ pid: number; port: number }> => {
    const process_ = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    processes.push(process_);
    assert.ok(typeof process_.pid === 'number', 'the fixture needs live processes to announce');
    const answering = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        let newline = buffered.indexOf('\n');
        while (newline !== -1) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          newline = buffered.indexOf('\n');
          const asked: unknown = JSON.parse(line);
          const into = get(asked, 'params', 'output_path');
          if (get(asked, 'command') === 'capture_screenshot' && typeof into === 'string') {
            writeFileSync(into, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
            socket.write(
              `${JSON.stringify({ id: get(asked, 'id'), type: 'screenshot_file', path: into, width: 1, height: 1, format: 'png' })}\n`,
            );
            continue;
          }
          socket.write(`${JSON.stringify({ id: get(asked, 'id'), type: 'tree', game: name })}\n`);
        }
      });
      socket.on('error', () => undefined);
    });
    sockets.push(answering);
    await listenOnAReservedPort(answering);
    return { pid: process_.pid, port: portOf(answering) };
  };
  const announce = (runtimeDir: string, project: string, game: { pid: number; port: number }): void => {
    writeFileSync(
      join(runtimeDir, `runtime-${game.pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid: game.pid,
        port: game.port,
        address: '127.0.0.1',
        project: { name: 'Played', path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
        editor_pid: FAKE_EDITOR_PID,
      }),
      'utf8',
    );
  };
  let bench: { pid: number; port: number } | null = null;
  let worker: { pid: number; port: number } | null = null;
  try {
    await withAPlayingEditor(
      ({ adapter, project, runtimeDir }) =>
        async (tool) => {
          if (tool === 'play_scene') {
            bench = await aGame('bench');
            worker = await aGame('worker');
            const ours = bench;
            setTimeout(() => {
              announce(runtimeDir, project, ours);
            }, 100);
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          if (tool === 'playing_status') {
            return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
          }
          return { ok: true };
        },
      async ({ server, project, runtimeDir, start }) => {
        const started = await start(3_000);
        assert.ok(bench !== null && worker !== null, 'the play should have opened both games');
        assert.equal(get(started.answer, 'runtime', 'pid'), bench.pid, JSON.stringify(started.answer));
        announce(runtimeDir, project, worker);

        const inspect = async (extra: Record<string, unknown>): Promise<unknown> =>
          parseTextContent(
            await server.request(
              'tools/call',
              { name: 'runtime_inspect', arguments: { op: 'tree', nodePath: '/root', ...extra } },
              60_000,
            ),
          );
        const unnamed = await inspect({});
        assert.equal(
          get(unnamed, 'game'),
          'bench',
          `a call naming no pid reaches the game this server holds: ${JSON.stringify(unnamed)}`,
        );
        assert.equal(
          get(unnamed, 'answeredBy'),
          bench.pid,
          `and says which game that was, since there were several: ${JSON.stringify(unnamed)}`,
        );
        const named = await inspect({ pid: worker.pid });
        assert.equal(get(named, 'game'), 'worker', `a pid still picks the worker: ${JSON.stringify(named)}`);
        assert.equal(
          get(named, 'answeredBy'),
          undefined,
          `and a game the caller named is not reported as chosen for them: ${JSON.stringify(named)}`,
        );
        const captured = await server.request(
          'tools/call',
          { name: 'runtime_capture', arguments: { op: 'screenshot' } },
          60_000,
        );
        assert.match(
          textOf(captured) ?? '',
          new RegExp(`Screenshot captured: 1x1 png from pid ${bench.pid}, the game this server holds`),
          `a capture names the game it came from: ${textOf(captured)}`,
        );

        const kept = mkdtempSync(join(tmpdir(), 'gdharness-kept-capture-'));
        try {
          const saveAt = join(kept, 'screen.png');
          const capture = async (outputPath: string): Promise<string> =>
            textOf(
              await server.request(
                'tools/call',
                { name: 'runtime_capture', arguments: { op: 'screenshot', outputPath } },
                60_000,
              ),
            ) ?? '';
          const saved = await capture(saveAt);
          assert.match(saved, /Saved to .*screen\.png/, saved);
          assert.ok(existsSync(saveAt), `the capture was written where it says: ${saved}`);
          assert.deepEqual(
            [...readFileSync(saveAt)],
            [0x89, 0x50, 0x4e, 0x47],
            'the file holds the picture the game wrote',
          );
          const again = await capture(saveAt);
          assert.match(again, /already exists\. A capture is not written over a file/, again);
          const intoTheGame = await capture(join(project, 'screen.png'));
          assert.match(intoTheGame, /is inside the project/, intoTheGame);
          assert.equal(existsSync(join(project, 'screen.png')), false, 'and nothing was written there');
        } finally {
          sweep(kept);
        }
      },
      { realAddon: true },
    );
  } finally {
    for (const answering of sockets) {
      answering.close();
    }
    for (const process_ of processes) {
      if (process_.exitCode === null) {
        process_.kill();
      }
    }
  }
}
