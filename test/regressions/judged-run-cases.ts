import assert from 'node:assert/strict';
import { judgeEngine } from '../../src/suite-judge.js';
import { rowsAcross } from '../../src/suite-rows.js';
import { cannedRun, caseLine, readRun, S_TEST } from '../support/regression/console-reports.js';

export function testAJudgedRunNamesWhatNoHandedSuiteShows(): void {
  const clean = { code: 0, signal: null, ended: null };
  const header = 'Godot Engine v4.7.2.stable.official - https://godotengine.org';
  const handed = (cases: readonly string[], expected: Record<string, readonly string[]> = {}) => ({
    suites: [{ path: S_TEST, cases }],
    expected: { errors: { [S_TEST]: expected }, warnings: {} },
  });

  const other = 'res://tests/other_test.gd';
  const closed = (verdict: string): string =>
    `Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | ${verdict} 5ms`;
  const unasked = [
    header,
    `Run Test Suite: ${S_TEST}`,
    caseLine(S_TEST, 'test_a', 'STARTED'),
    caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
    closed('PASSED'),
    `Run Test Suite: ${other}`,
    caseLine(other, 'test_b', 'STARTED'),
    caseLine(other, 'test_b', 'FAILED', '5ms'),
    closed('FAILED'),
    '',
    'Executed test suites: (2/2)',
    'Executed test cases : (2/2)',
    ' Exit code: 100',
  ].join('\r\n');
  const ranUnasked = judgeEngine(readRun(unasked), handed(['test_a']), { ...clean, code: 100 });
  assert.deepEqual(
    ranUnasked.faults,
    [`${other} ran here, which gdharness did not hand this engine, so its plan of the suites was wrong`],
    'a suite nothing handed the engine fails the run it ran in',
  );
  assert.equal(ranUnasked.passed, false);
  assert.deepEqual(ranUnasked.passedSuites, [S_TEST], 'and the suite that was handed still passed');

  const row = 'test_p:0 (1)';
  const retried = readRun(
    cannedRun([
      caseLine(S_TEST, row, 'STARTED'),
      caseLine(S_TEST, row, 'FAILED (retry 1)', '3ms'),
      caseLine(S_TEST, row, 'STARTED'),
      caseLine(S_TEST, row, 'PASSED', '3ms'),
    ]),
  );
  assert.deepEqual(
    retried.suites.get(S_TEST)?.cases.map((ran) => [ran.row, ran.verdict]),
    [
      [0, 'FAILED'],
      [0, 'PASSED'],
    ],
    'both tries of the row are read',
  );
  const dealtRows = [{ path: S_TEST, cases: ['test_p'], rows: { test_p: { only: [0] } } }];
  assert.deepEqual(
    rowsAcross([{ handed: dealtRows, printed: retried }]),
    [],
    'a row one engine tried twice ran in one engine',
  );
  assert.deepEqual(
    rowsAcross([
      { handed: dealtRows, printed: retried },
      { handed: dealtRows, printed: retried },
    ]).map((fault) => fault.fault),
    [`${S_TEST} > test_p ran row 0 in more than one engine`],
    'and a row two engines ran is still said',
  );

  const endedIn = (...printed: string[]): string =>
    [header, `Run Test Suite: ${S_TEST}`, caseLine(S_TEST, 'test_a', 'STARTED'), ...printed].join('\r\n');
  const killed = { code: null, signal: 'SIGSEGV', ended: null };
  const ended = [
    'the engine was ended by SIGSEGV',
    'the run wrote no JUnit report',
    `${S_TEST} never finished`,
  ];
  assert.deepEqual(
    judgeEngine(
      readRun(endedIn('ERROR: the store is closed')),
      handed(['test_a'], { test_a: ['the store is closed', 'said later'] }),
      killed,
    ).faults,
    ended,
    'a case the engine ended in printed what it declares, and owes nothing it had yet to print',
  );
  assert.deepEqual(
    judgeEngine(readRun(endedIn('ERROR: nobody declared this')), handed(['test_a']), killed).faults,
    [
      ...ended,
      `an engine error in ${S_TEST} > test_a: nobody declared this. If the suite prints it on purpose, list its text under "test_a" in the suite's GDHARNESS_EXPECTED_ERRORS`,
    ],
    'and an error it does not declare is still said',
  );

  const long = (line: string): { printed: ReturnType<typeof readRun>; ms: number } => {
    const began = performance.now();
    const printed = readRun(
      cannedRun([caseLine(S_TEST, 'test_a', 'STARTED'), line, caseLine(S_TEST, 'test_a', 'PASSED', '5ms')]),
    );
    return { printed, ms: performance.now() - began };
  };
  const spaced = `said${' '.repeat(200_000)}x`;
  const blanks = long(`ERROR: ${spaced}   `);
  assert.deepEqual(
    blanks.printed.errors.map((error) => [error.text === spaced, error.text.length, error.during]),
    [[true, spaced.length, 'test_a']],
    'an error is read whole, without the blanks after it',
  );
  assert.ok(blanks.ms < 5000, `a line of 200,000 blanks is read in ${blanks.ms.toFixed(0)} ms`);
  const warned = long(`WARNING: ${spaced}   `);
  assert.deepEqual(
    warned.printed.errors.map((error) => [error.text === spaced, error.warning]),
    [[true, true]],
    'and a warning as an error is',
  );
  assert.ok(warned.ms < 5000, `a warning of 200,000 blanks is read in ${warned.ms.toFixed(0)} ms`);
  const paths = long(`${'res://a.gd > '.repeat(20_000)}x`);
  assert.deepEqual(
    paths.printed.suites.get(S_TEST)?.cases.map((ran) => ran.name),
    ['test_a'],
    'a line naming a script many times and closing on no verdict is no case',
  );
  assert.ok(paths.ms < 5000, `a line naming a script 20,000 times is read in ${paths.ms.toFixed(0)} ms`);
  assert.deepEqual(
    readRun(
      cannedRun([
        caseLine(S_TEST, 'test PASSED once', 'STARTED'),
        `  ${S_TEST} > test PASSED once FAILED (retry 2) 1min 2s 3ms   `,
      ]),
    )
      .suites.get(S_TEST)
      ?.cases.map((ran) => [ran.name, ran.verdict, ran.seconds]),
    [['test PASSED once', 'FAILED', 62.003]],
    'a case line is read from its end, so a name holding a verdict is the name',
  );

  const quoting = 'the editor said: 2 resources still in use at exit';
  const leak = 'ERROR: 2 resources still in use at exit (run with --verbose for details).';
  const quoted = (after: readonly string[]): string =>
    [
      cannedRun([
        caseLine(S_TEST, 'test_a', 'STARTED'),
        `ERROR: ${quoting}`,
        caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
      ]),
      ...after,
    ].join('\r\n');
  assert.deepEqual(
    judgeEngine(readRun(quoted([])), handed(['test_a'], { test_a: [quoting] }), clean).faults,
    [],
    "a project's error quoting the engine's report is the error its case declares",
  );
  const leaked = judgeEngine(readRun(quoted([leak])), handed(['test_a'], { test_a: [quoting] }), clean);
  assert.deepEqual(
    leaked.faults.map((fault) => fault.slice(0, 60 + leak.length)),
    [`the engine exited holding what it should have freed: ${leak}`.slice(0, 60 + leak.length)],
    "and the engine's own line is still what it held",
  );
}

