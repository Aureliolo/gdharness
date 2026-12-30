import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { withAddonClassesCounted } from '../addon-counts.js';
import type { ToolResponse } from '../answer-json.js';
import { callSignal } from '../call-signal.js';
import { cachedClasses } from '../class-cache.js';
import { keepCutTestRun } from '../cut-test-run.js';
import { errorMessage } from '../errors.js';
import { failedCases, failedWithin } from '../failed-cases.js';
import { parseJUnit, type TestReport } from '../junit.js';
import { SAVES_NOT_MOVED_NOTE, savesStayPut } from '../launch.js';
import type { DeclaredSuite } from '../project-scripts.js';
import type { GodotServer } from '../server.js';
import { shippedGutRunner } from '../setup.js';
import { caseIgnored } from '../test-split.js';
import { howItExited } from './run-facts.js';
import { MOST_ENGINE_ENTRIES } from './run-output.js';
import { repeatingScriptError, timedOutVerdict } from './test-endings.js';
import { MOST_UNCAUGHT_ERRORS, printedCapped } from './test-report-answer.js';
import { autoloadNotCompiledNote, foldedScriptErrors } from './test-script-errors.js';
import type { TestRan, TestScanned } from './test-stages.js';

export const GUT_CASES_VARIABLE = 'GDHARNESS_GUT_CASES';

const FAILED_BUDGET = 1_000_000;

export function gutCasesFile(userData: string): string {
  return join(userData, 'gut-cases.json');
}

function reportFile(userData: string): string {
  return join(userData, 'junit', 'results.xml');
}

function askedSuites(run: TestScanned): DeclaredSuite[] {
  const paths = run.selection.value?.suites ?? run.asked;
  const suites = paths.flatMap((path) =>
    path.endsWith('.gd') ? (run.scripts.suite(path) ?? []) : run.scripts.suitesUnder([path]),
  );
  return [...new Map(suites.map((suite) => [suite.path, suite])).values()];
}

export function gutArguments(run: TestScanned, userData: string): string[] {
  const suites = askedSuites(run);
  const ignored = run.args['ignore'] === undefined ? [] : [run.args['ignore']].flat().map(String);
  writeFileSync(
    gutCasesFile(userData),
    JSON.stringify({
      keep: run.selection.value?.selected.map((one) => `${one.suite}:${one.test}`) ?? null,
      drop: suites.flatMap((suite) =>
        suite.cases
          .filter((test) => caseIgnored(suite.path, test, ignored))
          .map((test) => `${suite.path}:${test}`),
      ),
    }),
  );
  mkdirSync(join(userData, 'junit'));
  return [
    '-s',
    shippedGutRunner(),
    '-gexit',
    '-gdisable_colors',
    // Empty values, so that a .gutconfig.json cannot add to the run or narrow it.
    '-gdir=',
    `-gtest=${suites.map((suite) => suite.path).join(',')}`,
    '-gselect=',
    '-ginner_class=',
    '-gunit_test_name=',
    `-gjunit_xml_file=${reportFile(userData)}`,
  ];
}

// GUT names a suite by its script under res://, with .InnerClass after it, and writes no package.
function placed(report: TestReport): TestReport {
  return {
    ...report,
    suites: report.suites.map((suite) => {
      const [, file = suite.name, inner = ''] = /^(.*\.gd)(?:\.(.+))?$/.exec(suite.name) ?? [];
      const name = [basename(file, '.gd'), inner].filter((part) => part !== '').join('.');
      return {
        ...suite,
        name,
        path: `res://${file}`,
        cases: suite.cases.map((one) => ({ ...one, suite: name })),
      };
    }),
  };
}

