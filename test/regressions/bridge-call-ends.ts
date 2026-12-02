import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { WebSocket } from 'ws';
import { GodotDAPClient } from '../../src/dap_client.js';
import { errorMessage } from '../../src/errors.js';
import {
  createBridge,
  EDITOR_REQUEST_BYTES,
  EditorClosing,
  type GodotBridge,
} from '../../src/godot-bridge.js';
import { GodotLSPClient, LSPTimeout, normalizeLSPError } from '../../src/lsp_client.js';
import { numbering, PendingRequests } from '../../src/pending-requests.js';
import { runHidden } from '../../src/spawn.js';
import { asString, get } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import {
  connectFake,
  FakeSocket,
  greetAsAStandInEditor,
  saysHello,
} from '../support/regression/fake-editor.js';
import {
  type FramedPeerHandler,
  frameJsonRpc,
  portOf,
  takeByteFrame,
  withFramedPeer,
} from '../support/regression/fake-language-server.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import { delay } from '../support/regression/waiting.js';
import { listenOnAReservedPort, reservePort, ServerProcess } from '../support/server.js';

/** The tool calls a fake editor has been sent, in order. */
function invocationsOn(socket: FakeSocket): { id: string; tool: string }[] {
  return socket.sent
    .map((payload) => JSON.parse(String(payload)) as unknown)
    .filter((payload) => get(payload, 'type') === 'tool_invoke')
    .map((payload) => ({ id: asString(get(payload, 'id')), tool: asString(get(payload, 'tool')) }));
}

/** The fake editor answers the [param nth] call it was sent. */
function answersCall(socket: FakeSocket, nth: number, fields: Record<string, unknown>): void {
  const id = invocationsOn(socket)[nth]?.id;
  assert.ok(id !== undefined, `the editor was sent call ${String(nth)}`);
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'tool_result', id, ...fields })));
}

/** What a call that must fail failed with. */
async function endedWith(asked: Promise<unknown>): Promise<unknown> {
  try {
    await asked;
  } catch (error) {
    return error;
  }
  return assert.fail('the call was answered');
}

/** A bridge with a greeted fake editor on it. */
function bridgeWithAnEditor(): { bridge: GodotBridge; socket: FakeSocket } {
  const bridge = createBridge(0, 20_000, '127.0.0.1');
  const socket = new FakeSocket('editor');
  connectFake(bridge, socket);
  saysHello(socket, process.cwd());
  return { bridge, socket };
}

/**
 * A request waiting on a peer settles once, on its answer, a failure, its deadline or a drop, and a
 * reply for one that is not waiting changes nothing. The bridge and both framed clients wait here.
 */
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

/**
 * Every way a call to the editor ends says what happened: a call that could not be sent, one the
 * socket's error ended, one the socket's close ended, a stop, and each reply the editor gives.
 */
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

/** What a peer of the two framed clients was asked, and on which of its connections. */
interface HeardByAPeer {
  readonly message: Record<string, unknown>;
  readonly socket: Socket;
  readonly connection: number;
}

interface RecordingPeer {
  readonly sockets: Socket[];
  readonly heard: HeardByAPeer[];
  readonly onMessage: FramedPeerHandler;
  readonly onConnect: (socket: Socket) => void;
}

/** A framed peer that keeps what it heard and which connection each came in on, and answers as [param behave] says. */
function recordingPeer(
  behave: (heard: HeardByAPeer) => void,
  holdsOpen: (connection: number) => boolean = () => false,
): RecordingPeer {
  const sockets: Socket[] = [];
  const heard: HeardByAPeer[] = [];
  return {
    sockets,
    heard,
    onConnect: (socket) => {
      sockets.push(socket);
      // A socket nobody reads from never sees its peer's end, so it stays open from this side.
      if (holdsOpen(sockets.length - 1)) {
        socket.pause();
      }
    },
    onMessage: (message, socket) => {
      const one = { message, socket, connection: sockets.indexOf(socket) };
      heard.push(one);
      behave(one);
    },
  };
}

/** The last request the peer was asked under [param name]. */
function askedOf(peer: RecordingPeer, name: string): HeardByAPeer {
  const found = peer.heard.findLast((one) => (one.message['method'] ?? one.message['command']) === name);
  assert.ok(found !== undefined, `the peer was asked ${name}`);
  return found;
}

/** What a client of either protocol answers to [param name], reached through the call both build their requests with. */
function askedBy(client: GodotLSPClient | GodotDAPClient, name: string, waitMs: number): Promise<unknown> {
  const send: unknown = Reflect.get(client, 'sendRequest');
  assert.ok(typeof send === 'function', 'both clients build a request in sendRequest');
  const pending: unknown = Reflect.apply(send, client, [name, {}, waitMs]);
  assert.ok(pending instanceof Promise, 'sendRequest answers with a promise');
  return pending;
}

/** Runs [param work] with what the process says on stderr kept in the lines it is handed. */
async function heardOnStderr<T>(work: (lines: string[]) => Promise<T>): Promise<T> {
  const lines: string[] = [];
  const error = console.error;
  console.error = (...said: unknown[]): void => {
    lines.push(said.map(String).join(' '));
  };
  try {
    return await work(lines);
  } finally {
    console.error = error;
  }
}

