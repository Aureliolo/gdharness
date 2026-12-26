import assert from 'node:assert/strict';
import { failedCases, failedWithin, LONGEST_DETAIL, MOST_REPORTS_SHOWN } from '../src/failed-cases.js';
import { hookFailuresPrinted, rowsIgnoredIn } from '../src/gdunit-console.js';
import { ignoredForTheRunner, ignoredLeftOut, ignoredYetRan } from '../src/ignored-tests.js';
import { parseJUnit, skippedInReport } from '../src/junit.js';
import { MalformedReportError } from '../src/junit-xml.js';

const GDUNIT_REPORT = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites id="2026-09-13" name="report_1" tests="3" failures="1" skipped="1" flaky="0" time="0.000">
\t<testsuite id="0" name="sums_test" package="test" timestamp="2026-09-13T04:18:22" hostname="localhost" tests="3" failures="1" errors="0" skipped="1" flaky="0" time="0.073">
\t\t<testcase name="test_two_and_two" classname="sums_test" time="0.008">
\t\t</testcase>
\t\t<testcase name="test_two_and_two_is_not_five" classname="sums_test" time="0.009">
\t\t\t<failure message="FAILED: res://test/sums_test.gd:9" type="FAILURE">
<![CDATA[
Expecting:
 5
 but was
 4
\tat 'test_two_and_two_is_not_five' in res://test/sums_test.gd:9
]]>
\t\t\t</failure>
\t\t</testcase>
\t\t<testcase name="test_skipped_for_now" classname="sums_test" time="0.000">
\t\t\t<skipped message="SKIPPED: res://test/sums_test.gd:12">
<![CDATA[
This test is skipped!
  Reason: 'not today'
]]>
\t\t\t</skipped>
\t\t</testcase>
\t</testsuite>
</testsuites>
`;

function testWhatGdUnitWrites(): void {
  const report = parseJUnit(GDUNIT_REPORT);
  assert.deepEqual(
    { tests: report.tests, failures: report.failures, errors: report.errors, skipped: report.skipped },
    { tests: 3, failures: 1, errors: 0, skipped: 1 },
  );
  assert.equal(report.time, 0.073, "the time is the suites' own, not the zero on the top element");

  const [suite] = report.suites;
  assert.ok(suite);
  assert.equal(suite.name, 'sums_test');
  assert.equal(suite.path, 'res://test/sums_test.gd');
  assert.deepEqual(
    suite.cases.map((entry) => [entry.name, entry.status]),
    [
      ['test_two_and_two', 'passed'],
      ['test_two_and_two_is_not_five', 'failed'],
      ['test_skipped_for_now', 'skipped'],
    ],
  );

  const failed = suite.cases[1];
  assert.ok(failed);
  assert.equal(failed.message, 'FAILED: res://test/sums_test.gd:9');
  assert.equal(
    failed.detail,
    "Expecting:\n 5\n but was\n 4\n\tat 'test_two_and_two_is_not_five' in res://test/sums_test.gd:9",
  );
  assert.equal(suite.cases[0]?.detail, null, 'a pass has nothing to say');
}

function testEntitiesAndShapes(): void {
  const report = parseJUnit(
    '<testsuite name="t" package="test" tests="1"><testcase name="a &lt;b&gt; &amp; &#39;c&#x27;" time="1"><error message="x=&quot;y&quot;">boom &amp; bust</error></testcase><testcase name="self" time="0"/></testsuite>',
  );
  assert.equal(report.tests, 2);
  assert.equal(report.errors, 1);
  const [suite] = report.suites;
  assert.ok(suite);
  const [escaped, selfClosing] = suite.cases;
  assert.ok(escaped && selfClosing);
  assert.equal(escaped.name, "a <b> & 'c'");
  assert.equal(escaped.message, 'x="y"');
  assert.equal(escaped.detail, 'boom & bust');
  assert.equal(selfClosing.status, 'passed', 'a self-closing case passed');
}

function testSuitesComeInTheOrderOfTheirPaths(): void {
  const report = parseJUnit(
    '<testsuites><testsuite name="noisy_test" package="tests" tests="0"/><testsuite name="b_test" package="tests/deeper" tests="0"/><testsuite name="a_test" package="tests" tests="0"/><testsuite name="nameless" tests="0"/></testsuites>',
  );
  assert.deepEqual(
    report.suites.map((suite) => suite.path ?? suite.name),
    ['nameless', 'res://tests/a_test.gd', 'res://tests/deeper/b_test.gd', 'res://tests/noisy_test.gd'],
  );
}

function testMalformedReportsAreRefused(): void {
  for (const broken of [
    '',
    '<testsuites>',
    '<testsuites><testsuite name="t"></testsuites>',
    '<testsuites><testcase name="orphan"/></testsuites>',
    '<testsuites><testsuite name="t" tests=1></testsuite></testsuites>',
    '<nothing/>',
    '<testsuites><![CDATA[never closed</testsuites>',
    '<testsuites>&bogus;</testsuites>',
  ]) {
    assert.throws(() => parseJUnit(broken), MalformedReportError, `should refuse ${JSON.stringify(broken)}`);
  }
}

function testAFailedHookIsCountedAndNamed(): void {
  const report = parseJUnit(`<?xml version="1.0" encoding="UTF-8" ?>
