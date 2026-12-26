import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { RuntimeEndpoint } from '../../src/runtime-announcements.js';
import { RUNTIME_PROTOCOL } from '../../src/runtime-announcements.js';
import { runtimeRequest } from '../../src/runtime-client.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { installAddons, shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { portOf } from '../support/regression/fake-language-server.js';
import { ENGINE_CALL_TIMEOUT_MS, stopItsRun } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { listenOnAReservedPort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAGameSaysWhichRuntimeAddonItLoaded(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('runtime addon version regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-runtime-loaded-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-runtime-loaded-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  let game = 0;
  const met = new MetProcesses();
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Loaded"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    installAddons(project);
    await server.initialize('regression-test');
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 30_000 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    assert.equal(
      get(parseTextContent(started), 'runtime', 'listening'),
      true,
      `the game should have announced its runtime: ${textOf(started)}`,
    );
    game = asNumber(get(parseTextContent(started), 'runtime', 'pid'));
    await met.meet(game);
    const announced: unknown = JSON.parse(readFileSync(join(runtime, `runtime-${game}.json`), 'utf8'));
    assert.equal(get(announced, 'addon_version'), SERVER_VERSION, JSON.stringify(announced));
    assert.equal(get(announced, 'addon_digest'), shippedRuntimeDigest(), JSON.stringify(announced));

    writeFileSync(join(project, 'addons', 'gdharness_runtime', '.gdharness-version'), '0.0.1\n');
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    const entry = asArray(get(status, 'game', 'runtimes')).find((one) => get(one, 'pid') === game);
    assert.equal(get(entry, 'addonVersion'), SERVER_VERSION, `named as it started: ${JSON.stringify(entry)}`);
    assert.equal(get(entry, 'addonIsStale'), false, JSON.stringify(entry));
    assert.equal(get(entry, 'staleNote'), undefined, JSON.stringify(entry));
    const tree = parseTextContent(
      await server.request('tools/call', { name: 'runtime_inspect', arguments: { depth: 1 } }),
    );
    assert.equal(get(tree, 'type'), 'tree', JSON.stringify(tree));
    assert.equal(
      get(tree, 'addonIsStale'),
      undefined,
      `a current game's answer is left alone: ${JSON.stringify(tree)}`,
    );
    await stopItsRun(server);
  } finally {
    await met.end();
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

export async function testAGameThatDoesNotWelcomeIsRefused(): Promise<void> {
  const answering = (welcomes: boolean) =>
    createServer((socket) => {
      socket.setEncoding('utf8');
      if (welcomes) {
        socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
      }
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
          const asked: unknown = JSON.parse(buffered.slice(0, at));
          buffered = buffered.slice(at + 1);
          socket.write(
            `${JSON.stringify({ id: get(asked, 'id'), type: 'pong', protocol: RUNTIME_PROTOCOL })}\n`,
          );
        }
      });
      socket.on('error', () => undefined);
    });
  const ask = async (welcomes: boolean): Promise<unknown> => {
    const game = answering(welcomes);
    try {
      await listenOnAReservedPort(game);
      const endpoint: RuntimeEndpoint = {
        pid: process.pid,
        port: portOf(game),
        address: '127.0.0.1',
        project: { name: 'Unwelcoming', path: tmpdir() },
        file: join(tmpdir(), `runtime-${process.pid}.json`),
        addon: { version: SERVER_VERSION, digest: shippedRuntimeDigest() },
      };
      return await runtimeRequest(endpoint, 'ping', {}, 5_000);
    } finally {
      await new Promise<void>((done) => {
        game.close(() => {
          done();
        });
      });
    }
  };

  const welcomed = await ask(true);
  assert.equal(get(welcomed, 'ok'), true, `a game that welcomes is answered: ${JSON.stringify(welcomed)}`);
  const unwelcomed = await ask(false);
  assert.equal(get(unwelcomed, 'ok'), false, JSON.stringify(unwelcomed));
  assert.equal(get(unwelcomed, 'reason'), 'protocol', JSON.stringify(unwelcomed));
  assert.match(
    text(get(unwelcomed, 'message')),
    new RegExp(`speaks runtime protocol unknown and this server speaks ${RUNTIME_PROTOCOL}\\. Reinstall`),
    JSON.stringify(unwelcomed),
  );
}

