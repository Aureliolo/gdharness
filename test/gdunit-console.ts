import assert from 'node:assert/strict';
import {
  orphansLeftSaid,
  orphansPrinted,
  scriptErrorsPrinted,
  suitesPrinted,
  testProgressMessage,
  whyNoReport,
} from '../src/gdunit-console.js';

const NOTHING_THERE = [
  'Godot Engine v4.7.2.stable.official - https://godotengine.org',
  'Given directory or file does not exists: res://test',
  'No test cases found, abort test run!',
];

function testARunThatFoundNothingIsNotAPass(): void {
  assert.equal(whyNoReport(NOTHING_THERE, 'res://test'), 'nothing at res://test');
  assert.equal(
    whyNoReport(['No test cases found, abort test run!'], 'res://tests'),
    'no test cases found at res://tests',
    'an ignore list that excluded everything says so without naming a path that is there',
  );
  assert.equal(
    whyNoReport(NOTHING_THERE, 'res://anything'),
    'nothing at res://test',
    'the path the runner named beats the one it was asked for',
  );
  assert.equal(
    whyNoReport(
      ['Given directory or file does not exists: res://my tests', 'No test cases found, abort test run!'],
      'res://my tests',
    ),
    'nothing at res://my tests',
  );
}

function testASuiteWithASpaceInItsPathKeepsItsOrphans(): void {
  const found = orphansPrinted([
    'Run Test Suite: res://my tests/ticket_test.gd',
    'Statistics: 3 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 2 orphans |	WARNING',
    'Overall Summary: 3 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 2 orphans |',
  ]);
  assert.deepEqual(
    found.suites,
    [{ path: 'res://my tests/ticket_test.gd', orphans: 2, left: [] }],
    JSON.stringify(found),
  );
}

function testARunThatSaidNothingOfTheSortIsLeftAlone(): void {
  assert.equal(whyNoReport([], 'res://test'), null);
  assert.equal(
    whyNoReport(['Executed test suites: 7', 'Total test cases: 79', 'Failed: 0'], 'res://tests'),
    null,
  );
}

function testScriptErrorsAreReadOffTheConsole(): void {
  const printed = [
    'Scanning for test suites in: res://test',
    'Parse Error: Could not find base class "NoSuchBaseClass".',
    'Failed to load script "res://test/deeper/missing_base_test.gd" with error "Parse error".',
    'Script errors were detected during test discovery!',
    '  Parse Error: Could not find base class "NoSuchBaseClass".',
    '\tat res://test/deeper/missing_base_test.gd:1',
    '  Parse Error: Identifier "undefined_thing" not declared in the current scope.',
    '\tat res://test/parse_test.gd:5',
    '  Parse Error: Cannot assign a value of type "String" as "int".',
    '\tat res://test/two_faults_test.gd:5',
    '  Parse Error: Function "not_a_function()" not found in base self.',
    '\tat res://test/two_faults_test.gd:9',
    'Abnormal exit with 105',
    'Run dispose test resources',
  ];
  assert.deepEqual(scriptErrorsPrinted(printed), [
    {
      path: 'res://test/deeper/missing_base_test.gd',
      line: 1,
      message: 'Parse Error: Could not find base class "NoSuchBaseClass".',
    },
    {
      path: 'res://test/parse_test.gd',
      line: 5,
      message: 'Parse Error: Identifier "undefined_thing" not declared in the current scope.',
    },
    {
      path: 'res://test/two_faults_test.gd',
      line: 5,
      message: 'Parse Error: Cannot assign a value of type "String" as "int".',
    },
    {
      path: 'res://test/two_faults_test.gd',
      line: 9,
      message: 'Parse Error: Function "not_a_function()" not found in base self.',
    },
  ]);
  assert.deepEqual(
    scriptErrorsPrinted(printed.filter((line) => !line.startsWith('Script errors'))),
    [],
    'the engine lines before the block are not read as its entries',
  );
  const block = printed.indexOf('Script errors were detected during test discovery!');
  const pairs = [0, 1, 2, 3].map((pair) => printed.slice(block + 1 + pair * 2, block + 3 + pair * 2));
  const linuxOrder = [
    ...printed.slice(0, block + 1),
    ...[pairs[1], pairs[0], pairs[3], pairs[2]].flatMap((pair) => pair ?? []),
    ...printed.slice(block + 9),
  ];
  assert.deepEqual(
    scriptErrorsPrinted(linuxOrder),
    scriptErrorsPrinted(printed),
    'the same scripts read in the same order whichever order the platform listed them in',
  );
  assert.deepEqual(
    scriptErrorsPrinted([
      'Script errors were detected during test discovery!',
      '  Compile Error: Failed to compile depended scripts.',
      '\tat res://core/run.gd:0',
    ]),
    [
      {
        path: 'res://core/run.gd',
        line: null,
        message: 'Compile Error: Failed to compile depended scripts.',
      },
    ],
    'line 0 is read as no line',
  );
}

