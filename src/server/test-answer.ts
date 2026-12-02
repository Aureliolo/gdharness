/** Judging a test run and wording its answer. */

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

/**
 * About how many characters of JSON `project_test` gives the failing cases before it names the
 * rest without their detail. Every case is still named. Past this, nobody reads the reports in an
 * answer anyway, and the run that grows one this large is a single broken class failing everything.
 */
const FAILED_BUDGET = 1_000_000;

/**
 * The verdict part for what [param skipped] lists. Undefined when nothing was skipped.
 */
function skippedVerdict(skipped: readonly unknown[]): string | undefined {
  const count = skipped.length;
  if (count === 0) {
    return undefined;
  }
  return `${count === 1 ? 'one case' : `${String(count)} cases`} skipped with do_skip, so ${count === 1 ? 'it' : 'they'} never ran`;
}

/**
 * What a test run says about [param notRun] cases its suites counted and never ran.
 *
 * failFast is the usual reason and the only one with a remedy to give, so it is named only when it
 * was set: a run without it was told to leave it out, which it already had.
 */
export function notRunNote(notRun: number, failFast: boolean): string | undefined {
  if (notRun <= 0) {
    return undefined;
  }
  const cases = `${notRun} case${notRun === 1 ? '' : 's'}`;
  return failFast
    ? `This run stopped at the first failure in each suite it failed in, so ${cases} never ran and count as neither passed nor failed. Leave failFast out to run every case.`
    : `${cases} counted in ${notRun === 1 ? 'its suite' : 'their suites'} never ran and count as neither passed nor failed. failFast was not set, so it was not that: the suites below with notRun are the ones to read.`;
}

/**
 * The longest silence a test run cut off at its timeout may have had and still be called running,
 * whatever the timeout: half of it, and never more than this.
 */
const STALLED_AFTER_MS = 30_000;

/**
 * What the engine says of a script that failed only because one it depends on did. Kept in step with
 * `DEPENDED_FAILED` in src/godot/operations/script_check.gd.
 */
const DEPENDED_FAILED = 'Failed to compile depended scripts';

/**
 * [param errors] as the answer holds them: every error of a script's own in full, and the scripts
 * that failed only because one they depend on did as their paths alone.
 *
 * Each of those carries the same line, "Failed to compile depended scripts" at line 0, and a parse
 * error in a core script took nineteen of them down with it: about ten kilobytes of one sentence
 * nineteen times, under a first line that had already counted them.
 *
 * The errors a script has only because a class it uses did not resolve are kept apart under
 * `followFromUnresolved`: the engine reads the class as Variant, so every member used on it is
 * "not present on the inferred type", and a variable typed with it fails to parse the class
 * again. On game-b's tier those were all seventeen "more errors" beside five scripts that could
 * not resolve one class, and each goes with the fault or shows again once it is fixed.
 */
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

/**
 * The sentence after "wrote no report" saying what a run had finished before it ended: so many
 * suites, so many of them failing, and the one it was in. Empty for a run that never started one.
 */
export function finishedBeforeTheEnd(finished: number, failing: number, running: string | null): string {
  if (finished === 0 && running === null) {
    return '';
  }
  const got = suitesFinishedSaid(finished, failing);
  const listed = suitesListedSaid(finished, failing);
  return ` Before it ended, ${got}${running === null ? '' : `${finished === 0 ? ' and' : ', and'} ${running} was running`}${listed}.`;
}

/** The clause saying how many suites a run had finished and how many of them failed. */
function suitesFinishedSaid(finished: number, failing: number): string {
  return finished === 0
    ? 'no suite had finished'
    : `${finished === 1 ? 'one suite' : `${finished} suites`} finished${failing === 0 ? '' : finished === 1 ? ', with failures' : `, ${failing} of them with failures`}`;
}

/** The clause saying where the finished suites are listed, empty when none finished. */
function suitesListedSaid(finished: number, failing: number): string {
  return finished === 0
    ? ''
    : `. ${finished === 1 ? 'It is' : 'They are'} under suitesFinished${failing === 0 ? '' : ', with the failing cases under suitesFailing'}, so a run of the rest need not repeat ${finished === 1 ? 'it' : 'them'}`;
}

