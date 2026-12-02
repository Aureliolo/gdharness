import { once } from 'node:events';
import type { Server } from 'node:net';
import { createServer, type Socket } from 'node:net';
import { get } from '../json.js';
import type { JsonRpcMessage } from '../json-rpc.js';
import { isRecord } from '../json-rpc.js';
import { listenOnAReservedPort } from '../server.js';

/** The port a listening server landed on, which `address()` only answers once it is up. */
export function portOf(server: Server): number {
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('The server is not listening on a TCP port.');
  }
  return address.port;
}

/**
 * What Godot 4.7.2 answered a documentSymbol request with for a script declaring a signal on line
 * 4, a variable on line 5 and an inner class with one method, cut to one of each, as captured.
 */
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

/** A diagnostic the stand-in publishes, positioned as the protocol counts: from zero. */
interface FakeDiagnostic {
  readonly message: string;
  readonly line?: number;
  readonly character?: number;
  readonly endCharacter?: number;
  readonly severity?: number;
}

/**
 * A stand-in for Godot's language server.
 *
 * `publishUri` decides what URI it publishes diagnostics under, which is the whole point: Godot
 * does not echo back the URI the client sent, it builds its own.
 */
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
      // The stub only has to not crash the suite when a client drops.
    });
  });

  await once(server.listen(listenOn, '127.0.0.1'), 'listening');

  try {
    return await handler(portOf(server));
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((closed) =>
      server.close(() => {
        closed();
      }),
    );
  }
}

/** The first whole Content-Length frame at the head of [buffer] (counted in characters), and what follows it. */
function takeTextFrame(buffer: string): { readonly body: string; readonly rest: string } | null {
  const headerEnd = buffer.indexOf('\r\n\r\n');
  if (headerEnd === -1) return null;
  const length = Number(/content-length:\s*(\d+)/i.exec(buffer.slice(0, headerEnd))?.[1]);
  if (!Number.isFinite(length)) return null;
  const start = headerEnd + 4;
  if (buffer.length < start + length) return null;
  return { body: buffer.slice(start, start + length), rest: buffer.slice(start + length) };
}

/** What one connection to the fake language server needs to answer a message. */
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

/** Answers one request or notification the way the fake language server does. */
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

/** The fake language server's answer to `initialize`, ahead of which it may tell the client to change workspace. */
function answerFakeLanguageServerInitialize(
  message: JsonRpcMessage,
  { socket, send, serves, initializeAfterMs }: FakeLanguageServerConnection,
): void {
  // Godot's own comparison, measured on 4.7.2: a root that is not its project's, as a string
  // with the separators turned and the case folded, gets told to change to its project,
  // ahead of the answer.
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

/** The fake language server's publish after a document opens, and its closing of the port once it has published enough. */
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
          source: 'gdscript',
        };
      }),
    },
  });
  counter.published += 1;
  // An editor closing partway through a call: nothing listens on the port after this.
  if (counter.published >= connection.publishesBeforeGoing) {
    server.close();
    for (const open of sockets) open.destroy();
  }
}

export function frameJsonRpc(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]);
}

/** Both protocols frame the same way. What the body is (JSON-RPC or DAP) is the handler's business. */
export type FramedPeerHandler = (message: Record<string, unknown>, socket: Socket) => void;

/**
 * A peer speaking the Content-Length framing both the LSP and the DAP client read.
 *
 * The writing side is left to `onMessage`, which is handed the socket and decides what bytes
 * go back and how they are split across writes: a fixture for a framing bug has to control
 * chunk boundaries, not just message contents.
 */
export async function withFramedPeer<T>(
  onMessage: FramedPeerHandler,
  handler: (port: number) => Promise<T>,
  onConnect: (socket: Socket) => void = () => {},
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
      // The stub only has to not crash the suite when a client drops.
    });
  });

  await listenOnAReservedPort(server);

  try {
    return await handler(portOf(server));
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((closed) =>
      server.close(() => {
        closed();
      }),
    );
  }
}

/** The first whole Content-Length frame at the head of [buffer] (counted in bytes), and what follows it. */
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
