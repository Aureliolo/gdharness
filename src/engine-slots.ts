import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { availableParallelism, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from './alive.js';
import { cacheHome } from './cache-home.js';
import {
  type CallProgress as CallProgressFn,
  callProgress,
  callSignal,
  callSlotWaits,
  type SlotWaits,
} from './call-signal.js';
import { Refusal } from './errors.js';
import { wholeFlag } from './launch.js';
import { type OsLock, tryOsLock } from './os-lock.js';
import { Ticket, waitingAhead } from './slot-line.js';

const HELD_VARIABLE = 'GODOT_ENGINE_HELD';

export function onTheSlot(env: NodeJS.ProcessEnv, lock: string): NodeJS.ProcessEnv {
  return { ...env, [HELD_VARIABLE]: lock };
}

export const SLOTS_VARIABLE = 'GODOT_ENGINE_SLOTS';
export const SLOT_COUNT_VARIABLE = 'GODOT_ENGINE_SLOT_COUNT';
const PROCESSORS_A_SLOT = 2;

interface SlotsChosen {
  readonly directory: string;
  readonly count: number;
}

interface SlotsMachine {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly processors: number;
  readonly home: string;
  readonly cwd: string;
}

function thisMachine(): SlotsMachine {
  return {
    env: process.env,
    platform: process.platform,
    processors: availableParallelism(),
    home: homedir(),
    cwd: process.cwd(),
  };
}

function machineSlotsDirectory(machine: SlotsMachine = thisMachine()): string {
  const named = nonEmpty(machine.env[SLOTS_VARIABLE]);
  return named === undefined
    ? join(cacheHome(machine.env, machine.platform, machine.home), 'slots')
    : resolve(machine.cwd, named);
}

export function machineSlots(
  asked: { readonly directory: string | null; readonly count: number | null } = {
    directory: null,
    count: null,
  },
  machine: SlotsMachine = thisMachine(),
): SlotsChosen {
  const { env } = machine;
  const directory = asked.directory ?? machineSlotsDirectory(machine);
  const counted = nonEmpty(env[SLOT_COUNT_VARIABLE]);
  let count = asked.count;
  if (count === null && counted !== undefined) {
    count = wholeFlag(counted, SLOT_COUNT_VARIABLE);
  }
  return { directory, count: count ?? Math.max(1, Math.floor(machine.processors / PROCESSORS_A_SLOT)) };
}

const SLOT_COUNT_FILE = 'count';

function slotCountFileOf(directory: string): number | undefined {
  try {
    const text = readFileSync(join(directory, SLOT_COUNT_FILE), 'utf8').trim();
    const count = /^\d+$/.test(text) ? Number(text) : 0;
    return Number.isSafeInteger(count) && count > 0 ? count : undefined;
  } catch {
    return undefined;
  }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

export const SLOT_WAITS_VARIABLE = 'GDHARNESS_SLOT_WAITS';
export const SLOT_HOLDS_VARIABLE = 'GDHARNESS_SLOT_HOLDS';

function appendTimes(variable: string, fromMs: number, toMs: number): void {
  const path = nonEmpty(process.env[variable]);
  if (path === undefined) {
    return;
  }
  try {
    appendFileSync(path, `${(fromMs / 1000).toFixed(3)} ${(toMs / 1000).toFixed(3)}\n`);
  } catch {
    // log must not fail a take
  }
}

const SLOT_LOOK_MS = 1000;
const WAIT_SAID_MS = 20_000;
const COMMAND_WAIT_SAID_MS = 2000;
const TAKE_OVER_MS = 10_000;
const TAKE_OVER_LOOK_MS = 25;
const GAME_LOOK_MS = 1000;

export class EngineSlots {
  private readonly held = new Map<string, OsLock>();
  private readonly tookAt = new Map<string, number>();
  private readonly waitedMs = new Map<string, number>();
  private inherited: string | null = null;
  private saidAt = Number.NEGATIVE_INFINITY;
  private readonly handedOver = new Map<string, number>();

  readonly directory: string;
  private readonly configured: number;
  private cap: number;
  private readonly say: ((line: string) => void) | undefined;

  constructor(directory: string, count: number, say?: (line: string) => void) {
    this.directory = directory;
    this.configured = count;
    this.cap = count;
    this.say = say;
  }

  get count(): number {
    return this.cap;
  }

  async take(
    signal?: AbortSignal,
    waiting?: (waitedMs: number) => void,
    blocked?: () => void,
  ): Promise<string> {
    const began = Date.now();
    let wroteAt = Number.NEGATIVE_INFINITY;
    try {
      const lock = await this.takeWaiting(began, signal, waiting, blocked, (now) => {
        if (now - wroteAt >= SLOT_LOOK_MS) {
          wroteAt = now;
          appendTimes(SLOT_WAITS_VARIABLE, began, now);
        }
      });
      this.waitedMs.set(lock, Date.now() - began);
      return lock;
    } finally {
      if (wroteAt > Number.NEGATIVE_INFINITY) {
        appendTimes(SLOT_WAITS_VARIABLE, began, Date.now());
      }
    }
  }

  private async takeWaiting(
    began: number,
    signal: AbortSignal | undefined,
    waiting: ((waitedMs: number) => void) | undefined,
    blocked: (() => void) | undefined,
    wrote: (now: number) => void,
  ): Promise<string> {
    let said = Number.NEGATIVE_INFINITY;
    let ticket: Ticket | undefined;
    try {
      for (;;) {
        signal?.throwIfAborted();
        const lock = this.takeFree(ticket);
        if (lock !== null) {
          return lock;
        }
        if (ticket === undefined) {
          ticket = new Ticket(this.directory, began);
          ticket.keep();
          blocked?.();
        } else {
          ticket.keep();
        }
        const now = Date.now();
        wrote(now);
        said = this.sayWaiting(now, began, said, waiting);
        const sayAt = this.nextSayAt(began, said, waiting !== undefined);
        await delay(
          Math.max(0, Math.min(SLOT_LOOK_MS, sayAt - Date.now())),
          undefined,
          signal === undefined ? {} : { signal },
        ).catch(() => undefined);
      }
    } finally {
      ticket?.leave();
    }
  }

  private sayWaiting(
    now: number,
    began: number,
    said: number,
    waiting: ((waitedMs: number) => void) | undefined,
  ): number {
    if (waiting !== undefined) {
      if (now - said < WAIT_SAID_MS) {
        return said;
      }
      waiting(now - began);
      return now;
    }
    if (
      this.say !== undefined &&
      this.held.size === 0 &&
      now - began >= COMMAND_WAIT_SAID_MS &&
      now - this.saidAt >= WAIT_SAID_MS
    ) {
      this.saidAt = now;
      this.say(slotWaitSaid(now - began, this.count, this.directory));
    }
    return said;
  }

  private nextSayAt(began: number, said: number, hasListener: boolean): number {
    if (hasListener) {
      return said + WAIT_SAID_MS;
    }
    if (this.say !== undefined && this.held.size === 0) {
      return Math.max(began + COMMAND_WAIT_SAID_MS, this.saidAt + WAIT_SAID_MS);
    }
    return Number.POSITIVE_INFINITY;
  }

  waitedFor(lock: string): number {
    const waited = this.waitedMs.get(lock) ?? 0;
    this.waitedMs.delete(lock);
    return waited;
  }

  takeFree(ticket?: Ticket): string | null {
    mkdirSync(this.directory, { recursive: true });
    this.cap = slotCountFileOf(this.directory) ?? this.configured;
    const inherited = this.inheritedByOne();
    if (inherited !== null) {
      return inherited;
    }
    // Counted before the slots, so a waiter that takes one in between is never counted as neither.
    const ahead = waitingAhead(this.directory, ticket?.name);
    if (this.cap - this.heldNow() <= ahead) {
      return null;
    }
    for (let slot = 0; slot < this.cap; slot += 1) {
      const path = join(this.directory, `${String(slot)}.held`);
      if (this.keptBackForKeeper(path)) {
        continue;
      }
      const lock = tryOsLock(path);
      if (lock !== null) {
        this.held.set(path, lock);
        this.tookAt.set(path, Date.now());
        return path;
      }
    }
    return null;
  }

  private heldNow(): number {
    let held = 0;
    for (const name of readdirSync(this.directory)) {
      if (!/^\d+\.held$/.test(name)) {
        continue;
      }
      const probe = tryOsLock(join(this.directory, name));
      if (probe === null) {
        held += 1;
      } else {
        probe.release();
      }
    }
    return held;
  }

  private keptBackForKeeper(path: string): boolean {
    const until = this.handedOver.get(path);
    if (until === undefined) {
      return false;
    }
    if (Date.now() < until) {
      const probe = tryOsLock(path);
      if (probe === null) {
        this.handedOver.delete(path);
        return false;
      }
      probe.release();
      return true;
    }
    this.handedOver.delete(path);
    return false;
  }

  handOver(lock: string): void {
    this.release(lock);
    this.handedOver.set(lock, Date.now() + TAKE_OVER_MS);
  }

  private inheritedByOne(): string | null {
    const named = nonEmpty(process.env[HELD_VARIABLE]);
    if (this.inherited !== null || named === undefined || this.held.has(named)) {
      return null;
    }
    if (!existsSync(named)) {
      return null;
    }
    try {
      const probe = tryOsLock(named);
      if (probe !== null) {
        probe.release();
        return null;
      }
    } catch {
      return null;
    }
    this.inherited = named;
    return named;
  }

  release(lock: string): void {
    if (lock === this.inherited) {
      this.inherited = null;
      return;
    }
    const holding = this.held.get(lock);
    if (holding === undefined) {
      return;
    }
    holding.release();
    this.held.delete(lock);
    appendTimes(SLOT_HOLDS_VARIABLE, this.tookAt.get(lock) ?? Date.now(), Date.now());
    this.tookAt.delete(lock);
  }

  releaseAll(): void {
    for (const lock of this.held.keys()) {
      this.release(lock);
    }
    this.inherited = null;
  }
}

let ours: EngineSlots | undefined;
let saidTo: ((line: string) => void) | undefined;

export function sayWaitsTo(say: (line: string) => void): void {
  saidTo = say;
}

function processSlots(): EngineSlots {
  const chosen = machineSlots();
  ours ??= new EngineSlots(chosen.directory, chosen.count, (line) => {
    saidTo?.(line);
  });
  return ours;
}

export function slotWaitSaid(waitedMs: number, count: number, directory: string): string {
  const so = `Waiting${waitedMs >= 1000 ? ` ${String(Math.round(waitedMs / 1000))} s so far` : ''} for an engine`;
  return `${so}: ${slotsSaid(count, directory)} ${count === 1 ? 'is' : 'are'} in use, and the engine starts when ${count === 1 ? 'it is' : 'one is'} given back.`;
}

function slotsSaid(count: number, directory: string): string {
  const where = `on this machine (${directory})`;
  return count === 1 ? `the one engine slot ${where}` : `all ${String(count)} engine slots ${where}`;
}

export function slotWaitedSaid(waitedMs: number, count: number, directory: string): string {
  return `This call waited ${String(Math.round(waitedMs / 1000))} s for an engine slot in all. When it first waited, ${slotsSaid(count, directory)} ${count === 1 ? 'was' : 'were'} in use.`;
}

const START_SLOT_WAIT_MS = 60_000;

export async function slotForStart(runtimeWaitMs: number): Promise<CallSlot | { readonly busy: string }> {
  const withinMs = Math.max(runtimeWaitMs, START_SLOT_WAIT_MS);
  const timer = new AbortController();
  const timeout = setTimeout(() => {
    timer.abort();
  }, withinMs);
  const call = callSignal();
  try {
    return await slotForCall(call === undefined ? timer.signal : AbortSignal.any([call, timer.signal]));
  } catch (error) {
    if (!timer.signal.aborted || call?.aborted === true) {
      throw error;
    }
    const slots = processSlots();
    return {
      busy: `${slotsSaid(slots.count, slots.directory)} stayed in use for ${String(withinMs / 1000)} s, as long as a start waits for one.`,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function withinTheLimit<T>(
  waits: SlotWaits | undefined,
  signal: AbortSignal | undefined,
  what: () => string,
  wait: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
  if (waits?.limitMs === undefined) {
    return await wait(signal);
  }
  const limitMs = waits.limitMs;
  const timer = new AbortController();
  const timeout = setTimeout(
    () => {
      timer.abort();
    },
    Math.max(0, limitMs - waits.ms),
  );
  try {
    return await wait(signal === undefined ? timer.signal : AbortSignal.any([signal, timer.signal]));
  } catch (error) {
    if (!timer.signal.aborted || signal?.aborted === true) {
      throw error;
    }
    throw new Refusal(
      `Nothing ran: this call waited ${String(Math.round(limitMs / 1000))} s for engine slots, as long as its timeoutMs, and ${what()}. Call again when the machine is less busy, or give a longer timeoutMs to wait longer.`,
    );
  } finally {
    clearTimeout(timeout);
  }
}

export async function slotForCall(signal: AbortSignal | undefined = callSignal()): Promise<CallSlot> {
  const slots = processSlots();
  const progress = callProgress();
  const waits = callSlotWaits();
  const began = Date.now();
  const wait = { blocked: false };
  const lock = await withinTheLimit(
    waits,
    signal,
    () => `${slotsSaid(slots.count, slots.directory)} stayed in use`,
    async (limited) =>
      await slots.take(
        limited,
        progress === undefined
          ? undefined
          : (waitedMs) => {
              progress(waitedMs / 1000, slotWaitSaid(waitedMs, slots.count, slots.directory));
            },
        () => {
          wait.blocked = true;
        },
      ),
  );
  if (waits !== undefined && wait.blocked) {
    waits.ms += Date.now() - began;
    waits.said ??= (waitedMs) => slotWaitedSaid(waitedMs, slots.count, slots.directory);
  }
  let released = false;
  const release = (): void => {
    if (!released) {
      released = true;
      slots.release(lock);
    }
  };
  return {
    lock,
    release,
    heldUntilGone: (pid) => {
      void untilGone(pid).finally(release);
    },
    leave: () => {
      if (!released) {
        released = true;
        slots.handOver(lock);
      }
    },
  };
}

async function untilGone(pid: number): Promise<void> {
  while (alive(pid)) {
    await delay(GAME_LOOK_MS);
  }
}

export async function takenOverSlot(lock: string): Promise<OsLock | null> {
  const until = Date.now() + TAKE_OVER_MS;
  for (;;) {
    const taken = tryOsLock(lock);
    if (taken !== null || Date.now() >= until) {
      return taken;
    }
    await delay(TAKE_OVER_LOOK_MS);
  }
}

export function handedRunSlot(
  run: { slot?: CallSlot; readonly projectPath: string | null },
  pid: number,
): void {
  const slot = run.slot;
  if (slot !== undefined) {
    delete run.slot;
    slot.heldUntilGone(pid);
  }
}

export function settledRunSlot(run: { slot?: CallSlot }): void {
  if (run.slot !== undefined) {
    run.slot.release();
    delete run.slot;
  }
}

export interface CallSlot {
  readonly lock: string;
  readonly release: () => void;
  readonly heldUntilGone: (pid: number) => void;
  readonly leave: () => void;
}

const withoutSlots = new AsyncLocalStorage<true>();
const keptForSteps = new AsyncLocalStorage<{ held: Promise<CallSlot> | null }>();

export const PROJECTS_FOLDER = 'projects';

export const SLOTLESS_FOLDER = 'slotless';
const SLOTS_A_SLOTLESS_PLACE = 4;

function slotlessWaitSaid(waitedMs: number, count: number): string {
  const so = `Waiting${waitedMs >= 1000 ? ` ${String(Math.round(waitedMs / 1000))} s so far` : ''} for an engine`;
  return `${so}: all ${String(count)} short-step engine places on this machine are in use, and this one starts when one is given back.`;
}

function slotlessCount(): number {
  return Math.max(1, Math.floor(availableParallelism() / (PROCESSORS_A_SLOT * SLOTS_A_SLOTLESS_PLACE)));
}

const PROJECT_LOOK_MS = 100;

export function projectLockOf(
  project: string | undefined,
  directory: string = machineSlotsDirectory(),
): string {
  const key =
    project === undefined
      ? 'none'
      : createHash('sha256').update(comparable(project)).digest('hex').slice(0, 16);
  return join(directory, PROJECTS_FOLDER, `${key}.held`);
}

function comparable(path: string): string {
  const resolved = resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function projectWaitSaid(waitedMs: number, project: string | undefined): string {
  const so = `Waiting${waitedMs >= 1000 ? ` ${String(Math.round(waitedMs / 1000))} s so far` : ''} for an engine`;
  return `${so}: another engine of ${projectNamed(project)} is running, and this one starts when it ends.`;
}

function projectWaitedSaid(waitedMs: number, project: string | undefined): string {
  return `This call waited ${String(Math.round(waitedMs / 1000))} s for another engine of ${projectNamed(project)} in all.`;
}

function projectNamed(project: string | undefined): string {
  return project === undefined ? 'no project' : `the project ${project}`;
}

function saidProjectWait(
  began: number,
  said: number,
  project: string | undefined,
  progress: CallProgressFn | undefined,
): number {
  const now = Date.now();
  if (progress !== undefined && now - said >= WAIT_SAID_MS) {
    progress((now - began) / 1000, projectWaitSaid(now - began, project));
    return now;
  }
  if (
    progress === undefined &&
    saidTo !== undefined &&
    now - began >= COMMAND_WAIT_SAID_MS &&
    now - said >= WAIT_SAID_MS
  ) {
    saidTo(projectWaitSaid(now - began, project));
    return now;
  }
  return said;
}

async function inTheProjectsTurn<T>(body: () => Promise<T>, project: string | undefined): Promise<T> {
  const path = projectLockOf(project);
  mkdirSync(dirname(path), { recursive: true });
  const signal = callSignal();
  const progress = callProgress();
  const waits = callSlotWaits();
  const began = Date.now();
  let blocked = false;
  let lock = tryOsLock(path);
  if (lock === null) {
    blocked = true;
    lock = await withinTheLimit(
      waits,
      signal,
      () => `another engine of ${projectNamed(project)} kept running`,
      async (limited) => {
        let said = Number.NEGATIVE_INFINITY;
        for (;;) {
          limited?.throwIfAborted();
          said = saidProjectWait(began, said, project, progress);
          await delay(PROJECT_LOOK_MS);
          const got = tryOsLock(path);
          if (got !== null) {
            return got;
          }
        }
      },
    );
  }
  if (waits !== undefined && blocked) {
    waits.ms += Date.now() - began;
    waits.said ??= (waitedMs) => projectWaitedSaid(waitedMs, project);
  }
  const pool = new EngineSlots(join(dirname(path), '..', SLOTLESS_FOLDER), slotlessCount());
  try {
    const poolBegan = Date.now();
    const pooled = { blocked: false };
    const place = await withinTheLimit(
      waits,
      signal,
      () =>
        pool.count === 1
          ? 'the one short-step engine place on this machine stayed in use'
          : `all ${String(pool.count)} short-step engine places on this machine stayed in use`,
      async (limited) =>
        await pool.take(
          limited,
          (waitedMs) => {
            const line = slotlessWaitSaid(waitedMs, pool.count);
            if (progress !== undefined) {
              progress(waitedMs / 1000, line);
            } else if (waitedMs >= COMMAND_WAIT_SAID_MS) {
              saidTo?.(line);
            }
          },
          () => {
            pooled.blocked = true;
          },
        ),
    );
    if (waits !== undefined && pooled.blocked) {
      waits.ms += Date.now() - poolBegan;
      waits.said ??= (waitedMs) =>
        `This call waited ${String(Math.round(waitedMs / 1000))} s for a short-step engine place in all.`;
    }
    try {
      return await body();
    } finally {
      pool.release(place);
    }
  } finally {
    lock.release();
  }
}

export async function inASlot<T>(
  body: (lock: string | null) => Promise<T>,
  project?: string,
  free = false,
): Promise<T> {
  if ((free || withoutSlots.getStore() === true) && nonEmpty(process.env[HELD_VARIABLE]) === undefined) {
    return await inTheProjectsTurn(async () => await body(null), project);
  }
  const kept = keptForSteps.getStore();
  if (kept !== undefined) {
    kept.held ??= slotForCall();
    return await body((await kept.held).lock);
  }
  const held = await slotForCall();
  try {
    return await body(held.lock);
  } finally {
    held.release();
  }
}

export async function withoutASlot<T>(body: () => Promise<T>): Promise<T> {
  return await withoutSlots.run(true, body);
}

export async function inOneSlot<T>(body: () => Promise<T>): Promise<T> {
  if (keptForSteps.getStore() !== undefined) {
    return await body();
  }
  const kept: { held: Promise<CallSlot> | null } = { held: null };
  try {
    return await keptForSteps.run(kept, body);
  } finally {
    await givenBack(kept);
  }
}

export async function withTheSlotFree<T>(wait: () => Promise<T>): Promise<T> {
  const kept = keptForSteps.getStore();
  if (kept !== undefined) {
    await givenBack(kept);
  }
  return await wait();
}

async function givenBack(kept: { held: Promise<CallSlot> | null }): Promise<void> {
  const taken = kept.held;
  kept.held = null;
  const held = await taken?.catch(() => null);
  held?.release();
}
