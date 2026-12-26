import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Expected } from '../../src/declared-errors.js';
import { unexpectedErrors } from '../../src/declared-errors.js';
import type { LogEntry } from '../../src/game-log.js';
import type { LogRead } from '../../src/run-read.js';
import { ERRORS_KEPT, withNestedErrors } from '../../src/run-read.js';
import { cannedRun, caseLine, readRun, S_TEST } from '../support/regression/console-reports.js';
import { NONE_EXPECTED, readEngineLog } from '../support/regression/fed-runs.js';
import { engineErrors, tenSuitesPrinted } from '../support/regression/printed-lines.js';
import { sweep } from '../support/sweep.js';

const LONG_LOG_CASES = 60;

function longEngineLog(after: readonly string[]): string {
  const body = Array.from({ length: LONG_LOG_CASES }, (_, index) => {
    const name = `test_${String(index).padStart(2, '0')}`;
    return [
      caseLine(S_TEST, name, 'STARTED'),
      ...(index === LONG_LOG_CASES / 2 ? ['ERROR: lost in the middle'] : []),
      caseLine(S_TEST, name, 'PASSED', '5ms'),
    ];
  }).flat();
  return cannedRun([...body, ...after], 'PASSED', LONG_LOG_CASES);
}

export function testAnEngineLogWithinTheLimitIsJudgedAsItWas(): void {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-short-log-'));
  try {
    const log = join(scratch, 'engine.log');
    const whole = longEngineLog(['ERROR: kept']);
    writeFileSync(log, whole);
    const piped: LogEntry[] = [
      {
        index: 0,
        severity: 'info',
        source: 'stderr',
        text: 'While attempting to print an error, another error was printed:',
        detail: [],
      },
      { index: 1, severity: 'error', source: 'stderr', text: 'Stack overflow', detail: [] },
    ];
    assert.deepEqual(
      readEngineLog(log, ['Stack overflow'], NONE_EXPECTED),
      asRead(withNestedErrors(readRun(whole), piped)),
      'a log read at once is read whole',
    );
    assert.deepEqual(
      readEngineLog(log, [], NONE_EXPECTED, 97),
      asRead(readRun(whole)),
      'and so is one read in pieces',
    );
    assert.equal(
      readEngineLog(log, [], NONE_EXPECTED).lineCount,
      whole.split('\n').length,
      'and nothing says part of it was left out',
    );
    assert.deepEqual(
      readEngineLog(join(scratch, 'missing.log'), [], NONE_EXPECTED),
      asRead(readRun('')),
      'a log never written is an empty run',
    );
  } finally {
    sweep(scratch);
  }
}

function asRead(printed: ReturnType<typeof readRun>, expected: Expected = NONE_EXPECTED): LogRead {
  const { lines, ...read } = printed;
  const judged = unexpectedErrors(printed, expected, [...printed.suites.keys()]);
  const errors = (list: readonly { readonly warning: boolean }[]): number =>
    list.filter((error) => !error.warning).length;
  return {
    ...read,
    lineCount: lines.length,
    errorsDropped: 0,
    judged,
    declaredErrors: errors(printed.errors) - errors(judged.printed),
  };
}

function errorInTheMiddlePrinted(): string {
  const lines = [
    'Godot Engine v4.7.2.stable.official - https://godotengine.org',
    `Run Test Suite: ${S_TEST}`,
    caseLine(S_TEST, 'test_a', 'STARTED'),
    caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
    caseLine(S_TEST, 'test_b', 'STARTED'),
  ];
  for (let at = 0; at < 200; at += 1) {
    lines.push(`frame ${String(at).padStart(3, '0')} position (1.0, 2.0)`);
    if (at === 100) {
      lines.push(
        'ERROR: only failure in the middle',
        '   at: push_error (core/variant/variant_utility.cpp:1024)',
      );
    }
  }
  lines.push(
    caseLine(S_TEST, 'test_b', 'PASSED', '900ms'),
    caseLine(S_TEST, 'test_c', 'STARTED'),
    caseLine(S_TEST, 'test_c', 'PASSED', '5ms'),
    ' Exit code: 0',
  );
  return lines.join('\r\n');
}

