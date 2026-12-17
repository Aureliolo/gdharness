import { copyFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { answerJson, type ToolResponse } from '../answer-json.js';
import type { autoloadNotCompiled, scriptsAutoloaded } from '../autoload-failure.js';
import { callSignal } from '../call-signal.js';
import { cachedClasses, declaredClasses, withAddonClassesCounted } from '../class-cache.js';
import { keepCutTestRun } from '../cut-test-run.js';
import type { HelperFiles } from '../desktop.js';
import { projectSelfTypedExports, selfTypedSentence, WALK_STOPPED_SENTENCE } from '../engine-leaks.js';
import type { foldedRepeats, LogEntry } from '../game-log.js';
import type { SpawnedGame } from '../godot-process.js';
import type { HeadlessOutcome } from '../headless.js';
import {
  failedCases,
  failedWithin,
  ignoredLeftOutAt,
  ignoredYetRan,
  leftOutNamed,
  orphansLeftSaid,
  type orphansPrinted,
  type ScriptError,
  type TestReport,
  type whyNoReport,
} from '../junit.js';
import { SAVES_NOT_MOVED_NOTE, savesStayPut } from '../launch.js';
import { isRecord } from '../records.js';
import { settingKeys } from '../resources.js';
import { discard, scratchDirectory } from '../scratch.js';
import {
  checkWithEngine,
  originsOf,
  type ScriptOrigin,
  type UnconfirmedOrigin,
  unresolvedClassIn,
} from '../script-origins.js';
import type { GodotServer } from '../server.js';
import {
  declaringAdvice,
  ERRORS_KEPT,
  type ErrorsJudged,
  failedOnPushErrors,
  funcOf,
  type LogRead,
  pushErrorsFailedSentence,
  suiteNotRunFault,
} from '../suite-judge.js';
import { gdUnitFailsOnPushErrors, type ProjectScripts, type windowNeedsOf } from '../suite-plan.js';
import type { selectTests } from '../test-selection.js';
import { NOT_SUITES_NOTE, notRunSaid, notSuitesVerdict, unmatchedSaid } from '../test-split.js';
import { DISTINCT_KEPT, type RepeatedError, ScriptErrorRepeats, type TestRunTally } from '../test-tally.js';
import { type OperationParams, readBoolean } from '../tool-args.js';
import { nonEmpty } from './notes.js';
import type { Checked, EngineChoice } from './project-checks.js';
import { howItExited } from './run-facts.js';
import { MOST_ENGINE_ENTRIES } from './run-output.js';
import type { scanWaitAnswer } from './scan-wait.js';

const FAILED_BUDGET = 1_000_000;

function skippedVerdict(skipped: readonly unknown[]): string | undefined {
  const count = skipped.length;
  if (count === 0) {
    return undefined;
  }
  return `${count === 1 ? 'one case' : `${String(count)} cases`} skipped with do_skip, so ${count === 1 ? 'it' : 'they'} never ran`;
}

export function notRunNote(notRun: number, failFast: boolean): string | undefined {
  if (notRun <= 0) {
    return undefined;
  }
  const cases = `${notRun} case${notRun === 1 ? '' : 's'}`;
  return failFast
    ? `This run stopped at the first failure in each suite it failed in, so ${cases} never ran and count as neither passed nor failed. Leave failFast out to run every case.`
    : `${cases} counted in ${notRun === 1 ? 'its suite' : 'their suites'} never ran and count as neither passed nor failed. failFast was not set, so it was not that: the suites below with notRun are the ones to read.`;
}

const STALLED_AFTER_MS = 30_000;

const DEPENDED_FAILED = 'Failed to compile depended scripts';

export function foldedScriptErrors(errors: readonly ScriptError[]): {
  scriptErrors: ScriptError[];
  failedThroughDependency: string[];
  followFromUnresolved: ScriptError[];
} {
  const unresolved = new Map<string, Set<string>>();
  for (const error of errors) {
    const name = unresolvedClassIn(error.message);
    if (name !== null) {
      unresolved.set(error.path, (unresolved.get(error.path) ?? new Set()).add(name));
    }
  }
  const follows = (error: ScriptError): boolean => {
    const names = unresolved.get(error.path);
    if (names === undefined) {
      return false;
    }
    const reparsed = /Could not parse global class "([A-Za-z_][A-Za-z0-9_]*)"/.exec(error.message)?.[1];
    return (
      error.message.includes('the inferred type "Variant"') || (reparsed !== undefined && names.has(reparsed))
    );
  };
  const scriptErrors = errors.filter((error) => !error.message.includes(DEPENDED_FAILED) && !follows(error));
  const own = new Set(scriptErrors.map((error) => error.path));
  return {
    scriptErrors,
    failedThroughDependency: [...new Set(errors.map((error) => error.path))].filter((path) => !own.has(path)),
    followFromUnresolved: errors.filter(follows),
  };
}

export function finishedBeforeTheEnd(finished: number, failing: number, running: string | null): string {
  if (finished === 0 && running === null) {
    return '';
  }
  const got = suitesFinishedSaid(finished, failing);
  const listed = suitesListedSaid(finished, failing);
  return ` Before it ended, ${got}${running === null ? '' : `${finished === 0 ? ' and' : ', and'} ${running} was running`}${listed}.`;
}

function suitesFinishedSaid(finished: number, failing: number): string {
  return finished === 0
    ? 'no suite had finished'
    : `${finished === 1 ? 'one suite' : `${finished} suites`} finished${failing === 0 ? '' : finished === 1 ? ', with failures' : `, ${failing} of them with failures`}`;
}

function suitesListedSaid(finished: number, failing: number): string {
  return finished === 0
    ? ''
    : `. ${finished === 1 ? 'It is' : 'They are'} under suitesFinished${failing === 0 ? '' : ', with the failing cases under suitesFailing'}, so a run of the rest need not repeat ${finished === 1 ? 'it' : 'them'}`;
}

export function scriptErrorsNote(
  errors: readonly ScriptError[],
  {
    origins,
    unconfirmed,
  }: { origins: readonly ScriptOrigin[]; unconfirmed: readonly UnconfirmedOrigin[] } = {
    origins: [],
    unconfirmed: [],
  },
): string {
  const {
    scriptErrors: own,
    failedThroughDependency: dependents,
    followFromUnresolved: consequences,
  } = foldedScriptErrors(errors);
  const causes = new Map<string, ScriptError>();
  for (const error of own) {
    if (!causes.has(error.path)) {
      causes.set(error.path, error);
    }
  }
  const scripts = causes.size + dependents.length;
  const first = [...new Map(origins.map((origin) => [origin.path, origin])).values()].toSorted(
    (a, b) => Number(unresolvedClassIn(a.message) !== null) - Number(unresolvedClassIn(b.message) !== null),
  );
  const causesSaid = causesSaidIn(causes, first, unconfirmed);
  const around = scriptErrorsAround({
    dependents,
    causeCount: causes.size,
    ownCount: own.length,
    consequenceCount: consequences.length,
    unnamed: first.length,
    scripts,
  });
  return [around.opening, causesSaid, around.following, around.rest, around.after]
    .filter((part) => part !== '')
    .join(' ');
}

function scriptErrorAt(error: ScriptError): string {
  return error.line === null ? error.path : `${error.path}:${error.line}`;
}

function sentenceOf(text: string): string {
  return `${text}${/[.!?]\)?$/.test(text) ? '' : '.'}`;
}

function causesSaidIn(
  causes: ReadonlyMap<string, ScriptError>,
  first: readonly ScriptOrigin[],
  unconfirmed: readonly UnconfirmedOrigin[],
): string {
  const at = scriptErrorAt;
  const sentence = sentenceOf;
  const traced = new Set<string>();
  const failedOn = (declares: string): string => {
    const through = [...causes.values()].filter((error) => unresolvedClassIn(error.message) === declares);
    for (const error of through) {
      traced.add(error.path);
    }
    return through.length === 0
      ? ''
      : ` ${through.map(at).join(', ')} could not resolve ${declares} because of it.`;
  };
  return [
    ...first.map(
      (origin) =>
        `${at(origin)} ${sentence(origin.message)} gdUnit4 did not name this script, which declares ${origin.declares}. The engine's own check of it found the error.${failedOn(origin.declares)}`,
    ),
    ...unconfirmed.map(
      (origin) =>
        `${origin.path} declares ${origin.declares}, which gdUnit4 did not name, and ${origin.why}.${failedOn(origin.declares)}`,
    ),
    ...[...causes.values()]
      .filter((error) => !traced.has(error.path))
      .map((error) => `${at(error)} ${sentence(error.message)}`),
  ].join(' ');
}

function scriptErrorsAround(counts: {
  readonly dependents: readonly string[];
  readonly causeCount: number;
  readonly ownCount: number;
  readonly consequenceCount: number;
  readonly unnamed: number;
  readonly scripts: number;
}): { opening: string; following: string; rest: string; after: string } {
  const { dependents, causeCount } = counts;
  const following =
    dependents.length === 0
      ? ''
      : causeCount === 0
        ? `${dependents.join(', ')} ${dependents.length === 1 ? 'depends' : 'depend'} on a script that did not compile, and gdUnit4 named none with an error of its own: script_diagnostics on one of them finds it.`
        : `${dependents.length === 1 ? 'One more' : `${dependents.length} more`} failed only because a script ${dependents.length === 1 ? 'it depends' : 'they depend'} on did: ${dependents.join(', ')}.`;
  return { following, ...errorsLeftSaid(counts), opening: scriptsNotLoadedSaid(counts) };
}

type ScriptErrorCounts = Parameters<typeof scriptErrorsAround>[0];

function errorsLeftSaid(counts: ScriptErrorCounts): { rest: string; after: string } {
  const { causeCount, consequenceCount } = counts;
  const more = counts.ownCount - causeCount;
  const rest =
    more > 0
      ? `${more === 1 ? 'One more error' : `${more} more errors`} in ${causeCount === 1 ? 'that script' : 'those scripts'} ${more === 1 ? 'is' : 'are'} under scriptErrors.`
      : '';
  const after =
    consequenceCount > 0
      ? `${consequenceCount === 1 ? 'One more error comes' : `${consequenceCount} more errors come`} only from a class that did not resolve, which the engine reads as Variant, and ${consequenceCount === 1 ? 'is' : 'are'} under followFromUnresolved.`
      : '';
  return { rest, after };
}

function scriptsNotLoadedSaid(counts: ScriptErrorCounts): string {
  const { unnamed, scripts } = counts;
  return unnamed === 0
    ? `No tests ran: gdUnit4 could not load ${scripts === 1 ? 'one script' : `${scripts} scripts`} while looking for suites, and it runs no suite at all when one fails to load.`
    : `No tests ran: ${scripts + unnamed} scripts did not compile, and gdUnit4 runs no suite at all when one fails to load. It could not load ${scripts === 1 ? 'one' : scripts} of them while looking for suites, and ${unnamed === 1 ? 'the one it did not name comes' : `the ${unnamed} it did not name come`} first.`;
}

export function autoloadNotCompiledNote(
  at: { readonly name: string; readonly path: string },
  errors: ReturnType<typeof foldedScriptErrors>,
  stoppedEarly: boolean,
): string {
  const first = errors.scriptErrors[0];
  const where =
    first === undefined
      ? ''
      : `, and the first error the engine raised compiling was at ${first.path}${first.line === null ? '' : `:${first.line}`}: ${first.message}`;
  const others = errors.scriptErrors.length - 1;
  const more =
    others > 0
      ? ` ${others === 1 ? 'One more error is' : `${others} more errors are`} under scriptErrors.`
      : '';
  const through = errors.failedThroughDependency.length;
  const dependents =
    through > 0
      ? ` ${through === 1 ? 'One script' : `${through} scripts`} failed only through ${first === undefined ? 'it' : 'that'}, listed under failedThroughDependency.`
      : '';
  const ended = stoppedEarly
    ? 'The run was stopped as soon as the engine said so rather than left to its timeout'
    : 'The run ended before that was read, and what its suites said is set aside';
  const stop = /[.!?]\)?$/.test(where) ? '' : '.';
  return `No result counts: the autoload ${at.name} (${at.path}) did not compile${where}${stop}${more}${dependents} Every suite runs with the autoloads, so a case calling into a script that did not compile fails the same way on every pass, and one waiting in a loop for the call to succeed never ends. ${ended}. script_diagnostics checks a script without running anything.`;
}

