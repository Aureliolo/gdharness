import { createConnection, type Socket } from 'node:net';
import { alive } from './alive.js';
import { RUNTIME_PROTOCOL, type RuntimeEndpoint } from './runtime-announcements.js';
import { describe } from './runtime-choice.js';
import { asParams, readNumber, readString } from './tool-args.js';

function dialAddress(address: string): string {
  if (address === '*' || address === '0.0.0.0') {
    return '127.0.0.1';
  }
  return address === '::' ? '::1' : address;
}

type RuntimeReply =
  | { readonly ok: true; readonly payload: Record<string, unknown>; readonly endpoint: RuntimeEndpoint }
  | {
      readonly ok: false;
      readonly reason: 'refused' | 'busy' | 'protocol' | 'error';
      readonly message: string;
      readonly requestId?: number;
      readonly stillWithTheGame?: true;
    };

type AfterTheWait = 'drop' | 'keep' | ((reply: RuntimeReply) => void);

let nextRequestId = 1;

const LATE_ANSWER_MS = 30 * 60_000;

const LATE_KEPT = 50;

type LateAnswer =
  | { readonly state: 'waiting'; readonly command: string; readonly sentAt: number }
  | {
      readonly state: 'answered';
      readonly command: string;
      readonly sentAt: number;
      readonly answeredAt: number;
      readonly reply: RuntimeReply;
    }
  | { readonly state: 'never'; readonly command: string; readonly sentAt: number; readonly why: string };

const lateAnswers = new Map<number, LateAnswer>();

function keepLate(id: number, answer: LateAnswer): void {
  lateAnswers.delete(id);
  lateAnswers.set(id, answer);
  while (lateAnswers.size > LATE_KEPT) {
    const oldest = lateAnswers.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    lateAnswers.delete(oldest);
  }
}

export function lateAnswer(id: number): LateAnswer | undefined {
  return lateAnswers.get(id);
}

const UNTAKEN_PER_GAME = 4;

const REDIAL_MS = 50;

export function notSent(
  game: string,
  command: string,
  timeoutMs: number,
  refusals: number,
  dialling: boolean,
): Extract<RuntimeReply, { ok: false }> {
  if (refusals > 0) {
    const refused = dialling
      ? `it refused ${refusals === 1 ? 'one connection' : `${refusals} connections`} and had not accepted the next when the wait ended, after ${timeoutMs}ms`
      : `it refused ${refusals === 1 ? 'the connection' : `all ${refusals} connections tried`} within ${timeoutMs}ms`;
    return {
      ok: false,
      reason: 'refused',
      message: `The game (${game}) is running but nothing answered on its port: ${refused}. Nothing listens there while a game is starting or shutting down, and the engine refuses connections while more are waiting for the game than the eight it queues, which several servers calling one game at once, or a long frame or a breakpoint holding it, can make it do. Nothing was sent, so nothing ran.`,
    };
  }
  const why = dialling
    ? "its port had not accepted the connection, which is how Linux and macOS hold one while the game's queue is full, as it is when the game has not taken the connections before it during a long frame or at a breakpoint"
    : `${UNTAKEN_PER_GAME} connections from this server were already waiting for the game to take them, which it does between frames, so a long frame or a breakpoint holds them`;
  return {
    ok: false,
    reason: 'busy',
    message: `'${command}' was not sent to the game (${game}) within ${timeoutMs}ms: ${why}. Nothing was sent, so nothing ran.`,
  };
}

const untaken = new Map<string, { held: number; readonly waiting: (() => void)[] }>();

function placeOf(endpoint: RuntimeEndpoint): string {
  return `${dialAddress(endpoint.address)}:${endpoint.port}`;
}

function waitForAPlace(game: string, granted: (giveBack: () => void) => void): void {
  const line = untaken.get(game) ?? { held: 0, waiting: [] };
  untaken.set(game, line);
  const grant = (): void => {
    line.held += 1;
    let given = false;
    granted(() => {
      if (given) {
        return;
      }
      given = true;
      line.held -= 1;
      const next = line.waiting.shift();
      if (next !== undefined) {
        next();
      } else if (line.held === 0 && untaken.get(game) === line) {
        untaken.delete(game);
      }
    });
  };
  if (line.held < UNTAKEN_PER_GAME) {
    grant();
  } else {
    line.waiting.push(grant);
  }
}