export async function testAGameWelcomingAnotherProtocolIsRefused(): Promise<void> {
  const ask = async (welcome: Record<string, unknown>): Promise<unknown> => {
    const game = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.write(`${JSON.stringify(welcome)}\n`);
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
          const asked: unknown = JSON.parse(buffered.slice(0, at));
          buffered = buffered.slice(at + 1);
          socket.write(`${JSON.stringify({ id: get(asked, 'id'), type: 'pong' })}\n`);
        }
      });
      socket.on('error', () => undefined);
    });
    try {
      await listenOnAReservedPort(game);
      const endpoint: RuntimeEndpoint = {
        pid: process.pid,
        port: portOf(game),
        address: '127.0.0.1',
        project: { name: 'Welcoming', path: tmpdir() },
        file: join(tmpdir(), `runtime-${process.pid}.json`),
        addon: { version: SERVER_VERSION, digest: shippedRuntimeDigest() },
      };
      return await runtimeRequest(endpoint, 'ping', {}, 5_000);
    } finally {
      await new Promise<void>((done) => {
        game.close(() => {
          done();
        });
      });
    }
  };

  const spoken = RUNTIME_PROTOCOL + 1;
  const matching = await ask({ type: 'welcome', protocol: RUNTIME_PROTOCOL });
  assert.equal(
    get(matching, 'ok'),
    true,
    `a game welcoming in this protocol is answered: ${JSON.stringify(matching)}`,
  );
  const other = await ask({ type: 'welcome', protocol: spoken });
  assert.equal(get(other, 'ok'), false, JSON.stringify(other));
  assert.equal(get(other, 'reason'), 'protocol', JSON.stringify(other));
  assert.match(
    text(get(other, 'message')),
    new RegExp(
      `speaks runtime protocol ${spoken} and this server speaks ${RUNTIME_PROTOCOL}\\. Reinstall the runtime addon into the project\\.$`,
    ),
    JSON.stringify(other),
  );
  const silent = await ask({ type: 'welcome' });
  assert.equal(get(silent, 'reason'), 'protocol', JSON.stringify(silent));
  assert.match(
    text(get(silent, 'message')),
    new RegExp(`speaks runtime protocol unknown and this server speaks ${RUNTIME_PROTOCOL}\\. Reinstall`),
    JSON.stringify(silent),
  );
}

export async function testAGameOnEveryInterfaceIsReached(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-every-interface-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  for (const [announced, bound] of [
    ['*', '0.0.0.0'],
    ['0.0.0.0', '0.0.0.0'],
    ['::', '::'],
  ] as const) {
    const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-every-interface-rt-'));
    const answering = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
          const asked: unknown = JSON.parse(buffered.slice(0, at));
          buffered = buffered.slice(at + 1);
          socket.write(`${JSON.stringify({ id: get(asked, 'id'), type: 'pong' })}\n`);
        }
      });
      socket.on('error', () => undefined);
    });
    const holder = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const server = new ServerProcess({
      env: { GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtimeDir },
    });
    try {
      const up = await listenOnAReservedPort(answering, bound).then(
        () => null,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      );
      if (up !== null) {
        assert.equal(announced, '::', `binding ${bound} should work on every runner: ${up.message}`);
        console.log(
          `every interface regression: ${bound} left out, since this machine cannot bind it (${up.message})`,
        );
        continue;
      }
      const pid = holder.pid ?? 0;
      writeFileSync(
        join(runtimeDir, `runtime-${pid}.json`),
        JSON.stringify({
          protocol: RUNTIME_PROTOCOL,
          pid,
          port: portOf(answering),
          address: announced,
          project: { name: basename(project), path: project },
          addon_version: SERVER_VERSION,
          addon_digest: shippedRuntimeDigest(),
        }),
        'utf8',
      );
      await server.initialize('regression-test');
      const status = parseTextContent(
        await server.request('tools/call', { name: 'editor_status', arguments: {} }),
      );
      const listed = asArray(get(status, 'game', 'runtimes'));
      assert.equal(get(listed[0], 'pid'), pid, JSON.stringify(status));
      assert.equal(
        get(listed[0], 'reachable'),
        true,
        `a game announced at ${announced} is reached: ${JSON.stringify(get(status, 'game'))}`,
      );
    } finally {
      await server.stop();
      holder.kill();
      await new Promise<void>((closed) => {
        answering.close(() => {
          closed();
        });
      });
      sweep(runtimeDir);
    }
  }
  sweep(project);
}

