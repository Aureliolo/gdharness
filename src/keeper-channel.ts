import { randomUUID } from 'node:crypto';
import { connect, createServer, type Server } from 'node:net';
import { join } from 'node:path';
import process from 'node:process';
import { type DebugAnswer, type DebugRequest, debugRequestOf } from './debug-requests.js';
import { errorMessage } from './errors.js';
import { isRecord } from './records.js';
import { discard, scratchDirectory } from './scratch.js';

const DEBUG_PREFIX = 'debug ';

type KeeperAnswer = 'signalled' | 'gone';

export function endedOnce(end: () => KeeperAnswer): () => KeeperAnswer {
  let answered = false;
  return () => {
    if (answered) {
      return 'gone';
    }
    const answer = end();
    answered = true;
    return answer;
  };
}

export interface KeeperListening {
  readonly address: string;
  close(): void;
}

function endedOrWhyNot(end: () => KeeperAnswer): string {
  try {
    return end();
  } catch (error) {
    return `could not end it: ${errorText(error)}`;
  }
}

async function debuggedOrWhyNot(
  debug: ((request: DebugRequest) => Promise<DebugAnswer>) | null,
  asked: string,
): Promise<string> {
  if (debug === null) {
    return JSON.stringify({ refused: 'This run has no debugger.' });
  }
  try {
    const request = debugRequestOf(JSON.parse(asked));
    if (request === null) {
      return JSON.stringify({ refused: `The debugger takes no request like ${asked.slice(0, 200)}.` });
    }
    return JSON.stringify(await debug(request));
  } catch (error) {
    return JSON.stringify({ refused: `The debugger could not answer: ${errorText(error)}` });
  }
}

function errorText(error: unknown): string {
  return errorMessage(error).replaceAll('\n', ' ');
}

export async function listenForTheServer(
  end: () => KeeperAnswer,
  debug: ((request: DebugRequest) => Promise<DebugAnswer>) | null,
): Promise<KeeperListening | null> {
  let directory: string | null = null;
  try {
    directory = process.platform === 'win32' ? null : scratchDirectory('keeper');
    const address =
      directory === null ? `\\\\.\\pipe\\gdharness-keeper-${randomUUID()}` : join(directory, 'keeper.sock');
    const server = createServer((socket) => {
      socket.setEncoding('utf8');
      socket.on('error', () => {
        // The server gave up waiting.
      });
      let asked = '';
      let answering = false;
      socket.on('data', (chunk: string) => {
        asked += chunk;
        const line = asked.split('\n')[0] ?? '';
        if (answering || !asked.includes('\n')) {
          return;
        }
        answering = true;
        if (line === 'stop') {
          socket.end(`${endedOrWhyNot(end)}\n`);
        } else if (line.startsWith(DEBUG_PREFIX)) {
          void debuggedOrWhyNot(debug, line.slice(DEBUG_PREFIX.length)).then((answer) => {
            socket.end(`${answer}\n`);
          });
        } else {
          socket.end('unknown\n');
        }
      });
    });
    await listening(server, address);
    const made = directory;
    return {
      address,
      close: () => {
        server.close();
        discard(made);
      },
    };
  } catch {
    discard(directory);
    return null;
  }
}

function listening(server: Server, address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

export async function askTheKeeperToStop(
  address: string,
  withinMs: number,
): Promise<KeeperAnswer | { readonly unreached: string }> {
  const answered = await askTheKeeper(address, 'stop', withinMs);
  if (typeof answered !== 'string') {
    return answered;
  }
  return answered === 'signalled' || answered === 'gone'
    ? answered
    : { unreached: `it answered ${JSON.stringify(answered)}` };
}

export async function askTheKeepersDebugger(
  address: string,
  request: DebugRequest,
  withinMs: number,
): Promise<DebugAnswer | { readonly unreached: string }> {
  const answered = await askTheKeeper(address, `${DEBUG_PREFIX}${JSON.stringify(request)}`, withinMs);
  if (typeof answered !== 'string') {
    return answered;
  }
  try {
    const parsed: unknown = JSON.parse(answered);
    if (isRecord(parsed)) {
      return parsed;
    }
  } catch {
    // Said below.
  }
  return { unreached: `it answered ${JSON.stringify(answered.slice(0, 200))}` };
}

function askTheKeeper(
  address: string,
  line: string,
  withinMs: number,
): Promise<string | { readonly unreached: string }> {
  return new Promise((resolve) => {
    let said = '';
    let settled = false;
    const settle = (answer: string | { readonly unreached: string }): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(answer);
      }
    };
    const socket = connect(address);
    const timer = setTimeout(() => {
      settle({ unreached: `it did not answer within ${withinMs} ms` });
    }, withinMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${line}\n`);
    });
    socket.on('data', (chunk: string) => {
      said += chunk;
      if (said.includes('\n')) {
        settle(said.split('\n')[0] ?? '');
      }
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      settle({ unreached: error.code ?? error.message });
    });
    socket.on('close', () => {
      settle({ unreached: 'it closed the connection without answering' });
    });
  });
}