function testOrphansAreReadOffTheConsole(): void {
  const printed = [
    'Run Test Suite: res://test/shop_test.gd',
    '	test_sells	STATUS: PASSED	13ms',
    'Statistics: 2 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans |	PASSED',
    'Run Test Suite: res://test/ticket_test.gd',
    'gdharness orphans: res://test/ticket_test.gd > test_posts left 3: Timer, Node "Board" of res://board.gd, Label',
    '	test_posts	STATUS: PASSED	9ms',
    'gdharness orphans: res://test/ticket_test.gd > after left 1: Node2D "Pin"',
    'Statistics: 3 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 4 orphans |	WARNING',
    'Overall Summary: 5 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 4 orphans |',
    'Executed test suites: (2/2)',
  ];

  const found = orphansPrinted(printed);
  assert.equal(found.total, 4, 'the run total comes off the summary line');
  const ticket = 'res://test/ticket_test.gd';
  assert.deepEqual(
    found.suites,
    [
      {
        path: ticket,
        orphans: 4,
        left: [
          {
            suite: ticket,
            during: 'test_posts',
            count: 3,
            nodes: 'Timer, Node "Board" of res://board.gd, Label',
          },
          { suite: ticket, during: 'after', count: 1, nodes: 'Node2D "Pin"' },
        ],
      },
    ],
    'named per suite with what the runner named in it, and a suite that left none is not a warning',
  );
  const said = (during: string, count: number): string =>
    orphansLeftSaid({ suite: ticket, during, count, nodes: 'Node "Pin"' });
  assert.equal(
    said('test_posts', 2),
    'res://test/ticket_test.gd > test_posts left 2 nodes neither freed nor in the tree, which gdUnit4 counts as orphans: Node "Pin". Free each one, or make it with auto_free(), which frees it once the case is over.',
  );
  assert.equal(
    said('before', 1),
    `res://test/ticket_test.gd's before() left 1 node neither freed nor in the tree, which gdUnit4 counts as orphans: Node "Pin". Free each one, or make it with auto_free(), which frees it once the suite is over.`,
  );
  assert.match(said('after', 1), /^res:\/\/test\/ticket_test\.gd's after\(\) left 1 node /);
  assert.match(
    said('before or after', 1),
    /^res:\/\/test\/ticket_test\.gd's before\(\) or after\(\) left 1 node .+ once the suite is over\.$/,
  );

  assert.deepEqual(
    orphansPrinted([
      'Run Test Suite: res://test/shop_test.gd',
      'Statistics: 2 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans |	PASSED',
      'Overall Summary: 2 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans |',
    ]),
    { total: 0, suites: [] },
  );

  const onlyTotals = orphansPrinted([
    'Run Test Suite: res://test/ticket_test.gd',
    'Overall Summary: 5 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 4 orphans |',
  ]);
  assert.deepEqual(onlyTotals, { total: 4, suites: [] });

  const noSummary = orphansPrinted([
    'Run Test Suite: res://test/ticket_test.gd',
    'Statistics: 3 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 4 orphans |',
    'Run Test Suite: res://test/purse_test.gd',
    'Statistics: 1 test case | 0 errors | 0 failures | 0 flaky | 0 skipped | 2 orphans |',
  ]);
  assert.equal(noSummary.total, 6, 'summed from the suites when no summary line was read');
  assert.equal(noSummary.suites.length, 2);
}

function testFinishedSuitesAreReadOffTheConsole(): void {
  const printed = [
    'Scanning for test suites in: res://test',
    'Run Test Suite: res://test/a_test.gd',
    '  res://test/a_test.gd > test_one STARTED',
    '  res://test/a_test.gd > test_one PASSED 10ms',
    '  res://test/a_test.gd > test_two STARTED',
    '  res://test/a_test.gd > test_two PASSED 1s 969ms',
    'Statistics: 2 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 2s 6ms',
    'Run Test Suite: res://test/my suites/b_test.gd',
    '  res://test/my suites/b_test.gd > test_fails STARTED',
    '  res://test/my suites/b_test.gd > test_fails FAILED 1s 993ms',
    '  Report:',
    '  Expecting:',
    ' 2',
    ' but was',
    " 1\tat 'test_fails' in res://test/my suites/b_test.gd:6",
    '  res://test/my suites/b_test.gd > test_errs:1 (a, b) STARTED',
    '  res://test/my suites/b_test.gd > test_errs:1 (a, b) FAILED 5ms',
    'Statistics: 2 test cases | 1 errors | 1 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 2s 21ms',
    'Run Test Suite: res://test/c_test.gd',
    '  res://test/c_test.gd > test_long STARTED',
  ];
  assert.deepEqual(suitesPrinted(printed), {
    finished: [
      {
        path: 'res://test/a_test.gd',
        cases: 2,
        errors: 0,
        failures: 0,
        failed: [],
        ran: [
          { name: 'test_one', verdict: 'PASSED' },
          { name: 'test_two', verdict: 'PASSED' },
        ],
      },
      {
        path: 'res://test/my suites/b_test.gd',
        cases: 2,
        errors: 1,
        failures: 1,
        failed: ['test_fails', 'test_errs:1 (a, b)'],
        ran: [
          { name: 'test_fails', verdict: 'FAILED' },
          { name: 'test_errs:1 (a, b)', verdict: 'FAILED' },
        ],
      },
    ],
    running: 'res://test/c_test.gd',
  });
  const ended = [
    ...printed,
    '  res://test/c_test.gd > test_long PASSED 2m 0s',
    'Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 2m 0s',
    'Overall Summary: 5 test cases | 1 errors | 1 failures | 0 flaky | 0 skipped | 0 orphans |',
  ];
  assert.deepEqual(
    suitesPrinted(ended).finished.map((suite) => suite.path),
    ['res://test/a_test.gd', 'res://test/my suites/b_test.gd', 'res://test/c_test.gd'],
    'the overall summary is not a suite',
  );
  assert.equal(suitesPrinted(ended).running, null);
  assert.equal(
    testProgressMessage(printed, 125_400),
    '2 suites have finished, 1 with failures, running res://test/c_test.gd, 2m 5s in.',
  );
  assert.equal(
    testProgressMessage(printed.slice(0, 4), 9_999),
    'No suite has finished, running res://test/a_test.gd, 9s in.',
  );
  assert.equal(testProgressMessage(printed.slice(0, 7), 30_000), 'One suite has finished, 30s in.');
  assert.equal(testProgressMessage([], 1_000), 'No suite has finished, 1s in.');
}

testASuiteWithASpaceInItsPathKeepsItsOrphans();
testARunThatFoundNothingIsNotAPass();
testARunThatSaidNothingOfTheSortIsLeftAlone();
testOrphansAreReadOffTheConsole();
testScriptErrorsAreReadOffTheConsole();
testFinishedSuitesAreReadOffTheConsole();
console.log('gdunit console tests passed');
