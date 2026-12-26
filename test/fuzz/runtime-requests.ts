import { jest } from 'bun:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type Socket } from 'node:net';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { isRecord } from '../../src/records.js';
import { RUNTIME_PROTOCOL, type RuntimeEndpoint } from '../../src/runtime-announcements.js';
import { lateAnswer, runtimeRequest } from '../../src/runtime-client.js';

type GameMode = 'answers' | 'errors' | 'wrongProtocol' | 'closes' | 'resets' | 'silent';

interface FakeGame {
  readonly endpoint: RuntimeEndpoint;
  readonly held: { readonly socket: Socket; readonly id: number }[];
  close(): Promise<void>;
}

function welcome(protocol = RUNTIME_PROTOCOL): string {
  return `${JSON.stringify({ type: 'welcome', protocol })}\n`;
}

function gameRespondsTo(socket: Socket, mode: GameMode, id: number): void {
  const say = (message: Record<string, unknown>): void => {
    socket.write(`${JSON.stringify(message)}\n`);
  };
  if (mode === 'closes') {
    socket.destroy();
  } else if (mode === 'answers') {
    say({ id: id + 1000, type: 'result' });
    say({ id, type: 'result', value: id });
    say({ id, type: 'result', value: 'again' });
  } else if (mode === 'errors') {
    say({ id, type: 'error', message: 'no such command' });
  }
}

async function fakeGame(mode: GameMode, pid: number): Promise<FakeGame> {
  const held: { socket: Socket; id: number }[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    if (mode === 'resets') {
      socket.resetAndDestroy();
      return;
    }
    socket.write(welcome(mode === 'wrongProtocol' ? RUNTIME_PROTOCOL + 1 : RUNTIME_PROTOCOL));
    let said = '';
    socket.on('data', (chunk: Buffer) => {
      said += chunk.toString('utf8');
      const line = said.split('\n')[0] ?? '';
      if (!said.includes('\n') || held.some((one) => one.socket === socket)) {
        return;
      }
      const parsed: unknown = JSON.parse(line);
      const id = isRecord(parsed) && typeof parsed['id'] === 'number' ? parsed['id'] : -1;
      held.push({ socket, id });
      gameRespondsTo(socket, mode, id);
    });
  });
  await new Promise<void>((listening) => {
    server.listen(0, '127.0.0.1', listening);
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    endpoint: {
      pid,
      port,
      address: '127.0.0.1',
      project: { name: 'p', path: '/p' },
      file: 'runtime.json',
      addon: { version: '', digest: '' },
    },
    held,
    close: () =>
      new Promise<void>((closed) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        server.close(() => {
          closed();
        });
      }),
  };
}

const DEAD_PID = 2 ** 31 - 1;
const SHORT_WAIT_MS = 80;
const SETTLED_WAIT_MS = 10_000;

type Ended = 'answers' | 'closes' | 'errors';

export async function everyEndOfARequestIsSaid(): Promise<void> {
  type Case =
    | { readonly kind: 'mode'; readonly mode: GameMode }
    | { readonly kind: 'closedPort'; readonly alive: boolean }
    | { readonly kind: 'late'; readonly how: 'keep' | 'function'; readonly end: Ended };
  const scene: fc.Arbitrary<Case> = fc.oneof(
    fc.constantFrom('answers', 'errors', 'wrongProtocol', 'closes', 'resets', 'silent').map((mode) => ({
      kind: 'mode' as const,
      mode,
    })),
    fc.boolean().map((alive) => ({ kind: 'closedPort' as const, alive })),
    fc.record({
      kind: fc.constant('late' as const),
      how: fc.constantFrom('keep' as const, 'function' as const),
      end: fc.constantFrom<Ended>('answers', 'closes', 'errors'),
    }),
  );
  await fc.assert(
    fc.property(scene, async (drawn) => {
      if (drawn.kind === 'closedPort') {
        await aClosedPortIsSaid(drawn.alive, 0);
        return;
      }
      const mode = drawn.kind === 'mode' ? drawn.mode : 'silent';
      const game = await fakeGame(mode, process.pid);
      try {
        await (drawn.kind === 'mode'
          ? modeIsSaid(game, drawn.mode, 0)
          : lateAnswerIsKept(game, drawn.how, drawn.end));
      } finally {
        await game.close();
      }
    }),
    { numRuns: 20 },
  );
}

export async function everyModeIsSaidOnEveryRun(): Promise<void> {
  for (const mode of ['answers', 'errors', 'wrongProtocol', 'closes', 'resets', 'silent'] as const) {
    const game = await fakeGame(mode, process.pid);
    try {
      await modeIsSaid(game, mode, 0);
    } finally {
      await game.close();
    }
  }
  await aClosedPortIsSaid(false, 0);
  await aClosedPortIsSaid(true, 0);
}

