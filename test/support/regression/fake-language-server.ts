import { once } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import { get } from '../json.js';
import type { JsonRpcMessage } from '../json-rpc.js';
import { isRecord } from '../json-rpc.js';
import { listenOnAReservedPort } from '../server.js';

export function portOf(server: Server): number {
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('The server is not listening on a TCP port.');
  }
  return address.port;
}

export const GODOT_SYMBOLS = [
  {
    children: [
      {
        children: [],
        deprecated: false,
        detail: 'signal told(amount)',
        documentation: '',
        kind: 24,
        name: 'told',
        native_class: '',
        range: { end: { character: 24, line: 3 }, start: { character: 0, line: 3 } },
        selectionRange: { end: { character: 11, line: 3 }, start: { character: 7, line: 3 } },
      },
      {
        deprecated: false,
        detail: 'var count: int = 0',
        documentation: '',
        kind: 13,
        name: 'count',
        native_class: '',
        range: { end: { character: 18, line: 4 }, start: { character: 0, line: 4 } },
        selectionRange: { end: { character: 9, line: 4 }, start: { character: 4, line: 4 } },
      },
      {
        children: [
          {
            deprecated: false,
            detail: 'func deep() -> void',
            documentation: '',
            kind: 6,
            name: 'deep',
            native_class: '',
            range: { end: { character: 7, line: 12 }, start: { character: 1, line: 11 } },
            selectionRange: { end: { character: 10, line: 11 }, start: { character: 6, line: 11 } },
          },
        ],
        deprecated: false,
        detail: 'class Inner',
        documentation: '',
        kind: 5,
        name: 'Inner',
        native_class: '',
        range: { end: { character: 7, line: 12 }, start: { character: 0, line: 10 } },
        selectionRange: { end: { character: 11, line: 10 }, start: { character: 6, line: 10 } },
      },
    ],
    deprecated: false,
    detail: 'class Probe',
    documentation: '',
    kind: 5,
    name: 'Probe',
    native_class: '',
    range: { end: { character: 0, line: 14 }, start: { character: 0, line: 0 } },
    selectionRange: { end: { character: 16, line: 0 }, start: { character: 11, line: 0 } },
  },
];

interface FakeDiagnostic {
  readonly message: string;
  readonly line?: number;
  readonly character?: number;
  readonly endCharacter?: number;
  readonly severity?: number;
  readonly code?: string | number;
}

export async function withFakeLanguageServer<T>(
  publishUri: (uri: string) => string | null,
  handler: (port: number) => Promise<T>,
  seen?: JsonRpcMessage[],
  said: readonly (string | FakeDiagnostic)[] = ['Could not find type "Missing" in the current scope.'],
  serves?: () => string,
  initializeAfterMs = 0,
  listenOn = 0,
  symbols: readonly unknown[] = GODOT_SYMBOLS,
  publishesBeforeGoing = Number.POSITIVE_INFINITY,
): Promise<T> {
  const sockets = new Set<Socket>();
  const counter = { published: 0 };

  const server = createServer((socket) => {
    sockets.add(socket);
    let buffer = '';

    const send = (message: unknown): void => {
      const body = JSON.stringify(message);
      socket.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    };

    const connection: FakeLanguageServerConnection = {
      socket,
      send,
      server,
      sockets,
      publishUri,
      said,
      serves,
      initializeAfterMs,
      symbols,
      publishesBeforeGoing,
      counter,
    };

    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      for (;;) {
        const frame = takeTextFrame(buffer);
        if (frame === null) return;

        const parsed: unknown = JSON.parse(frame.body);
        buffer = frame.rest;
        if (!isRecord(parsed)) continue;
        const message: JsonRpcMessage = parsed;
        seen?.push(message);
        answerAsFakeLanguageServer(message, connection);
      }
    });
    socket.on('error', () => {
      // A client dropped.
    });
  });

  await once(server.listen(listenOn, '127.0.0.1'), 'listening');

  try {
    return await handler(portOf(server));
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((closed) => {
      server.close(() => {
        closed();
      });
    });
  }
}

function takeTextFrame(buffer: string): { readonly body: string; readonly rest: string } | null {
  const headerEnd = buffer.indexOf('\r\n\r\n');
  if (headerEnd === -1) return null;
  const length = Number(/content-length:\s*(\d+)/i.exec(buffer.slice(0, headerEnd))?.[1]);
  if (!Number.isFinite(length)) return null;
  const start = headerEnd + 4;
  if (buffer.length < start + length) return null;
  return { body: buffer.slice(start, start + length), rest: buffer.slice(start + length) };
}

interface FakeLanguageServerConnection {
  readonly socket: Socket;
  readonly send: (message: unknown) => void;
  readonly server: Server;
  readonly sockets: ReadonlySet<Socket>;
  readonly publishUri: (uri: string) => string | null;
  readonly said: readonly (string | FakeDiagnostic)[];
  readonly serves: (() => string) | undefined;
  readonly initializeAfterMs: number;
  readonly symbols: readonly unknown[];
  readonly publishesBeforeGoing: number;
  readonly counter: { published: number };
}

