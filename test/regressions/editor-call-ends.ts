import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WebSocket } from 'ws';
import { EditorClosing } from '../../src/bridge-errors.js';
import { EDITOR_REQUEST_BYTES } from '../../src/bridge-messages.js';
import { errorMessage } from '../../src/errors.js';
import { createBridge, type GodotBridge } from '../../src/godot-bridge.js';
import { numbering, PendingRequests } from '../../src/pending-requests.js';
import { asString, get } from '../support/json.js';
import { type JsonRpcMessage, textOf } from '../support/json-rpc.js';
import { endedWith } from '../support/regression/client-requests.js';
import {
  connectFake,
  FakeSocket,
  greetAsAStandInEditor,
  saysHello,
  untilTheEditorIsGone,
} from '../support/regression/fake-editor.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { reservePort, ServerProcess } from '../support/server.js';

function invocationsOn(socket: FakeSocket): { id: string; tool: string }[] {
  return socket.sent
    .map((payload) => JSON.parse(String(payload)) as unknown)
    .filter((payload) => get(payload, 'type') === 'tool_invoke')
    .map((payload) => ({ id: asString(get(payload, 'id')), tool: asString(get(payload, 'tool')) }));
}

function answersCall(socket: FakeSocket, nth: number, fields: Record<string, unknown>): void {
  const id = invocationsOn(socket)[nth]?.id;
  assert.ok(id !== undefined, `the editor was sent call ${String(nth)}`);
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'tool_result', id, ...fields })));
}

function bridgeWithAnEditor(): { bridge: GodotBridge; socket: FakeSocket } {
  const bridge = createBridge(0, 20_000, '127.0.0.1');
  const socket = new FakeSocket('editor');
  connectFake(bridge, socket);
  saysHello(socket, process.cwd());
  return { bridge, socket };
}

export async function testAWaitingRequestSettlesOnce(): Promise<void> {
  const table = new PendingRequests<number, string, string>();
  let lateCalls = 0;
  const late = (): Error => {
    lateCalls += 1;
    return new Error('late');
  };

  const first = table.wait(1, 10_000, late);
  assert.equal(table.answer(1, 'a'), true);
  assert.equal(await first, 'a');
  assert.deepEqual(table.waiting(), [], 'an answered wait is gone');
  assert.equal(lateCalls, 0, 'and its deadline is not left running');
  assert.equal(table.answer(1, 'b'), false, 'a second answer finds nothing waiting');
  assert.equal(table.fail(1, new Error('after')), false, 'and so does a failure');
  assert.equal(await first, 'a', 'the first answer is kept');

  const refused = new Error('no');
  const second = table.wait(2, 10_000, late);
  assert.equal(table.fail(2, refused), true);
  await assert.rejects(second, (error: unknown) => error === refused);
  assert.deepEqual(table.waiting(), []);

  const began = Date.now();
  const third = table.wait(3, 40, () => new Error('late 3'));
  await assert.rejects(third, /late 3/);
  assert.ok(Date.now() - began >= 30, 'the deadline error is made when the deadline comes');
  assert.deepEqual(table.waiting(), []);
  assert.equal(table.answer(3, 'x'), false, 'an answer after the deadline finds nothing waiting');

  const dropped = new Error('dropped');
  const ended: string[] = [];
  const outcomes = ['d', 'e', 'f'].map((tag, at) =>
    table.wait(4 + at, 10_000, late, tag).catch((error: unknown) => {
      assert.equal(error, dropped, 'every wait is dropped with the one error');
      ended.push(tag);
    }),
  );
  assert.deepEqual(table.waiting(), ['d', 'e', 'f'], 'the tags, oldest first');
  table.drop(dropped);
  await Promise.all(outcomes);
  assert.deepEqual(ended, ['d', 'e', 'f'], 'rejected oldest first');
  assert.deepEqual(table.waiting(), []);
  const seventh = table.wait(7, 10_000, late);
  assert.equal(table.answer(7, 'again'), true, 'a table is usable after a drop');
  assert.equal(await seventh, 'again');

  const eighth = table.wait(8, 10_000, late);
  assert.throws(() => table.wait(8, 10_000, late), /already waiting/);
  assert.deepEqual(table.waiting().length, 1, 'the first wait stays waiting');
  assert.equal(table.answer(8, 'kept'), true);
  assert.equal(await eighth, 'kept');
  assert.equal(lateCalls, 0, 'no deadline came but the one that was waited for');

  const count = numbering();
  assert.deepEqual([count(), count(), count()], [1, 2, 3]);
  assert.equal(numbering()(), 1, 'a count starts again with each');
  assert.equal(numbering(5)(), 5);
}