/** The socket [param client] holds, with its writes failing as a broken pipe does until the returned call mends it. */
function breakTheWrites(client: GodotLSPClient | GodotDAPClient): () => void {
  const socket: unknown = Reflect.get(client, 'socket');
  assert.ok(socket instanceof Socket, 'the client holds a socket');
  Reflect.set(socket, 'write', (_chunk: unknown, done?: (error?: Error | null) => void): boolean => {
    done?.(new Error('EPIPE'));
    return true;
  });
  return () => {
    Reflect.deleteProperty(socket, 'write');
  };
}

/** A language server stand-in that answers each request by the name it comes under. */
function languageServerPeer(
  publishing: { onOpen: 'publish' | 'close' | 'late' | 'never' },
  holdsOpen?: (connection: number) => boolean,
): RecordingPeer {
  return recordingPeer((one) => {
    const { message, socket } = one;
    const say = (body: Record<string, unknown>): void => {
      socket.write(frameJsonRpc({ jsonrpc: '2.0', id: message['id'], ...body }));
    };
    const answerOk = (): void => {
      say({ result: { capabilities: {}, answered: 'ok', answeredOn: one.connection + 1 } });
    };
    const publish = (): void => {
      const uri = get(message['params'], 'textDocument', 'uri');
      socket.write(
        frameJsonRpc({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: { uri, diagnostics: [{ message: 'seen', severity: 1 }] },
        }),
      );
    };
    const opened = new Map<string, () => void>([
      ['publish', publish],
      ['close', () => socket.destroy()],
      ['late', () => void setTimeout(publish, 1400)],
    ]);
    const behaviours = new Map<string, () => void>([
      ['ok', answerOk],
      ['initialize', answerOk],
      [
        'notFound',
        () => {
          say({ error: { code: -32601, message: 'Method not found' } });
        },
      ],
      [
        'bare',
        () => {
          say({ error: {} });
        },
      ],
      ['oversize', () => socket.write(Buffer.from('Content-Length: 999999999\r\n\r\n', 'ascii'))],
      ['reset', () => socket.resetAndDestroy()],
      ['close', () => socket.destroy()],
      ['textDocument/didOpen', () => opened.get(publishing.onOpen)?.()],
    ]);
    behaviours.get(String(message['method']))?.();
  }, holdsOpen);
}

/**
 * Every way a language server request ends says what happened, whether the client's own call, the
 * peer, a late answer or the close of the connection it went out on.
 */
export async function testEveryEndOfALanguageServerRequestIsSaid(): Promise<void> {
  await heardOnStderr(async (stderr) => {
    const publishing = { onOpen: 'publish' as 'publish' | 'close' | 'late' };
    let holding = false;
    const peer = languageServerPeer(publishing, () => holding);
    await withFramedPeer(
      peer.onMessage,
      async (port) => {
        const idle = new GodotLSPClient(port, '127.0.0.1');
        Reflect.set(idle, 'ensureConnected', () => Promise.resolve());
        await assert.rejects(askedBy(idle, 'ok', 1000), /Not connected to Godot LSP/);
        assert.equal(peer.sockets.length, 0, 'a request before any connection dials nothing');

        const client = new GodotLSPClient(port, '127.0.0.1');
        assert.deepEqual(get(await askedBy(client, 'ok', 5000), 'answered'), 'ok');
        await assert.rejects(
          askedBy(client, 'notFound', 5000),
          /^Error: LSP error \(-32601\): Method not found$/,
        );
        await assert.rejects(
          askedBy(client, 'bare', 5000),
          /^Error: LSP error \(unknown\): Unknown LSP error$/,
        );

        await assert.rejects(
          askedBy(client, 'hold', 200),
          (error: unknown) => error instanceof LSPTimeout && error.method === 'hold' && error.seconds === 0.2,
        );
        const gone = askedOf(peer, 'hold');
        gone.socket.write(frameJsonRpc({ jsonrpc: '2.0', id: gone.message['id'], result: 1 }));
        const goneLine = `Discarding an answer to request ${String(gone.message['id'])}, which nothing waits for`;
        assert.equal(
          await cameTrue(() => stderr.some((line) => line.includes(goneLine))),
          true,
          'a late answer is said once',
        );
        assert.equal(
          get(await askedBy(client, 'ok', 5000), 'answered'),
          'ok',
          'the next request is answered',
        );

        let settled = false;
        const waiting = askedBy(client, 'wait', 10_000).finally(() => {
          settled = true;
        });
        assert.equal(
          await cameTrue(() => peer.heard.some((one) => one.message['method'] === 'wait')),
          true,
          'the peer hears the request',
        );
        const held = askedOf(peer, 'wait');
        held.socket.write(frameJsonRpc({ jsonrpc: '2.0', id: 9999, result: 1 }));
        assert.equal(
          await cameTrue(() => stderr.some((line) => line.includes('request 9999,'))),
          true,
          'a stray answer is said',
        );
        assert.equal(settled, false, 'and settles nothing');
        const before = stderr.length;
        held.socket.write(
          frameJsonRpc({ jsonrpc: '2.0', id: held.message['id'], method: 'workspace/applyEdit', params: {} }),
        );
        await delay(100);
        assert.equal(settled, false, "the server's own request carrying this id settles nothing");
        assert.equal(stderr.length, before, 'and is not said');
        held.socket.write(
          frameJsonRpc({
            jsonrpc: '2.0',
            method: 'textDocument/publishDiagnostics',
            params: { uri: 'file:///nobody-asked.gd', diagnostics: [] },
          }),
        );
        await delay(100);
        assert.equal(settled, false, 'a list nobody asked for settles nothing');
        assert.equal(stderr.length, before, 'and is not said');
        held.socket.write(frameJsonRpc({ jsonrpc: '2.0', id: held.message['id'], result: { own: true } }));
        assert.deepEqual(await waiting, { own: true }, 'its own answer settles it');

        const mend = breakTheWrites(client);
        await assert.rejects(askedBy(client, 'ok', 5000), /^Error: Failed to send LSP request ok: EPIPE$/);
        mend();
        const connectionsBefore = peer.sockets.length;
        assert.equal(get(await askedBy(client, 'ok', 5000), 'answered'), 'ok');
        assert.equal(peer.sockets.length, connectionsBefore, 'on the same connection');

        const closedOn = await endedWith(askedBy(client, 'close', 5000));
        assert.equal(errorMessage(closedOn), 'Godot LSP socket closed');
        assert.match(normalizeLSPError(closedOn, port), /^Godot LSP is unavailable on port/);
        await assert.rejects(askedBy(client, 'reset', 5000), /^Error: Godot LSP connection error: /);

        const script = join(tmpdir(), 'gdharness-lsp-ends', 'ends.gd');
        const remembered: unknown = Reflect.get(client, 'documentVersions');
        assert.ok(remembered instanceof Map, 'the client remembers its open documents in a map');
        const versions: Map<unknown, unknown> = remembered;
        versions.set(pathToFileURL(resolve(script)).href, 1);
        await assert.rejects(
          askedBy(client, 'oversize', 5000),
          /^Error: Godot LSP stream exceeded the 33554432 byte ceiling.* The connection was dropped\.$/,
        );
        assert.equal(versions.size, 0, 'a dropped connection leaves no document remembered as open');
        assert.equal((await client.getDiagnostics(script, 'extends Node\n')).length, 1);
        assert.equal(
          askedOf(peer, 'textDocument/didOpen').message['method'],
          'textDocument/didOpen',
          'the first ask on a new connection opens the document',
        );

        publishing.onOpen = 'close';
        await assert.rejects(
          client.getDiagnostics(script, 'extends Node\n'),
          /^Error: Godot LSP socket closed$/,
        );
        publishing.onOpen = 'publish';

        const heldCount = (name: string): number =>
          peer.heard.filter((one) => one.message['method'] === name).length;
        await client.connect();
        const disconnectedWith = endedWith(askedBy(client, 'hold', 5000));
        await cameTrue(() => heldCount('hold') === 2);
        await client.disconnect();
        assert.equal(errorMessage(await disconnectedWith), 'Godot LSP socket closed');

        // A peer that never reads its side sees no end, so the socket is destroyed after a second.
        holding = true;
        const dialled = peer.sockets.length;
        const kept = endedWith(askedBy(client, 'hold-open', 5000));
        await cameTrue(() => peer.sockets.length > dialled);
        await delay(100);
        await client.disconnect();
        assert.equal(errorMessage(await kept), 'Disconnected from Godot LSP');
        holding = false;
      },
      peer.onConnect,
    );
  });
}

