import assert from 'node:assert/strict';
import { parseJUnit } from '../../src/junit.js';
import { casesRan, judgeEngine } from '../../src/suite-judge.js';
import { asArray, get } from '../support/json.js';
import { caseLine, readRun } from '../support/regression/console-reports.js';
import { FED_A, type FedCase, fedCase, fedRunAnswered } from '../support/regression/fed-runs.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { commandTestEngines } from '../support/regression/run-results.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { commandTestProject } from '../support/regression/test-command-projects.js';
import { sweep } from '../support/sweep.js';

/** What gdUnit4 prints under a case skipped with do_skip, as it printed it. */
function skipBlock(reason: string): string[] {
  return ['  Report:', '  This test is skipped!', `  Reason: '${reason}'`, '', ''];
}

/** A case or row skipped with do_skip: printed passed, with the skip under it, and written skipped. */
function fedSkipped(path: string, name: string, reason: string): FedCase {
  return {
    name,
    printed: [caseLine(path, name, 'PASSED', '0ms'), ...skipBlock(reason)],
    skipped: reason,
  };
}

/**
 * A run of three suites as gdUnit4 printed it: one with two cases skipped with do_skip, one with
 * every row of a case skipped, and one skipped whole from its before().
 */
const SKIPS_PRINTED = [
  'Run Test Suite: res://test/one_skip_test.gd',
  '  res://test/one_skip_test.gd > test_a STARTED',
  '  res://test/one_skip_test.gd > test_a PASSED 44ms',
  '',
  '  res://test/one_skip_test.gd > test_skipped STARTED',
  '  res://test/one_skip_test.gd > test_skipped PASSED 0ms',
  ...skipBlock('not ready yet'),
  '  res://test/one_skip_test.gd > test_conditional STARTED',
  '  res://test/one_skip_test.gd > test_conditional PASSED 0ms',
  ...skipBlock('only on Nowhere'),
  '  res://test/one_skip_test.gd > test_b STARTED',
  '  res://test/one_skip_test.gd > test_b PASSED 52ms',
  '',
  'Statistics: 4 test cases | 0 errors | 0 failures | 0 flaky | 2 skipped | 0 orphans | PASSED 458ms',
  '',
  '',
  'Run Test Suite: res://test/rows_skip_test.gd',
  ...[1, 2, 3].flatMap((value) => [
    `  res://test/rows_skip_test.gd > test_rows:${String(value - 1)} (${String(value)}) STARTED`,
    `  res://test/rows_skip_test.gd > test_rows:${String(value - 1)} (${String(value)}) PASSED 0ms`,
    ...skipBlock('rows wait'),
  ]),
  '  res://test/rows_skip_test.gd > test_ok STARTED',
  '  res://test/rows_skip_test.gd > test_ok PASSED 32ms',
  '',
  'Statistics: 4 test cases | 0 errors | 0 failures | 0 flaky | 3 skipped | 0 orphans | PASSED 432ms',
  '',
  '',
  'Run Test Suite: res://test/whole_skip_test.gd',
  ...['test_a', 'test_b'].flatMap((name) => [
    `  res://test/whole_skip_test.gd > ${name} STARTED`,
    `  res://test/whole_skip_test.gd > ${name} PASSED 0ms`,
    ...skipBlock('Skipped from the entire test suite'),
  ]),
  '  whole_skip_test > finalize()  Report:',
  '  The Entire test-suite is skipped!',
  '  Skipped 2 tests',
  "  Reason: 'the whole suite waits'",
  '',
  'Statistics: 2 test cases | 0 errors | 0 failures | 0 flaky | 2 skipped | 0 orphans | PASSED 0ms',
  '',
  '',
  'Overall Summary: 10 test cases | 0 errors | 0 failures | 0 flaky | 7 skipped | 0 orphans |',
  'Executed test suites: (3/3)',
  'Executed test cases : (3/10), 7 skipped',
].join('\n');

/**
 * A case skipped with do_skip fails the run in gdharness test and in project_test, listed with its
 * reason. gdUnit4 prints it passed and exits 0, so a run of one skipped case beside passing ones was
 * called passed.
 */
