import { withAddonClassesCounted } from '../addon-counts.js';
import type { ToolResponse } from '../answer-json.js';
import { cachedClasses } from '../class-cache.js';
import { declaringAdvice, failedOnPushErrors, pushErrorsFailedSentence } from '../declared-errors.js';
import { projectSelfTypedExports, selfTypedSentence, WALK_STOPPED_SENTENCE } from '../engine-leaks.js';
import { gdUnitFailsOnPushErrors } from '../project-settings.js';
import { ERRORS_KEPT } from '../run-read.js';
import type { GodotServer } from '../server.js';
import { NOT_SUITES_NOTE, notRunSaid, notSuitesVerdict, unmatchedSaid } from '../test-split.js';
import { DISTINCT_KEPT, type TestRunTally } from '../test-tally.js';
import { readBoolean } from '../tool-args.js';
import type { TestAnswer } from './test-stages.js';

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

export const MOST_UNCAUGHT_ERRORS = 20;

export function printedCapped(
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

export function reportAnswer(server: GodotServer, s: TestAnswer): ToolResponse {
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