/**
 * The sentence for a run gdUnit4 stopped at discovery, naming each script it could not load with
 * its first error. Every error is under `scriptErrors` beside it. The suites that did load are
 * said not to have run, because a caller reading "script errors" took the rest of the tier as
 * having passed.
 *
 * The scripts with an error of their own come first, and those that failed only because a script
 * they depend on did are named after them as the consequence. One unused parameter, with warnings
 * treated as errors, took four scripts down with it, and listing all five by path put the only one
 * worth opening third, between four copies of "Failed to compile depended scripts" at line 0.
 *
 * Ahead of all of them come [param origins], the scripts declaring a class the others could not
 * resolve, which gdUnit4 never names, and the scripts that failed on that class are grouped after
 * each as its consequence.
 */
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
  // A declaring script that itself could not resolve a class is a step on the way, and the one
  // that failed on something else is the one to open, so it is named first.
  const first = [...new Map(origins.map((origin) => [origin.path, origin])).values()].toSorted(
    (a, b) => Number(unresolvedClassIn(a.message) !== null) - Number(unresolvedClassIn(b.message) !== null),
  );
  const causesSaid = causesSaidIn(causes, first, unconfirmed);
  const around = scriptErrorsAround({
    dependents,
    causeCount: causes.size,
    ownCount: own.length,
    consequenceCount: consequences.length,
    // Counted with the declaring scripts gdUnit4 did not name, so the head and the verdict beside it,
    // which counts every script with an error, give one number for one run.
    unnamed: first.length,
    scripts,
  });
  return [around.opening, causesSaid, around.following, around.rest, around.after]
    .filter((part) => part !== '')
    .join(' ');
}

/** [param error]'s script and line, as the notes about script errors name it. */
function scriptErrorAt(error: ScriptError): string {
  return error.line === null ? error.path : `${error.path}:${error.line}`;
}

/** [param text] ended with a full stop unless it already ends a sentence. */
function sentenceOf(text: string): string {
  return `${text}${/[.!?]\)?$/.test(text) ? '' : '.'}`;
}

/** What a script-errors note says about the scripts that caused the others to fail. */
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

/** The sentences of a script-errors note that count scripts and errors rather than naming them. */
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

/** The sentences saying how many more errors there are and where they are listed. */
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

/** The opening sentence of a script-errors note: that no tests ran and how many scripts did not load. */
function scriptsNotLoadedSaid(counts: ScriptErrorCounts): string {
  const { unnamed, scripts } = counts;
  return unnamed === 0
    ? `No tests ran: gdUnit4 could not load ${scripts === 1 ? 'one script' : `${scripts} scripts`} while looking for suites, and it runs no suite at all when one fails to load.`
    : `No tests ran: ${scripts + unnamed} scripts did not compile, and gdUnit4 runs no suite at all when one fails to load. It could not load ${scripts === 1 ? 'one' : scripts} of them while looking for suites, and ${unnamed === 1 ? 'the one it did not name comes' : `the ${unnamed} it did not name come`} first.`;
}

/**
 * What a test run is told when the autoload [param at] did not compile: the first error the engine
 * raised compiling, which is where to look, and why nothing the suites said is a result.
 * [param stoppedEarly] is whether the run was stopped on reading it, or had ended before it was read.
 */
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
  // The engine ends most of its messages with a full stop of its own, some inside a parenthesis.
  const stop = /[.!?]\)?$/.test(where) ? '' : '.';
  return `No result counts: the autoload ${at.name} (${at.path}) did not compile${where}${stop}${more}${dependents} Every suite runs with the autoloads, so a case calling into a script that did not compile fails the same way on every pass, and one waiting in a loop for the call to succeed never ends. ${ended}. script_diagnostics checks a script without running anything.`;
}

/** How many identical script errors, the last thing a run printed among them, make a loop. */
const LOOPING_AFTER = 100;

/**
 * The script error a run was repeating when it was killed, or null: the last entry it printed, when
 * that is a script error raised at the same place at least [constant LOOPING_AFTER] times. A run
 * printing it that often had not stopped and was not getting anywhere either.
 *
 * The kill can land while the engine prints the error once more, so the last copy can arrive
 * without the lines under it. On a Windows runner it came with no `at` line, and measured against
 * that copy a loop printed 1,767 times counted one, so the place is read off the last whole copy.
 */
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

