import assert from 'node:assert/strict';
import { failedCases } from '../../src/failed-cases.js';
import { GameLog } from '../../src/game-log.js';
import { finishesASuite, hookFailuresPrinted, orphansPrinted } from '../../src/gdunit-console.js';
import { ignoredForTheRunner, ignoredLeftOut, ignoredYetRan } from '../../src/ignored-tests.js';
import { parseJUnit } from '../../src/junit.js';
import { MalformedReportError } from '../../src/junit-xml.js';

export function testALongUnfinishedLineIsHeldInLinearTime(): void {
  const log = new GameLog();
  const chunk = Buffer.from('x'.repeat(4096));
  const began = performance.now();
  for (let sent = 0; sent < 2048; sent += 1) {
    log.append('stdout', chunk);
  }
  log.append('stdout', '\n');
  const took = performance.now() - began;
  assert.equal(log.all.length, 1, 'one line');
  assert.equal(log.all[0]?.text.length, 2048 * 4096, 'whole');
  assert.ok(took < 1500, `8 MB in 4 KB reads took ${Math.round(took)} ms`);
}

function timedMs(run: () => void): number {
  const began = performance.now();
  run();
  return performance.now() - began;
}

export function testConsoleLinesOfTheTestRunnerAreReadInLinearTime(): void {
  const hookLine = (blanks: number): string[] => [
    'finalize() Report:',
    `${' '.repeat(blanks)}x`,
    "Expecting: 'true' but is 'false'\tat 'before' in res://test/hooked_test.gd:5",
  ];
  assert.deepEqual(
    orphansPrinted([
      'Run Test Suite: res://test/home_test.gd',
      'the home took in 12 orphans today',
      'Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED',
      'Overall Summary: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans |',
    ]),
    { total: 0, suites: [] },
    'a line the game prints with a count and the word is not the suite statistics',
  );
  const hookBase = timedMs(() => hookFailuresPrinted(hookLine(200)));
  const hooks = hookFailuresPrinted(hookLine(4000));
  assert.deepEqual(
    hooks.map((one) => [
      one.hook,
      one.path,
      one.line,
      one.message.endsWith("Expecting: 'true' but is 'false'"),
    ]),
    [['before', 'res://test/hooked_test.gd', 5, true]],
    'a hook failure is read with a padded line above it',
  );
  const hookTook = timedMs(() => hookFailuresPrinted(hookLine(4000)));
  assert.ok(
    hookTook < 40 * hookBase + 500,
    `4000 blanks took ${Math.round(hookTook)} ms against ${Math.round(hookBase)} ms`,
  );

  const statistics = (count: string): string =>
    `Statistics: ${count} test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED`;
  const digits = '1'.repeat(60_000);
  const orphanBase = timedMs(() =>
    orphansPrinted(['Run Test Suite: res://t/a_test.gd', `Statistics: ${'1'.repeat(200)}`]),
  );
  const orphanTook = timedMs(() =>
    orphansPrinted(['Run Test Suite: res://t/a_test.gd', `Statistics: ${digits}`]),
  );
  assert.ok(
    orphanTook < 40 * orphanBase + 500,
    `a number of 60,000 digits took ${Math.round(orphanTook)} ms in orphansPrinted`,
  );
  const countedBase = timedMs(() => finishesASuite(statistics('1'.repeat(200))));
  const countedTook = timedMs(() => finishesASuite(digits));
  assert.ok(
    countedTook < 40 * countedBase + 500,
    `a number of 60,000 digits took ${Math.round(countedTook)} ms in finishesASuite`,
  );
  assert.equal(finishesASuite(statistics('3')), true, 'and a statistics line still ends a suite');

  const same = Array.from(
    { length: 100_000 },
    (_, index) => `gdharness orphans: res://t/a_test.gd > test_${index} left 1: Node`,
  );
  const lines = [
    'Run Test Suite: res://t/a_test.gd',
    ...same,
    'Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 2 orphans |	WARNING',
  ];
  const began = performance.now();
  const named = orphansPrinted(lines);
  const namedTook = performance.now() - began;
  assert.equal(named.suites[0]?.left.length, 100_000, 'every case that left nodes is named');
  assert.ok(namedTook < 2000, `100,000 named cases took ${Math.round(namedTook)} ms`);
}

