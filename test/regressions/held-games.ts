import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { alive } from '../../src/alive.js';
import { RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { portKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { asArray, get, text } from '../support/json.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import {
  type FramedPeerHandler,
  frameJsonRpc,
  portOf,
  withFramedPeer,
} from '../support/regression/fake-language-server.js';
import { FAKE_EDITOR_PID } from '../support/regression/playing-editor.js';
import { delay } from '../support/regression/waiting.js';
import { listenOnAReservedPort, reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAStatusCallIsNotHeldByAHeldGame(): Promise<void> {
  await withAHeldGame({ toldOnConnect: null }, async ({ server, game, gamePid, project }) => {
    const status = async (): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} }, 60_000));
    const began = Date.now();
    const found = await status();
    const took = Date.now() - began;
    const said = JSON.stringify(found);
    assert.equal(get(found, 'game', 'playingInEditor', 'playing'), true, `the run is playing: ${said}`);
    assert.equal(get(found, 'game', 'processActive'), true, `and its process is there: ${said}`);
    const listed = asArray(get(found, 'game', 'runtimes'), 'runtimes');
    assert.equal(get(listed[0], 'pid'), gamePid, `the game is listed under runtimes: ${said}`);
    assert.equal(get(listed[0], 'reachable'), false, `as unreachable, since it answers nothing: ${said}`);
    assert.match(text(get(listed[0], 'problem')), /did not answer/, `for the reason it is: ${said}`);
    assert.equal(
      get(found, 'game', 'heldAt', 'reason'),
      'unanswered',
      `and the run is said to be held, from the game not answering: ${said}`,
    );
    assert.ok(
      took < 15_000,
      `a held game does not cost the status call the runtime timeout: ${took}ms with the timeout at 30000`,
    );

    const nobody = await server.request(
      'tools/call',
      {
        name: 'runtime_inspect',
        arguments: { projectPath: project, pid: 999_999_999, op: 'tree', nodePath: '/root' },
      },
      60_000,
    );
    assert.match(
      textOf(nobody) ?? JSON.stringify(nobody),
      new RegExp(`No running game has pid 999999999\\. Running: pid ${gamePid}(?!\\d)`),
      `a pid that is nobody's is refused naming who is running: ${textOf(nobody)}`,
    );

    const output = async (): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name: 'editor_output', arguments: {} }, 60_000));
    const going = await output();
    assert.equal(
      get(going, 'running'),
      true,
      `the picked-up run is running while its process is: ${JSON.stringify(going)}`,
    );
    assert.equal(get(going, 'heldAt', 'reason'), 'unanswered', `and held: ${JSON.stringify(going)}`);

    game.kill();
    await new Promise<void>((gone) => {
      game.once('exit', () => {
        gone();
      });
    });
    const over = await output();
    const ended = JSON.stringify(over);
    assert.equal(get(over, 'running'), false, `a run whose process has gone is over: ${ended}`);
    assert.equal(get(over, 'heldAt'), null, `and held nowhere: ${ended}`);
    assert.equal(get(over, 'heldUnknown'), undefined, `with nothing left open about it: ${ended}`);

    const stop = parseTextContent(
      await server.request('tools/call', { name: 'editor_run', arguments: { op: 'stop' } }, 60_000),
    );
    assert.equal(
      get(stop, 'exitedBeforeStop'),
      true,
      `a run that had gone was over before the stop: ${JSON.stringify(stop)}`,
    );
    assert.match(
      text(get(stop, 'note')),
      /over before the stop, so nothing was ended here/,
      JSON.stringify(stop),
    );
  });
}