/** A debug adapter stand-in that answers each request by the command it comes under. */
function debugAdapterPeer(): RecordingPeer {
  return recordingPeer((one) => {
    const { message, socket } = one;
    const respond = (success: boolean, fields: Record<string, unknown>): void => {
      socket.write(
        frameJsonRpc({ seq: 1, type: 'response', request_seq: message['seq'], success, ...fields }),
      );
    };
    const command = String(message['command']);
    const behaviours = new Map<string, () => void>([
      [
        'body',
        () => {
          respond(true, { command, body: { answered: 'body' } });
        },
      ],
      [
        'bare',
        () => {
          respond(true, { command });
        },
      ],
      [
        'refused',
        () => {
          respond(false, { command, message: 'no such thing' });
        },
      ],
      [
        'unsaid',
        () => {
          respond(false, { command });
        },
      ],
      [
        'unnamed',
        () => {
          respond(false, {});
        },
      ],
      ['oversize', () => socket.write(Buffer.from('Content-Length: 999999999\r\n\r\n', 'ascii'))],
      ['reset', () => socket.resetAndDestroy()],
      ['close', () => socket.destroy()],
      ['hold-open', () => socket.pause()],
    ]);
    behaviours.get(command)?.();
  });
}

/** Every way a debug adapter request ends says what happened. */
export async function testEveryEndOfADebugAdapterRequestIsSaid(): Promise<void> {
  await heardOnStderr(async (stderr) => {
    const peer = debugAdapterPeer();
    await withFramedPeer(
      peer.onMessage,
      async (port) => {
        const idle = new GodotDAPClient(port, '127.0.0.1');
        Reflect.set(idle, 'ensureConnected', () => Promise.resolve());
        await assert.rejects(askedBy(idle, 'body', 1000), /^Error: DAP socket is not available$/);
        assert.equal(peer.sockets.length, 0, 'a request before any connection dials nothing');

        const client = new GodotDAPClient(port, '127.0.0.1');
        assert.deepEqual(await askedBy(client, 'body', 5000), { answered: 'body' });
        assert.deepEqual(await askedBy(client, 'bare', 5000), {}, 'a success with no body is an empty one');
        await assert.rejects(askedBy(client, 'refused', 5000), /^Error: no such thing$/);
        await assert.rejects(askedBy(client, 'unsaid', 5000), /^Error: DAP request failed: unsaid$/);
        await assert.rejects(
          askedBy(client, 'unnamed', 5000),
          /^Error: DAP request failed: unknown command$/,
        );

        await assert.rejects(askedBy(client, 'hold', 60), /^Error: DAP request timed out: hold$/);
        const gone = askedOf(peer, 'hold');
        const respondTo = (seq: unknown): void => {
          gone.socket.write(
            frameJsonRpc({ seq: 1, type: 'response', request_seq: seq, command: 'hold', success: true }),
          );
        };
        respondTo(gone.message['seq']);
        respondTo(9999);
        const said = (id: unknown): boolean =>
          stderr.some((line) =>
            line.includes(`Discarding an answer to request ${String(id)}, which nothing waits for`),
          );
        assert.equal(
          await cameTrue(() => said(gone.message['seq']) && said(9999)),
          true,
          'each is said once',
        );
        assert.deepEqual(
          await askedBy(client, 'body', 5000),
          { answered: 'body' },
          'the next request is answered',
        );

        const mend = breakTheWrites(client);
        await assert.rejects(
          askedBy(client, 'body', 5000),
          /^Error: Failed to send DAP request 'body': EPIPE$/,
        );
        mend();
        assert.deepEqual(await askedBy(client, 'body', 5000), { answered: 'body' });
        assert.equal(peer.sockets.length, 1, 'on the same connection');

        await assert.rejects(askedBy(client, 'close', 5000), /^Error: DAP connection closed$/);
        await assert.rejects(askedBy(client, 'reset', 5000), /^Error: DAP connection error: /);
        await assert.rejects(
          askedBy(client, 'oversize', 5000),
          /^Error: Godot DAP stream exceeded the 33554432 byte ceiling.* The connection was dropped\.$/,
        );

        const abandoned = endedWith(askedBy(client, 'hold', 5000));
        await cameTrue(() => peer.heard.filter((one) => one.message['command'] === 'hold').length === 2);
        await client.abandon();
        assert.equal(errorMessage(await abandoned), 'DAP connection closed');

        const heldOpen = endedWith(askedBy(client, 'hold-open', 5000));
        await cameTrue(() => peer.heard.some((one) => one.message['command'] === 'hold-open'));
        await client.abandon();
        assert.equal(errorMessage(await heldOpen), 'DAP connection closed');
      },
      peer.onConnect,
    );
  });
}

