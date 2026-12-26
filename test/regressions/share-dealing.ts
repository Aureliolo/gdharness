import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dealt, type EnginePlan, inEngines } from '../../src/suite-engine-plans.js';
import { Shares } from '../../src/suite-share-queue.js';
import { readStart, readTimes, writeStart } from '../../src/suite-times.js';
import type { Unit } from '../../src/suite-units.js';
import { SHARE_UNIT } from '../support/regression/shares.js';

function shareCosts(costs: readonly number[], lanes: number): number[] {
  const units = costs.map((cost, at) => SHARE_UNIT(`s${String(at)}`, cost));
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  const shares = new Shares(units, declared, lanes);
  const drawn: number[] = [];
  for (let plan = shares.next(0); plan !== null; plan = shares.next(0)) {
    drawn.push(plan.cost);
  }
  return drawn;
}

export function testAShareHoldsNoMoreThanTheLongestSuiteLeft(): void {
  const long = shareCosts(
    Array.from({ length: 30 }, () => 30),
    2,
  );
  assert.deepEqual(
    long,
    Array.from({ length: 30 }, () => 30),
    'equal suites are a share each',
  );
  assert.deepEqual(shareCosts([300, 40, 40], 1), [300, 40, 40], 'a long suite is a share of its own');
  assert.deepEqual(shareCosts([10, 10, 10, 10], 4), [10, 10, 10, 10], 'and lanes left over change nothing');
  assert.deepEqual(shareCosts([3, 2, 2, 1, 1, 1], 1), [5, 5], 'suites under one start fill it');
  assert.deepEqual(shareCosts([], 3), [], 'nothing left makes no share');
  assert.deepEqual(shareCosts([120], 1), [120], 'a suite of 120 s is one share');
}

function caseUnits(count: number, each: number, around: number): Unit[] {
  return Array.from({ length: count }, (_, at) => ({
    ...SHARE_UNIT('big', around + each),
    cases: [`test_${String(at)}`],
    around,
  }));
}

function sharesOf(units: readonly Unit[], lanes: number): { count: number; cases: number[] } {
  const declared = new Map([['res://big.gd', units.flatMap((unit) => unit.cases)]]);
  const shares = new Shares(units, declared, lanes);
  const cases: number[] = [];
  for (let plan = shares.next(0); plan !== null; plan = shares.next(0)) {
    cases.push(plan.suites.reduce((sum, suite) => sum + suite.cases.length, 0));
  }
  return { count: cases.length, cases };
}

export function testABigSuiteOfShortCasesIsDealtInNoMoreSharesThanLanes(): void {
  const dealtOut = sharesOf(caseUnits(40, 0.5, 15), 4);
  assert.ok(dealtOut.count <= 4, `at most 4 shares: ${JSON.stringify(dealtOut.cases)}`);
  assert.equal(
    dealtOut.cases.reduce((sum, count) => sum + count, 0),
    40,
    'holding every case once',
  );
}

export function testALongCaseSuiteStillSpreadsOverTheLanes(): void {
  const dealtOut = sharesOf(caseUnits(8, 100, 15), 4);
  assert.equal(dealtOut.count, 4, `4 shares: ${JSON.stringify(dealtOut.cases)}`);
  assert.ok(
    dealtOut.cases.every((count) => count <= 3),
    `no lane left with most of them: ${JSON.stringify(dealtOut.cases)}`,
  );
}

export function testEnginesTakingFromOneQueueEndWithinTheLongestSuiteOfEachOther(): void {
  const costs = [90, 70, 50, 40, 40, 30, 30, 20, 20, 15, 10, 10, 10, 8, 6, 6, 5, 5, 5, 5, 5, 5, 5, 5];
  const units = costs.map((cost, at) => SHARE_UNIT(`s${String(at)}`, cost));
  const shares = new Shares(units, new Map(units.map((unit) => [unit.suite, ['test_one']])), 4);
  const ends = [0, 0, 0, 0];
  let waiting = true;
  while (waiting) {
    const free = ends.indexOf(Math.min(...ends));
    const plan = shares.next(free);
    waiting = plan !== null;
    ends[free] = (ends[free] ?? 0) + (plan?.cost ?? 0);
  }
  const spread = Math.max(...ends) - Math.min(...ends);
  assert.ok(spread <= 90, `the engines end within 90 s of each other: ${JSON.stringify(ends)}`);
  assert.equal(
    ends.reduce((sum, end) => sum + end, 0),
    costs.reduce((sum, cost) => sum + cost, 0),
    'holding every suite once',
  );
  assert.ok(spread <= 10, `and in fact within the suites left at the end: ${JSON.stringify(ends)}`);
}