/**
 * What a run gdUnit4 exited 100 for is called, from its report's counts, hooks included.
 *
 * gdUnit4 exits 100 for a failed assertion and for a case a script error ended alike. A run whose
 * only fault was a script error was called one of failures beside failures 0, and the reader went
 * looking among the assertions. A failed before() or after() is named on its own, because the counts
 * beside the verdict are of cases: a suite whose only fault was its before() was called one of
 * failures beside failures 0.
 */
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

/**
 * What a test run killed at [param timeoutMs] is called, from how long it had printed nothing.
 *
 * Hung is a claim about the run, that it had stopped, and it sends a reader looking for a deadlock
 * in the last suite named. A run printing a passing case every few milliseconds up to the kill had
 * not stopped, and what it wants is a longer timeoutMs or a narrower path. So hung is kept for a
 * run that had been silent for half the timeout, or for thirty seconds of a long one, and anything
 * else is a run the limit cut off while it was going. A run that ended repeating one script error,
 * [param repeating], is named for that instead: it printed up to the kill without getting anywhere,
 * and the advice to give it longer had a session retrying a run that could never finish.
 *
 * A run that printed nothing at all, [param printedAnything] false, under a limit shorter than
 * thirty seconds may still have been starting the engine: a timeoutMs of 1 was called hung, which
 * sent a caller who meant seconds after a deadlock in a run that had not begun.
 */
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

/** How many distinct undeclared engine errors a test run's answer names, the first kept. */
const MOST_UNDECLARED_ERRORS = 20;

/**
 * Whether the project leaves gdUnit4 failing a case on a script error, which it does unless its
 * `report/godot/script_error` setting is turned off.
 */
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

/**
 * What to say about script errors printed in a run whose every case passed, or nothing.
 *
 * gdUnit4 catches script errors with a logger written in GDScript, and a stack overflow is raised
 * at the deepest call the engine allows, where that logger cannot be called. The case then passes
 * on whatever the faulted call returned, beside thousands of engine errors, and the run exits 0.
 */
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

/** How many distinct script errors no case failed on an answer lists in full. */
const MOST_UNCAUGHT_ERRORS = 20;

/**
 * What a test run printed more of than its answer keeps, as the answer says it, or nothing when it
 * reached no bound. Below the bounds every list and count is read off the whole run. [param
 * uncaughtOmitted] is how many uncaught script errors the answer counts and does not list, and
 * [param errorsDropped] how many engine errors and warnings its log held past the most kept.
 */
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

/** The engine of a test run, with the way to wait for it and to stop it. */
export type SpawnedTest = SpawnedGame & { readonly settled: Promise<void>; readonly stop: () => void };

/** What a test run ran as: the first of the reasons its result does not count, else the engine's own word. */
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

/** The sentence a test run that wrote no report opens its answer with, by the first reason that holds. */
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

/** A test run whose engine has ended. */
export interface TestRan extends TestPrepared {
  run: SpawnedTest;
  /** What the piped streams said, read as the run's log let each entry go. */
  tally: TestRunTally;
  timedOut: boolean;
  /** Why the engine was ended for printing past the limit a log may hold, or null when it was not. */
  capped: string | null;
  silentForMs: number;
  saidAnything: boolean;
  autoloaded: ReturnType<typeof scriptsAutoloaded>;
  stopped: { for: { name: string; path: string } | null };
}

/** A test run whose report and logs are read. */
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

/** A test run whose engine log is judged. */
interface TestJudged extends TestReadOut {
  engineEntries: ReturnType<typeof foldedRepeats>;
  exitCode: SpawnedTest['exitCode'];
  /** The script errors no case failed on, or none when the run is not judged on them. */
  uncaught: TestRunTally['uncaught'] | null;
  nothingRan: ReturnType<typeof whyNoReport> | null;
  hung: boolean;
  printedErrors: ScriptError[];
  declaring: Awaited<ReturnType<typeof originsOf>>;
  scriptErrors: ScriptError[];
  ranAs: string;
}