/**
 * A request is ended by the connection it went out on and by no other. A connection let go of
 * closes after the next has been dialled, and a late close ended the request waiting on its successor.
 */
export async function testARequestBelongsToTheConnectionItWentOutOn(): Promise<void> {
  const script = join(tmpdir(), 'gdharness-lsp-belongs', 'belongs.gd');
  const afterTheFirstClose = new Map<Socket, ReturnType<typeof setTimeout>>();
  const later = languageServerPeer({ onOpen: 'publish' });
  await withFramedPeer(
    (message, socket) => {
      if (message['method'] === 'initialize' && later.sockets.indexOf(socket) > 0) {
        afterTheFirstClose.set(
          socket,
          setTimeout(() => {
            socket.write(
              frameJsonRpc({
                jsonrpc: '2.0',
                id: message['id'],
                result: { capabilities: {}, answeredOn: 2 },
              }),
            );
          }, 400),
        );
        return;
      }
      later.onMessage(message, socket);
    },
    async (port) => {
      const client = new GodotLSPClient(port, '127.0.0.1');
      await client.connect();
      const closing = client.disconnect();
      const result = await client.initialize(tmpdir());
      assert.equal(get(result, 'answeredOn'), 2, 'the second connection answers its own request');
      await closing;
      assert.equal((await client.getDiagnostics(script, 'extends Node\n')).length, 1);
      assert.equal(
        askedOf(later, 'textDocument/didOpen').connection,
        1,
        'and the next ask goes out on it too',
      );
      await client.disconnect();
    },
    later.onConnect,
  );

  const publishing = { onOpen: 'late' as const };
  const slow = languageServerPeer(publishing, (connection) => connection === 0);
  await withFramedPeer(
    slow.onMessage,
    async (port) => {
      const client = new GodotLSPClient(port, '127.0.0.1');
      await client.connect();
      const closing = client.disconnect();
      const published = await client.getDiagnostics(script, 'extends Node\n');
      assert.equal(
        published.length,
        1,
        'a diagnostics ask on the second connection outlives the first one closing',
      );
      await closing;
      await client.disconnect();
    },
    slow.onConnect,
  );

  let connections = 0;
  const adapter = recordingPeer((one) => {
    const { message, socket } = one;
    if (one.connection === 0) {
      socket.write(Buffer.from('Content-Length: 999999999\r\n\r\n', 'ascii'));
      return;
    }
    socket.write(
      frameJsonRpc({
        seq: 1,
        type: 'response',
        request_seq: message['seq'],
        command: message['command'],
        success: true,
        body: { answeredOn: one.connection + 1 },
      }),
    );
  });
  await withFramedPeer(
    adapter.onMessage,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      await assert.rejects(client.initialize(), /exceeded the 33554432 byte ceiling/);
      const second = await client.initialize();
      assert.equal(
        get(second, 'answeredOn'),
        2,
        'a call straight after the dropped stream is answered on a new connection',
      );
      await delay(300);
      assert.equal(client.isConnected(), true, 'the first connection closing late leaves the second held');
      connections = adapter.sockets.length;
      await client.abandon();
    },
    adapter.onConnect,
  );
  assert.equal(connections, 2, 'the third call used the second connection');
  for (const timer of afterTheFirstClose.values()) {
    clearTimeout(timer);
  }
}