export async function aStalledProcessGetsTheSameReplies(): Promise<void> {
  const stall = 3 * SHORT_WAIT_MS;
  await aClosedPortIsSaid(false, stall);
  await aClosedPortIsSaid(true, stall);
  for (const mode of ['answers', 'errors', 'wrongProtocol', 'closes', 'resets'] as const) {
    const game = await fakeGame(mode, process.pid);
    try {
      await modeIsSaid(game, mode, stall);
    } finally {
      await game.close();
    }
  }
}

async function aClosedPortIsSaid(processLives: boolean, stallMs: number): Promise<void> {
  const game = await fakeGame('silent', processLives ? process.pid : DEAD_PID);
  await game.close();
  const got: { reply?: RuntimeReplyOf } = {};
  jest.useFakeTimers();
  try {
    const asked = runtimeRequest(game.endpoint, 'ping', {}, SHORT_WAIT_MS).then((reply) => {
      got.reply = reply;
    });
    stallTheLoop(stallMs);
    await realTick(() => got.reply !== undefined || jest.getTimerCount() > 1);
    if (processLives) {
      assert.equal(got.reply, undefined, 'a live process is dialled again rather than told as ended');
      jest.advanceTimersByTime(SHORT_WAIT_MS);
    } else {
      assert.ok(got.reply !== undefined, 'a gone process is told at its first refusal, not dialled again');
    }
    await asked;
  } finally {
    jest.useRealTimers();
  }
  const reply = got.reply;
  if (reply === undefined || reply.ok) {
    assert.fail('a port nobody listens on answered');
  }
  assert.equal(reply.reason, 'refused');
  assert.match(
    reply.message,
    processLives ? /is running but nothing answered on its port: it refused/ : /has ended: its port refused/,
  );
}

function stallTheLoop(ms: number): void {
  if (ms > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }
}

async function askUntilTheWaitRuns(
  game: FakeGame,
  command: string,
  afterTheWait?: 'keep' | ((late: RuntimeReplyOf) => void),
): Promise<RuntimeReplyOf> {
  jest.useFakeTimers();
  try {
    const asked = runtimeRequest(game.endpoint, command, {}, SHORT_WAIT_MS, afterTheWait);
    await realTick(() => game.held.length > 0);
    jest.advanceTimersByTime(SHORT_WAIT_MS);
    return await asked;
  } finally {
    jest.useRealTimers();
  }
}

async function modeIsSaid(game: FakeGame, mode: GameMode, stallMs: number): Promise<void> {
  let reply: RuntimeReplyOf;
  if (mode === 'silent') {
    reply = await askUntilTheWaitRuns(game, 'ping');
  } else {
    const asked = runtimeRequest(game.endpoint, 'ping', {}, SETTLED_WAIT_MS);
    stallTheLoop(stallMs);
    reply = await asked;
  }
  if (mode === 'answers') {
    if (!reply.ok) {
      assert.fail(`another id is skipped and the reply to this one is taken: ${reply.message}`);
    }
    assert.equal(reply.payload['value'], game.held[0]?.id, 'the reply carries this request id');
    return;
  }
  if (reply.ok) {
    assert.fail(`${mode} was answered`);
  }
  const said = {
    errors: ['error', /no such command/],
    wrongProtocol: ['protocol', /speaks runtime protocol/],
    closes: ['refused', /closed the connection before answering 'ping'/],
    resets: ['refused', /may still be starting or be shutting down|closed the connection before answering/],
    silent: ['busy', /has the request and did not answer 'ping' within 80ms/],
  } as const;
  const [reason, message] = said[mode];
  assert.equal(reply.reason, reason);
  assert.match(reply.message, message);
  assert.equal(reply.requestId, undefined, 'a request that is dropped has no id to ask after');
}

async function lateAnswerIsKept(game: FakeGame, how: 'keep' | 'function', end: Ended): Promise<void> {
  const handed: RuntimeReplyOf[] = [];
  const reply = await askUntilTheWaitRuns(
    game,
    'slow',
    how === 'keep' ? 'keep' : (late) => handed.push(late),
  );
  if (reply.ok) {
    assert.fail('a request the wait ran out on was answered');
  }
  assert.equal(reply.reason, 'busy');
  assert.equal(reply.stillWithTheGame === true, how === 'function');
  const held = game.held[0];
  assert.ok(held !== undefined, 'the game has the request');
  const id = held.id;
  if (how === 'keep') {
    assert.equal(reply.requestId, id);
    assert.equal(lateAnswer(id)?.state, 'waiting');
  }
  gameEnds(held.socket, id, end);
  await eventually(() => (how === 'keep' ? lateAnswer(id)?.state !== 'waiting' : handed.length > 0));
  const got = how === 'keep' ? lateAnswer(id) : undefined;
  const late = how === 'keep' ? (got?.state === 'answered' ? got.reply : undefined) : handed[0];
  if (end !== 'closes') {
    lateReplyIs(late, end);
  } else if (how === 'keep') {
    assert.equal(got?.state, 'never', 'a close before the answer ends the wait for good');
  } else {
    assert.match(late?.ok === false ? late.message : '', /closed the connection before answering 'slow'/);
  }
  await new Promise((settle) => {
    setTimeout(settle, 5);
  });
  assert.equal(handed.length, how === 'function' ? 1 : 0, 'a late answer is handed over once');
}