/** A test run whose verdict is worded. */
interface TestWorded extends TestJudged {
  verdict: string;
  missingNote: string | undefined;
  savesNote: string | undefined;
  printedLines: { printed?: string[]; printedOmitted?: number };
}

/** A test run that wrote a report. */
interface TestWithReport extends TestWorded {
  report: TestReport;
}

/** An engine error no suite declared, folded with how often it printed. */
interface UndeclaredError {
  suite: string | undefined;
  case: string | undefined;
  text: string;
  warning: true | undefined;
  times: number | undefined;
}

/** A declared engine error or warning the case never printed. */
interface DeclaredNotPrinted {
  suite: string;
  case: string;
  text: string;
  warning: boolean | undefined;
  printedInstead: string | undefined;
}

/** A test run whose printed engine errors are judged against what the suites declared. */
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

/** A test run with everything its answer is put together from. */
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
  /** The suites asked for that never started or never finished, as gdharness test says it. */
  suitesNotRun: string[];
  declaredAs: string;
  rowsMismatched: { test: string; reason: string }[];
  casesUnrunnable: { test: string; reason: string }[];
  /**
   * The cases, rows and suites skipped with do_skip, how many cases never ran for it, and `cut` where
   * the reason was cut off.
   */
  casesSkipped: { test: string; reason: string }[];
  engineEntriesShown: ReturnType<typeof foldedRepeats>;
}

/**
 * A test run's answer with its scratch folder gone. A run that did not pass keeps its engine log
 * in a folder of its own and names it, since a crash's backtrace is in no other place.
 */