<testsuites id="2026-09-29" name="report_1" tests="2" failures="1" skipped="0" flaky="0" time="0.000">
\t<testsuite id="0" name="hooked_test" package="test" timestamp="2026-09-29T03:05:42" hostname="localhost" tests="2" failures="1" errors="0" skipped="0" flaky="0" time="0.044">
\t\t<testcase name="test_after_a_failed_hook" classname="hooked_test" time="0.009">
\t\t</testcase>
\t\t<testcase name="test_another" classname="hooked_test" time="0.009">
\t\t</testcase>
\t</testsuite>
</testsuites>`);
  assert.deepEqual(
    [report.failures, report.hookFailures, report.suites[0]?.hookFailures, report.suites[0]?.hookErrors],
    [0, 1, 1, 0],
    'the failure no case carries is the hook',
  );
  assert.deepEqual(
    hookFailuresPrinted([
      '  hooked_test > finalize()  Report:',
      "  Expecting: 'true' but is 'false'\tat 'before' in res://test/hooked_test.gd:5",
      "  Expecting: 5 but is 4\tat 'test_sums' in res://test/sums_test.gd:9",
    ]),
    [
      {
        hook: 'before',
        path: 'res://test/hooked_test.gd',
        line: 5,
        message: "Expecting: 'true' but is 'false'",
      },
    ],
    'and the printed line names it, where a case failing is not a hook',
  );
  assert.deepEqual(
    hookFailuresPrinted([
      '  setup_test > finalize()  Report:',
      '  Expecting:',
      ' 4',
      ' but was',
      " 3\tat 'before' in res://test/setup_test.gd:9",
      "  Expecting: 'true' but is 'false'\tat 'after' in res://test/setup_test.gd:14",
      'Statistics: 2 test cases | 0 errors | 2 failures | 0 flaky | 0 skipped | 0 orphans | FAILED 66ms',
      '  a line the run printed between suites',
      "  Expecting: 'true' but is 'false'\tat 'before' in res://test/other_test.gd:5",
    ]).map((hook) => `${hook.hook}:${hook.message}`),
    [
      'before:Expecting: 4 but was 3',
      "after:Expecting: 'true' but is 'false'",
      "before:Expecting: 'true' but is 'false'",
    ],
    'a message over several lines is read whole, up to the hook before it and no further than its report',
  );
}

function testASecondFailedAssertionIsNotAHook(): void {
  const report = parseJUnit(`<?xml version="1.0" encoding="UTF-8" ?>
