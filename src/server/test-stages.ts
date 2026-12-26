import type { autoloadNotCompiled, scriptsAutoloaded } from '../autoload-failure.js';
import type { ErrorsJudged } from '../declared-errors.js';
import type { failedWithin } from '../failed-cases.js';
import type { foldedRepeats } from '../game-log.js';
import type { orphansPrinted, ScriptError, whyNoReport } from '../gdunit-console.js';
import type { SpawnedGame } from '../godot-process.js';
import type { HeadlessOutcome } from '../headless.js';
import type { HelperFiles } from '../helper-files.js';
import type { ignoredYetRan, leftOutNamed } from '../ignored-tests.js';
import type { TestReport } from '../junit.js';
import type { ProjectScripts, windowNeedsOf } from '../project-scripts.js';
import type { LogRead } from '../run-read.js';
import type { originsOf } from '../script-origins.js';
import type { selectTests } from '../test-selection.js';
import type { TestRunTally } from '../test-tally.js';
import type { OperationParams } from '../tool-args.js';
import type { Checked, EngineChoice } from './project-checks.js';
import type { scanWaitAnswer } from './scan-wait.js';

export type SpawnedTest = SpawnedGame & { readonly settled: Promise<void>; readonly stop: () => void };

export interface TestRan extends TestPrepared {
  run: SpawnedTest;
  tally: TestRunTally;
  timedOut: boolean;
  capped: string | null;
  silentForMs: number;
  saidAnything: boolean;
  autoloaded: ReturnType<typeof scriptsAutoloaded>;
  stopped: { for: { name: string; path: string } | null };
}

export interface TestReadOut extends TestRan {
  tookMs: number;
  tookMsBy: {
    classes: number;
    import: number;
    engine: number;
    engineStart?: number | undefined;
    engineCompile?: number | undefined;
  };
  casePrinted: LogRead;
  notCompiled: ReturnType<typeof autoloadNotCompiled>;
  report: TestReport | null;
  reportProblem: string | null;
}

export interface TestJudged extends TestReadOut {
  engineEntries: ReturnType<typeof foldedRepeats>;
  exitCode: SpawnedTest['exitCode'];
  uncaught: TestRunTally['uncaught'] | null;
  nothingRan: ReturnType<typeof whyNoReport> | null;
  hung: boolean;
  printedErrors: ScriptError[];
  declaring: Awaited<ReturnType<typeof originsOf>>;
  scriptErrors: ScriptError[];
  ranAs: string;
}

export interface TestWorded extends TestJudged {
  verdict: string;
  missingNote: string | undefined;
  savesNote: string | undefined;
  printedLines: { printed?: string[]; printedOmitted?: number };
}

export interface TestWithReport extends TestWorded {
  report: TestReport;
}

interface UndeclaredError {
  suite: string | undefined;
  case: string | undefined;
  text: string;
  warning: true | undefined;
  times: number | undefined;
}

interface DeclaredNotPrinted {
  suite: string;
  case: string;
  text: string;
  warning: boolean | undefined;
  printedInstead: string | undefined;
}

export interface TestErrorsJudged extends TestWithReport {
  failed: ReturnType<typeof failedWithin>['failed'];
  briefed: number;
  orphans: ReturnType<typeof orphansPrinted>;
  orphansIn: (path: string | null) => number;
  warnings: Record<string, unknown>[];
  undeclaredPrinted: ErrorsJudged['printed'];
  undeclaredAll: UndeclaredError[];
  undeclaredErrors: UndeclaredError[];
  leakedAtExit: string[];
  walkStopped: boolean;
  countedLeaks: string[];
  heldNamed: string | undefined;
  declaredNotPrinted: DeclaredNotPrinted[];
  erring: (path: string | null) => { undeclared: number; notPrinted: number };
}

export interface TestAnswer extends TestErrorsJudged {
  declaredAndPrinted: number;
  ranIn: (suite: TestReport['suites'][number]) => number;
  notRunIn: (suite: TestReport['suites'][number]) => number;
  unclean: TestReport['suites'];
  hookFailures: Record<string, unknown>[];
  notRun: number;
  uncaughtFolded: ReturnType<typeof foldedRepeats>;
  listedAsUncaught: Set<number>;
  notApplied: ReturnType<typeof ignoredYetRan>;
  ignoreRead: ReturnType<typeof leftOutNamed>;
  unmatched: string[];
  testsNotRun: string[];
  casesNotRun: string[];
  suitesNotRun: string[];
  declaredAs: string;
  rowsMismatched: { test: string; reason: string }[];
  casesUnrunnable: { test: string; reason: string }[];
  casesSkipped: { test: string; reason: string }[];
  engineEntriesShown: ReturnType<typeof foldedRepeats>;
}

export interface TestBase {
  args: OperationParams;
  project: { value: { path: string; file: string } };
  paths: string[];
}

export interface TestFlags extends TestBase {
  flags: Extract<Checked<readonly string[]>, { ok: true }>;
  missing: string[];
  scripts: ProjectScripts;
  present: string[];
  asked: ReturnType<ProjectScripts['searchedAsTold']>;
}

export interface TestCollected extends TestFlags {
  uncollected: ReturnType<ProjectScripts['uncollectedUnder']>;
}

export interface TestEngine extends TestCollected {
  selection: Extract<ReturnType<typeof selectTests>, { ok: true }>;
  notSuites: string[];
  leftOut: Set<string>;
  needs: ReturnType<typeof windowNeedsOf>;
  needing: string[];
  accessible: string[];
  windowed: boolean;
  engine: Extract<EngineChoice, { ok: true }>;
}

export interface TestScanned extends TestEngine {
  began: number;
  classes: Extract<HeadlessOutcome, { ok: true }>;
  rebuiltAt: number;
  importedAt: number;
  scanned: ReturnType<typeof scanWaitAnswer>;
}

export interface TestPrepared extends TestScanned {
  ours: string;
  ignored: string[];
  declaredUnder: ReturnType<ProjectScripts['suitesUnder']>;
  userData: string;
  engineLog: string;
  expectedFile: string;
  windowSaid: { windowed?: boolean; windowNote?: string };
  cmdArgs: string[];
  timeoutMs: number;
  helperFiles: HelperFiles;
}