export function testTheLastLaneOfACaseSplitRunLeavesTheOtherSuitesToEnginesThatEndEarly(): void {
  const around = 13;
  const rows = Array.from(
    { length: 24 },
    (_, at): Unit => ({
      ...SHARE_UNIT('fit', around + 4),
      cases: ['test_fits'],
      row: { index: at, rest: at === 23 },
      around,
    }),
  );
  const whole = [24, 20, 15, 10, 3, 2, 2, 1, 1].map((cost, at) => SHARE_UNIT(`w${String(at)}`, cost));
  const units = [...rows, ...whole];
  const shares = new Shares(units, new Map(units.map((unit) => [unit.suite, unit.cases])), 6);
  const rowsIn = (plan: EnginePlan): number =>
    plan.suites.reduce((sum, suite) => {
      const share = suite.rows?.['test_fits'];
      if (share === undefined) {
        return sum;
      }
      return sum + ('only' in share ? share.only.length : 24 - share.besides.length);
    }, 0);
  const ends = [0, 0, 0, 0, 0, 0];
  const wholeDealt: string[] = [];
  let drawn = 0;
  let leftAfterFirst = false;
  for (let free = 0, plan = shares.next(0); plan !== null; plan = shares.next(free)) {
    ends[free] = (ends[free] ?? 0) + plan.cost - around * Math.max(0, rowsIn(plan) - 1);
    wholeDealt.push(
      ...plan.suites.flatMap((suite) => (suite.path.startsWith('res://w') ? [suite.path] : [])),
    );
    drawn += 1;
    leftAfterFirst ||= drawn === 6 && !shares.empty;
    free = drawn < 6 ? drawn : ends.indexOf(Math.min(...ends));
  }
  assert.ok(leftAfterFirst, 'suites are left for the first engine to end');
  const fair = (around + 24 * 4 + 78) / 6;
  assert.ok(
    Math.max(...ends) <= fair + 24,
    `no engine ends past a fair share of ${fair.toFixed(1)} s and the longest suite: ${JSON.stringify(ends)}`,
  );
  assert.deepEqual(
    wholeDealt.toSorted(),
    whole.map((unit) => unit.suite).toSorted(),
    'every whole suite dealt once',
  );
}

function sharesAfterStarts(starts: readonly number[], count = 600): { first: number; later: number } {
  const units = Array.from({ length: count }, (_, at) => SHARE_UNIT(`s${String(at)}`, 1));
  const shares = new Shares(units, new Map(units.map((unit) => [unit.suite, ['test_one']])), 300);
  const first = shares.next(0)?.cost ?? 0;
  for (const seconds of starts) {
    shares.noteStart(seconds);
  }
  return { first, later: shares.next(0)?.cost ?? 0 };
}

export function testAShareOfSmallSuitesIsWhatTheRunsEnginesTookToStart(): void {
  assert.deepEqual(sharesAfterStarts([]), { first: 5, later: 5 }, 'with no start seen it is 5 s');
  assert.equal(sharesAfterStarts([8, 8]).later, 8, 'two starts of 8 s make it 8 s');
  assert.equal(
    sharesAfterStarts([14.2, 8.3, 11, 9]).later,
    9,
    'starts of 8 to 14 s make it the middle of them and the 5 s',
  );
  assert.equal(sharesAfterStarts([300]).later, 5, 'one start alone changes nothing, however slow');
  assert.equal(sharesAfterStarts([8, 8, 8, 300]).later, 8, 'and a slow one among the rest sets nothing');
  assert.equal(sharesAfterStarts([2, 2, 2]).later, 2, 'engines that start in 2 s make it 2 s');
  assert.equal(sharesAfterStarts([0, -3, Number.NaN]).later, 5, 'nor one that is no time');
  assert.equal(sharesAfterStarts([0.3]).later, 5, 'one fast start alone changes nothing either');
  assert.equal(sharesAfterStarts([0.3, 10]).later, 5, 'nor does a fast one beside a slow one');
}

