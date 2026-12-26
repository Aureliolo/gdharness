import assert from 'node:assert/strict';
import { heldAtExit } from '../../src/engine-leaks.js';
import { ERRORS_KEPT } from '../../src/run-read.js';
import { DISTINCT_KEPT } from '../../src/test-tally.js';
import { asArray, get } from '../support/json.js';
import {
  aRunOfTheChattyEngine,
  CHATTY_A,
  CHATTY_B,
  CHATTY_C,
  chattyReport,
} from '../support/regression/chatty-engine.js';
import { caseLine } from '../support/regression/console-reports.js';
import { FED_A, FED_B, type FedCase, fedRunAnswered } from '../support/regression/fed-runs.js';
import { engineErrors } from '../support/regression/printed-lines.js';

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

function fedCasePrinting(path: string, name: string, printed: readonly string[]): FedCase {
  return { name, printed: [...printed, caseLine(path, name, 'PASSED', '12ms')] };
}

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

  const late = engineErrors('nobody declared this', 1);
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
