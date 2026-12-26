import assert from 'node:assert/strict';
import type { EngineEnd } from '../../src/engine-end.js';
import { foundNothingReused } from '../../src/suite-engine.js';
import type { EnginePlan } from '../../src/suite-engine-plans.js';
import { type EngineVerdict, judgeEngineGivingBack } from '../../src/suite-judge.js';
import { rowsAcross } from '../../src/suite-rows.js';
import { Shares } from '../../src/suite-share-queue.js';
import { runShares } from '../../src/suite-shares.js';
import type { Unit } from '../../src/suite-units.js';
import { caseLine, readRun } from '../support/regression/console-reports.js';
import { SHARE_UNIT } from '../support/regression/shares.js';
import { delay } from '../support/regression/waiting.js';

const SHRUNK = 'res://shrunk_test.gd';

const ROWS_KEPT = 27;

const ROWS_NOW = 9;

function shrunkPrinted(plan: EnginePlan): ReturnType<typeof readRun> {
  const share = plan.suites.find((suite) => suite.path === SHRUNK)?.rows?.['test_rows'];
  const runs = (row: number): boolean =>
    share === undefined || ('only' in share ? share.only.includes(row) : !share.besides.includes(row));
  const rows = Array.from({ length: ROWS_NOW }, (_, row) => row);
  const ran = rows.filter(runs);
  const lines = [
    ...rows
      .filter((row) => !runs(row))
      .map((row) => `gdharness left out ${SHRUNK} > test_rows:${String(row)}`),
    ...(ran.length === 0
      ? []
      : [
          `Run Test Suite: ${SHRUNK}`,
          ...ran.map((row) =>
            caseLine(SHRUNK, `test_rows:${String(row)} (${String(row)})`, 'PASSED', '15s 0ms'),
          ),
          `Statistics: ${String(ran.length)} test cases | PASSED 15s 0ms`,
        ]),
  ];
  return readRun(lines.join('\n'));
}

export async function testACaseWithFewerRowsThanItsTimesStartsNoShareForTheRowsItLost(): Promise<void> {
  const units: Unit[] = Array.from({ length: ROWS_KEPT }, (_, index) => ({
    suite: SHRUNK,
    cases: ['test_rows'],
    row: { index, rest: index === ROWS_KEPT - 1 },
    cost: 15,
    timed: true,
    windowed: false,
    accessible: false,
    headless: false,
  }));
  const declared = new Map([[SHRUNK, ['test_rows']]]);
  const slots = { take: () => Promise.resolve('N'), release: () => undefined };
  const handed: EnginePlan[] = [];
  type ShrunkRan = { index: number; plan: EnginePlan; printed: ReturnType<typeof readRun> };
  const ranOf = (plan: EnginePlan, index: number): ShrunkRan => ({
    index,
    plan,
    printed: shrunkPrinted(plan),
  });
  const ran = await runShares<ShrunkRan>(slots, units, declared, 2, [], async (plan, index, _lock, reuse) => {
    let one = { plan, index };
    handed.push(plan);
    await delay(1);
    for (
      let next = await reuse?.next(ranOf(one.plan, one.index));
      next;
      next = await reuse?.next(ranOf(one.plan, one.index))
    ) {
      reuse?.done(ranOf(one.plan, one.index));
      one = next;
      handed.push(next.plan);
      await delay(1);
    }
    return ranOf(one.plan, one.index);
  });
  const rowsRun = ran.flatMap((one) =>
    [...(one.printed.suites.get(SHRUNK)?.cases ?? [])].map((ranCase) => ranCase.row),
  );
  assert.deepEqual(
    rowsRun.toSorted((a, b) => (a ?? -1) - (b ?? -1)),
    Array.from({ length: ROWS_NOW }, (_, row) => row),
    'every row the case has now ran once',
  );
  assert.equal(handed.length, ROWS_NOW, `one share for each row it has now: ${String(handed.length)}`);
  assert.equal(ran.length, ROWS_NOW, 'each with a result of its own');
}

export function testAShareDealtOnlyRowsACaseLostIsNotRunAgain(): void {
  const plan: EnginePlan = {
    suites: [{ path: SHRUNK, cases: ['test_rows'], rows: { test_rows: { only: [20] } } }],
    skipping: [],
    cost: 15,
    windowed: false,
    accessible: false,
    lane: 0,
  };
  const gone = readRun(
    Array.from(
      { length: ROWS_NOW },
      (_, row) => `gdharness left out ${SHRUNK} > test_rows:${String(row)}`,
    ).join('\n'),
  );
  assert.equal(
    foundNothingReused({ from: 100, plan }, { printed: gone }),
    false,
    'a share whose rows are gone ran what the case has',
  );
  assert.equal(
    foundNothingReused({ from: 100, plan }, { printed: readRun('') }),
    true,
    'while one that printed nothing found nothing',
  );
}

