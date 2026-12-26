import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DebugObserver } from './debugger-link.js';
import { type DebuggerMessage, framedCommand, type GodotValue, type SentValue } from './godot-variant.js';
import { isEngineMethod, UNNAMED_PREFIX } from './profile-signatures.js';
import type { FunctionTotals, ProfileTotals } from './profile-totals.js';
import { parseProjectGodot } from './resources.js';

type FunctionSums = { -readonly [Key in keyof FunctionTotals]-?: FunctionTotals[Key] };

function functionsSectionAt(data: readonly GodotValue[]): number | null {
  let at = 6;
  const servers = data[at];
  if (typeof servers !== 'number') {
    return null;
  }
  at += 1;
  for (let server = 0; server < servers; server += 1) {
    const fields = data[at + 1];
    if (typeof fields !== 'number') {
      return null;
    }
    at += 2 + fields;
  }
  return at;
}

const QUEUE_SETTING = 'limits/debugger/max_queued_messages';
const QUEUE_DEFAULT = 2048;

const QUEUE_HEADROOM = 512;

export function frameFunctionsFor(queued: number): number {
  return Math.max(64, queued - QUEUE_HEADROOM);
}

export function queuedMessagesOf(projectGodot: string | null): number {
  const set = projectGodot === null ? undefined : parseProjectGodot(projectGodot)['network']?.[QUEUE_SETTING];
  return typeof set === 'number' && Number.isInteger(set) && set > 0 ? set : QUEUE_DEFAULT;
}

export function profileFrameFunctions(projectPath: string | null): number {
  let projectGodot: string | null = null;
  if (projectPath !== null) {
    try {
      projectGodot = readFileSync(join(projectPath, 'project.godot'), 'utf8');
    } catch {
      // The engine's default queue
    }
  }
  return frameFunctionsFor(queuedMessagesOf(projectGodot));
}

const PROFILE_SENT = 'gdharness:profile_sent';
const PROFILE_RECEIVED = 'gdharness:profile_received';

export const PROFILE_FROM_START = 'GDHARNESS_PROFILE_FROM_START';

const PROFILER_SWITCH = 'profiler:servers';

export function profilerOn(frameFunctions: number, engineCalls = false): Uint8Array {
  return framedCommand(PROFILER_SWITCH, profilerOnData(frameFunctions, engineCalls));
}

function profilerOnData(frameFunctions: number, engineCalls: boolean): SentValue[] {
  return [true, [frameFunctions, engineCalls]];
}

export function withEngineArguments(args: readonly string[], extra: readonly string[]): string[] {
  const user = args.indexOf('--');
  return user < 0 ? [...args, ...extra] : [...args.slice(0, user), ...extra, ...args.slice(user)];
}

const QUEUE_OVERFLOW = 'TOO_MANY_MESSAGES';
const DROPPED_COUNT = /(\d+) messages were dropped/;

export class ProfileAggregate {
  private readonly names = new Map<number, string>();
  private totals = new Map<string, FunctionSums>();
  private complete = false;
  private frames = 0;
  private lastFrameAt: number | null = null;
  private firstFrame: number | null = null;
  private lastFrame: number | null = null;
  private unreadable = 0;
  private cappedFrames = 0;
  private totalCapped = false;
  private totalEngineMethods = 0;
  private dropped = 0;
  private readonly startedAt: number;
  private readonly frameFunctions: number;
  private readonly engineCalls: boolean;

  constructor(startedAt: number, frameFunctions: number, engineCalls = false) {
    this.startedAt = startedAt;
    this.frameFunctions = frameFunctions;
    this.engineCalls = engineCalls;
  }

  take(received: DebuggerMessage, now: number): void {
    if ('unreadable' in received) {
      this.unreadable += 1;
      return;
    }
    if (received.message === 'error' && received.data[7] === QUEUE_OVERFLOW) {
      this.takeOverflow(received.data);
    } else if (received.message === 'servers:function_signature') {
      this.takeSignature(received.data);
    } else if (received.message === 'servers:profile_frame') {
      this.takeFrame(received.data, now);
    } else if (received.message === 'servers:profile_total') {
      this.takeTotal(received.data, now);
    }
  }

  private takeOverflow(data: readonly GodotValue[]): void {
    const said = typeof data[8] === 'string' ? DROPPED_COUNT.exec(data[8]) : null;
    this.dropped += said === null ? 1 : Number(said[1]);
  }

  private takeSignature(data: readonly GodotValue[]): void {
    const [name, id] = data;
    if (typeof name === 'string' && typeof id === 'number') {
      this.names.set(id, name);
    }
  }

