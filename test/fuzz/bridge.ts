import { jest } from 'bun:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { BridgeTimeout, EditorClosing } from '../../src/bridge-errors.js';
import { createBridge, type GodotBridge } from '../../src/godot-bridge.js';
import { PendingRequests } from '../../src/pending-requests.js';
import { isRecord } from '../../src/records.js';
import { greeting } from '../support/greeting.js';
import { sweep } from '../support/sweep.js';

const BRIDGE_ANSWER_MS = 1000;

class StandInEditor extends EventEmitter {
  readyState = 1;
  readonly sent: Record<string, unknown>[] = [];
  closedWith = 0;

  send(text: string): void {
    const message: unknown = JSON.parse(text);
    assert.ok(isRecord(message));
    this.sent.push(message);
  }

  close(code = 1000, reason = ''): void {
    this.readyState = 3;
    this.closedWith = code;
    this.emit('close', code, Buffer.from(reason));
  }

  terminate(): void {
    this.readyState = 3;
    this.emit('close', 1006, Buffer.from(''));
  }
}

interface BridgeCall {
  readonly tag: number;
  readonly key: string | null;
  state: 'queued' | 'sent' | 'settled';
  wasSent: boolean;
  deadline: number;
  sock: StandInEditor | null;
  expected: string;
  got: string | null;
}

interface BridgeModel {
  readonly bridge: GodotBridge;
  readonly sockets: StandInEditor[];
  readonly calls: BridgeCall[];
  readonly project: string;
  holds: StandInEditor | null;
  greeted: boolean;
  idle: boolean;
  clock: number;
}

interface BridgeStep {
  kind:
    | 'connect'
    | 'hello'
    | 'request'
    | 'answer'
    | 'stale'
    | 'late'
    | 'tick'
    | 'drop'
    | 'quiet'
    | 'fault'
    | 'staleClose'
    | 'idle';
  key: number;
  at: number;
  how: 'ok' | 'fail' | 'unreadable' | 'closing';
  ms: number;
}

const bridgeStep: fc.Arbitrary<BridgeStep> = fc.record({
  kind: fc.constantFrom(
    'connect' as const,
    'connect' as const,
    'hello' as const,
    'hello' as const,
    'request' as const,
    'request' as const,
    'answer' as const,
    'answer' as const,
    'stale' as const,
    'late' as const,
    'tick' as const,
    'drop' as const,
    'quiet' as const,
    'quiet' as const,
    'fault' as const,
    'staleClose' as const,
    'staleClose' as const,
    'idle' as const,
  ),
  key: fc.integer({ min: -1, max: 1 }),
  at: fc.nat(),
  how: fc.constantFrom('ok' as const, 'fail' as const, 'unreadable' as const, 'closing' as const),
  ms: fc.integer({ min: 1, max: 1500 }),
});

function bridgeOutcome(error: unknown): string {
  if (error instanceof BridgeTimeout) {
    return 'timeout';
  }
  if (error instanceof EditorClosing) {
    return 'closing';
  }
  const said = error instanceof Error ? error.message : String(error);
  const known: Record<string, string> = {
    'Godot is not connected': 'not-connected',
    'GodotBridge stopped': 'stopped',
  };
  if (said.startsWith('Godot disconnected during request')) {
    return 'dropped';
  }
  if (said.startsWith('The editor answered')) {
    return 'unreadable';
  }
  return known[said] ?? (said.startsWith('failed ') ? said : `other: ${said}`);
}

function bridgeConnected(model: BridgeModel): boolean {
  return model.holds?.readyState === 1 && model.greeted;
}

function settleBridgeCall(call: BridgeCall, outcome: string): void {
  call.state = 'settled';
  call.expected = outcome;
}

function dispatchBridgeCall(model: BridgeModel, call: BridgeCall): void {
  if (!bridgeConnected(model)) {
    settleBridgeCall(call, 'not-connected');
    return;
  }
  call.state = 'sent';
  call.wasSent = true;
  call.deadline = model.clock + BRIDGE_ANSWER_MS;
  call.sock = model.holds;
}

function promoteBridgeCalls(model: BridgeModel): void {
  for (let moved = true; moved; ) {
    moved = false;
    for (const call of model.calls) {
      const ahead = model.calls.some(
        (other) => other.key === call.key && other.tag < call.tag && other.state !== 'settled',
      );
      if (call.state === 'queued' && call.key !== null && !ahead) {
        dispatchBridgeCall(model, call);
        moved = true;
      }
    }
  }
}

