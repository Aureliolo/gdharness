import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { WebSocket } from 'ws';
import { errorMessage } from '../../src/errors.js';
import { createBridge } from '../../src/godot-bridge.js';
import { portKeyHeaders } from '../support/bridge-key.js';
import { greeting } from '../support/greeting.js';
import { asString, get } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { connectFake, FakeSocket, saysHello } from '../support/regression/fake-editor.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testATurnedAwayEditorLeavesTheServerUp(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), `gdharness-turned-away-${'mine'.repeat(20)}-`));
  const port = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_BRIDGE_PORT: String(port) },
  });
  let socket: WebSocket | null = null;
  try {
    await server.initialize('regression-test');
    const opened = new WebSocket(`ws://127.0.0.1:${port}/godot`, portKeyHeaders(port));
    socket = opened;
    await new Promise<void>((settle, reject) => {
      opened.once('open', () => {
        settle();
      });
      opened.once('error', reject);
    });
    const closed = new Promise<{ code: number; reason: string }>((settle) => {
      opened.once('close', (code: number, reason: Buffer) => {
        settle({ code, reason: String(reason) });
      });
    });
    opened.send(JSON.stringify(greeting(join(tmpdir(), `gdharness-turned-away-${'theirs'.repeat(15)}`))));
    const { code, reason } = await closed;
    assert.equal(code, 4001, `turned away as another project's editor: ${code} ${reason}`);
    assert.ok(reason.endsWith(basename(project)), `naming this project's folder: ${reason}`);
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    assert.equal(
      get(status, 'editor', 'port'),
      port,
      `and the server is still up: ${JSON.stringify(status)}`,
    );
  } finally {
    socket?.close();
    await server.stop();
    sweep(project);
  }
}

export async function testABridgeStopsPromptlyWithASilentEditor(): Promise<void> {
  const bridge = createBridge(0, 1000, '127.0.0.1');
  await bridge.start();
  const client = createConnection(bridge.port, '127.0.0.1');
  try {
    await new Promise<void>((settle) => {
      client.once('connect', () => {
        settle();
      });
    });
    const answered = new Promise<string>((settle) => {
      client.once('data', (data: Buffer) => {
        settle(data.toString().split('\r\n')[0] ?? '');
      });
    });
    client.write(
      'GET /godot HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${Buffer.from('the sample nonce').toString('base64')}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    );
    assert.equal(await answered, 'HTTP/1.1 101 Switching Protocols', 'the socket upgraded');
    const began = performance.now();
    await bridge.stop();
    const took = performance.now() - began;
    assert.ok(took < 5000, `stop() ended a silent socket within the grace: ${String(Math.round(took))} ms`);
  } finally {
    client.destroy();
  }
}

export async function testABridgeOnAnIpv6HostTakesItsEditors(): Promise<void> {
  const bridge = createBridge(0, 1000, '::1');
  await bridge.start();
  const client = createConnection(bridge.port, '::1');
  try {
    await new Promise<void>((settle) => {
      client.once('connect', () => {
        settle();
      });
    });
    const answered = new Promise<string>((settle) => {
      client.once('data', (data: Buffer) => {
        settle(data.toString().split('\r\n')[0] ?? '');
      });
      client.once('close', () => {
        settle('closed with no answer');
      });
    });
    client.write(
      `GET /godot HTTP/1.1\r\nHost: [::1]:${String(bridge.port)}\r\nUpgrade: websocket\r\n` +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${Buffer.from('the sample nonce').toString('base64')}\r\n` +
        'Sec-WebSocket-Version: 13\r\n\r\n',
    );
    assert.equal(await answered, 'HTTP/1.1 101 Switching Protocols', 'an editor on ::1 is upgraded');
  } finally {
    client.destroy();
    await bridge.stop();
  }
}

export async function testAProcessTurnedAwayRaisesNoConnection(): Promise<void> {
  const raised = (bridge: ReturnType<typeof createBridge>): string[] => {
    const seen: string[] = [];
    bridge.on('godot_connected', () => {
      seen.push(bridge.isConnected() ? 'connected' : 'not connected');
    });
    return seen;
  };
  const gate = createBridge(0, 1000, '127.0.0.1');
  gate.identifyEditorsWith(() => Promise.resolve('--import'));
  const gateSeen = raised(gate);
  const importer = new FakeSocket('import');
  connectFake(gate, importer);
  importer.emit('message', Buffer.from(JSON.stringify(greeting(process.cwd(), { editor_pid: 7 }))));
  await delay(50);
  assert.equal(importer.closedWith?.code, 4002, JSON.stringify(importer.closedWith));
  assert.deepEqual(gateSeen, [], 'no event for a process that was turned away');

  const editor = createBridge(0, 1000, '127.0.0.1');
  editor.identifyEditorsWith(() => Promise.resolve(undefined));
  const editorSeen = raised(editor);
  const real = new FakeSocket('editor');
  connectFake(editor, real);
  saysHello(real, process.cwd());
  await delay(50);
  assert.deepEqual(editorSeen, ['connected'], 'one event for an editor, once it is connected');
}

export function testAFrameFromASocketBeingClosedLeavesTheLiveEditor(): void {
  const bridge = createBridge(0, 1000, '127.0.0.1', 'D:/projects/mine');
  const theirs = new FakeSocket('theirs', 2);
  connectFake(bridge, theirs);
  saysHello(theirs, 'D:/projects/theirs');
  assert.equal(theirs.closedWith?.code, 4001, 'the other project is turned away');
  const mine = new FakeSocket('mine', 2);
  connectFake(bridge, mine);
  saysHello(mine, 'D:/projects/mine');
  assert.equal(bridge.isConnected(), true, 'the editor of this project connects');
  saysHello(theirs, 'D:/projects/theirs');
  assert.equal(mine.closedWith, null, `the live editor is left alone: ${JSON.stringify(mine.closedWith)}`);
  assert.equal(bridge.isConnected(), true);
}

export async function testAReplyOfTheWrongShapeIsRefusedAtOnce(): Promise<void> {
  const bridge = createBridge(0, 20_000, '127.0.0.1');
  const socket = new FakeSocket('editor');
  connectFake(bridge, socket);
  saysHello(socket, process.cwd());
  const began = Date.now();
  const outcome = bridge.invokeTool('scene_tree', {}).then(
    () => 'answered',
    (error: unknown) => errorMessage(error),
  );
  const asked = socket.sent
    .map((payload) => JSON.parse(String(payload)) as unknown)
    .find((payload) => get(payload, 'type') === 'tool_invoke');
  const id = asString(get(asked, 'id'));
  socket.emit(
    'message',
    Buffer.from(JSON.stringify({ type: 'tool_result', id, success: 'true', busy: 1, result: {} })),
  );
  assert.equal(
    await outcome,
    'The editor answered scene_tree with a reply gdharness cannot read: success is "true", not a boolean, busy is 1, not a boolean. Sending the call again gets the same reply.',
  );
  assert.ok(Date.now() - began < 5000, 'without waiting for the timeout');
  assert.deepEqual(bridge.getStatus().pendingRequests, 0, 'and nothing is left waiting');
}
