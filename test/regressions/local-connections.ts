import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { announceBridge, announcementPath } from '../../src/bridge-announce.js';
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
  'var left: int = 9000\nvar client: Client = Client.new()\n\n\nfunc _initialize() -> void:\n' +
  '\troot.add_child(client)\n\tvar _a: int = client.tool_requested.connect(_on_call)\n' +
  '\tvar _b: int = client.server_named.connect(_on_named)\n\tclient.connect_to_server()\n\n\n' +
  'func _on_call(id: String, tool: String, _args: Dictionary, _asked: Dictionary) -> void:\n' +
  '\t_note("res://ran.txt", tool)\n\tclient.send_tool_result(id, true, { "ran": tool })\n\n\n' +
  'func _on_named(version: String) -> void:\n\t_note("res://named.txt", version)\n\n\n' +
  'func _note(path: String, line: String) -> void:\n' +
  '\tvar mode: FileAccess.ModeFlags = FileAccess.READ_WRITE if FileAccess.file_exists(path) else FileAccess.WRITE\n' +
  '\tvar file: FileAccess = FileAccess.open(path, mode)\n\tfile.seek_end()\n\tvar _w: bool = file.store_line(line)\n\n\n' +
  'func _process(_delta: float) -> bool:\n\tOS.delay_msec(10)\n\tleft -= 1\n\treturn left < 0\n';

function noted(project: string, name: string): string[] {
  const path = join(project, name);
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
}

async function until(holds: () => boolean, what: string): Promise<void> {
  for (let waited = 0; !holds() && waited < 60_000; waited += 50) {
    await delay(50);
  }
  assert.ok(holds(), what);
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

export async function testTheEditorAddonProvesTheKeyOfTheAnnouncedBridge(): Promise<void> {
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
    assert.deepEqual(await bridge.invokeTool('asked_by_the_server', {}), { ran: 'asked_by_the_server' });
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
  let server = new ServerProcess({ env: { ...env, GDHARNESS_BRIDGE_PORT: String(port) } });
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
    await until(() => noted(project, 'named.txt').length === 1, 'the server proves its key to the addon');

    await server.stop();
    server = new ServerProcess({ env: { ...env, GDHARNESS_BRIDGE_PORT: String(port) } });
    await server.initialize('regression-test');
    await until(() => noted(project, 'named.txt').length === 2, 'the restarted server proves its new key');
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

async function aPretender(port: number, readyWith: Record<string, string>, closesWith?: number) {
  const server = createServer();
  const sockets = new WebSocketServer({ server });
  const heard: Record<string, unknown>[] = [];
  const headers: IncomingHttpHeaders[] = [];
  sockets.on('connection', (socket, request) => {
    headers.push(request.headers);
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      assert.ok(isRecord(message));
      heard.push(message);
      if (message['type'] === 'godot_ready' && closesWith !== undefined) {
        socket.close(closesWith);
      } else if (message['type'] === 'godot_ready') {
        socket.send(JSON.stringify({ type: 'server_ready', ...readyWith }));
        socket.send(JSON.stringify({ type: 'tool_invoke', id: '1', tool: 'edit_script', args: {} }));
      }
    });
  });
  await new Promise<void>((settle) => {
    server.listen(port, '127.0.0.1', settle);
  });
  return {
    headers,
    heard,
    answer: () => heard.find((message) => message['type'] === 'tool_result'),
    stopListening: () => {
      server.close();
    },
    close: () => {
      for (const socket of sockets.clients) {
        socket.terminate();
      }
      server.close();
    },
  };
}

function anEditorProject(prefix: string): string {
  const project = aProject(prefix);
  installAddons(project);
  writeFileSync(join(project, 'dial.gd'), DIAL);
  mkdirSync(join(project, '.godot'), { recursive: true });
  return project;
}

function dialFrom(godotPath: string, project: string, env: Record<string, string>, port: number) {
  const editor = spawnHidden(godotPath, ['--headless', '--path', project, '-s', 'res://dial.gd'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, ...env, GDHARNESS_BRIDGE_PORT: String(port) },
  });
  let said = '';
  editor.stderr.on('data', (chunk: Buffer) => {
    said += String(chunk);
  });
  return { editor, said: () => said };
}

async function theAddonLeavesAPretender(sameAddress: boolean): Promise<void> {
  const godotPath = engineOr('editor beside a listener without the key');
  if (godotPath === undefined) {
    return;
  }
  const project = anEditorProject('gdharness-pretender-');
  const { home, env } = aHome();
  const port = await reservePort();
  const pretender = await aPretender(port, { version: SERVER_VERSION, proof: 'a'.repeat(64) });
  const bridge = createBridge(sameAddress ? port : 0, 1000, '127.0.0.1', project);
  const { editor } = dialFrom(godotPath, project, env, port);
  try {
    await until(() => pretender.answer() !== undefined, 'the addon answers the call');
    assert.equal(pretender.answer()?.['success'], false);
    assert.match(
      text(pretender.answer()?.['error']),
      /did not show this project's key.*edit_script was not run/s,
    );
    assert.deepEqual(noted(project, 'ran.txt'), []);
    assert.deepEqual(noted(project, 'named.txt'), []);

    if (sameAddress) {
      pretender.stopListening();
    }
    await bridge.start();
    await announceBridge(project, { host: '127.0.0.1', port: bridge.port, version: SERVER_VERSION });
    await until(() => bridge.isConnected(), 'the addon reaches the server that has the key');
    assert.deepEqual(await bridge.invokeTool('asked_by_the_server', {}), { ran: 'asked_by_the_server' });
    assert.deepEqual(noted(project, 'ran.txt'), ['asked_by_the_server']);
  } finally {
    editor.kill();
    pretender.close();
    await bridge.stop();
    sweep(project);
    sweep(home);
  }
}

