import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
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
import { parseTextContent } from '../support/json-rpc.js';
import { aProject, engineOr } from '../support/regression/locked-project.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

interface Heard {
  readonly socket: WebSocket;
  readonly closed: Promise<number>;
}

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
  writeFileSync(
    join(project, 'dial.gd'),
    'extends SceneTree\n\nconst Client = preload("res://addons/gdharness_editor/bridge_client.gd")\n' +
      'var left: int = 3000\n\n\nfunc _initialize() -> void:\n\tvar client: Client = Client.new()\n' +
      '\troot.add_child(client)\n\tclient.connect_to_server()\n\n\n' +
      'func _process(_delta: float) -> bool:\n\tOS.delay_msec(10)\n\tleft -= 1\n\treturn left < 0\n',
  );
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
