import { basename } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { failedCases, failedWithin } from '../failed-cases.js';
import { orphansLeftSaid } from '../gdunit-console.js';
import { ignoredLeftOutAt, ignoredYetRan, leftOutNamed } from '../ignored-tests.js';
import type { TestReport } from '../junit.js';
import { funcOf } from '../run-printed.js';
import type { GodotServer } from '../server.js';
import { suiteNotRunFault } from '../suite-judge.js';
import { MOST_ENGINE_ENTRIES } from './run-output.js';
import { MOST_UNCAUGHT_ERRORS, reportAnswer } from './test-report-answer.js';
import type { TestErrorsJudged, TestWithReport } from './test-stages.js';

const FAILED_BUDGET = 1_000_000;

const MOST_UNDECLARED_ERRORS = 20;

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