function askBridge(model: BridgeModel, step: BridgeStep): void {
  const tag = model.calls.length;
  const key = step.key < 0 ? null : `res://scene-${String(step.key)}.tscn`;
  const call: BridgeCall = {
    tag,
    key,
    state: 'queued',
    wasSent: false,
    deadline: 0,
    sock: null,
    expected: '',
    got: null,
  };
  model.calls.push(call);
  const args = key === null ? { tag } : { tag, scenePath: key };
  model.bridge.invokeTool('probe', args).then(
    (value) => {
      assert.equal(call.got, null, 'a request settles once');
      call.got = `ok:${JSON.stringify(value)}`;
    },
    (error: unknown) => {
      assert.equal(call.got, null, 'a request settles once');
      call.got = bridgeOutcome(error);
    },
  );
  if (key === null) {
    dispatchBridgeCall(model, call);
  }
}

function bridgeWire(model: BridgeModel): Map<number, string> {
  const wire = new Map<number, string>();
  for (const sock of model.sockets) {
    for (const message of sock.sent) {
      const args = message['args'];
      if (message['type'] === 'tool_invoke' && isRecord(args) && typeof message['id'] === 'string') {
        const tag = Number(args['tag']);
        assert.ok(!wire.has(tag), `request ${String(tag)} went out once`);
        wire.set(tag, message['id']);
      }
    }
  }
  return wire;
}

function answerBridge(model: BridgeModel, step: BridgeStep): void {
  const sent = model.calls.filter((call) => call.state === 'sent' && call.sock === model.holds);
  const call = sent[step.at % Math.max(sent.length, 1)];
  const id = call === undefined ? undefined : bridgeWire(model).get(call.tag);
  if (call === undefined || id === undefined || model.holds === null) {
    return;
  }
  const failed = `failed ${String(call.tag)}`;
  const answers = {
    ok: [{ success: true, result: { answer: call.tag } }, `ok:${JSON.stringify({ answer: call.tag })}`],
    fail: [{ success: false, error: failed }, failed],
    unreadable: [{ success: 'yes' }, 'unreadable'],
    closing: [{ success: false, closing: true, error: 'The editor is quitting.' }, 'closing'],
  } as const;
  const [fields, outcome] = answers[step.how];
  model.holds.emit('message', Buffer.from(JSON.stringify({ type: 'tool_result', id, ...fields })));
  settleBridgeCall(call, outcome);
}

function misdirectedAnswer(model: BridgeModel, step: BridgeStep): void {
  const aimed = step.kind === 'stale' ? 'sent' : 'settled';
  const calls = model.calls.filter((call) => call.state === aimed && (aimed === 'sent' || call.wasSent));
  const call = calls[step.at % Math.max(calls.length, 1)];
  const id = call === undefined ? undefined : bridgeWire(model).get(call.tag);
  const old = model.sockets.filter((sock) => sock !== model.holds);
  const through = step.kind === 'stale' ? old[step.at % Math.max(old.length, 1)] : model.holds;
  if (id === undefined || through === undefined || through === null) {
    return;
  }
  const reply = { type: 'tool_result', id, success: true, result: { answer: 'wrong request' } };
  through.emit('message', Buffer.from(JSON.stringify(reply)));
}

function connectBridgeSocket(model: BridgeModel): void {
  const sock = new StandInEditor();
  model.sockets.push(sock);
  const accept: unknown = Reflect.get(model.bridge, 'handleConnection');
  assert.ok(typeof accept === 'function');
  const held = model.holds !== null && model.holds.readyState !== 3;
  Reflect.apply(accept, model.bridge, [sock, true]);
  if (held) {
    assert.equal(sock.closedWith, 4000, 'a second editor is refused while the first is open');
    return;
  }
  model.holds = sock;
  model.greeted = false;
}

function dropBridgeSocket(model: BridgeModel): void {
  endBridgeSocket(model, (sock) => {
    sock.terminate();
  });
}

function faultBridgeSocket(model: BridgeModel): void {
  endBridgeSocket(model, (sock) => {
    sock.readyState = 2;
    sock.emit('error', new Error('read ECONNRESET'));
  });
}

function endBridgeSocket(model: BridgeModel, end: (sock: StandInEditor) => void): void {
  const sock = model.holds;
  if (sock === null) {
    return;
  }
  end(sock);
  const outcome = model.greeted && model.idle ? 'closing' : 'dropped';
  for (const call of model.calls) {
    if (call.state === 'sent') {
      settleBridgeCall(call, outcome);
    }
  }
  model.holds = null;
  model.greeted = false;
}