export function testAnAccessibleSuiteHasAWindowedEngineOfItsOwn(): void {
  const units = [
    { ...SHARE_UNIT('told', 30), windowed: true, accessible: true },
    { ...SHARE_UNIT('page', 30), windowed: true },
    { ...SHARE_UNIT('side', 30), windowed: true },
    SHARE_UNIT('plain', 30),
  ];
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  const engines = (plans: readonly EnginePlan[]): [boolean, boolean, string[]][] =>
    plans
      .filter((plan) => plan.windowed)
      .map((plan) => [plan.accessible, plan.windowed, plan.suites.map((suite) => suite.path).toSorted()]);
  const apart: [boolean, boolean, string[]][] = [
    [true, true, ['res://told.gd']],
    [false, true, ['res://page.gd', 'res://side.gd']],
  ];
  for (const windowedMost of [1, 3]) {
    const shares = new Shares(units, declared, 1, windowedMost);
    const drawn: EnginePlan[] = [];
    for (let plan = shares.next(0); plan !== null; plan = shares.next(0)) {
      const kind = plan.windowed ? { accessible: plan.accessible } : ('headless' as const);
      const suites = [...plan.suites];
      for (let more = shares.next(0, kind); more !== null; more = shares.next(0, kind)) {
        suites.push(...more.suites);
      }
      drawn.push({ ...plan, suites });
      shares.ended(plan);
    }
    assert.deepEqual(engines(drawn), apart, `handed out, with ${String(windowedMost)} windowed at once`);
    assert.deepEqual(engines(dealt(units, declared, 1, windowedMost)), apart, 'dealt at once');
  }
  assert.deepEqual(engines(inEngines(units, declared)), apart, 'and in the order given');
  assert.deepEqual(
    inEngines(units, declared).map((plan) => plan.lane),
    [0, 0, 0],
    'one after another in the one slot',
  );
}

export function testNoMoreWindowedSharesAreHandedThanTheWindowedMostRunning(): void {
  const units = [
    { ...SHARE_UNIT('told', 100), windowed: true, accessible: true },
    { ...SHARE_UNIT('book', 100), windowed: true, accessible: true },
    ...Array.from({ length: 60 }, (_, at) => ({ ...SHARE_UNIT(`w${String(at)}`, 10), windowed: true })),
    SHARE_UNIT('plain', 10),
  ];
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  const shares = new Shares(units, declared, 8, 3);
  const first = [shares.next(0), shares.next(1), shares.next(2)];
  assert.ok(
    first.every((plan) => plan?.windowed === true),
    'three windowed shares are handed first',
  );
  assert.equal(shares.next(3)?.windowed, false, 'a fourth lane is handed headless work while three run');
  assert.equal(shares.next(3), null, 'and nothing once none is left');
  const ended = first[0];
  assert.ok(ended !== null && ended !== undefined);
  shares.ended(ended);
  const again = shares.next(0);
  assert.equal(again?.windowed, true, 'a windowed lane that ended takes the next windowed share');
  for (const plan of [...first, again]) {
    assert.equal(
      new Set(
        plan?.suites.map(
          (suite) => suite.path.startsWith('res://told') || suite.path.startsWith('res://book'),
        ),
      ).size,
      1,
      'one kind',
    );
  }
}