const LOOPING_AFTER = 100;

export function repeatingScriptError(
  entries: readonly LogEntry[] | ScriptErrorRepeats,
  byScript: (entry: LogEntry) => boolean = () => false,
): RepeatedError | null {
  let repeats: ScriptErrorRepeats;
  if (entries instanceof ScriptErrorRepeats) {
    repeats = entries;
  } else {
    repeats = new ScriptErrorRepeats();
    for (const entry of entries) {
      repeats.take(entry, byScript(entry));
    }
  }
  const repeated = repeats.result();
  return repeated !== null && repeated.times >= LOOPING_AFTER
    ? { ...repeated, where: repeated.where?.replace(/^at: /, '') ?? null }
    : null;
}

// gdUnit4 exits 100 alike for a failed assertion and a case a script error ended.
export function failedVerdict(
  report: Pick<TestReport, 'failures' | 'errors' | 'hookFailures' | 'hookErrors'> | null,
): string {
  if (report === null) {
    return 'failures';
  }
  const parts = [
    report.failures > 0 ? 'failures' : undefined,
    report.errors > 0 ? 'errors' : undefined,
    report.hookFailures + report.hookErrors > 0 ? 'failed hooks' : undefined,
  ].filter((part) => part !== undefined);
  const last = parts.pop();
  return last === undefined ? 'failures' : parts.length === 0 ? last : `${parts.join(', ')} and ${last}`;
}

