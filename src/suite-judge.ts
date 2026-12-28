import {
  declaringAdvice,
  type Expected,
  failedOnPushErrors,
  pushErrorsFailedSentence,
  unexpectedErrors,
} from './declared-errors.js';
import {
  crashIn,
  type EngineEnd,
  endedOutOfMemory,
  endFault,
  freeMemorySaid,
  GDUNIT_EXITS,
  GDUNIT_FAILED,
  GDUNIT_ORPHANS,
  whileRunning,
} from './engine-end.js';
import {
  heldAtExit,
  type SelfTypedExport,
  selfTypedSentence,
  WALK_STOPPED_SENTENCE,
  walkStoppedPartWay,
  withoutLoadToken,
} from './engine-leaks.js';
import { orphansCountedSaid, orphansLeftSaid, orphansPrinted } from './gdunit-console.js';
import {
  type CaseRan,
  named,
  type PrintedError,
  type RunPrinted,
  type SkippedRow,
  type SuitePrinted,
} from './run-printed.js';
import { type HandedSuite, strayRows } from './suite-rows.js';

export interface EngineAssignment {
  readonly suites: ReadonlyArray<HandedSuite>;
  readonly expected: Expected;
  readonly selfTyped?: readonly SelfTypedExport[];
  readonly godotVersion?: string | null;
  readonly failsOnPushErrors?: boolean;
}

export function versionFault(said: string | null, wanted: string): string | null {
  if (said === null) {
    return `the engine printed no version as it started, so it cannot be told to be Godot ${wanted}`;
  }
  return said === wanted || said.startsWith(`${wanted}.`)
    ? null
    : `the engine that ran is Godot ${said}, not the ${wanted} --godot-version asks for`;
}

export interface EngineVerdict {
  readonly passed: boolean;
  readonly faults: readonly string[];
  readonly notes: readonly string[];
  readonly passedSuites: readonly string[];
  readonly starved: boolean;
  readonly unattributed: boolean;
  readonly shown: readonly string[];
}

const TAIL = 60;

export function uncollectedSaid(
  found: readonly { readonly path: string; readonly cases: readonly string[] }[],
): string[] {
  return found.map(({ path, cases }) => {
    const one = cases.length === 1;
    return `${path} declares ${named(cases)} and does not extend GdUnitTestSuite, directly or through what it extends, so gdUnit4 never runs ${one ? 'it' : 'them'}: extend GdUnitTestSuite, or take the test_ prefix off ${one ? 'a function that is' : 'functions that are'} no case`;
  });
}

function endedBlamingNoSuite(printed: RunPrinted, end: EngineEnd): boolean {
  if (printed.starved.length > 0 || endedOutOfMemory(end)) {
    return false;
  }
  if (end.ended !== null) {
    return end.silent === true;
  }
  if (crashIn(printed.lines)?.reported === true) {
    return true;
  }
  return end.code === null ? end.signal !== null : end.code !== 0 && !GDUNIT_EXITS.has(end.code);
}

function unreachedSuites(printed: RunPrinted, handed: EngineAssignment, end: EngineEnd): string[] {
  if (!endedBlamingNoSuite(printed, end)) {
    return [];
  }
  const printedOf = new Set(
    [...printed.skipped, ...printed.mismatched, ...printed.unrunnable, ...printed.orphansLeft].map(
      (row) => row.suite,
    ),
  );
  return handed.suites
    .filter(
      ({ path, rows = {} }) =>
        !printed.suites.has(path) &&
        !printedOf.has(path) &&
        !Object.keys(rows).some((func) => printed.leftOut.has(`${path} > ${func}`)),
    )
    .map(({ path }) => path);
}

export function judgeEngineGivingBack(
  printed: RunPrinted,
  handed: EngineAssignment,
  end: EngineEnd,
  giveBack: (paths: string[]) => readonly string[],
): { readonly verdict: EngineVerdict; readonly handed: EngineAssignment; readonly back: readonly string[] } {
  const unreached = unreachedSuites(printed, handed, end);
  const back = unreached.length === 0 ? [] : giveBack(unreached);
  const kept =
    back.length === 0
      ? handed
      : { ...handed, suites: handed.suites.filter((suite) => !back.includes(suite.path)) };
  return { verdict: judgeEngine(printed, kept, end), handed: kept, back };
}