export async function testEveryEndOfAnEditorCallIsSaid(): Promise<void> {
  const oversized = bridgeWithAnEditor();
  const tooBig = await endedWith(
    oversized.bridge.invokeTool('scene_tree', { text: 'x'.repeat(EDITOR_REQUEST_BYTES) }),
  );
  assert.match(errorMessage(tooBig), /^The request is \d+ bytes, .* so it was not sent\.$/);
  assert.deepEqual(invocationsOn(oversized.socket), [], 'nothing was sent');
  assert.equal(oversized.bridge.getStatus().pendingRequests, 0, 'and no wait is left behind');

  const faulted = bridgeWithAnEditor();
  const hit = endedWith(faulted.bridge.invokeTool('scene_tree', {}));
  faulted.socket.readyState = 2;
  faulted.socket.emit('error', new Error('read ECONNRESET'));
  assert.equal(errorMessage(await hit), 'Godot disconnected during request: read ECONNRESET');
  assert.equal(faulted.bridge.isConnected(), false);
  assert.equal(faulted.bridge.getStatus().pendingRequests, 0);

  const closed = bridgeWithAnEditor();
  const counted = endedWith(closed.bridge.invokeTool('scene_tree', {}));
  const uncounted = endedWith(closed.bridge.invokeTool('scene_info', {}, { counted: false }));
  const inFlight = closed.bridge.requestsInFlight();
  assert.deepEqual(
    inFlight.map((call) => call.tool),
    ['scene_tree'],
    'only the counted call is in flight',
  );
  assert.equal(typeof inFlight[0]?.startedAt, 'number');
  closed.socket.emit('close', 1006, Buffer.from(''));
  assert.equal(errorMessage(await counted), 'Godot disconnected during request');
  assert.equal(errorMessage(await uncounted), 'Godot disconnected during request');

  const stopped = bridgeWithAnEditor();
  const held = endedWith(stopped.bridge.invokeTool('scene_tree', {}));
  await stopped.bridge.stop();
  assert.equal(errorMessage(await held), 'GodotBridge stopped');

  const early = createBridge(0, 1000, '127.0.0.1');
  const quietSocket = new FakeSocket('early');
  connectFake(early, quietSocket);
  assert.equal(errorMessage(await endedWith(early.invokeTool('scene_tree', {}))), 'Godot is not connected');
  assert.deepEqual(invocationsOn(quietSocket), [], 'a call before the greeting sends nothing');

  const replies = bridgeWithAnEditor();
  const busy = replies.bridge.invokeTool('scene_tree', {});
  answersCall(replies.socket, 0, { success: false, busy: true, busyWith: 'scanning its files' });
  assert.equal(
    await cameTrue(() => invocationsOn(replies.socket).length === 2),
    true,
    'a busy editor is asked again',
  );
  answersCall(replies.socket, 1, { success: true, result: { second: true } });
  assert.deepEqual(await busy, { second: true }, 'and the second reply is the answer');

  const quitting = endedWith(replies.bridge.invokeTool('scene_tree', {}));
  answersCall(replies.socket, 2, { success: false, closing: true });
  const closing = await quitting;
  assert.ok(closing instanceof EditorClosing, String(closing));
  assert.equal(errorMessage(closing), 'The editor is quitting, so scene_tree was not run.');

  const refusedByTheEditor = endedWith(replies.bridge.invokeTool('scene_tree', {}));
  answersCall(replies.socket, 3, { success: false, error: 'no such node' });
  assert.equal(errorMessage(await refusedByTheEditor), 'no such node');

  const failedWithNoWord = endedWith(replies.bridge.invokeTool('scene_tree', {}));
  answersCall(replies.socket, 4, { success: false });
  assert.equal(errorMessage(await failedWithNoWord), 'Tool scene_tree failed');
}

export async function testALostConnectionIsNotSaidToBeTheEditorsAnswer(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lost-connection-'));
  const bridgePort = await reservePort();
  const server = new ServerProcess({
    env: { GDHARNESS_BRIDGE_PORT: String(bridgePort), GDHARNESS_PROJECT: project },
  });
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    await server.initialize('regression-test');
    const asked = (): Promise<JsonRpcMessage> =>
      server.request(
        'tools/call',
        {
          name: 'resource_edit',
          arguments: { projectPath: project, resourcePath: 'res://ui.tres', op: 'modify', properties: {} },
        },
        30_000,
      );

    let dropping = false;
    editor = await greetAsAStandInEditor(server, bridgePort, project, (socket, id) => {
      if (dropping) {
        socket.terminate();
      } else {
        socket.send(JSON.stringify({ type: 'tool_result', id, success: true, result: { ok: true } }));
      }
    });
    dropping = true;
    const lost = textOf(await asked()) ?? '';
    assert.match(
      lost,
      /^The connection to the editor was lost during resource_edit modify: Godot disconnected/,
      lost,
    );
    assert.doesNotMatch(lost, /answered/, 'a dropped connection is not an answer');

    await untilTheEditorIsGone(server, editor);
    editor = await greetAsAStandInEditor(server, bridgePort, project, (socket, id) => {
      socket.send(JSON.stringify({ type: 'tool_result', id, success: false, error: 'no such node' }));
    });
    assert.match(
      textOf(await asked()) ?? '',
      /^The editor answered resource_edit modify with an error: no such node/,
      'an error the editor sent is its answer',
    );
  } finally {
    editor?.terminate();
    await server.stop();
    rmSync(project, { recursive: true, force: true });
  }
}
