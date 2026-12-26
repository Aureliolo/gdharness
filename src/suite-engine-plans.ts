import type { HandedSuite, RowShare } from './suite-rows.js';
import { ENGINE_START_SECONDS } from './suite-times.js';
import { type CasesBySuite, cheapestFirst, slowestFirst, type Unit } from './suite-units.js';

export interface EnginePlan {
  readonly suites: readonly HandedSuite[];
  readonly skipping: readonly string[];
  readonly cost: number;
  readonly windowed: boolean;
  readonly accessible: boolean;
  readonly lane: number;
}

export function dealt(
  units: readonly Unit[],
  declared: CasesBySuite,
  most: number,
  windowedMost = 1,
  start = ENGINE_START_SECONDS,
): EnginePlan[] {
  if (units.length === 0) {
    return [];
  }
  const windowed = units.filter((unit) => unit.windowed);
  const headless = units.filter((unit) => !unit.windowed).toSorted(slowestFirst);
  const sorted = windowed.toSorted(slowestFirst);
  const together = sorted.reduce((sum, unit) => sum + unit.cost, 0);
  const windowedCount =
    windowed.length === 0
      ? 0
      : Math.max(
          1,
          Math.min(
            most,
            windowedMost,
            windowed.length,
            Math.ceil(together / Math.max(sorted[0]?.cost ?? 0, start)),
          ),
        );
  const windowedLoads: number[] = Array.from({ length: windowedCount }, () => 0);
  const windowedBins: { readonly lane: number; readonly units: Unit[] }[] = [];
  for (const kind of byAccessibility(sorted)) {
    const bins: Unit[][] = windowedLoads.map(() => []);
    for (const unit of kind) {
      const lightest = windowedLoads.indexOf(Math.min(...windowedLoads));
      bins[lightest]?.push(unit);
      windowedLoads[lightest] = (windowedLoads[lightest] ?? 0) + unit.cost;
    }
    windowedBins.push(...bins.flatMap((bin, lane) => (bin.length === 0 ? [] : [{ lane, units: bin }])));
  }
  const restart = start;
  const total = together + headless.reduce((sum, unit) => sum + unit.cost, 0);
  const slowest = Math.max(...windowedLoads, headless[0]?.cost ?? 0);
  const count = Math.max(
    1,
    windowedCount,
    Math.min(
      most,
      headless.length + windowedCount,
      Math.ceil(total / Math.max(slowest, start)) +
        (headless.some((unit) => unit.timed) ? 0 : headless.length),
    ),
  );
  const bins: Unit[][] = Array.from({ length: count }, () => []);
  const loads = Array.from({ length: count }, (_, lane) =>
    lane < windowedCount
      ? (windowedLoads[lane] ?? 0) + restart * windowedBins.filter((bin) => bin.lane === lane).length
      : 0,
  );
  for (const unit of headless) {
    const lightest = loads.indexOf(Math.min(...loads));
    bins[lightest]?.push(unit);
    loads[lightest] = (loads[lightest] ?? 0) + unit.cost;
  }
  return [
    ...windowedBins.map((bin) => planOf(cheapestFirst(bin.units, declared), declared, true, bin.lane, units)),
    ...bins.flatMap((bin, lane) =>
      bin.length === 0 ? [] : [planOf(cheapestFirst(bin, declared), declared, false, lane, units)],
    ),
  ];
}

// Elsewhere the windows share one display and contend for focus, so one runs. On Windows each has a hidden
// desktop but they share the GPU: twelve at once left GPU copies unfinished.
export function windowedEnginesFor(platform: NodeJS.Platform = process.platform): number {
  return platform === 'win32' ? 3 : 1;
}

export function lanesOf(plans: readonly EnginePlan[]): number {
  return new Set(plans.map((plan) => plan.lane)).size;
}