export function judgeEngine(printed: RunPrinted, handed: EngineAssignment, end: EngineEnd): EngineVerdict {
  const judging: Judging = { faults: [], failing: new Set(), shownAt: new Set(), unattributed: 0 };
  const rowsGone = suitesWithoutTheirRows(printed, handed);
  judging.faults.push(...endingFaults(printed, end), ...emptyRunFaults(printed, handed, rowsGone));
  judging.unattributed = judging.faults.length;
  for (const row of [...printed.mismatched, ...printed.unrunnable]) {
    failSuite(
      judging,
      row.suite,
      `${row.suite} > ${row.name} never ran: gdUnit4 skipped it, saying "${row.reason}"`,
    );
  }
  for (const row of printed.skipped) {
    failSuite(judging, row.suite, skippedFault(row));
  }
  for (const suite of handed.suites) {
    judgeSuite(judging, printed, suite, rowsGone);
  }
  judgeSuitesNotHanded(judging, printed, handed);
  for (const left of printed.orphansLeft) {
    failSuite(judging, left.suite, orphansLeftSaid(left));
  }
  for (const counted of orphansUnnamed(printed)) {
    failSuite(judging, counted.path, orphansCountedSaid(counted));
  }
  judgeUnexpectedErrors(judging, printed, handed);
  const beforeExit = judging.faults.length;
  const starved = printed.starved.length > 0;
  judging.faults.push(...leakFaults(printed, handed), ...(starved ? ['the engine ran out of memory'] : []));
  judging.unattributed += judging.faults.length - beforeExit;
  markSummaryLines(judging.shownAt, printed.lines);
  const passed = judging.faults.length === 0;
  const passedSuites = handed.suites.map((suite) => suite.path).filter((path) => !judging.failing.has(path));
  return {
    passed,
    faults: judging.faults,
    notes: engineNotes(printed, handed, end),
    passedSuites,
    starved: starved || endedOutOfMemory(end),
    unattributed: judging.unattributed > 0,
    shown: passed ? [] : linesShown(printed.lines, judging.shownAt, runCutShort(printed, handed, end)),
  };
}

function skippedFault(row: SkippedRow): string {
  return `${row.suite} > ${row.name} never ran: gdUnit4 skipped it, saying "${row.reason}"`;
}

interface Judging {
  readonly faults: string[];
  readonly failing: Set<string>;
  readonly shownAt: Set<number>;
  unattributed: number;
}

function failSuite(judging: Judging, path: string, fault: string): void {
  judging.faults.push(fault);
  judging.failing.add(path);
}

function exitExplained(printed: RunPrinted, end: EngineEnd): boolean {
  if (end.code === GDUNIT_FAILED) {
    return [...printed.suites.values()].some((suite) => suite.cases.some((ran) => ran.verdict === 'FAILED'));
  }
  return (
    end.code === GDUNIT_ORPHANS && (printed.orphansLeft.length > 0 || orphansUnnamed(printed).length > 0)
  );
}

function orphansUnnamed(printed: RunPrinted): ReturnType<typeof orphansPrinted>['suites'] {
  return orphansPrinted(printed.lines).suites.filter((suite) => suite.left.length === 0);
}

function endingFaults(printed: RunPrinted, end: EngineEnd): string[] {
  const faults: string[] = [];
  const crashed = crashIn(printed.lines);
  const ending = endFault(
    crashed,
    end,
    exitExplained(printed, end),
    whileRunning(printed.running),
    freeMemorySaid(end),
  );
  if (ending !== undefined) {
    faults.push(ending);
  }
  if (crashed?.overflowed === true) {
    faults.push(
      `the engine's call queue overflowed${whileRunning(printed.running)}: something queued deferred calls without end within one frame, most often a layout that changes the size it is laid out from in a deferred handler, so the frame never ends${crashed.reported ? ', and the engine crashed reporting the overflow' : ''}`,
    );
  }
  return faults;
}

function emptyRunFaults(
  printed: RunPrinted,
  handed: EngineAssignment,
  rowsGone: ReadonlySet<string>,
): string[] {
  const faults: string[] = [];
  if (printed.lines.every((line) => line.trim() === '')) {
    faults.push('the engine printed nothing at all');
  }
  if (printed.unloadable.length > 0) {
    faults.push(`gdUnit4 could not load ${named(printed.unloadable)}, so it ran nothing`);
  }
  const wrongEngine =
    handed.godotVersion === undefined || handed.godotVersion === null
      ? null
      : versionFault(printed.engineVersion, handed.godotVersion);
  if (wrongEngine !== null) {
    faults.push(wrongEngine);
  }
  const unsummed = summaryFault(printed, handed, rowsGone);
  if (unsummed !== undefined) {
    faults.push(unsummed);
  }
  return faults;
}

function summaryFault(
  printed: RunPrinted,
  handed: EngineAssignment,
  rowsGone: ReadonlySet<string>,
): string | undefined {
  const nothingLeft = handed.suites.length > 0 && rowsGone.size === handed.suites.length;
  if (nothingLeft || (printed.executed !== null && printed.executed !== 0)) {
    return undefined;
  }
  const listed = printed.skipped.length + printed.mismatched.length + printed.unrunnable.length;
  if (printed.executed === 0 && listed > 0) {
    return undefined;
  }
  return printed.executed === null
    ? 'the run wrote no JUnit report'
    : 'the run executed no test case at all, whatever it exited with';
}

