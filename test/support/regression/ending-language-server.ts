import { createServer, type Socket } from 'node:net';
import { get } from '../json.js';
import { isRecord } from '../json-rpc.js';
import { listenOnAReservedPort } from '../server.js';
import { frameJsonRpc, portOf, takeByteFrame } from './fake-language-server.js';

export type LanguageServerEnd = 'closes' | 'answers' | 'stays silent';

interface HeardByALanguageServer {
  readonly openedUris: unknown[];
  readonly asked: unknown[];
}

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

export async function withALanguageServerThatEnds<T>(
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
