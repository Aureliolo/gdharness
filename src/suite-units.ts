import type { DeclaredSuite } from './project-scripts.js';
import type { SuiteTimes } from './suite-times.js';

const UNTIMED_CASE = 0.02;
export const SPLIT_PAST_SECONDS = 10;

export function splitPastFor(suites: readonly DeclaredSuite[], times: SuiteTimes, engines: number): number {
  const whole = unitsOf(suites, times, Number.POSITIVE_INFINITY).reduce((sum, unit) => sum + unit.cost, 0);
  return Math.max(SPLIT_PAST_SECONDS, whole / Math.max(1, engines));
}

export interface Unit {
  readonly suite: string;
  readonly cases: readonly string[];
  readonly row?: { readonly index: number; readonly rest: boolean; readonly kept?: readonly number[] };
  readonly cost: number;
  readonly around?: number;
  readonly timed: boolean;
  readonly windowed: boolean;
  readonly accessible: boolean;
  readonly headless: boolean;
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = [...values].toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

export function unitsOf(
  suites: readonly DeclaredSuite[],
  times: SuiteTimes,
  splitPast = SPLIT_PAST_SECONDS,
  windowedMost = 1,
): Unit[] {
  const known = Object.values(times);
  const caseCost = median(known.flatMap((time) => Object.values(time.cases))) ?? UNTIMED_CASE;
  const aroundCost =
    median(known.map((time) => time.seconds - Object.values(time.cases).reduce((sum, s) => sum + s, 0))) ?? 0;
  const meanSuite =
    known.length === 0 ? undefined : known.reduce((sum, time) => sum + time.seconds, 0) / known.length;
  return suites.flatMap((suite) => {
    const time = times[suite.path];
    const keptRows = suite.keptRows ?? {};
    const hasKept = Object.keys(keptRows).length > 0;
    if (time === undefined && meanSuite !== undefined && !hasKept) {
      return [
        {
          suite: suite.path,
          cases: suite.cases,
          cost: meanSuite,
          timed: false,
          windowed: suite.windowed,
          accessible: suite.accessible,
          headless: suite.headless,
        },
      ];
    }
    const costOf = (func: string): number => time?.cases[func] ?? caseCost;
    const timedCase = (func: string): boolean => time?.cases[func] !== undefined;
    const around =
      time === undefined
        ? aroundCost
        : Math.max(0, time.seconds - Object.values(time.cases).reduce((sum, s) => sum + s, 0));
    const whole = around + suite.cases.reduce((sum, func) => sum + costOf(func), 0);
    const wholly: Unit = {
      suite: suite.path,
      cases: suite.cases,
      cost: whole,
      timed: suite.cases.every(timedCase),
      windowed: suite.windowed,
      accessible: suite.accessible,
      headless: suite.headless,
    };
    if ((suite.windowed && windowedMost < 2) || suite.together || (whole <= splitPast && !hasKept)) {
      return [wholly];
    }
    const units = suite.cases.flatMap((func): Unit[] => {
      const rows = time?.rows?.[func] ?? [];
      const kept = keptRows[func] ?? [];
      if (kept.length > 0) {
        const left = Array.from(
          { length: Math.max(rows.length, ...kept.map((row) => row + 1)) },
          (_, row) => row,
        ).filter((row) => !kept.includes(row));
        const last = left.at(-1) ?? Math.max(rows.length, ...kept.map((row) => row + 1));
        return (left.length > 0 ? left : [last]).map((index) => ({
          suite: suite.path,
          cases: [func],
          row: { index, rest: index === last, ...(index === last ? { kept } : {}) },
          cost: around + (rows[index] ?? costOf(func)),
          around,
          timed: rows.length > 0,
          windowed: suite.windowed,
          accessible: suite.accessible,
          headless: suite.headless,
        }));
      }
      if (rows.length < 2 || (around + costOf(func) <= splitPast && !hasKept)) {
        return [
          {
            suite: suite.path,
            cases: [func],
            cost: around + costOf(func),
            around,
            timed: timedCase(func),
            windowed: suite.windowed,
            accessible: suite.accessible,
            headless: suite.headless,
          },
        ];
      }
      return rows.map((seconds, index) => ({
        suite: suite.path,
        cases: [func],
        row: { index, rest: index === rows.length - 1 },
        cost: around + seconds,
        around,
        timed: true,
        windowed: suite.windowed,
        accessible: suite.accessible,
        headless: suite.headless,
      }));
    });
    return units.length < 2 && !hasKept ? [wholly] : units;
  });
}

export type CasesBySuite = ReadonlyMap<string, readonly string[]>;

export function cheapestFirst(units: readonly Unit[], declared: CasesBySuite): Unit[] {
  const suites = new Map<string, Unit[]>();
  for (const unit of units) {
    suites.set(unit.suite, [...(suites.get(unit.suite) ?? []), unit]);
  }
  const position = (unit: Unit): number => {
    const at = (declared.get(unit.suite) ?? []).indexOf(unit.cases[0] ?? '');
    return at === -1 ? Number.POSITIVE_INFINITY : at;
  };
  const inSuite = (a: Unit, b: Unit): number =>
    (position(a) === position(b) ? 0 : position(a) < position(b) ? -1 : 1) ||
    byCodeUnit(a.cases[0] ?? '', b.cases[0] ?? '') ||
    (a.row?.index ?? 0) - (b.row?.index ?? 0);
  const total = (own: readonly Unit[]): number => own.reduce((sum, unit) => sum + unit.cost, 0);
  return [...suites]
    .map(([path, own]) => {
      const inOrder = own.toSorted(inSuite);
      return { path, own: inOrder, cost: total(inOrder) };
    })
    .toSorted((a, b) => a.cost - b.cost || byCodeUnit(a.path, b.path))
    .flatMap((suite) => suite.own);
}

export function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function slowestFirst(a: Unit, b: Unit): number {
  return (
    b.cost - a.cost ||
    byCodeUnit(a.suite, b.suite) ||
    byCodeUnit(a.cases[0] ?? '', b.cases[0] ?? '') ||
    (a.row?.index ?? 0) - (b.row?.index ?? 0)
  );
}