function allRowsLeftOut(printed: RunPrinted, { path, cases, rows = {} }: HandedSuite): boolean {
  return (
    !printed.suites.has(path) &&
    cases.length > 0 &&
    cases.every((func) => rows[func] !== undefined && printed.leftOut.has(`${path} > ${func}`))
  );
}

function suitesWithoutTheirRows(printed: RunPrinted, handed: EngineAssignment): Set<string> {
  return new Set(handed.suites.filter((suite) => allRowsLeftOut(printed, suite)).map(({ path }) => path));
}

function judgeSuite(
  judging: Judging,
  printed: RunPrinted,
  handed: HandedSuite,
  rowsGone: ReadonlySet<string>,
): void {
  const { path, cases, rows = {} } = handed;
  const suite = printed.suites.get(path);
  const notRun = suiteNotRunFault(printed, path);
  if (suite === undefined) {
    if (notRun !== undefined && !rowsGone.has(path)) {
      failSuite(judging, path, notRun);
    }
    return;
  }
  if (notRun !== undefined) {
    failSuite(judging, path, notRun);
  }
  judgeClosing(judging, path, suite);
  const finished = new Set(suite.cases.map((ran) => ran.func));
  const missing = cases.filter((func) => !finished.has(func) && rows[func] === undefined);
  if (missing.length > 0 && suite.closed !== null) {
    failSuite(judging, path, `${path} closed without running ${named(missing)}`);
  }
  for (const [func, share] of Object.entries(rows)) {
    judgeStrayRows(judging, path, func, strayRows(suite, func, share));
  }
  const wanted = new Set(cases);
  const unasked = [...finished].filter((func) => !wanted.has(func));
  if (unasked.length > 0) {
    failSuite(
      judging,
      path,
      `${path} ran ${named(unasked)}, which gdharness did not read as cases of it to run here, so its ` +
        'plan of the cases was wrong',
    );
  }
  for (const ran of suite.cases) {
    judgeFailedCase(judging, path, ran);
  }
}

export function suiteNotRunFault(printed: Pick<RunPrinted, 'suites'>, path: string): string | undefined {
  const suite = printed.suites.get(path);
  if (suite === undefined) {
    return `${path} never started`;
  }
  if (suite.closed !== null) {
    return undefined;
  }
  return suite.printedClosing
    ? `${path} finished, but the engine wrote no report of it`
    : `${path} never finished`;
}

function judgeClosing(judging: Judging, path: string, suite: SuitePrinted): void {
  if (suite.closed === null || suite.closed.verdict === 'PASSED') {
    return;
  }
  if (suite.cases.every((ran) => ran.verdict !== 'FAILED')) {
    judging.faults.push(`${path} reported ${suite.closed.verdict} with every case passing, so a hook failed`);
  }
  judging.failing.add(path);
}

function judgeStrayRows(judging: Judging, path: string, func: string, strays: readonly string[]): void {
  if (strays.length === 0) {
    return;
  }
  failSuite(
    judging,
    path,
    `${path} > ${func} ran ${named(strays)}, which ${strays.length === 1 ? 'was' : 'were'} dealt to another engine`,
  );
}

function judgeFailedCase(judging: Judging, path: string, ran: CaseRan): void {
  if (ran.verdict !== 'FAILED') {
    return;
  }
  failSuite(judging, path, `${path} > ${ran.name} failed${ran.message === null ? '' : `: ${ran.message}`}`);
}

function judgeSuitesNotHanded(judging: Judging, printed: RunPrinted, handed: EngineAssignment): void {
  const handedHere = new Set(handed.suites.map((suite) => suite.path));
  for (const path of printed.suites.keys()) {
    if (!handedHere.has(path)) {
      failSuite(
        judging,
        path,
        `${path} ran here, which gdharness did not hand this engine, so its plan of the suites was wrong`,
      );
    }
  }
}

function unexpectedErrorSaid(error: PrintedError): string {
  if (error.suite === null) {
    return `an engine ${errorKind(error)} outside every suite: ${error.text}`;
  }
  const stop = error.text.endsWith('.') ? '' : '.';
  return `an engine ${errorKind(error)} in ${error.suite} > ${error.during ?? ''}: ${error.text}${stop} ${declaringAdvice(error.during ?? '', error.warning)}`;
}