function gameEnds(socket: Socket, id: number, end: Ended): void {
  if (end === 'closes') {
    socket.destroy();
    return;
  }
  const message =
    end === 'answers' ? { id, type: 'result', value: 1 } : { id, type: 'error', message: 'boom' };
  socket.write(`${JSON.stringify(message)}\n`);
}

function lateReplyIs(late: RuntimeReplyOf | undefined, end: 'answers' | 'errors'): void {
  assert.ok(late !== undefined, 'a late reply came');
  if (end === 'answers') {
    assert.ok(late.ok, 'the answer is taken');
  } else if (late.ok) {
    assert.fail('an error was taken as an answer');
  } else {
    assert.equal(late.reason, 'error');
    assert.match(late.message, /boom/);
  }
}

type RuntimeReplyOf = Awaited<ReturnType<typeof runtimeRequest>>;

export async function eventually(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!done()) {
    assert.ok(Date.now() < deadline, 'the wait ended');
    await new Promise((settle) => {
      setImmediate(settle);
    });
  }
}

export async function onlyTheFiftyLastLateAnswersAreKept(): Promise<void> {
  await fc.assert(
    fc.property(
      fc.constantFrom(1, 2, 49, 50, 51, 57).chain((count) =>
        fc.shuffledSubarray(
          Array.from({ length: count }, (_, at) => at),
          { minLength: count, maxLength: count },
        ),
      ),
      async (answerOrder) => {
        const game = await fakeGame('silent', process.pid);
        try {
          jest.useFakeTimers();
          const asking = answerOrder.map(() => runtimeRequest(game.endpoint, 'slow', {}, 250, 'keep'));
          await realTick(() => game.held.length === answerOrder.length);
          jest.advanceTimersByTime(250);
          const replies = await Promise.all(asking);
          jest.useRealTimers();
          const ids = replies.map((reply) => (reply.ok ? -1 : (reply.requestId ?? -1)));
          assert.ok(!ids.includes(-1), 'every wait ran out on a game holding the request');
          await eventually(() => game.held.length === answerOrder.length);
          for (const at of answerOrder) {
            const held = game.held.find((one) => one.id === ids[at]);
            held?.socket.write(`${JSON.stringify({ id: held.id, type: 'result' })}\n`);
            await eventually(() => lateAnswer(ids[at] ?? -1)?.state === 'answered');
          }
          const kept = ids.filter((id) => lateAnswer(id) !== undefined);
          const last = answerOrder.slice(-50).map((at) => ids[at]);
          assert.deepEqual(
            kept.toSorted((a, b) => a - b),
            last.toSorted((a, b) => (a ?? 0) - (b ?? 0)),
          );
        } finally {
          jest.useRealTimers();
          await game.close();
        }
      },
    ),
    { numRuns: 4 },
  );
}

interface Dialled {
  readonly socket: Socket;
  id: number | undefined;
  welcomed: boolean;
}

async function holdingGame(): Promise<{
  readonly endpoint: RuntimeEndpoint;
  readonly connections: Dialled[];
  welcomeAll(): number;
  close(): Promise<void>;
}> {
  const connections: Dialled[] = [];
  const reply = (one: Dialled): void => {
    one.socket.write(`${JSON.stringify({ id: one.id, type: 'result' })}\n`);
  };
  const server = createServer((socket) => {
    const one: Dialled = { socket, id: undefined, welcomed: false };
    connections.push(one);
    socket.on('error', () => undefined);
    let said = '';
    socket.on('data', (chunk: Buffer) => {
      said += chunk.toString('utf8');
      const parsed: unknown = said.includes('\n') ? JSON.parse(said.split('\n')[0] ?? '') : null;
      if (isRecord(parsed) && typeof parsed['id'] === 'number' && one.id === undefined) {
        one.id = parsed['id'];
        if (one.welcomed) {
          reply(one);
        }
      }
    });
  });
  await new Promise<void>((listening) => {
    server.listen(0, '127.0.0.1', listening);
  });
  const address = server.address();
  const game = await fakeGame('silent', process.pid);
  await game.close();
  return {
    endpoint: { ...game.endpoint, port: typeof address === 'object' && address !== null ? address.port : 0 },
    connections,
    welcomeAll: () => {
      let welcomed = 0;
      for (const one of connections) {
        if (!one.welcomed) {
          one.welcomed = true;
          one.socket.write(welcome());
          welcomed += 1;
          if (one.id !== undefined) {
            reply(one);
          }
        }
      }
      return welcomed;
    },
    close: () =>
      new Promise<void>((closed) => {
        for (const one of connections) {
          one.socket.destroy();
        }
        server.close(() => {
          closed();
        });
      }),
  };
}

