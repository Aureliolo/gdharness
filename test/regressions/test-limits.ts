import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchedEngine } from '../../src/engine-launch.js';
import { EXIT_LEAK, heldAtExit, walkStoppedPartWay } from '../../src/engine-leaks.js';
import type { LogEntry } from '../../src/game-log.js';
import { answersTo, foldedRepeats, GameLog, suiteOpenedBy } from '../../src/game-log.js';
import {
  discoveryListing,
  finishesASuite,
  hookFailuresPrinted,
  orphansPrinted,
  rowsIgnoredIn,
  suitesPrinted,
  whyNoReport,
} from '../../src/junit.js';
import { compileErrorsIn, withoutListed } from '../../src/script-origins.js';
import { repeatingScriptError } from '../../src/server/test-answer.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import type { Expected, LogRead } from '../../src/suite-judge.js';
import { ERRORS_KEPT, SuiteCuts, unexpectedErrors, withNestedErrors } from '../../src/suite-judge.js';
import { DISTINCT_KEPT, progressRead, TestRunTally } from '../../src/test-tally.js';
import { asArray, get } from '../support/json.js';
import { cannedRun, caseLine, readRun, S_TEST } from '../support/regression/console-reports.js';
import {
  aTalliedRun,
  FED_A,
  FED_B,
  type FedCase,
  fedRunAnswered,
  NONE_EXPECTED,
  readEngineLog,
} from '../support/regression/fed-runs.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

const LONG_LOG_CASES = 60;

/** A run's console of [param LONG_LOG_CASES] cases, with [param after] printed after the last one. */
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

/** A log is judged as the whole file read as text, nested errors from the streams included. */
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

/**
 * [param printed], a run read whole, as a run read a line at a time answers it, its errors judged
 * against [param expected] for every suite it opened.
 */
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

/** A run of ten suites, each case printing a line between its start and its end. */
function tenSuitesPrinted(): { text: string; suites: { path: string; cases: string[] }[] } {
  const suites = Array.from({ length: 10 }, (_suite, at) => ({
    path: `res://tests/s${String(at)}_test.gd`,
    cases: Array.from({ length: 20 }, (_, index) => `test_${String(index).padStart(2, '0')}`),
  }));
  const lines = ['Godot Engine v4.7.2.stable.official - https://godotengine.org'];
  for (const suite of suites) {
    lines.push(
      `\u001b[38;2;0;206;209mRun Test Suite: \u001b[0m\u001b[38;2;250;235;215m${suite.path}\u001b[0m`,
    );
    for (const name of suite.cases) {
      lines.push(
        caseLine(suite.path, name, 'STARTED'),
        `frame of ${name}`,
        caseLine(suite.path, name, 'PASSED', '5ms'),
      );
    }
    lines.push(
      `\u001b[38;2;30;144;255mStatistics:\u001b[0m 20 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 1s 30ms`,
    );
  }
  lines.push('', 'Executed test suites: (10/10)', 'Executed test cases : (200/200)', ' Exit code: 0');
  return { text: lines.join('\r\n'), suites };
}

/** One suite whose middle case prints two hundred lines, with an engine error in the middle of them. */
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

/**
 * project_test reads its engine's log whole, a piece at a time, and judges it as the text read at
 * once would be judged, however the pieces cut its lines, characters and colour codes. A ten-suite
 * run that passed passes, an error no suite declared fails, and the same error declared passes.
 */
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

/** [param whole] in pieces of [param size] bytes. */
function piecesOf(whole: Buffer, size: number): Buffer[] {
  const chunks: Buffer[] = [];
  for (let at = 0; at < whole.length; at += size) {
    chunks.push(whole.subarray(at, at + size));
  }
  return chunks;
}

/**
 * The suite cuts find every suite's line however the bytes arrive, so what the running suite has
 * printed is counted from its own line. A line too long to keep opens none, and a value holding a
 * suite's line is read as the log's reader reads it.
 */
export function testTheSuiteCutsFindEverySuiteHoweverTheBytesArrive(): void {
  const { text: printed, suites } = tenSuitesPrinted();
  const long = `${'y'.repeat(70 * 1024)} Run Test Suite: res://tests/hidden_test.gd\r\n`;
  const whole = Buffer.from(`${printed}\r\n${long}café \u{1F600}\r\n`);
  const lastAt =
    whole.lastIndexOf(
      0x0a,
      whole.indexOf(`Run Test Suite: \u001b[0m\u001b[38;2;250;235;215m${suites.at(-1)?.path ?? ''}`),
    ) + 1;
  for (const size of [1, 2, 5, 13, 4096, whole.length]) {
    const cuts = new SuiteCuts();
    for (const chunk of piecesOf(whole, size)) {
      cuts.take(chunk);
    }
    const said = `read ${String(size)} at a time`;
    assert.deepEqual(
      [cuts.suite, cuts.printed, cuts.past],
      [suites.at(-1)?.path, whole.length - lastAt, null],
      said,
    );
  }
  const opening = `Run Test Suite: ${S_TEST}\n`;
  for (const value of [
    `value: "Run Test Suite: res://tests/value_test.gd" was printed\n`,
    ` 'first line\nRun Test Suite: res://tests/value_test.gd\nlast line'\n`,
  ]) {
    const run = Buffer.from(`${opening}${value}after\n`);
    const opened =
      value
        .split('\n')
        .map(suiteOpenedBy)
        .findLast((path) => path !== null) ?? null;
    for (const size of [1, 7, run.length]) {
      const cuts = new SuiteCuts();
      for (const chunk of piecesOf(run, size)) {
        cuts.take(chunk);
      }
      assert.deepEqual(
        [cuts.suite, cuts.printed],
        opened === null
          ? [S_TEST, run.length]
          : [opened, run.length - opening.length - value.indexOf('Run Test')],
        `a value holding a suite's line opens the suite the log's reader reads, read ${String(size)} at a time`,
      );
    }
  }
}