function simulatedLanes(
  units: readonly Unit[],
  lanes: number,
  windowedMost: number,
): { windowedEnds: number[]; atOnce: number; handed: number; windowedStarts: number } {
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  const shares = new Shares(units, declared, lanes, windowedMost);
  const state = Array.from({ length: lanes }, () => ({ at: 0, engine: null as EnginePlan | null, last: -1 }));
  const live = new Set(state.keys());
  const seen = { running: 0, atOnce: 0, handed: 0, windowedStarts: 0 };
  const soonest = (): number =>
    [...live].toSorted((a, b) => (state[a]?.at ?? 0) - (state[b]?.at ?? 0) || a - b)[0] ?? 0;
  const reuse = (engine: EnginePlan | null): 'headless' | { accessible: boolean } =>
    engine?.windowed === true ? { accessible: engine.accessible } : 'headless';
  const drawFor = (
    lane: number,
    mine: { engine: EnginePlan | null },
  ): { plan: EnginePlan; started: boolean } | null => {
    const again = mine.engine === null ? null : shares.next(lane, reuse(mine.engine));
    if (again !== null) {
      return { plan: again, started: false };
    }
    if (mine.engine !== null) {
      shares.ended(mine.engine);
      seen.running -= mine.engine.windowed ? 1 : 0;
      mine.engine = null;
    }
    const plan = shares.next(lane);
    if (plan === null) {
      return null;
    }
    mine.engine = plan;
    seen.running += plan.windowed ? 1 : 0;
    seen.windowedStarts += plan.windowed ? 1 : 0;
    return { plan, started: true };
  };
  while (live.size > 0) {
    const lane = soonest();
    const mine = state[lane] ?? { at: 0, engine: null, last: -1 };
    const drawn = drawFor(lane, mine);
    if (drawn === null) {
      live.delete(lane);
      continue;
    }
    seen.handed += drawn.plan.suites.length;
    seen.atOnce = Math.max(seen.atOnce, seen.running);
    mine.at += drawn.plan.cost + (drawn.started ? 5 : 0);
    mine.last = drawn.plan.windowed ? mine.at : mine.last;
  }
  return {
    windowedEnds: state.filter((one) => one.last >= 0).map((one) => one.last),
    atOnce: seen.atOnce,
    handed: seen.handed,
    windowedStarts: seen.windowedStarts,
  };
}

export function testWindowedLanesEndWithinAMinuteOfEachOther(): void {
  const small = (suite: string, cost: number, accessible: boolean): Unit => ({
    ...SHARE_UNIT(suite, cost),
    windowed: true,
    accessible,
  });
  const units = [
    small('big', 471, true),
    ...Array.from({ length: 6 }, (_, at) => small(`tree${String(at)}`, 10 + at * 5, true)),
    small('long', 400, false),
    small('mid', 218, false),
    ...Array.from({ length: 70 }, (_, at) => small(`w${String(at)}`, 2 + ((at * 7) % 39), false)),
    ...Array.from({ length: 300 }, (_, at) => SHARE_UNIT(`h${String(at)}`, 3 + ((at * 11) % 28))),
  ];
  const { windowedEnds, atOnce, handed, windowedStarts } = simulatedLanes(units, 10, 3);
  assert.equal(handed, units.length, 'every suite was handed to a lane');
  assert.ok(windowedEnds.length >= 3, 'all three windowed lanes ran windowed work');
  assert.ok(
    atOnce <= 3 && atOnce === 3,
    `three windowed engines ran at once, never a fourth (saw ${String(atOnce)})`,
  );
  assert.ok(
    windowedStarts <= 3 + 2,
    `a windowed engine takes its kind's next share itself: ${String(windowedStarts)} windowed engines started`,
  );
  const spread = Math.max(...windowedEnds) - Math.min(...windowedEnds);
  assert.ok(spread <= 60, `the windowed lanes ended ${String(spread)} s apart`);
}

export function testAWindowedSetSmallerThanTheShareFloorIsSplitOverTheWindowedEngines(): void {
  const costs = [14, 9, 7, 6, 5, 5, 4, 3, 3, 2, 1, 1];
  const units = costs.map((cost, at) => ({ ...SHARE_UNIT(`w${String(at)}`, cost), windowed: true }));
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  const firstShares = (windowedMost: number, start: number): (number | undefined)[] => {
    const shares = new Shares(units, declared, 4, windowedMost, start);
    return [0, 1, 2, 3].map((lane) => shares.next(lane)?.cost);
  };
  assert.deepEqual(
    firstShares(3, 10),
    [20, 20, 20, undefined],
    'sixty seconds go to three engines evenly, though six starts would hold them all',
  );
  assert.deepEqual(
    firstShares(1, 10),
    [60, undefined, undefined, undefined],
    'one windowed engine is still handed the whole set',
  );
  assert.deepEqual(
    firstShares(3, 30),
    [60, undefined, undefined, undefined],
    'and work under two starts is not worth a second engine',
  );
}