function greetBridge(model: BridgeModel): void {
  if (model.holds !== null && !model.greeted) {
    const hello = greeting(model.project, { opened_by_a_server: true });
    model.holds.emit('message', Buffer.from(JSON.stringify(hello)));
    model.greeted = true;
  }
}

function tickBridge(model: BridgeModel, step: BridgeStep): void {
  model.clock += step.ms;
  jest.advanceTimersByTime(step.ms);
  for (const call of model.calls) {
    if (call.state === 'sent' && call.deadline <= model.clock) {
      settleBridgeCall(call, 'timeout');
    }
  }
}

function writeIdleRecord(model: BridgeModel): void {
  mkdirSync(join(model.project, '.godot'), { recursive: true });
  const record = {
    pid: process.pid,
    closedAt: new Date().toISOString(),
    idleMinutes: 10,
    arguments: [],
    scenes: [],
  };
  writeFileSync(join(model.project, '.godot', 'gdharness-editor-idle.json'), JSON.stringify(record));
  model.idle = true;
}

function closeAReplacedSocket(model: BridgeModel, step: BridgeStep): void {
  const old = model.sockets.filter((sock) => sock !== model.holds);
  old[step.at % Math.max(old.length, 1)]?.emit('close', 1000, Buffer.from(''));
}

function goQuiet(model: BridgeModel): void {
  if (model.holds?.readyState === 1) {
    model.holds.readyState = 3;
  }
}

const BRIDGE_STEPS: Record<BridgeStep['kind'], (model: BridgeModel, step: BridgeStep) => void> = {
  connect: connectBridgeSocket,
  hello: greetBridge,
  request: askBridge,
  answer: answerBridge,
  stale: misdirectedAnswer,
  late: misdirectedAnswer,
  tick: tickBridge,
  drop: dropBridgeSocket,
  quiet: goQuiet,
  fault: faultBridgeSocket,
  staleClose: closeAReplacedSocket,
  idle: writeIdleRecord,
};

async function checkBridgeModel(model: BridgeModel): Promise<void> {
  await new Promise((settle) => {
    setImmediate(settle);
  });
  promoteBridgeCalls(model);
  const wire = bridgeWire(model);
  for (const call of model.calls) {
    assert.equal(wire.has(call.tag), call.wasSent, `request ${String(call.tag)} is sent exactly when served`);
    assert.equal(call.got, call.state === 'settled' ? call.expected : null, `request ${String(call.tag)}`);
  }
  const pending: unknown = Reflect.get(model.bridge, 'pending');
  assert.ok(pending instanceof PendingRequests);
  assert.equal(
    pending.waiting().length,
    model.calls.filter((call) => call.state === 'sent').length,
    'pending requests',
  );
  assert.equal(model.bridge.isConnected(), bridgeConnected(model));
}

export async function everyBridgeRequestSettlesOnceWithItsOwnAnswer(): Promise<void> {
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.useFakeTimers();
  try {
    await fc.assert(
      fc.property(fc.array(bridgeStep, { maxLength: 40, size: 'max' }), async (steps) => {
        jest.clearAllTimers();
        const project = mkdtempSync(join(tmpdir(), 'gdharness-fuzz-bridge-'));
        try {
          const model: BridgeModel = {
            bridge: createBridge(0, BRIDGE_ANSWER_MS, '127.0.0.1'),
            sockets: [],
            calls: [],
            project,
            holds: null,
            greeted: false,
            idle: false,
            clock: 0,
          };
          for (const step of steps) {
            BRIDGE_STEPS[step.kind](model, step);
            await checkBridgeModel(model);
          }
          await model.bridge.stop();
          for (const call of model.calls) {
            if (call.state === 'sent') {
              settleBridgeCall(call, 'stopped');
            }
          }
          model.holds = null;
          await checkBridgeModel(model);
          jest.advanceTimersByTime(2 * BRIDGE_ANSWER_MS);
          await checkBridgeModel(model);
          assert.ok(
            model.calls.every((call) => call.state === 'settled' && call.got === call.expected),
            'nothing is left pending after the bridge closes',
          );
          assert.equal(jest.getTimerCount(), 0, 'no timer outlives the bridge');
        } finally {
          sweep(project);
        }
      }),
      { numRuns: 150 },
    );
  } finally {
    jest.useRealTimers();
    quiet.mockRestore();
  }
}