<testsuites id="2026-09-29" name="report_1" tests="3" failures="6" skipped="0" flaky="0" time="0.000">
\t<testsuite id="0" name="both_test" package="test" tests="1" failures="3" errors="0" skipped="0" flaky="0" time="0.040">
\t\t<testcase name="test_two_assertions_fail" classname="both_test" time="0.009">
\t\t\t<failure message="FAILED: res://test/both_test.gd:9" type="FAILURE"><![CDATA[Expecting: 'true' but is 'false']]></failure>
\t\t\t<failure message="FAILED: res://test/both_test.gd:10" type="FAILURE"><![CDATA[Expecting: 'true' but is 'false']]></failure>
\t\t</testcase>
\t</testsuite>
\t<testsuite id="2" name="hooked_test" package="test" tests="1" failures="1" errors="0" skipped="0" flaky="0" time="0.030">
\t\t<testcase name="test_passes" classname="hooked_test" time="0.009">
\t\t</testcase>
\t</testsuite>
\t<testsuite id="3" name="twice_test" package="test" tests="1" failures="2" errors="0" skipped="0" flaky="0" time="0.030">
\t\t<testcase name="test_two_assertions_fail" classname="twice_test" time="0.009">
\t\t\t<failure message="FAILED: res://test/twice_test.gd:5" type="FAILURE"><![CDATA[Expecting: 'true' but is 'false']]></failure>
\t\t\t<failure message="FAILED: res://test/twice_test.gd:6" type="FAILURE"><![CDATA[Expecting: 'true' but is 'false']]></failure>
\t\t</testcase>
\t</testsuite>
</testsuites>`);
  assert.deepEqual(
    report.suites.map((suite) => [suite.name, suite.failures, suite.hookFailures]),
    [
      ['both_test', 1, 1],
      ['hooked_test', 0, 1],
      ['twice_test', 1, 0],
    ],
    'a failed hook is counted once whatever its cases failed, and a case failing twice is no hook',
  );
  assert.equal(report.hookFailures, 2);
}

function testTheRunnersOwnFramesAreLeftOut(): void {
  const frames = [
    "\tat 'test_x' in res://tests/x_test.gd:5",
    "\tat 'helper' in res://godot/tests/listed.gd:9",
    "\tat '_execute' in D:/apps/gdharness/build/godot/tests/listed.gd:712",
    "\tat 'tool' in D:/elsewhere/godot/tests/listed_more.gd:3",
    "\tat 'quit' in D:/apps/gdharness/build/godot/tests/runner.gd:80",
    "\tat '_execute' in /home/me/.npm/_npx/0a1b/node_modules/gdharness/build/godot/tests/listed.gd:712",
  ];
  const report = parseJUnit(`<?xml version="1.0" encoding="UTF-8" ?>