export function testSmallSuitesAreDealtTogetherWithNoShareLongerThanTheFirst(): void {
  const costs = [60, ...Array.from({ length: 100 }, () => 1)];
  const drawn = shareCosts(costs, 4);
  assert.equal(drawn[0], 60, 'the long suite is a share of its own');
  assert.ok(drawn.length < 20, `the hundred small suites fill shares: ${String(drawn.length)} shares`);
  assert.ok(Math.max(...drawn) <= 60, 'and no share is longer than the first');
  assert.equal(
    drawn.reduce((sum, cost) => sum + cost, 0),
    160,
    'holding every suite once',
  );
}

export function testASuiteLongerThanTheRestIsStillAShareOfItsOwn(): void {
  const units = [
    SHARE_UNIT('hung', 300),
    ...Array.from({ length: 10 }, (_, at) => SHARE_UNIT(`s${String(at)}`, 1)),
  ];
  const shares = new Shares(units, new Map(units.map((unit) => [unit.suite, ['test_one']])), 2);
  const first = shares.next(0);
  assert.deepEqual(
    first?.suites.map((suite) => suite.path),
    ['res://hung.gd'],
    'named alone',
  );
  const rest = shares.next(0);
  assert.equal(rest?.suites.length, 10, 'and the small ones, each its own entry, follow together');
}

export function testARememberedStartKeepsQuickSuitesInOneEngine(): void {
  const quick = ['a', 'b', 'c', 'd'].map((name) => SHARE_UNIT(name, 5));
  const declared = new Map(quick.map((unit) => [unit.suite, ['test_one']]));
  assert.equal(dealt(quick, declared, 4, 1, 25).length, 1, 'remembered 25 s');
  const slow = ['a', 'b', 'c', 'd'].map((name) => SHARE_UNIT(name, 100));
  const slowDeclared = new Map(slow.map((unit) => [unit.suite, ['test_one']]));
  assert.equal(dealt(slow, slowDeclared, 4, 1, 25).length, 4, 'slow suites still spread');
}

export function testNoRememberedStartDealsAsBefore(): void {
  const quick = ['a', 'b', 'c', 'd'].map((name) => SHARE_UNIT(name, 5));
  const declared = new Map(quick.map((unit) => [unit.suite, ['test_one']]));
  assert.deepEqual(dealt(quick, declared, 4), dealt(quick, declared, 4, 1, 5));
  assert.equal(dealt(quick, declared, 4).length, 4);
  const shares = new Shares(quick, declared, 4);
  assert.equal(shares.startSeconds(), 5);
}

export function testOneRunsSlowStartLeavesTheRememberedStart(): void {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-start-'));
  try {
    const times = join(dir, 'suite-times.json');
    for (const start of [27.8, 29.2, 23.7, 39.1, 125.2]) {
      assert.ok(writeStart(times, [start]));
    }
    assert.equal(readStart(times), 29.2, 'one slow run among five');
    const suites = Array.from({ length: 28 }, (_, at) => SHARE_UNIT(`s${String(at)}`, 4));
    const declared = new Map(suites.map((unit) => [unit.suite, ['test_one']]));
    assert.equal(dealt(suites, declared, 4, 1, readStart(times) ?? undefined).length, 4);
    for (const start of [60, 61]) {
      assert.ok(writeStart(times, [start]));
    }
    assert.equal(readStart(times), 60, 'three slow runs among five');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function testAStartKeptByAnOlderReleaseCountsAsOneRun(): void {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-start-'));
  try {
    const times = join(dir, 'suite-times.json');
    writeFileSync(join(dir, 'engine-start.json'), '{"seconds": 32}');
    assert.equal(readStart(times), 32);
    assert.ok(writeStart(times, [125]));
    assert.equal(readStart(times), 32);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function testRunStartsUpdateTheRememberedStart(): void {
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-start-'));
  try {
    const times = join(dir, 'suite-times.json');
    assert.equal(readStart(times), null);
    assert.ok(writeStart(times, []));
    assert.equal(readStart(times), null, 'no engine started');
    assert.ok(writeStart(times, [30, 20, 40]));
    assert.equal(readStart(times), 30);
    assert.ok(writeStart(times, []));
    assert.equal(readStart(times), 30, 'a run with no start leaves it');
    assert.ok(writeStart(times, [1.7, 1.7]));
    assert.equal(readStart(times), 5, 'a start quicker than the constant counts the constant');
    assert.deepEqual(readTimes(times), {}, 'the times file is untouched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