export async function noMoreThanFourConnectionsWaitForOneGame(): Promise<void> {
  await fc.assert(
    fc.property(fc.integer({ min: 1, max: 11 }), async (requests) => {
      const game = await holdingGame();
      try {
        const sent = Array.from({ length: requests }, () => runtimeRequest(game.endpoint, 'ping', {}, 4000));
        let peak = 0;
        let answered = 0;
        while (answered < requests) {
          await eventually(() => game.connections.some((one) => !one.welcomed));
          await new Promise((settle) => {
            setTimeout(settle, 15);
          });
          const waiting = game.connections.filter((one) => !one.welcomed).length;
          peak = Math.max(peak, waiting);
          assert.ok(waiting <= 4, `${String(waiting)} connections waiting for ${String(requests)} requests`);
          answered += game.welcomeAll();
        }
        const replies = await Promise.all(sent);
        assert.ok(
          replies.every((one) => one.ok),
          'every request is answered',
        );
        assert.equal(peak, Math.min(requests, 4), 'and the game is dialled four at a time while it is asked');
      } finally {
        await game.close();
      }
    }),
    { numRuns: 12 },
  );
}

async function realTick(done: () => boolean): Promise<void> {
  for (let tick = 0; tick < 5_000_000 && !done(); tick += 1) {
    await new Promise((settle) => {
      setImmediate(settle);
    });
  }
  assert.ok(done(), 'the wait ended');
}

function neverMessage(kept: ReturnType<typeof lateAnswer>, handed: RuntimeReplyOf | undefined): string {
  if (kept?.state === 'never') {
    return kept.why;
  }
  return handed?.ok === false ? handed.message : '';
}

async function theHalfHourEnds(
  held: { socket: Socket; id: number },
  how: 'keep' | 'function',
  handed: RuntimeReplyOf[],
  state: () => string | undefined,
): Promise<void> {
  jest.advanceTimersByTime(1);
  await realTick(() => state() !== 'waiting');
  assert.equal(state(), how === 'keep' ? 'never' : 'over', 'and over once it is');
  const reply = how === 'keep' ? lateAnswer(held.id) : undefined;
  assert.match(neverMessage(reply, handed[0]), /No answer came within 30 minutes/);
  gameEnds(held.socket, held.id, 'answers');
  for (let turn = 0; turn < 2000; turn += 1) {
    await new Promise((settle) => {
      setImmediate(settle);
    });
  }
  assert.equal(handed.length, how === 'keep' ? 0 : 1, 'an answer after the end is not taken');
}

export async function aLateWaitEndsAfterHalfAnHour(): Promise<void> {
  const LATE = 30 * 60_000;
  const scene = fc.record({
    at: fc.constantFrom(0, 1, 60_000, LATE - 1000, LATE - 1, LATE, LATE + 1, 2 * LATE),
    answers: fc.boolean(),
    how: fc.constantFrom('keep' as const, 'function' as const),
  });
  await fc.assert(
    fc.property(scene, async ({ at, answers, how }) => {
      const game = await fakeGame('silent', process.pid);
      jest.useFakeTimers();
      try {
        const handed: RuntimeReplyOf[] = [];
        const asked = runtimeRequest(
          game.endpoint,
          'slow',
          {},
          SHORT_WAIT_MS,
          how === 'keep' ? 'keep' : (late) => handed.push(late),
        );
        await realTick(() => game.held.length === 1);
        jest.advanceTimersByTime(SHORT_WAIT_MS);
        const first = await asked;
        assert.equal(first.ok, false);
        const held = game.held[0];
        assert.ok(held !== undefined);
        const state = (): string | undefined =>
          how === 'keep' ? lateAnswer(held.id)?.state : handed.length === 0 ? 'waiting' : 'over';
        jest.advanceTimersByTime(Math.min(at, LATE - 1));
        const inTime = answers && at < LATE;
        if (inTime) {
          gameEnds(held.socket, held.id, 'answers');
          await realTick(() => state() !== 'waiting');
          assert.equal(state(), how === 'keep' ? 'answered' : 'over', 'an answer in time is kept');
          return;
        }
        assert.equal(state(), 'waiting', 'still listened for before the half hour is up');
        if (at >= LATE) {
          await theHalfHourEnds(held, how, handed, state);
        }
      } finally {
        jest.useRealTimers();
        await game.close();
      }
    }),
    { numRuns: 16 },
  );
}