export function testAnEngineLogReadInPiecesIsJudgedAsItsWholeText(): void {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-log-pieces-'));
  try {
    const log = join(scratch, 'engine.log');
    const ten = tenSuitesPrinted();
    const middle = errorInTheMiddlePrinted();
    const awkward = Buffer.concat([
      Buffer.from('﻿Godot Engine v4.7.2.stable.official - https://godotengine.org\r\n'),
      Buffer.from(`\u001b[38;2;0;206;209mRun Test Suite: \u001b[0m${S_TEST}\r\n`),
      Buffer.from('café \u{1F600} \u001b[1mbold\u001b[0m\r\r\nlone\rcarriage\n\r\n\n'),
      Buffer.from([0xff, 0xfe, 0x0a, 0x41, 0xe2, 0x82, 0x0a]),
      Buffer.from('ERROR: Failed decoding WebP image.\r\n   at: _webp_unpack (image.cpp:1)\r\n'),
      Buffer.from([0x42, 0xf0, 0x9f]),
    ]);
    for (const [name, bytes] of [
      ['ten suites', Buffer.from(ten.text)],
      ['an error in the middle', Buffer.from(middle)],
      ['awkward bytes', awkward],
    ] as const) {
      writeFileSync(log, bytes);
      const whole = asRead(readRun(readFileSync(log, 'utf8')));
      for (const chunk of [1, 2, 3, 7, 64, 4096, undefined]) {
        assert.deepEqual(
          readEngineLog(log, [], NONE_EXPECTED, chunk),
          whole,
          `${name} read ${String(chunk ?? 'at once')} at a time`,
        );
      }
    }
    assert.deepEqual(
      readEngineLog(log, [], NONE_EXPECTED, 1).starved,
      ['ERROR: Failed decoding WebP image.\n   at: _webp_unpack'],
      'a starved decode is read across its two lines',
    );

    writeFileSync(log, ten.text);
    const passing = readEngineLog(log, [], NONE_EXPECTED, 5);
    assert.deepEqual(
      ten.suites.map((suite) => {
        const ran = passing.suites.get(suite.path);
        return [ran?.closed?.verdict, ran?.cases.map((one) => one.name)];
      }),
      ten.suites.map((suite) => ['PASSED', suite.cases]),
    );
    const none = { errors: {}, warnings: {} };
    const clean = unexpectedErrors(passing, none, [...passing.suites.keys()]);
    assert.deepEqual([clean.printed, clean.neverPrinted], [[], []], 'the ten-suite run passes');

    writeFileSync(log, middle);
    const erring = readEngineLog(log, [], NONE_EXPECTED, 5);
    const undeclared = unexpectedErrors(erring, none, [S_TEST]);
    assert.deepEqual(
      undeclared.printed.map((one) => [one.text, one.suite, one.during]),
      [['only failure in the middle', S_TEST, 'test_b']],
      'an error no suite declared fails the run',
    );
    assert.deepEqual(erring.judged, undeclared, 'and the log read judges it so');
    const declaring = { errors: { [S_TEST]: { test_b: ['only failure in the middle'] } }, warnings: {} };
    const declared = unexpectedErrors(erring, declaring, [S_TEST]);
    assert.deepEqual([declared.printed, declared.neverPrinted], [[], []], 'and passes it once declared');
    assert.deepEqual(readEngineLog(log, [], declaring, 5).judged, declared, 'read off the log as it streams');
  } finally {
    sweep(scratch);
  }
}

export function testAStarvedErrorIsFoundPastAnyRunOfBlankLines(): void {
  const found = (blanks: number, newline: string): readonly string[] =>
    readRun(
      [
        'ERROR: Parameter "mem" is null.',
        ...Array.from({ length: blanks }, () => ''),
        '   at: alloc_static (core/os/memory.cpp:75)',
        'after',
      ].join(newline),
    ).starved;
  for (const blanks of [0, 1, 1023, 1024, 1025, 3000]) {
    for (const newline of ['\n', '\r\n']) {
      const spanned = [
        'Parameter "mem" is null.',
        ...Array.from({ length: blanks }, () => ''),
        '   at: alloc_static (core/os/memory.cpp:',
      ].join('\n');
      assert.deepEqual(
        found(blanks, newline),
        [spanned],
        `${String(blanks)} blank lines, ${JSON.stringify(newline)}`,
      );
    }
  }
}

export function testAnEngineLogDropsTheErrorsBeforeADriverFallback(): void {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-driver-fallback-'));
  try {
    const printed = [
      'ERROR: before the driver',
      '   at: thing (core/thing.cpp:1)',
      'WARNING: Your video card drivers seem not to support Vulkan, switching to Direct3D 12.',
      '   at: DisplayServerWindows (platform/windows/display_server_windows.cpp:7000)',
      'ERROR: after it',
      '   at: thing (core/thing.cpp:2)',
      '',
    ].join('\n');
    const log = join(directory, 'engine.log');
    writeFileSync(log, printed);
    const whole = readRun(printed);
    const read = readEngineLog(log, [], NONE_EXPECTED);
    assert.deepEqual(
      { errors: read.errors, judged: read.judged, dropped: read.errorsDropped },
      { errors: whole.errors, judged: unexpectedErrors(whole, NONE_EXPECTED, []), dropped: 0 },
    );
    assert.deepEqual(
      read.judged.printed.map((error) => error.text),
      ['after it'],
    );
    const many = join(directory, 'many.log');
    writeFileSync(many, `${engineErrors('flooded', ERRORS_KEPT + 3).join('\n')}\n${printed}`);
    const flooded = readEngineLog(many, [], NONE_EXPECTED);
    assert.deepEqual(
      [flooded.errorsDropped, flooded.judged.printed.map((error) => error.text)],
      [0, ['after it']],
    );
  } finally {
    sweep(directory);
  }
}
