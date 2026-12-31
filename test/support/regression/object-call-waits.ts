import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { asNumber, get, text } from '../json.js';
import { parseTextContent, textOf } from '../json-rpc.js';
import type { ObjectCallRun } from './object-call-run.js';
import { ENGINE_CALL_TIMEOUT_MS } from './played-games.js';
import { delay } from './waiting.js';

export async function assertACallThatOutlastsTheWaitIsCollected({
  server,
  invoke,
}: ObjectCallRun): Promise<void> {
  const before = asNumber(get(JSON.parse((await invoke('get', ['count'])).said), 'result'));
  const invokeWaiting = async (args: Record<string, unknown>): Promise<unknown> =>
    parseTextContent(
      await server.request('tools/call', { name: 'runtime_invoke', arguments: args }, ENGINE_CALL_TIMEOUT_MS),
    );
  const pending = await invokeWaiting({
    op: 'call',
    nodePath: '/root/Main',
    method: 'slow',
    args: [3000],
    timeoutMs: 500,
  });
  assert.equal(
    get(pending, 'pending'),
    true,
    `a long call is pending, not failed: ${JSON.stringify(pending)}`,
  );
  const requestId = asNumber(get(pending, 'requestId'), 'with an id to collect it by');
  assert.match(text(get(pending, 'note')), /Nothing was cancelled/, JSON.stringify(pending));
  assert.match(
    text(get(pending, 'note')),
    /timeoutMs waits longer next time\.$/,
    `runtime_invoke call takes timeoutMs, so its note offers it: ${JSON.stringify(pending)}`,
  );
  const early = await invokeWaiting({ op: 'result', requestId });
  assert.equal(get(early, 'pending'), true, `asked early, it is still running: ${JSON.stringify(early)}`);
  let collected: unknown = early;
  for (let waited = 0; get(collected, 'pending') === true && waited < 20_000; waited += 250) {
    await delay(250);
    collected = await invokeWaiting({ op: 'result', requestId });
  }
  assert.equal(
    get(collected, 'result'),
    'done after 3000',
    `and collected once it comes: ${JSON.stringify(collected)}`,
  );
  assert.equal(
    asNumber(get(JSON.parse((await invoke('get', ['count'])).said), 'result')),
    before + 1,
    'the call ran once',
  );

  const awaited = await invokeWaiting({
    op: 'call',
    nodePath: '/root/Main',
    method: 'later',
    args: [300],
  });
  assert.equal(
    get(awaited, 'result'),
    'awaited 300',
    `an awaiting method answers its value: ${JSON.stringify(awaited)}`,
  );
  assert.equal(get(awaited, 'awaited'), true, JSON.stringify(awaited));
  // A timer counts whole frame steps, so a loaded macOS runner ends it early: hold against the method.
  const took = asNumber(get(JSON.parse((await invoke('get', ['later_took'])).said), 'result'));
  assert.ok(
    took > 0 && asNumber(get(awaited, 'elapsed_usec'), JSON.stringify(awaited)) >= took,
    `and its time runs to its end, past the method's own ${String(took)} us: ${JSON.stringify(awaited)}`,
  );
  const awaitedLater = await invokeWaiting({
    op: 'call',
    nodePath: '/root/Main',
    method: 'later',
    args: [2000],
    timeoutMs: 500,
  });
  assert.equal(
    get(awaitedLater, 'pending'),
    true,
    `one that outlasts the wait is pending: ${JSON.stringify(awaitedLater)}`,
  );
  const laterId = asNumber(get(awaitedLater, 'requestId'), JSON.stringify(awaitedLater));
  let laterCollected: unknown = awaitedLater;
  for (let waited = 0; get(laterCollected, 'pending') === true && waited < 20_000; waited += 250) {
    await delay(250);
    laterCollected = await invokeWaiting({ op: 'result', requestId: laterId });
  }
  assert.equal(
    get(laterCollected, 'result'),
    'awaited 2000',
    `and collected by its id: ${JSON.stringify(laterCollected)}`,
  );
  assert.equal(
    asNumber(get(JSON.parse((await invoke('get', ['count'])).said), 'result')),
    before + 3,
    'each awaiting call ran once',
  );
  assert.match(
    textOf(
      await server.request('tools/call', {
        name: 'runtime_invoke',
        arguments: { op: 'result', requestId: 999_999 },
      }),
    ) ?? '',
    /No request 999999 is waiting to be collected here/,
    'an id this server never gave is refused',
  );

  const holding = await invokeWaiting({
    op: 'call',
    nodePath: '/root/Main',
    method: 'slow',
    args: [7_000],
    timeoutMs: 500,
  });
  const holdingId = asNumber(get(holding, 'requestId'), JSON.stringify(holding));
  const asking = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
    parseTextContent(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS));
  const [framesWait, moved] = await Promise.all([
    asking('runtime_wait', { op: 'frames', frames: 1 }),
    asking('runtime_input', { op: 'mouse_motion', x: 1, y: 1 }),
  ]);
  assert.equal(get(framesWait, 'pending'), true, JSON.stringify(framesWait));
  assert.match(
    text(get(framesWait, 'note')),
    /runtime_wait frames takes no timeoutMs: it was given \d+ms, and the wait is counted from the number of frames, at 20 a second on top of GDHARNESS_RUNTIME_TIMEOUT_MS: a game drawing frames more slowly than that is waited on in fewer frames at a time, and a game inside one long frame, such as a long _ready, answers no call however few frames are asked for\.$/,
    `a frames wait is told what sizes its wait: ${JSON.stringify(framesWait)}`,
  );
  assert.equal(get(moved, 'pending'), true, JSON.stringify(moved));
  assert.match(
    text(get(moved, 'note')),
    /runtime_input mouse_motion takes no timeoutMs: it was given \d+ms, and the wait is GDHARNESS_RUNTIME_TIMEOUT_MS/,
    `and an input is told its wait is the server's: ${JSON.stringify(moved)}`,
  );
  for (const one of [framesWait, moved]) {
    assert.doesNotMatch(text(get(one, 'note')), /timeoutMs waits longer/, JSON.stringify(one));
  }
  let released: unknown = holding;
  for (let waited = 0; get(released, 'pending') === true && waited < 30_000; waited += 500) {
    await delay(500);
    released = await invokeWaiting({ op: 'result', requestId: holdingId });
  }
  assert.equal(get(released, 'result'), 'done after 7000', JSON.stringify(released));
}