export function testACaseSkippedWithDoSkipFailsTheRunInBothTools(): void {
  const { answer, faults } = fedRunAnswered([
    {
      path: FED_A,
      cases: [fedCase(FED_A, 'test_a'), fedSkipped(FED_A, 'test_later', 'not yet'), fedCase(FED_A, 'test_b')],
      closed: 'PASSED',
    },
  ]);
  assert.deepEqual(
    [answer['passed'], answer['verdict'], answer['casesSkipped'], answer['suitesPassed'], answer['skipped']],
    [
      false,
      'one case skipped with do_skip, so it never ran',
      [{ test: `${FED_A} > test_later`, reason: 'not yet' }],
      0,
      1,
    ],
    'project_test',
  );
  assert.equal(
    answer['note'],
    'gdUnit4 skipped what casesSkipped names because it was declared with do_skip, though it printed it passed first. Each entry carries the skip_reason it was given. The run is not called passed, as gdharness test judges it.',
  );
  assert.deepEqual(
    faults,
    [`${FED_A} > test_later never ran: gdUnit4 skipped it, saying "not yet"`],
    'gdharness test',
  );
  const clean = fedRunAnswered([
    { path: FED_A, cases: [fedCase(FED_A, 'test_a'), fedCase(FED_A, 'test_b')], closed: 'PASSED' },
  ]);
  assert.deepEqual(
    [clean.answer['passed'], clean.answer['verdict'], 'casesSkipped' in clean.answer, clean.faults],
    [true, 'passed', false, []],
    'a run that skipped nothing',
  );
}

/**
 * A suite skipped whole fails the run, named by its path with the reason its before() gave, not
 * the reason gdUnit4 prints under each of its cases.
 */
export function testASuiteSkippedWholeFailsTheRunWithItsReason(): void {
  const closing = [
    '  whole_a_test > finalize()  Report:',
    '  The Entire test-suite is skipped!',
    '  Skipped 2 tests',
    "  Reason: 'the whole suite waits'",
    '',
  ];
  const whole = 'Skipped from the entire test suite';
  const second = fedSkipped(FED_A, 'test_b', whole);
  const { answer, faults } = fedRunAnswered([
    {
      path: FED_A,
      cases: [fedSkipped(FED_A, 'test_a', whole), { ...second, printed: [...second.printed, ...closing] }],
      closed: 'PASSED',
    },
  ]);
  assert.deepEqual(
    [answer['passed'], answer['verdict'], answer['casesSkipped']],
    [
      false,
      '2 cases skipped with do_skip, so they never ran',
      [
        { test: `${FED_A} > test_a`, reason: whole },
        { test: `${FED_A} > test_b`, reason: whole },
      ],
    ],
    'project_test',
  );
  assert.deepEqual(
    faults,
    [
      `${FED_A} > test_a never ran: gdUnit4 skipped it, saying "${whole}"`,
      `${FED_A} > test_b never ran: gdUnit4 skipped it, saying "${whole}"`,
    ],
    'gdharness test',
  );
}

/**
 * A case whose every row is skipped never ran a row, and the run does not say they passed: 324 rows
 * of one suite were skipped beside a summary of 352 cases passed.
 */
export function testACaseWithEveryRowSkippedIsNoPass(): void {
  const rows = Array.from({ length: 324 }, (_unused, row) =>
    fedSkipped(FED_A, `test_rows:${String(row)} (${String(row + 1)})`, 'rows wait'),
  );
  const { answer, faults } = fedRunAnswered([{ path: FED_A, cases: rows, closed: 'PASSED' }]);
  assert.deepEqual(
    [answer['passed'], answer['verdict'], asArray(answer['casesSkipped']).length],
    [false, '324 cases skipped with do_skip, so they never ran', 324],
    'project_test',
  );
  assert.equal(faults.length, 324, 'gdharness test names each row');
  assert.equal(
    faults[323],
    `${FED_A} > test_rows:323 (324) never ran: gdUnit4 skipped it, saying "rows wait"`,
  );
  const read = readRun(
    [
      `Run Test Suite: ${FED_A}`,
      ...rows.flatMap((one) => [caseLine(FED_A, one.name, 'STARTED'), ...one.printed]),
    ].join('\n'),
  );
  assert.equal(casesRan(read), 0, 'none of the 324 rows ran');
}