export function windowedSaid(plans: readonly EnginePlan[]): string {
  const windowed = plans.filter((plan) => plan.windowed).length;
  if (windowed === 0) {
    return '';
  }
  if (plans.length === 1) {
    return ', with a window';
  }
  if (windowed > 1) {
    return `, ${String(windowed)} of them windowed`;
  }
  const followed = plans.some((plan) => !plan.windowed && plan.lane === 0);
  return followed
    ? ', one of them windowed and followed in its slot by a headless one'
    : ', one of them windowed';
}

export function headlessInAWindow(plans: readonly EnginePlan[], units: readonly Unit[]): string[] {
  const said = new Set(units.filter((unit) => unit.headless).map((unit) => unit.suite));
  return plans
    .filter((plan) => plan.windowed)
    .flatMap((plan) => plan.suites.map((suite) => suite.path))
    .filter((path) => said.has(path));
}

export function inEngines(units: readonly Unit[], declared: CasesBySuite): EnginePlan[] {
  const headless = units.filter((unit) => !unit.windowed);
  return [
    ...byAccessibility(units.filter((unit) => unit.windowed)).map((kind) =>
      planOf(kind, declared, true, 0, units),
    ),
    ...(headless.length > 0 ? [planOf(headless, declared, false, 0, units)] : []),
  ];
}

export function byAccessibility(windowed: readonly Unit[]): Unit[][] {
  return [windowed.filter((unit) => unit.accessible), windowed.filter((unit) => !unit.accessible)].filter(
    (kind) => kind.length > 0,
  );
}

export function splitByWindow<T extends { readonly windowed: boolean }>(
  suites: readonly T[],
): { readonly windowed: T[]; readonly headless: T[] } {
  return {
    windowed: suites.filter((suite) => suite.windowed),
    headless: suites.filter((suite) => !suite.windowed),
  };
}

export function planOf(
  bin: readonly Unit[],
  declared: CasesBySuite,
  windowed: boolean,
  lane: number,
  all: readonly Unit[],
): EnginePlan {
  const held = new Map<string, string[]>();
  for (const unit of bin) {
    const cases = held.get(unit.suite) ?? [];
    held.set(unit.suite, [...cases, ...unit.cases.filter((func) => !cases.includes(func))]);
  }
  const skipping = [...held].flatMap(([path, cases]) =>
    (declared.get(path) ?? []).filter((func) => !cases.includes(func)).map((func) => `${path}:${func}`),
  );
  const rowsOf = (units: readonly Unit[], path: string, func: string): number[] =>
    units.flatMap((unit) =>
      unit.suite === path && unit.cases[0] === func && unit.row !== undefined ? [unit.row.index] : [],
    );
  const sharesOf = (path: string, cases: readonly string[]): Record<string, RowShare> => {
    const shares: Record<string, RowShare> = {};
    for (const func of cases) {
      const mine = rowsOf(bin, path, func);
      const dealtOut = rowsOf(all, path, func);
      const kept = bin.flatMap((unit) =>
        unit.suite === path && unit.cases[0] === func ? (unit.row?.kept ?? []) : [],
      );
      if (mine.length === 0 || (mine.length === dealtOut.length && kept.length === 0)) {
        continue;
      }
      const rest = bin.some(
        (unit) => unit.suite === path && unit.cases[0] === func && unit.row?.rest === true,
      );
      shares[func] = rest
        ? {
            besides: [...dealtOut.filter((row) => !mine.includes(row)), ...kept].toSorted((a, b) => a - b),
          }
        : { only: mine.toSorted((a, b) => a - b) };
    }
    return shares;
  };
  return {
    suites: [...held].map(([path, cases]) => {
      const rows = sharesOf(path, cases);
      return { path, cases: [...cases].toSorted(), ...(Object.keys(rows).length > 0 ? { rows } : {}) };
    }),
    skipping,
    cost: bin.reduce((sum, unit) => sum + unit.cost, 0),
    windowed,
    accessible: bin.some((unit) => unit.accessible),
    lane,
  };
}
