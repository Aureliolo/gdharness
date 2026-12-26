import type { TestReport } from './junit.js';

function isCaseOrRow(reported: string, test: string): boolean {
  return reported === test || (reported.startsWith(test) && /^\W/.test(reported.slice(test.length)));
}

interface IgnoreNotApplied {
  readonly entry: string;
  readonly ran: string;
}

export function ignoredYetRan(report: TestReport, ignored: readonly string[]): IgnoreNotApplied[] {
  const found: IgnoreNotApplied[] = [];
  for (const entry of ignored) {
    const bare = entry.replace('res://', '');
    const at = bare.lastIndexOf(':');
    const suiteNamed = at === -1 ? null : bare.slice(0, at);
    const testNamed = at === -1 ? bare : bare.slice(at + 1);
    for (const suite of report.suites) {
      const suiteMatches =
        suiteNamed === null || suite.name === suiteNamed || (suite.path ?? '').includes(suiteNamed);
      if (suiteMatches && suite.cases.some((one) => isCaseOrRow(one.name, testNamed))) {
        found.push({ entry, ran: `${suite.name}:${testNamed}` });
      }
    }
  }
  return found;
}

function rowNamed(entry: string): { suite: string; test: string; row: number } | null {
  const named = /^(.+?):([A-Za-z_]\w*):(\d+)(?:\s.*)?$/.exec(entry.replace('res://', ''));
  return named === null ? null : { suite: named[1] ?? '', test: named[2] ?? '', row: Number(named[3]) };
}

type DeclaredSuites = ReadonlyArray<{ readonly path: string; readonly cases: readonly string[] }>;

const suiteNameOf = (path: string): string => (path.split('/').at(-1) ?? path).replace(/\.gd$/, '');

function declaring(
  declared: DeclaredSuites,
  suite: string,
  test: string | null,
): Array<{ path: string; test: string }> {
  return declared
    .filter((one) => suiteNameOf(one.path) === suite || one.path.includes(suite))
    .flatMap((one) =>
      one.cases
        .filter((name) => test === null || name === test)
        .map((name) => ({ path: one.path, test: name })),
    );
}

export function ignoredForTheRunner(ignored: readonly string[], declared: DeclaredSuites): string[] {
  return ignored.flatMap((entry) => {
    const row = rowNamed(entry);
    return row === null
      ? [entry]
      : declaring(declared, row.suite, row.test).map((one) => `${one.path}:${one.test}:${String(row.row)}`);
  });
}

export function ignoredLeftOut(
  report: TestReport,
  ignored: readonly string[],
  declared: DeclaredSuites,
  rowsIgnored: ReadonlySet<string> = new Set(),
): { leftOut: string[]; unmatched: string[] } {
  return leftOutNamed(ignoredLeftOutAt(report, ignored, declared, rowsIgnored));
}

export function leftOutNamed(read: ReturnType<typeof ignoredLeftOutAt>): {
  leftOut: string[];
  unmatched: string[];
} {
  return { leftOut: [...new Set(read.leftOut.values())].toSorted(), unmatched: read.unmatched };
}

export function ignoredLeftOutAt(
  report: TestReport,
  ignored: readonly string[],
  declared: DeclaredSuites,
  rowsIgnored: ReadonlySet<string> = new Set(),
): { leftOut: Map<string, string>; unmatched: string[] } {
  const leftOut = new Map<string, string>();
  const unmatched: string[] = [];
  for (const entry of ignored) {
    const row = rowNamed(entry);
    const found =
      row === null
        ? addCasesLeftOut(leftOut, report, declared, entry)
        : addRowsLeftOut(leftOut, declared, rowsIgnored, row);
    if (!found) {
      unmatched.push(entry);
    }
  }
  return { leftOut, unmatched };
}

function addRowsLeftOut(
  leftOut: Map<string, string>,
  declared: DeclaredSuites,
  rowsIgnored: ReadonlySet<string>,
  row: { suite: string; test: string; row: number },
): boolean {
  const rows = declaring(declared, row.suite, row.test).filter((one) =>
    rowsIgnored.has(`${one.path} > ${one.test}:${String(row.row)}`),
  );
  for (const one of rows) {
    leftOut.set(
      `${one.path}:${one.test}:${String(row.row)}`,
      `${suiteNameOf(one.path)}:${one.test}:${String(row.row)}`,
    );
  }
  return rows.length > 0;
}

function addCasesLeftOut(
  leftOut: Map<string, string>,
  report: TestReport,
  declared: DeclaredSuites,
  entry: string,
): boolean {
  const bare = entry.replace('res://', '');
  const at = bare.lastIndexOf(':');
  const suiteNamed = at === -1 ? bare : bare.slice(0, at);
  const testNamed = at === -1 ? null : bare.slice(at + 1);
  const named = declaring(declared, suiteNamed, testNamed);
  for (const { path, test } of named) {
    const reported = report.suites
      .filter((ran) => ran.path === path || (ran.path === null && ran.name === suiteNameOf(path)))
      .some((ran) => ran.cases.some((one) => isCaseOrRow(one.name, test)));
    if (!reported) {
      leftOut.set(`${path}:${test}`, `${suiteNameOf(path)}:${test}`);
    }
  }
  return named.length > 0;
}