/**
 * Read against what gdUnit4 printed for three suites with skips: each skip with the reason it was
 * given, a suite skipped whole once, and the cases that ran counted without the skipped.
 */
export function testSkipsAreReadFromWhatGdUnitPrinted(): void {
  const printed = readRun(SKIPS_PRINTED);
  assert.deepEqual(
    printed.skipped,
    [
      { suite: 'res://test/one_skip_test.gd', name: 'test_skipped', reason: 'not ready yet' },
      { suite: 'res://test/one_skip_test.gd', name: 'test_conditional', reason: 'only on Nowhere' },
      { suite: 'res://test/rows_skip_test.gd', name: 'test_rows:0 (1)', reason: 'rows wait' },
      { suite: 'res://test/rows_skip_test.gd', name: 'test_rows:1 (2)', reason: 'rows wait' },
      { suite: 'res://test/rows_skip_test.gd', name: 'test_rows:2 (3)', reason: 'rows wait' },
      {
        suite: 'res://test/whole_skip_test.gd',
        name: 'test_a',
        reason: 'Skipped from the entire test suite',
      },
      {
        suite: 'res://test/whole_skip_test.gd',
        name: 'test_b',
        reason: 'Skipped from the entire test suite',
      },
    ],
    'what was skipped, and why',
  );
  assert.deepEqual(
    [printed.mismatched, printed.unrunnable],
    [[], []],
    'none of it is a row or case gdUnit4 cannot run',
  );
  assert.equal(casesRan(printed), 3, 'ten cases in the report, seven of them skipped');
  const judged = judgeEngine(
    printed,
    {
      suites: [
        {
          path: 'res://test/one_skip_test.gd',
          cases: ['test_a', 'test_skipped', 'test_conditional', 'test_b'],
        },
        { path: 'res://test/rows_skip_test.gd', cases: ['test_rows', 'test_ok'] },
        { path: 'res://test/whole_skip_test.gd', cases: ['test_a', 'test_b'] },
      ],
      expected: { errors: {}, warnings: {} },
    },
    { code: 0, signal: null, ended: null },
  );
  assert.deepEqual(
    [judged.passed, judged.faults, judged.passedSuites],
    [
      false,
      [
        'res://test/one_skip_test.gd > test_skipped never ran: gdUnit4 skipped it, saying "not ready yet"',
        'res://test/one_skip_test.gd > test_conditional never ran: gdUnit4 skipped it, saying "only on Nowhere"',
        'res://test/rows_skip_test.gd > test_rows:0 (1) never ran: gdUnit4 skipped it, saying "rows wait"',
        'res://test/rows_skip_test.gd > test_rows:1 (2) never ran: gdUnit4 skipped it, saying "rows wait"',
        'res://test/rows_skip_test.gd > test_rows:2 (3) never ran: gdUnit4 skipped it, saying "rows wait"',
        'res://test/whole_skip_test.gd > test_a never ran: gdUnit4 skipped it, saying "Skipped from the entire test suite"',
        'res://test/whole_skip_test.gd > test_b never ran: gdUnit4 skipped it, saying "Skipped from the entire test suite"',
      ],
      [],
    ],
    'every suite fails',
  );
}

/**
 * A skip only the report holds is listed too, with the reason the report wrote, so project_test never
 * fails a run with nothing named.
 */
export function testASkipOnlyTheReportHoldsIsListed(): void {
  const { answer } = fedRunAnswered([
    {
      path: FED_A,
      cases: [
        { ...fedCase(FED_A, 'test_later'), skipped: 'the console said nothing' },
        fedCase(FED_A, 'test_a'),
      ],
      closed: 'PASSED',
    },
  ]);
  assert.deepEqual(
    [answer['passed'], answer['casesSkipped']],
    [false, [{ test: `${FED_A} > test_later`, reason: 'the console said nothing' }]],
  );
}