export function testAReportIsReadWholeOrRefusedAndRowsAreKnown(): void {
  const suite = (name: string, body: string, attributes = ''): string =>
    `<testsuite name="${name}" package="t"${attributes}>${body}</testsuite>`;
  const failing = (name: string): string =>
    `<testcase name="${name}"><failure message="m"><![CDATA[boom]]></failure></testcase>`;
  const nested = parseJUnit(`<testsuites>${suite('outer', suite('inner', failing('x')))}</testsuites>`);
  assert.deepEqual(
    nested.suites.map((one) => [one.name, one.cases.map((entry) => entry.name)]),
    [
      ['inner', ['x']],
      ['outer', []],
    ],
    'a suite inside a suite is read with its cases',
  );
  assert.equal(nested.failures, 1, 'and its failure is counted');
  const two = parseJUnit(`${suite('a', failing('x'))}${suite('b', failing('y'))}`);
  assert.equal(two.failures, 2, 'two root suites are both read');
  assert.throws(
    () => parseJUnit(`<testsuites>${failing('lost')}</testsuites>`),
    MalformedReportError,
    'a case outside any suite is refused',
  );
  for (const attributes of [' failures="one"', ' errors="2.5"', ' time="-1.5"', ' tests="-3"', ' time=""']) {
    assert.throws(
      () => parseJUnit(suite('s', '', attributes)),
      MalformedReportError,
      `${attributes} is refused`,
    );
  }
  assert.equal(parseJUnit(suite('s', '', ' time="0.073"')).time, 0.073, 'while a fractional time is read');

  assert.deepEqual(
    [' package=""', ' package="."'].map(
      (attributes) =>
        parseJUnit(`<testsuite name="sums_test"${attributes}/>`).suites.map((one) => one.path)[0],
    ),
    ['res://sums_test.gd', 'res://sums_test.gd'],
    'a suite at the project root has its path',
  );

  const report = parseJUnit(
    `<testsuites>${suite('ledger_test', '<testcase name="test_sum"/><testcase name="test_rate:0 (1, 2)"/><testcase name="test_rate:1 (3, 4)"/>')}</testsuites>`,
  );
  const declared = [{ path: 'res://t/ledger_test.gd', cases: ['test_rate', 'test_sum'] }];
  assert.deepEqual(
    ['test_rate', 'ledger_test:test_rate'].map((entry) => ignoredYetRan(report, [entry]).length),
    [1, 1],
    'an ignore entry naming a case that ran as rows is said to have run',
  );
  assert.deepEqual(
    ignoredLeftOut(report, ['ledger_test:test_rate'], declared),
    { leftOut: [], unmatched: [] },
    'and a spelling with the suite leaves nothing out',
  );
  assert.deepEqual(
    ignoredForTheRunner(
      ['ledger_test:test_rate:1 (a:b:3 c)', 'ledger_test:test_sum:2 (3, 4)'],
      [{ path: 'res://t/ledger_test.gd', cases: ['test_rate', 'test_sum'] }],
    ),
    ['res://t/ledger_test.gd:test_rate:1', 'res://t/ledger_test.gd:test_sum:2'],
    'a row passed back with parameters holding a colon is handed to the runner',
  );

  const emoji = '\u{1F600}'.repeat(15_000);
  const [cut] = failedCases(
    parseJUnit(
      suite('s', `<testcase name="x"><failure message="m"><![CDATA[x${emoji}]]></failure></testcase>`),
    ),
  );
  assert.ok(cut?.detail?.isWellFormed(), 'a detail cut at its limit does not end on half a character');
}
