import { jest } from 'bun:test';
import assert from 'node:assert/strict';
import { createServer, type Socket } from 'node:net';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { GodotDAPClient } from '../../src/dap-client.js';
import { type Frame, FrameReader, frame } from '../../src/framing.js';
import { GodotLSPClient } from '../../src/lsp_client.js';
import { LSPTimeout, normalizeLSPError } from '../../src/lsp-errors.js';
import { PendingRequests } from '../../src/pending-requests.js';
import { isRecord } from '../../src/records.js';
import { eventually } from './runtime-requests.js';

type FramedKind = 'lsp' | 'dap';

const FRAMED_WAIT_MS = 60_000;
const FRAMED_SHORT_WAIT_MS = 60;

interface FramedStep {
  kind:
    | 'request'
    | 'answer'
    | 'late'
    | 'stray'
    | 'serverRequest'
    | 'unanswered'
    | 'close'
    | 'reset'
    | 'oversized'
    | 'clientClose'
    | 'answerAsLetGo'
    | 'stopAsLetGo'
    | 'dialLetGo';
  at: number;
  how: 'ok' | 'fail';
}

const framedStep: fc.Arbitrary<FramedStep> = fc.record({
  kind: fc.constantFrom(
    'request' as const,
    'request' as const,
    'request' as const,
    'answer' as const,
    'answer' as const,
    'late' as const,
    'stray' as const,
    'serverRequest' as const,
    'unanswered' as const,
    'close' as const,
    'reset' as const,
    'oversized' as const,
    'clientClose' as const,
    'answerAsLetGo' as const,
    'stopAsLetGo' as const,
    'dialLetGo' as const,
  ),
  at: fc.nat(),
  how: fc.constantFrom('ok' as const, 'fail' as const),
});

interface FramedPeer {
  readonly port: number;
  readonly connections: Socket[];
  readonly seen: Map<string, { readonly connection: number; readonly id: number }>;
  stop(): Promise<void>;
}

function requestIn(heard: Frame): { name: string; id: number } | null {
  if (heard.kind !== 'message' || !isRecord(heard.value)) {
    return null;
  }
  const name = heard.value['method'] ?? heard.value['command'];
  const id = heard.value['id'] ?? heard.value['seq'];
  return typeof name === 'string' && typeof id === 'number' ? { name, id } : null;
}

async function framedPeer(): Promise<FramedPeer> {
  const connections: Socket[] = [];
  const seen = new Map<string, { readonly connection: number; readonly id: number }>();
  const server = createServer((socket) => {
    const connection = connections.length;
    connections.push(socket);
    const reader = new FrameReader();
    socket.on('error', () => undefined);
    socket.on('data', (chunk: Buffer) => {
      for (const heard of reader.push(chunk)) {
        const asked = requestIn(heard);
        if (asked !== null) {
          seen.set(asked.name, { connection, id: asked.id });
        }
      }
    });
  });
  await new Promise<void>((listening) => {
    server.listen(0, '127.0.0.1', listening);
  });
  const address = server.address();
  return {
    port: typeof address === 'object' && address !== null ? address.port : 0,
    connections,
    seen,
    stop: () =>
      new Promise<void>((stopped) => {
        for (const socket of connections) {
          socket.destroy();
        }
        server.close(() => {
          stopped();
        });
      }),
  };
}

interface FramedClient {
  ask(name: string, waitMs: number): Promise<unknown>;
  close(): Promise<void>;
  held(): unknown;
  knowsAStop(): boolean;
  waiting(): number;
}

function framedClient(kind: FramedKind, port: number): FramedClient {
  const client =
    kind === 'lsp' ? new GodotLSPClient(port, '127.0.0.1') : new GodotDAPClient(port, '127.0.0.1');
  const send: unknown = Reflect.get(client, 'sendRequest');
  assert.ok(typeof send === 'function', 'both clients build a request in sendRequest');
  return {
    ask: async (name, waitMs) => (await Reflect.apply(send, client, [name, {}, waitMs])) as unknown,
    close: () => (client instanceof GodotLSPClient ? client.disconnect() : client.abandon()),
    held: () => Reflect.get(client, 'socket') as unknown,
    knowsAStop: () => client instanceof GodotDAPClient && client.whereItStopped() !== null,
    waiting: () => {
      const table: unknown = Reflect.get(client, 'requests');
      assert.ok(table instanceof PendingRequests);
      return table.waiting().length;
    },
  };
}

interface FramedRequest {
  readonly tag: number;
  readonly name: string;
  connection: number;
  id: number;
  state: 'waiting' | 'settled';
  expected: string;
  got: string | null;
}

interface FramedModel {
  readonly kind: FramedKind;
  readonly peer: FramedPeer;
  readonly client: FramedClient;
  readonly requests: FramedRequest[];
}

