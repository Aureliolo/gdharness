import assert from 'node:assert/strict';
import type { Expected } from '../src/declared-errors.js';
import { failedCases } from '../src/failed-cases.js';
import { parseJUnit } from '../src/junit.js';
import { casesRan } from '../src/run-printed.js';
import { readRun } from '../src/run-read.js';
import { judgeEngine } from '../src/suite-judge.js';

function reportOf(
  suites: readonly {
    readonly name: string;
    readonly hookFailures?: number;
    readonly cases: readonly (readonly [
      name: string,
      status: 'passed' | 'failed' | 'skipped',
      text?: string,
    ])[];
  }[],
): ReturnType<typeof parseJUnit> {
  const element = ([name, status, text]: readonly [string, string, string?]): string => {
    if (status === 'failed') {
      return `<testcase name="${name}" time="0.010"><failure message="FAILED: res://test/x.gd:5" type="FAILURE"><![CDATA[${text ?? 'Expecting: 1'}]]></failure></testcase>`;
    }
    if (status === 'skipped') {
      return `<testcase name="${name}" time="0.000"><skipped message="SKIPPED: res://test/x.gd:5"><![CDATA[\nThis test is skipped!\n  Reason: '${text ?? ''}'\n]]></skipped></testcase>`;
    }
    return `<testcase name="${name}" time="0.010"></testcase>`;
  };
  return parseJUnit(
    `<testsuites>${suites
      .map((suite) => {
        const failures =
          suite.cases.filter(([, status]) => status === 'failed').length + (suite.hookFailures ?? 0);
        return `<testsuite name="${suite.name}" package="test" tests="${suite.cases.length}" failures="${failures}" errors="0" time="0.050">${suite.cases.map(element).join('')}</testsuite>`;
      })
      .join('')}</testsuites>`,
  );
}

const A_TEST = 'res://test/a_test.gd';
const NOTHING_HANDED = { errors: {}, warnings: {} } satisfies Expected;
const ENDED_WELL = { code: 0, signal: null, ended: null };

function testTheReportAloneSaysWhatEachCaseDid(): void {
  const report = reportOf([
    {
      name: 'a_test',
      cases: [
        ['test_ok', 'passed'],
        ['test_bad', 'failed', 'Expecting: 2'],
        ['test_later', 'skipped', 'not today'],
        ['test_rows:0 (1)', 'passed'],
      ],
    },
  ]);
  const printed = readRun(
    [
      `Run Test Suite: ${A_TEST}`,
      `  ${A_TEST} > test_bad STARTED`,
      `  ${A_TEST} > test_bad PASSED 3ms`,
      'Statistics: 4 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 9ms',
      'Executed test cases : (99/99)',
    ].join('\n'),
    [report],
  );
  const suite = printed.suites.get(A_TEST);
  assert.deepEqual(
    suite?.cases.map((one) => [one.name, one.func, one.row, one.verdict, one.message]),
    [
      ['test_ok', 'test_ok', null, 'PASSED', null],
      ['test_bad', 'test_bad', null, 'FAILED', 'FAILED: res://test/x.gd:5'],
      ['test_later', 'test_later', null, 'SKIPPED', 'SKIPPED: res://test/x.gd:5'],
      ['test_rows:0 (1)', 'test_rows', 0, 'PASSED', null],
    ],
  );
  assert.deepEqual(
    printed.suites.get(A_TEST)?.closed,
    { verdict: 'FAILED', seconds: 0.05 },
    'the suite failed, as the report counts',
  );
  assert.equal(printed.executed, 3, 'executed counts the cases the report holds that were not skipped');
  assert.equal(casesRan(printed), 3);
  assert.deepEqual(printed.skipped, [{ suite: A_TEST, name: 'test_later', reason: 'not today' }]);
  const judged = judgeEngine(
    printed,
    {
      suites: [{ path: A_TEST, cases: ['test_ok', 'test_bad', 'test_later', 'test_rows'] }],
      expected: NOTHING_HANDED,
    },
    ENDED_WELL,
  );
  assert.deepEqual(judged.faults, [
    `${A_TEST} > test_later never ran: gdUnit4 skipped it, saying "not today"`,
    `${A_TEST} > test_bad failed: FAILED: res://test/x.gd:5`,
  ]);
}

