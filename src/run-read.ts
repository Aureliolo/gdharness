import { existsSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import { DeclaredErrors, type ErrorsJudged, type Expected } from './declared-errors.js';
import { EXIT_LEAK } from './engine-leaks.js';
import { caseLineOf, GDUNIT_TIME, type LogEntry, suiteOpenedBy } from './game-log.js';
import { DiscoveryRead, type OrphansLeft, orphansLeftOn } from './gdunit-console.js';
import { skippedInReport, type TestReport } from './junit.js';
import { eachLogLine, owned } from './log-read.js';
import {
  type EngineStart,
  funcOf,
  type PrintedError,
  type RunPrinted,
  rowOf,
  type SkippedRow,
  type SuitePrinted,
} from './run-printed.js';

const STARTED_TIMING =
  /^gdharness timing: started (\d+) ms, compiled together (\d+) ms, autoloads up (\d+) ms, tests found (\d+) ms, session hooks (\d+) ms, runner made (\d+) ms, first frame (\d+) ms, runner set up (\d+) ms, session began (\d+) ms\s*$/;

const REUSED_TIMING = /^gdharness timing: reused engine, compiled together (\d+) ms\s*$/;

const SET_UP_TIMING = /^gdharness timing: (res:\/\/.+?\.gd) loaded (\d+) ms, before (\d+) ms\s*$/;

const STATISTICS = new RegExp(String.raw`^Statistics:.*\|\s*([A-Z]+)(?:\s+\(.*?\))?\s+(${GDUNIT_TIME})\s*$`);

const ERROR_LINE = /^\s*(?:SCRIPT |USER )?ERROR: (.*)$/;

const WARNING_LINE = /^\s*(?:SCRIPT |USER )?WARNING: (.*)$/;

const EXIT_LEAK_LINE = new RegExp(String.raw`^\s*(?:ERROR|WARNING): (?:\d+ )?(?:${EXIT_LEAK.source})`);

const MISMATCHED_ROW = /^\s*The test data set at index \(\d+\) does not match the expected test parameters/;

const UNRUNNABLE_CASE =
  /^(?:Unknown test case argument's \[.*\] found|Fuzzer argument '.+' must be declared before the test config argument\(s\) \[.*\])\.$/;

const BANNER = /^\s*Godot Engine v(\S+?)(?:\s+\([^)]*\))?(?:\s+-\s+\S+)?\s*$/;

const LEFT_OUT = /^gdharness left out (res:\/\/.+?\.gd) > ([^:\s]+):(-?\d+)\s*$/;

const DRIVER_FALLBACK = /^\s*WARNING: Your video card drivers .*, switching to /;

const MACHINE_WARNED = /^\s*at: .*\((?:\.\/)?(?:platform|drivers)\//;

const ORPHANS_REPORTED = /^\s*WARNING: Detected \d+ (?:possible )?orphan nodes\.\s*$/;

const STARVED = [
  /ERROR: Sandbox construction exception: (?:std::bad_alloc|bad allocation)\s*\n\s*at: [\w:]+ \([^)\n]*sandbox\.cpp:/g,
  /Parameter "mem(?:_new)?" is null\.?\s*\n\s*at: \w+ \((?:\.\/)?core\/(?:os\/memory\.cpp|templates\/cowdata\.h):/g,
  /ERROR: Failed decoding WebP image\.\s*\n\s*at: _webp_unpack/g,
];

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
  readonly errorsDropped: number;
};

export type LogRead = RunRead & {
  readonly judged: ErrorsJudged;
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

class StarvedRead {
  private readonly found: string[][] = STARVED.map(() => []);
  private before: string | null = null;
  private blanks: string[] = [];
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

function errorRead(state: RunState, error: PrintedError, kept = errorKept(state)): void {
  const declared = state.declared.settles(error);
  if (declared && !error.warning) {
    state.declaredErrors += 1;
  }
  if (!kept && (declared || state.undeclared.length >= state.errorsKept)) {
    state.errorsDropped += 1;
    return;
  }
  state.errors.push(error);
  if (!declared) {
    state.undeclared.push(error);
  }
}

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
  readonly lines: { at(index: number): string | undefined };
  readonly errorsKept: number;
  errorsDropped: number;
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
  state.started = {
    seconds: Number(startTimed[1]) / 1000,
    compiledSeconds: Number(startTimed[2]) / 1000,
    autoloadsSeconds: Number(startTimed[3]) / 1000,
    foundSeconds: Number(startTimed[4]) / 1000,
    hooksSeconds: Number(startTimed[5]) / 1000,
    madeSeconds: Number(startTimed[6]) / 1000,
    firstFrameSeconds: Number(startTimed[7]) / 1000,
    setUpSeconds: Number(startTimed[8]) / 1000,
    beganSeconds: Number(startTimed[9]) / 1000,
  };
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

// Godot writes the pair of errors straight to stderr, past every logger, so --log-file never has them.
const NESTED_ERROR = 'While attempting to print an error, another error was printed:';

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

export function nestedError(entry: LogEntry, next: LogEntry | undefined): string | null {
  return entry.severity === 'info' && entry.text.trim() === NESTED_ERROR && next?.severity === 'error'
    ? next.text
    : null;
}

export function withNestedErrors(printed: RunPrinted, piped: readonly LogEntry[]): RunPrinted {
  const nested = piped.flatMap((entry, at) => {
    const text = nestedError(entry, piped[at + 1]);
    return text === null
      ? []
      : [{ text, at: printed.lines.length, suite: null, during: null, warning: false }];
  });
  return nested.length === 0 ? printed : { ...printed, errors: [...printed.errors, ...nested] };
}