  private takeFrame(data: readonly GodotValue[], now: number): void {
    const added = this.addFrame(data, this.totals);
    if (added === null) {
      this.unreadable += 1;
      return;
    }
    this.frames += 1;
    this.lastFrameAt = now;
    this.cappedFrames += added.carried >= this.frameFunctions ? 1 : 0;
    const numbered = data[0];
    if (typeof numbered === 'number') {
      this.firstFrame ??= numbered;
      this.lastFrame = numbered;
    }
  }

  private takeTotal(data: readonly GodotValue[], now: number): void {
    const whole = new Map<string, FunctionSums>();
    const added = this.addFrame(data, whole);
    if (added === null) {
      this.unreadable += 1;
      return;
    }
    for (const [name, sum] of whole) {
      sum.engineSeconds += this.totals.get(name)?.engineSeconds ?? 0;
    }
    this.totals = whole;
    this.complete = true;
    this.lastFrameAt = now;
    this.totalCapped = added.carried >= this.frameFunctions;
    this.totalEngineMethods = added.engineMethods;
  }

  private addFrame(
    data: readonly GodotValue[],
    into: Map<string, FunctionSums>,
  ): { readonly carried: number; readonly engineMethods: number } | null {
    const at = functionsSectionAt(data);
    if (at === null) {
      return null;
    }
    const values = data[at];
    if (typeof values !== 'number' || values % 5 !== 0) {
      return null;
    }
    const read = this.frameRowsOf(data, at + 1, values);
    if (read === null) {
      return null;
    }
    let engineMethods = 0;
    for (const [name, calls, self, total, internal] of read) {
      if (isEngineMethod(name)) {
        engineMethods += 1;
        continue;
      }
      const sum = into.get(name) ?? { calls: 0, selfSeconds: 0, totalSeconds: 0, engineSeconds: 0 };
      sum.calls += calls;
      sum.selfSeconds += self;
      sum.totalSeconds += total;
      sum.engineSeconds += internal;
      into.set(name, sum);
    }
    return { carried: values / 5, engineMethods };
  }

  private frameRowsOf(
    data: readonly GodotValue[],
    at: number,
    values: number,
  ): [string, number, number, number, number][] | null {
    const read: [string, number, number, number, number][] = [];
    for (let index = 0; index < values; index += 5) {
      const [id, calls, self, total, internal] = data.slice(at + index, at + index + 5);
      if (
        typeof id !== 'number' ||
        typeof calls !== 'number' ||
        typeof self !== 'number' ||
        typeof total !== 'number' ||
        typeof internal !== 'number'
      ) {
        return null;
      }
      read.push([this.names.get(id) ?? `${UNNAMED_PREFIX}${id}`, calls, self, total, internal]);
    }
    return read;
  }

  snapshot(): ProfileTotals {
    return {
      startedAt: this.startedAt,
      lastFrameAt: this.lastFrameAt,
      frames: this.frames,
      complete: this.complete,
      functions: Object.fromEntries(this.totals),
      unreadable: this.unreadable,
      frameFunctions: this.frameFunctions,
      cappedFrames: this.cappedFrames,
      totalCapped: this.totalCapped,
      engineCalls: this.engineCalls,
      ...(this.totalEngineMethods > 0 ? { totalEngineMethods: this.totalEngineMethods } : {}),
      ...(this.dropped > 0 ? { dropped: this.dropped } : {}),
      ...(this.firstFrame === null || this.lastFrame === null
        ? {}
        : { firstFrame: this.firstFrame, lastFrame: this.lastFrame }),
    };
  }
}

export class ProfileObserver implements DebugObserver {
  private aggregate: ProfileAggregate | null = null;
  private readonly changed: (totals: ProfileTotals) => void;
  private readonly frameFunctions: number;
  private readonly engineCalls: boolean;

  constructor(changed: (totals: ProfileTotals) => void, frameFunctions: number, engineCalls = false) {
    this.changed = changed;
    this.frameFunctions = frameFunctions;
    this.engineCalls = engineCalls;
  }

  connected(send: (message: string, data: readonly SentValue[]) => void): void {
    const aggregate = new ProfileAggregate(Date.now(), this.frameFunctions, this.engineCalls);
    this.aggregate = aggregate;
    send(PROFILER_SWITCH, profilerOnData(this.frameFunctions, this.engineCalls));
    this.changed(aggregate.snapshot());
  }

  message(received: DebuggerMessage, send: (message: string, data: readonly SentValue[]) => void): void {
    const aggregate = this.aggregate;
    if (aggregate === null) {
      return;
    }
    if ('message' in received && received.message === PROFILE_SENT) {
      send(PROFILE_RECEIVED, []);
    }
    aggregate.take(received, Date.now());
    if (
      'message' in received &&
      (received.message === 'servers:profile_frame' || received.message === 'servers:profile_total')
    ) {
      this.changed(aggregate.snapshot());
    }
  }

  totals(): ProfileTotals | null {
    return this.aggregate?.snapshot() ?? null;
  }
}