/** Two asks at once on a closed debug adapter client dial one socket, and both are answered on it. */
export async function testTwoDebugAdapterAsksAtOnceShareOneConnection(): Promise<void> {
  const peer = debugAdapterPeer();
  await withFramedPeer(
    peer.onMessage,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      const answers = await Promise.all([askedBy(client, 'body', 5000), askedBy(client, 'body', 5000)]);
      assert.deepEqual(answers, [{ answered: 'body' }, { answered: 'body' }], 'both are answered');
      await delay(50);
      assert.equal(peer.sockets.length, 1, 'on one connection');
      await client.abandon();
    },
    peer.onConnect,
  );
}

/** Drops [param editor] and waits until [param server] reports no editor connected. */
async function untilTheEditorIsGone(server: ServerProcess, editor: WebSocket): Promise<void> {
  editor.terminate();
  for (let waited = 0; waited < 10_000; waited += 100) {
    const status = parseTextContent(
      await server.request('tools/call', { name: 'editor_status', arguments: {} }),
    );
    if (get(status, 'editor', 'connected') === false) {
      return;
    }
    await delay(100);
  }
  throw new Error('the server still shows the editor connected');
}

/** A call whose connection dropped says the connection was lost, since the editor answered nothing. */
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

    // editor_status asks the editor too, so it is the greeting that must be answered.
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

/** Two calls at once over a move of the language server port end with one live client, and neither fails. */
export async function testTwoCallsOverAPortMoveEndWithOneLiveClient(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-port-move-'));
  const before = languageServerPeer({ onOpen: 'publish' });
  const after = languageServerPeer({ onOpen: 'publish' });
  const editors: WebSocket[] = [];
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'probe.gd'), 'class_name Probe\nextends Node\n');
    await withFramedPeer(
      before.onMessage,
      async (beforePort) => {
        await withFramedPeer(
          after.onMessage,
          async (afterPort) => {
            const bridgePort = await reservePort();
            const server = new ServerProcess({
              env: {
                GDHARNESS_BRIDGE_PORT: String(bridgePort),
                GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
              },
            });
            try {
              await server.initialize('regression-test');
              const diagnosed = async (): Promise<unknown> =>
                parseTextContent(
                  await server.request(
                    'tools/call',
                    {
                      name: 'script_diagnostics',
                      arguments: { projectPath: project, scriptPath: 'probe.gd' },
                    },
                    30_000,
                  ),
                );
              const first = await greetAsAStandInEditor(server, bridgePort, project, undefined, {
                lsp_port: beforePort,
              });
              editors.push(first);
              assert.equal(get(await diagnosed(), 'errors'), 1, 'the first port answers');
              assert.equal(before.sockets.length, 1);
              await untilTheEditorIsGone(server, first);
              editors.push(
                await greetAsAStandInEditor(server, bridgePort, project, undefined, { lsp_port: afterPort }),
              );
              const answers = await Promise.all([diagnosed(), diagnosed()]);
              assert.deepEqual(
                answers.map((answer) => get(answer, 'errors')),
                [1, 1],
                `both calls are answered on the moved port: ${JSON.stringify(answers)}`,
              );
              assert.equal(after.sockets.length, 1, 'over one connection to the moved port');
            } finally {
              await server.stop();
            }
          },
          after.onConnect,
        );
      },
      before.onConnect,
    );
  } finally {
    for (const editor of editors) {
      editor.terminate();
    }
    rmSync(project, { recursive: true, force: true });
  }
}

/** What a language server does once the client ends its connection. */
type LanguageServerEnd = 'closes' | 'answers' | 'stays silent';

/** The scripts a language server stand-in was told of on one connection, and the requests it was asked. */
interface HeardByALanguageServer {
  readonly openedUris: unknown[];
  readonly asked: unknown[];
}

/** Answers initialize at once, and keeps every other request and each script opened for the end. */
function hearAsALanguageServer(message: unknown, socket: Socket, heard: HeardByALanguageServer): void {
  if (!isRecord(message)) {
    return;
  }
  if (message['method'] === 'initialize') {
    socket.write(frameJsonRpc({ jsonrpc: '2.0', id: message['id'], result: { capabilities: {} } }));
  } else if (message['method'] === 'textDocument/didOpen') {
    heard.openedUris.push(get(message['params'], 'textDocument', 'uri'));
  } else if (typeof message['id'] === 'number') {
    heard.asked.push(message['id']);
  }
}

/** Ends a language server stand-in's connection as [param atItsEnd] says, once the client has ended it. */
function endAsALanguageServer(
  atItsEnd: LanguageServerEnd,
  socket: Socket,
  heard: HeardByALanguageServer,
): void {
  if (atItsEnd === 'stays silent') {
    return;
  }
  if (atItsEnd === 'answers') {
    const seen = { message: 'seen', severity: 1 };
    for (const uri of heard.openedUris) {
      socket.write(
        frameJsonRpc({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: { uri, diagnostics: [seen, seen] },
        }),
      );
    }
    for (const id of heard.asked) {
      socket.write(frameJsonRpc({ jsonrpc: '2.0', id, result: { answered: 'as it closed' } }));
    }
  }
  socket.end();
}

/**
 * Runs [param work] with a language server that answers initialize and nothing else until the
 * client ends the connection. It then closes its half, or first publishes two errors for each
 * script opened and answers each request heard, or stays open and silent. Godot answers what it
 * read before it notices that the peer has gone, so a busy one answers as it closes.
 */