function lateRecordOf(command: string, sentAt: number, reply: RuntimeReply): LateAnswer {
  return reply.ok || reply.reason === 'error'
    ? { state: 'answered', command, sentAt, answeredAt: Date.now(), reply }
    : { state: 'never', command, sentAt, why: reply.message };
}

function unansweredMessage(game: string, command: string, timeoutMs: number, welcomed: boolean): string {
  return welcomed
    ? `The game (${game}) has the request and did not answer '${command}' within ${timeoutMs}ms.`
    : `The game (${game}) did not answer '${command}' within ${timeoutMs}ms and had not taken the request: its frame has not ended since it was sent, which a long frame or a breakpoint does, and the request runs when it does.`;
}

function stillRunningReply(kept: boolean, id: number, still: string): RuntimeReply {
  if (!kept) {
    return {
      ok: false,
      reason: 'busy',
      stillWithTheGame: true,
      message: `${still} Nothing was cancelled: the game runs it when it gets to it, and what it answers then is not kept, so ask again once the game answers. A game held at a breakpoint instead is one debug_state stack answers about.`,
    };
  }
  return {
    ok: false,
    reason: 'busy',
    requestId: id,
    message: `${still} Nothing was cancelled: a call that takes longer than the wait goes on and does everything it was asked, so read the state back rather than repeating it. runtime_invoke op result with requestId ${id} answers with its reply once it comes. A game held at a breakpoint instead is one debug_state stack answers about.`,
  };
}

function parseMessage(line: string): Record<string, unknown> | undefined {
  try {
    return asParams(JSON.parse(line));
  } catch {
    return undefined;
  }
}

function protocolRefusal(
  message: Record<string, unknown>,
  game: string,
): Extract<RuntimeReply, { ok: false }> | undefined {
  const spoken = readString(message, 'type') === 'welcome' ? readNumber(message, 'protocol') : undefined;
  if (spoken === RUNTIME_PROTOCOL) {
    return undefined;
  }
  return {
    ok: false,
    reason: 'protocol',
    message: `The game (${game}) speaks runtime protocol ${spoken ?? 'unknown'} and this server speaks ${RUNTIME_PROTOCOL}. Reinstall the runtime addon into the project.`,
  };
}

function replyTo(
  message: Record<string, unknown>,
  id: number,
  endpoint: RuntimeEndpoint,
): RuntimeReply | undefined {
  if (message['id'] !== id) {
    return undefined;
  }
  if (readString(message, 'type') === 'error') {
    return { ok: false, reason: 'error', message: readString(message, 'message') ?? 'unknown error' };
  }
  return { ok: true, payload: message, endpoint };
}

function connectionFailure(
  error: NodeJS.ErrnoException,
  game: string,
  answered: boolean,
): Extract<RuntimeReply, { ok: false }> {
  if (error.code === 'ECONNREFUSED' && !answered) {
    return {
      ok: false,
      reason: 'refused',
      message: `The game (${game}) has ended: its port refused the connection and its process is gone.`,
    };
  }
  return {
    ok: false,
    reason: 'refused',
    message: `The game (${game}) is running but nothing answered on its port: ${error.code ?? error.message}. It may still be starting or be shutting down.`,
  };
}

