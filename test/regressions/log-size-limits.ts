import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchedEngine } from '../../src/engine-launch.js';
import { suiteOpenedBy } from '../../src/game-log.js';
import { SuiteCuts } from '../../src/suite-cuts.js';
import { asArray, get } from '../support/json.js';
import {
  aRunOfTheChattyEngine,
  CHATTY_A,
  CHATTY_B,
  CHATTY_C,
  CHATTY_LIMIT,
  chattyEngine,
} from '../support/regression/chatty-engine.js';
import { S_TEST } from '../support/regression/console-reports.js';
import { tenSuitesPrinted } from '../support/regression/printed-lines.js';
import { sweep } from '../support/sweep.js';

function piecesOf(whole: Buffer, size: number): Buffer[] {
  const chunks: Buffer[] = [];
  for (let at = 0; at < whole.length; at += size) {
    chunks.push(whole.subarray(at, at + size));
  }
  return chunks;
}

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

const CHATTY_ENDED =
  'the engine printed more than the 300000 bytes a log may hold, so it was ended. It was running res://tests/b_test.gd.';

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

export async function testATestRunWhoseSuitesTogetherPassTheLimitIsJudgedWhole(): Promise<void> {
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

export async function testATestRunPrintingPastTheLimitOnItsConsoleIsEnded(): Promise<void> {
  const answer = await aRunOfTheChattyEngine(`${CHATTY_A}:100000,${CHATTY_B}:1000000000`, 'stdout');
  assert.deepEqual(
    [get(answer, 'passed'), get(answer, 'verdict'), get(answer, 'suitesFinished'), get(answer, 'exitCode')],
    [false, CHATTY_ENDED, [CHATTY_A], null],
    JSON.stringify(answer),
  );
}
