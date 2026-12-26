import { named, type RunPrinted, type SuitePrinted } from './run-printed.js';

export type RowShare = { readonly only: readonly number[] } | { readonly besides: readonly number[] };

function rowRuns(share: RowShare, row: number | null): boolean {
  return 'only' in share
    ? row !== null && share.only.includes(row)
    : row === null || !share.besides.includes(row);
}

export interface HandedSuite {
  readonly path: string;
  readonly cases: readonly string[];
  readonly rows?: Readonly<Record<string, RowShare>>;
}

export function rowsAcross(
  engines: ReadonlyArray<{ readonly handed: readonly HandedSuite[]; readonly printed: RunPrinted }>,
  kept: ReadonlyMap<string, readonly number[]> = new Map(),
): { readonly suite: string; readonly fault: string }[] {
  const dealtOut = new Map<string, DealtRows>();
  for (const { handed, printed } of engines) {
    for (const suite of handed) {
      for (const func of Object.keys(suite.rows ?? {})) {
        const key = `${suite.path} > ${func}`;
        const entry = dealtOut.get(key) ?? { path: suite.path, func, holders: [] };
        entry.holders.push(printed);
        dealtOut.set(key, entry);
      }
    }
  }
  return [...dealtOut].flatMap(([key, dealt]) =>
    dealtRowFaults(key, dealt, kept.get(key) ?? []).map((fault) => ({ suite: dealt.path, fault })),
  );
}

export function rowsNow(
  handed: readonly HandedSuite[],
  printed: Pick<RunPrinted, 'suites' | 'leftOut'>,
): { readonly suite: string; readonly func: string; readonly count: number }[] {
  return handed.flatMap(({ path, rows = {} }) => {
    const suite = printed.suites.get(path);
    if (suite?.closed === undefined || suite.closed === null) {
      return [];
    }
    return Object.keys(rows).flatMap((func) => {
      const seen = [
        ...suite.cases.filter((ran) => ran.func === func).map((ran) => ran.row),
        ...(printed.leftOut.get(`${path} > ${func}`) ?? []),
      ];
      const found = seen.filter((row) => row !== null);
      return seen.length === 0 || found.length < seen.length
        ? []
        : [{ suite: path, func, count: Math.max(...found) + 1 }];
    });
  });
}

interface DealtRows {
  readonly path: string;
  readonly func: string;
  readonly holders: RunPrinted[];
}

function rowSaid(row: number | null): string {
  return row === null ? 'the case whole' : `row ${String(row)}`;
}

function enginesPerRow(
  suites: readonly (SuitePrinted | undefined)[],
  func: string,
): Map<number | null, number> {
  const counts = new Map<number | null, number>();
  for (const suite of suites) {
    const ran = (suite?.cases ?? []).filter((one) => one.func === func).map((one) => one.row);
    for (const row of new Set(ran)) {
      counts.set(row, (counts.get(row) ?? 0) + 1);
    }
  }
  return counts;
}

function rowGaps(
  key: string,
  holders: readonly RunPrinted[],
  counts: ReadonlyMap<number | null, number>,
): number[] {
  const rows = [...counts.keys()].filter((row) => row !== null);
  const left = holders.flatMap((printed) => printed.leftOut.get(key) ?? []).filter((row) => row !== null);
  const top = Math.max(-1, ...rows, ...left);
  return Array.from({ length: top + 1 }, (_, row) => row).filter((row) => !counts.has(row));
}

function dealtRowFaults(key: string, { path, func, holders }: DealtRows, kept: readonly number[]): string[] {
  const suites = holders.map((printed) => printed.suites.get(path));
  if (suites.some((suite) => suite?.closed === null || suite?.closed === undefined)) {
    return [];
  }
  const counts = enginesPerRow(suites, func);
  const engineCount = String(holders.length);
  for (const row of kept) {
    counts.set(row, (counts.get(row) ?? 0) + 1);
  }
  if (counts.size === 0) {
    return [`${key} ran in none of the ${engineCount} engines its rows were dealt to`];
  }
  const faults: string[] = [];
  const twice = [...counts].filter(([, times]) => times > 1).map(([row]) => rowSaid(row));
  if (twice.length > 0) {
    faults.push(`${key} ran ${named(twice)} in more than one engine`);
  }
  if ([...counts.keys()].some((row) => row !== null) && counts.has(null)) {
    faults.push(`${key} ran both whole and by its rows`);
  }
  const gaps = rowGaps(key, holders, counts);
  if (gaps.length > 0) {
    faults.push(
      `${key} did not run ${named(gaps.map(rowSaid))} in any of the ${engineCount} engines its rows were dealt to`,
    );
  }
  return faults;
}

export function strayRows(suite: SuitePrinted, func: string, share: RowShare): string[] {
  return suite.cases
    .filter((ran) => ran.func === func && !rowRuns(share, ran.row))
    .map((ran) => (ran.row === null ? 'the case whole' : `row ${String(ran.row)}`));
}
