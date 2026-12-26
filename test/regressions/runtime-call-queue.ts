import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { notSent } from '../../src/runtime-client.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { portOf } from '../support/regression/fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { listenOnAReservedPort, reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testCallsSentTogetherWaitTheirTurnAtTheGame(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-call-burst-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-call-burst-rt-'));
  const seen = { waiting: 0, mostWaiting: 0, answered: 0, slow: 0, taking: true };
  const game = createServer((socket) => {
    socket.setEncoding('utf8');
    socket.on('error', () => undefined);
    seen.waiting += 1;
    seen.mostWaiting = Math.max(seen.mostWaiting, seen.waiting);
    if (!seen.taking) {
      return;
    }
    setTimeout(() => {
      seen.waiting -= 1;
      socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
          const asked: unknown = JSON.parse(buffered.slice(0, at));
          buffered = buffered.slice(at + 1);
          if (get(asked, 'params', 'property') === 'slow') {
            seen.slow += 1;
            continue;
          }
          seen.answered += 1;
          socket.write(`${JSON.stringify({ id: get(asked, 'id'), type: 'pong' })}\n`);
        }
      });
    }, 50);
  });
  const holder = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const server = new ServerProcess({
    env: {
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_RUNTIME_TIMEOUT_MS: '2000',
    },
  });
  try {
    await listenOnAReservedPort(game, '127.0.0.1');
    const pid = holder.pid ?? 0;
    writeFileSync(
      join(runtimeDir, `runtime-${pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid,
        port: portOf(game),
        address: '127.0.0.1',
        project: { name: basename(project), path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );
    await server.initialize('regression-test');
    const read = async (property = 'day'): Promise<string> =>
      textOf(
        await server.request(
          'tools/call',
          { name: 'runtime_inspect', arguments: { op: 'property', nodePath: '/root/Main', property } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      ) ?? '';
    seen.mostWaiting = 0;
    const before = seen.answered;
    const burst = await Promise.all(Array.from({ length: 14 }, async () => await read()));
    assert.equal(
      seen.answered - before,
      14,
      `every call of the burst reached the game: ${burst.filter((one) => /ECONNREFUSED|not sent|did not answer/.test(one)).join(' | ')}`,
    );
    assert.ok(
      seen.mostWaiting <= 4,
      `no more than four of this server's connections waited for the game at once, not ${seen.mostWaiting}`,
    );

    const slow = Array.from({ length: 4 }, async () => await read('slow'));
    for (let waited = 0; seen.slow < 4 && waited < 10_000; waited += 20) {
      await delay(20);
    }
    assert.equal(seen.slow, 4, 'the game had taken all four slow calls');
    const answeredBefore = seen.answered;
    const beside = await read();
    assert.equal(
      seen.answered - answeredBefore,
      1,
      `a call beside four slow ones the game had taken was sent and answered: ${beside}`,
    );
    await Promise.all(slow);

    const port = portOf(game);
    game.close();
    const refusedFirst = read();
    await delay(300);
    await once(game.listen(port, '127.0.0.1'), 'listening');
    const throughTheRefusal = await refusedFirst;
    assert.doesNotMatch(throughTheRefusal, /refused|not sent|ECONNREFUSED/, throughTheRefusal);
    assert.equal(
      seen.answered - answeredBefore,
      2,
      `a call refused at first was answered: ${throughTheRefusal}`,
    );

    game.close();
    const refusedThroughout = await read();
    assert.match(
      refusedThroughout,
      /The game \(.*\) is running but nothing answered on its port: it refused (all \d+ connections tried within 2000ms|(one connection|\d+ connections) and had not accepted the next when the wait ended, after 2000ms)\. Nothing listens there while a game is starting or shutting down, and the engine refuses connections while more are waiting for the game than the eight it queues, which several servers calling one game at once, or a long frame or a breakpoint holding it, can make it do\. Nothing was sent, so nothing ran\./,
      refusedThroughout,
    );
    await once(game.listen(port, '127.0.0.1'), 'listening');

    seen.taking = false;
    const held = await Promise.all(Array.from({ length: 5 }, async () => await read()));
    const neverSent = held.filter((one) => one.includes('was not sent to the game'));
    assert.equal(neverSent.length, 1, `one call never got a place: ${held.join(' | ')}`);
    assert.match(
      neverSent[0] ?? '',
      /'get_property' was not sent to the game \(.*\) within 2000ms: 4 connections from this server were already waiting for the game to take them, which it does between frames, so a long frame or a breakpoint holds them\. Nothing was sent, so nothing ran\./,
      neverSent[0] ?? '',
    );
  } finally {
    await server.stop();
    holder.kill();
    if (game.listening) {
      game.close();
    }
    sweep(runtimeDir);
    sweep(project);
  }
}

