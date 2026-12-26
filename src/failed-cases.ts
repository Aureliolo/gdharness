import type { CaseReport, CaseStatus, TestReport } from './junit.js';

type FoldedReport = CaseReport & { readonly times?: number };

interface FailedCase {
  readonly suite: string;
  readonly name: string;
  readonly status: CaseStatus;
  readonly time: number;
  readonly path: string | null;
  readonly message: string | null;
  readonly detail: string | null;
  readonly reports?: readonly FoldedReport[];
  readonly reportCount?: number;
  readonly reportsLeftOut?: number;
}

export const MOST_REPORTS_SHOWN = 20;

export const LONGEST_DETAIL = 20_000;

function wholeCharacters(text: string, length: number): string {
  const cut = text.slice(0, length);
  return cut.isWellFormed() ? cut : cut.slice(0, -1);
}

function shortened(detail: string | null): string | null {
  if (detail === null || detail.length <= LONGEST_DETAIL) {
    return detail;
  }
  return `${wholeCharacters(detail, LONGEST_DETAIL)}\n[${detail.length - LONGEST_DETAIL} more characters left out]`;
}

function foldedReports(reports: readonly CaseReport[]): FoldedReport[] {
  const first = new Map<string, { report: CaseReport; times: number }>();
  for (const report of reports) {
    const key = JSON.stringify([report.kind, report.message, report.detail]);
    const seen = first.get(key);
    if (seen === undefined) {
      first.set(key, { report, times: 1 });
    } else {
      seen.times += 1;
    }
  }
  return [...first.values()].map(({ report, times }) => {
    const kept = { ...report, detail: shortened(report.detail) };
    return times === 1 ? kept : { ...kept, times };
  });
}

export function failedCases(report: TestReport): FailedCase[] {
  return report.suites.flatMap((suite) =>
    suite.cases
      .filter((entry) => entry.status === 'failed' || entry.status === 'error')
      .map((entry) => {
        const folded = foldedReports(entry.reports);
        const shown = folded.slice(0, MOST_REPORTS_SHOWN);
        return {
          suite: entry.suite,
          name: entry.name,
          status: entry.status,
          time: entry.time,
          path: suite.path,
          message: entry.reports[0]?.message ?? null,
          detail: shortened(entry.reports[0]?.detail ?? null),
          ...(entry.reports.length > 1 ? { reports: shown, reportCount: entry.reports.length } : {}),
          ...(folded.length > shown.length ? { reportsLeftOut: folded.length - shown.length } : {}),
        };
      }),
  );
}

export function failedWithin(
  failed: readonly FailedCase[],
  budget: number,
): { readonly failed: readonly FailedCase[]; readonly briefed: number } {
  const sizes = failed.map((entry) => JSON.stringify(entry).length);
  const smallestFirst = sizes.map((_, index) => index).toSorted((a, b) => (sizes[a] ?? 0) - (sizes[b] ?? 0));
  const whole = new Set<number>();
  let spent = 0;
  for (const index of smallestFirst) {
    const size = sizes[index] ?? 0;
    if (spent + size > budget) {
      break;
    }
    spent += size;
    whole.add(index);
  }
  const kept = failed.map((entry, index) => {
    if (whole.has(index)) {
      return entry;
    }
    const { detail: _detail, reports: _reports, reportsLeftOut: _left, ...named } = entry;
    return {
      ...named,
      message: entry.message === null ? null : wholeCharacters(entry.message, 500),
      detail: null,
    };
  });
  return { failed: kept, briefed: failed.length - whole.size };
}