export async function testTheEditorAddonRunsNothingForAListenerWithoutTheKeyAndMovesToTheServer(): Promise<void> {
  await theAddonLeavesAPretender(false);
}

export async function testTheEditorAddonReachesTheServerThatTakesTheDefaultPort(): Promise<void> {
  await theAddonLeavesAPretender(true);
}

export async function testTheEditorAddonNamesItsVersionToAServerWithoutProofsAndRunsNothing(): Promise<void> {
  const godotPath = engineOr('editor beside a server without proofs');
  if (godotPath === undefined) {
    return;
  }
  const project = anEditorProject('gdharness-unproven-');
  const { home, env } = aHome();
  const port = await reservePort();
  const older = await aPretender(port, { version: '1.4.79' });
  await announceBridge(project, { host: '127.0.0.1', port, version: '1.4.79' });
  const { editor, said } = dialFrom(godotPath, project, env, port);
  try {
    await until(() => older.answer() !== undefined, 'the addon answers the call');
    assert.equal(older.heard[0]?.['addon_version'], SERVER_VERSION);
    assert.match(text(older.answer()?.['error']), /Reconnect the MCP server/);
    const warned = (): string | undefined =>
      said()
        .split(/\r?\n/)
        .find((line) => line.includes("did not show this project's key"));
    await until(() => warned() !== undefined, `the editor log says why: ${said()}`);
    assert.equal(
      warned(),
      `WARNING: [gdharness] ws://127.0.0.1:${port}/godot: The server did not show this project's key, so nothing it asks is run. Reconnect the MCP server, and if it already runs the same gdharness release as the addon, restart the editor too.`,
    );
    assert.equal(older.headers[0]?.['x-gdharness-key'], undefined, 'the key itself is not sent');
    assert.match(text(older.headers[0]?.['x-gdharness-proof']), /^[0-9a-f]{64}$/);
    assert.deepEqual(noted(project, 'ran.txt'), []);
    assert.deepEqual(noted(project, 'named.txt'), []);
  } finally {
    editor.kill();
    older.close();
    sweep(project);
    sweep(home);
  }
}

function aHandshake(key: string, port: number) {
  const nonce = randomBytes(32).toString('hex');
  const proofOf = (side: string): string =>
    createHmac('sha256', key).update(`gdharness-${side}\n${nonce}\n${port}`).digest('hex');
  return {
    handshake: {
      'x-gdharness-nonce': nonce,
      'x-gdharness-proof': `${'0'.repeat(64)}, ${proofOf('editor')}`,
    },
    serverProof: proofOf('server'),
  };
}

function keyOf(project: string): string {
  return text(get(JSON.parse(readFileSync(announcementPath(project), 'utf8')), 'key'));
}

export async function testAProofOfTheKeyHoldsOnlyForThePortItWasMadeFor(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-bridge-proof-'));
  mkdirSync(join(project, '.godot'));
  const opened: WebSocket[] = [];
  const bridges: ReturnType<typeof createBridge>[] = [];
  try {
    for (const host of ['0.0.0.0', '::', '127.0.0.1']) {
      const bridge = createBridge(0, 1000, host, project);
      bridges.push(bridge);
      await bridge.start();
      await announceBridge(project, { host, port: bridge.port, version: SERVER_VERSION });
      const key = text(get(JSON.parse(readFileSync(announcementPath(project), 'utf8')), 'key'));
      const { handshake, serverProof } = aHandshake(key, bridge.port);

      const editor = await anEditorAt(bridge.port, handshake);
      opened.push(editor.socket);
      const answered = new Promise<unknown>((settle) => {
        editor.socket.once('message', (raw: Buffer) => {
          settle(JSON.parse(String(raw)));
        });
      });
      editor.socket.send(JSON.stringify(greeting(project)));
      assert.equal(get(await answered, 'proof'), serverProof, host);

      const elsewhere = createBridge(0, 1000, '127.0.0.1', project);
      bridges.push(elsewhere);
      await elsewhere.start();
      const replayed = await anEditorAt(elsewhere.port, aHandshake(key, bridge.port).handshake);
      opened.push(replayed.socket);
      replayed.socket.send(JSON.stringify(greeting(project)));
      assert.equal(await replayed.closed, 4003, 'a handshake made for another port is not keyed');
    }
  } finally {
    for (const socket of opened) {
      socket.terminate();
    }
    for (const bridge of bridges) {
      await bridge.stop();
    }
    sweep(project);
  }
}