function answerAsFakeLanguageServer(message: JsonRpcMessage, connection: FakeLanguageServerConnection): void {
  const { send } = connection;
  if (message.method === 'initialize') {
    answerFakeLanguageServerInitialize(message, connection);
  } else if (message.method === 'textDocument/didOpen') {
    publishFakeDiagnostics(message, connection);
  } else if (message.method === 'textDocument/documentSymbol') {
    send({ jsonrpc: '2.0', id: message.id, result: connection.symbols });
  } else if (message.method === 'textDocument/hover') {
    const position = get(message.params, 'position');
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        contents: { kind: 'markdown', value: '\tvar count: int = 0' },
        range: { start: position, end: position },
      },
    });
  } else if (message.method === 'textDocument/completion') {
    const position = get(message.params, 'position');
    const textDocument = get(message.params, 'textDocument');
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: [
        {
          data: { context: { triggerCharacter: '', triggerKind: 1 }, position, textDocument },
          insertText: 'count',
          kind: 10,
          label: 'count',
        },
      ],
    });
  }
}

function answerFakeLanguageServerInitialize(
  message: JsonRpcMessage,
  { socket, send, serves, initializeAfterMs }: FakeLanguageServerConnection,
): void {
  const root = String(get(message.params, 'rootPath')).replaceAll('\\', '/').toLowerCase();
  const own = serves?.();
  if (own !== undefined && root !== own.toLowerCase()) {
    send({
      jsonrpc: '2.0',
      method: 'window/showMessage',
      params: {
        type: 2,
        message: 'The GDScript Language Server might not work correctly with other projects.',
      },
    });
    send({ jsonrpc: '2.0', method: 'gdscript_client/changeWorkspace', params: { path: own } });
  }
  const answer = { jsonrpc: '2.0', id: message.id, result: { capabilities: {} } };
  if (initializeAfterMs > 0) {
    setTimeout(() => {
      if (!socket.destroyed) send(answer);
    }, initializeAfterMs);
  } else {
    send(answer);
  }
}

function publishFakeDiagnostics(message: JsonRpcMessage, connection: FakeLanguageServerConnection): void {
  const { send, said, server, sockets, counter } = connection;
  const uri = connection.publishUri(String(get(message.params, 'textDocument', 'uri')));
  if (uri === null) return;
  send({
    jsonrpc: '2.0',
    method: 'textDocument/publishDiagnostics',
    params: {
      uri,
      diagnostics: said.map((entry) => {
        const one = typeof entry === 'string' ? { message: entry } : entry;
        const line = one.line ?? 0;
        return {
          code: 0,
          message: one.message,
          range: {
            start: { line, character: one.character ?? 0 },
            end: { line, character: one.endCharacter ?? 1 },
          },
          severity: one.severity ?? 1,
          ...(one.code === undefined ? {} : { code: one.code }),
          source: 'gdscript',
        };
      }),
    },
  });
  counter.published += 1;
  if (counter.published >= connection.publishesBeforeGoing) {
    server.close();
    for (const open of sockets) open.destroy();
  }
}

export function frameJsonRpc(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
}

export type FramedPeerHandler = (message: Record<string, unknown>, socket: Socket) => void;

export async function withFramedPeer<T>(
  onMessage: FramedPeerHandler,
  handler: (port: number) => Promise<T>,
  onConnect: (socket: Socket) => void = () => undefined,
): Promise<T> {
  const sockets = new Set<Socket>();

  const server = createServer((socket) => {
    sockets.add(socket);
    onConnect(socket);
    let buffer: Buffer = Buffer.alloc(0);

    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const frame = takeByteFrame(buffer);
        if (frame === null) return;

        const message: unknown = JSON.parse(frame.body);
        buffer = frame.rest;
        onMessage(isRecord(message) ? message : {}, socket);
      }
    });
    socket.on('error', () => {
      // A client dropped.
    });
  });

  await listenOnAReservedPort(server);

  try {
    return await handler(portOf(server));
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((closed) => {
      server.close(() => {
        closed();
      });
    });
  }
}

export function takeByteFrame(buffer: Buffer): { readonly body: string; readonly rest: Buffer } | null {
  const headerEnd = buffer.indexOf('\r\n\r\n');
  if (headerEnd === -1) return null;
  const header = buffer.toString('latin1', 0, headerEnd);
  const length = Number(/content-length:\s*(\d+)/i.exec(header)?.[1]);
  if (!Number.isFinite(length)) return null;
  const start = headerEnd + 4;
  if (buffer.length < start + length) return null;
  return { body: buffer.toString('utf8', start, start + length), rest: buffer.subarray(start + length) };
}