/**
 * A row skipped for data that does not fit and a case gdUnit4 cannot run are answered as before,
 * under their own lists, and no skip is listed twice.
 */
export function testARowForItsDataAndAnUnrunnableCaseAreNotListedAsSkips(): void {
  const under = (reason: string[]): string[] => ['  Report:', '  This test is skipped!', ...reason, '', ''];
  const fit = (index: number, value: number): FedCase => ({
    name: `test_p:${String(index)} (${String(value)})`,
    printed: [
      caseLine(FED_A, `test_p:${String(index)} (${String(value)})`, 'PASSED', '0ms'),
      ...under([
        "  Reason: '",
        `The test data set at index (${String(index)}) does not match the expected test parameters:`,
        '\ttest function: func test...(a: int,b: int)',
        `\ttest input values: [${String(value)}]`,
        "'",
      ]),
    ],
    skipped: `The test data set at index (${String(index)}) does not match the expected test parameters:\n\ttest function: func test...(a: int,b: int)\n\ttest input values: [${String(value)}]`,
  });
  const typo = `Unknown test case argument's ["value"] found.`;
  const { answer, faults } = fedRunAnswered([
    {
      path: FED_A,
      cases: [
        fit(0, 1),
        {
          name: 'test_typo',
          printed: [caseLine(FED_A, 'test_typo', 'PASSED', '0ms'), ...under([`  Reason: '${typo}'`])],
          skipped: typo,
        },
      ],
      closed: 'PASSED',
    },
  ]);
  assert.deepEqual(
    [
      answer['passed'],
      asArray(answer['rowsMismatched']).length,
      asArray(answer['casesUnrunnable']),
      answer['casesSkipped'],
    ],
    [false, 1, [{ test: `${FED_A} > test_typo`, reason: typo }], undefined],
    JSON.stringify(answer),
  );
  assert.deepEqual(
    faults.map((fault) => fault.replace(/ never ran.*/s, '').replace(/\n.*/s, '')),
    [`${FED_A} > test_p:0 (1)`, `${FED_A} > test_typo`],
    'gdharness test names each once',
  );
}

/**
 * A case and a suite skipped with do_skip fail a real run of both tools, each skip with its reason,
 * and gdharness test counts the cases that ran: gdUnit4 printed them passed.
 */