async function withALanguageServerThatEnds<T>(
  atItsEnd: LanguageServerEnd,
  work: (port: number, heardAnOpen: () => boolean) => Promise<T>,
): Promise<T> {
  const heard: HeardByALanguageServer[] = [];
  const sockets: Socket[] = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.push(socket);
    const onThis: HeardByALanguageServer = { openedUris: [], asked: [] };
    heard.push(onThis);
    let buffer: Buffer = Buffer.alloc(0);
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (let taken = takeByteFrame(buffer); taken !== null; taken = takeByteFrame(buffer)) {
        buffer = taken.rest;
        hearAsALanguageServer(JSON.parse(taken.body), socket, onThis);
      }
    });
    socket.on('end', () => {
      endAsALanguageServer(atItsEnd, socket, onThis);
    });
  });
  await listenOnAReservedPort(server);
  try {
    return await work(portOf(server), () => heard.some((one) => one.openedUris.length > 0));
  } finally {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((closed) => {
      server.close(() => {
        closed();
      });
    });
  }
}

/**
 * What a probe run that failed printed and how it ended, for a failure message. A run killed at its
 * timeout says so only in `killed` and `signal`, and its stdout is not in the error's message.
 */
function probeRunFailure(error: unknown, bareStartMs: number): string {
  const run = isRecord(error) ? error : {};
  const fields = ['code', 'signal', 'killed'].map((name) => `${name} ${String(run[name])}`);
  const steps = (typeof run['stderr'] === 'string' ? run['stderr'] : '')
    .split('\n')
    .filter((line) => /^\d+ ms (started|loaded|connected|disconnected)$/.test(line.trim()));
  const last = steps.at(-1) ?? 'none, not even started';
  // A bare start that took most of the probe's limit is the runner's, not the client's.
  const slow = bareStartMs >= 15_000 ? ' Node itself started slowly on this runner.' : '';
  return [
    fields.join(', '),
    `last step reached: ${last}`,
    `bare Node start (node -e 0): ${bareStartMs} ms.${slow}`,
    `stdout: ${JSON.stringify(run['stdout'])}`,
    `stderr: ${JSON.stringify(run['stderr'])}`,
  ].join('\n');
}

/**
 * A connection to a language server that nobody answers is given up after three seconds, not left
 * to the operating system's own wait of 21 seconds on Windows or about two minutes on Linux. The
 * address is one reserved for documentation, which nothing on a network answers. A network that
 * refuses it at once ends sooner, which is also not a wait on the system.
 */
export async function testALanguageServerConnectNobodyAnswersIsGivenUp(): Promise<void> {
  const client = new GodotLSPClient(6005, '192.0.2.1');
  const started = Date.now();
  const said = await client.connect().then(
    () => 'connected',
    (error: unknown) => errorMessage(error),
  );
  const took = Date.now() - started;
  await client.disconnect();
  assert.ok(took < 5000, `given up in ${took} ms: ${said}`);
  if (took >= 2900) {
    assert.match(said, /: nothing answered the connection in 3s$/);
  }
}

/**
 * A language server request the client lets go of ends as its server does: on the close, on the
 * answer the server sent as it closed, or as let go once the client stops waiting for the close.
 * Node, which runs the published server, reads each the same as Bun.
 */
