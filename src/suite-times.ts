import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DeclaredSuite } from './project-scripts.js';
import { isRecord } from './records.js';
import type { RunPrinted } from './run-printed.js';
import { type HandedSuite, rowsNow } from './suite-rows.js';
import { writeJson } from './whole-file.js';

interface SuiteTime {
  readonly seconds: number;
  readonly cases: Readonly<Record<string, number>>;
  readonly rows?: Readonly<Record<string, readonly number[]>>;
}

export type SuiteTimes = Readonly<Record<string, SuiteTime>>;

export function readTimes(file: string): SuiteTimes {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Object.fromEntries(
      Object.entries(isRecord(parsed) ? parsed : {}).flatMap(([path, kept]): [string, SuiteTime][] => {
        const time = suiteTimeOf(kept);
        return time === null ? [] : [[path, time]];
      }),
    );
  } catch {
    return {};
  }
}

function suiteTimeOf(kept: unknown): SuiteTime | null {
  const { seconds, cases, rows }: Record<string, unknown> = isRecord(kept) ? kept : {};
  if (!isSeconds(seconds) || !isRecord(cases)) {
    return null;
  }
  const caseSeconds = Object.fromEntries(
    Object.entries(cases).flatMap(([name, spent]): [string, number][] =>
      isSeconds(spent) ? [[name, spent]] : [],
    ),
  );
  const rowSeconds = Object.fromEntries(
    Object.entries(isRecord(rows) ? rows : {}).flatMap(([name, spent]): [string, number[]][] =>
      isNumberList(spent) ? [[name, spent]] : [],
    ),
  );
  return {
    seconds,
    cases: caseSeconds,
    ...(isRecord(rows) ? { rows: rowSeconds } : {}),
  };
}

function isNumberList(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(isSeconds);
}

