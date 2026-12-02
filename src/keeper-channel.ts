/**
 * How a server asks the keeper holding a run to end it.
 *
 * The keeper started the game, so its handle names that process with no pid proof, which can time
 * out on a loaded Windows machine. It listens on a named pipe on Windows and a user-only socket
 * elsewhere. The name is random, so nothing can be waiting on it before the keeper is.
 */

import { randomUUID } from 'node:crypto';
import { connect, createServer, type Server } from 'node:net';
import { join } from 'node:path';
import process from 'node:process';
import { errorMessage } from './errors.js';
import { type DebugAnswer, type DebugRequest, debugRequestOf } from './game-debugger.js';
import { isRecord } from './records.js';
import { discard, scratchDirectory } from './scratch.js';

const DEBUG_PREFIX = 'debug ';

type KeeperAnswer = 'signalled' | 'gone';

/**
 * [param end], answering `gone` to every stop after the first. A child signalled a moment ago still
 * takes a signal, so two servers ending one game would each be told they ended it.
 */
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

/**
 * What [param end] did, or why it could not. Caught because a throw inside the listener ends the
 * keeper and leaves the game held by nobody.
 */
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

/**
 * Listens for a stop, answered with what [param end] did, and for a debugger question, answered by
 * [param debug]. Null when it cannot listen.
 */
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
        // A server that gave up waiting, which leaves nothing here to answer.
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

/**
 * Asks the keeper at [param address] to end its game. Whoever answers, the caller still waits for
 * the process itself to go.
 */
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