export async function testALanguageServerRequestLetGoEndsAsItsServerDoes(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lsp-let-go-'));
  try {
    const probe = join(scratch, 'let-go.mjs');
    // Each step it reaches goes to stderr with the time since the probe started, so a run that
    // stalls shows the step it stalled after.
    const reached = (step: string): string =>
      `process.stderr.write(\`\${Math.round(performance.now())} ms ${step}\\n\`);`;
    writeFileSync(
      probe,
      [
        reached('started'),
        // Loaded after the first step, so a stall before it is the runtime's start and a stall
        // between the two is the client's import.
        `const { GodotLSPClient } = await import(${JSON.stringify(pathToFileURL(resolve('build', 'lsp_client.js')).href)});`,
        reached('loaded'),
        `const client = new GodotLSPClient(Number(process.argv[2]), '127.0.0.1');`,
        'await client.connect();',
        reached('connected'),
        `const asked = client.sendRequest('ask', {}, 5000).then(`,
        `  (answer) => 'answered: ' + JSON.stringify(answer),`,
        `  (error) => 'ended: ' + error.message,`,
        ');',
        // Once the request is written, so the server reads it before the end.
        'await new Promise((written) => setTimeout(written, 50));',
        'await client.disconnect();',
        reached('disconnected'),
        'console.log(await asked);',
        // A probe that printed and still runs says so, and under Node what holds it open. Bun
        // lists nothing there. The timer itself holds nothing.
        'setTimeout(() => {',
        `  process.stderr.write(Math.round(performance.now()) + ' ms still running, held by ' + JSON.stringify(process.getActiveResourcesInfo()) + '\\n');`,
        '}, 2000).unref();',
      ].join('\n'),
    );
    const bareStarted = Date.now();
    await runHidden('node', ['-e', '0'], { timeout: 30_000 });
    const bareStartMs = Date.now() - bareStarted;
    const ends: [LanguageServerEnd, string][] = [
      ['closes', 'ended: Godot LSP socket closed'],
      ['answers', 'answered: {"answered":"as it closed"}'],
      ['stays silent', 'ended: Disconnected from Godot LSP'],
    ];
    for (const [end, expected] of ends) {
      for (const [runtime, program] of [
        ['Bun', process.execPath],
        ['Node', 'node'],
      ] as const) {
        await withALanguageServerThatEnds(end, async (port) => {
          const run = `${runtime}, with a server that ${end} on port ${port}`;
          const { stdout, stderr } = await runHidden(program, [probe, String(port)], {
            timeout: 30_000,
          }).catch((error: unknown) =>
            assert.fail(`${run}, the probe failed:\n${probeRunFailure(error, bareStartMs)}`),
          );
          assert.equal(stdout.trim(), expected, `${run}. The probe's stderr:\n${stderr}`);
        });
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * What a script_diagnostics call waiting on an editor's language server says once the editor
 * leaves the bridge and the server lets go of that language server, which then [param atItsEnd].
 * With [param moves], another editor serves its language server on a new port, and a second
 * script_diagnostics both lets go and is answered there as [param again]. Without, script_info on
 * a missing script lets go. It dials no default port, where another editor on this machine may listen.
 */
async function aCallInFlightWhenItsEditorGoes(
  atItsEnd: LanguageServerEnd,
  moves: boolean,
): Promise<{ readonly said: string; readonly port: number; readonly again: string }> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-goes-in-flight-'));
  const after = languageServerPeer({ onOpen: 'publish' });
  const editors: WebSocket[] = [];
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'probe.gd'), 'class_name Probe\nextends Node\n');
    return await withALanguageServerThatEnds(
      atItsEnd,
      async (beforePort, heardAnOpen) =>
        await withFramedPeer(
          after.onMessage,
          async (afterPort) => {
            const bridgePort = await reservePort();
            const server = new ServerProcess({
              env: {
                GDHARNESS_BRIDGE_PORT: String(bridgePort),
                GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
              },
            });
            try {
              await server.initialize('regression-test');
              const diagnosed = (): Promise<JsonRpcMessage> =>
                server.request(
                  'tools/call',
                  { name: 'script_diagnostics', arguments: { projectPath: project, scriptPath: 'probe.gd' } },
                  30_000,
                );
              const first = await greetAsAStandInEditor(server, bridgePort, project, undefined, {
                lsp_port: beforePort,
              });
              editors.push(first);
              const inFlight = diagnosed();
              assert.equal(await cameTrue(heardAnOpen, 10_000), true, "the call waits on the editor's port");
              await untilTheEditorIsGone(server, first);
              let again = '';
              if (moves) {
                editors.push(
                  await greetAsAStandInEditor(server, bridgePort, project, undefined, {
                    lsp_port: afterPort,
                  }),
                );
                again = textOf(await diagnosed()) ?? '';
              } else {
                const moving =
                  textOf(
                    await server.request(
                      'tools/call',
                      {
                        name: 'script_info',
                        arguments: { op: 'symbols', projectPath: project, scriptPath: 'absent.gd' },
                      },
                      30_000,
                    ),
                  ) ?? '';
                assert.match(moving, /^Script file does not exist: res:\/\/absent\.gd/u, moving);
              }
              return { said: textOf(await inFlight) ?? '', port: beforePort, again };
            } finally {
              await server.stop();
            }
          },
          after.onConnect,
        ),
    );
  } finally {
    for (const editor of editors) {
      editor.terminate();
    }
    rmSync(project, { recursive: true, force: true });
  }
}

/** The answer a call waiting on a language server gets for each way that server ends, given its port. */
const CALLS_IN_FLIGHT_END: readonly [LanguageServerEnd, (port: number) => RegExp][] = [
  [
    'closes',
    (port) =>
      new RegExp(
        `^Diagnostics unavailable: Godot LSP is unavailable on port ${String(port)}\\. Start the Godot editor`,
        'u',
      ),
  ],
  ['answers', () => /^\{[\s\S]*"errors": 2,[\s\S]*"checkedBy": "language server"/u],
  ['stays silent', () => /^Diagnostics unavailable: Disconnected from Godot LSP(?! )/u],
];

/** A call waiting on the language server when the editor moves its port ends as the old server does, and calling again is answered on the moved port. */
export async function testACallInFlightOverAPortMoveEndsAsTheOldServerDoes(): Promise<void> {
  for (const [end, expected] of CALLS_IN_FLIGHT_END) {
    const { said, port, again } = await aCallInFlightWhenItsEditorGoes(end, true);
    assert.match(said, expected(port), `with an old server that ${end}: ${said}`);
    assert.match(again, /"errors": 1,/u, `calling again is answered on the moved port: ${again}`);
  }
}

/** A call waiting on the language server when its editor leaves the bridge ends as that server does. */
export async function testACallInFlightWhenTheEditorLeavesEndsAsItsServerDoes(): Promise<void> {
  for (const [end, expected] of CALLS_IN_FLIGHT_END) {
    const { said, port } = await aCallInFlightWhenItsEditorGoes(end, false);
    assert.match(said, expected(port), `with a server that ${end}: ${said}`);
  }
}

/** What a debug adapter peer writes to say [param event] with [param body]. */
function adapterEvent(event: string, body: Record<string, unknown>): Buffer {
  return frameJsonRpc({ seq: 1, type: 'event', event, body });
}

/** A debug adapter client abandoned while it dials holds nothing, and the next call connects anew. */
export async function testADebugAdapterDialAbandonedLeavesTheNextCallAnswered(): Promise<void> {
  const peer = debugAdapterPeer();
  await withFramedPeer(
    peer.onMessage,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      const dialled = client.connect().then(
        () => 'opened',
        (error: unknown) => errorMessage(error),
      );
      await client.abandon();
      const next = askedBy(client, 'body', 5000);
      assert.equal(await dialled, 'The DAP connection was let go before it opened');
      assert.ok(
        client.isConnected() || Reflect.get(client, 'dialling') !== null,
        'the ended dial settling leaves the dial the next call began',
      );
      const beside = askedBy(client, 'body', 5000);
      assert.deepEqual(
        await Promise.all([next, beside]),
        [{ answered: 'body' }, { answered: 'body' }],
        'the next calls are answered',
      );
      const answeredOn = new Set(
        peer.heard.filter((one) => one.message['command'] === 'body').map((one) => one.socket),
      );
      assert.equal(answeredOn.size, 1, 'on one connection');
      await client.abandon();
    },
    peer.onConnect,
  );
}

