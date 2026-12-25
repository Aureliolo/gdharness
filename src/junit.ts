import { caseLineOf, suiteOpenedBy } from './game-log.js';
import { owned } from './log-read.js';

export class MalformedReportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MalformedReportError';
  }
}

interface XmlElement {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: XmlElement[];
  text: string;
}

const ENTITIES: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decoded(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, entity: string) => {
    if (entity.startsWith('#')) {
      const code = entity.startsWith('#x')
        ? Number.parseInt(entity.slice(2), 16)
        : Number.parseInt(entity.slice(1), 10);
      if (!Number.isInteger(code) || code > 0x10ffff) {
        throw new MalformedReportError(`Not a character: ${whole}`);
      }
      return String.fromCodePoint(code);
    }
    const named = ENTITIES[entity];
    if (named === undefined) {
      throw new MalformedReportError(`Unknown entity ${whole}`);
    }
    return named;
  });
}

const ATTRIBUTE = /\s*([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;

function tagEnd(source: string, from: number): number {
  let quote: string | null = null;
  for (let at = from + 1; at < source.length; at += 1) {
    const character = source[at];
    if (quote !== null) {
      if (character === quote) {
        quote = null;
      }
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '>') {
      return at;
    }
  }
  return -1;
}

function positionPast(source: string, at: number, terminator: string, problem: string): number {
  const end = source.indexOf(terminator, at);
  if (end === -1) {
    throw new MalformedReportError(problem);
  }
  return end + terminator.length;
}

function skipNonElement(source: string, at: number, into: XmlElement): number | null {
  if (source.startsWith('<![CDATA[', at)) {
    const after = positionPast(source, at, ']]>', 'CDATA that never ends');
    into.text += source.slice(at + '<![CDATA['.length, after - ']]>'.length);
    return after;
  }
  if (source.startsWith('<!--', at)) {
    return positionPast(source, at, '-->', 'A comment that never ends');
  }
  if (source.startsWith('<?', at) || source.startsWith('<!', at)) {
    return positionPast(source, at, '>', 'A declaration that never ends');
  }
  return null;
}

function attributesOf(body: string, tag: string, nameLength: number): Record<string, string> {
  const attributes: Record<string, string> = {};
  let read = nameLength;
  ATTRIBUTE.lastIndex = read;
  let attribute = ATTRIBUTE.exec(body);
  while (attribute) {
    attributes[attribute[1] ?? ''] = decoded(attribute[2] ?? attribute[3] ?? '');
    read = ATTRIBUTE.lastIndex;
    attribute = ATTRIBUTE.exec(body);
  }
  if (body.slice(read).trim() !== '') {
    throw new MalformedReportError(`Unreadable attributes in <${tag}>`);
  }
  return attributes;
}

function elementOpenedBy(tag: string): XmlElement {
  const body = tag.endsWith('/') ? tag.slice(0, -1) : tag;
  const nameMatch = /^([^\s/>]+)/.exec(body);
  if (!nameMatch?.[1]) {
    throw new MalformedReportError(`A tag with no name: <${tag}>`);
  }
  const attributes = attributesOf(body, tag, nameMatch[0].length);
  return { name: nameMatch[1], attributes, children: [], text: '' };
}

function closeElement(tag: string, open: XmlElement[]): void {
  const closing = tag.slice(1).trim();
  const element = open.at(-1) ?? { name: '' };
  if (open.length === 1 || element.name !== closing) {
    throw new MalformedReportError(`</${closing}> closes <${element.name || 'nothing'}>`);
  }
  open.pop();
}

function parseXml(source: string): XmlElement {
  const root: XmlElement = { name: '', attributes: {}, children: [], text: '' };
  const open: XmlElement[] = [root];
  let at = 0;

  const current = (): XmlElement => open.at(-1) ?? root;

  while (at < source.length) {
    const next = source.indexOf('<', at);
    current().text += decoded(source.slice(at, next === -1 ? source.length : next));
    if (next === -1) {
      break;
    }
    at = next;

    const after = skipNonElement(source, at, current());
    if (after !== null) {
      at = after;
      continue;
    }

    const end = tagEnd(source, at);
    if (end === -1) {
      throw new MalformedReportError('A tag that never ends');
    }
    const tag = source.slice(at + 1, end);
    at = end + 1;

    if (tag.startsWith('/')) {
      closeElement(tag, open);
      continue;
    }

    const element = elementOpenedBy(tag);
    current().children.push(element);
    if (!tag.endsWith('/')) {
      open.push(element);
    }
  }

  if (open.length !== 1) {
    throw new MalformedReportError(`<${current().name}> is never closed`);
  }
  return root;
}

type CaseStatus = 'passed' | 'failed' | 'error' | 'skipped';

interface CaseReport {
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

const IGNORED_ROW_LINE = /^gdharness ignored (res:\/\/.+?\.gd > [^:\s]+:\d+)\s*$/;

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

export function rowsIgnoredIn(printed: Iterable<string>): Set<string> {
  return foldedOver(new RowsIgnoredRead(), printed);
}

interface LineFold<Result> {
  take(line: string): void;
  result(): Result;
}

function foldedOver<Result>(fold: LineFold<Result>, lines: Iterable<string>): Result {
  for (const line of lines) {
    fold.take(line);
  }
  return fold.result();
}

export class RowsIgnoredRead implements LineFold<Set<string>> {
  private readonly rows = new Set<string>();

  take(line: string): void {
    const row = IGNORED_ROW_LINE.exec(line)?.[1];
    if (row !== undefined) {
      this.rows.add(row);
    }
  }

  result(): Set<string> {
    return new Set(this.rows);
  }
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

const RUNNER_FRAME =
  /\r?\n[ \t]*at '[^']*' in (?!res:\/\/)[^\n]*\/godot\/tests\/listed\.gd:\d+[ \t]*(?=\r?\n|$)/g;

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

interface HookFailure {
  readonly hook: string;
  readonly path: string;
  readonly line: number;
  readonly message: string;
}

const HOOK_LOCATION = "\tat '";
const HOOK_FAILURE = /^at '(before|after)' in (res:\/\/.+?):(\d+)\s*$/;
const REPORT_HEADING = /\bfinalize\(\)\s+Report:\s*$/;
const REPORT_END = /^\s*Statistics:/;

export function hookFailuresPrinted(printed: Iterable<string>): HookFailure[] {
  return foldedOver(new HookFailuresRead(), printed);
}

export class HookFailuresRead implements LineFold<HookFailure[]> {
  private readonly found: HookFailure[] = [];
  private above: string[] | null = null;

  take(line: string): void {
    if (REPORT_HEADING.test(line)) {
      this.above = [];
      return;
    }
    if (REPORT_END.test(line)) {
      this.above = null;
      return;
    }
    const tab = line.lastIndexOf(HOOK_LOCATION);
    const found = tab === -1 ? null : HOOK_FAILURE.exec(line.slice(tab + 1));
    if (found === null) {
      this.above?.push(owned(line.trim()));
      return;
    }
    const message = [...(this.above ?? []), line.slice(0, tab).trim()]
      .filter((part) => part !== '')
      .join(' ');
    this.above = [];
    this.found.push({ hook: found[1] ?? '', path: found[2] ?? '', line: Number(found[3]), message });
  }

  result(): HookFailure[] {
    return [...this.found];
  }
}

const NOTHING_RAN = /no test cases found/i;
const NO_SUCH_PATH = /given directory or file does not exists:\s*(.+?)\s*$/i;

export function whyNoReport(printed: Iterable<string>, asked: string): string | null {
  return foldedOver(new NoReportRead(), printed)(asked);
}

export class NoReportRead implements LineFold<(asked: string) => string | null> {
  private missing: string | null | undefined;
  private nothingRan = false;

  take(line: string): void {
    if (this.missing === undefined) {
      const found = NO_SUCH_PATH.exec(line);
      if (found !== null) {
        this.missing = found[1] === undefined ? null : owned(found[1]);
      }
    }
    this.nothingRan ||= NOTHING_RAN.test(line);
  }

  result(): (asked: string) => string | null {
    const { missing, nothingRan } = this;
    return (asked) => {
      if (missing !== undefined) {
        return `nothing at ${missing ?? asked}`;
      }
      return nothingRan ? `no test cases found at ${asked}` : null;
    };
  }
}

export interface ScriptError {
  readonly path: string;
  readonly line: number | null;
  readonly message: string;
}

const DISCOVERY_FAILED = 'Script errors were detected during test discovery!';

export function scriptErrorsPrinted(printed: Iterable<string>): ScriptError[] {
  return discoveryListing(printed)?.errors ?? [];
}

export interface DiscoveryListing {
  readonly errors: ScriptError[];
  readonly from: number;
  readonly to: number;
}

export function discoveryListing(printed: Iterable<string>): DiscoveryListing | null {
  return foldedOver(new DiscoveryRead(), printed);
}

export class DiscoveryRead implements LineFold<DiscoveryListing | null> {
  private readonly found: ScriptError[] = [];
  private message: string | null = null;
  private at = 0;
  private from = -1;
  private to = -1;
  private done = false;

  get listed(): boolean {
    return this.from >= 0 && this.at - 1 < this.to;
  }

  take(line: string): void {
    const at = this.at;
    this.at += 1;
    if (this.done) {
      return;
    }
    if (this.from < 0) {
      if (line.includes(DISCOVERY_FAILED)) {
        this.from = at;
        this.to = at + 1;
      }
      return;
    }
    const located = /^\s*at (res:\/\/.+):(\d+)\s*$/.exec(line);
    if (located !== null && this.message !== null) {
      this.found.push({
        path: owned(located[1] ?? ''),
        line: Number(located[2]) === 0 ? null : Number(located[2]),
        message: this.message,
      });
      this.message = null;
    } else if (located === null && this.message === null && /^ {2}\S/.test(line)) {
      this.message = owned(line.trim());
    } else {
      this.done = true;
      return;
    }
    this.to += 1;
  }

  result(): DiscoveryListing | null {
    if (this.from < 0) {
      return null;
    }
    const errors = this.found.toSorted((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : (a.line ?? 0) - (b.line ?? 0),
    );
    return { errors, from: this.from, to: this.to };
  }
}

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

export interface OrphansLeft {
  readonly suite: string;
  readonly during: string;
  readonly count: number;
  readonly nodes: string;
}

const ORPHANS_LEFT = /^gdharness orphans: (res:\/\/.+?\.(?:gd|cs)) > (.+?) left (\d+): (.+?)\s*$/;

export function orphansLeftOn(line: string): OrphansLeft | null {
  const named = ORPHANS_LEFT.exec(line);
  if (named === null) {
    return null;
  }
  return { suite: named[1] ?? '', during: named[2] ?? '', count: Number(named[3]), nodes: named[4] ?? '' };
}

const HOOKS_LEFT = new Map([
  ['before', 'before()'],
  ['after', 'after()'],
  ['before or after', 'before() or after()'],
]);

export function orphansLeftSaid(left: OrphansLeft): string {
  const nodes = left.count === 1 ? '1 node' : `${String(left.count)} nodes`;
  const hook = HOOKS_LEFT.get(left.during);
  const where = hook === undefined ? `${left.suite} > ${left.during}` : `${left.suite}'s ${hook}`;
  return `${where} left ${nodes} neither freed nor in the tree, which gdUnit4 counts as orphans: ${left.nodes}. Free each one, or make it with auto_free(), which frees it once the ${hook === undefined ? 'case' : 'suite'} is over.`;
}

export function orphansCountedSaid(counted: SuiteOrphans): string {
  const nodes = counted.orphans === 1 ? '1 node' : `${String(counted.orphans)} nodes`;
  return `${counted.path} left ${nodes} neither freed nor in the tree, which gdUnit4 counts as orphans, and none was still there to be named. Free each one, or make it with auto_free(), which frees it once the case is over.`;
}

interface SuiteOrphans {
  readonly path: string;
  readonly orphans: number;
  readonly left: readonly OrphansLeft[];
}

interface OrphanReport {
  readonly total: number;
  readonly suites: readonly SuiteOrphans[];
}

const ORPHANS = /\|\s*(\d+)\s+orphans/;
const OVERALL = 'Overall Summary';

export function orphansPrinted(printed: Iterable<string>): OrphanReport {
  return foldedOver(new OrphansRead(), printed);
}

export class OrphansRead implements LineFold<OrphanReport> {
  private readonly suites: SuiteOrphans[] = [];
  private total: number | null = null;
  private running: string | null = null;
  private readonly named = new Map<string, OrphansLeft[]>();

  take(line: string): void {
    const left = orphansLeftOn(line);
    if (left !== null) {
      const known = this.named.get(left.suite);
      if (known === undefined) {
        this.named.set(left.suite, [left]);
      } else {
        known.push(left);
      }
      return;
    }
    const started = suiteOpenedBy(line);
    if (started !== null) {
      this.running = owned(started);
      return;
    }
    const counted = ORPHANS.exec(line);
    if (counted?.[1] === undefined) {
      return;
    }
    const orphans = Number(counted[1]);
    if (line.includes(OVERALL)) {
      this.total = orphans;
      this.running = null;
      return;
    }
    if (this.running !== null && orphans > 0) {
      this.suites.push({ path: this.running, orphans, left: [] });
    }
    this.running = null;
  }

  result(): OrphanReport {
    const { suites, named } = this;
    return {
      total: this.total ?? suites.reduce((sum, suite) => sum + suite.orphans, 0),
      suites: suites.map((suite) => ({ ...suite, left: named.get(suite.path) ?? [] })),
    };
  }
}

interface SuiteFinished {
  readonly path: string;
  readonly cases: number;
  readonly errors: number;
  readonly failures: number;
  readonly failed: readonly string[];
  readonly ran: readonly { readonly name: string; readonly verdict: string }[];
}

const SUITE_COUNTS = /(?<!\d)(\d+)\s+test cases\s*\|\s*(\d+)\s+errors\s*\|\s*(\d+)\s+failures/;

export function finishesASuite(line: string): boolean {
  return SUITE_COUNTS.test(line) && !line.includes(OVERALL);
}

export function suitesPrinted(printed: Iterable<string>): SuitesPrinted {
  return foldedOver(new SuitesRead(), printed);
}

export interface SuitesPrinted {
  finished: SuiteFinished[];
  running: string | null;
}

export class SuitesRead implements LineFold<SuitesPrinted> {
  private finished: SuiteFinished[] = [];
  private running: string | null = null;
  private failed: string[] = [];
  private ran: { name: string; verdict: string }[] = [];

  take(line: string): void {
    const started = suiteOpenedBy(line);
    if (started !== null) {
      this.running = owned(started);
      this.failed = [];
      this.ran = [];
      return;
    }
    if (this.running === null) {
      return;
    }
    const ended = caseLineOf(line);
    if (ended !== null && ended.verdict !== 'STARTED') {
      this.ran.push({ name: owned(ended.name), verdict: ended.verdict });
    }
    if (ended?.verdict === 'FAILED') {
      this.failed.push(owned(ended.name));
      return;
    }
    const counted = finishesASuite(line) ? SUITE_COUNTS.exec(line) : null;
    if (counted !== null) {
      this.finished.push({
        path: this.running,
        cases: Number(counted[1]),
        errors: Number(counted[2]),
        failures: Number(counted[3]),
        failed: this.failed,
        ran: this.ran,
      });
      this.running = null;
    }
  }

  get runningRan(): readonly { readonly name: string; readonly verdict: string }[] {
    return this.running === null ? [] : this.ran;
  }

  result(): SuitesPrinted {
    return { finished: [...this.finished], running: this.running };
  }

  copy(): SuitesRead {
    const copy = new SuitesRead();
    copy.finished = [...this.finished];
    copy.running = this.running;
    copy.failed = [...this.failed];
    copy.ran = [...this.ran];
    return copy;
  }
}

export function testProgressMessage(printed: Iterable<string> | SuitesPrinted, elapsedMs: number): string {
  const { finished, running } = Symbol.iterator in printed ? suitesPrinted(printed) : printed;
  const failing = finished.filter((suite) => suite.errors + suite.failures > 0).length;
  const seconds = Math.floor(elapsedMs / 1000);
  const took = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const done =
    finished.length === 0
      ? 'No suite has finished'
      : `${finished.length === 1 ? 'One suite has' : `${finished.length} suites have`} finished${failing === 0 ? '' : `, ${failing} with failures`}`;
  return `${done}${running === null ? '' : `, running ${running}`}, ${took} in.`;
}