function casesNotRun(run: TestRan, report: TestReport): string[] {
  const ignored = run.args['ignore'] === undefined ? [] : [run.args['ignore']].flat().map(String);
  const chosen = run.selection.value;
  const wanted = (path: string, test: string): boolean =>
    !caseIgnored(path, test, ignored) &&
    (chosen === null || chosen.selected.some((one) => one.suite === path && one.test === test));
  return askedSuites(run).flatMap((suite) =>
    (suite.classes ?? []).flatMap((declared) => {
      const name = [basename(suite.path, '.gd'), declared.name].filter((part) => part !== '').join('.');
      const ran = report.suites.find((one) => one.path === suite.path && one.name === name);
      return declared.cases
        .filter((test) => wanted(suite.path, test) && ran?.cases.some((one) => one.name === test) !== true)
        .map((test) => `${name}:${test}`);
    }),
  );
}

interface Judged {
  readonly report: TestReport | null;
  readonly reportProblem: string | null;
  readonly notRun: readonly string[];
  readonly endedBy: string | null;
  readonly hung: boolean;
  readonly running: string | null;
}

// What gut_listed.gd noted last: the script, with the test it was in.
function runningIn(userData: string): string | null {
  try {
    return readFileSync(join(userData, 'gut-running.txt'), 'utf8') || null;
  } catch {
    return null;
  }
}

function judged(run: TestRan): Judged {
  const notCompiled = run.stopped.for ?? run.tally.notCompiled;
  let report: TestReport | null = null;
  let reportProblem: string | null = null;
  if (notCompiled === null) {
    try {
      report = placed(parseJUnit(readFileSync(reportFile(run.userData), 'utf8')));
    } catch (error) {
      reportProblem = errorMessage(error);
    }
  }
  const cut = run.timedOut
    ? timedOutVerdict(
        run.timeoutMs,
        run.silentForMs,
        repeatingScriptError(run.tally.repeats),
        run.saidAnything,
      )
    : null;
  const endedBy =
    notCompiled === null
      ? (run.capped ?? cut?.verdict ?? null)
      : `the autoload ${notCompiled.name} (${notCompiled.path}) did not compile, so no result counts`;
  return {
    report,
    reportProblem,
    notRun: report === null ? [] : casesNotRun(run, report),
    endedBy,
    hung: cut?.hung ?? false,
    running: report === null && notCompiled === null ? runningIn(run.userData) : null,
  };
}

function counted(count: number, one: string, many: string): string | undefined {
  return count === 0 ? undefined : count === 1 ? `one ${one}` : `${String(count)} ${many}`;
}

function verdictOf(run: TestRan, read: Judged): { passed: boolean; verdict: string } {
  const { report, endedBy } = read;
  const exitCode = run.run.neverStarted === true ? null : run.run.exitCode;
  const found = [
    endedBy ?? undefined,
    endedBy === null && report === null ? `no report (${howItExited(run.run)})` : undefined,
    read.running === null ? undefined : `while running ${read.running}`,
    counted((report?.failures ?? 0) + (report?.errors ?? 0), 'case failed', 'cases failed'),
    counted(run.tally.uncaught.count, 'script error', 'script errors'),
    counted(report?.skipped ?? 0, 'case pending, so it never ran', 'cases pending, so they never ran'),
    read.notRun.length > 0 ? `not run: ${read.notRun.join(', ')}` : undefined,
    report?.tests === 0 ? 'no test ran' : undefined,
    run.missing.length > 0 ? `nothing at ${run.missing.join(' and ')}` : undefined,
  ].filter((part) => part !== undefined);
  if (found.length === 0 && exitCode !== 0) {
    found.push(howItExited(run.run));
  }
  return { passed: found.length === 0, verdict: found.join('; ') || 'passed' };
}

function noteOf(run: TestRan, read: Judged, verdict: string): string | undefined {
  const notCompiled = run.stopped.for ?? run.tally.notCompiled;
  const notes = [
    notCompiled === null
      ? undefined
      : autoloadNotCompiledNote(
          notCompiled,
          foldedScriptErrors(run.tally.compileErrors),
          run.stopped.for !== null,
        ),
    notCompiled === null && read.report === null
      ? `GUT wrote no report (${read.reportProblem ?? verdict}); the verdict is ${verdict}.`
      : undefined,
    read.notRun.length > 0
      ? 'GUT never ran what testsNotRun names, and the run is not called passed: a script that did not load, a should_skip_script or a test taking two parameters does that.'
      : undefined,
    (read.report?.skipped ?? 0) > 0 ? 'What casesSkipped names is pending in GUT.' : undefined,
    run.missing.length > 0
      ? `Nothing at ${run.missing.join(' and ')}, so only ${run.asked.join(', ')} ran.`
      : undefined,
  ].filter((part) => part !== undefined);
  return notes.length === 0 ? undefined : notes.join(' ');
}