export function runtimeRequest(
  endpoint: RuntimeEndpoint,
  command: string,
  params: Record<string, unknown>,
  timeoutMs: number,
  afterTheWait: AfterTheWait = 'drop',
): Promise<RuntimeReply> {
  const id = nextRequestId++;
  const sentAt = Date.now();
  return new Promise((settle) => {
    let done = false;
    let late = false;
    let buffered = '';
    let welcomed = false;

    let socket: Socket | null = null;
    let connected = false;
    let refusals = 0;
    let redial: NodeJS.Timeout | null = null;
    let giveBackThePlace: (() => void) | null = null;
    const taken = (): void => {
      giveBackThePlace?.();
      giveBackThePlace = null;
    };
    let lateTimer: NodeJS.Timeout | null = null;
    const finishLate = (reply: RuntimeReply): void => {
      if (lateTimer !== null) {
        clearTimeout(lateTimer);
      }
      socket?.destroy();
      late = false;
      if (typeof afterTheWait === 'function') {
        afterTheWait(reply);
        return;
      }
      keepLate(id, lateRecordOf(command, sentAt, reply));
    };
    const finish = (reply: RuntimeReply): void => {
      taken();
      if (redial !== null) {
        clearTimeout(redial);
        redial = null;
      }
      if (late) {
        finishLate(reply);
        return;
      }
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      socket?.destroy();
      settle(reply);
    };
    const timer = setTimeout(() => {
      if (socket === null || !connected) {
        finish(notSent(describe(endpoint), command, timeoutMs, refusals, socket !== null));
        return;
      }
      const still = unansweredMessage(describe(endpoint), command, timeoutMs, welcomed);
      if (afterTheWait === 'drop') {
        finish({
          ok: false,
          reason: 'busy',
          message: `${still} It is either working through something long or held at a breakpoint.`,
        });
        return;
      }
      done = true;
      late = true;
      if (afterTheWait === 'keep') {
        keepLate(id, { state: 'waiting', command, sentAt });
      }
      lateTimer = setTimeout(() => {
        finish({
          ok: false,
          reason: 'busy',
          message: `No answer came within ${LATE_ANSWER_MS / 60_000} minutes.`,
        });
      }, LATE_ANSWER_MS);
      lateTimer.unref();
      socket.unref();
      settle(stillRunningReply(afterTheWait === 'keep', id, still));
    }, timeoutMs);

    const handleLine = (line: string): boolean => {
      const message = parseMessage(line);
      if (message === undefined) {
        return false;
      }
      if (!welcomed) {
        welcomed = true;
        taken();
        const refusal = protocolRefusal(message, describe(endpoint));
        if (refusal === undefined) {
          return false;
        }
        finish(refusal);
        return true;
      }
      const reply = replyTo(message, id, endpoint);
      if (reply === undefined) {
        return false;
      }
      finish(reply);
      return !reply.ok;
    };

    const open = (): void => {
      const opened = createConnection({ port: endpoint.port, host: dialAddress(endpoint.address) });
      socket = opened;
      opened.setEncoding('utf8');
      opened.on('connect', () => {
        connected = true;
        opened.write(`${JSON.stringify({ id, command, params, key: endpoint.key })}\n`);
      });
      opened.on('data', (chunk: string) => {
        buffered += chunk;
        if (done && !late) {
          return;
        }
        let newline = buffered.indexOf('\n');
        while (newline !== -1) {
          const line = buffered.slice(0, newline).trim();
          buffered = buffered.slice(newline + 1);
          newline = buffered.indexOf('\n');
          if (handleLine(line)) {
            return;
          }
        }
      });
      opened.on('error', (error: NodeJS.ErrnoException) => {
        if (socket !== opened) {
          return;
        }
        if (error.code === 'ECONNREFUSED' && !done && alive(endpoint.pid)) {
          refusals += 1;
          socket = null;
          opened.destroy();
          redial = setTimeout(() => {
            redial = null;
            open();
          }, REDIAL_MS);
          return;
        }
        finish(connectionFailure(error, describe(endpoint), done));
      });
      opened.on('close', () => {
        if (socket !== opened) {
          return;
        }
        finish({
          ok: false,
          reason: 'refused',
          message: `The game (${describe(endpoint)}) closed the connection before answering '${command}'.`,
        });
      });
    };
    waitForAPlace(placeOf(endpoint), (giveBack) => {
      if (done) {
        giveBack();
        return;
      }
      giveBackThePlace = giveBack;
      open();
    });
  });
}