function testASkipReasonIsPassedThroughAsTheReportWroteIt(): void {
  const reasons = [
    'first\nERROR: second',
    'it\'s "quoted" and ends in a quote\'',
    '[color=a\nb][color=c\nd] tags',
    `line${String.fromCharCode(0x2028)}separator`,
  ];
  const report = reportOf([
    {
      name: 'a_test',
      cases: reasons.map((reason, at) => [`test_${String(at)}`, 'skipped', reason] as const),
    },
  ]);
  const printed = readRun(`Run Test Suite: ${A_TEST}`, [report]);
  assert.deepEqual(
    printed.skipped.map((one) => one.reason),
    reasons,
  );
  const failing = reportOf([{ name: 'a_test', cases: [['test_x', 'failed', 'a ]]]]><![CDATA[> b']] }]);
  assert.equal(failedCases(failing)[0]?.detail, 'a ]]> b');
}

function testTheConsoleStillSaysWhoseAnErrorIs(): void {
  const report = reportOf([{ name: 'a_test', cases: [['test_ok', 'passed']] }]);
  const printed = readRun(
    [
      'ERROR: before any suite',
      `Run Test Suite: ${A_TEST}`,
      `  ${A_TEST} > test_ok STARTED`,
      'ERROR: in the case',
      `  ${A_TEST} > test_ok PASSED 3ms`,
      'Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 9ms',
    ].join('\n'),
    [report],
  );
  assert.deepEqual(
    printed.errors.map((error) => [error.text, error.suite, error.during]),
    [
      ['before any suite', null, null],
      ['in the case', A_TEST, 'test_ok'],
    ],
  );
  const unloaded = readRun(
    [
      'Script errors were detected during test discovery!',
      '  Parse Error: Identifier "x" not declared in the current scope.',
      '\tat res://test/a_test.gd:5',
    ].join('\n'),
  );
  assert.deepEqual(unloaded.unloadable, [
    'res://test/a_test.gd:5: Parse Error: Identifier "x" not declared in the current scope.',
  ]);
}

function testARunWithNoReportSaysSoAndNamesWhereItStopped(): void {
  const done = 'res://test/b_test.gd';
  const printed = readRun(
    [
      `Run Test Suite: ${done}`,
      `  ${done} > test_ok STARTED`,
      `  ${done} > test_ok PASSED 5ms`,
      'Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 5ms',
      `Run Test Suite: ${A_TEST}`,
      `  ${A_TEST} > test_hangs STARTED`,
    ].join('\n'),
  );
  assert.equal(printed.executed, null);
  assert.deepEqual(printed.suites.get(A_TEST)?.cases, []);
  assert.equal(printed.stoppedIn, `${A_TEST} > test_hangs`);
  const judged = judgeEngine(
    printed,
    {
      suites: [
        { path: done, cases: ['test_ok'] },
        { path: A_TEST, cases: ['test_hangs'] },
        { path: 'res://test/c_test.gd', cases: ['test_later'] },
      ],
      expected: NOTHING_HANDED,
    },
    { code: null, signal: null, ended: 'it was ended after 60 s' },
  );
  assert.deepEqual(judged.faults, [
    'it was ended after 60 s',
    'the run wrote no JUnit report',
    `${done} finished, but the engine wrote no report of it`,
    `${A_TEST} never finished`,
    'res://test/c_test.gd never started',
  ]);
}

function testAFailedHookFailsItsSuiteWithEveryCasePassing(): void {
  const report = reportOf([{ name: 'a_test', hookFailures: 1, cases: [['test_ok', 'passed']] }]);
  const printed = readRun(`Run Test Suite: ${A_TEST}`, [report]);
  const judged = judgeEngine(
    printed,
    { suites: [{ path: A_TEST, cases: ['test_ok'] }], expected: NOTHING_HANDED },
    { code: 100, signal: null, ended: null },
  );
  assert.ok(
    judged.faults.includes(`${A_TEST} reported FAILED with every case passing, so a hook failed`),
    judged.faults.join(' | '),
  );
}

testTheReportAloneSaysWhatEachCaseDid();
testASkipReasonIsPassedThroughAsTheReportWroteIt();
testTheConsoleStillSaysWhoseAnErrorIs();
testARunWithNoReportSaysSoAndNamesWhereItStopped();
testAFailedHookFailsItsSuiteWithEveryCasePassing();
console.log('run reading tests passed');