export async function testACallTheSystemHoldsIsNotSent(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('held dial regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-dial-'));
  const home = join(project, '.home');
  mkdirSync(home, { recursive: true });
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-dial-rt-'));
  const port = await reservePort();
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  writeFileSync(
    join(project, 'hold.gd'),
    `extends SceneTree\n\nvar server := TCPServer.new()\n\n\nfunc _initialize() -> void:\n\tvar _listening: Error = server.listen(${port}, "127.0.0.1")\n`,
  );
  const engine = spawnHidden(godotPath, ['--headless', '--path', project, '-s', 'res://hold.gd'], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      XDG_CONFIG_HOME: home,
      XDG_DATA_HOME: home,
      XDG_CACHE_HOME: home,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const printed: string[] = [];
  engine.stdout.on('data', (chunk: Buffer) => printed.push(String(chunk)));
  engine.stderr.on('data', (chunk: Buffer) => printed.push(String(chunk)));
  const queued: Socket[] = [];
  const server = new ServerProcess({
    env: {
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_RUNTIME_TIMEOUT_MS: '2000',
    },
  });
  try {
    await fillTheQueueOfTheHoldingEngine(engine, port, queued, printed);
    await delay(500);
    const pid = engine.pid ?? 0;
    writeFileSync(
      join(runtimeDir, `runtime-${pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid,
        port,
        address: '127.0.0.1',
        project: { name: basename(project), path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );
    await server.initialize('regression-test');
    const answer =
      textOf(
        await server.request(
          'tools/call',
          { name: 'runtime_inspect', arguments: { op: 'property', nodePath: '/root/Main', property: 'day' } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      ) ?? '';
    assert.match(
      answer,
      process.platform === 'win32'
        ? /is running but nothing answered on its port: it refused (?:all \d+ connections tried within|\d+ connections and had not accepted the next when the wait ended, after) 2000ms\. .*Nothing was sent, so nothing ran\./
        : /'get_property' was not sent to the game \(.*\) within 2000ms: its port had not accepted the connection, which is how Linux and macOS hold one while the game's queue is full, .*Nothing was sent, so nothing ran\./,
      answer,
    );
    assert.doesNotMatch(answer, /requestId/, `nothing was sent, so there is no reply to read: ${answer}`);
  } finally {
    await server.stop();
    for (const socket of queued) {
      socket.destroy();
    }
    await endTheHoldingEngine(engine);
    sweep(runtimeDir);
    sweep(project);
  }
}

async function fillTheQueueOfTheHoldingEngine(
  engine: ChildProcess,
  port: number,
  queued: Socket[],
  printed: readonly string[],
): Promise<void> {
  const dial = async (): Promise<Socket | null> =>
    await new Promise((settled) => {
      const socket = createConnection({ port, host: '127.0.0.1' });
      socket.once('connect', () => {
        settled(socket);
      });
      socket.once('error', () => {
        socket.destroy();
        settled(null);
      });
    });
  for (const deadline = Date.now() + 60_000; queued.length === 0; ) {
    assert.ok(
      Date.now() < deadline && engine.exitCode === null,
      `the engine never listened on ${port}: ${printed.join('')}`,
    );
    const first = await dial();
    if (first === null) {
      await delay(100);
    } else {
      queued.push(first);
    }
  }
  for (let more = 0; more < 24; more += 1) {
    const socket = createConnection({ port, host: '127.0.0.1' });
    socket.on('error', () => undefined);
    queued.push(socket);
  }
}

async function endTheHoldingEngine(engine: ChildProcess): Promise<void> {
  if (engine.exitCode === null && engine.signalCode === null) {
    const gone = new Promise<void>((done) => {
      engine.once('exit', () => {
        done();
      });
    });
    engine.kill();
    await gone;
  }
}

export function testANotSentAnswerSaysWhatHeldIt(): void {
  const said = (refusals: number, dialling: boolean): string => {
    const reply = notSent('pid 7 on 127.0.0.1:9', 'get_property', 2000, refusals, dialling);
    return `${reply.reason}: ${reply.message}`;
  };
  const refusedTail =
    '. Nothing listens there while a game is starting or shutting down, and the engine refuses connections while more are waiting for the game than the eight it queues, which several servers calling one game at once, or a long frame or a breakpoint holding it, can make it do. Nothing was sent, so nothing ran.';
  const refused =
    'refused: The game (pid 7 on 127.0.0.1:9) is running but nothing answered on its port: it refused';
  assert.deepEqual(
    [said(0, false), said(0, true), said(1, false), said(3, false), said(1, true), said(3, true)],
    [
      "busy: 'get_property' was not sent to the game (pid 7 on 127.0.0.1:9) within 2000ms: 4 connections from this server were already waiting for the game to take them, which it does between frames, so a long frame or a breakpoint holds them. Nothing was sent, so nothing ran.",
      "busy: 'get_property' was not sent to the game (pid 7 on 127.0.0.1:9) within 2000ms: its port had not accepted the connection, which is how Linux and macOS hold one while the game's queue is full, as it is when the game has not taken the connections before it during a long frame or at a breakpoint. Nothing was sent, so nothing ran.",
      `${refused} the connection within 2000ms${refusedTail}`,
      `${refused} all 3 connections tried within 2000ms${refusedTail}`,
      `${refused} one connection and had not accepted the next when the wait ended, after 2000ms${refusedTail}`,
      `${refused} 3 connections and had not accepted the next when the wait ended, after 2000ms${refusedTail}`,
    ],
  );
}

export async function testACallBesideAnotherOnTheGameSaysSo(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-alongside-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-alongside-rt-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  const ONE_PIXEL_PNG =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  const listening: Server[] = [];
  const children: ChildProcess[] = [];
  const game = async (): Promise<number> => {
    const answering = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
          const asked: unknown = JSON.parse(buffered.slice(0, at));
          buffered = buffered.slice(at + 1);
          answerAsAGameBesideAnother(socket, asked, ONE_PIXEL_PNG);
        }
      });
      socket.on('error', () => undefined);
    });
    listening.push(answering);
    await listenOnAReservedPort(answering);
    const holder = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.push(holder);
    const pid = holder.pid ?? 0;
    writeFileSync(
      join(runtimeDir, `runtime-${pid}.json`),
      JSON.stringify({
        protocol: RUNTIME_PROTOCOL,
        pid,
        port: portOf(answering),
        address: '127.0.0.1',
        project: { name: basename(project), path: project },
        addon_version: SERVER_VERSION,
        addon_digest: shippedRuntimeDigest(),
      }),
      'utf8',
    );
    return pid;
  };
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtimeDir },
  });
  try {
    const one = await game();
    const two = await game();
    await server.initialize('regression-test');
    const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name, arguments: args }));
    const invoke = (pid: number): Promise<unknown> =>
      call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'count', pid });

    const waiting = call('runtime_wait', { op: 'frames', frames: 90, pid: one });
    await delay(400);
    const [during, elsewhere] = await Promise.all([invoke(one), invoke(two)]);
    const waited = await waiting;
    const after = await invoke(one);

    assert.equal(get(waited, 'type'), 'waited', JSON.stringify(waited));
    assert.deepEqual(get(waited, 'ranAlongside'), ['runtime_invoke call'], JSON.stringify(waited));
    assert.equal(get(during, 'result'), 7, JSON.stringify(during));
    assert.deepEqual(get(during, 'ranAlongside'), ['runtime_wait frames'], JSON.stringify(during));
    assert.match(String(get(during, 'alongsideNote')), /answered as each finishes/, JSON.stringify(during));
    assert.equal(get(elsewhere, 'result'), 7, `the other game answered: ${JSON.stringify(elsewhere)}`);
    assert.equal(
      get(elsewhere, 'ranAlongside'),
      undefined,
      `a call to another game is not beside this one: ${JSON.stringify(elsewhere)}`,
    );
    assert.equal(get(after, 'result'), 7, `the call after answered: ${JSON.stringify(after)}`);
    assert.equal(
      get(after, 'ranAlongside'),
      undefined,
      `a call sent after the wait answered ran on its own: ${JSON.stringify(after)}`,
    );

    const again = call('runtime_wait', { op: 'frames', frames: 90, pid: one });
    await delay(400);
    const captured =
      textOf(
        await server.request('tools/call', {
          name: 'runtime_capture',
          arguments: { op: 'screenshot', pid: one },
        }),
      ) ?? '';
    await again;
    assert.match(captured, /^Screenshot captured: 1x1 png/, captured);
    assert.match(
      captured,
      /Ran alongside runtime_wait frames\. Another call on this game was running/,
      captured,
    );
  } finally {
    await server.stop();
    for (const answering of listening) {
      answering.close();
    }
    for (const child of children) {
      child.kill();
    }
    sweep(project);
    sweep(runtimeDir);
  }
}

function answerAsAGameBesideAnother(socket: Socket, asked: unknown, onePixelPng: string): void {
  const writeTo = get(asked, 'params', 'output_path');
  if (get(asked, 'command') === 'capture_screenshot' && typeof writeTo === 'string') {
    writeFileSync(writeTo, Buffer.from(onePixelPng, 'base64'));
    socket.write(
      `${JSON.stringify({ id: get(asked, 'id'), type: 'screenshot_file', path: writeTo, width: 1, height: 1, format: 'png' })}\n`,
    );
  } else if (get(asked, 'command') === 'wait_frames') {
    setTimeout(() => {
      socket.write(
        `${JSON.stringify({ id: get(asked, 'id'), type: 'waited', frames: 90, elapsed_ms: 1500 })}\n`,
      );
    }, 1500);
  } else {
    socket.write(`${JSON.stringify({ id: get(asked, 'id'), type: 'method_result', result: 7 })}\n`);
  }
}