function reportFields(report: TestReport): Record<string, unknown> {
  const { failed, briefed } = failedWithin(failedCases(report), FAILED_BUDGET);
  const unclean = report.suites.filter((suite) => suite.failures + suite.errors + suite.skipped > 0);
  const skipped = report.suites.flatMap((suite) =>
    suite.cases
      .filter((one) => one.status === 'skipped')
      .map((one) => ({ test: `${suite.path ?? ''} > ${one.name}`, reason: one.detail ?? 'pending' })),
  );
  return {
    casesSkipped: skipped.length > 0 ? skipped : undefined,
    tests: report.tests,
    failures: report.failures,
    errors: report.errors,
    skipped: report.skipped,
    time: report.time,
    failed,
    failedWithoutDetail: briefed > 0 ? briefed : undefined,
    suites: unclean.map(({ name, path, tests, failures, errors, skipped: pending, time }) => ({
      name,
      path,
      tests,
      failures,
      errors,
      skipped: pending,
      time,
    })),
    suitesPassed: report.suites.length - unclean.length,
  };
}

function answerOf(run: TestRan, read: Judged): Record<string, unknown> {
  const { passed, verdict } = verdictOf(run, read);
  const { tally } = run;
  const uncaught = tally.uncaught.folded.result();
  const entries = tally.engine.result();
  const echoed = tally.echoed?.result();
  const ended = Date.now();
  return {
    engineNote: run.engine.note ?? undefined,
    passed,
    verdict,
    ...(run.missing.length > 0 ? { missing: run.missing } : {}),
    ...(read.notRun.length > 0 ? { testsNotRun: read.notRun } : {}),
    ...(run.timedOut ? { timedOut: true, hung: read.hung, silentForMs: run.silentForMs } : {}),
    exitCode: run.run.neverStarted === true ? null : run.run.exitCode,
    exitSignal: run.run.exitSignal ?? undefined,
    tookMs: ended - run.began,
    tookMsBy: {
      classes: run.rebuiltAt - run.began,
      import: run.importedAt - run.rebuiltAt,
      engine: ended - run.importedAt,
    },
    ...(read.report === null
      ? { tests: 0, arguments: run.cmdArgs, entries: tally.entriesWithout([], 60) }
      : reportFields(read.report)),
    uncaughtScriptErrors: uncaught.length > 0 ? uncaught.slice(0, MOST_UNCAUGHT_ERRORS) : undefined,
    engineErrors: run.run.log.count('error'),
    engineWarnings: run.run.log.count('warning'),
    engineEntries: read.report === null ? undefined : entries.slice(-MOST_ENGINE_ENTRIES),
    ...(echoed === undefined ? {} : { printed: echoed.entries.map((entry) => entry.text) }),
    ...printedCapped(tally, Math.max(0, uncaught.length - MOST_UNCAUGHT_ERRORS)),
    savesNote: savesStayPut() ? SAVES_NOT_MOVED_NOTE : undefined,
    note: noteOf(run, read, verdict),
    ...run.scanned,
    ...run.windowSaid,
    classes: withAddonClassesCounted(run.classes.payload, cachedClasses(run.project.value.path) ?? new Map()),
  };
}

export function gutAnswer(server: GodotServer, run: TestRan): ToolResponse {
  const read = judged(run);
  if (read.report === null && callSignal()?.aborted === true) {
    keepCutTestRun(run.project.value.path, { cutAt: new Date().toISOString(), paths: run.asked });
  }
  const answer = server.jsonTextResponse(answerOf(run, read));
  return read.report === null ? { ...answer, isError: true } : answer;
}
