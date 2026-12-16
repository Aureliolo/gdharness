/**
 * What one engine's run of suites did, and the judgement of it. Case outcomes and suite totals come
 * from gdUnit4's JUnit report. The console is read only for what the report cannot hold: error and
 * warning lines and their case, unloadable scripts, exit leaks, and how far a crashed or silent run got.
 */

import { closeSync, existsSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import {
  EXIT_LEAK,
  heldAtExit,
  type SelfTypedExport,
  selfTypedSentence,
  WALK_STOPPED_SENTENCE,
  walkStoppedPartWay,
  withoutLoadToken,
} from './engine-leaks.js';
import { CRASH_HEADER, caseLineOf, GDUNIT_TIME, type LogEntry, suiteOpenedBy } from './game-log.js';
import {
  DiscoveryRead,
  type OrphansLeft,
  orphansLeftOn,
  orphansLeftSaid,
  skippedInReport,
  type TestReport,
} from './junit.js';
import { bytesAt, eachLogLine, owned } from './log-read.js';
import { isRecord, isStringList } from './records.js';

interface CaseRan {
  readonly name: string;
  readonly func: string;
  /** Which row of a parameterised case it is, or null for a case that is not one. */
  readonly row: number | null;
  readonly verdict: string;
  readonly seconds: number;
  /** The first message the report holds for it, or null for a case that passed. */
  readonly message: string | null;
}

interface SuitePrinted {
  readonly path: string;
  readonly cases: CaseRan[];
  /** The verdict and time the report holds for it, or null when the run wrote none. */
  closed: { readonly verdict: string; readonly seconds: number } | null;
  /** Whether the runner printed its closing statistics, which an engine stopped before its report still does. */
  printedClosing: boolean;
  /** What it spent before its first case, as the runner printed it, or null when it printed none. */
  setUp: SuiteSetUp | null;
}

/**
 * What a suite spent before its first case, which gdUnit4's case and suite times leave out of the
 * one and spread over the other.
 */
interface SuiteSetUp {
  readonly loadSeconds: number;
  readonly beforeSeconds: number;
}

export interface EngineStart {
  readonly seconds: number;
  readonly compiledSeconds: number;
}

interface PrintedError {
  readonly text: string;
  readonly warning: boolean;
  readonly script?: boolean;
  readonly at: number;
  /** The suite that was open, or null for one printed outside every suite. */
  readonly suite: string | null;
  /**
   * The case that printed it, or `before` or `after` for the suite's hooks. A line after a verdict
   * counts for the next case if one follows, since a case leaves work for a later frame, else for `after`.
   */
  readonly during: string | null;
}

export interface RunPrinted {
  readonly lines: readonly string[];
  readonly suites: ReadonlyMap<string, SuitePrinted>;
  readonly errors: readonly PrintedError[];
  readonly leaks: readonly string[];
  readonly starved: readonly string[];
  /** How many cases the report holds that were not skipped, or null when the run wrote no report. */
  readonly executed: number | null;
  /** Scripts gdUnit4 could not load while looking for cases, which stops the run before its first. */
  readonly unloadable: readonly string[];
  /** What was running as the printed lines end: a case, a suite's hook, or null outside every suite. */
  readonly stoppedIn: string | null;
  /**
   * The same as [member stoppedIn], read: the suite open as the printed lines end and the case
   * running in it, `before` in its first hook, or null between its cases and after them.
   */
  readonly running: { readonly suite: string; readonly during: string | null } | null;
  /**
   * The rows the engine found and left to the others, by `path > func`, or null for a case that is no
   * row. gdUnit4 prints nothing for them, so without these a row no engine was dealt goes unseen.
   */
  readonly leftOut: ReadonlyMap<string, readonly (number | null)[]>;
  /** The version the engine's banner gives, such as `4.7.2.stable.official.ed1daf0bf`, or null. */
  readonly engineVersion: string | null;
  /** What the engine spent before its first suite, or null when the run never opened a session. */
  readonly started: EngineStart | null;
  /** The time a reused engine spent compiling its share's suites together, or null for any other share. */
  readonly reusedCompiledSeconds: number | null;
  readonly orphansLeft: readonly OrphansLeft[];
  /** The rows the report holds as skipped for data that does not fit their case's parameters. */
  readonly mismatched: readonly MismatchedRow[];
  /** The cases the report holds as skipped because gdUnit4 cannot run them as they are declared. */
  readonly unrunnable: readonly MismatchedRow[];
  /** The cases and rows the report holds as skipped with `do_skip`, which never ran. */
  readonly skipped: readonly SkippedRow[];
}

/**
 * A case, or a row of a parameterised one, that gdUnit4 skipped for how it is declared, or for data
 * that does not fit it.
 */
interface MismatchedRow {
  readonly suite: string;
  readonly name: string;
  readonly reason: string;
}

interface SkippedRow {
  readonly suite: string;
  readonly name: string;
  readonly reason: string;
}

// Printed by the runner in src/godot/tests/listed.gd, TIMING there.
const STARTED_TIMING = /^gdharness timing: started (\d+) ms, compiled together (\d+) ms\s*$/;
const REUSED_TIMING = /^gdharness timing: reused engine, compiled together (\d+) ms\s*$/;
const SET_UP_TIMING = /^gdharness timing: (res:\/\/.+?\.gd) loaded (\d+) ms, before (\d+) ms\s*$/;
const STATISTICS = new RegExp(String.raw`^Statistics:.*\|\s*([A-Z]+)(?:\s+\(.*?\))?\s+(${GDUNIT_TIME})\s*$`);
// The text keeps its trailing blanks here and loses them where it is read: a pattern leaving them
// out took a minute over one line of 200,000 blanks, with the watch on a silent engine stopped.
const ERROR_LINE = /^\s*(?:SCRIPT |USER )?ERROR: (.*)$/;
const WARNING_LINE = /^\s*(?:SCRIPT |USER )?WARNING: (.*)$/;
/**
 * The engine's own line for what it held as it exited, which opens with the count or the report. An
 * error of the project's that quotes the report further in is the project's.
 */
const EXIT_LEAK_LINE = new RegExp(String.raw`^\s*(?:ERROR|WARNING): (?:\d+ )?(?:${EXIT_LEAK.source})`);

// How the report words a row whose data does not fit its case, a skip the run counts as passed.
const MISMATCHED_ROW = /^\s*The test data set at index \(\d+\) does not match the expected test parameters/;
// How the report words a case gdUnit4 cannot run as declared: a parameter it has no data for, or a
// fuzzer declared after a setting. Not a skip the case asked for with do_skip.
const UNRUNNABLE_CASE =
  /^(?:Unknown test case argument's \[.*\] found|Fuzzer argument '.+' must be declared before the test config argument\(s\) \[.*\])\.$/;
// Godot's banner, optionally with a build date of its own before the address.
const BANNER = /^\s*Godot Engine v(\S+?)(?:\s+\([^)]*\))?(?:\s+-\s+\S+)?\s*$/;
// Printed by the runner in src/godot/tests/listed.gd as it leaves a row out, -1 for a case whole.
const LEFT_OUT = /^gdharness left out (res:\/\/.+?\.gd) > ([^:\s]+):(-?\d+)\s*$/;
// A rendering driver Godot could not start before it tried the next. Errors printed before this line are driver probing, not the project's.
const DRIVER_FALLBACK = /^\s*WARNING: Your video card drivers .*, switching to /;
// The line under a warning naming where in the engine it was raised, when that is the platform layer
// or a rendering driver: `at: DisplayServerMacOS (platform/macos/display_server_macos.mm:3837)`.
const MACHINE_WARNED = /^\s*at: .*\((?:\.\/)?(?:platform|drivers)\//;
// gdUnit4's own report of the orphans a case or suite left, printed with a WARNING prefix. The
// orphans are reported from the suite's statistics. Read as a warning no suite declared, the line
// came back as one more fault, with advice to declare it rather than free the nodes.
const ORPHANS_REPORTED = /^\s*WARNING: Detected \d+ (?:possible )?orphan nodes\.\s*$/;
// The allocator's null, in its error line and the location under it, an image decode the same
// pressure made fail, and godot-sandbox failing to allocate a sandbox. All three are the machine
// running out, not the case being wrong. Other sandbox exceptions are a program the sandbox refuses.
const STARVED = [
  /ERROR: Sandbox construction exception: (?:std::bad_alloc|bad allocation)\s*\n\s*at: [\w:]+ \([^)\n]*sandbox\.cpp:/g,
  /Parameter "mem(?:_new)?" is null\.?\s*\n\s*at: \w+ \((?:\.\/)?core\/(?:os\/memory\.cpp|templates\/cowdata\.h):/g,
  /ERROR: Failed decoding WebP image\.\s*\n\s*at: _webp_unpack/g,
];

export function secondsOf(time: string): number {
  // Summed in whole milliseconds, so 74ms reads as 0.074 and not a hair off it.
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

/** The row a printed case name is, `test_params:3 (…)` being row 3, or null when it is no row. */
export function rowOf(name: string): number | null {
  const row = /^[^:]+:(\d+)(?: |$)/.exec(name)?.[1];
  return row === undefined ? null : Number(row);
}

/**
 * The rows of one parameterised case an engine runs: those in `only`, or every row but those in
 * `besides`, for the engine taking whatever rows were dealt nowhere else. A case that has stopped
 * being parameterised runs only in that one.
 */
export type RowShare = { readonly only: readonly number[] } | { readonly besides: readonly number[] };

/** Whether an engine given [param share] runs [param row], null for a case that is no row. */
function rowRuns(share: RowShare, row: number | null): boolean {
  return 'only' in share
    ? row !== null && share.only.includes(row)
    : row === null || !share.besides.includes(row);
}

/**
 * [param printed], both streams in the order they came, read into the suites and cases the run
 * began and the errors it printed, with the outcome of each case from [param reports], the JUnit
 * reports its engine wrote. A run with none has no case outcomes.
 */
export function readRun(printed: string, reports?: readonly TestReport[]): RunPrinted {
  const lines = stripVTControlCharacters(printed).replaceAll('\r\n', '\n').split('\n');
  const {
    lineCount: _lineCount,
    errorsDropped: _errorsDropped,
    judged: _judged,
    declaredErrors: _declaredErrors,
    ...read
  } = readRunLines(lines, Number.POSITIVE_INFINITY, undefined, reports);
  return { lines, ...read };
}

type RunRead = Omit<RunPrinted, 'lines'> & {
  readonly lineCount: number;
  /** How many errors past the most kept were judged and not kept. */
  readonly errorsDropped: number;
};

export type LogRead = RunRead & {
  /**
   * As {@link unexpectedErrors} answers for every suite the log opened. Each error the log printed
   * was judged, those past the most kept included, and `printed` lists the kept ones.
   */
  readonly judged: ErrorsJudged;
  /** How many errors, not warnings, the suites declared and printed, those not kept included. */
  readonly declaredErrors: number;
};

export const ERRORS_KEPT = 100_000;

class LinesAhead {
  private readonly ahead: string[] = [];
  private base = 0;
  private ended = false;
  private readonly source: Iterator<string>;

  constructor(source: Iterator<string>) {
    this.source = source;
  }

  /** The line at [param index], which is never one already let go, or undefined past the last. */
  at(index: number): string | undefined {
    while (!this.ended && index >= this.base + this.ahead.length) {
      const next = this.source.next();
      if (next.done === true) {
        this.ended = true;
      } else {
        this.ahead.push(next.value);
      }
    }
    return this.ahead[index - this.base];
  }

  dropBefore(index: number): void {
    if (index > this.base) {
      this.ahead.splice(0, index - this.base);
      this.base = index;
    }
  }
}

/**
 * As {@link readRun}, from the lines already split and stripped of colour codes, read once in order.
 * At most [param errorsKept] errors are kept, and each is judged against [param expected] as it is
 * read, those not kept included.
 */
function readRunLines(
  source: Iterable<string>,
  errorsKept: number,
  expected: Expected = { errors: {}, warnings: {} },
  reports?: readonly TestReport[],
): RunRead & Pick<LogRead, 'judged' | 'declaredErrors'> {
  const lines = new LinesAhead(source[Symbol.iterator]());
  const state: RunState = {
    lines,
    errorsKept,
    errorsDropped: 0,
    declaredErrors: 0,
    declared: new DeclaredErrors(expected, null),
    undeclared: [],
    heldDropped: new Map(),
    suites: new Map(),
    errors: [],
    leaks: [],
    leftOut: new Map(),
    orphansLeft: [],
    open: null,
    during: null,
    afterCase: [],
    lastCase: null,
    engineVersion: null,
    started: null,
    reusedCompiledSeconds: null,
  };
  const discovery = new DiscoveryRead();
  const starved = new StarvedRead();
  let at = 0;
  for (let line = lines.at(0); line !== undefined; line = lines.at(at)) {
    readLine(state, line, at);
    discovery.take(line);
    starved.take(line);
    at += 1;
    lines.dropBefore(at);
  }
  const last = state.open;
  const { during } = state;
  const stoppedIn = last === null ? null : stoppedInOf(last, during, state.lastCase);
  settleAfterCase(state, 'after');
  const reported = reportedRun(state.suites, reports);
  const unloadable = (discovery.result()?.errors ?? []).map(
    (error) => `${error.path}${error.line === null ? '' : `:${String(error.line)}`}: ${error.message}`,
  );
  return {
    lineCount: at,
    errorsDropped: state.errorsDropped,
    declaredErrors: state.declaredErrors,
    suites: state.suites,
    errors: state.errors,
    leaks: state.leaks,
    starved: starved.result(),
    executed: reported.executed,
    unloadable,
    stoppedIn,
    running: last === null ? null : { suite: last.path, during },
    leftOut: state.leftOut,
    engineVersion: state.engineVersion,
    started: state.started,
    reusedCompiledSeconds: state.reusedCompiledSeconds,
    orphansLeft: state.orphansLeft,
    mismatched: reported.mismatched,
    unrunnable: reported.unrunnable,
    skipped: reported.skipped,
    judged: {
      printed: state.undeclared,
      neverPrinted: state.declared.neverPrinted(state.suites, state.suites.keys()),
    },
  };
}

interface SkipKinds {
  readonly mismatched: SkippedRow[];
  readonly unrunnable: SkippedRow[];
  readonly skipped: SkippedRow[];
}

/** Puts what [param reports] hold into [param suites] and answers the skipped cases by kind and how many ran. A run with no report leaves the suites as the console began them. */
function reportedRun(
  suites: Map<string, SuitePrinted>,
  reports: readonly TestReport[] | undefined,
): Pick<RunPrinted, 'executed' | 'mismatched' | 'unrunnable' | 'skipped'> {
  const kinds: SkipKinds = {
    mismatched: [],
    unrunnable: [],
    skipped: [],
  };
  if (reports === undefined || reports.length === 0) {
    return { executed: null, ...kinds };
  }
  let executed = 0;
  for (const report of reports) {
    for (const suite of report.suites) {
      executed += heldFrom(suites, suite);
    }
    for (const row of skippedInReport(report)) {
      sortedSkip(kinds, row);
    }
  }
  return { executed, ...kinds };
}

/** Puts [param suite]'s cases and verdict into [param suites], and counts the cases that were not skipped. */
function heldFrom(suites: Map<string, SuitePrinted>, suite: TestReport['suites'][number]): number {
  const path = suite.path ?? suite.name;
  const held = suites.get(path) ?? { path, cases: [], closed: null, printedClosing: false, setUp: null };
  suites.set(path, held);
  for (const entry of suite.cases) {
    held.cases.push({
      name: entry.name,
      func: funcOf(entry.name),
      row: rowOf(entry.name),
      verdict: verdictOf(entry.status),
      seconds: entry.time,
      message: entry.message,
    });
  }
  const failing = suite.failures + suite.errors + suite.hookFailures + suite.hookErrors;
  held.closed = { verdict: failing > 0 ? 'FAILED' : 'PASSED', seconds: suite.time };
  return suite.cases.filter((entry) => entry.status !== 'skipped').length;
}

function verdictOf(status: string): string {
  return status === 'passed' ? 'PASSED' : status === 'skipped' ? 'SKIPPED' : 'FAILED';
}

function sortedSkip(kinds: SkipKinds, row: SkippedRow): void {
  const list = MISMATCHED_ROW.test(row.reason)
    ? kinds.mismatched
    : UNRUNNABLE_CASE.test(row.reason)
      ? kinds.unrunnable
      : kinds.skipped;
  list.push(row);
}

interface HeldError {
  readonly text: string;
  readonly at: number;
  readonly warning: boolean;
  readonly script: boolean;
}

const BLANKS_JOINED = 1024;

/**
 * The {@link STARVED} lines in what was printed, read a line at a time. Each pattern spans an error
 * line, the blank lines after it and the `at:` line after those, so only those are held.
 */
class StarvedRead {
  private readonly found: string[][] = STARVED.map(() => []);
  /** The last line that was not blank. */
  private before: string | null = null;
  /** The blank lines since, each run of {@link BLANKS_JOINED} joined into one text so a line costs its characters. */
  private blanks: string[] = [];
  /** The blank lines since the last run was joined. */
  private loose: string[] = [];

  take(line: string): void {
    if (line.trim() === '') {
      if (this.before !== null) {
        this.loose.push(line);
        if (this.loose.length >= BLANKS_JOINED) {
          this.blanks.push(this.loose.join('\n'));
          this.loose = [];
        }
      }
      return;
    }
    if (this.before !== null) {
      const spanned = [this.before, ...this.blanks, ...this.loose, line].join('\n');
      for (const [which, pattern] of STARVED.entries()) {
        for (const match of spanned.matchAll(pattern)) {
          this.found[which]?.push(owned(match[0]));
        }
      }
    }
    this.before = line;
    this.blanks = [];
    this.loose = [];
  }

  result(): string[] {
    return this.found.flat();
  }
}

function errorKept(state: RunState): boolean {
  return state.errors.length + state.afterCase.length < state.errorsKept;
}

/**
 * Judges [param error], whose suite and case are known, against what its suite declares, and keeps
 * it while fewer than the most errors are kept, or while fewer than that many undeclared ones are
 * when no suite declared it. Each one not kept is counted.
 */
function errorRead(state: RunState, error: PrintedError, kept = errorKept(state)): void {
  const declared = state.declared.settles(error);
  if (declared && !error.warning) {
    state.declaredErrors += 1;
  }
  // One no suite declared fails the run wherever it came, so those are kept to a bound of their own.
  if (!kept && (declared || state.undeclared.length >= state.errorsKept)) {
    state.errorsDropped += 1;
    return;
  }
  state.errors.push(error);
  if (!declared) {
    state.undeclared.push(error);
  }
}

/** Holds [param error], printed after a verdict, until its case is known. Past the most kept it is held by text and count, and only when the open suite declares that text. */
function errorHeld(state: RunState, error: HeldError): void {
  if (errorKept(state)) {
    state.afterCase.push(error);
    return;
  }
  const suite = state.open?.path ?? '';
  if (!state.declared.mayDeclare(suite, error.warning, error.text)) {
    if (state.undeclared.length + state.afterCase.length < state.errorsKept) {
      state.afterCase.push(error);
    } else {
      state.errorsDropped += 1;
    }
    return;
  }
  const key = JSON.stringify([error.warning, error.script, error.text]);
  const held = state.heldDropped.get(key);
  if (held === undefined) {
    state.heldDropped.set(key, { error, times: 1 });
  } else {
    held.times += 1;
  }
}

interface RunState {
  /** The lines, of which only the one being read and those after it are looked at. */
  readonly lines: { at(index: number): string | undefined };
  readonly errorsKept: number;
  /** How many errors were not kept for that. */
  errorsDropped: number;
  /** How many errors, not warnings, the suites declared and printed, of every line. */
  declaredErrors: number;
  readonly declared: DeclaredErrors;
  readonly undeclared: PrintedError[];
  readonly heldDropped: Map<string, { readonly error: HeldError; times: number }>;
  readonly suites: Map<string, SuitePrinted>;
  readonly errors: PrintedError[];
  readonly leaks: string[];
  readonly leftOut: Map<string, (number | null)[]>;
  readonly orphansLeft: OrphansLeft[];
  open: SuitePrinted | null;
  during: string | null;
  afterCase: HeldError[];
  lastCase: string | null;
  engineVersion: string | null;
  started: EngineStart | null;
  reusedCompiledSeconds: number | null;
}

type LineReader = (state: RunState, line: string, at: number) => boolean;

/** Gives the errors held since the last verdict to [param owner]. */
function settleAfterCase(state: RunState, owner: string): void {
  const suite = state.open?.path ?? null;
  const held = state.afterCase;
  state.afterCase = [];
  for (const error of held) {
    errorRead(state, { ...error, suite, during: owner }, true);
  }
  for (const { error, times } of state.heldDropped.values()) {
    for (let copy = 0; copy < times; copy += 1) {
      errorRead(state, { ...error, suite, during: owner }, false);
    }
  }
  state.heldDropped.clear();
}

function stoppedInOf(last: SuitePrinted, during: string | null, lastCase: string | null): string {
  if (during === null) {
    return `${last.path}, after ${lastCase ?? 'its cases'}`;
  }
  return during === 'before' ? `${last.path}, in before` : `${last.path} > ${during}`;
}

const readBanner: LineReader = (state, line) => {
  const banner: RegExpExecArray | null = state.engineVersion === null ? BANNER.exec(line) : null;
  if (banner === null) {
    return false;
  }
  state.engineVersion = banner[1] ?? null;
  return true;
};

const readOrphansLeft: LineReader = (state, line) => {
  const orphaned = orphansLeftOn(line);
  if (orphaned === null) {
    return false;
  }
  state.orphansLeft.push(orphaned);
  return true;
};

const readStartTiming: LineReader = (state, line) => {
  const startTimed = STARTED_TIMING.exec(line);
  if (startTimed === null) {
    return false;
  }
  state.started = { seconds: Number(startTimed[1]) / 1000, compiledSeconds: Number(startTimed[2]) / 1000 };
  return true;
};

const readReusedTiming: LineReader = (state, line) => {
  const reused = REUSED_TIMING.exec(line);
  if (reused === null) {
    return false;
  }
  state.reusedCompiledSeconds = Number(reused[1]) / 1000;
  return true;
};

const readSetUpTiming: LineReader = (state, line) => {
  const setUpTimed = SET_UP_TIMING.exec(line);
  if (setUpTimed === null) {
    return false;
  }
  const timed = state.suites.get(setUpTimed[1] ?? '');
  if (timed !== undefined) {
    timed.setUp = {
      loadSeconds: Number(setUpTimed[2]) / 1000,
      beforeSeconds: Number(setUpTimed[3]) / 1000,
    };
  }
  return true;
};

const readLeftOut: LineReader = (state, line) => {
  const left = LEFT_OUT.exec(line);
  if (left === null) {
    return false;
  }
  const key = `${left[1] ?? ''} > ${left[2] ?? ''}`;
  const row = Number(left[3]);
  state.leftOut.set(key, [...(state.leftOut.get(key) ?? []), row < 0 ? null : row]);
  return true;
};

const readSuiteOpened: LineReader = (state, line) => {
  const opened = suiteOpenedBy(line);
  if (opened === null) {
    return false;
  }
  settleAfterCase(state, 'after');
  const open = state.suites.get(opened) ?? {
    path: opened,
    cases: [],
    closed: null,
    printedClosing: false,
    setUp: null,
  };
  state.suites.set(open.path, open);
  state.open = open;
  state.during = 'before';
  state.lastCase = null;
  return true;
};

// Only where each case began and ended is read, which says whose an error is: a case's outcome is
// the report's.
const readCase: LineReader = (state, line) => {
  const caseLine = caseLineOf(line);
  const { open } = state;
  if (caseLine === null || open === null) {
    return false;
  }
  const { name } = caseLine;
  if (caseLine.verdict === 'STARTED') {
    settleAfterCase(state, state.lastCase ?? 'before');
    state.during = name;
    return true;
  }
  state.lastCase = name;
  state.during = null;
  return true;
};

const readStatistics: LineReader = (state, line) => {
  const statistics = STATISTICS.exec(line);
  const { open } = state;
  if (statistics === null || open === null) {
    return false;
  }
  settleAfterCase(state, 'after');
  open.printedClosing = true;
  state.open = null;
  state.during = null;
  state.lastCase = null;
  return true;
};

const readExitLeak: LineReader = (state, line) => {
  if (!EXIT_LEAK_LINE.test(line)) {
    return false;
  }
  state.leaks.push(line.trim());
  return true;
};

const readOrphansReported: LineReader = (_state, line) => ORPHANS_REPORTED.test(line);

const readDriverFallback: LineReader = (state, line) => {
  if (!DRIVER_FALLBACK.test(line)) {
    return false;
  }
  if (state.suites.size === 0) {
    state.errors.length = 0;
    state.undeclared.length = 0;
    state.errorsDropped = 0;
  }
  return true;
};

const readEngineError: LineReader = (state, line, at) => {
  const error = ERROR_LINE.exec(line);
  // Outside every suite, a warning is the project's own unless the engine's platform layer or a rendering driver raised it, which is about the machine.
  const warned =
    error === null && !(state.open === null && MACHINE_WARNED.test(state.lines.at(at + 1) ?? ''))
      ? WARNING_LINE.exec(line)
      : null;
  const found = error ?? warned;
  if (found === null) {
    return false;
  }
  const text = (found[1] ?? '').trimEnd();
  const warning = error === null;
  const script = /^\s*SCRIPT /.test(line);
  if (state.open === null) {
    errorRead(state, { text, at, suite: null, during: null, warning, script });
  } else if (state.during === null) {
    errorHeld(state, { text, at, warning, script });
  } else {
    errorRead(state, { text, at, suite: state.open.path, during: state.during, warning, script });
  }
  return true;
};

// In the order a line is tried: the first reader that takes it ends the line.
const LINE_READERS: readonly LineReader[] = [
  readBanner,
  readOrphansLeft,
  readStartTiming,
  readReusedTiming,
  readSetUpTiming,
  readLeftOut,
  readSuiteOpened,
  readCase,
  readStatistics,
  readExitLeak,
  readOrphansReported,
  readDriverFallback,
  readEngineError,
];

function readLine(state: RunState, line: string, at: number): void {
  for (const read of LINE_READERS) {
    if (read(state, line, at)) {
      return;
    }
  }
}

// What Godot prints before an error raised while it was printing another. It writes the pair
// straight to stderr, past every logger, so a log the engine writes with --log-file never has them.
const NESTED_ERROR = 'While attempting to print an error, another error was printed:';

/**
 * What the engine printed into the log at [param path], read a line at a time so a log of any size
 * is judged as its text would be, keeping at most {@link ERRORS_KEPT} errors. A missing log is an
 * empty run. [param nested] is added as {@link withNestedErrors} adds it.
 */
export function readEngineLog(
  path: string,
  nested: readonly string[],
  expected: Expected,
  chunkBytes?: number,
  reports?: readonly TestReport[],
): LogRead {
  const read = readRunLines(
    existsSync(path) ? eachLogLine(path, chunkBytes) : [''],
    ERRORS_KEPT,
    expected,
    reports,
  );
  const added = nested.map((text) => ({
    text,
    at: read.lineCount,
    suite: null,
    during: null,
    warning: false,
  }));
  return added.length === 0
    ? read
    : {
        ...read,
        errors: [...read.errors, ...added],
        judged: { ...read.judged, printed: [...read.judged.printed, ...added] },
      };
}

/**
 * The error Godot raised while printing another, when [param entry] of the piped streams says one
 * follows and [param next], the entry after it, is that error. Null otherwise.
 */
export function nestedError(entry: LogEntry, next: LogEntry | undefined): string | null {
  return entry.severity === 'info' && entry.text.trim() === NESTED_ERROR && next?.severity === 'error'
    ? next.text
    : null;
}

const SUITE_MARK = Buffer.from('Run Test Suite:');

const CARRY_MOST = 64 * 1024;

/**
 * Where each suite's lines begin in what an engine prints, read a chunk at a time, so what each suite
 * printed is counted without holding what came before it. Every suite is judged against the limit
 * as it ends and the running one as each chunk arrives, so a suite past it is found whatever follows.
 */
export class SuiteCuts {
  /** The suite printing now, or null before the first. */
  suite: string | null = null;
  taken = 0;
  /** The first suite found to have printed past the limit, null for the lines before the first suite. */
  past: { readonly suite: string | null } | null = null;
  private opened = 0;
  private elsewhere = 0;
  /** The unfinished last line, or null for one too long to keep. */
  private carry: Buffer | null = Buffer.alloc(0);

  private readonly limit: number;

  constructor(limit = Number.POSITIVE_INFINITY) {
    this.limit = limit;
  }

  get printed(): number {
    return this.taken - this.opened + this.elsewhere;
  }

  add(bytes: number): void {
    this.elsewhere += bytes;
    this.judge();
  }

  /** Notes the running suite as past the limit if it is, unless one already was. */
  private judge(): void {
    if (this.past === null && this.printed > this.limit) {
      this.past = { suite: this.suite };
    }
  }

  take(chunk: Buffer): void {
    this.readCuts(chunk);
    this.judge();
  }

  private readCuts(chunk: Buffer): void {
    const kept = this.carry ?? Buffer.alloc(0);
    const joined = kept.length === 0 ? chunk : Buffer.concat([kept, chunk]);
    const base = this.taken - kept.length;
    this.taken += chunk.length;
    let from = 0;
    if (this.carry === null) {
      // The rest of a line too long to keep, which is no suite's line.
      const newline = joined.indexOf(0x0a);
      if (newline < 0) {
        return;
      }
      from = newline + 1;
    }
    for (let found = joined.indexOf(SUITE_MARK, from); found >= 0; found = joined.indexOf(SUITE_MARK, from)) {
      const start = Math.max(from, joined.lastIndexOf(0x0a, found) + 1);
      const end = joined.indexOf(0x0a, found);
      if (end < 0) {
        break;
      }
      // A line too long to keep is left out however it arrived, so the cuts never hang on the chunks.
      const path =
        end - start > CARRY_MOST
          ? null
          : suiteOpenedBy(stripVTControlCharacters(joined.toString('utf8', start, end)));
      if (path !== null) {
        this.opens(path, base + start);
      }
      from = end + 1;
    }
    const rest = joined.subarray(Math.max(from, joined.lastIndexOf(0x0a) + 1));
    this.carry = rest.length > CARRY_MOST ? null : Buffer.from(rest);
  }

  private opens(path: string, at: number): void {
    // The suite that ends here is judged on what it printed up to this line.
    if (this.past === null && at - this.opened + this.elsewhere > this.limit) {
      this.past = { suite: this.suite };
    }
    this.suite = owned(path);
    this.opened = at;
    this.elsewhere = 0;
  }

  takeFrom(path: string): void {
    let fd: number;
    try {
      fd = openSync(path, 'r');
    } catch {
      return;
    }
    try {
      for (const size = fstatSync(fd).size; this.taken < size; ) {
        const chunk = bytesAt(fd, this.taken, Math.min(TAKE_BYTES, size - this.taken));
        if (chunk.length === 0) {
          break;
        }
        this.take(chunk);
      }
    } finally {
      closeSync(fd);
    }
  }
}

const TAKE_BYTES = 1024 * 1024;

/**
 * [param printed] with the errors Godot raised while printing another, found in [param piped],
 * added. They belong to no suite and fail the run. gdUnit4's loggers raise them after a stack overflow.
 */
export function withNestedErrors(printed: RunPrinted, piped: readonly LogEntry[]): RunPrinted {
  const nested = piped.flatMap((entry, at) => {
    const text = nestedError(entry, piped[at + 1]);
    return text === null
      ? []
      : [{ text, at: printed.lines.length, suite: null, during: null, warning: false }];
  });
  return nested.length === 0 ? printed : { ...printed, errors: [...printed.errors, ...nested] };
}

type Declared = Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;

/**
 * The errors and the warnings each suite declares it prints: its `GDHARNESS_EXPECTED_ERRORS` and
 * `GDHARNESS_EXPECTED_WARNINGS` constants as the runner read them from the compiled suite.
 */
export interface Expected {
  readonly errors: Declared;
  readonly warnings: Declared;
}

export interface HandedSuite {
  readonly path: string;
  readonly cases: readonly string[];
  readonly rows?: Readonly<Record<string, RowShare>>;
}

export interface EngineAssignment {
  /**
   * Each suite, with the functions this engine is to run of it, and of a parameterised one dealt
   * over several engines the rows.
   */
  readonly suites: ReadonlyArray<HandedSuite>;
  readonly expected: Expected;
  /** The project's scripts the engine never frees once loaded, which its report at exit counts. */
  readonly selfTyped?: readonly SelfTypedExport[];
  /** The version the engine must say it is as it starts, as `--godot-version` gives it. */
  readonly godotVersion?: string | null;
  readonly failsOnPushErrors?: boolean;
}

/**
 * Why the version [param said] in an engine's banner is not [param wanted], or null when it is:
 * the same, or [param wanted] followed by more of it, so 4.7.2 holds for 4.7.2.stable.official.
 */
export function versionFault(said: string | null, wanted: string): string | null {
  if (said === null) {
    return `the engine printed no version as it started, so it cannot be told to be Godot ${wanted}`;
  }
  return said === wanted || said.startsWith(`${wanted}.`)
    ? null
    : `the engine that ran is Godot ${said}, not the ${wanted} --godot-version asks for`;
}

export function readExpected(file: string): Expected {
  // A part that is not the shape the runner writes reads as declaring nothing.
  const entriesOf = (value: unknown): [string, unknown][] => Object.entries(isRecord(value) ? value : {});
  const lists = (value: unknown): Readonly<Record<string, readonly string[]>> =>
    Object.fromEntries(
      entriesOf(value).flatMap(([name, listed]): [string, string[]][] =>
        isStringList(listed) ? [[name, listed]] : [],
      ),
    );
  const declared = (value: unknown): Declared =>
    Object.fromEntries(entriesOf(value).map(([suite, byFunction]) => [suite, lists(byFunction)]));
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const read: Record<string, unknown> = isRecord(parsed) ? parsed : {};
    return { errors: declared(read['errors']), warnings: declared(read['warnings']) };
  } catch {
    return { errors: {}, warnings: {} };
  }
}

export interface EngineEnd {
  readonly code: number | null;
  readonly signal: string | null;
  readonly ended: string | null;
  /** Set with [member ended] when the engine was ended for printing nothing too long. */
  readonly silent?: true;
  /**
   * The memory free as an engine that died on a Windows exception ended, which tells a machine
   * that ran out from a fault in the engine.
   */
  readonly freeBytes?: number;
  readonly crashedStarts?: number;
  readonly priority?: string;
  readonly peak?: EnginePeak;
}

/** The most private memory an engine was sampled holding, and the suite it was running then. */
export interface EnginePeak {
  readonly bytes: number;
  readonly suite: string | null;
}

export interface EngineVerdict {
  readonly passed: boolean;
  readonly faults: readonly string[];
  /** What the engine got wrong that is not counted against the run, one sentence each. */
  readonly notes: readonly string[];
  readonly passedSuites: readonly string[];
  readonly starved: boolean;
  /**
   * Whether a fault names no suite: the engine crashed, leaked at exit or printed an error outside
   * every suite. Any of its suites may be the cause, so none of them is kept as passed.
   */
  readonly unattributed: boolean;
  readonly shown: readonly string[];
}

/** Windows exit statuses an engine dies with. An unhandled exception becomes the exit code, a number from 0xC0000000 up, where Godot's own are small. */
const WINDOWS_STATUSES: ReadonlyMap<number, { name: string; meaning: string }> = new Map([
  [0xc0000005, { name: 'STATUS_ACCESS_VIOLATION', meaning: 'a crash on an access violation' }],
  [0xc0000017, { name: 'STATUS_NO_MEMORY', meaning: 'a crash with no memory left' }],
  [0xc000001d, { name: 'STATUS_ILLEGAL_INSTRUCTION', meaning: 'a crash on an illegal instruction' }],
  [0xc0000094, { name: 'STATUS_INTEGER_DIVIDE_BY_ZERO', meaning: 'a crash on an integer division by zero' }],
  [0xc00000fd, { name: 'STATUS_STACK_OVERFLOW', meaning: 'a crash on a stack overflow' }],
  [0xc000012d, { name: 'STATUS_COMMITMENT_LIMIT', meaning: 'a crash at the commit limit' }],
  [0xc0000135, { name: 'STATUS_DLL_NOT_FOUND', meaning: 'a start that failed on a missing library' }],
  [0xc000013a, { name: 'STATUS_CONTROL_C_EXIT', meaning: 'its console was closed or sent Ctrl+C' }],
  [0xc0000142, { name: 'STATUS_DLL_INIT_FAILED', meaning: 'a start that failed in a library it needs' }],
  [0xc0000374, { name: 'STATUS_HEAP_CORRUPTION', meaning: 'a crash on a corrupted heap' }],
  [
    0xc0000409,
    { name: 'STATUS_STACK_BUFFER_OVERRUN', meaning: 'a crash on a stack buffer overrun or a fast fail' },
  ],
  [
    0xc06d007e,
    {
      name: 'a module that could not be found (VcppException)',
      meaning: 'a start that failed on a missing module',
    },
  ],
  [
    0xc06d007f,
    {
      name: 'a procedure that could not be found (VcppException)',
      meaning: 'a start that failed on a missing procedure',
    },
  ],
]);

/** What Windows' exit status [param code] means, or undefined when it is none the engine is known to die with. */
export function windowsStatusOf(code: number): { name: string; meaning: string } | undefined {
  return WINDOWS_STATUSES.get(code >>> 0);
}
const MEMORY_EXITS = new Set([0xc0000017, 0xc000012d]);

/**
 * The codes gdUnit4's command-line runner quits with. Without its meaning, the 100 a run with a
 * failing case ends on reads as the engine having crashed beside the failure.
 */
const GDUNIT_FAILED = 100;
const GDUNIT_ORPHANS = 101;
const GDUNIT_EXITS: ReadonlyMap<number, string> = new Map([
  [GDUNIT_FAILED, "gdUnit4's code for a case that failed or errored"],
  [GDUNIT_ORPHANS, "gdUnit4's code for orphan nodes left behind"],
  [103, "gdUnit4's code for a suite that cannot run headless"],
  [104, "gdUnit4's code for a Godot version it does not support"],
  [105, "gdUnit4's code for scripts that did not compile"],
]);

/**
 * The codes the engine itself ends with: 1 for a failure, 255 for one at start. Any other small code
 * an engine running suites exits with was asked for by something it ran, and an engine that ended
 * on 5 at the start of a suite, with nothing said of it, was taken for a crash.
 */
const GODOT_EXITS = new Set([1, 255]);

export function exitNamed(code: number): string {
  const unsigned = code >>> 0;
  const status = windowsStatusOf(code)?.name;
  if (status !== undefined) {
    return `0x${unsigned.toString(16).toUpperCase()} (${status})`;
  }
  const gdunit = GDUNIT_EXITS.get(code);
  if (gdunit !== undefined) {
    return `${String(code)} (${gdunit})`;
  }
  if (code > 0 && code < 256 && !GODOT_EXITS.has(code)) {
    return `${String(code)} (a code neither Godot nor gdUnit4 ends with, so most likely a quit(${String(code)}) in the project's code the engine ran)`;
  }
  return String(code);
}

/**
 * What is wrong with the cases dealt by rows, judged over every engine that held one: each row
 * printed by exactly one engine, from 0 to the last found, or kept as passed by an earlier run (`kept`, by `suite > case`). Not judged in each engine, since one dealt
 * rows the case has lost rightly runs none, and only once every engine closed its suite.
 */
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

/**
 * How many rows each case dealt by rows has now, read from an engine that closed its suite, where
 * every row was either run or printed as left out. A case that ran whole is not parameterised now.
 */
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
  // The engines that ran each row, not the lines saying so: a row gdUnit4 tries again prints a
  // line for each try in the one engine.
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
  // A row past the last one run is known only from an engine that found it and left it out.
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
  // Rows an earlier run kept are left out of every engine, and count as run once.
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

const CRASH_BUILD = /^Engine version: .*\(([0-9a-f]{40})\)$/;

/**
 * Printed by the engine only as it reports its call queue overflowing (`CallQueue::statistics`),
 * so a log holding it is one whose queue overflowed. The overflow's own line goes to stderr just
 * before the report and is lost when the report crashes.
 */
const QUEUE_OVERFLOW_LINE = 'Object was deleted while awaiting a callback.';

/**
 * The frames an official build's crash handler prints when it crashes in that report, by the
 * build's commit: `CallQueue::push_callablep` calling `statistics`, which reads messages the
 * running flush has already destroyed. Measured on 4.7.2's Windows build. Another build moves them.
 */
const QUEUE_OVERFLOW_FRAMES: ReadonlyMap<string, readonly string[]> = new Map([
  ['ed1daf0bf001b61586d9930840f2f1394092c079', ['main+3e1082a', 'main+3e0f4aa']],
]);

interface CrashReported {
  /** Whether the handler printed its report, as against only the overflow's line. */
  readonly reported: boolean;
  readonly signal: string | undefined;
  readonly overflowed: boolean;
}

function crashIn(lines: readonly string[]): CrashReported | null {
  const trimmed = lines.map((line) => line.trim());
  const at = trimmed.findIndex((line) => CRASH_HEADER.test(line));
  const said = trimmed.some((line) => line.includes(QUEUE_OVERFLOW_LINE));
  if (at === -1) {
    return said ? { reported: false, signal: undefined, overflowed: true } : null;
  }
  const report = trimmed.slice(at);
  const build = report.map((line) => CRASH_BUILD.exec(line)?.[1]).find((commit) => commit !== undefined);
  const frames = build === undefined ? undefined : QUEUE_OVERFLOW_FRAMES.get(build);
  const framed = frames?.every((frame) => report.some((line) => line.includes(`(${frame})`))) === true;
  return { reported: true, signal: CRASH_HEADER.exec(trimmed[at] ?? '')?.[1], overflowed: said || framed };
}

function crashSaid(crashed: CrashReported, during: string): string {
  const signal = crashed.signal === undefined ? '' : `, its crash handler reporting signal ${crashed.signal}`;
  return `the engine crashed${during}${signal}`;
}

function whileRunning(running: RunPrinted['running']): string {
  if (running === null) {
    return '';
  }
  return running.during === null ? ` in ${running.suite}` : ` while ${running.suite} > ${running.during} ran`;
}

const TAIL = 60;
const MOST_NAMED = 8;

export function named(items: readonly string[]): string {
  const shown = items.slice(0, MOST_NAMED).join(', ');
  return items.length > MOST_NAMED ? `${shown} and ${String(items.length - MOST_NAMED)} more` : shown;
}

/**
 * What fails a run of the scripts [param found] names, each declaring cases gdUnit4 never runs
 * because it is no suite, one sentence a script.
 */
export function uncollectedSaid(
  found: readonly { readonly path: string; readonly cases: readonly string[] }[],
): string[] {
  return found.map(({ path, cases }) => {
    const one = cases.length === 1;
    return `${path} declares ${named(cases)} and does not extend GdUnitTestSuite, directly or through what it extends, so gdUnit4 never runs ${one ? 'it' : 'them'}: extend GdUnitTestSuite, or take the test_ prefix off ${one ? 'a function that is' : 'functions that are'} no case`;
  });
}

/**
 * Whether an engine's end says nothing against the suites it never reached: a crash or an end for
 * silence. Not running out of memory, a limit of the run's own, or an exit a suite's code asked for.
 */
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

/** The suites of [param handed] an engine that crashed or was ended for silence never started, which another engine can run. */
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

/**
 * [param printed] judged as [method judgeEngine] does, once [param giveBack] has taken the suites the
 * engine never reached, which it answers with those it took. They are judged where they run next.
 */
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

/**
 * [param printed] judged against what the engine was handed and how it ended. Every condition is
 * checked whatever the exit code says, since each has passed a run the others missed.
 */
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
  // Failing the suite, as the run it fails is: recorded as passed, a suite leaving orphans was
  // skipped by the next run that skips what passed, which then passed.
  for (const left of printed.orphansLeft) {
    failSuite(judging, left.suite, orphansLeftSaid(left));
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

/** How many cases [param printed] says ran: those its report holds that gdUnit4 did not skip. */
export function casesRan(printed: Pick<RunPrinted, 'suites'>): number {
  return [...printed.suites.values()].reduce(
    (sum, suite) => sum + suite.cases.filter((ran) => ran.verdict !== 'SKIPPED').length,
    0,
  );
}

/** The fault for a case or row skipped with `do_skip`, which never ran. */
function skippedFault(row: SkippedRow): string {
  return `${row.suite} > ${row.name} never ran: gdUnit4 skipped it, saying "${row.reason}"`;
}

interface Judging {
  readonly faults: string[];
  /** The suites a fault names, which are not kept as passed. */
  readonly failing: Set<string>;
  readonly shownAt: Set<number>;
  unattributed: number;
}

function failSuite(judging: Judging, path: string, fault: string): void {
  judging.faults.push(fault);
  judging.failing.add(path);
}

function exitExplained(printed: RunPrinted, end: EngineEnd): boolean {
  // gdUnit4's 100 beside a case that failed says only what that case's own line says, and its 101
  // beside the orphans the runner named only what those say.
  if (end.code === GDUNIT_FAILED) {
    return [...printed.suites.values()].some((suite) => suite.cases.some((ran) => ran.verdict === 'FAILED'));
  }
  return end.code === GDUNIT_ORPHANS && printed.orphansLeft.length > 0;
}

function freeMemorySaid(end: EngineEnd): string {
  return end.freeBytes === undefined
    ? ''
    : `, with ${(end.freeBytes / 1024 ** 3).toFixed(1)} GB of memory free as it ended`;
}

function endingFaults(printed: RunPrinted, end: EngineEnd): string[] {
  const faults: string[] = [];
  // A crash is read from the report the engine's crash handler printed, since the code a crashed
  // engine exits with can reach this cut short: Bun on Windows tells only its low byte, so an
  // access violation read as an exit of 5 wherever no helper wrote the code whole.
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

function endedOutOfMemory(end: EngineEnd): boolean {
  return end.code !== null && MEMORY_EXITS.has(end.code >>> 0);
}

/** The faults of a run that printed nothing, loaded nothing, was the wrong engine or never summed up. */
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

/** Why the run's closing summary is a fault, or undefined when it is not one. */
function summaryFault(
  printed: RunPrinted,
  handed: EngineAssignment,
  rowsGone: ReadonlySet<string>,
): string | undefined {
  const nothingLeft = handed.suites.length > 0 && rowsGone.size === handed.suites.length;
  if (nothingLeft || (printed.executed !== null && printed.executed !== 0)) {
    return undefined;
  }
  // Every case that did not execute is listed as skipped, which already says why nothing ran.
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

/**
 * The suites handed to an engine that was dealt only rows a case has lost since its times were kept.
 * It finds every row it holds left out and runs nothing, so gdUnit4 opens no suite and sums up
 * nothing. Whether each row the case has now ran once is judged over all the engines, by rowsAcross.
 */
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
  // A case dealt by its rows can rightly run none here, when it has fewer rows than last time.
  // Whether every row ran once is judged over all the engines, by rowsAcross.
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

/**
 * What fails a suite [param printed] holds nothing of, or holds with no report of it: that it never
 * started, never finished, or finished with no report written. Undefined for a suite with a report.
 */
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
  // The cases can all pass while the suite does not: a failing assertion in before or after.
  if (suite.cases.every((ran) => ran.verdict !== 'FAILED')) {
    judging.faults.push(`${path} reported ${suite.closed.verdict} with every case passing, so a hook failed`);
  }
  judging.failing.add(path);
}

function strayRows(suite: SuitePrinted, func: string, share: RowShare): string[] {
  return suite.cases
    .filter((ran) => ran.func === func && !rowRuns(share, ran.row))
    .map((ran) => (ran.row === null ? 'the case whole' : `row ${String(ran.row)}`));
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
  // No loop over the handed suites reads a suite the engine ran without being handed it, so a case
  // failing in one explained gdUnit4's exit and the run passed.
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

/** What the engine reported holding as it exited, one fault a report, unless its walk stopped part way. */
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
    // A verbose engine still ends its count of objects by advising --verbose, beside the names.
    const quoted = held === undefined ? leak : leak.replace(/\s*\(run with `?--verbose`? for details\)/, '');
    return `the engine exited holding what it should have freed: ${[quoted, ...after].join(' ')}`;
  });
}

/** What the engine got wrong that is not counted against the run. */
function engineNotes(printed: RunPrinted, handed: EngineAssignment, end: EngineEnd): string[] {
  const notes: string[] = [];
  const crashedStarts = end.crashedStarts ?? 0;
  if (crashedStarts > 0) {
    notes.push(
      `It died as it started ${crashedStarts === 1 ? 'once' : `${String(crashedStarts)} times`}, before printing past its banner, and was started again.`,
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

/**
 * What is wrong with the engine that compiled every script of the run together, by what it printed
 * and how it ended: none when it compiled them all and printed no error or warning.
 */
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
  // A walk the engine stopped part way reports as leaked what it never reached, as judgeEngine notes.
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

/**
 * Why the way the engine's process ended is a fault, or undefined when it is not one. [param explained]
 * is whether gdUnit4's own exit code is already said by a case or the orphans, and [param during] and
 * [param free] close the sentence.
 */
function endFault(
  crashed: CrashReported | null,
  end: EngineEnd,
  explained: boolean,
  during: string,
  free: string,
): string | undefined {
  if (end.ended !== null) {
    return end.ended;
  }
  if (crashed?.reported === true) {
    return `${crashSaid(crashed, during)}${free}`;
  }
  if (end.code === 0 || explained) {
    return undefined;
  }
  return end.code === null
    ? `the engine was ended by ${end.signal ?? 'a signal'}${free}`
    : `the engine exited ${exitNamed(end.code)}${free}`;
}

/**
 * The lines at [param picked], with a gap marked where lines are left out, or the run's last lines
 * when it was [param cutShort] and nothing picked says why.
 */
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

/** What to do about an error, or a [param warning], printed during [param during] that its suite did not declare. */
export function declaringAdvice(during: string, warning = false): string {
  return `If the suite prints it on purpose, list its text under "${funcOf(during)}" in the suite's ${warning ? 'GDHARNESS_EXPECTED_WARNINGS' : 'GDHARNESS_EXPECTED_ERRORS'}`;
}

/**
 * The cases gdUnit4 failed while the engine printed a non-script error or warning, as `suite > case`.
 * With `report/godot/push_error` on, each fails its case even when declared.
 */
export function failedOnPushErrors(printed: Pick<RunPrinted, 'suites' | 'errors'>): string[] {
  const failed = new Set<string>();
  for (const suite of printed.suites.values()) {
    for (const ran of suite.cases) {
      if (ran.verdict === 'FAILED') {
        failed.add(`${suite.path} > ${ran.name}`);
      }
    }
  }
  return [
    ...new Set(
      printed.errors
        .filter((error) => error.script !== true && error.suite !== null && error.during !== null)
        .map((error) => `${error.suite ?? ''} > ${error.during ?? ''}`)
        .filter((ran) => failed.has(ran)),
    ),
  ];
}

export function pushErrorsFailedSentence(cases: readonly string[]): string | undefined {
  if (cases.length === 0) {
    return undefined;
  }
  return (
    "The project turns on gdUnit4's report/godot/push_error, so gdUnit4 fails a case on every error " +
    `and warning the engine prints while it runs, declared or not, which failed ` +
    `${cases.length === 1 ? 'this case' : 'these cases'}: ${named(cases)}. A case that prints one on purpose ` +
    'does it inside assert_error(...).is_push_error(...) or is_push_warning(...), which gdUnit4 passes, ' +
    'and declares it for gdharness all the same.'
  );
}

interface MissingError {
  readonly suite: string;
  readonly during: string;
  readonly text: string;
  readonly warning: boolean;
}

/**
 * The errors and warnings printed that no suite declared, and the declared ones not printed, for the
 * suites at [param paths]. A case declares a text once per print, per row for a parameterised case,
 * and errors and warnings do not accept each other's texts.
 */
export function unexpectedErrors(
  printed: Pick<RunPrinted, 'suites' | 'errors'>,
  expected: Expected,
  paths: readonly string[],
): ErrorsJudged {
  const judged = new Set(paths.filter((path) => printed.suites.has(path)));
  const declared = new DeclaredErrors(expected, judged);
  return {
    printed: printed.errors.filter((error) => !declared.settles(error)),
    neverPrinted: declared.neverPrinted(printed.suites, judged),
  };
}

/** The errors no suite declared, and the declared ones a case that ran to its end did not print. */
export interface ErrorsJudged {
  readonly printed: PrintedError[];
  readonly neverPrinted: MissingError[];
}

function owedKey(path: string, during: string, warning: boolean): string {
  return `${path}\n${during}\n${String(warning)}`;
}

function declaredTexts(expected: Expected, path: string, during: string, warning: boolean): string[] {
  const texts: unknown = (warning ? expected.warnings : expected.errors)[path]?.[funcOf(during)];
  return Array.isArray(texts) ? texts.map(String) : [];
}

/**
 * What the suites declare, each text taken off once by every line that settles it, in print order.
 * A case or hook owes its own texts. One the engine ended in owes nothing yet unprinted, since the
 * ending is the fault, so only cases and hooks that ran to their end are owed.
 */
class DeclaredErrors {
  private readonly owed = new Map<string, string[]>();
  private readonly anyCase = new Map<string, ReadonlySet<string>>();
  private readonly expected: Expected;
  private readonly judged: ReadonlySet<string> | null;

  /** [param judged] are the suites judged, or null for every suite. */
  constructor(expected: Expected, judged: ReadonlySet<string> | null) {
    this.expected = expected;
    this.judged = judged;
  }

  settles(error: Pick<PrintedError, 'suite' | 'during' | 'warning' | 'text'>): boolean {
    const { suite, during, warning, text } = error;
    if (suite === null || during === null || (this.judged !== null && !this.judged.has(suite))) {
      return false;
    }
    const key = owedKey(suite, during, warning);
    let texts = this.owed.get(key);
    if (texts === undefined) {
      texts = declaredTexts(this.expected, suite, during, warning);
      this.owed.set(key, texts);
    }
    const index = texts.indexOf(text);
    if (index < 0) {
      return false;
    }
    texts.splice(index, 1);
    return true;
  }

  mayDeclare(path: string, warning: boolean, text: string): boolean {
    const key = `${path}\n${String(warning)}`;
    let texts = this.anyCase.get(key);
    if (texts === undefined) {
      const declared = (warning ? this.expected.warnings : this.expected.errors)[path] ?? {};
      texts = new Set(
        Object.values(declared).flatMap((one: unknown) => (Array.isArray(one) ? one.map(String) : [])),
      );
      this.anyCase.set(key, texts);
    }
    return texts.has(text);
  }

  /**
   * The declared texts still owed by the cases and hooks of the suites at [param paths] that ran
   * to their end, by suite, then errors before warnings, then the order the cases ran in.
   */
  neverPrinted(suites: RunPrinted['suites'], paths: Iterable<string>): MissingError[] {
    const missing: MissingError[] = [];
    for (const path of new Set(paths)) {
      const suite = suites.get(path);
      if (suite === undefined) {
        continue;
      }
      const ranHooks = suite.closed === null ? ['before'] : ['before', 'after'];
      const finished = new Set([...ranHooks, ...suite.cases.map((ran) => ran.name)]);
      for (const warning of [false, true]) {
        for (const during of finished) {
          const texts =
            this.owed.get(owedKey(path, during, warning)) ??
            declaredTexts(this.expected, path, during, warning);
          missing.push(...texts.map((text) => ({ suite: path, during, text, warning })));
        }
      }
    }
    return missing;
  }
}
