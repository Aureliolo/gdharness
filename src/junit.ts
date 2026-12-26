import { MalformedReportError, parseXml, type XmlElement } from './junit-xml.js';

export type CaseStatus = 'passed' | 'failed' | 'error' | 'skipped';

export interface CaseReport {
  readonly kind: 'failure' | 'error' | 'skipped';
  readonly message: string | null;
  readonly detail: string | null;
}

interface TestCase {
  readonly suite: string;
  readonly name: string;
  readonly status: CaseStatus;
  readonly time: number;
  readonly message: string | null;
  readonly detail: string | null;
  readonly reports: readonly CaseReport[];
}

interface TestSuite {
  readonly name: string;
  readonly path: string | null;
  readonly tests: number;
  readonly discovered: number;
  readonly failures: number;
  readonly errors: number;
  readonly hookFailures: number;
  readonly hookErrors: number;
  readonly skipped: number;
  readonly time: number;
  readonly cases: readonly TestCase[];
}

export interface TestReport {
  readonly tests: number;
  readonly failures: number;
  readonly errors: number;
  readonly hookFailures: number;
  readonly hookErrors: number;
  readonly skipped: number;
  readonly time: number;
  readonly suites: readonly TestSuite[];
}

function count(attributes: Readonly<Record<string, string>>, name: string): number {
  const raw = attributes[name];
  if (raw === undefined) {
    return 0;
  }
  const value = raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isFinite(value) || value < 0 || (name !== 'time' && !Number.isInteger(value))) {
    throw new MalformedReportError(`${name}="${raw}" is not ${name === 'time' ? 'a time' : 'a count'}`);
  }
  return value;
}

const RUNNER_FRAME =
  /\r?\n[ \t]*at '[^']*' in (?!res:\/\/)[^\n]*\/godot\/tests\/(?:listed|runner|indexed_session|session_check|shutdown_walk|reached|tree_ask)\.gd:\d+[ \t]*(?=\r?\n|$)/g;

function caseOf(suite: XmlElement, element: XmlElement): TestCase {
  const of = (kind: CaseReport['kind']): CaseReport[] =>
    element.children
      .filter((child) => child.name === kind)
      .map((child) => {
        const detail = child.text.replace(RUNNER_FRAME, '').trim();
        const message = child.attributes['message'] ?? null;
        return {
          kind,
          message: kind === 'error' ? raisedAt(message, detail) : message,
          detail: detail === '' ? null : detail,
        };
      });
  const reports = [...of('failure'), ...of('error'), ...of('skipped')];
  const status: CaseStatus = reports.some((report) => report.kind === 'error')
    ? 'error'
    : reports.some((report) => report.kind === 'failure')
      ? 'failed'
      : reports.length > 0
        ? 'skipped'
        : 'passed';
  return {
    suite: suite.attributes['name'] ?? '',
    name: element.attributes['name'] ?? '',
    status,
    time: count(element.attributes, 'time'),
    message: reports[0]?.message ?? null,
    detail: reports[0]?.detail ?? null,
    reports,
  };
}

function raisedAt(message: string | null, detail: string): string | null {
  if (message === null) {
    return null;
  }
  const named = /^ERROR: \S+:\d+(?=\s|$)/.exec(message);
  const raised = /^\s*at '[^']*' in (\S+):(\d+)\s*$/m.exec(detail);
  if (named === null || raised === null) {
    return message;
  }
  return `ERROR: ${raised[1] ?? ''}:${raised[2] ?? ''}${message.slice(named[0].length)}`;
}

function failedAnAssertion(entry: TestCase): boolean {
  return entry.reports.some((report) => report.kind === 'failure');
}

function pathOf(suite: XmlElement): string | null {
  const directory = suite.attributes['package'];
  const name = suite.attributes['name'];
  if (!name || directory === undefined) {
    return null;
  }
  return directory === '' || directory === '.' ? `res://${name}.gd` : `res://${directory}/${name}.gd`;
}

function suitesUnder(root: XmlElement): XmlElement[] {
  const found: XmlElement[] = [];
  const pending: Array<{ element: XmlElement; inSuite: boolean }> = [{ element: root, inSuite: false }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (next.element.name === 'testcase' && !next.inSuite) {
      throw new MalformedReportError('A <testcase> outside any <testsuite>');
    }
    const isSuite = next.element.name === 'testsuite';
    if (isSuite) {
      found.push(next.element);
    }
    for (const child of next.element.children.toReversed()) {
      pending.push({ element: child, inSuite: next.inSuite || isSuite });
    }
  }
  return found;
}

export function parseJUnit(xml: string): TestReport {
  // Windows tools kept carriage returns in values, so line ends are folded to line feeds.
  const document = parseXml(xml.replace(/\r\n?/g, '\n'));
  if (!document.children.some((child) => child.name === 'testsuites' || child.name === 'testsuite')) {
    throw new MalformedReportError('No <testsuites> or <testsuite> in the report');
  }
  const suiteElements = suitesUnder(document);
  const where = (suite: TestSuite): string => suite.path ?? suite.name;
  const suites = suiteElements.map((suite): TestSuite => {
    // Counted from the cases: gdUnit4 stops writing cases at a failing one, so `tests` can disagree.
    const cases = suite.children
      .filter((child) => child.name === 'testcase')
      .map((element) => caseOf(suite, element));
    const failures = cases.filter(failedAnAssertion).length;
    const errors = cases.filter((entry) => entry.status === 'error').length;
    const written = (kind: string): number =>
      suite.children
        .filter((child) => child.name === 'testcase')
        .reduce((sum, element) => sum + element.children.filter((child) => child.name === kind).length, 0);
    return {
      name: suite.attributes['name'] ?? '',
      path: pathOf(suite),
      tests: cases.length,
      discovered: count(suite.attributes, 'tests'),
      failures,
      errors,
      hookFailures: Math.max(0, count(suite.attributes, 'failures') - written('failure')),
      hookErrors: Math.max(0, count(suite.attributes, 'errors') - written('error')),
      skipped: cases.filter((entry) => entry.status === 'skipped').length,
      time: count(suite.attributes, 'time'),
      cases,
    };
  });
  suites.sort((a, b) => (where(a) < where(b) ? -1 : where(a) > where(b) ? 1 : 0));
  const all = suites.flatMap((suite) => suite.cases);
  return {
    tests: all.length,
    failures: all.filter(failedAnAssertion).length,
    errors: all.filter((entry) => entry.status === 'error').length,
    hookFailures: suites.reduce((sum, suite) => sum + suite.hookFailures, 0),
    hookErrors: suites.reduce((sum, suite) => sum + suite.hookErrors, 0),
    skipped: all.filter((entry) => entry.status === 'skipped').length,
    time: suites.reduce((sum, suite) => sum + suite.time, 0),
    suites,
  };
}

interface SkippedInReport {
  readonly suite: string;
  readonly name: string;
  readonly reason: string;
}

const REPORTED_REASON = /^\s*Reason: '([\s\S]*)'\s*$/m;

export function skippedInReport(report: TestReport): SkippedInReport[] {
  return report.suites.flatMap((suite) =>
    suite.cases
      .filter((entry) => entry.status === 'skipped')
      .map((entry) => ({
        suite: suite.path ?? suite.name,
        name: entry.name,
        reason: REPORTED_REASON.exec(entry.detail ?? '')?.[1] ?? entry.message ?? 'no reason given',
      })),
  );
}
