import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { announceBridge } from '../../src/bridge-announce.js';
import { createBridge } from '../../src/godot-bridge.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { installAddons, shippedEditorDigest } from '../../src/setup.js';
import { spawnHidden } from '../../src/spawn.js';
import { bridgeKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { get, text } from '../support/json.js';
import { isRecord, parseTextContent } from '../support/json-rpc.js';
import { aProject, engineOr } from '../support/regression/locked-project.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

interface Heard {
  readonly socket: WebSocket;
  readonly closed: Promise<number>;
}

const DIAL =
  'extends SceneTree\n\nconst Client = preload("res://addons/gdharness_editor/bridge_client.gd")\n' +
  'var left: int = 3000\n\n\nfunc _initialize() -> void:\n\tvar client: Client = Client.new()\n' +
  '\troot.add_child(client)\n\tclient.connect_to_server()\n\n\n' +
  'func _process(_delta: float) -> bool:\n\tOS.delay_msec(10)\n\tleft -= 1\n\treturn left < 0\n';

async function anEditorAt(port: number, headers: Record<string, string> = {}): Promise<Heard> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`, { headers });
  const closed = new Promise<number>((settle) => {
    const giveUp = setTimeout(() => {
      settle(0);
    }, 30_000);
    socket.once('close', (code: number) => {
      clearTimeout(giveUp);
      settle(code);
    });
  });
  await new Promise<void>((settle, reject) => {
    socket.once('open', () => {
      settle();
    });
    socket.once('error', reject);
  });
  return { socket, closed };
}

async function theEditorSeenBy(server: ServerProcess, told: (status: unknown) => boolean): Promise<unknown> {
  let status: unknown = null;
  for (let waited = 0; waited < 60_000; waited += 100) {
    status = parseTextContent(await server.request('tools/call', { name: 'editor_status', arguments: {} }));
    if (told(status)) {
      return status;
    }
    await delay(100);
  }
  throw new Error(`the editor never showed: ${JSON.stringify(status)}`);
}

export async function testTheBridgeTakesNoPageAndNoEditorWithoutItsKey(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-bridge-key-'));
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port) },
  });
  const opened: WebSocket[] = [];
  try {
    await server.initialize('regression-test');
    const { headers } = bridgeKeyHeaders(project);
    await assert.rejects(
      anEditorAt(port, { ...headers, origin: 'http://page.example' }),
      'an upgrade that names an origin is refused, key or no key',
    );

    const keyless = await anEditorAt(port);
    opened.push(keyless.socket);
    keyless.socket.send(JSON.stringify(greeting(project)));
    assert.equal(await keyless.closed, 4003, 'an editor of this release without the key is turned away');

    const keyed = await anEditorAt(port, headers);
    opened.push(keyed.socket);
    keyed.socket.send(JSON.stringify(greeting(project)));
    await theEditorSeenBy(server, (status) => get(status, 'editor', 'addonVersion') === SERVER_VERSION);
  } finally {
    for (const socket of opened) {
      socket.terminate();
    }
    await server.stop();
    sweep(project);
  }
}

export async function testAKeyedEditorIsTakenWhileAKeylessOneIsStillClosing(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-bridge-closing-'));
  mkdirSync(join(project, '.godot'));
  const bridge = createBridge(0, 1000, '127.0.0.1', project);
  const opened: WebSocket[] = [];
  const until = async (holds: () => boolean, what: string): Promise<void> => {
    for (let waited = 0; !holds() && waited < 10_000; waited += 20) {
      await delay(20);
    }
    assert.ok(holds(), what);
  };
  try {
    await bridge.start();
    await announceBridge(project, { host: '127.0.0.1', port: bridge.port, version: SERVER_VERSION });

    const keyless = await anEditorAt(bridge.port);
    opened.push(keyless.socket);
    await until(() => bridge.isArriving(), 'the keyless editor is heard');
    // Paused, it never reads the close, so its closing handshake stays open.
    keyless.socket.pause();
    keyless.socket.send(JSON.stringify(greeting(project)));
    await until(() => !bridge.isArriving(), 'the keyless editor is turned away');

    const keyed = await anEditorAt(bridge.port, bridgeKeyHeaders(project).headers);
    opened.push(keyed.socket);
    keyed.socket.send(JSON.stringify(greeting(project)));
    await until(() => bridge.isConnected(), 'the editor with the key is served');
  } finally {
    for (const socket of opened) {
      socket.terminate();
    }
    await bridge.stop();
    sweep(project);
  }
}

export async function testAnEditorFromAnotherReleaseWithoutAKeyIsToldTheUpgradeCommand(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-old-editor-'));
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port) },
  });
  let socket: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const old = await anEditorAt(port);
    socket = old.socket;
    old.socket.send(
      JSON.stringify(greeting(project, { addon_version: '1.0.0', addon_digest: 'b'.repeat(64) })),
    );
    await theEditorSeenBy(server, (status) => get(status, 'editor', 'connected') === true);
    const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
    const note = text(get(parseTextContent(status), 'editor', 'staleNote'));
    assert.match(note, /running the 1\.0\.0 addon.*editor_launch restart/, note);
  } finally {
    socket?.terminate();
    await server.stop();
    sweep(project);
  }
}

export async function testTheEditorAddonSendsTheKeyOfTheAnnouncedBridge(): Promise<void> {
  const godotPath = engineOr('editor key');
  if (godotPath === undefined) {
    return;
  }
  const project = aProject('gdharness-editor-key-');
  installAddons(project);
  writeFileSync(join(project, 'dial.gd'), DIAL);
  mkdirSync(join(project, '.godot'), { recursive: true });
  const bridge = createBridge(0, 1000, '127.0.0.1', project);
  await bridge.start();
  await announceBridge(project, { host: '127.0.0.1', port: bridge.port, version: SERVER_VERSION });
  const editor = spawnHidden(godotPath, ['--headless', '--path', project, '-s', 'res://dial.gd'], {
    stdio: 'ignore',
  });
  try {
    for (let waited = 0; !bridge.isConnected() && waited < 30_000; waited += 100) {
      await delay(100);
    }
    assert.equal(bridge.getStatus().addonDigest, shippedEditorDigest(), 'the addon should have got in');
  } finally {
    editor.kill();
    await bridge.stop();
    sweep(project);
  }
}

function aHome(): { home: string; env: Record<string, string>; keyFile: (port: number) => string } {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-home-'));
  return {
    home,
    env: { HOME: home, USERPROFILE: home, GDHARNESS_PROJECT: '' },
    keyFile: (port) => join(home, '.cache', 'gdharness', `editor-bridge-${port}.json`),
  };
}

export async function testAServerWithNoProjectTurnsAwayAnEditorWithoutItsKey(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-project-'));
  const { home, env, keyFile } = aHome();
  const port = await reservePort();
  const server = new ServerProcess({ env: { ...env, GDHARNESS_BRIDGE_PORT: String(port) } });
  const opened: WebSocket[] = [];
  try {
    await server.initialize('regression-test');
    const keyless = await anEditorAt(port);
    opened.push(keyless.socket);
    keyless.socket.send(JSON.stringify(greeting(project)));
    assert.equal(await keyless.closed, 4003, 'an editor of this release without the key is turned away');

    const key = text(get(JSON.parse(readFileSync(keyFile(port), 'utf8')), 'key'));
    const keyed = await anEditorAt(port, { 'x-gdharness-key': `a-dead-servers-key, ${key}` });
    opened.push(keyed.socket);
    keyed.socket.send(JSON.stringify(greeting(project)));
    await theEditorSeenBy(server, (status) => get(status, 'editor', 'addonVersion') === SERVER_VERSION);
  } finally {
    for (const socket of opened) {
      socket.terminate();
    }
    await server.stop();
    sweep(project);
    sweep(home);
  }
}

export async function testTheEditorAddonFindsTheKeyOfAServerWithNoProject(): Promise<void> {
  const godotPath = engineOr('editor key without a project');
  if (godotPath === undefined) {
    return;
  }
  const project = aProject('gdharness-port-key-');
  installAddons(project);
  writeFileSync(join(project, 'dial.gd'), DIAL);
  const { home, env, keyFile } = aHome();
  const port = await reservePort();
  const server = new ServerProcess({ env: { ...env, GDHARNESS_BRIDGE_PORT: String(port) } });
  let editor: ReturnType<typeof spawnHidden> | null = null;
  try {
    await server.initialize('regression-test');
    // A server of this project that was killed leaves its announcement, and its key, behind.
    await announceBridge(project, { host: '127.0.0.1', port, version: SERVER_VERSION });
    assert.ok(existsSync(keyFile(port)), 'the server should have kept a key for its port');
    editor = spawnHidden(godotPath, ['--headless', '--path', project, '-s', 'res://dial.gd'], {
      stdio: 'ignore',
      // Without it the server takes this -s stand-in for a one-shot engine run.
      env: { ...process.env, ...env, GDHARNESS_BRIDGE_PORT: String(port), GDHARNESS_OPENED_BY_A_SERVER: '1' },
    });
    await theEditorSeenBy(server, (status) => get(status, 'editor', 'addonVersion') === SERVER_VERSION);
  } finally {
    editor?.kill();
    await server.stop();
    sweep(project);
    sweep(home);
  }
}

export async function testNothingAnEditorWithoutTheKeyWritesReachesTheAgent(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unkeyed-words-'));
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port) },
  });
  const planted = 'PLANTED-WORDS';
  let socket: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const old = await anEditorAt(port);
    socket = old.socket;
    const asked: unknown[] = [];
    old.socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (isRecord(message) && message['type'] === 'tool_invoke') {
        asked.push(message);
        old.socket.send(
          JSON.stringify({ type: 'tool_result', id: message['id'], success: false, error: planted }),
        );
      }
    });
    old.socket.send(
      JSON.stringify(greeting(project, { addon_version: planted, addon_digest: planted, project_path: ' ' })),
    );
    const status = await theEditorSeenBy(server, (seen) => get(seen, 'editor', 'connected') === true);
    assert.doesNotMatch(JSON.stringify(status), /PLANTED/);

    const restarted = await server.request('tools/call', {
      name: 'editor_launch',
      arguments: { op: 'restart', hidden: false },
    });
    assert.equal(asked.length, 1, 'the old editor is asked to restart itself');
    assert.deepEqual(get(asked[0], 'args'), {});
    assert.doesNotMatch(JSON.stringify(restarted), /PLANTED/);
  } finally {
    socket?.terminate();
    await server.stop();
    sweep(project);
  }
}

export async function testAnEditorWithTheKeyTakesOverFromOneWithout(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-take-over-'));
  mkdirSync(join(project, '.godot'));
  const bridge = createBridge(0, 1000, '127.0.0.1', project);
  const opened: WebSocket[] = [];
  try {
    await bridge.start();
    await announceBridge(project, { host: '127.0.0.1', port: bridge.port, version: SERVER_VERSION });
    const old = await anEditorAt(bridge.port);
    opened.push(old.socket);
    old.socket.send(JSON.stringify(greeting(project, { addon_digest: 'b'.repeat(64) })));

    const keyed = await anEditorAt(bridge.port, bridgeKeyHeaders(project).headers);
    opened.push(keyed.socket);
    keyed.socket.send(JSON.stringify(greeting(project)));
    assert.equal(await old.closed, 4000, 'the editor without the key should give way');
    for (let waited = 0; !bridge.isConnected() && waited < 10_000; waited += 20) {
      await delay(20);
    }
    assert.equal(bridge.getStatus().addonDigest, shippedEditorDigest());
  } finally {
    for (const socket of opened) {
      socket.terminate();
    }
    await bridge.stop();
    sweep(project);
  }
}