/**
 * Every suite is judged against the limit as it closes, however little follows it, and the running
 * one as each chunk arrives. Lines on the other stream count towards the running suite.
 */
export function testEverySuiteIsJudgedAgainstTheLimitAsItCloses(): void {
  const over = `Run Test Suite: ${CHATTY_A}\n${'x'.repeat(1023)}\n`;
  const run = Buffer.from(`Godot Engine\n${over}${'y'.repeat(2000)}\nRun Test Suite: ${CHATTY_B}\nshort\n`);
  for (const size of [1, 64, run.length]) {
    const cuts = new SuiteCuts(1500);
    for (const chunk of piecesOf(run, size)) {
      cuts.take(chunk);
    }
    assert.deepEqual(
      [cuts.past, cuts.suite],
      [{ suite: CHATTY_A }, CHATTY_B],
      `a suite past the limit is named once the next one opens, read ${String(size)} at a time`,
    );
  }
  const two = Buffer.from(`Run Test Suite: ${CHATTY_A}\nfine\nRun Test Suite: ${CHATTY_B}\nshort\n`);
  const cuts = new SuiteCuts(1500);
  cuts.take(two.subarray(0, two.indexOf('fine')));
  cuts.add(1400);
  cuts.take(two.subarray(two.indexOf('fine')));
  assert.deepEqual(cuts.past, null, 'under the limit with the other stream counted');
  cuts.add(1500);
  assert.deepEqual(cuts.past, { suite: CHATTY_B }, "the other stream's errors put the running suite past it");
}

/** The limit a test run's log is held to here, far below the real one. */
const CHATTY_LIMIT = 300_000;

let chattyEngineBuilt: string | null = null;

/**
 * A stand-in engine for project_test. It answers an operation with an empty class list. As a test
 * run it opens each suite of GDH_SUITES (`path:bytes`, comma separated) and prints that many bytes
 * in it, into its --log-file with GDH_PRINT_TO=log, on its console with stdout, and both with both.
 * With split it prints the suites' lines on stdout and their bytes on stderr. With GDH_BURST=1 each
 * suite's bytes go in one write. Each value below is base64: GDH_IN_SUITE is JSON naming what each
 * suite prints on stdout after its line, GDH_STDERR what is printed on stderr after the suites, and
 * GDH_REPORT the JUnit report written where gdUnit4 writes it. GDH_EXIT is the exit code. It ends
 * itself after 15 s.
 */
function chattyEngine(): string {
  if (chattyEngineBuilt !== null) {
    return chattyEngineBuilt;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-chatty-engine-'));
  const source = join(directory, 'chatty.ts');
  const program = join(directory, process.platform === 'win32' ? 'godot-chatty.exe' : 'godot-chatty');
  writeFileSync(
    source,
    [
      "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      'const args = process.argv.slice(2);',
      "const given = (name: string): string => Buffer.from(process.env[name] ?? '', 'base64').toString('utf8');",
      "if (args.includes('--version')) {",
      "  process.stdout.write('4.7.2.stable.official.ed1daf0bf\\n');",
      '  process.exit(0);',
      '}',
      "const fileAt = args.findIndex((one) => one.startsWith('@file:'));",
      'if (fileAt >= 0) {',
      '  writeFileSync(args[fileAt + 1] ?? \'\', \'{"added":[],"removed":[],"changed":[]}\');',
      '  process.exit(0);',
      '}',
      "const logAt = args.indexOf('--log-file');",
      'const log = logAt >= 0 ? args[logAt + 1] : undefined;',
      "const to = process.env['GDH_PRINT_TO'] ?? 'both';",
      "const burst = process.env['GDH_BURST'] === '1';",
      'const say = (text: string, body = false): void => {',
      "  if (to === 'split') {",
      '    (body ? process.stderr : process.stdout).write(text);',
      '    return;',
      '  }',
      "  if (to !== 'log') {",
      '    process.stdout.write(text);',
      '  }',
      "  if (to !== 'stdout' && log !== undefined) {",
      '    appendFileSync(log, text);',
      '  }',
      '};',
      'setTimeout(() => process.exit(3), 15_000).unref();',
      "const line = 'x'.repeat(1023) + '\\n';",
      'const block = line.repeat(16);',
      "say('Godot Engine v4.7.2.stable.official - https://godotengine.org\\n');",
      "const inSuite = JSON.parse(given('GDH_IN_SUITE') || '{}') as Record<string, string>;",
      "for (const one of (process.env['GDH_SUITES'] ?? '').split(',')) {",
      "  const at = one.lastIndexOf(':');",
      "  say('Run Test Suite: ' + one.slice(0, at) + '\\n');",
      "  process.stdout.write(inSuite[one.slice(0, at)] ?? '');",
      '  const bytes = Number(one.slice(at + 1));',
      '  if (burst) {',
      '    say(line.repeat(Math.ceil(bytes / line.length)), true);',
      '  }',
      '  for (let left = burst ? 0 : bytes; left > 0; left -= block.length) {',
      '    say(left >= block.length ? block : line.repeat(Math.ceil(left / line.length)), true);',
      '    await new Promise((settle) => setTimeout(settle, 5));',
      '  }',
      "  say('Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 1s 30ms\\n');",
      '}',
      'if (burst) {',
      '  await new Promise((settle) => setTimeout(settle, 3000));',
      '}',
      "process.stderr.write(given('GDH_STDERR'));",
      "const report = given('GDH_REPORT');",
      "if (report !== '') {",
      "  const into = join(args[args.indexOf('--path') + 1] ?? '', (args[args.indexOf('-rd') + 1] ?? '').slice('res://'.length), 'report_1');",
      '  mkdirSync(into, { recursive: true });',
      "  writeFileSync(join(into, 'results.xml'), report);",
      '}',
      "process.exit(Number(process.env['GDH_EXIT'] ?? '0'));",
      '',
    ].join('\n'),
  );
  const built = spawnSyncHidden(process.execPath, ['build', '--compile', source, '--outfile', program], {
    encoding: 'utf8',
  });
  assert.equal(built.status, 0, `the chatty engine is compiled: ${built.stdout}${built.stderr}`);
  process.once('exit', () => {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // A stand-in still running holds its file, so the folder is left for the temp sweep.
    }
  });
  chattyEngineBuilt = program;
  return program;
}