export async function testAHandshakeSentAgainIsNotKeyed(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-bridge-again-'));
  mkdirSync(join(project, '.godot'));
  const bridge = createBridge(0, 1000, '127.0.0.1', project);
  const opened: WebSocket[] = [];
  try {
    await bridge.start();
    await announceBridge(project, { host: '127.0.0.1', port: bridge.port, version: SERVER_VERSION });
    const { handshake } = aHandshake(keyOf(project), bridge.port);

    const editor = await anEditorAt(bridge.port, handshake);
    opened.push(editor.socket);
    editor.socket.send(JSON.stringify(greeting(project)));
    await until(() => bridge.isConnected(), 'the handshake is accepted the first time');
    editor.socket.close();
    await until(() => !bridge.isConnected(), 'the editor leaves');

    const again = await anEditorAt(bridge.port, handshake);
    opened.push(again.socket);
    again.socket.send(JSON.stringify(greeting(project)));
    assert.equal(await again.closed, 4003, 'the same handshake is not keyed twice');
  } finally {
    for (const socket of opened) {
      socket.terminate();
    }
    await bridge.stop();
    sweep(project);
  }
}

export async function testTheServerShowsItsProofAsItTurnsASecondEngineRunAway(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-bridge-one-shot-'));
  mkdirSync(join(project, '.godot'));
  const bridge = createBridge(0, 1000, '127.0.0.1', project);
  bridge.identifyEditorsWith((pid) => Promise.resolve(pid === 2 ? '--import' : null));
  const opened: WebSocket[] = [];
  try {
    await bridge.start();
    await announceBridge(project, { host: '127.0.0.1', port: bridge.port, version: SERVER_VERSION });
    const editor = await anEditorAt(bridge.port, bridgeKeyHeaders(project).headers);
    opened.push(editor.socket);
    editor.socket.send(JSON.stringify(greeting(project, { editor_pid: 1 })));
    await until(() => bridge.isConnected(), 'an editor holds the server');

    const { handshake, serverProof } = aHandshake(keyOf(project), bridge.port);
    const run = await anEditorAt(bridge.port, handshake);
    opened.push(run.socket);
    let reason = '';
    run.socket.on('close', (_code: number, said: Buffer) => {
      reason = String(said);
    });
    run.socket.send(JSON.stringify(greeting(project, { editor_pid: 2 })));
    assert.equal(await run.closed, 4002);
    assert.equal(reason.split(' ')[0], serverProof, reason);
  } finally {
    for (const socket of opened) {
      socket.terminate();
    }
    await bridge.stop();
    sweep(project);
  }
}

export async function testAServerWithTheKeyStopsAnEngineRunFromDialling(): Promise<void> {
  const godotPath = engineOr('engine run turned away by the server with the key');
  if (godotPath === undefined) {
    return;
  }
  const project = anEditorProject('gdharness-turned-away-');
  const served = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-served-'));
  const { home, env } = aHome();
  const bridge = createBridge(0, 1000, '127.0.0.1', served);
  bridge.identifyEditorsWith(() => Promise.resolve('--script'));
  let editor: ReturnType<typeof dialFrom>['editor'] | null = null;
  try {
    await bridge.start();
    await announceBridge(project, { host: '127.0.0.1', port: bridge.port, version: SERVER_VERSION });
    editor = dialFrom(godotPath, project, env, bridge.port).editor;
    await until(() => bridge.getStatus().turnedAway !== undefined, 'the run is turned away');
    const first = bridge.getStatus().turnedAway?.at;
    // Longer than the addon's first two waits before it dials again.
    await delay(12_000);
    assert.equal(bridge.getStatus().turnedAway?.at, first, 'and does not dial again');
  } finally {
    editor?.kill();
    await bridge.stop();
    sweep(project);
    sweep(served);
    sweep(home);
  }
}

export async function testAListenerWithoutTheKeyCannotStopTheEditorDialling(): Promise<void> {
  const godotPath = engineOr('editor closed as a one-shot by a listener without the key');
  if (godotPath === undefined) {
    return;
  }
  const project = anEditorProject('gdharness-closed-');
  const { home, env } = aHome();
  const port = await reservePort();
  const pretender = await aPretender(port, {}, 4002);
  const bridge = createBridge(port, 1000, '127.0.0.1', project);
  const { editor } = dialFrom(godotPath, project, env, port);
  try {
    await until(() => pretender.heard.length > 0, 'the addon dials the listener');
    pretender.close();
    await bridge.start();
    await announceBridge(project, { host: '127.0.0.1', port: bridge.port, version: SERVER_VERSION });
    await until(() => bridge.isConnected(), 'the addon reaches the server that has the key');
  } finally {
    editor.kill();
    pretender.close();
    await bridge.stop();
    sweep(project);
    sweep(home);
  }
}
