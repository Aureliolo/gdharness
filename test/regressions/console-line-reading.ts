import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readExpected } from '../../src/declared-errors.js';
import { CRASH_HEADER, caseLineOf, GameLog, type LogEntry, suiteOpenedBy } from '../../src/game-log.js';
import { suitesPrinted } from '../../src/gdunit-console.js';
import { withNestedErrors } from '../../src/run-read.js';
import { judgeEngine } from '../../src/suite-judge.js';
import { cannedRun, caseLine, readRun, S_TEST } from '../support/regression/console-reports.js';

export function testEveryReaderOfTheConsoleKnowsALineAlike(): void {
  const clean = { code: 0, signal: null, ended: null };
  const lines: readonly [string, string, string | null][] = [
    ['  res://tests/s_test.gd > test_a FAILED 5ms', 'test_a', 'FAILED'],
    ['  res://tests/s_test.gd > test_a:1 (x, y) FAILED (retry 2) 1min 2s 30ms', 'test_a:1 (x, y)', 'FAILED'],
    ['  res://tests/s_test.gd > test_a FLAKY (2 retries) 9ms', 'test_a', 'FLAKY'],
    ['  res://tests/s_test.gd > test_a WARNING 5ms', 'test_a', 'WARNING'],
    ['  res://tests/s_test.gd > test_a ERROR 5ms', 'test_a', null],
    ['  res://tests/S_Test.cs > test_a FAILED 5ms', 'test_a', null],
  ];
  for (const [line, name, verdict] of lines) {
    const read = caseLineOf(line);
    assert.deepEqual(
      [read?.name, read?.verdict ?? null],
      verdict === null ? [undefined, null] : [name, verdict],
      `the case line ${line}`,
    );
    const progress = suitesPrinted([
      `Run Test Suite: ${S_TEST}`,
      line,
      'Statistics: 1 test cases | 0 errors | 1 failures | 0 flaky | 0 skipped | 0 orphans | FAILED 5ms',
    ]).finished[0]?.failed;
    assert.deepEqual(
      progress,
      verdict === 'FAILED' ? [name] : [],
      `the progress reader reads ${line} as the shared reader does`,
    );
    const log = new GameLog();
    log.append('stderr', `ERROR: bad\n${line}\n`);
    assert.deepEqual(
      log.all[0]?.detail ?? [],
      verdict === null ? [line.trim()] : [],
      `the game log takes ${line} as detail of the error above it only when it is no case line`,
    );
  }

  const coloured = '\u001b[38;2;0;206;209mRun Test Suite: \u001b[0mres://my tests/ticket_test.gd';
  assert.equal(
    suiteOpenedBy(coloured),
    null,
    'a line holding the colour codes is not stripped by the reader',
  );
  assert.deepEqual(
    [
      suiteOpenedBy('Run Test Suite: res://my tests/ticket_test.gd'),
      suiteOpenedBy('Run Test Suite: res://a.cs'),
    ],
    ['res://my tests/ticket_test.gd', null],
    'a suite path holding a space, and a script that is no GDScript',
  );
  assert.deepEqual(
    [...readRun(`${coloured}\n`).suites.keys()],
    ['res://my tests/ticket_test.gd'],
    'the judge opens the suite of a line the progress reader opens',
  );
  assert.deepEqual(
    suitesPrinted([
      'prefix Run Test Suite: res://a_test.gd',
      'Statistics: 0 test cases | 0 errors | 0 failures',
    ]).finished.map((suite) => suite.path),
    ['res://a_test.gd'],
    'and the progress reader opens the suite of a line after other text, which the judge does too',
  );
  assert.deepEqual([...readRun('x Run Test Suite: res://a_test.gd\n').suites.keys()], ['res://a_test.gd']);

  const handed = { suites: [{ path: S_TEST, cases: ['test_a'] }], expected: { errors: {}, warnings: {} } };
  for (const header of [
    'CrashHandlerException: Program crashed with signal 11',
    'handle_crash: Program crashed with signal 11',
  ]) {
    const crashed = judgeEngine(readRun(`${header}\nbacktrace\n`), handed, clean).faults[0];
    assert.equal(
      crashed,
      'the engine crashed, its crash handler reporting signal 11',
      `the judge knows ${header}`,
    );
    const log = new GameLog();
    log.append('stderr', `${header}\n  frame 1\n`);
    assert.deepEqual(
      [log.all.length, log.all[0]?.severity, log.all[0]?.detail],
      [1, 'error', ['frame 1']],
      `the game log knows ${header}`,
    );
  }
  assert.ok(CRASH_HEADER.test('handle_crash: Program crashed'), 'a handler naming no signal');
  assert.ok(!CRASH_HEADER.test('segfault_handler: Program crashed'), 'and no other handler');
  const other = new GameLog();
  other.append('stderr', 'segfault_handler: Program crashed with signal 11\n');
  assert.equal(other.count('error'), 0, 'the game log and the judge agree on a handler neither knows');
  assert.ok(
    !judgeEngine(readRun('segfault_handler: Program crashed with signal 11\n'), handed, clean).faults.some(
      (fault) => fault.includes('crash handler'),
    ),
  );
}