export function timedOutVerdict(
  timeoutMs: number,
  silentForMs: number,
  repeating: RepeatedError | null = null,
  printedAnything = true,
): { verdict: string; hung: boolean } {
  const quiet = Math.round(silentForMs);
  if (repeating !== null) {
    return {
      verdict: `timed out after ${timeoutMs} ms repeating one script error, printed ${repeating.times} times: ${repeating.text}${repeating.where === null ? '' : ` (${repeating.where})`}. A line that fails on every pass of a loop does this, and a longer timeoutMs would not end it`,
      hung: false,
    };
  }
  if (!printedAnything && timeoutMs < STALLED_AFTER_MS) {
    return {
      verdict: `timed out after ${timeoutMs} ms before the engine printed anything, so it may still have been starting: timeoutMs counts milliseconds, and the default is ${TEST_TIMEOUT_MS}`,
      hung: false,
    };
  }
  return quiet >= Math.min(STALLED_AFTER_MS, timeoutMs / 2)
    ? {
        verdict: `hung: killed after ${timeoutMs} ms, having printed nothing for the last ${quiet} ms`,
        hung: true,
      }
    : {
        verdict: `timed out after ${timeoutMs} ms while still running: it last printed ${quiet} ms before it was killed, so pass a longer timeoutMs or a narrower path`,
        hung: false,
      };
}

const MOST_UNDECLARED_ERRORS = 20;

function gdUnitFailsOnScriptErrors(projectPath: string): boolean {
  try {
    return (
      settingKeys(readFileSync(join(projectPath, 'project.godot'), 'utf8')).get(
        'gdunit4/report/godot/script_error',
      ) !== false
    );
  } catch {
    return true;
  }
}

// gdUnit4's logger cannot run at a stack overflow's depth, so such a case passes and the run exits 0.
function uncaughtNote(uncaught: TestRunTally['uncaught'] | null): string | undefined {
  const first = uncaught?.first;
  if (uncaught === null || first === null || first === undefined) {
    return undefined;
  }
  const count = uncaught.count === 1 ? 'one script error' : `${String(uncaught.count)} script errors`;
  return (
    `Every case passed, but the run printed ${count} that no case failed on, the first "${first.text}". ` +
    'They are under uncaughtScriptErrors. gdUnit4 fails a case on the script errors its logger sees, and ' +
    'it did not see these, so the cases passed on whatever the faulted calls returned. A stack overflow is ' +
    'one it cannot see: it is raised deeper than the logger can be called.'
  );
}

const MOST_UNCAUGHT_ERRORS = 20;

function printedCapped(
  tally: TestRunTally,
  uncaughtOmitted = 0,
  errorsDropped = 0,
): { printedCapped?: string } {
  const lists = tally.capped();
  const said = [
    ...(lists.length === 0
      ? []
      : [
          `Past the ${String(DISTINCT_KEPT)} entries a list keeps, it leaves out ${lists.map(({ list, leftOut }) => `${String(leftOut)} ${list}`).join(', ')}.`,
        ]),
    ...(uncaughtOmitted === 0
      ? []
      : [
          `uncaughtScriptErrors lists the first ${String(MOST_UNCAUGHT_ERRORS)} and leaves out ${String(uncaughtOmitted)}.`,
        ]),
    ...(errorsDropped === 0
      ? []
      : [
          `Past the ${String(ERRORS_KEPT)} engine errors and warnings it keeps, it judged ${String(errorsDropped)} more against what the suites declare. It leaves those out of the errors it lists and counts by suite.`,
        ]),
  ];
  return said.length === 0
    ? {}
    : { printedCapped: `The run printed more than the answer keeps. ${said.join(' ')}` };
}

export type SpawnedTest = SpawnedGame & { readonly settled: Promise<void>; readonly stop: () => void };

function ranAsOf(facts: {
  notCompiled: ReturnType<typeof autoloadNotCompiled>;
  capped: string | null;
  cutShort: ReturnType<typeof timedOutVerdict> | null;
  nothingRan: string | null | undefined;
  brokenScripts: number;
  uncaught: number;
  exitCode: SpawnedTest['exitCode'];
  verdicts: Readonly<Record<number, string>>;
  run: SpawnedTest;
}): string {
  const { notCompiled, cutShort, nothingRan, brokenScripts, uncaught, exitCode, verdicts, run } = facts;
  if (notCompiled !== null) {
    return `the autoload ${notCompiled.name} (${notCompiled.path}) did not compile, so no result counts`;
  }
  if (facts.capped !== null) {
    return facts.capped;
  }
  if (cutShort !== null) {
    return cutShort.verdict;
  }
  return (
    nothingRan ??
    (brokenScripts > 0
      ? `script errors in ${brokenScripts === 1 ? 'one script' : `${brokenScripts} scripts`}, so no suite ran`
      : undefined) ??
    (uncaught > 0
      ? `${uncaught === 1 ? 'one script error' : `${uncaught} script errors`} that failed no case`
      : undefined) ??
    (run.neverStarted === true ? 'the engine could not be started' : undefined) ??
    (exitCode === null ? undefined : verdicts[exitCode]) ??
    howItExited(run)
  );
}

function noReportWhy(facts: {
  notCompiled: ReturnType<typeof autoloadNotCompiled>;
  scriptErrors: ScriptError[];
  stoppedFor: boolean;
  nothingRan: string | null | undefined;
  printedErrors: ScriptError[];
  declaring: Awaited<ReturnType<typeof originsOf>>;
  reportProblem: string | null;
  ranAs: string;
  finished: number;
  failing: number;
  running: string | null;
}): string {
  const { notCompiled, scriptErrors, nothingRan, reportProblem, ranAs } = facts;
  if (notCompiled !== null) {
    return autoloadNotCompiledNote(notCompiled, foldedScriptErrors(scriptErrors), facts.stoppedFor);
  }
  if (nothingRan !== null) {
    return `No tests ran: ${ranAs}.`;
  }
  if (scriptErrors.length > 0) {
    return scriptErrorsNote(facts.printedErrors, facts.declaring);
  }
  if (reportProblem !== null) {
    return `The test run's report could not be read (${reportProblem}). The engine's own verdict was ${ranAs}.`;
  }
  return `The test run wrote no report (${ranAs}).${finishedBeforeTheEnd(facts.finished, facts.failing, facts.running)}`;
}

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