function judgeUnexpectedErrors(judging: Judging, printed: RunPrinted, handed: EngineAssignment): void {
  const unexpected = unexpectedErrors(
    printed,
    handed.expected,
    handed.suites.map((suite) => suite.path),
  );
  for (const error of unexpected.printed) {
    judging.faults.push(unexpectedErrorSaid(error));
    if (error.suite === null) {
      judging.unattributed += 1;
    } else {
      judging.failing.add(error.suite);
    }
    judging.shownAt.add(error.at);
    judging.shownAt.add(error.at + 1);
  }
  for (const missing of unexpected.neverPrinted) {
    failSuite(
      judging,
      missing.suite,
      `${missing.suite} > ${missing.during} declares the ${missing.warning ? 'warning' : 'error'} "${missing.text}", which it never printed`,
    );
  }
}

function leaksCutShort(printed: RunPrinted): boolean {
  return printed.leaks.length > 0 && walkStoppedPartWay(printed.lines);
}

function leakFaults(printed: RunPrinted, handed: EngineAssignment): string[] {
  if (leaksCutShort(printed)) {
    return [];
  }
  const selfTyped = selfTypedSentence(handed.selfTyped ?? []);
  const held = heldAtExit(printed.lines);
  const leaks = withoutLoadToken(printed.leaks, printed.lines);
  return leaks.map((leak, at) => {
    const last = at === leaks.length - 1;
    const after = last ? [held, selfTyped].filter((part) => part !== undefined) : [];
    const quoted = held === undefined ? leak : leak.replace(/\s*\(run with `?--verbose`? for details\)/, '');
    return `the engine exited holding what it should have freed: ${[quoted, ...after].join(' ')}`;
  });
}

function engineNotes(printed: RunPrinted, handed: EngineAssignment, end: EngineEnd): string[] {
  const notes: string[] = [];
  const crashedStarts = end.crashedStarts ?? 0;
  if (crashedStarts > 0) {
    notes.push(
      `It died as it started ${crashedStarts === 1 ? 'once' : `${String(crashedStarts)} times`}, before printing past its start-up lines, and was started again.`,
    );
  }
  const pushErrorsFailed =
    handed.failsOnPushErrors === true ? pushErrorsFailedSentence(failedOnPushErrors(printed)) : undefined;
  if (pushErrorsFailed !== undefined) {
    notes.push(pushErrorsFailed);
  }
  if (leaksCutShort(printed)) {
    notes.push(`${WALK_STOPPED_SENTENCE} It said: ${printed.leaks.join(' ')}`);
  }
  return notes;
}

function markSummaryLines(shownAt: Set<number>, lines: readonly string[]): void {
  for (const [at, line] of lines.entries()) {
    if (/^(?:Overall Summary|Executed test|Total execution time| ?Exit code)/.test(line.trim())) {
      shownAt.add(at);
    }
  }
}

function runCutShort(printed: RunPrinted, handed: EngineAssignment, end: EngineEnd): boolean {
  return (
    end.ended !== null ||
    printed.executed === null ||
    handed.suites.some(({ path }) => printed.suites.get(path)?.closed == null)
  );
}

export const COMPILED_SAID = 'gdharness compiled every script together';

export function judgeCompile(printed: RunPrinted, end: EngineEnd): string[] {
  const faults: string[] = [];
  const ending = endFault(crashIn(printed.lines), end, false, '', '');
  if (ending !== undefined) {
    faults.push(ending);
  }
  if (!printed.lines.some((line) => line.trim() === COMPILED_SAID)) {
    faults.push('it never said it had compiled them');
  }
  for (const error of unexpectedErrors(printed, { errors: {}, warnings: {} }, []).printed) {
    faults.push(`an engine ${errorKind(error)}: ${error.text}`);
  }
  if (!walkStoppedPartWay(printed.lines)) {
    for (const leak of withoutLoadToken(printed.leaks, printed.lines)) {
      faults.push(`the engine exited holding what it should have freed: ${leak}`);
    }
  }
  return faults;
}

function errorKind(error: PrintedError): string {
  return error.warning ? 'warning' : 'error';
}

function linesShown(lines: readonly string[], picked: ReadonlySet<number>, cutShort: boolean): string[] {
  const summary = [...picked].filter((at) => at < lines.length).toSorted((a, b) => a - b);
  const telling = summary.some(
    (at) => !/^(?:Overall Summary|Executed test|Total execution|\s*Exit code)/.test(lines[at]?.trim() ?? ''),
  );
  if (!telling && !cutShort) {
    return [];
  }
  if (!telling) {
    return lines
      .slice(Math.max(0, lines.length - TAIL))
      .filter((line, at, all) => at < all.length - 1 || line !== '');
  }
  const shown: string[] = [];
  let previous = -1;
  for (const at of summary) {
    if (previous >= 0 && at > previous + 1) {
      shown.push('...');
    }
    shown.push(lines[at] ?? '');
    previous = at;
  }
  return shown;
}