const GIVEN_BACK = ['res://a_test.gd', 'res://b_test.gd', 'res://c_test.gd'];

function crashableRun(paths: readonly string[], crashingIn: string | null): string {
  const lines: string[] = [];
  for (const path of paths) {
    lines.push(`Run Test Suite: ${path}`);
    if (path === crashingIn) {
      lines.push(
        caseLine(path, 'test_one', 'STARTED'),
        'CrashHandlerException: Program crashed with signal 11',
        'Dumping the backtrace.',
      );
      return lines.join('\n');
    }
    lines.push(
      caseLine(path, 'test_one', 'STARTED'),
      caseLine(path, 'test_one', 'PASSED', '5ms'),
      'Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 5ms',
    );
  }
  const count = String(paths.length);
  return [
    ...lines,
    `Overall Summary: ${count} test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans |`,
    `Executed test suites: (${count}/${count})`,
    `Executed test cases : (${count}/${count})`,
    'Total execution time: 5ms',
    ' Exit code: 0',
  ].join('\n');
}

type JudgedRan = {
  index: number;
  plan: EnginePlan;
  printed: ReturnType<typeof readRun>;
  verdict: EngineVerdict;
};

async function runWithACrash(
  units: readonly Unit[],
  declared: ReadonlyMap<string, readonly string[]>,
  crashingIn: string,
  end: EngineEnd,
): Promise<JudgedRan[]> {
  let crashed = false;
  const slots = { take: () => Promise.resolve('N'), release: () => undefined };
  return await runShares<JudgedRan>(
    slots,
    units,
    declared,
    1,
    [],
    (plan, index, _lock, reuse) => {
      const paths = plan.suites.map((suite) => suite.path);
      const crashing = !crashed && paths.includes(crashingIn);
      crashed ||= crashing;
      const printed = readRun(crashableRun(paths, crashing ? crashingIn : null));
      const assignment = { suites: plan.suites, expected: { errors: {}, warnings: {} } };
      const judged = judgeEngineGivingBack(
        printed,
        assignment,
        crashing ? end : { code: 0, signal: null, ended: null },
        (unreached) => reuse?.unreached(plan, unreached) ?? [],
      );
      return Promise.resolve({
        index,
        plan: { ...plan, suites: judged.handed.suites },
        printed,
        verdict: judged.verdict,
      });
    },
    1,
    undefined,
    undefined,
    (line) => said.push(line),
  );
}

const said: string[] = [];

function threeSuites(): { units: Unit[]; declared: Map<string, string[]> } {
  const units = GIVEN_BACK.map((path) => ({ ...SHARE_UNIT('x', 1), suite: path }));
  return { units, declared: new Map(units.map((unit) => [unit.suite, ['test_one']])) };
}

export async function testAnEngineCrashingInASharesSecondSuiteHasItsThirdRunElsewhere(): Promise<void> {
  said.length = 0;
  const { units, declared } = threeSuites();
  const ran = await runWithACrash(units, declared, GIVEN_BACK[1] ?? '', {
    code: 0xc0000005,
    signal: null,
    ended: null,
  });
  const faults = ran.flatMap((one) => one.verdict.faults);
  assert.deepEqual(
    ran.map((one) => one.plan.suites.map((suite) => suite.path)),
    [[GIVEN_BACK[0], GIVEN_BACK[1]], [GIVEN_BACK[2]]],
    "the crashed engine keeps the suites it reached and the third is another engine's",
  );
  assert.ok(
    !faults.some((fault) => fault.includes('never started')),
    `no suite is said never to have started: ${faults.join('\n')}`,
  );
  assert.ok(
    ran[0]?.verdict.faults.some((fault) => fault.includes('the engine crashed')) === true,
    'the crash stays a fault of the engine that crashed',
  );
  assert.ok(
    ran[0].verdict.faults.some((fault) => fault.includes(`${GIVEN_BACK[1] ?? ''} never finished`)),
    'and the suite it crashed in stays a failure',
  );
  assert.equal(ran[1]?.verdict.passed, true, 'the suite run in the second engine passes');
  assert.ok(
    said.some((line) => line.includes(`its unreached suites go back to the deal: ${GIVEN_BACK[2] ?? ''}`)),
    `the runner says so: ${JSON.stringify(said)}`,
  );
}