export function withoutPassedLog(answered: ToolResponse, userData: string, engineLog: string): ToolResponse {
  const texts = answered.content.filter((part) => part.type === 'text');
  const shown = texts.at(-1);
  let payload: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = shown === undefined ? null : JSON.parse(shown.text);
    payload = isRecord(parsed) ? parsed : null;
  } catch {
    // Not an answer with fields: nothing to name the log in.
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

/** The files the script errors name, found only on a run that stopped on a class it could not resolve. */
async function declaringOrigins(
  printedErrors: readonly ScriptError[],
  projectPath: string,
  engine: string,
): Promise<Awaited<ReturnType<typeof originsOf>>> {
  // So the engine is started again for nothing on any other answer.
  if (!printedErrors.some((error) => unresolvedClassIn(error.message) !== null)) {
    return { origins: [], unconfirmed: [] };
  }
  return await originsOf(printedErrors, declaredClasses(projectPath), checkWithEngine(engine, projectPath));
}

/** Why a test run was ended before its engine finished, or null when it was not. */
function cutShortBy(read: TestReadOut): { readonly verdict: string; readonly hung: boolean } | null {
  const { tally, timedOut, timeoutMs, silentForMs, saidAnything } = read;
  return timedOut
    ? timedOutVerdict(timeoutMs, silentForMs, repeatingScriptError(tally.repeats), saidAnything)
    : null;
}

/** A test run's engine log and console judged: what it printed, how it exited and what the verdict is. */
export async function testJudged(server: GodotServer, read: TestReadOut): Promise<ToolResponse> {
  const { run, asked, timedOut, capped, engine, project, notCompiled, report, tally } = read;
  // An engine ended for printing too much is judged as one cut off by the limit.
  const cutOff = timedOut || capped !== null;
  // A verbose run's additions are ordinary lines, the leaked instances and the resources still in
  // use at exit among them, and they are what the flag was passed for. The tally took them so.
  const engineEntries = tally.engine.result();
  const verdicts: Readonly<Record<number, string>> = {
    0: 'passed',
    100: failedVerdict(report),
    // Named rather than left as the bare word: with no errors and no failures, gdUnit4 reaches
    // this state for orphan nodes and nothing else, and "warnings" on its own sent a session
    // guessing and re-running a tier that takes minutes to find out which kind it meant.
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
  // Before the exit code, because gdUnit4 leaves it at zero for a run that found nothing to do,
  // and `passed` is the one word a skimming reader must never be handed for one of those. Read off
  // every line, as the counts are: the newest two hundred lost an early suite's orphans, and with
  // them the warning, on any tier that printed a line per case.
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

/** A test run's verdict worded beside what was missing, the saves and the lines it was asked to echo. */
function testVerdict(server: GodotServer, judged: TestJudged): ToolResponse {
  const { project, asked, missing, tally, nothingRan, ranAs } = judged;
  const nothingAt = missing.join(' and ');
  // gdUnit4's passed is about the paths that were there, and a run of fewer is not called one.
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
  // Said on every answer from a run whose saves could not be moved, whichever way it ended: a
  // tier that failed still wrote wherever it wrote, and the run that found nothing to do is the
  // one exception, since it never started a game.
  const savesNote = savesStayPut() && nothingRan === null ? SAVES_NOT_MOVED_NOTE : undefined;
  // Asked for by name, on a pass as much as a failure: a probe suite measuring something had to
  // fail an assertion to carry its numbers back, since a passing answer holds nothing it printed.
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

/** The answer of a test run that wrote no report, or on to the one that did. */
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
  // What finished before a run without a report ended, which only the console holds: a run cut
  // off by its timeout or by the client otherwise answers nothing of the suites it got through.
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
    // Kept in the project when nobody is left to read the answer, for the next run there to
    // hand back: the client that cut this call off is the one that will ask again.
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

/** The answer of a test run that wrote a report, judged against what the engine printed. */
export function testReported(server: GodotServer, reported: TestWithReport): ToolResponse {
  const { tally, casePrinted, uncaught, report } = reported;
  const { failed, briefed } = failedWithin(failedCases(report), FAILED_BUDGET);
  // What the report cannot say. gdUnit4 decides the run's state on orphan nodes and writes none
  // of that into its XML, so a tier that passed every case and left nodes behind arrived as the
  // word "warnings" and nothing else: no failure, no entry, nothing naming a suite. Read off
  // what it printed, which is where the counts are.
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
  // A suite that passed every case has nothing to say that the totals do not, and a whole tier
  // of them is most of the answer: a hundred and three clean suites came back as fifteen
  // kilobytes of names and timings around the one line saying it passed. Counted instead, so the
  // answer is the size of what went wrong.
  // Judged as gdharness test judges them, so a suite the tool passes is one gdharness test passes: an
  // engine error a suite did not declare fails it, and so does one it declared and never printed.
  const judgedErrors = casePrinted.judged;
  // Less those already under uncaughtScriptErrors, and folded with how often each was printed: a
  // stack overflow prints an error for every frame, and came back as a thousand entries.
  const uncaughtTexts = uncaught?.texts ?? new Set<string>();
  // Less the script errors a case erred on, which are that case's failure under failed. Named here
  // as well, one null call was counted twice and its note advised declaring it.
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
  // By suite, each suite's in the order printed: the suites do not run in the same order on every
  // platform, and the same run listed them one way on Windows and the other on Linux.
  const bySuite = (a: { suite: string | undefined }, b: { suite: string | undefined }): number => {
    const [left, right] = [a.suite ?? '', b.suite ?? ''];
    return left < right ? -1 : left > right ? 1 : 0;
  };
  const undeclaredAll = [...undeclaredFolded.values()].toSorted(bySuite).map((error) => ({
    ...error,
    times: error.times > 1 ? error.times : undefined,
  }));
  const undeclaredErrors = undeclaredAll.slice(0, MOST_UNDECLARED_ERRORS);
  // Off the piped streams rather than the engine's log file, which has stopped taking lines by
  // the time the engine reports what it still holds at exit.
  const leakedAtExit = [...tally.leaked];
  // Listed all the same, and not counted: the engine's shutdown stopped before freeing them.
  const walkStopped = leakedAtExit.length > 0 && tally.walk.result();
  const countedLeaks = walkStopped ? [] : leakedAtExit;
  // Named in a sentence, since engineEntries keeps the newest lines and a verbose engine prints
  // one for every object it held: a game's leak was 1251 of them.
  const heldNamed = countedLeaks.length > 0 ? tally.held.result() : undefined;
  // A declared text matches the whole line, so one declaring the start of a message that ends in
  // a number reads as both never printed and undeclared, and nothing said the two were one line.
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

/** The answer of a test run that wrote a report, from the cases it ran and the errors it printed. */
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
  // Errors only, since what this is taken from is the log's count of errors.
  const declaredAndPrinted = casePrinted.declaredErrors;
  // Read off the console, which prints a case a suite inherits under that suite: gdUnit4's report
  // writes it under the suite declaring it, so the inheriting one read a case short of what it
  // discovered, and that case was answered as never run beside a run that ran it.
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
  // A hook that failed is counted on its suite and named nowhere in the report, so it is read off
  // what the run printed. It was answered as no failure at all, and the suite as passed.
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
  // gdUnit4 stops a suite at its first failing case unless told otherwise, which is what
  // `failFast` asks for. The counts are then of what ran, and the cases after the failure are
  // neither passes nor failures. Unsaid, that reads as a tier where each run finds one more
  // fault than the last: a project fixing what was named and running again met the next case
  // along three times in one afternoon, and read its own suite as flaky.
  const notRun = report.suites.reduce((sum, suite) => sum + notRunIn(suite), 0);
  // Folded the way engineEntries is, from a subset of the same entries, so each folded entry here
  // has the first index its counterpart there has.
  const uncaughtFolded = uncaught?.folded.result() ?? [];
  const listedAsUncaught = new Set(uncaughtFolded.slice(0, MOST_UNCAUGHT_ERRORS).map((entry) => entry.index));
  const notApplied = ignoredYetRan(report, ignored);
  const rowsIgnored = tally.rowsIgnored.result();
  const ignoreAt = ignoredLeftOutAt(report, ignored, declaredUnder, rowsIgnored);
  const ignoreRead = leftOutNamed(ignoreAt);
  // What either the request's ignore or the selection's own left out, by the suite's path: two
  // suites of one file name are two suites.
  const leftOutByPath = new Set([...ignoreAt.leftOut.keys(), ...(selection.value?.ignore ?? [])]);
  const leftOutWhole = (suite: string, func: string): boolean =>
    leftOutByPath.has(`${suite}:${func}`) ||
    [...leftOutByPath].some((one) => one.startsWith(`${suite}:${func}:`));
  // gdUnit4 opens a suite whenever discovery leaves it a row, and the runner says which rows it left
  // out of a suite it loaded. A suite so loaded that never opened holds, beside those rows, only
  // cases with no row to run.
  const loadedYetUnopened = (suite: { path: string }): boolean =>
    casePrinted.suites.get(suite.path) === undefined &&
    [...rowsIgnored].some((row) => row.startsWith(`${suite.path} > `));
  // A bare case name is already answered under ignoreNotApplied, with the form that would work.
  const unmatched = ignoreRead.unmatched.filter((entry) => !notApplied.some((one) => one.entry === entry));
  // A case read from its file that gdUnit4 never reported, which is a run of less than was asked
  // for. A parameterised case is reported under its name and its parameters.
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
  // A suite that ran and passed can still leave a case it declares unrun, and gdUnit4 says nothing
  // of it: a parameterised case whose list of rows is empty is never run, and the run was
  // answered passed. Read off the console, as gdharness test judges it.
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
  // The constant's shape is given only in the documentation, which a caller of the tool does not
  // see, so the note was advice to fill in a constant nothing described.
  const firstUndeclared = undeclaredErrors[0];
  const declaredAs =
    firstUndeclared?.case === undefined
      ? ''
      : ` A suite declaring none yet does it as const ${firstUndeclared.warning === true ? 'GDHARNESS_EXPECTED_WARNINGS' : 'GDHARNESS_EXPECTED_ERRORS'}: Dictionary = ${JSON.stringify({ [funcOf(firstUndeclared.case)]: [firstUndeclared.text] })}, keyed by case function, or by before and after for the suite's own hooks.`;
  // gdUnit4 prints such a row passed, then skips it, and the run was answered passed.
  const rowsMismatched = casePrinted.mismatched.map((row) => ({
    test: `${row.suite} > ${row.name}`,
    reason: row.reason,
  }));
  // The same for a case gdUnit4 cannot run as declared, which it counts skipped beside a pass.
  const casesUnrunnable = casePrinted.unrunnable.map((one) => ({
    test: `${one.suite} > ${one.name}`,
    reason: one.reason,
  }));
  // A case or row skipped with do_skip never ran either.
  const casesSkipped = casePrinted.skipped.map((one) => ({
    test: `${one.suite} > ${one.name}`,
    reason: one.reason,
  }));
  // A suite the runner was handed that printed no start or no end, which exits 0 beside the suites
  // that ran. A suite with no case, or every case of it left out, is one gdUnit4 has nothing to run
  // in. A case counts as left out by its rows when the runner said it left out any: gdUnit4 opens
  // a suite whenever discovery leaves it a row, so a suite that never opened kept none.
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

/** The answer of a test run that wrote a report, put together from what was judged. */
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

/** Whether a test run passed, which every check below can fail. */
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
    // A report with no cases in it is a run where nothing ran, which exits 0 and was answered
    // passed beside a verdict saying no test cases were found.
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

/** The verdict of a test run, with each kind of undeclared or missing result named once. */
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
      // gdUnit4's word for the exit, which is not the run's when something below fails it.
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

/** The lists a test run names when something it was asked for did not run as asked. */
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

/** The counts of a test run, and what it failed, left behind or ignored. */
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
    // Alongside `failed` rather than folded into it: a suite that left nodes behind failed
    // nothing, and an agent reading `failed` for what to fix must not find a passing test in it.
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

/** The note of a test run, one sentence for each reason it is not a plain pass. */
function reportNote(s: TestAnswer): Record<string, unknown> {
  return {
    // The word on its own was the whole answer, and it named neither what was warned nor where.
    note:
      [...notRunNotes(s), ...ignoredNotes(s), ...engineNotes(s)]
        .filter((part) => part !== undefined)
        .join(' ') || undefined,
  };
}

/** The sentences of a test run's note about what was asked for and did not run. */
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

/** The sentences of a test run's note about scripts that are no suite, cut reports and ignore entries. */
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

/** The sentences of a test run's note about what the engine printed and what it still held. */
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

/** The suites of a test run that were not clean, and what the engine itself printed. */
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
      // Only when they differ, and named rather than left to be inferred from the counts: a
      // suite that stopped has cases nobody ran, and they are neither passes nor failures.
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
    // Less the ones a suite declared and printed, which are the run going as written, and the
    // lines of skip reasons, which gdUnit4 printed as text.
    engineErrors: Math.max(0, run.log.count('error') - declaredAndPrinted),
    engineWarnings: run.log.count('warning'),
    // An entry already under uncaughtScriptErrors is named here without its detail again: a stack
    // overflow's backtrace is most of an answer, and it was carried twice.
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

/** How long a project_test run may take when timeoutMs is not given. */
export const TEST_TIMEOUT_MS = 600_000;

/**
 * Where a run that found nothing might have meant instead, as a sentence, or nothing to add.
 *
 * A test path that is not there is usually one letter off one that is: `test` against `tests` is
 * the whole of what this tool's default and the plural convention disagree about, and the caller
 * who met it read a clean exit as a green tier. Only directories that are actually there are
 * named, and only when the one asked for is not, so a project whose suites are simply empty is
 * never told where else to look.
 */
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

/** What every step of a test run knows once the project and the paths asked for are read. */
export interface TestBase {
  args: OperationParams;
  project: { value: { path: string; file: string } };
  paths: string[];
}

/** A test run whose flags are checked and whose paths are sorted into present and missing. */
export interface TestFlags extends TestBase {
  flags: Extract<Checked<readonly string[]>, { ok: true }>;
  missing: string[];
  scripts: ProjectScripts;
  present: string[];
  asked: ReturnType<ProjectScripts['searchedAsTold']>;
}

/** A test run whose paths hold no script that is no suite. */
export interface TestCollected extends TestFlags {
  uncollected: ReturnType<ProjectScripts['uncollectedUnder']>;
}

/** A test run whose cases are chosen and whose engine is found. */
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

/** A test run whose class cache is rebuilt and whose imports are done. */
export interface TestScanned extends TestEngine {
  began: number;
  classes: Extract<HeadlessOutcome, { ok: true }>;
  rebuiltAt: number;
  importedAt: number;
  scanned: ReturnType<typeof scanWaitAnswer>;
}

/** A test run whose command line and files are made. */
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
