import { readFileSync } from 'node:fs';
import { availableParallelism, type CpuInfo, cpus } from 'node:os';
import { performance } from 'node:perf_hooks';
import { askProcessTable } from './process-table.js';
import { runHidden as run } from './spawn.js';

export const STARVED = 8;

const BUSY = 0.25;

const SAMPLE_MS = 500;

const ASK_TIMEOUT_MS = 3000;

export interface Sample {
  readonly at: number;
  readonly machine: number;
  readonly processors: ReadonlyMap<number, number> | null;
  readonly memory?: ReadonlyMap<number, number>;
}

function crowded(stretch: number, work: number, busy: number, cores: number): boolean {
  return stretch > 0 && Math.max(0, busy - work) / (stretch * cores) >= BUSY;
}

export type Past = 'own' | 'clock';

export class Spent {
  byClock = 0;
  byWork = 0;
  private crowdedFor = 0;
  private since: number;
  private readonly cores: number;
  private last: { at: number; machine: number; processor: number | undefined };

  constructor(since: number, first: Sample | null, pid: number | undefined, cores = availableParallelism()) {
    this.since = since;
    this.cores = cores;
    this.last = {
      at: since,
      machine: first?.machine ?? Number.NaN,
      processor: pid === undefined ? undefined : first?.processors?.get(pid),
    };
  }

  counted(sample: Sample, pid: number | undefined): void {
    if (sample.at <= this.last.at) {
      return;
    }
    const stretch = sample.at - this.last.at;
    const processor = pid === undefined ? undefined : sample.processors?.get(pid);
    const work =
      processor === undefined || this.last.processor === undefined
        ? undefined
        : Math.max(0, processor - this.last.processor);
    if (work !== undefined && crowded(stretch, work, sample.machine - this.last.machine, this.cores)) {
      this.byWork += Math.min(work, stretch);
      this.crowdedFor += stretch;
    } else {
      this.byClock += stretch;
    }
    this.last = { at: sample.at, machine: sample.machine, processor };
  }

  restart(at: number): void {
    this.since = at;
    this.byClock = 0;
    this.byWork = 0;
    this.crowdedFor = 0;
    this.last = { at: Math.max(this.last.at, at), machine: Number.NaN, processor: undefined };
  }

  clock(now: number): number {
    return now - this.since;
  }

  past(limit: number, now: number, bound = limit * STARVED): Past | null {
    if (this.byClock + this.byWork > limit) {
      return 'own';
    }
    if (this.clock(now) <= bound) {
      return null;
    }
    return this.crowdedFor > 0 ? 'clock' : 'own';
  }
}

export function countedBy(spent: Spent, past: Past, at: number): string {
  const clock = Math.round(spent.clock(at));
  if (past === 'clock') {
    return `, ${String(STARVED)} times over on the clock (${String(clock)} s), the machine kept busy by other work`;
  }
  return spent.byWork === 0
    ? ''
    : ` of its own, counted by its processor time while other work kept the machine busy (${String(clock)} s on the clock)`;
}

export function nowSeconds(): number {
  return performance.now() / 1000;
}

export function machineSeconds(read: () => readonly CpuInfo[] = cpus): number {
  try {
    return (
      read().reduce(
        (sum, core) => sum + core.times.user + core.times.nice + core.times.sys + core.times.irq,
        0,
      ) / 1000
    );
  } catch {
    return Number.NaN;
  }
}

const watched = new Set<number>();
let latest: { readonly taken: number; readonly sample: Promise<Sample> } | null = null;
let quietAt: Sample | null = null;

export function watching(pid: number, on: boolean): void {
  if (on) {
    watched.add(pid);
  } else {
    watched.delete(pid);
  }
}

export function sampled(): Promise<Sample> {
  const now = Date.now();
  if (latest === null || now - latest.taken >= SAMPLE_MS) {
    latest = { taken: now, sample: take() };
  }
  return latest.sample;
}

async function take(): Promise<Sample> {
  const at = nowSeconds();
  const machine = machineSeconds();
  const previous = quietAt;
  quietAt = { at, machine, processors: null };
  const share =
    previous === null || at <= previous.at
      ? 1
      : (machine - previous.machine) / ((at - previous.at) * availableParallelism());
  const busy = share >= BUSY && watched.size > 0;
  const pids = [...watched];
  const [processors, memory] =
    process.platform === 'win32'
      ? await heldByTheTable(pids)
      : await Promise.all([busy ? processorSecondsOf(pids) : null, privateBytesOf(pids)]);
  return { at, machine, processors: busy ? processors : null, memory };
}

async function heldByTheTable(
  pids: readonly number[],
  withinMs = ASK_TIMEOUT_MS,
): Promise<[Map<number, number>, Map<number, number>]> {
  if (pids.length === 0) {
    return [new Map(), new Map()];
  }
  try {
    const said = await askProcessTable(`HeldBy('${pids.join(',')}')`, withinMs);
    return [columnOfTable(said, 2), bytesFromTable(said)];
  } catch {
    return [new Map(), new Map()];
  }
}

async function privateBytesOf(
  pids: readonly number[],
  withinMs = ASK_TIMEOUT_MS,
): Promise<Map<number, number>> {
  if (pids.length === 0) {
    return new Map();
  }
  try {
    return process.platform === 'linux'
      ? readProcBytes(pids)
      : bytesFromPs(await askedPsFor('rss=', pids, withinMs));
  } catch {
    return new Map();
  }
}