export async function testRealSkipsFailARunOfBothTools(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    writeTree(project, {
      'tests/skips_test.gd': [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_runs() -> void:',
        '\tassert_int(1).is_equal(1)',
        '',
        '',
        'func test_waits(_do_skip := true, _skip_reason := "not ready yet") -> void:',
        '\tassert_bool(false).is_true()',
        '',
      ].join('\n'),
      'tests/whole_test.gd': [
        'extends GdUnitTestSuite',
        '',
        '',
        'func before(_do_skip := true, _skip_reason := "the whole suite waits") -> void:',
        '\tpass',
        '',
        '',
        'func test_first() -> void:',
        '\tassert_int(1).is_equal(1)',
        '',
        '',
        'func test_second() -> void:',
        '\tassert_int(2).is_equal(2)',
        '',
      ].join('\n'),
    });
    const ran = test('tests/skips_test.gd', 'tests/whole_test.gd');
    assert.equal(ran.status, 1, ran.said);
    assert.match(
      ran.said,
      /res:\/\/tests\/skips_test\.gd > test_waits never ran: gdUnit4 skipped it, saying "not ready yet"/,
      ran.said,
    );
    for (const name of ['test_first', 'test_second']) {
      assert.match(
        ran.said,
        new RegExp(
          `res://tests/whole_test\\.gd > ${name} never ran: gdUnit4 skipped it, saying "Skipped from the entire test suite"`,
        ),
        ran.said,
      );
    }
    assert.match(ran.said, /^Failed: 3 problems, listed above\. Ran 1 case in 2 suites /m, ran.said);
    assert.doesNotMatch(ran.said, /^Passed: /m, ran.said);
    await withStdioServer(
      async (_call, request) => {
        const answered = async (path: string): Promise<{ answer: unknown; text: string }> => {
          const response = await request(
            'tools/call',
            { name: 'project_test', arguments: { projectPath: project, path } },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          const blocks = asArray(get(response, 'result', 'content')).map((block) =>
            String(get(block, 'text')),
          );
          return {
            answer: JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown,
            text: blocks.join('\n'),
          };
        };
        const oneCase = await answered('res://tests/skips_test.gd');
        assert.deepEqual(
          [
            get(oneCase.answer, 'passed'),
            get(oneCase.answer, 'verdict'),
            get(oneCase.answer, 'casesSkipped'),
          ],
          [
            false,
            'one case skipped with do_skip, so it never ran',
            [{ test: 'res://tests/skips_test.gd > test_waits', reason: 'not ready yet' }],
          ],
          oneCase.text,
        );
        const whole = await answered('res://tests/whole_test.gd');
        assert.deepEqual(
          [get(whole.answer, 'passed'), get(whole.answer, 'verdict'), get(whole.answer, 'casesSkipped')],
          [
            false,
            '2 cases skipped with do_skip, so they never ran',
            ['test_first', 'test_second'].map((name) => ({
              test: `res://tests/whole_test.gd > ${name}`,
              reason: 'Skipped from the entire test suite',
            })),
          ],
          whole.text,
        );
      },
      { GODOT_PATH: engines.godotPath },
    );
  } finally {
    sweep(project, slots, checkouts);
  }
}

/**
 * An engine whose only suite was skipped whole says why nothing ran in the skip, so the run adds no
 * "executed no test case" problem. An engine that executed nothing with no skip keeps it.
 */
export function testAnEngineWhoseCasesAllSkippedAddsNoNothingRanProblem(): void {
  const clean = { code: 0, signal: null, ended: null };
  const wholeSuite = [
    'Run Test Suite: res://test/whole_skip_test.gd',
    ...['test_a', 'test_b'].flatMap((name) => [
      `  res://test/whole_skip_test.gd > ${name} STARTED`,
      `  res://test/whole_skip_test.gd > ${name} PASSED 0ms`,
      ...skipBlock('Skipped from the entire test suite'),
    ]),
    '  whole_skip_test > finalize()  Report:',
    '  The Entire test-suite is skipped!',
    '  Skipped 2 tests',
    "  Reason: 'the whole suite waits'",
    '',
    'Statistics: 2 test cases | 0 errors | 0 failures | 0 flaky | 2 skipped | 0 orphans | PASSED 0ms',
    '',
    'Overall Summary: 2 test cases | 0 errors | 0 failures | 0 flaky | 2 skipped | 0 orphans |',
    'Executed test suites: (1/1)',
    'Executed test cases : (0/2), 2 skipped',
  ].join('\n');
  const skipped = judgeEngine(
    readRun(wholeSuite),
    {
      suites: [{ path: 'res://test/whole_skip_test.gd', cases: ['test_a', 'test_b'] }],
      expected: { errors: {}, warnings: {} },
    },
    clean,
  );
  assert.deepEqual(
    skipped.faults,
    [
      'res://test/whole_skip_test.gd > test_a never ran: gdUnit4 skipped it, saying "Skipped from the entire test suite"',
      'res://test/whole_skip_test.gd > test_b never ran: gdUnit4 skipped it, saying "Skipped from the entire test suite"',
    ],
    'a suite skipped whole',
  );
  const nothing = judgeEngine(
    readRun(
      [
        'Godot Engine v4.7.2.stable.official - https://godotengine.org',
        'Executed test suites: (0/0)',
        'Executed test cases : (0/0)',
      ].join('\n'),
      [parseJUnit('<testsuites></testsuites>')],
    ),
    { suites: [], expected: { errors: {}, warnings: {} } },
    clean,
  );
  assert.deepEqual(
    nothing.faults,
    ['the run executed no test case at all, whatever it exited with'],
    'an engine that ran nothing with no skip',
  );
}