export async function testRuntimeConnectedIsAboutThisProjectsGames(): Promise<void> {
  const mine = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-mine-'));
  const theirs = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-theirs-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-two-projects-rt-'));
  const listening: Server[] = [];
  const children: ChildProcess[] = [];
  const game = async (project: string, version = SERVER_VERSION): Promise<number> => {
    const answering = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.write(`${JSON.stringify({ type: 'welcome', protocol: RUNTIME_PROTOCOL })}\n`);
      let buffered = '';
      socket.on('data', (chunk: string) => {
        buffered += chunk;
        for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
          const asked: unknown = JSON.parse(buffered.slice(0, at));
          buffered = buffered.slice(at + 1);
          socket.write(`${JSON.stringify({ id: get(asked, 'id'), type: 'pong' })}\n`);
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
        addon_version: version,
        addon_digest:
          version === SERVER_VERSION ? shippedRuntimeDigest() : '0'.repeat(shippedRuntimeDigest().length),
      }),
      'utf8',
    );
    return pid;
  };
  const server = new ServerProcess({ env: { GDHARNESS_PROJECT: mine, GDHARNESS_RUNTIME_DIR: runtimeDir } });
  try {
    writeFileSync(join(mine, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const status = async (): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} }));

    const other = await game(theirs);
    const aside = await status();
    const listed = asArray(get(aside, 'game', 'runtimes'));
    assert.equal(listed.length, 1, JSON.stringify(aside));
    assert.equal(get(listed[0], 'pid'), other, JSON.stringify(aside));
    assert.equal(
      get(listed[0], 'reachable'),
      true,
      `the other project's game answers: ${JSON.stringify(aside)}`,
    );
    assert.equal(get(listed[0], 'ofThisProject'), false, JSON.stringify(aside));
    assert.equal(
      get(aside, 'game', 'runtimeConnected'),
      false,
      `not this project's: ${JSON.stringify(aside)}`,
    );

    const stale = await game(mine, '0.0.1');
    const behind = await status();
    const old = asArray(get(behind, 'game', 'runtimes')).find((one) => get(one, 'pid') === stale);
    assert.deepEqual(
      [get(old, 'ofThisProject'), get(old, 'reachable'), get(old, 'addonIsStale')],
      [true, true, true],
      JSON.stringify(behind),
    );
    assert.equal(
      get(behind, 'game', 'runtimeConnected'),
      false,
      `nor a game on another release's addon: ${JSON.stringify(behind)}`,
    );

    const own = await game(mine);
    const beside = await status();
    const ours = asArray(get(beside, 'game', 'runtimes')).find((one) => get(one, 'pid') === own);
    assert.equal(get(ours, 'ofThisProject'), true, JSON.stringify(beside));
    assert.equal(
      get(beside, 'game', 'runtimeConnected'),
      true,
      `this project's game counts: ${JSON.stringify(beside)}`,
    );
  } finally {
    await server.stop();
    for (const answering of listening) {
      answering.close();
    }
    for (const child of children) {
      child.kill();
    }
    sweep(mine);
    sweep(theirs);
    sweep(runtimeDir);
  }
}