export async function assertEightQueuedConnectionsAreAllWelcomed({
  runtimeDir,
  held,
  invoke,
}: ObjectCallRun): Promise<void> {
  const announced: unknown = JSON.parse(
    readFileSync(join(runtimeDir, `runtime-${held.game?.pid ?? 0}.json`), 'utf8'),
  );
  const recordPort = asNumber(get(announced, 'port'), "the held game's runtime port");
  const key = text(get(announced, 'key'));
  const longFrame = invoke('slow', [1500]);
  await delay(500);
  const { told, welcomedAt, answeredAt } = await dialTheHeldGameEightTimes(recordPort, key);
  await longFrame;
  assert.deepEqual(
    told,
    Array.from({ length: 8 }, () => 'welcome'),
    `each of eight queued connections was welcomed: ${told.join(', ')}`,
  );
  const beforeTheCall = welcomedAt.filter((at) => at <= answeredAt).length;
  assert.equal(
    beforeTheCall,
    8,
    `all eight were welcomed before a one-second call sent on the first welcome answered, not ${beforeTheCall}`,
  );
}

async function dialTheHeldGameEightTimes(
  recordPort: number,
  key: string,
): Promise<{ told: string[]; welcomedAt: number[]; answeredAt: number }> {
  const shared = { welcomedAt: [] as number[], answeredAt: 0 };
  const dialled = Array.from(
    { length: 8 },
    async (_, index) =>
      await new Promise<string>((answer) => {
        const socket = createConnection({ host: '127.0.0.1', port: recordPort });
        socket.setEncoding('utf8');
        socket.on('connect', () => {
          socket.write(`${JSON.stringify({ id: 0, command: 'ping', key })}\n`);
        });
        let buffered = '';
        const dial: { first: string | null } = { first: null };
        const end = (): void => {
          socket.destroy();
          answer(dial.first?.includes('"welcome"') === true ? 'welcome' : (dial.first ?? 'nothing'));
        };
        socket.setTimeout(20_000, () => {
          socket.destroy();
          answer('no welcome within 20s');
        });
        socket.on('data', (chunk: string) => {
          buffered += chunk;
          for (let at = buffered.indexOf('\n'); at !== -1; at = buffered.indexOf('\n')) {
            const line = buffered.slice(0, at);
            buffered = buffered.slice(at + 1);
            if (readALineOfTheHeldGame(line, { index, key }, dial, shared, socket) === 'finished') {
              end();
              return;
            }
          }
        });
        socket.on('error', (error: NodeJS.ErrnoException) => {
          answer(error.code ?? error.message);
        });
      }),
  );
  const told = await Promise.all(dialled);
  return { told, welcomedAt: shared.welcomedAt, answeredAt: shared.answeredAt };
}

function readALineOfTheHeldGame(
  line: string,
  { index, key }: { readonly index: number; readonly key: string },
  dial: { first: string | null },
  shared: { readonly welcomedAt: number[]; answeredAt: number },
  socket: Socket,
): 'finished' | 'going' {
  if (dial.first === null) {
    dial.first = line;
    shared.welcomedAt.push(Date.now());
    if (index !== 0) {
      return 'finished';
    }
    socket.write(
      `${JSON.stringify({ id: 1, command: 'call_method', params: { path: '/root/Main', method: 'slow', args: [1000] }, key })}\n`,
    );
    return 'going';
  }
  if (line.includes('"id":1')) {
    shared.answeredAt = Date.now();
    return 'finished';
  }
  return 'going';
}