export async function testAnEngineThatRanOutOfMemoryHasNothingReDealt(): Promise<void> {
  const ends: EngineEnd[] = [
    { code: 0xc0000017, signal: null, ended: null },
    { code: null, signal: null, ended: 'the engine ran past the 60 s deadline, so it was ended' },
  ];
  for (const end of ends) {
    const { units, declared } = threeSuites();
    const ran = await runWithACrash(units, declared, GIVEN_BACK[1] ?? '', end);
    assert.equal(ran.length, 1, `one engine, nothing dealt again after ${JSON.stringify(end)}`);
    assert.ok(
      ran[0]?.verdict.faults.includes(`${GIVEN_BACK[2] ?? ''} never started`) === true,
      `the share's unreached suite fails as it did: ${ran[0]?.verdict.faults.join('\n') ?? ''}`,
    );
  }
  const silent: EngineEnd = {
    code: null,
    signal: null,
    ended: 'the engine printed nothing for 60 s, so it was ended',
    silent: true,
  };
  const { units, declared } = threeSuites();
  const ran = await runWithACrash(units, declared, GIVEN_BACK[1] ?? '', silent);
  assert.equal(ran.length, 2, 'an engine ended for printing nothing has its unreached suite dealt again');
}

export function testASuiteIsGivenBackToTheDealOnce(): void {
  const { units, declared } = threeSuites();
  const shares = new Shares(units, declared, 1);
  const plan = shares.next(0);
  assert.ok(plan !== null, 'a share is dealt');
  const paths = [GIVEN_BACK[2] ?? ''];
  assert.deepEqual(shares.giveBack(plan, paths), paths, 'the first time it goes back');
  assert.deepEqual(shares.giveBack(plan, paths), [], 'and the second time it stays');
}

export async function testRowsOfACrashedEnginesUnreachedSuiteRunInAnotherEngine(): Promise<void> {
  const suite = 'res://rows_test.gd';
  const units: Unit[] = [0, 1].map((index) => ({
    suite,
    cases: ['test_rows'],
    row: { index, rest: index === 1 },
    cost: 500,
    timed: true,
    windowed: false,
    accessible: false,
    headless: false,
  }));
  const declared = new Map([[suite, ['test_rows']]]);
  const slots = { take: () => Promise.resolve('N'), release: () => undefined };
  let first = true;
  const ran = await runShares<JudgedRan>(slots, units, declared, 1, [], (plan, index, _lock, reuse) => {
    const crashing = first;
    first = false;
    const share = plan.suites[0]?.rows?.['test_rows'];
    const rows = [0, 1].filter((row) =>
      share === undefined ? true : 'only' in share ? share.only.includes(row) : !share.besides.includes(row),
    );
    const console = crashing
      ? 'CrashHandlerException: Program crashed with signal 11'
      : [
          ...[0, 1]
            .filter((row) => !rows.includes(row))
            .map((row) => `gdharness left out ${suite} > test_rows:${String(row)}`),
          `Run Test Suite: ${suite}`,
          ...rows.flatMap((row) => [
            caseLine(suite, `test_rows:${String(row)} (${String(row)})`, 'STARTED'),
            caseLine(suite, `test_rows:${String(row)} (${String(row)})`, 'PASSED', '5ms'),
          ]),
          `Statistics: ${String(rows.length)} test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 5ms`,
          'Overall Summary: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans |',
          'Executed test suites: (1/1)',
          'Executed test cases : (1/1)',
          'Total execution time: 5ms',
          ' Exit code: 0',
        ].join('\n');
    const printed = readRun(console);
    const judged = judgeEngineGivingBack(
      printed,
      { suites: plan.suites, expected: { errors: {}, warnings: {} } },
      crashing ? { code: 0xc0000005, signal: null, ended: null } : { code: 0, signal: null, ended: null },
      (unreached) => reuse?.unreached(plan, unreached) ?? [],
    );
    return Promise.resolve({
      index,
      plan: { ...plan, suites: judged.handed.suites },
      printed,
      verdict: judged.verdict,
    });
  });
  const rowsRun = ran.flatMap((one) =>
    [...(one.printed.suites.get(suite)?.cases ?? [])].map((ranCase) => ranCase.row),
  );
  assert.deepEqual(
    rowsRun.toSorted((a, b) => (a ?? -1) - (b ?? -1)),
    [0, 1],
    'each row ran once, in the engines after the crashed one',
  );
  assert.deepEqual(
    rowsAcross(ran.map((one) => ({ handed: one.plan.suites, printed: one.printed }))),
    [],
    'and the rows check finds nothing wrong',
  );
  assert.ok(
    !ran.flatMap((one) => one.verdict.faults).some((fault) => fault.includes('never started')),
    'no suite is said never to have started',
  );
}