<testsuites id="2026-11-12" name="report_1" tests="1" failures="1" skipped="0" flaky="0" time="0.000">
\t<testsuite id="0" name="x_test" package="tests" tests="1" failures="1" errors="0" skipped="0" flaky="0" time="0.010">
\t\t<testcase name="test_x" classname="x_test" time="0.010">
\t\t\t<failure message="FAILED: res://tests/x_test.gd:5" type="FAILURE">
<![CDATA[
Expecting:
 2
 but was
 1
${frames.join('\n')}
]]>
\t\t\t</failure>
\t\t</testcase>
\t</testsuite>
</testsuites>`);
  assert.equal(
    report.suites[0]?.cases[0]?.detail,
    ['Expecting:\n 2\n but was\n 1', frames[0], frames[1], frames[3]].join('\n'),
  );
}

function testEveryReportOfACaseIsKept(): void {
  const failure = (name: string, suite: string, line: number, expected: number, found: number): string =>
    `<failure message="FAILED: res://tests/${suite}.gd:${line}" type="FAILURE">\n<![CDATA[\nExpecting:\n ${expected}\n but was\n ${found}\n\tat '${name}' in res://tests/${suite}.gd:${line}\n]]>\n</failure>`;
  const error = (name: string, suite: string, line: number): string =>
    `<error message="ERROR: res://tests/${suite}.gd:${line}" type="ABORT">\n<![CDATA[\nGodot Runtime Error !\n  'Invalid access to property or key 'missing' on a base object of type 'Dictionary[String, int]'.'\n\tat '${name}' in res://tests/${suite}.gd:${line}\n]]>\n</error>`;
  const report = parseJUnit(`<?xml version="1.0" encoding="UTF-8" ?>
<testsuites id="2026-10-10" name="report_1" tests="3" failures="3" skipped="0" flaky="0" time="0.000">
\t<testsuite id="0" name="probe_test" package="tests" tests="1" failures="1" errors="1" skipped="0" flaky="0" time="0.040">
\t\t<testcase name="test_fails_then_errors" classname="probe_test" time="0.014">
${error('test_fails_then_errors', 'probe_test', 7)}
${failure('test_fails_then_errors', 'probe_test', 5, 2, 1)}
\t\t</testcase>
\t</testsuite>
\t<testsuite id="1" name="twice_test" package="tests" tests="2" failures="2" errors="0" skipped="0" flaky="0" time="0.040">
\t\t<testcase name="test_fails_twice" classname="twice_test" time="0.011">
${failure('test_fails_twice', 'twice_test', 5, 2, 1)}
${failure('test_fails_twice', 'twice_test', 6, 4, 3)}
\t\t</testcase>
\t</testsuite>
\t<testsuite id="2" name="late_test" package="tests" tests="1" failures="0" errors="1" skipped="0" flaky="0" time="0.037">
\t\t<testcase name="test_errors_then_fails" classname="late_test" time="0.015">
${error('test_errors_then_fails', 'late_test', 6)}
\t\t</testcase>
\t</testsuite>
</testsuites>`);
  assert.deepEqual(
    [report.failures, report.errors, report.hookFailures, report.hookErrors],
    [2, 2, 0, 0],
    'a case that failed and then hit an error counts in both, and neither half is a hook',
  );
  assert.deepEqual(
    report.suites.map((suite) => [suite.name, suite.failures, suite.errors]),
    [
      ['late_test', 0, 1],
      ['probe_test', 1, 1],
      ['twice_test', 1, 0],
    ],
  );
  const failed = failedCases(report);
  assert.deepEqual(
    failed.map((entry) => [
      entry.name,
      entry.status,
      entry.message,
      entry.reports?.map((one) => [one.kind, one.message]),
    ]),
    [
      ['test_errors_then_fails', 'error', 'ERROR: res://tests/late_test.gd:6', undefined],
      [
        'test_fails_then_errors',
        'error',
        'FAILED: res://tests/probe_test.gd:5',
        [
          ['failure', 'FAILED: res://tests/probe_test.gd:5'],
          ['error', 'ERROR: res://tests/probe_test.gd:7'],
        ],
      ],
      [
        'test_fails_twice',
        'failed',
        'FAILED: res://tests/twice_test.gd:5',
        [
          ['failure', 'FAILED: res://tests/twice_test.gd:5'],
          ['failure', 'FAILED: res://tests/twice_test.gd:6'],
        ],
      ],
    ],
    'each case leads with the first thing that went wrong in it, and lists every report when it has several',
  );
  assert.match(
    failed[1]?.detail ?? '',
    /^Expecting:\n 2\n but was\n 1\n\tat 'test_fails_then_errors' in res:\/\/tests\/probe_test\.gd:5$/,
    `the failed assertion is the detail, not the error after it: ${failed[1]?.detail}`,
  );
  assert.equal(failed[0]?.path, 'res://tests/late_test.gd');

  const single = failedCases(parseJUnit(GDUNIT_REPORT));
  assert.deepEqual(
    single.map((entry) => [entry.name, entry.status, entry.message, 'reports' in entry]),
    [['test_two_and_two_is_not_five', 'failed', 'FAILED: res://test/sums_test.gd:9', false]],
  );

  const merged =
    "<failure message=\"FAILED: res://test/each_test.gd:7\" type=\"FAILURE\"><![CDATA[Expecting:\n 'abc'\n but was\n 'abc'\n\tat 'test_each' in res://test/each_test.gd:7]]></failure>";
  const [each] = failedCases(
    parseJUnit(
      `<testsuites><testsuite name="each_test" package="test" tests="1" failures="2"><testcase name="test_each">${merged}${merged}</testcase></testsuite></testsuites>`,
    ),
  );
  assert.deepEqual(
    each?.reports?.map((one) => [one.detail, one.times]),
    [["Expecting:\n 'abc'\n but was\n 'abc'\n\tat 'test_each' in res://test/each_test.gd:7", 2]],
    'the report is passed through as written, the same one twice folded into one',
  );
}

function testARunawayCaseIsFoldedAndBounded(): void {
  const error = (line: number, detail: string): string =>
    `<error message="ERROR: res://tests/loop_test.gd:${line}" type="ABORT"><![CDATA[${detail}]]></error>`;
  const runtime = (line: number): string =>
    `Godot Runtime Error !\n  'Cannot call method 'tick' on a null value.'\n\tat 'test_loop' in res://tests/loop_test.gd:${line}\n${'\tat Clock.advance (res://core/clock.gd:40)\n'.repeat(8)}`;
  const looped = Array.from({ length: 2_000 }, (_, pass) =>
    error(10 + (pass % 4), runtime(10 + (pass % 4))),
  ).join('');
  const distinct = Array.from({ length: MOST_REPORTS_SHOWN + 10 }, (_, line) =>
    error(line + 1, runtime(line + 1)),
  ).join('');
  const long = error(3, `Expecting:\n '${'x'.repeat(LONGEST_DETAIL + 30_000)}'\n but was\n 'y'`);
  const suite = (name: string, cases: string): string =>
    `<testsuite name="${name}" package="tests" tests="1" failures="0" errors="1">${cases}</testsuite>`;
  const report = parseJUnit(
    `<testsuites>${suite('loop_test', `<testcase name="test_loop">${looped}</testcase>`)}${suite(
      'many_test',
      `<testcase name="test_many">${distinct}</testcase>`,
    )}${suite('long_test', `<testcase name="test_long">${long}</testcase>`)}</testsuites>`,
  );
  const [longest, loop, many] = failedCases(report);

  assert.deepEqual(
    loop?.reports?.map((one) => [one.message, one.times]),
    [10, 11, 12, 13].map((line) => [`ERROR: res://tests/loop_test.gd:${line}`, 500]),
    `the same four errors are answered once each, with how many times: ${JSON.stringify(loop?.reports?.length)}`,
  );
  assert.equal(loop.reportCount, 2_000, 'and the case says how many reports it made');
  assert.equal(loop.reportsLeftOut, undefined, 'and none of the four is left out');
  assert.match(loop.detail ?? '', /Cannot call method 'tick' on a null value/, 'the first report leads');

  assert.equal(many?.reports?.length, MOST_REPORTS_SHOWN, 'different reports are kept up to the limit');
  assert.equal(many.reportsLeftOut, 10, 'and the rest are counted');
  assert.equal(many.reports[0]?.times, undefined, 'a report made once carries no count');

  const whole = report.suites.find((one) => one.name === 'long_test')?.cases[0]?.detail?.length ?? 0;
  const marker = `\n[${whole - LONGEST_DETAIL} more characters left out]`;
  assert.ok(whole > LONGEST_DETAIL, `the long detail reached the reader whole: ${whole}`);
  assert.ok(
    longest?.detail?.length === LONGEST_DETAIL + marker.length && longest.detail.endsWith(marker),
    `a detail past the limit is cut and says by how much: ${longest?.detail?.length} ending ${JSON.stringify(longest?.detail?.slice(-60))}`,
  );

  const run = Array.from({ length: 125 }, () => many);
  const size = JSON.stringify(many).length;
  const held = failedWithin(run, size * 3);
  assert.equal(held.failed.length, 125, 'every failing case is still named');
  assert.equal(held.briefed, 122, 'and those past the budget are counted');
  assert.deepEqual(
    [held.failed[2]?.reports?.length, held.failed[3]?.reports, held.failed[3]?.detail, held.failed[3]?.name],
    [MOST_REPORTS_SHOWN, undefined, null, 'test_many'],
    'the cases inside the budget keep their reports and the rest keep their names',
  );
  assert.ok(
    JSON.stringify(held.failed).length < size * 3 + 125 * 400,
    `the whole list stays near its budget: ${JSON.stringify(held.failed).length}`,
  );

  const small = JSON.stringify(loop).length;
  assert.ok(JSON.stringify(longest).length > small * 2, 'the long case is the largest');
  const mixed = failedWithin([longest, loop, loop], small * 2);
  assert.deepEqual(
    mixed.failed.map((entry) => [entry.name, entry.detail === null, entry.reports?.length]),
    [
      ['test_long', true, undefined],
      ['test_loop', false, 4],
      ['test_loop', false, 4],
    ],
    'the long case is named alone and the two loops keep their reports',
  );
  assert.equal(mixed.briefed, 1);
}

testWhatGdUnitWrites();
testAFailedHookIsCountedAndNamed();
function testAnIgnoreThatLeftOutNothingIsNamed(): void {
  const report = parseJUnit(
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuites tests="3" failures="0" errors="0" skipped="0" time="0.1">',
      '<testsuite name="ledger_test" package="test/econ" tests="2" failures="0" errors="0" skipped="0" time="0.1">',
      '<testcase name="test_sum" classname="ledger_test" time="0.01"></testcase>',
      '<testcase name="test_tax" classname="ledger_test" time="0.01"></testcase>',
      '<testcase name="test_rate:0" classname="ledger_test" time="0.01"></testcase>',
      '</testsuite>',
      '<testsuite name="inn_test" package="test" tests="1" failures="0" errors="0" skipped="0" time="0.1">',
      '<testcase name="test_sum" classname="inn_test" time="0.01"></testcase>',
      '</testsuite>',
      '<testsuite name="tap_test" tests="1" failures="0" errors="0" skipped="0" time="0.1">',
      '<testcase name="test_pour" classname="tap_test" time="0.01"></testcase>',
      '</testsuite>',
      '</testsuites>',
    ].join('\n'),
  );
  assert.deepEqual(
    ignoredYetRan(report, [
      'test_tax',
      'ledger_test:test_sum',
      'res://test/econ:test_tax',
      'test_gone',
      'inn_test',
    ]),
    [
      { entry: 'test_tax', ran: 'ledger_test:test_tax' },
      { entry: 'ledger_test:test_sum', ran: 'ledger_test:test_sum' },
      { entry: 'res://test/econ:test_tax', ran: 'ledger_test:test_tax' },
    ],
    JSON.stringify(report.suites.map((suite) => [suite.name, suite.path])),
  );
  assert.deepEqual(ignoredYetRan(report, ['test_sum']), [
    { entry: 'test_sum', ran: 'ledger_test:test_sum' },
    { entry: 'test_sum', ran: 'inn_test:test_sum' },
  ]);

  assert.deepEqual(
    ignoredLeftOut(
      report,
      [
        'ledger_test:test_fee',
        'res://test/econ/ledger_test.gd:test_fee',
        'cellar_test',
        'ledger_test:test_sum',
        'ledger_test:test_rate',
        'tap_test:test_pour',
        'tap_test:test_drip',
        'ledger_test:test_fea',
        'test_tax',
      ],
      [
        { path: 'res://test/econ/ledger_test.gd', cases: ['test_fee', 'test_rate', 'test_sum', 'test_tax'] },
        { path: 'res://test/inn_test.gd', cases: ['test_sum'] },
        { path: 'res://test/cellar_test.gd', cases: ['test_cask', 'test_tap'] },
        { path: 'res://test/tap_test.gd', cases: ['test_drip', 'test_pour'] },
      ],
    ),
    {
      leftOut: [
        'cellar_test:test_cask',
        'cellar_test:test_tap',
        'ledger_test:test_fee',
        'tap_test:test_drip',
      ],
      unmatched: ['ledger_test:test_fea', 'test_tax'],
    },
  );

  const declared = [
    { path: 'res://test/econ/ledger_test.gd', cases: ['test_rate', 'test_sum'] },
    { path: 'res://more/ledger_test.gd', cases: ['test_rate'] },
  ];
  assert.deepEqual(
    ignoredForTheRunner(
      ['ledger_test:test_rate:2 (3, 4)', 'ledger_test:test_sum', 'ledger_test:test_fee:1', 'tap_test'],
      declared,
    ),
    [
      'res://test/econ/ledger_test.gd:test_rate:2',
      'res://more/ledger_test.gd:test_rate:2',
      'ledger_test:test_sum',
      'tap_test',
    ],
  );
  const said = rowsIgnoredIn([
    'gdharness ignored res://test/econ/ledger_test.gd > test_rate:2',
    'gdharness left out res://more/ledger_test.gd > test_rate:2',
  ]);
  assert.deepEqual([...said], ['res://test/econ/ledger_test.gd > test_rate:2']);
  assert.deepEqual(
    ignoredLeftOut(report, ['ledger_test:test_rate:2 (3, 4)', 'ledger_test:test_rate:7'], declared, said),
    { leftOut: ['ledger_test:test_rate:2'], unmatched: ['ledger_test:test_rate:7'] },
  );
}