export function testNestedErrorsAndDeclaredErrorsAreRead(): void {
  const entry = (severity: LogEntry['severity'], said: string, index: number): LogEntry => ({
    index,
    severity,
    source: 'stderr',
    text: said,
    detail: [],
  });
  const nested = 'While attempting to print an error, another error was printed:';
  const printed = readRun(
    cannedRun(
      [caseLine(S_TEST, 'test_a', 'STARTED'), caseLine(S_TEST, 'test_a', 'PASSED', '5ms')],
      'PASSED',
      1,
    ),
  );
  assert.equal(withNestedErrors(printed, []), printed, 'a log with none leaves the run as it was');
  assert.equal(
    withNestedErrors(printed, [entry('info', nested, 0), entry('info', 'Stack overflow', 1)]),
    printed,
    'a pair whose second entry is no error',
  );
  const joined = withNestedErrors(printed, [
    entry('info', nested, 0),
    entry('error', 'Stack overflow', 1),
    entry('info', 'something else', 2),
    entry('error', 'not nested', 3),
    entry('info', ` ${nested} `, 4),
    entry('error', 'Second overflow', 5),
  ]);
  assert.deepEqual(
    joined.errors.map((error) => [error.text, error.suite, error.during, error.warning, error.at]),
    [
      ['Stack overflow', null, null, false, printed.lines.length],
      ['Second overflow', null, null, false, printed.lines.length],
    ],
    'each pair adds one error that belongs to no suite',
  );
  const verdict = judgeEngine(
    joined,
    { suites: [{ path: S_TEST, cases: ['test_a'] }], expected: { errors: {}, warnings: {} } },
    { code: 0, signal: null, ended: null },
  );
  assert.deepEqual(
    [verdict.faults, verdict.unattributed],
    [
      [
        'an engine error outside every suite: Stack overflow',
        'an engine error outside every suite: Second overflow',
      ],
      true,
    ],
    'and fails the run',
  );

  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-expected-'));
  try {
    const written = (name: string, body: string): string => {
      const file = join(directory, name);
      writeFileSync(file, body);
      return file;
    };
    assert.deepEqual(
      readExpected(
        written(
          'good.json',
          JSON.stringify({
            errors: { [S_TEST]: { test_a: ['one', 'two'], test_b: ['x'] } },
            warnings: { [S_TEST]: { test_a: ['careful'] }, 'res://other.gd': {} },
          }),
        ),
      ),
      {
        errors: { [S_TEST]: { test_a: ['one', 'two'], test_b: ['x'] } },
        warnings: { [S_TEST]: { test_a: ['careful'] }, 'res://other.gd': {} },
      },
      'the errors and warnings each suite declares, by function',
    );
    assert.deepEqual(
      readExpected(
        written(
          'odd.json',
          JSON.stringify({
            errors: { [S_TEST]: { test_a: 'not a list', test_b: [1, 2], test_c: ['kept'] }, 'res://x.gd': 5 },
            warnings: [],
          }),
        ),
      ),
      { errors: { [S_TEST]: { test_c: ['kept'] }, 'res://x.gd': {} }, warnings: {} },
      'a part that is not the shape the runner writes declares nothing',
    );
    const nothing = { errors: {}, warnings: {} };
    assert.deepEqual(readExpected(written('broken.json', '{"errors": ')), nothing, 'a file cut short');
    assert.deepEqual(readExpected(written('array.json', '[1]')), nothing, 'a file that is no object');
    assert.deepEqual(readExpected(join(directory, 'missing.json')), nothing, 'no file');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