/**
 * A case gdUnit4 cannot run as declared never ran either, so beside a skip, or alone, it is not
 * counted as ran, and the run adds no "executed no test case" problem the listed cases already say.
 */
export function testAnUnrunnableCaseIsNotCountedAsRan(): void {
  const clean = { code: 0, signal: null, ended: null };
  const typo = `Unknown test case argument's ["value"] found.`;
  const run = (skip: boolean): string =>
    [
      'Run Test Suite: res://test/s_test.gd',
      '  res://test/s_test.gd > test_typo STARTED',
      '  res://test/s_test.gd > test_typo PASSED 0ms',
      '  Report:',
      '  This test is skipped!',
      `  Reason: '${typo}'`,
      '',
      '',
      ...(skip
        ? [
            '  res://test/s_test.gd > test_later STARTED',
            '  res://test/s_test.gd > test_later PASSED 0ms',
            ...skipBlock('not yet'),
          ]
        : []),
      `Statistics: ${skip ? '2' : '1'} test cases | 0 errors | 0 failures | 0 flaky | ${skip ? '2' : '1'} skipped | 0 orphans | PASSED 0ms`,
      '',
      `Overall Summary: ${skip ? '2' : '1'} test cases | 0 errors | 0 failures | 0 flaky | ${skip ? '2' : '1'} skipped | 0 orphans |`,
      'Executed test suites: (1/1)',
      `Executed test cases : (0/${skip ? '2' : '1'}), ${skip ? '2' : '1'} skipped`,
    ].join('\n');
  const handed = (skip: boolean): Parameters<typeof judgeEngine>[1] => ({
    suites: [{ path: 'res://test/s_test.gd', cases: skip ? ['test_typo', 'test_later'] : ['test_typo'] }],
    expected: { errors: {}, warnings: {} },
  });
  const typoFault = `res://test/s_test.gd > test_typo never ran: gdUnit4 skipped it, saying "${typo}"`;
  const both = readRun(run(true));
  assert.deepEqual(
    [casesRan(both), judgeEngine(both, handed(true), clean).faults],
    [0, [typoFault, 'res://test/s_test.gd > test_later never ran: gdUnit4 skipped it, saying "not yet"']],
    'a skip beside a case gdUnit4 cannot run',
  );
  const alone = readRun(run(false));
  assert.deepEqual(
    [casesRan(alone), judgeEngine(alone, handed(false), clean).faults],
    [0, [typoFault]],
    'a case gdUnit4 cannot run, alone',
  );
  const row = readRun(
    [
      'Run Test Suite: res://test/s_test.gd',
      '  res://test/s_test.gd > test_p:0 (1) STARTED',
      '  res://test/s_test.gd > test_p:0 (1) PASSED 0ms',
      '  Report:',
      '  This test is skipped!',
      "  Reason: '",
      'The test data set at index (0) does not match the expected test parameters:',
      '\ttest function: func test...(a: int,b: int)',
      '\ttest input values: [1]',
      "'",
      '',
      'Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 1 skipped | 0 orphans | PASSED 0ms',
      '',
      'Overall Summary: 1 test cases | 0 errors | 0 failures | 0 flaky | 1 skipped | 0 orphans |',
      'Executed test suites: (1/1)',
      'Executed test cases : (0/1), 1 skipped',
    ].join('\n'),
  );
  const rowHanded = { ...handed(false), suites: [{ path: 'res://test/s_test.gd', cases: ['test_p'] }] };
  assert.deepEqual(
    [casesRan(row), judgeEngine(row, rowHanded, clean).faults],
    [
      0,
      [
        'res://test/s_test.gd > test_p:0 (1) never ran: gdUnit4 skipped it, saying "The test data set at index (0) does not match the expected test parameters:\n\ttest function: func test...(a: int,b: int)\n\ttest input values: [1]"',
      ],
    ],
    'a row whose data does not fit, alone',
  );
}