function testAnErrorIsPlacedWhereItWasRaised(): void {
  const report = parseJUnit(`<?xml version="1.0" encoding="UTF-8" ?>
<testsuites id="2026-10-28" name="report_1" tests="2" failures="2" skipped="0" flaky="0" time="0.000">
\t<testsuite id="0" name="calc_test" package="test" tests="2" failures="2" errors="0" skipped="0" flaky="0" time="0.179">
\t\t<testcase name="test_div_by_zero" classname="calc_test" time="0.034">
\t\t\t<error message="ERROR: res://test/calc_test.gd:11" type="ABORT">
<![CDATA[
Godot Runtime Error !
  'Division by zero error in operator '/'.'
\tat 'div' in res://calc.gd:11
\tat 'test_div_by_zero' in res://test/calc_test.gd:15
]]>
\t\t\t</error>
\t\t</testcase>
\t\t<testcase name="test_reads_missing" classname="calc_test" time="0.012">
\t\t\t<error message="ERROR: res://test/calc_test.gd:20" type="ABORT">
<![CDATA[
Godot Runtime Error !
  'Invalid access to property or key 'missing' on a base object of type 'Dictionary'.'
\tat 'test_reads_missing' in res://test/calc_test.gd:20
]]>
\t\t\t</error>
\t\t</testcase>
\t</testsuite>
</testsuites>`);
  assert.deepEqual(
    failedCases(report).map((entry) => [entry.name, entry.message]),
    [
      ['test_div_by_zero', 'ERROR: res://calc.gd:11'],
      ['test_reads_missing', 'ERROR: res://test/calc_test.gd:20'],
    ],
    'an error is named where it was raised, in the suite or in the script it called',
  );
}