function framedOutcome(kind: FramedKind, error: unknown): string {
  const said = error instanceof Error ? error.message : String(error);
  if (error instanceof LSPTimeout || said.startsWith('DAP request timed out')) {
    return 'timeout';
  }
  if (kind === 'lsp') {
    const told = normalizeLSPError(error, 0);
    if (told.startsWith('Godot LSP is unavailable on port')) {
      return 'closed';
    }
  }
  const name = kind === 'lsp' ? 'LSP' : 'DAP';
  if (said === 'DAP connection closed') {
    return 'closed';
  }
  if (said === 'The DAP connection was let go before it opened') {
    return 'unopened';
  }
  if (said.startsWith(`Godot ${name} connection error: `) || said.startsWith('DAP connection error: ')) {
    return 'reset';
  }
  if (said.startsWith(`Godot ${name} stream exceeded`)) {
    return 'oversized';
  }
  const failed = /no (\d+)$/.exec(said);
  return failed?.[1] === undefined ? `other: ${said}` : `fail:${failed[1]}`;
}

function framedAnswer(kind: FramedKind, request: { name: string; id: number }, how: 'ok' | 'fail'): Buffer {
  const tag = Number(request.name.slice(1));
  if (kind === 'lsp') {
    return frame(
      how === 'ok'
        ? { jsonrpc: '2.0', id: request.id, result: { tag } }
        : { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `no ${String(tag)}` } },
    );
  }
  return frame({
    seq: 1,
    type: 'response',
    request_seq: request.id,
    command: request.name,
    success: how === 'ok',
    ...(how === 'ok' ? { body: { tag } } : { message: `no ${String(tag)}` }),
  });
}

function settleFramed(request: FramedRequest, outcome: string): void {
  request.state = 'settled';
  request.expected = outcome;
}

async function askFramed(model: FramedModel, waitMs: number): Promise<FramedRequest> {
  const request = sendFramed(model, waitMs);
  await arrivedFramed(model, request);
  return request;
}

function sendFramed(model: FramedModel, waitMs: number): FramedRequest {
  const tag = model.requests.length;
  const request: FramedRequest = {
    tag,
    name: `m${String(tag)}`,
    connection: -1,
    id: -1,
    state: 'waiting',
    expected: '',
    got: null,
  };
  model.requests.push(request);
  model.client.ask(request.name, waitMs).then(
    (value) => {
      assert.equal(request.got, null, 'a request settles once');
      request.got = `ok:${JSON.stringify(value)}`;
    },
    (error: unknown) => {
      assert.equal(request.got, null, 'a request settles once');
      request.got = framedOutcome(model.kind, error);
    },
  );
  return request;
}

async function arrivedFramed(model: FramedModel, request: FramedRequest): Promise<void> {
  await eventually(() => model.peer.seen.has(request.name));
  const arrived = model.peer.seen.get(request.name);
  assert.ok(arrived !== undefined);
  request.connection = arrived.connection;
  request.id = arrived.id;
}

function framedWaiting(model: FramedModel): FramedRequest[] {
  return model.requests.filter((request) => request.state === 'waiting');
}

function framedHeldBy(model: FramedModel): { socket: Socket; number: number } | undefined {
  const number = model.peer.connections.length - 1;
  const socket = model.peer.connections[number];
  return socket === undefined || socket.destroyed ? undefined : { socket, number };
}

function framedAnswers(model: FramedModel, step: FramedStep): Promise<void> {
  const waiting = framedWaiting(model);
  const request = waiting[step.at % Math.max(waiting.length, 1)];
  if (request !== undefined) {
    answerFramed(model, request, step.how);
  }
  return Promise.resolve();
}

function answerFramed(model: FramedModel, request: FramedRequest, how: 'ok' | 'fail'): void {
  model.peer.connections[request.connection]?.write(framedAnswer(model.kind, request, how));
  settleFramed(
    request,
    how === 'ok' ? `ok:${JSON.stringify({ tag: request.tag })}` : `fail:${String(request.tag)}`,
  );
}

function framedAnswersAgain(model: FramedModel, step: FramedStep): Promise<void> {
  const answered = model.requests.filter(
    (request) =>
      request.state === 'settled' && model.peer.connections[request.connection]?.destroyed === false,
  );
  const request = answered[step.at % Math.max(answered.length, 1)];
  if (request !== undefined) {
    model.peer.connections[request.connection]?.write(framedAnswer(model.kind, request, step.how));
  }
  return Promise.resolve();
}

function framedAnswersNothingAsked(model: FramedModel, step: FramedStep): Promise<void> {
  framedHeldBy(model)?.socket.write(framedAnswer(model.kind, { name: 'm-1', id: 900_000 + step.at }, 'ok'));
  return Promise.resolve();
}

function framedServerAsks(model: FramedModel, step: FramedStep): Promise<void> {
  const waiting = framedWaiting(model);
  const request = waiting[step.at % Math.max(waiting.length, 1)];
  if (request === undefined || model.kind !== 'lsp') {
    return Promise.resolve();
  }
  model.peer.connections[request.connection]?.write(
    frame({ jsonrpc: '2.0', id: request.id, method: 'workspace/applyEdit', params: {} }),
  );
  return Promise.resolve();
}