/** A stop the old debug adapter connection says while it closes is not kept, while its console lines are. */
export async function testAStopSaidWhileADebugAdapterConnectionClosesIsNotKept(): Promise<void> {
  const peer = debugAdapterPeer();
  await withFramedPeer(
    peer.onMessage,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      const heldOpen = endedWith(askedBy(client, 'hold-open', 5000));
      await cameTrue(() => peer.heard.some((one) => one.message['command'] === 'hold-open'));
      const abandoning = client.abandon();
      const old = askedOf(peer, 'hold-open').socket;
      old.write(adapterEvent('stopped', { reason: 'breakpoint', threadId: 1 }));
      old.write(adapterEvent('output', { output: 'said while closing\n' }));
      assert.equal(
        await cameTrue(() => client.getOutput().includes('said while closing')),
        true,
        'the console lines of the closing connection are kept',
      );
      await abandoning;
      assert.equal(errorMessage(await heldOpen), 'DAP connection closed');
      assert.equal(client.holdIsKnown(), false, 'a stop the closing connection said is not known');
      assert.equal(client.whereItStopped(), null);
    },
    peer.onConnect,
  );
}

/**
 * A breakpoint the editor says it removed while the old connection closes is let go of and
 * reported, so the next server does not put it back.
 */
export async function testABreakpointRemovedWhileADebugAdapterConnectionClosesIsLetGo(): Promise<void> {
  const peer = debugAdapterPeer();
  await withFramedPeer(
    peer.onMessage,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      const reported: string[] = [];
      client.setBreakpointsSink((held) => reported.push(JSON.stringify(held)));
      client.holdBreakpoints([{ scriptPath: 'res://player.gd', lines: [3] }]);
      assert.deepEqual(await askedBy(client, 'body', 5000), { answered: 'body' });
      const old = askedOf(peer, 'body').socket;
      const abandoning = client.abandon();
      // Written before the peer hears the end, so the client reads it during its close wait.
      old.write(
        adapterEvent('breakpoint', {
          reason: 'removed',
          breakpoint: { line: 3, source: { path: 'res://player.gd' } },
        }),
      );
      old.write(adapterEvent('output', { output: 'after the removal\n' }));
      assert.equal(
        await cameTrue(() => client.getOutput().includes('after the removal')),
        true,
        'the closing connection was heard',
      );
      await abandoning;
      assert.deepEqual(client.breakpointsHeld(), [], 'the removed breakpoint is not held');
      assert.deepEqual(reported, ['[]'], 'and the removal is reported');
    },
    peer.onConnect,
  );
}

/**
 * A call made while an abandon waits for the old connection to close is answered on a connection
 * of its own, which outlives the abandon. The abandon lets go of what was held when it was called.
 */
export async function testACallDuringADebugAdapterAbandonKeepsItsOwnConnection(): Promise<void> {
  const peer = debugAdapterPeer();
  await withFramedPeer(
    peer.onMessage,
    async (port) => {
      const client = new GodotDAPClient(port, '127.0.0.1');
      assert.deepEqual(await askedBy(client, 'body', 5000), { answered: 'body' });
      const old = askedOf(peer, 'body').socket;
      const abandoning = client.abandon();
      // Written before the peer hears the end, so the client reads them during its close wait.
      old.write(adapterEvent('stopped', { reason: 'breakpoint', threadId: 1 }));
      old.write(adapterEvent('output', { output: 'old connection\n' }));
      // Dialled before the old connection's close can be heard.
      const during = askedBy(client, 'body', 5000);
      assert.deepEqual(await during, { answered: 'body' }, 'a call during the wait is answered');
      const fresh = askedOf(peer, 'body').socket;
      assert.notEqual(fresh, old, 'on a connection of its own');
      await abandoning;
      assert.equal(
        await cameTrue(() => client.getOutput().includes('old connection')),
        true,
        'the old connection was heard',
      );
      assert.equal(client.holdIsKnown(), false, 'a stop the old connection said is not the new one');
      assert.equal(client.isConnected(), true, 'the new connection outlives the abandon');
      fresh.write(adapterEvent('stopped', { reason: 'step', threadId: 1 }));
      assert.equal(await cameTrue(() => client.holdIsKnown()), true, 'and what it says is kept');
      assert.equal(client.whereItStopped()?.reason, 'step');
      assert.deepEqual(await askedBy(client, 'body', 5000), { answered: 'body' });
      assert.equal(peer.sockets.length, 2, 'the next call goes out on it too');
      await client.abandon();
    },
    peer.onConnect,
  );
}