function testEverySkipTheReportHoldsIsListedWithItsReason(): void {
  const skipped = (name: string, line: number, reason: string): string =>
    `\t\t<testcase name="${name}" classname="x" time="0.000">\n\t\t\t<skipped message="SKIPPED: res://test/x.gd:${String(line)}">\n<![CDATA[\nThis test is skipped!\n  Reason: '${reason}'\n]]>\n\t\t\t</skipped>\n\t\t</testcase>\n`;
  const report = parseJUnit(
    `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites id="2026-11-22" name="report_1" tests="10" failures="0" skipped="7" flaky="0" time="0.000">
\t<testsuite id="0" name="one_skip_test" package="test" tests="2" failures="0" errors="0" skipped="1" flaky="0" time="0.458">
\t\t<testcase name="test_a" classname="one_skip_test" time="0.044">
\t\t</testcase>
${skipped('test_skipped', 6, 'not ready yet')}\t</testsuite>
\t<testsuite id="1" name="rows_skip_test" package="test" tests="2" failures="0" errors="0" skipped="2" flaky="0" time="0.432">
${skipped('test_rows:0 (1)', 3, 'rows wait')}${skipped('test_rows:1 (2)', 3, 'rows wait')}\t</testsuite>
\t<testsuite id="2" name="whole_skip_test" package="test" tests="1" failures="0" errors="0" skipped="1" flaky="0" time="0.000">
${skipped('test_a', 6, 'Skipped from the entire test suite')}\t</testsuite>
</testsuites>
`,
  );
  assert.deepEqual(
    skippedInReport(report),
    [
      { suite: 'res://test/one_skip_test.gd', name: 'test_skipped', reason: 'not ready yet' },
      { suite: 'res://test/rows_skip_test.gd', name: 'test_rows:0 (1)', reason: 'rows wait' },
      { suite: 'res://test/rows_skip_test.gd', name: 'test_rows:1 (2)', reason: 'rows wait' },
      {
        suite: 'res://test/whole_skip_test.gd',
        name: 'test_a',
        reason: 'Skipped from the entire test suite',
      },
    ],
    'each skipped case, in the order of its suite',
  );
  assert.deepEqual(skippedInReport(parseJUnit(GDUNIT_REPORT)), [
    { suite: 'res://test/sums_test.gd', name: 'test_skipped_for_now', reason: 'not today' },
  ]);
}

testASecondFailedAssertionIsNotAHook();
testAnErrorIsPlacedWhereItWasRaised();
testEveryReportOfACaseIsKept();
testTheRunnersOwnFramesAreLeftOut();
testARunawayCaseIsFoldedAndBounded();
testEntitiesAndShapes();
testSuitesComeInTheOrderOfTheirPaths();
testMalformedReportsAreRefused();
testAnIgnoreThatLeftOutNothingIsNamed();
testEverySkipTheReportHoldsIsListedWithItsReason();
console.log('junit reader tests passed');