const CHATTY_A = 'res://tests/a_test.gd';

const CHATTY_B = 'res://tests/b_test.gd';

const CHATTY_C = 'res://tests/c_test.gd';

/** What else a run of {@link chattyEngine} prints, writes and exits with. */
interface ChattyRun {
  readonly inSuite?: Readonly<Record<string, string>>;
  readonly stderr?: string;
  readonly report?: string;
  readonly exit?: number;
}

/**
 * project_test's answer for a run of {@link chattyEngine} over [param suites], printing to [param to],
 * with [param also] as its {@link ChattyRun} says.
 */
async function aRunOfTheChattyEngine(
  suites: string,
  to: 'log' | 'stdout' | 'both' | 'split',
  burst = false,
  also: ChattyRun = {},
): Promise<unknown> {
  const base64 = (plain: string): string => Buffer.from(plain).toString('base64');
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-chatty-'));
  try {
    writeTree(project, {
      'project.godot': '; Engine configuration file.\nconfig_version=5\n',
      'addons/gdUnit4/plugin.cfg': '[plugin]\nname="gdUnit4"\nversion="6.0.0"\n',
      'addons/gdUnit4/src/core/runners/GdUnitTestCIRunner.gd': 'extends SceneTree\n',
      ...Object.fromEntries(
        [CHATTY_A, CHATTY_B, CHATTY_C].map((path) => [
          path.slice('res://'.length),
          'extends GdUnitTestSuite\n\n\nfunc test_one() -> void:\n\tpass\n',
        ]),
      ),
    });
    let answer: unknown;
    await withStdioServer(
      async (_call, request) => {
        const response = await request(
          'tools/call',
          { name: 'project_test', arguments: { projectPath: project } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        answer = JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
      },
      {
        GODOT_PATH: chattyEngine(),
        GDHARNESS_LOG_LIMIT_BYTES: String(CHATTY_LIMIT),
        GDH_SUITES: suites,
        GDH_PRINT_TO: to,
        GDH_BURST: burst ? '1' : '0',
        GDH_IN_SUITE: base64(JSON.stringify(also.inSuite ?? {})),
        GDH_STDERR: base64(also.stderr ?? ''),
        GDH_REPORT: base64(also.report ?? ''),
        GDH_EXIT: String(also.exit ?? 0),
      },
    );
    return answer;
  } finally {
    sweep(project);
  }
}

/** What a run whose second suite prints past {@link CHATTY_LIMIT} is ended with, by either tool. */
const CHATTY_ENDED =
  'the engine printed more than the 300000 bytes a log may hold, so it was ended. It was running res://tests/b_test.gd.';

/**
 * A project_test run whose suite prints past the limit a log may hold into its log is ended within
 * seconds, and fails with the sentence gdharness test ends such an engine with, naming the suite.
 * The answer still carries the suites that finished, the one running and what the engine printed.
 */
export async function testATestRunWhoseSuitePrintsPastTheLimitIsEnded(): Promise<void> {
  const answer = await aRunOfTheChattyEngine(`${CHATTY_A}:100000,${CHATTY_B}:1000000000`, 'both');
  assert.deepEqual(
    [
      get(answer, 'passed'),
      get(answer, 'verdict'),
      get(answer, 'exitCode'),
      get(answer, 'tests'),
      get(answer, 'suitesFinished'),
      get(answer, 'suiteRunning'),
      asArray(get(answer, 'entries'))
        .map((entry) => get(entry, 'text'))
        .slice(0, 2),
    ],
    [
      false,
      CHATTY_ENDED,
      null,
      0,
      [CHATTY_A],
      CHATTY_B,
      ['Godot Engine v4.7.2.stable.official - https://godotengine.org', `Run Test Suite: ${CHATTY_A}`],
    ],
    JSON.stringify(answer).slice(0, 4000),
  );
  const engineMs = Number(get(answer, 'tookMsBy', 'engine'));
  assert.ok(engineMs < 8000, `ended within seconds of passing the limit: ${String(engineMs)} ms`);
}

/**
 * A suite that prints past the limit faster than one look is ended once the next suite opens, and
 * so is one whose lines are errors on the other stream. Each names the suite that printed them.
 */
export async function testASuitePastTheLimitIsEndedWhateverFollowsAndOnEitherStream(): Promise<void> {
  const burst = await aRunOfTheChattyEngine(
    `${CHATTY_A}:100000,${CHATTY_B}:400000,${CHATTY_C}:1000`,
    'log',
    true,
  );
  assert.deepEqual(
    [get(burst, 'passed'), get(burst, 'verdict'), get(burst, 'exitCode')],
    [false, CHATTY_ENDED, null],
    JSON.stringify(burst).slice(0, 4000),
  );
  const split = await aRunOfTheChattyEngine(`${CHATTY_A}:100000,${CHATTY_B}:1000000000`, 'split');
  assert.deepEqual(
    [get(split, 'passed'), get(split, 'verdict'), get(split, 'exitCode'), get(split, 'suiteRunning')],
    [false, CHATTY_ENDED, null, CHATTY_B],
    JSON.stringify(split).slice(0, 4000),
  );
}

/** gdharness test ends the same engine printing past the limit with the same sentence. */
export async function testGdharnessTestEndsTheSameEngineWithTheSameSentence(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-chatty-test-'));
  const kept = {
    limit: process.env['GDHARNESS_LOG_LIMIT_BYTES'],
    suites: process.env['GDH_SUITES'],
    to: process.env['GDH_PRINT_TO'],
  };
  process.env['GDHARNESS_LOG_LIMIT_BYTES'] = String(CHATTY_LIMIT);
  process.env['GDH_SUITES'] = `${CHATTY_A}:100000,${CHATTY_B}:1000000000`;
  process.env['GDH_PRINT_TO'] = 'stdout';
  try {
    const launch = {
      godotPath: chattyEngine(),
      projectPath: scratch,
      deadlineSeconds: 60,
      running: new Set<() => void>(),
      cores: null,
    };
    const run = join(scratch, 'run');
    mkdirSync(run);
    const end = await watchedEngine(
      launch,
      join(scratch, '0.held'),
      ['-s'],
      run,
      join(run, 'engine.log'),
      30,
    );
    assert.equal(end.ended, CHATTY_ENDED, JSON.stringify(end));
  } finally {
    for (const [name, value] of [
      ['GDHARNESS_LOG_LIMIT_BYTES', kept.limit],
      ['GDH_SUITES', kept.suites],
      ['GDH_PRINT_TO', kept.to],
    ] as const) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    sweep(scratch);
  }
}

/**
 * A project_test run whose suites each print under the limit and together pass it is not ended,
 * since the limit counts from each suite's start, and every suite is answered as finished.
 */
export async function testATestRunWhoseSuitesTogetherPassTheLimitIsJudgedWhole(): Promise<void> {
  // Each under the limit, the three together past it.
  const each = CHATTY_LIMIT - 50_000;
  const answer = await aRunOfTheChattyEngine(
    [CHATTY_A, CHATTY_B, CHATTY_C].map((path) => `${path}:${String(each)}`).join(','),
    'both',
  );
  assert.deepEqual(
    [get(answer, 'passed'), get(answer, 'verdict'), get(answer, 'suitesFinished'), get(answer, 'exitCode')],
    [false, 'passed', [CHATTY_A, CHATTY_B, CHATTY_C], 0],
    `no report is written, and nothing ended the engine: ${JSON.stringify(answer)}`,
  );
}

/** A project_test run printing past the limit on its console alone is ended with the same sentence. */
export async function testATestRunPrintingPastTheLimitOnItsConsoleIsEnded(): Promise<void> {
  const answer = await aRunOfTheChattyEngine(`${CHATTY_A}:100000,${CHATTY_B}:1000000000`, 'stdout');
  assert.deepEqual(
    [get(answer, 'passed'), get(answer, 'verdict'), get(answer, 'suitesFinished'), get(answer, 'exitCode')],
    [false, CHATTY_ENDED, [CHATTY_A], null],
    JSON.stringify(answer),
  );
}

/** A JUnit report of {@link CHATTY_A}, {@link CHATTY_B} and {@link CHATTY_C}, each with its one case, those named in [param failing] failing as given. */
function chattyReport(failing: Readonly<Record<string, string>> = {}): string {
  const suites = [CHATTY_A, CHATTY_B, CHATTY_C].map((path, id) => {
    const name = path.slice('res://tests/'.length, -'.gd'.length);
    const detail = failing[path];
    const failure =
      detail === undefined
        ? ''
        : `\n\t\t\t<failure message="FAILED: ${path}:5" type="FAILURE"><![CDATA[${detail}]]></failure>\n\t\t`;
    return `\t<testsuite id="${String(id)}" name="${name}" package="tests" tests="1" failures="${detail === undefined ? 0 : 1}" errors="0" skipped="0" flaky="0" time="0.010">\n\t\t<testcase name="test_one" classname="${name}" time="0.001">${failure}</testcase>\n\t</testsuite>`;
  });
  const failures = Object.keys(failing).length;
  return `<?xml version="1.0" encoding="UTF-8" ?>\n<testsuites id="2026-11-22" name="report_1" tests="3" failures="${String(failures)}" skipped="0" flaky="0" time="0.030">\n${suites.join('\n')}\n</testsuites>\n`;
}

/**
 * A passing run's script errors that no case failed on are listed up to twenty, and the rest are
 * counted. Nineteen and twenty are listed whole.
 */
export async function testAPassingRunListsTwentyUncaughtScriptErrorsAndCountsTheRest(): Promise<void> {
  for (const [errors, listed, omitted] of [
    [19, 19, undefined],
    [20, 20, undefined],
    [25, 20, 5],
  ] as const) {
    const stderr = Array.from(
      { length: errors },
      (_error, n) =>
        `SCRIPT ERROR: uncaught number ${String(n)}\n   at: test_one (${CHATTY_A}:${String(n + 1)})\n`,
    ).join('');
    const answer = await aRunOfTheChattyEngine(`${CHATTY_A}:0,${CHATTY_B}:0,${CHATTY_C}:0`, 'both', false, {
      stderr,
      report: chattyReport(),
    });
    const said = `${String(errors)} errors: ${JSON.stringify(answer).slice(0, 4000)}`;
    assert.deepEqual(
      [
        asArray(get(answer, 'uncaughtScriptErrors')).map((one) => get(one, 'text')),
        get(answer, 'uncaughtScriptErrorsOmitted'),
      ],
      [Array.from({ length: listed }, (_error, n) => `uncaught number ${String(n)}`), omitted],
      said,
    );
  }
}

/** What a test run printed in round [param n]: a suite with every kind of line its answer reads. */
function aTalliedRound(n: number): { stream: 'stdout' | 'stderr'; text: string }[] {
  const suite = `res://tests/s${String(n % 4)}_test.gd`;
  return [
    {
      stream: 'stdout',
      text: [
        `Run Test Suite: ${suite}`,
        `  ${suite} > test_a STARTED`,
        `  ${suite} > test_a FAILED 1ms`,
        `MARK value ${String(n)}`,
        `gdharness ignored ${suite} > test_row:${String(n)}`,
        `gdharness orphans: ${suite} > test_a left 1: Node`,
        `  s_test > finalize()  Report:`,
        `  Expecting: 'true' but is 'false'\tat 'before' in ${suite}:${String(n)}`,
        `Statistics: 1 test cases | 0 errors | 1 failures | 0 flaky | 0 skipped | 1 orphans | FAILED 10ms`,
        '',
      ].join('\n'),
    },
    {
      stream: 'stderr',
      text: [
        `SCRIPT ERROR: uncaught ${String(n % 9)}`,
        `   at: test_a (${suite}:3)`,
        'SCRIPT ERROR: looping again',
        '   at: _process (res://loop.gd:7)',
        `ERROR: Failed to compile ${String(n % 5)}`,
        `   at: GDScript::reload (res://broken_${String(n % 5)}.gd:4)`,
        `WARNING: warned ${String(n % 11)}`,
        '   at: thing (core/thing.cpp:1)',
        'While attempting to print an error, another error was printed:',
        `ERROR: nested ${String(n % 3)}`,
        '   at: print (core/print.cpp:2)',
        '',
      ].join('\n'),
    },
  ];
}

/**
 * A test run's tally reads what its bounded log hands over as the answer read the whole log: below
 * every bound each reading is the one taken off every entry, and nothing is said to be cut.
 */
export function testATestRunsTallyUnderItsBoundsReadsAsTheWholeLog(): void {
  const printed = [
    ...Array.from({ length: 300 }, (_round, n) => aTalliedRound(n)).flat(),
    {
      stream: 'stderr' as const,
      text: 'WARNING: ObjectDB instances leaked at exit\nERROR: 2 resources still in use at exit\n',
    },
    { stream: 'stdout' as const, text: 'Overall Summary: 300 test cases | 300 orphans\n' },
    { stream: 'stderr' as const, text: 'SCRIPT ERROR: looping again\n   at: _process (res://loop.gd:7)\n' },
  ];
  const { tally, whole } = aTalliedRun(printed, 20);
  const all = whole.all;
  const said = all.filter((entry) => answersTo(entry, 'info', undefined)).map((entry) => entry.text);
  const byScript = (entry: LogEntry): boolean => whole.raisedByScript(entry);
  const uncaught = all.filter((entry) => byScript(entry));
  assert.deepEqual(
    {
      engine: tally.engine.result(),
      printed: tally.entriesWithout([], 60),
      uncaught: [
        tally.uncaught.count,
        tally.uncaught.first?.text,
        [...tally.uncaught.texts],
        tally.uncaught.folded.result(),
      ],
      compileErrors: tally.compileErrors,
      nested: tally.nested,
      leaked: [...tally.leaked],
      walk: tally.walk.result(),
      held: tally.held.result(),
      hooks: tally.hooks.result(),
      orphans: tally.orphans.result(),
      rows: tally.rowsIgnored.result(),
      suites: tally.suites.result(),
      noReport: tally.noReport.result()('res://tests'),
      discovery: tally.discovery.result(),
      repeated: repeatingScriptError(tally.repeats),
      echoed: tally.echoed?.result(),
      capped: tally.capped(),
    },
    {
      engine: foldedRepeats(all.filter((entry) => answersTo(entry, 'warning', undefined))),
      printed: foldedRepeats(all).slice(0, 60),
      uncaught: [
        uncaught.length,
        uncaught[0]?.text,
        [...new Set(uncaught.map((entry) => entry.text))],
        foldedRepeats(uncaught),
      ],
      compileErrors: compileErrorsIn(all),
      nested: withNestedErrors(readRun(''), all).errors.map((error) => error.text),
      leaked: [...new Set(all.filter((entry) => EXIT_LEAK.test(entry.text)).map((entry) => entry.text))],
      walk: walkStoppedPartWay(all.map((entry) => entry.text)),
      held: heldAtExit(all.map((entry) => entry.text)),
      hooks: hookFailuresPrinted(said),
      orphans: orphansPrinted(said),
      rows: rowsIgnoredIn(said),
      suites: suitesPrinted(said),
      noReport: whyNoReport(said, 'res://tests'),
      discovery: discoveryListing(said),
      repeated: repeatingScriptError(all, byScript),
      echoed: whole.select({ severity: 'info', sinceLastCall: false, contains: 'MARK', limit: 200 }),
      capped: [],
    },
  );
  assert.ok(repeatingScriptError(all, byScript) !== null, 'the run ends on a repeated script error');
}

/**
 * Past each bound the tally keeps the newest or the oldest of what it lists, as the answer shows
 * them, and names every list it cut with how many entries it left out. Its counts are of every entry.
 */
export function testATestRunsTallyPastItsBoundsSaysWhatItCut(): void {
  const many = DISTINCT_KEPT + 50;
  const lines = (count: number, line: (n: number) => string): string =>
    Array.from({ length: count }, (_line, n) => line(n)).join('');
  const printed = [
    {
      stream: 'stderr' as const,
      text: lines(many, (n) => `WARNING: warned ${String(n)}\n   at: thing (core/thing.cpp:1)\n`),
    },
    {
      stream: 'stderr' as const,
      text: lines(many, (n) => `SCRIPT ERROR: uncaught ${String(n)}\n   at: test_a (res://a.gd:3)\n`),
    },
    {
      stream: 'stderr' as const,
      text: lines(
        many,
        (n) => `ERROR: Failed ${String(n)}\n   at: GDScript::reload (res://b_${String(n)}.gd:4)\n`,
      ),
    },
    {
      stream: 'stderr' as const,
      text: lines(
        many,
        (n) =>
          `While attempting to print an error, another error was printed:\nERROR: nested ${String(n)}\n   at: p (c.cpp:1)\n`,
      ),
    },
    {
      stream: 'stderr' as const,
      text: lines(many, (n) => `ERROR: ${String(n)} resources still in use at exit\n   at: x (y.cpp:1)\n`),
    },
    {
      stream: 'stdout' as const,
      text: `  s_test > finalize()  Report:\n${lines(1050, (n) => `  part ${String(n)}\n`)}  Expecting: 1\tat 'before' in res://s_test.gd:5\n`,
    },
  ];
  const { tally, whole } = aTalliedRun(printed, 100);
  const all = whole.all;
  const warned = foldedRepeats(all.filter((entry) => answersTo(entry, 'warning', undefined)));
  const uncaught = foldedRepeats(all.filter((entry) => whole.raisedByScript(entry)));
  assert.deepEqual(
    {
      engine: tally.engine.result(),
      uncaught: [tally.uncaught.count, tally.uncaught.folded.result(), tally.uncaught.texts.size],
      compileErrors: tally.compileErrors,
      nested: tally.nested.length,
      leaked: tally.leaked.size,
      hook: tally.hooks.result()[0]?.message,
      errors: whole.count('error'),
      capped: tally.capped(),
    },
    {
      engine: warned.slice(-DISTINCT_KEPT),
      uncaught: [many, uncaught.slice(0, DISTINCT_KEPT), DISTINCT_KEPT],
      compileErrors: compileErrorsIn(all).slice(0, DISTINCT_KEPT),
      nested: DISTINCT_KEPT,
      leaked: DISTINCT_KEPT,
      hook: [...Array.from({ length: 1050 }, (_line, n) => `part ${String(n)}`), 'Expecting: 1'].join(' '),
      errors: all.filter((entry) => entry.severity === 'error').length,
      capped: [
        { list: 'compile errors', leftOut: 50 },
        {
          list: 'engine entries',
          leftOut: warned.slice(0, -DISTINCT_KEPT).reduce((sum, entry) => sum + (entry.times ?? 1), 0),
        },
        { list: 'leaks at exit', leftOut: 50 },
        { list: 'nested errors', leftOut: 50 },
        { list: 'repeated script errors', leftOut: 100 },
        { list: 'uncaught script errors', leftOut: 50 },
      ],
    },
  );
}

/** A case of [param path] printing [param printed] between its start and its verdict. */
function fedCasePrinting(path: string, name: string, printed: readonly string[]): FedCase {
  return { name, printed: [...printed, caseLine(path, name, 'PASSED', '12ms')] };
}

/** [param times] copies of the engine error [param said], as push_error prints one. */
function engineErrors(said: string, times: number): string[] {
  return Array.from({ length: times }, () => [
    `ERROR: ${said}`,
    '   at: push_error (core/variant/variant_utility.cpp:1024)',
  ]).flat();
}

/**
 * A suite printing more errors than the answer keeps leaves the next suite's declared error
 * settled, as the whole log settles it: the run fails on the first suite's errors alone, and
 * the answer says how many it judged and left out.
 */
export function testAnErrorDeclaredPastTheErrorsKeptIsSettled(): void {
  const flood = ERRORS_KEPT + 5;
  const { answer } = fedRunAnswered(
    [
      {
        path: FED_A,
        cases: [fedCasePrinting(FED_A, 'test_a', engineErrors('the flood', flood))],
        closed: 'PASSED',
      },
      {
        path: FED_B,
        cases: [fedCasePrinting(FED_B, 'test_b', engineErrors('the store is closed', 1))],
        closed: 'PASSED',
      },
    ],
    0,
    { declared: { errors: { [FED_B]: { test_b: ['the store is closed'] } }, warnings: {} } },
  );
  const kept = String(ERRORS_KEPT);
  assert.deepEqual(answer, {
    passed: false,
    verdict: `${kept} engine errors no suite declared`,
    exitCode: 0,
    tests: 2,
    failures: 0,
    errors: 0,
    skipped: 0,
    time: 0.08,
    tookMs: 0,
    tookMsBy: {},
    failed: [],
    undeclaredErrors: [{ suite: FED_A, case: 'test_a', text: 'the flood', times: ERRORS_KEPT }],
    note: 'An engine error or warning a suite does not declare fails the run, as gdharness test judges it. If the suite prints it on purpose, list its text under "test_a" in the suite\'s GDHARNESS_EXPECTED_ERRORS, once for each time it prints it. A suite declaring none yet does it as const GDHARNESS_EXPECTED_ERRORS: Dictionary = {"test_a":["the flood"]}, keyed by case function, or by before and after for the suite\'s own hooks.',
    suites: [
      {
        name: 'a_test',
        path: FED_A,
        tests: 1,
        undeclaredErrors: ERRORS_KEPT,
        failures: 0,
        errors: 0,
        skipped: 0,
        time: 0.04,
      },
    ],
    suitesPassed: 1,
    engineErrors: 0,
    engineWarnings: 0,
    engineEntries: [],
    printedCapped: `The run printed more than the answer keeps. Past the ${kept} engine errors and warnings it keeps, it judged 6 more against what the suites declare. It leaves those out of the errors it lists and counts by suite.`,
    classes: {},
  });

  // Declared, the flood passes, and an error past it that no suite declares still fails the run,
  // printed before its case's verdict or after it.
  const late = engineErrors('nobody declared this', 1);
  // One printed after the suite's last verdict is its after hook's.
  for (const [printedB, during] of [
    [fedCasePrinting(FED_B, 'test_b', late), 'test_b'],
    [{ name: 'test_b', printed: [caseLine(FED_B, 'test_b', 'PASSED', '12ms'), ...late] }, 'after'],
  ] as const) {
    const declaring = fedRunAnswered(
      [
        {
          path: FED_A,
          cases: [fedCasePrinting(FED_A, 'test_a', engineErrors('the flood', flood))],
          closed: 'PASSED',
        },
        { path: FED_B, cases: [printedB], closed: 'PASSED' },
      ],
      0,
      {
        declared: {
          errors: { [FED_A]: { test_a: Array.from({ length: flood }, () => 'the flood') } },
          warnings: {},
        },
      },
    ).answer;
    assertOneUndeclaredPastTheFlood(declaring, during);
  }
}

/** The answer of a run whose declared flood is followed by one error no suite declared, printed [param during]. */
function assertOneUndeclaredPastTheFlood(declaring: Record<string, unknown>, during: string): void {
  const kept = String(ERRORS_KEPT);
  assert.deepEqual(
    {
      passed: get(declaring, 'passed'),
      verdict: get(declaring, 'verdict'),
      undeclaredErrors: get(declaring, 'undeclaredErrors'),
      printedCapped: get(declaring, 'printedCapped'),
    },
    {
      passed: false,
      verdict: 'one engine error no suite declared',
      undeclaredErrors: [{ suite: FED_B, case: during, text: 'nobody declared this' }],
      printedCapped: `The run printed more than the answer keeps. Past the ${kept} engine errors and warnings it keeps, it judged 5 more against what the suites declare. It leaves those out of the errors it lists and counts by suite.`,
    },
    JSON.stringify(declaring).slice(0, 3000),
  );
}

/**
 * A run that wrote no report and listed a script error it could not load folds every entry it
 * printed outside that list with how often each came, however many lines that is.
 */
export function testAnUnreportedRunsEntriesAreCountedOverEveryLine(): void {
  const printed = [
    'Godot Engine v4.7.2.stable.official - https://godotengine.org',
    'Script errors were detected during test discovery!',
    '  Parse Error: Identifier "nope" not declared in the current scope.',
    '   at res://test/broken_test.gd:4',
    ...Array.from({ length: 24_000 }, (_line, n) => `frame ${String(n % 7)}`),
    'SCRIPT ERROR: Parse Error: Identifier "nope" not declared in the current scope.',
    '   at: GDScript::reload (res://test/broken_test.gd:4)',
  ].join('\n');
  const { tally, whole } = aTalliedRun([{ stream: 'stdout', text: `${printed}\n` }], 1000);
  const errors = tally.discovery.result()?.errors ?? [];
  assert.equal(errors.length, 1, 'the run lists one script it could not load');
  const mains = foldedRepeats(withoutListed(whole.all, errors)).slice(0, 60);
  assert.deepEqual(tally.entriesWithout(errors, 60), mains);
  assert.deepEqual(
    mains.filter((entry) => entry.text.startsWith('frame ')).map((entry) => [entry.text, entry.times]),
    Array.from({ length: 7 }, (_text, n) => [`frame ${String(n)}`, n < 24_000 % 7 ? 3429 : 3428]),
    'each counted over every line',
  );
  assert.deepEqual(tally.capped(), [], 'and nothing is cut');
}

/**
 * printedCapped is said only of a run that reached a bound, and names each bound reached with how
 * much it left out. A run under every bound is answered without it.
 */
export function testPrintedCappedNamesEachBoundReachedAndWhatItLeftOut(): void {
  const under = fedRunAnswered([
    { path: FED_A, cases: [fedCasePrinting(FED_A, 'test_a', engineErrors('one', 3))], closed: 'PASSED' },
  ]).answer;
  assert.equal(get(under, 'printedCapped'), undefined, JSON.stringify(under));

  const warnings = Array.from({ length: DISTINCT_KEPT + 7 }, (_line, n) => [
    `WARNING: warned ${String(n)}`,
    '   at: f (a.cpp:1)',
  ]).flat();
  const over = fedRunAnswered([
    { path: FED_A, cases: [fedCasePrinting(FED_A, 'test_a', warnings)], closed: 'PASSED' },
  ]).answer;
  assert.equal(
    get(over, 'printedCapped'),
    `The run printed more than the answer keeps. Past the ${String(DISTINCT_KEPT)} entries a list keeps, it leaves out 7 engine entries.`,
    JSON.stringify(over).slice(0, 3000),
  );
}

/** A passing run printing more uncaught script errors than its answer lists says how many it left out. */
export async function testPrintedCappedNamesTheUncaughtErrorsLeftOut(): Promise<void> {
  for (const [errors, said] of [
    [20, undefined],
    [
      25,
      'The run printed more than the answer keeps. uncaughtScriptErrors lists the first 20 and leaves out 5.',
    ],
  ] as const) {
    const stderr = Array.from(
      { length: errors },
      (_error, n) =>
        `SCRIPT ERROR: uncaught number ${String(n)}\n   at: test_one (${CHATTY_A}:${String(n + 1)})\n`,
    ).join('');
    const answer = await aRunOfTheChattyEngine(`${CHATTY_A}:0,${CHATTY_B}:0,${CHATTY_C}:0`, 'both', false, {
      stderr,
      report: chattyReport(),
    });
    assert.equal(get(answer, 'printedCapped'), said, JSON.stringify(answer).slice(0, 3000));
  }
}

/**
 * The engine's sentence on what it held at exit names the project's own resources before its
 * addons', whichever it printed first, and counts every one past those it names.
 */
export function testWhatTheEngineHeldAtExitNamesTheProjectsOwnFirst(): void {
  const inUse = (folder: string, count: number): string[] =>
    Array.from(
      { length: count },
      (_line, n) => `Resource still in use: res://${folder}/r${String(n)}.tres (Resource)`,
    );
  const lines = [
    ...inUse('addons/kit', 12),
    'Leaked instance: Node:123 - Node name: one',
    ...inUse('own', 3),
    'Leaked instance: RefCounted:9',
    'Leaked instance: Node:124 - Node name: two',
    ...inUse('more', 9),
  ];
  const named = (folder: string, many: number): string =>
    Array.from({ length: many }, (_name, n) => `res://${folder}/r${String(n)}.tres`).join(', ');
  const expected =
    'The engine named them: objects left alive: 2 Node, 1 RefCounted; resources still in use: ' +
    `${named('own', 3)}, ${named('more', 5)}, and 16 more.`;
  const said = heldAtExit(lines) ?? '';
  assert.equal(said.slice(0, expected.length), expected, said);
  assert.ok(said.length > expected.length, `the RefCounted sentence follows: ${said}`);
  assert.equal(
    heldAtExit(inUse('addons/kit', 3)),
    `The engine named them: resources still in use: ${named('addons/kit', 3)}.`,
  );
}

/**
 * A test run's progress, read while its log is kept to a bound, counts every suite finished and
 * notices each newly finished one, as a reading of the whole log does, also once the log has let
 * go of the suites it counts.
 */
export function testATestRunsProgressCountsTheSuitesItsLogLetGo(): void {
  const tally = new TestRunTally({
    autoloaded: new Map(),
    verbose: false,
    echo: undefined,
    shown: (entry) => entry,
    uncaught: () => false,
  });
  const bounded = new GameLog({
    most: 10,
    retired: (entry, byScript) => {
      tally.take(entry, byScript);
    },
  });
  const whole = new GameLog();
  const aSuite = (n: number): string => {
    const failing = n % 3 === 0;
    return [
      `Run Test Suite: res://tests/s${String(n)}_test.gd`,
      ...Array.from({ length: 15 }, (_line, at) => `print ${String(n)} ${String(at)}`),
      `Statistics: 1 test cases | 0 errors | ${failing ? 1 : 0} failures | 0 flaky | 0 skipped | 0 orphans | ${failing ? 'FAILED' : 'PASSED'} 1ms`,
      '',
    ].join('\n');
  };
  let read = 0;
  let wholeRead = 0;
  const looks: unknown[] = [];
  const expected: unknown[] = [];
  for (let n = 0; n < 12; n += 1) {
    const chunks = [
      aSuite(n),
      ...(n % 4 === 1 ? [`Run Test Suite: res://tests/x${String(n)}_test.gd\nquiet\n`] : []),
    ];
    for (const chunk of chunks) {
      bounded.append('stdout', chunk);
      whole.append('stdout', chunk);
    }
    const looked = progressRead(bounded, tally, read);
    read = looked.read;
    looks.push({ suites: looked.suites, finishedOne: looked.finishedOne });
    const entries = whole.all;
    expected.push({
      suites: suitesPrinted(entries.map((entry) => entry.text)),
      finishedOne: entries.slice(wholeRead).some((entry) => finishesASuite(entry.text)),
    });
    wholeRead = entries.length;
    const again = progressRead(bounded, tally, read);
    read = again.read;
    looks.push({ finishedOne: again.finishedOne });
    expected.push({ finishedOne: false });
  }
  assert.ok(bounded.retiredCount > 150, `the log let suites go: ${String(bounded.retiredCount)}`);
  assert.deepEqual(looks, expected);
}

/** The engine running out of memory is read across however many blank lines it printed before its `at:` line. */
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

/** An autoload that did not compile is still found once the bounded log has let its line go. */
export function testAnAutoloadThatDidNotCompileIsFoundAfterTheLogLetItGo(): void {
  const tally = new TestRunTally({
    autoloaded: new Map([['res://guard.gd', 'Guard']]),
    verbose: false,
    echo: undefined,
    shown: (entry) => entry,
    uncaught: () => false,
  });
  const bounded = new GameLog({
    most: 5,
    retired: (entry, byScript) => {
      tally.take(entry, byScript);
    },
  });
  bounded.append(
    'stderr',
    'ERROR: Failed to load script "res://guard.gd" with error "Parse error".\n   at: load (modules/gdscript/gdscript.cpp:1)\n',
  );
  bounded.append('stdout', Array.from({ length: 60 }, (_line, n) => `after ${String(n)}\n`).join(''));
  assert.ok(
    !bounded.heldFrom(0).entries.some((entry) => entry.text.startsWith('Failed to load')),
    'the log let the line go',
  );
  assert.deepEqual(tally.notCompiled, { name: 'Guard', path: 'res://guard.gd' });
}

/**
 * An engine log read a line at a time drops the errors printed before the engine said it fell back
 * to another video driver, from the errors it judges as from those it lists, as its whole text does.
 */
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
    // Past the errors a read keeps, those dropped before the fallback are not counted either.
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