interface TestReadOut extends TestRan {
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

interface TestJudged extends TestReadOut {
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

interface TestWorded extends TestJudged {
  verdict: string;
  missingNote: string | undefined;
  savesNote: string | undefined;
  printedLines: { printed?: string[]; printedOmitted?: number };
}

interface TestWithReport extends TestWorded {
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

interface TestErrorsJudged extends TestWithReport {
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

interface TestAnswer extends TestErrorsJudged {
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

export function withoutPassedLog(answered: ToolResponse, userData: string, engineLog: string): ToolResponse {
  const texts = answered.content.filter((part) => part.type === 'text');
  const shown = texts.at(-1);
  let payload: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = shown === undefined ? null : JSON.parse(shown.text);
    payload = isRecord(parsed) ? parsed : null;
  } catch {
    // Nothing to name the log in.
  }
  if (shown === undefined || payload === null || payload['passed'] === true || !existsSync(engineLog)) {
    discard(userData);
    return answered;
  }
  const kept = scratchDirectory('tests');
  const keptLog = join(kept, 'engine.log');
  try {
    copyFileSync(engineLog, keptLog);
  } catch {
    discard(userData, kept);
    return answered;
  }
  discard(userData);
  shown.text = answerJson({ ...payload, engineLog: keptLog });
  return answered;
}

async function declaringOrigins(
  printedErrors: readonly ScriptError[],
  projectPath: string,
  engine: string,
): Promise<Awaited<ReturnType<typeof originsOf>>> {
  if (!printedErrors.some((error) => unresolvedClassIn(error.message) !== null)) {
    return { origins: [], unconfirmed: [] };
  }
  return await originsOf(printedErrors, declaredClasses(projectPath), checkWithEngine(engine, projectPath));
}

function cutShortBy(read: TestReadOut): { readonly verdict: string; readonly hung: boolean } | null {
  const { tally, timedOut, timeoutMs, silentForMs, saidAnything } = read;
  return timedOut
    ? timedOutVerdict(timeoutMs, silentForMs, repeatingScriptError(tally.repeats), saidAnything)
    : null;
}

export async function testJudged(server: GodotServer, read: TestReadOut): Promise<ToolResponse> {
  const { run, asked, timedOut, capped, engine, project, notCompiled, report, tally } = read;
  const cutOff = timedOut || capped !== null;
  const engineEntries = tally.engine.result();
  const verdicts: Readonly<Record<number, string>> = {
    0: 'passed',
    100: failedVerdict(report),
    101: 'warnings: orphan nodes',
    103: 'headless not supported by this gdUnit4',
    104: 'Godot version not supported by this gdUnit4',
    105: 'script errors',
  };
  const exitCode = run.neverStarted === true ? null : run.exitCode;
  const uncaught =
    report !== null && exitCode === 0 && !cutOff && gdUnitFailsOnScriptErrors(project.value.path)
      ? tally.uncaught
      : null;
  // gdUnit4 leaves the exit code at zero for a run that found nothing.
  const endedEarly = cutOff;
  const nothingRan = endedEarly || notCompiled !== null ? null : tally.noReport.result()(asked.join(' and '));
  const cutShort = notCompiled === null ? cutShortBy(read) : null;
  const hung = cutShort?.hung ?? false;
  const printedErrors =
    notCompiled !== null
      ? tally.compileErrors
      : cutOff || exitCode !== 105
        ? []
        : (tally.discovery.result()?.errors ?? []);
  const declaring = await declaringOrigins(printedErrors, project.value.path, engine.value);
  const scriptErrors: ScriptError[] = [...declaring.origins, ...printedErrors];
  const ranAs = ranAsOf({
    notCompiled,
    capped,
    cutShort,
    nothingRan,
    brokenScripts: new Set(scriptErrors.map((error) => error.path)).size,
    uncaught: uncaught?.count ?? 0,
    exitCode,
    verdicts,
    run,
  });
  return testVerdict(server, {
    ...read,
    engineEntries,
    exitCode,
    uncaught,
    nothingRan,
    hung,
    printedErrors,
    declaring,
    scriptErrors,
    ranAs,
  });
}

function testVerdict(server: GodotServer, judged: TestJudged): ToolResponse {
  const { project, asked, missing, tally, nothingRan, ranAs } = judged;
  const nothingAt = missing.join(' and ');
  const verdict =
    missing.length === 0
      ? ranAs
      : ranAs === 'passed'
        ? `nothing at ${nothingAt}`
        : `${ranAs}, with nothing at ${nothingAt}`;
  const missingNote =
    missing.length === 0
      ? undefined
      : `Nothing at ${nothingAt}, so ${missing.length === 1 ? 'it was' : 'they were'} left out and only ${asked.join(', ')} ran. A run of fewer paths than were asked for is not called a pass.${elsewhereIn(project.value.path, missing[0] ?? '')}`;
  const savesNote = savesStayPut() && nothingRan === null ? SAVES_NOT_MOVED_NOTE : undefined;
  const echoed = tally.echoed?.result();
  const printedLines =
    echoed === undefined
      ? {}
      : {
          printed: echoed.entries.map((entry) => entry.text),
          ...(echoed.omitted > 0 ? { printedOmitted: echoed.omitted } : {}),
        };

  return testWithoutReport(server, { ...judged, verdict, missingNote, savesNote, printedLines });
}

function testWithoutReport(server: GodotServer, worded: TestWorded): ToolResponse {
  const {
    project,
    asked,
    missing,
    run,
    cmdArgs,
    classes,
    scanned,
    windowSaid,
    report,
    notCompiled,
    stopped,
    declaring,
    exitCode,
    hung,
    missingNote,
    nothingRan,
    printedErrors,
    printedLines,
    ranAs,
    reportProblem,
    savesNote,
    scriptErrors,
    silentForMs,
    tally,
    timedOut,
    tookMs,
    tookMsBy,
    verdict,
  } = worded;
  if (report === null) {
    const { finished, running } = tally.suites.result();
    const entries = tally.entriesWithout(scriptErrors, 60);
    const failing = finished.filter((suite) => suite.errors + suite.failures > 0);
    const atTheEnd = {
      ...nonEmpty({
        suitesFinished: finished.map((suite) => suite.path),
        suitesFailing: failing.map(({ path, errors, failures, failed }) => ({
          path,
          errors,
          failures,
          failed,
        })),
      }),
      ...(running === null ? {} : { suiteRunning: running }),
    };
    const why = noReportWhy({
      notCompiled,
      scriptErrors,
      stoppedFor: stopped.for !== null,
      nothingRan,
      printedErrors,
      declaring,
      reportProblem,
      ranAs,
      finished: finished.length,
      failing: failing.length,
      running,
    });
    const note = missingNote === undefined ? why : `${why} ${missingNote}`;
    if (callSignal()?.aborted === true) {
      keepCutTestRun(project.value.path, { cutAt: new Date().toISOString(), paths: asked, ...atTheEnd });
    }
    return {
      content: [
        { type: 'text', text: note },
        {
          type: 'text',
          text: JSON.stringify(
            {
              passed: false,
              verdict,
              tests: 0,
              tookMs,
              tookMsBy,
              exitCode,
              exitSignal: run.exitSignal ?? undefined,
              hung,
              ...(timedOut ? { timedOut, silentForMs } : {}),
              ...(missing.length > 0 ? { missing } : {}),
              ...nonEmpty(foldedScriptErrors(scriptErrors)),
              ...atTheEnd,
              arguments: cmdArgs,
              entries,
              ...printedLines,
              ...printedCapped(tally),
              savesNote,
              ...scanned,
              ...windowSaid,
              classes: withAddonClassesCounted(
                classes.payload,
                cachedClasses(project.value.path) ?? new Map(),
              ),
            },
            null,
            2,
          ),
        },
      ],
      isError: true,
    };
  }

  return testReported(server, { ...worded, report });
}

export function testReported(server: GodotServer, reported: TestWithReport): ToolResponse {
  const { tally, casePrinted, uncaught, report } = reported;
  const { failed, briefed } = failedWithin(failedCases(report), FAILED_BUDGET);
  // gdUnit4 writes orphan nodes into its state, not its XML.
  const orphans = tally.orphans.result();
  const leftBehind = new Map(orphans.suites.map((suite) => [suite.path, suite.orphans]));
  const orphansIn = (path: string | null): number => (path === null ? 0 : (leftBehind.get(path) ?? 0));
  const warnings = orphans.suites.map((suite) => ({
    kind: 'orphans',
    path: suite.path,
    name: report.suites.find((entry) => entry.path === suite.path)?.name ?? suite.path,
    orphans: suite.orphans,
    ...(suite.left.length > 0
      ? { left: suite.left.map(({ during, count, nodes }) => ({ case: during, count, nodes })) }
      : {}),
    message:
      suite.left.length > 0
        ? suite.left.map(orphansLeftSaid).join(' ')
        : `${suite.orphans === 1 ? '1 node' : `${String(suite.orphans)} nodes`} built during this suite ${suite.orphans === 1 ? 'was' : 'were'} neither freed nor in the tree when it finished, which gdUnit4 counts as orphans. Free each one, or make it with auto_free(), which frees it once the case is over.`,
  }));
  const judgedErrors = casePrinted.judged;
  const uncaughtTexts = uncaught?.texts ?? new Set<string>();
  const erredOn = new Set(
    failed.filter((entry) => entry.status === 'error').map((entry) => `${entry.path ?? ''}\n${entry.name}`),
  );
  const undeclaredPrinted = judgedErrors.printed.filter(
    (error) =>
      !uncaughtTexts.has(error.text) &&
      !(error.script === true && erredOn.has(`${error.suite ?? ''}\n${error.during ?? ''}`)),
  );
  const undeclaredFolded = new Map<
    string,
    {
      suite: string | undefined;
      case: string | undefined;
      text: string;
      warning: true | undefined;
      times: number;
    }
  >();
  for (const error of undeclaredPrinted) {
    const key = `${error.suite ?? ''}\n${error.during ?? ''}\n${String(error.warning)}\n${error.text}`;
    const seen = undeclaredFolded.get(key);
    if (seen === undefined) {
      undeclaredFolded.set(key, {
        suite: error.suite ?? undefined,
        case: error.during ?? undefined,
        text: error.text,
        warning: error.warning ? true : undefined,
        times: 1,
      });
    } else {
      seen.times += 1;
    }
  }
  const bySuite = (a: { suite: string | undefined }, b: { suite: string | undefined }): number => {
    const [left, right] = [a.suite ?? '', b.suite ?? ''];
    return left < right ? -1 : left > right ? 1 : 0;
  };
  const undeclaredAll = [...undeclaredFolded.values()].toSorted(bySuite).map((error) => ({
    ...error,
    times: error.times > 1 ? error.times : undefined,
  }));
  const undeclaredErrors = undeclaredAll.slice(0, MOST_UNDECLARED_ERRORS);
  // Read from the piped streams, since the engine's log file stops taking lines before it reports what it holds at exit.
  const leakedAtExit = [...tally.leaked];
  const walkStopped = leakedAtExit.length > 0 && tally.walk.result();
  const countedLeaks = walkStopped ? [] : leakedAtExit;
  const heldNamed = countedLeaks.length > 0 ? tally.held.result() : undefined;
  const declaredNotPrinted = judgedErrors.neverPrinted.map((unprinted) => ({
    suite: unprinted.suite,
    case: unprinted.during,
    text: unprinted.text,
    warning: unprinted.warning ? true : undefined,
    printedInstead: judgedErrors.printed.find(
      (error) =>
        error.suite === unprinted.suite &&
        error.during === unprinted.during &&
        error.text.includes(unprinted.text),
    )?.text,
  }));
  const erring = (path: string | null): { undeclared: number; notPrinted: number } => ({
    undeclared: undeclaredPrinted.filter((error) => error.suite === path).length,
    notPrinted: judgedErrors.neverPrinted.filter((unprinted) => unprinted.suite === path).length,
  });
  return testReportAnswer(server, {
    ...reported,
    report,
    failed,
    briefed,
    orphans,
    orphansIn,
    warnings,
    undeclaredPrinted,
    undeclaredAll,
    undeclaredErrors,
    leakedAtExit,
    walkStopped,
    countedLeaks,
    heldNamed,
    declaredNotPrinted,
    erring,
  });
}

function testReportAnswer(server: GodotServer, judged: TestErrorsJudged): ToolResponse {
  const {
    asked,
    scripts,
    selection,
    casePrinted,
    declaredUnder,
    engineEntries,
    erring,
    ignored,
    orphansIn,
    report,
    tally,
    uncaught,
    undeclaredErrors,
  } = judged;
  const engineEntriesShown = engineEntries.slice(-MOST_ENGINE_ENTRIES);
  const declaredAndPrinted = casePrinted.declaredErrors;
  const ranIn = (suite: TestReport['suites'][number]): number =>
    suite.path === null ? suite.tests : (casePrinted.suites.get(suite.path)?.cases.length ?? suite.tests);
  const notRunIn = (suite: TestReport['suites'][number]): number =>
    Math.max(0, suite.discovered - ranIn(suite));
  const unclean = report.suites.filter(
    (suite) =>
      suite.failures > 0 ||
      suite.errors > 0 ||
      suite.hookFailures > 0 ||
      suite.hookErrors > 0 ||
      suite.skipped > 0 ||
      orphansIn(suite.path) > 0 ||
      erring(suite.path).undeclared + erring(suite.path).notPrinted > 0,
  );
  const hooksPrinted = tally.hooks.result();
  const hookFailures = report.suites
    .filter((suite) => suite.hookFailures + suite.hookErrors > 0)
    .flatMap((suite) => {
      const printedHere = hooksPrinted.filter((hook) => hook.path === suite.path);
      return printedHere.length > 0
        ? printedHere.map((hook) => ({ suite: suite.name, ...hook }))
        : [
            {
              suite: suite.name,
              path: suite.path,
              message:
                'gdUnit4 counted a failure in this suite that none of its cases carry, which is what a failed before() or after() leaves, and printed no line saying which.',
            },
          ];
    });
  // gdUnit4 stops a suite at its first failing case unless told otherwise.
  const notRun = report.suites.reduce((sum, suite) => sum + notRunIn(suite), 0);
  const uncaughtFolded = uncaught?.folded.result() ?? [];
  const listedAsUncaught = new Set(uncaughtFolded.slice(0, MOST_UNCAUGHT_ERRORS).map((entry) => entry.index));
  const notApplied = ignoredYetRan(report, ignored);
  const rowsIgnored = tally.rowsIgnored.result();
  const ignoreAt = ignoredLeftOutAt(report, ignored, declaredUnder, rowsIgnored);
  const ignoreRead = leftOutNamed(ignoreAt);
  const leftOutByPath = new Set([...ignoreAt.leftOut.keys(), ...(selection.value?.ignore ?? [])]);
  const leftOutWhole = (suite: string, func: string): boolean =>
    leftOutByPath.has(`${suite}:${func}`) ||
    [...leftOutByPath].some((one) => one.startsWith(`${suite}:${func}:`));
  const loadedYetUnopened = (suite: { path: string }): boolean =>
    casePrinted.suites.get(suite.path) === undefined &&
    [...rowsIgnored].some((row) => row.startsWith(`${suite.path} > `));
  const unmatched = ignoreRead.unmatched.filter((entry) => !notApplied.some((one) => one.entry === entry));
  const testsNotRun = [
    ...new Set(
      (selection.value?.selected ?? [])
        .filter(
          (one) =>
            !report.suites.some(
              (suite) =>
                (suite.path === one.suite || suite.name === basename(one.suite, '.gd')) &&
                suite.cases.some(
                  (ran) => ran.name === one.test || new RegExp(`^${one.test}\\W`).test(ran.name),
                ),
            ),
        )
        .map((one) => `${basename(one.suite, '.gd')}:${one.test}`),
    ),
  ];
  const casesNotRun =
    selection.value === null
      ? asked
          .flatMap((path) =>
            path.endsWith('.gd') ? (scripts.suite(path) ?? []) : scripts.suitesUnder([path]),
          )
          .flatMap((suite) => {
            const ran = casePrinted.suites.get(suite.path);
            if (ran?.closed?.verdict !== 'PASSED' && !loadedYetUnopened(suite)) {
              return [];
            }
            return suite.cases
              .filter(
                (func) => !ran?.cases.some((one) => one.func === func) && !leftOutWhole(suite.path, func),
              )
              .map((func) => `${basename(suite.path, '.gd')}:${func}`);
          })
      : [];
  const firstUndeclared = undeclaredErrors[0];
  const declaredAs =
    firstUndeclared?.case === undefined
      ? ''
      : ` A suite declaring none yet does it as const ${firstUndeclared.warning === true ? 'GDHARNESS_EXPECTED_WARNINGS' : 'GDHARNESS_EXPECTED_ERRORS'}: Dictionary = ${JSON.stringify({ [funcOf(firstUndeclared.case)]: [firstUndeclared.text] })}, keyed by case function, or by before and after for the suite's own hooks.`;
  const rowsMismatched = casePrinted.mismatched.map((row) => ({
    test: `${row.suite} > ${row.name}`,
    reason: row.reason,
  }));
  const casesUnrunnable = casePrinted.unrunnable.map((one) => ({
    test: `${one.suite} > ${one.name}`,
    reason: one.reason,
  }));
  const casesSkipped = casePrinted.skipped.map((one) => ({
    test: `${one.suite} > ${one.name}`,
    reason: one.reason,
  }));
  const suitesNotRun = (selection.value?.suites ?? asked)
    .flatMap((path) => (path.endsWith('.gd') ? (scripts.suite(path) ?? []) : scripts.suitesUnder([path])))
    .filter(
      (suite) => !suite.cases.every((func) => leftOutWhole(suite.path, func)) && !loadedYetUnopened(suite),
    )
    .flatMap((suite) => suiteNotRunFault(casePrinted, suite.path) ?? []);
  return reportAnswer(server, {
    ...judged,
    suitesNotRun,
    declaredAndPrinted,
    ranIn,
    notRunIn,
    unclean,
    hookFailures,
    notRun,
    uncaughtFolded,
    listedAsUncaught,
    notApplied,
    ignoreRead,
    unmatched,
    testsNotRun,
    casesNotRun,
    declaredAs,
    rowsMismatched,
    casesUnrunnable,
    casesSkipped,
    engineEntriesShown,
  });
}

function reportAnswer(server: GodotServer, s: TestAnswer): ToolResponse {
  return server.jsonTextResponse({
    ...reportPassed(s),
    ...reportVerdict(s),
    ...reportLists(s),
    ...reportCounts(s),
    ...reportNote(s),
    ...reportSuites(s),
  });
}

function reportPassed(s: TestAnswer): Record<string, unknown> {
  const {
    casesNotRun,
    casesSkipped,
    casesUnrunnable,
    countedLeaks,
    declaredNotPrinted,
    exitCode,
    hookFailures,
    missing,
    notSuites,
    nothingRan,
    report,
    rowsMismatched,
    suitesNotRun,
    testsNotRun,
    timedOut,
    capped,
    uncaught,
    undeclaredPrinted,
  } = s;
  return {
    engineNote: s.engine.note ?? undefined,
    passed:
      !timedOut &&
      capped === null &&
      exitCode === 0 &&
      nothingRan === null &&
      report.tests > 0 &&
      report.failures === 0 &&
      report.errors === 0 &&
      (uncaught?.count ?? 0) === 0 &&
      [
        hookFailures,
        undeclaredPrinted,
        declaredNotPrinted,
        countedLeaks,
        missing,
        testsNotRun,
        casesNotRun,
        suitesNotRun,
        rowsMismatched,
        casesUnrunnable,
        casesSkipped,
        notSuites,
      ].every((found) => found.length === 0),
  };
}

function reportVerdict(s: TestAnswer): Record<string, unknown> {
  const {
    casesNotRun,
    casesSkipped,
    casesUnrunnable,
    countedLeaks,
    declaredNotPrinted,
    notSuites,
    rowsMismatched,
    suitesNotRun,
    testsNotRun,
    undeclaredPrinted,
    verdict,
  } = s;
  return {
    verdict: [
      verdict === 'passed' &&
      undeclaredPrinted.length +
        declaredNotPrinted.length +
        countedLeaks.length +
        testsNotRun.length +
        casesNotRun.length +
        suitesNotRun.length +
        rowsMismatched.length +
        casesUnrunnable.length +
        casesSkipped.length +
        notSuites.length >
        0
        ? undefined
        : verdict,
      ...[false, true].map((warning) => {
        const count = undeclaredPrinted.filter((error) => error.warning === warning).length;
        const word = warning ? 'warning' : 'error';
        return count > 0
          ? `${count === 1 ? `one engine ${word}` : `${String(count)} engine ${word}s`} no suite declared`
          : undefined;
      }),
      ...[false, true].map((warning) => {
        const count = declaredNotPrinted.filter(
          (unprinted) => (unprinted.warning === true) === warning,
        ).length;
        const word = warning ? 'warning' : 'error';
        return count > 0
          ? `${count === 1 ? `one declared ${word}` : `${String(count)} declared ${word}s`} never printed`
          : undefined;
      }),
      countedLeaks.length > 0 ? 'the engine exited holding what it should have freed' : undefined,
      testsNotRun.length + casesNotRun.length > 0
        ? `not run: ${[...testsNotRun, ...casesNotRun].join(', ')}`
        : undefined,
      suitesNotRun.length > 0 ? suitesNotRun.join(', ') : undefined,
      rowsMismatched.length > 0
        ? `${rowsMismatched.length === 1 ? 'one row' : `${String(rowsMismatched.length)} rows`} skipped for data that does not fit the case`
        : undefined,
      casesUnrunnable.length > 0
        ? `${casesUnrunnable.length === 1 ? 'one case' : `${String(casesUnrunnable.length)} cases`} skipped as gdUnit4 cannot run ${casesUnrunnable.length === 1 ? 'it' : 'them'} as declared`
        : undefined,
      skippedVerdict(casesSkipped),
      notSuites.length > 0 ? notSuitesVerdict(notSuites.length) : undefined,
    ]
      .filter((part) => part !== undefined)
      .join('; '),
  };
}

function reportLists(s: TestAnswer): Record<string, unknown> {
  const {
    casesNotRun,
    casesSkipped,
    casesUnrunnable,
    hung,
    missing,
    notSuites,
    rowsMismatched,
    silentForMs,
    testsNotRun,
    timedOut,
  } = s;
  return {
    ...(missing.length > 0 ? { missing } : {}),
    ...(notSuites.length > 0 ? { notSuites } : {}),
    ...(testsNotRun.length + casesNotRun.length > 0 ? { testsNotRun: [...testsNotRun, ...casesNotRun] } : {}),
    ...(rowsMismatched.length > 0 ? { rowsMismatched } : {}),
    ...(casesUnrunnable.length > 0 ? { casesUnrunnable } : {}),
    ...(casesSkipped.length > 0 ? { casesSkipped } : {}),
    ...(timedOut ? { timedOut, hung, silentForMs } : {}),
  };
}

function reportCounts(s: TestAnswer): Record<string, unknown> {
  const {
    briefed,
    declaredNotPrinted,
    exitCode,
    failed,
    hookFailures,
    ignoreRead,
    leakedAtExit,
    notApplied,
    notRun,
    orphans,
    printedLines,
    report,
    run,
    savesNote,
    scanned,
    tookMs,
    tookMsBy,
    uncaughtFolded,
    undeclaredAll,
    undeclaredErrors,
    unmatched,
    warnings,
    windowSaid,
  } = s;
  return {
    exitCode,
    exitSignal: run.exitSignal ?? undefined,
    tests: report.tests,
    failures: report.failures,
    errors: report.errors,
    skipped: report.skipped,
    time: report.time,
    tookMs,
    tookMsBy,
    failed,
    failedWithoutDetail: briefed > 0 ? briefed : undefined,
    hookFailures: hookFailures.length > 0 ? hookFailures : undefined,
    uncaughtScriptErrors:
      uncaughtFolded.length > 0 ? uncaughtFolded.slice(0, MOST_UNCAUGHT_ERRORS) : undefined,
    uncaughtScriptErrorsOmitted:
      uncaughtFolded.length > MOST_UNCAUGHT_ERRORS ? uncaughtFolded.length - MOST_UNCAUGHT_ERRORS : undefined,
    undeclaredErrors: undeclaredErrors.length > 0 ? undeclaredErrors : undefined,
    undeclaredErrorsOmitted:
      undeclaredAll.length > undeclaredErrors.length
        ? undeclaredAll.length - undeclaredErrors.length
        : undefined,
    declaredNotPrinted: declaredNotPrinted.length > 0 ? declaredNotPrinted : undefined,
    leakedAtExit: leakedAtExit.length > 0 ? leakedAtExit : undefined,
    warnings: warnings.length > 0 ? warnings : undefined,
    orphans: orphans.total > 0 ? orphans.total : undefined,
    notRun: notRun > 0 ? notRun : undefined,
    ignoreNotApplied: notApplied.length > 0 ? notApplied : undefined,
    ignored: ignoreRead.leftOut.length > 0 ? ignoreRead.leftOut : undefined,
    ignoreUnmatched: unmatched.length > 0 ? unmatched : undefined,
    ...printedLines,
    savesNote,
    ...scanned,
    ...windowSaid,
  };
}

function reportNote(s: TestAnswer): Record<string, unknown> {
  return {
    note:
      [...notRunNotes(s), ...ignoredNotes(s), ...engineNotes(s)]
        .filter((part) => part !== undefined)
        .join(' ') || undefined,
  };
}

function notRunNotes(s: TestAnswer): (string | undefined)[] {
  const { casesNotRun, missingNote, rowsMismatched, suitesNotRun, testsNotRun } = s;
  return [
    missingNote,
    testsNotRun.length > 0 ? notRunSaid(testsNotRun) : undefined,
    suitesNotRun.length > 0
      ? `${suitesNotRun.join(', ')}, though gdUnit4 exited without saying so. The run is not called passed, as gdharness test judges it.`
      : undefined,
    casesNotRun.length > 0
      ? `${casesNotRun.join(', ')} ${casesNotRun.length === 1 ? 'is a case' : 'are cases'} of a suite that ran and passed, and gdUnit4 never ran ${casesNotRun.length === 1 ? 'it' : 'them'} and said nothing of it, so the run is not called passed, as gdharness test judges it.`
      : undefined,
    rowsMismatched.length > 0
      ? `gdUnit4 skipped what rowsMismatched names because the row's data does not fit the case's parameters, though it printed ${rowsMismatched.length === 1 ? 'the row' : 'each row'} passed first. Each entry carries gdUnit4's reason. The run is not called passed, as gdharness test judges it.`
      : undefined,
  ];
}

function ignoredNotes(s: TestAnswer): (string | undefined)[] {
  const { briefed, casesSkipped, casesUnrunnable, failed, notApplied, notSuites, uncaught, unmatched } = s;
  return [
    casesSkipped.length > 0
      ? `gdUnit4 skipped what casesSkipped names because ${casesSkipped.length === 1 ? 'it was' : 'they were'} declared with do_skip, though it printed ${casesSkipped.length === 1 ? 'it' : 'each case'} passed first. Each entry carries the skip_reason it was given. The run is not called passed, as gdharness test judges it.`
      : undefined,
    casesUnrunnable.length > 0
      ? `gdUnit4 skipped what casesUnrunnable names because it cannot run ${casesUnrunnable.length === 1 ? 'that case' : 'those cases'} as declared, though it printed ${casesUnrunnable.length === 1 ? 'it' : 'each'} passed first. Each entry carries gdUnit4's reason. A parameter is filled only by _test_parameters, a fuzzer or a setting gdUnit4 names (timeout, do_skip, skip_reason, fuzzer_iterations, fuzzer_seed), and fuzzers come before the settings. The run is not called passed, as gdharness test judges it.`
      : undefined,
    notSuites.length > 0 ? NOT_SUITES_NOTE : undefined,
    briefed > 0
      ? `${briefed} of the ${failed.length} failing cases, those with the largest reports, are named with their first message only, since their reports would have made the answer too large to deliver. Pass one case's suite path to see its reports.`
      : undefined,
    notApplied.length > 0
      ? 'An ignore entry named a case that ran all the same: gdUnit4 leaves a case out only as suite_name:test_name, and reads an entry with no colon as a suite name or a piece of a suite path. ignoreNotApplied gives the form for each case that ran.'
      : undefined,
    unmatched.length > 0 ? unmatchedSaid(unmatched) : undefined,
    uncaughtNote(uncaught),
  ];
}

function engineNotes(s: TestAnswer): (string | undefined)[] {
  const {
    args,
    casePrinted,
    countedLeaks,
    declaredAs,
    declaredNotPrinted,
    heldNamed,
    notRun,
    project,
    ranAs,
    undeclaredErrors,
    walkStopped,
    warnings,
  } = s;
  return [
    undeclaredErrors.length > 0
      ? `An engine error or warning a suite does not declare fails the run, as gdharness test judges it. ${declaringAdvice(undeclaredErrors[0]?.case ?? 'test_name', undeclaredErrors[0]?.warning === true)}, once for each time it prints it${undeclaredErrors.some((error) => error.warning !== undeclaredErrors[0]?.warning) ? (undeclaredErrors[0]?.warning === true ? ', and an error in its GDHARNESS_EXPECTED_ERRORS' : ', and a warning in its GDHARNESS_EXPECTED_WARNINGS') : ''}.${declaredAs}`
      : undefined,
    declaredNotPrinted.length > 0
      ? 'A declared error or warning the case did not print fails the run too, since the case no longer reaches what it was written to test.'
      : undefined,
    gdUnitFailsOnPushErrors(project.value.path)
      ? pushErrorsFailedSentence(failedOnPushErrors(casePrinted))
      : undefined,
    walkStopped ? WALK_STOPPED_SENTENCE : undefined,
    countedLeaks.length > 0
      ? [
          heldNamed === undefined
            ? 'What the engine still held as it exited fails the run, as gdharness test judges it. engineArgs ["--verbose"] has the engine name what it held.'
            : `What the engine still held as it exited fails the run, as gdharness test judges it. ${heldNamed}`,
          selfTypedSentence(projectSelfTypedExports(project.value.path)),
        ]
          .filter((part) => part !== undefined)
          .join(' ')
      : undefined,
    ranAs.startsWith('warnings') && warnings.length === 0
      ? 'gdUnit4 exits 101 for orphan nodes when nothing failed, and this run printed no count of them: orphan reporting may be off in the project settings.'
      : notRunNote(notRun, readBoolean(args, 'failFast') === true),
  ];
}

function reportSuites(s: TestAnswer): Record<string, unknown> {
  const {
    casePrinted,
    classes,
    tally,
    declaredAndPrinted,
    engineEntries,
    engineEntriesShown,
    erring,
    listedAsUncaught,
    notRunIn,
    orphansIn,
    project,
    ranIn,
    report,
    run,
    uncaughtFolded,
    unclean,
  } = s;
  return {
    suites: unclean.map((suite) => ({
      name: suite.name,
      path: suite.path,
      tests: ranIn(suite),
      notRun: notRunIn(suite) > 0 ? notRunIn(suite) : undefined,
      undeclaredErrors: erring(suite.path).undeclared > 0 ? erring(suite.path).undeclared : undefined,
      declaredNotPrinted: erring(suite.path).notPrinted > 0 ? erring(suite.path).notPrinted : undefined,
      failures: suite.failures,
      errors: suite.errors,
      hookFailures:
        suite.hookFailures + suite.hookErrors > 0 ? suite.hookFailures + suite.hookErrors : undefined,
      skipped: suite.skipped,
      orphans: orphansIn(suite.path) > 0 ? orphansIn(suite.path) : undefined,
      time: suite.time,
    })),
    suitesPassed: report.suites.length - unclean.length,
    engineErrors: Math.max(0, run.log.count('error') - declaredAndPrinted),
    engineWarnings: run.log.count('warning'),
    engineEntries: engineEntriesShown.map((entry) =>
      listedAsUncaught.has(entry.index)
        ? { ...entry, detail: undefined, detailUnder: 'uncaughtScriptErrors' }
        : entry,
    ),
    engineEntriesOmitted:
      engineEntries.length > engineEntriesShown.length
        ? engineEntries.length - engineEntriesShown.length
        : undefined,
    ...printedCapped(
      tally,
      Math.max(0, uncaughtFolded.length - MOST_UNCAUGHT_ERRORS),
      casePrinted.errorsDropped,
    ),
    classes: withAddonClassesCounted(classes.payload, cachedClasses(project.value.path) ?? new Map()),
  };
}

export const TEST_TIMEOUT_MS = 600_000;

export function elsewhereIn(projectPath: string, asked: string): string {
  const wanted = asked.replace(/^res:\/\//, '').replace(/\/+$/, '');
  if (wanted === '' || existsSync(join(projectPath, wanted))) {
    return '';
  }
  const root = (wanted.split('/')[0] ?? '').toLowerCase();
  let near: string[];
  try {
    near = readdirSync(projectPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.toLowerCase() !== root)
      .map((entry) => entry.name)
      .filter((name) => name.toLowerCase().startsWith('test') || root.startsWith(name.toLowerCase()));
  } catch {
    return '';
  }
  const there = near.map((name) => `res://${name}`).join(' and ');
  return near.length === 0 ? '' : ` The project does have ${there}.`;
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