function isSeconds(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function timesAfter(
  times: SuiteTimes,
  suites: readonly DeclaredSuite[],
  runs: ReadonlyArray<{
    readonly printed: RunPrinted;
    readonly plan?: { readonly suites: readonly HandedSuite[] };
  }>,
  now: (path: string) => DeclaredSuite | null,
  cutShort: ReadonlySet<string> = new Set(),
): Record<string, SuiteTime> {
  const next = timesStillDeclared(times, now);
  const declared = new Map(suites.map((suite) => [suite.path, suite]));
  const found = new Map(
    runs.flatMap(({ plan, printed }) =>
      plan === undefined
        ? []
        : rowsNow(plan.suites, printed).map(({ suite, func, count }) => [`${suite}:${func}`, count]),
    ),
  );
  for (const [path, entry] of timesMeasured(runs, declared)) {
    next[path] = suiteTimeAfter(times[path], declared.get(path)?.cases ?? [], entry, (func) => ({
      cutShort: cutShort.has(`${path}:${func}`),
      found: found.get(`${path}:${func}`),
    }));
  }
  return next;
}

interface Measured {
  readonly cases: Map<string, number>;
  readonly rows: Map<string, Map<number, number>>;
  around: number;
}

function timesStillDeclared(
  times: SuiteTimes,
  now: (path: string) => DeclaredSuite | null,
): Record<string, SuiteTime> {
  const next: Record<string, SuiteTime> = {};
  for (const [path, time] of Object.entries(times)) {
    const suite = now(path);
    if (suite === null) {
      continue;
    }
    const cases = Object.fromEntries(
      Object.entries(time.cases).filter(([func]) => suite.cases.includes(func)),
    );
    const dropped = Object.entries(time.cases)
      .filter(([func]) => !(func in cases))
      .reduce((sum, [, seconds]) => sum + seconds, 0);
    const rows = Object.fromEntries(
      Object.entries(time.rows ?? {}).filter(([func]) => suite.cases.includes(func)),
    );
    next[path] = {
      seconds: round(Math.max(0, time.seconds - dropped)),
      cases,
      ...(Object.keys(rows).length > 0 ? { rows } : {}),
    };
  }
  return next;
}

function timesMeasured(
  runs: ReadonlyArray<{ readonly printed: RunPrinted }>,
  declared: ReadonlyMap<string, DeclaredSuite>,
): Map<string, Measured> {
  const measured = new Map<string, Measured>();
  for (const run of runs) {
    for (const printed of run.printed.suites.values()) {
      if (printed.closed === null || !declared.has(printed.path)) {
        continue;
      }
      const entry = measured.get(printed.path) ?? {
        cases: new Map<string, number>(),
        rows: new Map<string, Map<number, number>>(),
        around: 0,
      };
      addPrinted(entry, printed.cases, printed.closed.seconds);
      measured.set(printed.path, entry);
    }
  }
  return measured;
}

function addPrinted(
  entry: Measured,
  printed: readonly { func: string; row: number | null; seconds: number }[],
  closedSeconds: number,
): void {
  const own = new Map<string, number>();
  for (const ran of printed) {
    own.set(ran.func, (own.get(ran.func) ?? 0) + ran.seconds);
    if (ran.row !== null) {
      const rows = entry.rows.get(ran.func) ?? new Map<number, number>();
      rows.set(ran.row, ran.seconds);
      entry.rows.set(ran.func, rows);
    }
  }
  const inCases = [...own.values()].reduce((sum, seconds) => sum + seconds, 0);
  entry.around = Math.max(entry.around, closedSeconds - inCases);
  for (const [func, seconds] of own) {
    entry.cases.set(func, (entry.cases.get(func) ?? 0) + seconds);
  }
}

function caseTimeAfter(
  func: string,
  before: SuiteTime | undefined,
  entry: Measured,
  ended: RowsEnded,
): { readonly keptRows: readonly number[] | undefined; readonly seconds: number | undefined } {
  const measuredRows = entry.rows.get(func);
  const keptRows =
    measuredRows === undefined
      ? entry.cases.has(func)
        ? undefined
        : before?.rows?.[func]
      : rowsAfter(before?.rows?.[func], measuredRows, ended);
  const seconds =
    measuredRows === undefined || keptRows === undefined
      ? (entry.cases.get(func) ?? before?.cases[func])
      : keptRows.reduce((sum, row) => sum + row, 0);
  return { keptRows, seconds };
}

function suiteTimeAfter(
  before: SuiteTime | undefined,
  declaredCases: readonly string[],
  entry: Measured,
  ended: (func: string) => RowsEnded,
): SuiteTime {
  const cases: Record<string, number> = {};
  const rows: Record<string, number[]> = {};
  for (const func of declaredCases) {
    const { keptRows, seconds } = caseTimeAfter(func, before, entry, ended(func));
    if (keptRows !== undefined) {
      rows[func] = keptRows.map(round);
    }
    if (seconds !== undefined) {
      cases[func] = round(seconds);
    }
  }
  const inCases = Object.values(cases).reduce((sum, seconds) => sum + seconds, 0);
  return {
    seconds: round(entry.around + inCases),
    cases,
    ...(Object.keys(rows).length > 0 ? { rows } : {}),
  };
}

interface RowsEnded {
  readonly cutShort: boolean;
  readonly found: number | undefined;
}

function rowsAfter(
  before: readonly number[] | undefined,
  measured: ReadonlyMap<number, number>,
  { cutShort, found }: RowsEnded,
): number[] {
  const count = Math.max(...measured.keys()) + 1;
  const whole = !cutShort && measured.size === count;
  const length = found ?? (whole ? count : Math.max(count, before?.length ?? 0));
  return Array.from({ length }, (_, row) => measured.get(row) ?? before?.[row] ?? 0);
}

function round(seconds: number): number {
  return Math.round(seconds * 1000) / 1000;
}

export const ENGINE_START_SECONDS = 5;

export function lowerMiddle(readings: readonly number[]): number | null {
  return readings.toSorted((a, b) => a - b)[Math.floor((readings.length - 1) / 2)] ?? null;
}

const RUNS_REMEMBERED = 5;

function startsOfRuns(timesFile: string): number[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(startFileOf(timesFile), 'utf8'));
    const { seconds, runs }: Record<string, unknown> = isRecord(parsed) ? parsed : {};
    return (Array.isArray(runs) ? runs : [seconds]).filter(isSeconds).filter((start) => start > 0);
  } catch {
    return [];
  }
}

export function readStart(timesFile: string): number | null {
  const seconds = lowerMiddle(startsOfRuns(timesFile));
  return seconds === null ? null : Math.max(seconds, ENGINE_START_SECONDS);
}

export function writeStart(timesFile: string, starts: readonly number[]): boolean {
  const latest = lowerMiddle(starts.filter((start) => Number.isFinite(start) && start > 0));
  if (latest === null) {
    return true;
  }
  const runs = [...startsOfRuns(timesFile), round(latest)].slice(-RUNS_REMEMBERED);
  return writeJson(startFileOf(timesFile), { seconds: lowerMiddle(runs), runs });
}

function startFileOf(timesFile: string): string {
  return join(dirname(timesFile), 'engine-start.json');
}
