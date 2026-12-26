import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import type { GodotDAPClient } from '../../../src/dap-client.js';
import type { GodotLSPClient } from '../../../src/lsp_client.js';
import { get } from '../json.js';
import { type FramedPeerHandler, frameJsonRpc } from './fake-language-server.js';

interface HeardByAPeer {
  readonly message: Record<string, unknown>;
  readonly socket: Socket;
  readonly connection: number;
}

export interface RecordingPeer {
  readonly sockets: Socket[];
  readonly heard: HeardByAPeer[];
  readonly onMessage: FramedPeerHandler;
  readonly onConnect: (socket: Socket) => void;
}

export function recordingPeer(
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

export function askedOf(peer: RecordingPeer, name: string): HeardByAPeer {
  const found = peer.heard.findLast((one) => (one.message['method'] ?? one.message['command']) === name);
  assert.ok(found !== undefined, `the peer was asked ${name}`);
  return found;
}

export function askedBy(
  client: GodotLSPClient | GodotDAPClient,
  name: string,
  waitMs: number,
): Promise<unknown> {
  const send: unknown = Reflect.get(client, 'sendRequest');
  assert.ok(typeof send === 'function', 'both clients build a request in sendRequest');
  const pending: unknown = Reflect.apply(send, client, [name, {}, waitMs]);
  assert.ok(pending instanceof Promise, 'sendRequest answers with a promise');
  return pending;
}

export async function endedWith(asked: Promise<unknown>): Promise<unknown> {
  try {
    await asked;
  } catch (error) {
    return error;
  }
  return assert.fail('the call was answered');
}

export async function heardOnStderr<T>(work: (lines: string[]) => Promise<T>): Promise<T> {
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

export function breakTheWrites(client: GodotLSPClient | GodotDAPClient): () => void {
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

export function languageServerPeer(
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