export async function testARuntimeCallToAHeldGameIsRefusedAtOnce(): Promise<void> {
  const stopped = frameJsonRpc({
    seq: 1,
    type: 'event',
    event: 'stopped',
    body: {
      reason: 'exception',
      description: 'Exception',
      text: 'Division by zero in operator /.',
      threadId: 1,
    },
  });
  await withAHeldGame(
    { toldOnConnect: stopped },
    async ({ server, gamePid, project, connectionsToTheGame }) => {
      const beforeStatus = connectionsToTheGame();
      const status = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }, 60_000),
      );
      assert.equal(
        get(status, 'game', 'heldAt', 'reason'),
        'exception',
        `the session was told, with the reason: ${JSON.stringify(status)}`,
      );
      const listed = asArray(get(status, 'game', 'runtimes'), 'runtimes');
      assert.equal(
        get(listed[0], 'reachable'),
        false,
        `the game is listed as unreachable: ${JSON.stringify(listed)}`,
      );
      assert.match(
        text(get(listed[0], 'problem')),
        /held by the editor's debugger, on an error: Division by zero/,
        `and the reason is the one the session was told: ${JSON.stringify(listed)}`,
      );
      assert.equal(
        connectionsToTheGame(),
        beforeStatus,
        'without the status call having connected to the game to find out',
      );

      const beforeAsking = connectionsToTheGame();
      const began = Date.now();
      const refused = await server.request(
        'tools/call',
        { name: 'runtime_inspect', arguments: { projectPath: project, op: 'tree', nodePath: '/root' } },
        60_000,
      );
      const took = Date.now() - began;
      const said = textOf(refused) ?? JSON.stringify(refused);
      assert.equal(
        get(refused, 'result', 'isError'),
        true,
        `a runtime call to a held game is refused: ${said}`,
      );
      assert.match(said, new RegExp(`pid ${gamePid}\\) is held by the editor's debugger`), said);
      assert.match(
        said,
        /on an error: Division by zero in operator \/\./,
        `with the engine's own words: ${said}`,
      );
      assert.match(said, /debug_control continue lets it go/, `and what lets it go: ${said}`);
      assert.ok(
        took < 5000,
        `refused at once rather than after the runtime timeout: ${took}ms with the timeout at 30000`,
      );
      assert.equal(
        connectionsToTheGame(),
        beforeAsking,
        'and the game was not asked, since what it would have answered was already known',
      );
    },
  );
}

interface HeldGameStage {
  readonly server: ServerProcess;
  readonly game: ChildProcess;
  readonly gamePid: number;
  readonly project: string;
  readonly connectionsToTheGame: () => number;
}

async function withAHeldGame(
  options: { toldOnConnect: Buffer | null },
  body: (stage: HeldGameStage) => Promise<void>,
): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-rt-'));
  const port = await reservePort();
  const answerNothing: FramedPeerHandler = (message, socket) => {
    const command = String(message['command']);
    const answer =
      command === 'threads'
        ? { threads: [{ id: 1, name: 'main' }] }
        : command === 'stackTrace'
          ? { stackFrames: [], totalFrames: 0 }
          : {};
    socket.write(
      frameJsonRpc({
        seq: Number(message['seq']) + 1000,
        type: 'response',
        request_seq: message['seq'],
        command,
        success: true,
        body: answer,
      }),
    );
  };
  let connections = 0;
  const held = createServer(() => {
    connections += 1;
  });
  await listenOnAReservedPort(held);
  const game = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const gamePid = game.pid;
  assert.ok(typeof gamePid === 'number' && alive(gamePid), 'the fixture needs a live process to announce');
  const server = new ServerProcess({
    env: {
      GDHARNESS_BRIDGE_PORT: String(port),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_RUNTIME_TIMEOUT_MS: '30000',
    },
  });
  const editor: { socket: WebSocket | null } = { socket: null };
  try {
    await withFramedPeer(
      answerNothing,
      async (adapter) => {
        writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
        writeFileSync(
          join(runtimeDir, `runtime-${gamePid}.json`),
          JSON.stringify({
            protocol: RUNTIME_PROTOCOL,
            pid: gamePid,
            port: portOf(held),
            address: '127.0.0.1',
            project: { name: 'Held', path: project },
            editor_pid: FAKE_EDITOR_PID,
            addon_version: SERVER_VERSION,
            addon_digest: shippedRuntimeDigest(),
          }),
          'utf8',
        );
        await server.initialize('regression-test');
        const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
        editor.socket = socket;
        await new Promise<void>((settle, reject) => {
          socket.once('open', () => {
            settle();
          });
          socket.once('error', reject);
        });
        socket.on('message', (raw: Buffer) => {
          const message: unknown = JSON.parse(String(raw));
          if (!isRecord(message) || message['type'] !== 'tool_invoke') {
            return;
          }
          const result =
            String(message['tool']) === 'playing_status'
              ? { ok: true, playing: true, scenePath: 'res://held.tscn', debugPort: adapter }
              : { ok: true };
          socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
        });
        socket.send(JSON.stringify(greeting(project, { dap_port: adapter })));
        let greeted = false;
        for (let waited = 0; waited < 10_000 && !greeted; waited += 100) {
          await delay(100);
          const seen = parseTextContent(
            await server.request('tools/call', { name: 'editor_status', arguments: {} }, 60_000),
          );
          greeted = text(get(seen, 'editor', 'projectPath')) === project;
        }
        assert.ok(greeted, 'the fake editor should have been greeted, or nothing below is reached');
        await body({ server, game, gamePid, project, connectionsToTheGame: () => connections });
      },
      (socket) => {
        if (options.toldOnConnect !== null) {
          socket.write(options.toldOnConnect);
        }
      },
    );
  } finally {
    editor.socket?.terminate();
    await server.stop();
    if (game.exitCode === null) {
      game.kill();
    }
    held.close();
    sweep(project);
    sweep(runtimeDir);
  }
}