export function testARowSkippedForItsDataIsNoPass(): void {
  const clean = { code: 0, signal: null, ended: null };
  const handed = {
    suites: [{ path: S_TEST, cases: ['test_a', 'test_p'] }],
    expected: { errors: {}, warnings: {} },
  };
  const row = (index: number, value: number, skipped: boolean): string[] => [
    caseLine(S_TEST, `test_p:${String(index)} (${String(value)})`, 'STARTED'),
    caseLine(S_TEST, `test_p:${String(index)} (${String(value)})`, 'PASSED', '0ms'),
    ...(skipped
      ? [
          '  \u001b[38;2;0;206;209m\u001b[1m\u001b[4mReport:\u001b[0m',
          '  \u001b[38;2;128;128;128m\u001b[38;2;255;69;0mThis test is skipped!\u001b[0m',
          "  Reason: '\u001b[38;2;30;144;255m",
          `The test data set at index (${String(index)}) does not match the expected test parameters:`,
          '\ttest function: \u001b[38;2;255;250;250mfunc test...(a: int,b: int)\u001b[0m\u001b[38;2;30;144;255m',
          `\ttest input values: \u001b[38;2;255;250;250m[${String(value)}]\u001b[0m\u001b[38;2;30;144;255m`,
          "\u001b[0m'",
          '\u001b[0m\u001b[38;2;128;128;128m\u001b[0m',
        ]
      : []),
  ];
  const run = (skipped: boolean): string =>
    cannedRun([
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
      ...row(0, 1, skipped),
      ...row(1, 3, skipped),
    ]);
  const fitting = judgeEngine(readRun(run(false)), handed, clean);
  assert.deepEqual([fitting.faults, fitting.passedSuites], [[], [S_TEST]], 'rows that ran pass');
  const reason = (index: number, value: number): string =>
    `The test data set at index (${String(index)}) does not match the expected test parameters:\n\ttest function: func test...(a: int,b: int)\n\ttest input values: [${String(value)}]`;
  assert.deepEqual(
    readRun(run(true)).mismatched,
    [
      { suite: S_TEST, name: 'test_p:0 (1)', reason: reason(0, 1) },
      { suite: S_TEST, name: 'test_p:1 (3)', reason: reason(1, 3) },
    ],
    'each skipped row with the reason gdUnit4 gave',
  );
  const skipped = judgeEngine(readRun(run(true)), handed, clean);
  assert.deepEqual(
    skipped.faults,
    [
      `${S_TEST} > test_p:0 (1) never ran: gdUnit4 skipped it, saying "${reason(0, 1)}"`,
      `${S_TEST} > test_p:1 (3) never ran: gdUnit4 skipped it, saying "${reason(1, 3)}"`,
    ],
    'rows skipped beside a case that passed',
  );
  assert.deepEqual(skipped.passedSuites, [], 'and the suite did not pass');

  const declaredRun = (skipReason: string): string =>
    cannedRun([
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '0ms'),
      '  \u001b[38;2;0;206;209m\u001b[1m\u001b[4mReport:\u001b[0m',
      '  \u001b[38;2;128;128;128m\u001b[38;2;255;69;0mThis test is skipped!\u001b[0m',
      `  Reason: '\u001b[38;2;30;144;255m${skipReason}\u001b[0m'`,
      '\u001b[0m\u001b[38;2;128;128;128m\u001b[0m',
      caseLine(S_TEST, 'test_p', 'STARTED'),
      caseLine(S_TEST, 'test_p', 'PASSED', '5ms'),
    ]);
  const typo = `Unknown test case argument's ["value"] found.`;
  const unrunnable = judgeEngine(readRun(declaredRun(typo)), handed, clean);
  assert.deepEqual(
    [unrunnable.faults, unrunnable.passedSuites],
    [[`${S_TEST} > test_a never ran: gdUnit4 skipped it, saying "${typo}"`], []],
    'a case gdUnit4 cannot run as declared',
  );
  const onPurpose = judgeEngine(readRun(declaredRun('not yet')), handed, clean);
  assert.deepEqual(
    [onPurpose.faults, onPurpose.passedSuites],
    [[`${S_TEST} > test_a never ran: gdUnit4 skipped it, saying "not yet"`], []],
    'a case skipped with do_skip',
  );

  const afterClose = readRun(
    [
      `Run Test Suite: ${S_TEST}`,
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '0ms'),
      'Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 1ms',
      `  Reason: '${typo}'`,
      "  The test data set at index (0) does not match the expected test parameters: a, b\n'",
      'ERROR: said after the close',
    ].join('\n'),
  );
  assert.deepEqual(
    [afterClose.unrunnable, afterClose.mismatched, afterClose.errors.map((error) => error.suite)],
    [[], [], [null]],
    'a skip reason printed after the suite closed',
  );
}