async function framedAsksOnce(model: FramedModel): Promise<void> {
  await askFramed(model, FRAMED_WAIT_MS);
}

async function framedWaitsOut(model: FramedModel): Promise<void> {
  settleFramed(await askFramed(model, FRAMED_SHORT_WAIT_MS), 'timeout');
}

function framedPeerEnds(end: 'closed' | 'reset' | 'oversized'): (model: FramedModel) => Promise<void> {
  return async (model) => {
    const held = framedHeldBy(model);
    if (held === undefined) {
      return;
    }
    for (const request of framedWaiting(model)) {
      if (request.connection === held.number) {
        settleFramed(request, end);
      }
    }
    if (end === 'closed') {
      held.socket.destroy();
    } else if (end === 'reset') {
      held.socket.resetAndDestroy();
    } else {
      held.socket.write(Buffer.from('Content-Length: 999999999\r\n\r\n', 'ascii'));
    }
    await eventually(() => model.client.held() === null);
  };
}

async function framedClientCloses(model: FramedModel): Promise<void> {
  const closing = model.client.close();
  for (const request of framedWaiting(model)) {
    settleFramed(request, 'closed');
  }
  await askFramed(model, FRAMED_WAIT_MS);
  await closing;
}

async function framedAnswerAsLetGo(model: FramedModel, step: FramedStep): Promise<void> {
  const held = framedHeldBy(model);
  const onHeld = framedWaiting(model).filter((request) => request.connection === held?.number);
  const request = onHeld[step.at % Math.max(onHeld.length, 1)];
  if (request === undefined || model.client.held() === null) {
    return;
  }
  const closing = model.client.close();
  answerFramed(model, request, step.how);
  for (const other of framedWaiting(model)) {
    settleFramed(other, 'closed');
  }
  await closing;
}

async function framedStopAsLetGo(model: FramedModel): Promise<void> {
  const held = framedHeldBy(model);
  if (model.kind === 'dap' && held !== undefined && model.client.held() !== null) {
    held.socket.write(
      frame({ seq: 1, type: 'event', event: 'stopped', body: { reason: 'breakpoint', threadId: 1 } }),
    );
  }
  await framedClientCloses(model);
  assert.equal(model.client.knowsAStop(), false, 'a stop the let-go connection said is not kept');
}

async function framedDialLetGo(model: FramedModel): Promise<void> {
  if (model.client.held() !== null) {
    return;
  }
  const dialling = sendFramed(model, FRAMED_WAIT_MS);
  await model.client.close();
  if (model.kind === 'dap') {
    settleFramed(dialling, 'unopened');
  } else {
    await arrivedFramed(model, dialling);
  }
  await askFramed(model, FRAMED_WAIT_MS);
}

const FRAMED_STEPS: Record<FramedStep['kind'], (model: FramedModel, step: FramedStep) => Promise<void>> = {
  request: framedAsksOnce,
  answer: framedAnswers,
  late: framedAnswersAgain,
  stray: framedAnswersNothingAsked,
  serverRequest: framedServerAsks,
  unanswered: framedWaitsOut,
  close: framedPeerEnds('closed'),
  reset: framedPeerEnds('reset'),
  oversized: framedPeerEnds('oversized'),
  clientClose: framedClientCloses,
  answerAsLetGo: framedAnswerAsLetGo,
  stopAsLetGo: framedStopAsLetGo,
  dialLetGo: framedDialLetGo,
};

async function checkFramedModel(model: FramedModel): Promise<void> {
  await eventually(() =>
    model.requests.every((request) => request.state === 'waiting' || request.got !== null),
  );
  for (const request of model.requests) {
    assert.equal(
      request.got,
      request.state === 'settled' ? request.expected : null,
      `request ${String(request.tag)}`,
    );
  }
  assert.equal(model.client.waiting(), framedWaiting(model).length, 'requests the client waits on');
}

export async function everyFramedRequestSettlesOnceWithItsOwnAnswer(kind: FramedKind): Promise<void> {
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    await fc.assert(
      fc.property(fc.array(framedStep, { maxLength: 15 }), async (steps) => {
        const peer = await framedPeer();
        const model: FramedModel = { kind, peer, client: framedClient(kind, peer.port), requests: [] };
        try {
          for (const step of steps) {
            await FRAMED_STEPS[step.kind](model, step);
            await checkFramedModel(model);
          }
          await model.client.close();
          for (const request of framedWaiting(model)) {
            settleFramed(request, 'closed');
          }
          await checkFramedModel(model);
          assert.equal(model.client.waiting(), 0, 'nothing waits once the client is closed');
        } finally {
          await model.client.close();
          await peer.stop();
        }
      }),
      { numRuns: 25 },
    );
  } finally {
    quiet.mockRestore();
  }
}
