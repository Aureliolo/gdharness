import type { OrphansLeft } from './gdunit-console.js';

export interface CaseRan {
  readonly name: string;
  readonly func: string;
  readonly row: number | null;
  readonly verdict: string;
  readonly seconds: number;
  readonly message: string | null;
}

export interface SuitePrinted {
  readonly path: string;
  readonly cases: CaseRan[];
  closed: { readonly verdict: string; readonly seconds: number } | null;
  printedClosing: boolean;
  setUp: SuiteSetUp | null;
}

interface SuiteSetUp {
  readonly loadSeconds: number;
  readonly beforeSeconds: number;
}

export interface EngineStart {
  readonly seconds: number;
  readonly compiledSeconds: number;
  readonly autoloadsSeconds: number;
  readonly foundSeconds: number;
  readonly hooksSeconds: number;
  readonly madeSeconds: number;
  readonly firstFrameSeconds: number;
  readonly setUpSeconds: number;
  readonly beganSeconds: number;
}

export interface PrintedError {
  readonly text: string;
  readonly warning: boolean;
  readonly script?: boolean;
  readonly at: number;
  readonly suite: string | null;
  readonly during: string | null;
}

export interface RunPrinted {
  readonly lines: readonly string[];
  readonly suites: ReadonlyMap<string, SuitePrinted>;
  readonly errors: readonly PrintedError[];
  readonly leaks: readonly string[];
  readonly starved: readonly string[];
  readonly executed: number | null;
  readonly unloadable: readonly string[];
  readonly stoppedIn: string | null;
  readonly running: { readonly suite: string; readonly during: string | null } | null;
  readonly leftOut: ReadonlyMap<string, readonly (number | null)[]>;
  readonly engineVersion: string | null;
  readonly started: EngineStart | null;
  readonly reusedCompiledSeconds: number | null;
  readonly orphansLeft: readonly OrphansLeft[];
  readonly mismatched: readonly MismatchedRow[];
  readonly unrunnable: readonly MismatchedRow[];
  readonly skipped: readonly SkippedRow[];
}

interface MismatchedRow {
  readonly suite: string;
  readonly name: string;
  readonly reason: string;
}

export interface SkippedRow {
  readonly suite: string;
  readonly name: string;
  readonly reason: string;
}

export function secondsOf(time: string): number {
  let ms = 0;
  for (const [, amount, unit] of time.matchAll(/(\d+)(h|min|ms|s)\b/g)) {
    ms += Number(amount) * (unit === 'h' ? 3_600_000 : unit === 'min' ? 60_000 : unit === 's' ? 1000 : 1);
  }
  return ms / 1000;
}

export function funcOf(name: string): string {
  const colon = name.indexOf(':');
  return colon < 0 ? name : name.slice(0, colon);
}

export function rowOf(name: string): number | null {
  const row = /^[^:]+:(\d+)(?: |$)/.exec(name)?.[1];
  return row === undefined ? null : Number(row);
}

const MOST_NAMED = 8;

export function named(items: readonly string[]): string {
  const shown = items.slice(0, MOST_NAMED).join(', ');
  return items.length > MOST_NAMED ? `${shown} and ${String(items.length - MOST_NAMED)} more` : shown;
}

export function casesRan(printed: Pick<RunPrinted, 'suites'>): number {
  return [...printed.suites.values()].reduce(
    (sum, suite) => sum + suite.cases.filter((ran) => ran.verdict !== 'SKIPPED').length,
    0,
  );
}