function readProcBytes(pids: readonly number[]): Map<number, number> {
  const found = new Map<number, number>();
  for (const pid of pids) {
    try {
      const bytes = bytesFromStatus(readFileSync(`/proc/${String(pid)}/status`, 'utf8'));
      if (bytes !== undefined) {
        found.set(pid, bytes);
      }
    } catch {
      // gone
    }
  }
  return found;
}

export function bytesFromTable(said: string): Map<number, number> {
  return columnOfTable(said, 1);
}

function columnOfTable(said: string, column: number): Map<number, number> {
  const found = new Map<number, number>();
  for (const line of said.split(/\r?\n/)) {
    const fields = line.trim().split(' ').map(Number);
    const pid = fields[0];
    const value = fields[column];
    if (pid !== undefined && value !== undefined && Number.isFinite(pid) && Number.isFinite(value)) {
      found.set(pid, value);
    }
  }
  return found;
}

export function bytesFromStatus(status: string): number | undefined {
  const kilobytes = (name: string): number | undefined => {
    const found = new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(status)?.[1];
    return found === undefined ? undefined : Number(found);
  };
  const anonymous = kilobytes('RssAnon');
  return anonymous === undefined ? undefined : (anonymous + (kilobytes('VmSwap') ?? 0)) * 1024;
}

export function bytesFromPs(said: string): Map<number, number> {
  const found = new Map<number, number>();
  for (const line of said.split('\n')) {
    const [pid, kilobytes] = line.trim().split(/\s+/).map(Number);
    if (pid !== undefined && kilobytes !== undefined && Number.isFinite(pid) && Number.isFinite(kilobytes)) {
      found.set(pid, kilobytes * 1024);
    }
  }
  return found;
}

export async function processorSecondsOf(
  pids: readonly number[],
  withinMs = ASK_TIMEOUT_MS,
): Promise<Map<number, number>> {
  const found = new Map<number, number>();
  if (pids.length === 0) {
    return found;
  }
  try {
    if (process.platform === 'win32') {
      await readWindowsSeconds(pids, found, withinMs);
    } else if (process.platform === 'linux') {
      await readProcSeconds(pids, found);
    } else {
      await readPsSeconds(pids, found, withinMs);
    }
  } catch {
    // unread
  }
  return found;
}

async function readWindowsSeconds(
  pids: readonly number[],
  found: Map<number, number>,
  withinMs: number,
): Promise<void> {
  const said = await askProcessTable(`ProcessorSecondsOf('${pids.join(',')}')`, withinMs);
  for (const line of said.split(/\r?\n/)) {
    const [pid, seconds] = line.trim().split(' ').map(Number);
    if (pid !== undefined && seconds !== undefined && Number.isFinite(pid) && Number.isFinite(seconds)) {
      found.set(pid, seconds);
    }
  }
}

async function readProcSeconds(pids: readonly number[], found: Map<number, number>): Promise<void> {
  const ticks = await ticksASecond();
  for (const pid of pids) {
    try {
      const fields = (
        readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
          .split(')')
          .pop() ?? ''
      )
        .trim()
        .split(/\s+/);
      const used = Number(fields[11]) + Number(fields[12]);
      if (Number.isFinite(used)) {
        found.set(pid, used / ticks);
      }
    } catch {
      // gone
    }
  }
}

function askedPs(some: readonly number[], withinMs: number): Promise<string> {
  return askedPsFor('time=', some, withinMs);
}

function askedPsFor(column: string, some: readonly number[], withinMs: number): Promise<string> {
  return run('ps', ['-o', `pid=,${column}`, '-p', some.join(',')], { timeout: withinMs }).then(
    (done) => done.stdout,
    (error: unknown) => {
      const printed = error instanceof Error && 'stdout' in error ? error.stdout : undefined;
      return typeof printed === 'string' ? printed : '';
    },
  );
}

async function readPsSeconds(
  pids: readonly number[],
  found: Map<number, number>,
  withinMs: number,
): Promise<void> {
  // ps exits 1 when any given pid has gone and still prints the rest. One it cannot take leaves it printing nothing, so each is then asked alone.
  let stdout = await askedPs(pids, withinMs);
  if (stdout.trim() === '' && pids.length > 1) {
    stdout = (await Promise.all(pids.map((pid) => askedPs([pid], withinMs)))).join('\n');
  }
  for (const line of stdout.split('\n')) {
    const [pid, time] = line.trim().split(/\s+/);
    const seconds = time === undefined ? undefined : secondsFromClock(time);
    if (pid !== undefined && seconds !== undefined) {
      found.set(Number(pid), seconds);
    }
  }
}

const CLOCK = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:[.,]\d+)?)$/;

export function secondsFromClock(printed: string): number | undefined {
  const parts = CLOCK.exec(printed.trim());
  if (parts === null) {
    return undefined;
  }
  const [, days, hours, minutes, seconds] = parts;
  return (
    Number(days ?? 0) * 86_400 +
    Number(hours ?? 0) * 3600 +
    Number(minutes) * 60 +
    Number(seconds?.replace(',', '.'))
  );
}

let ticks: Promise<number> | null = null;

function ticksASecond(): Promise<number> {
  ticks ??= run('getconf', ['CLK_TCK'], { timeout: ASK_TIMEOUT_MS })
    .then(({ stdout }) => Number(stdout.trim()) || 100)
    .catch(() => 100);
  return ticks;
}
