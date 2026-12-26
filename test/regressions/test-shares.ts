import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { EngineEnd } from '../../src/engine-end.js';
import { carryLaneFile, inTurns, watchedEngine, writeLaneFile } from '../../src/engine-launch.js';
import type { RunPrinted } from '../../src/run-printed.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { FirstCheck } from '../../src/suite-compile.js';
import { takenLanes } from '../../src/suite-deal.js';
import { foundNothingReused } from '../../src/suite-engine.js';
import { type EngineVerdict, judgeEngineGivingBack } from '../../src/suite-judge.js';
import { RunLogs } from '../../src/suite-launch.js';
import {
  dealt,
  type EnginePlan,
  inEngines,
  readStart,
  readTimes,
  Shares,
  type Unit,
  writeStart,
} from '../../src/suite-plan.js';
import type { RunResult } from '../../src/suite-report.js';
import { rowsAcross } from '../../src/suite-rows.js';
import { runShares, type ShareReuse } from '../../src/suite-shares.js';
import { caseLine, readRun } from '../support/regression/console-reports.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { commandTestEngines, laneFileOf, readRunResult } from '../support/regression/run-results.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

const SHARE_UNIT = (suite: string, cost: number): Unit => ({
  suite: `res://${suite}.gd`,
  cases: ['test_one'],
  cost,
  timed: true,
  windowed: false,
  accessible: false,
  headless: false,
});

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

export async function testARunDealtAShareAtATimeHoldsNoMoreThanOneStartsWork(): Promise<void> {
  const units = Array.from({ length: 550 }, (_, at) => SHARE_UNIT(`s${String(at)}`, 2.7));
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  const costs: number[] = [];
  const slots = { take: () => Promise.resolve('N'), release: () => undefined };
  const ran = await runShares(slots, units, declared, 6, [], async (plan, index) => {
    costs.push(plan.cost);
    await delay(2);
    return { index, printed: { started: { seconds: 10 } } };
  });
  const total = costs.reduce((sum, cost) => sum + cost, 0);
  assert.ok(Math.abs(total - 550 * 2.7) < 0.001, 'every suite is handed out once');
  assert.equal(ran.length, costs.length, 'one result for each engine started');
  const large = costs.filter((cost) => cost > 10);
  assert.deepEqual(
    large,
    [],
    `no share holds more than 10 s once two engines showed it: ${JSON.stringify(costs.slice(0, 12))}`,
  );
}

export async function testLanesWhoseSlotsComeFreeLaterStartTheirEnginesThen(): Promise<void> {
  const units = Array.from({ length: 24 }, (_, at) => SHARE_UNIT(`s${String(at)}`, 30));
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  const rig = reusingEngines(() => delay(10));
  const later = (lock: string, after: number): Promise<string> => delay(after).then(() => lock);
  const waiting = ['B', 'C'];
  const slots = {
    take: (): Promise<string> => later(waiting.shift() ?? 'D', 15),
    release: () => undefined,
  };
  const ran = await runShares(slots, units, declared, 3, ['A'], rig.run);
  assert.equal(rig.engines(), 3, 'one engine for each lane, two of them started once their slots came free');
  assert.deepEqual(
    rig.shares.flatMap((plan) => plan.suites.map((suite) => suite.path)).toSorted(),
    units.map((unit) => unit.suite).toSorted(),
    'every suite ran once',
  );
  assert.ok(ran.length > 3, `the engines took more than one share each between them: ${String(ran.length)}`);
}

interface StandInRan {
  readonly index: number;
  readonly printed: { readonly started: { readonly seconds: number } | null };
}

function reusingEngines(between: (plan: EnginePlan, shares: number) => Promise<void> = () => delay(1)): {
  engines: () => number;
  shares: EnginePlan[];
  run: (plan: EnginePlan, index: number, lock: string, reuse?: ShareReuse<StandInRan>) => Promise<StandInRan>;
} {
  let engines = 0;
  const shares: EnginePlan[] = [];
  const ranOf = (index: number, first: boolean): StandInRan => ({
    index,
    printed: { started: first ? { seconds: 10 } : null },
  });
  const run = async (
    plan: EnginePlan,
    index: number,
    _lock: string,
    reuse?: ShareReuse<StandInRan>,
  ): Promise<StandInRan> => {
    engines += 1;
    shares.push(plan);
    let at = index;
    let first = true;
    await between(plan, shares.length);
    for (
      let next = await reuse?.next(ranOf(at, first));
      next !== undefined && next !== null;
      next = await reuse?.next(ranOf(at, first))
    ) {
      reuse?.done(ranOf(at, first));
      first = false;
      at = next.index;
      shares.push(next.plan);
      await between(next.plan, shares.length);
    }
    return ranOf(at, first);
  };
  return { engines: () => engines, shares, run };
}

export async function testNoEngineEndsWhileASuiteIsLeftToStart(): Promise<void> {
  const free = { takeFree: () => 'N', take: () => Promise.resolve('N'), release: () => undefined };
  const plans = [0, 1, 2, 3].map((lane) => ({ lane }));
  const said: string[] = [];
  const started = takenLanes({ slots: free, ordered: false, plans }, (line) => said.push(line));
  assert.equal(started.shared, true, 'a run with every slot free is handed shares too');
  assert.deepEqual(said, [], 'and says nothing of slots it did not lack');
  assert.equal(
    takenLanes({ slots: free, ordered: true, plans }, () => undefined).shared,
    false,
    'an ordered run keeps its fixed engines',
  );
  for (const recorded of [900, 0.02]) {
    const units = [
      SHARE_UNIT('over', recorded),
      ...Array.from({ length: 60 }, (_, at) => SHARE_UNIT(`s${String(at)}`, 30)),
    ];
    const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
    let handedOut = 0;
    const leftAtEnd: number[] = [];
    const rig = reusingEngines(async (plan) => {
      handedOut += plan.suites.length;
      await delay(2);
    });
    const slots = { take: () => Promise.resolve('N'), release: () => undefined };
    const ran = await runShares(slots, units, declared, 4, [], async (plan, index, lock, reuse) => {
      const one = await rig.run(plan, index, lock, reuse);
      leftAtEnd.push(units.length - handedOut);
      return one;
    });
    assert.ok(ran.length > 4, 'the engines took more than one share each between them');
    assert.deepEqual(
      leftAtEnd,
      [0, 0, 0, 0],
      `every engine ended with nothing left to start (recorded ${String(recorded)} s)`,
    );
  }
}

export async function testARunHoldingAllItsSlotsTakesNoFifthForTheCompileCheck(): Promise<void> {
  const units = Array.from({ length: 40 }, (_, at) => SHARE_UNIT(`s${String(at)}`, 30));
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  const rig = reusingEngines();
  const first = new FirstCheck([], join(tmpdir(), 'gdharness-first-check-unused'));
  first.arm();
  const locks: string[] = [];
  const claimedOn: string[] = [];
  const released: string[] = [];
  const slots = {
    take: () => Promise.reject(new Error('the run holds its four slots and takes no other')),
    release: (lock: string): void => {
      released.push(lock);
    },
  };
  await runShares(slots, units, declared, 4, ['A', 'B', 'C', 'D'], (plan, index, lock, reuse) => {
    locks.push(lock);
    if (first.claim()) {
      claimedOn.push(lock);
    }
    return rig.run(plan, index, lock, reuse);
  });
  assert.deepEqual(
    claimedOn,
    ['A'],
    'the first lane to hold a slot is the one engine that runs the compile check',
  );
  assert.deepEqual(locks.toSorted(), ['A', 'B', 'C', 'D'], 'and no engine ran on a fifth slot');
  assert.deepEqual(released.toSorted(), ['A', 'B', 'C', 'D'], 'each slot is released once at the end');
}

export async function testAnEngineFinishingItsShareTakesTheNextInTheSameProcess(): Promise<void> {
  const units = Array.from({ length: 40 }, (_, at) => SHARE_UNIT(`s${String(at)}`, 30));
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  const rig = reusingEngines();
  const slots = { take: () => Promise.resolve('N'), release: () => undefined };
  const ran = await runShares(slots, units, declared, 2, [], rig.run);
  assert.equal(rig.engines(), 2, 'one engine started for each of the two lanes');
  assert.ok(rig.shares.length >= 8, `and the shares dealt outnumber them: ${String(rig.shares.length)}`);
  assert.equal(ran.length, rig.shares.length, 'every share has a result of its own');
  assert.deepEqual(
    ran.map((one) => one.index),
    Array.from({ length: rig.shares.length }, (_, at) => at),
    'numbered in the order they were dealt',
  );
  assert.deepEqual(
    rig.shares.flatMap((plan) => plan.suites.map((suite) => suite.path)).toSorted(),
    units.map((unit) => unit.suite).toSorted(),
    'and every suite ran once',
  );
}

export async function testAReusedEngineIsHandedItsNextShareBeforeTheLastOneIsRecorded(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-handed-first-'));
  try {
    const shares = join(scratch, 'shares');
    mkdirSync(shares);
    const standIn = [
      "const { existsSync, readFileSync } = require('node:fs');",
      "const { join } = require('node:path');",
      'const shares = process.argv[1];',
      "const waitFor = (name, then) => { const file = join(shares, name); const look = setInterval(() => { if (existsSync(file)) { clearInterval(look); then(readFileSync(file, 'utf8')); } }, 10); };",
      "console.log('gdharness share ended 0 exit 0');",
      "waitFor('next-1.txt', (text) => { console.log('handed ' + text); console.log('gdharness share ended 1 exit 0'); waitFor('next-2.txt', () => process.exit(0)); });",
    ].join('\n');
    const nextOnDisk: boolean[] = [];
    const end = await watchedEngine(
      {
        godotPath: process.execPath,
        projectPath: scratch,
        deadlineSeconds: 120,
        running: new Set(),
        cores: null,
      },
      join(scratch, '0.held'),
      ['-e', standIn, shares],
      scratch,
      join(scratch, 'process.log'),
      60,
      undefined,
      {
        directory: shares,
        ended: ({ number }) =>
          Promise.resolve(
            number === 0
              ? {
                  args: ['the-second-share'],
                  after: () => {
                    nextOnDisk.push(existsSync(join(shares, 'next-1.txt')));
                  },
                }
              : null,
          ),
      },
    );
    const log = readFileSync(join(scratch, 'process.log'), 'utf8');
    assert.equal(end.code, 0, log);
    assert.match(log, /handed the-second-share/, 'the engine was handed its second share');
    assert.deepEqual(
      nextOnDisk,
      [true],
      `what follows a hand-off runs once, with the next share already written: ${log}`,
    );
  } finally {
    sweep(scratch);
  }
}

export async function testTheLastShareEndsTheEngineAndALaneWaitingForASlotStopsWaiting(): Promise<void> {
  const units = Array.from({ length: 4 }, (_, at) => SHARE_UNIT(`s${String(at)}`, 30));
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  const released: string[] = [];
  let stopped = 0;
  const slots = {
    take: (signal?: AbortSignal): Promise<string> =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          stopped += 1;
          reject(new Error('stopped waiting'));
        });
      }),
    release: (lock: string): void => {
      released.push(lock);
    },
  };
  let stoppedAtTheLastShare = -1;
  const rig = reusingEngines(async (_plan, shares) => {
    if (shares === 4) {
      await delay(50);
      stoppedAtTheLastShare = stopped;
    }
  });
  const ran = await Promise.race([
    runShares(slots, units, declared, 3, ['A'], rig.run),
    delay(10_000).then(() => null),
  ]);
  assert.ok(ran !== null, 'the run ends although two lanes never got a slot');
  assert.equal(rig.engines(), 1, 'the one slot held ran every share in one engine');
  assert.equal(ran.length, 4, 'with a result for each share');
  assert.equal(stoppedAtTheLastShare, 2, 'and both waiting lanes stopped waiting while the last share ran');
  assert.deepEqual(released, ['A'], 'the slot goes back once, after the engine exits');
}

export async function testAWindowedEngineIsNotReusedForHeadlessShares(): Promise<void> {
  const units = [
    { ...SHARE_UNIT('win', 30), windowed: true, accessible: true },
    ...Array.from({ length: 6 }, (_, at) => SHARE_UNIT(`h${String(at)}`, 30)),
  ];
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  const rig = reusingEngines();
  const slots = { take: () => Promise.resolve('N'), release: () => undefined };
  const ran = await runShares(slots, units, declared, 1, [], rig.run);
  assert.ok(rig.shares[0]?.windowed === true, 'the windowed share is dealt first');
  assert.equal(rig.engines(), 2, 'the windowed engine ends after it, and one headless engine takes the rest');
  assert.deepEqual(
    rig.shares.map((plan) => plan.windowed),
    [true, ...rig.shares.slice(1).map(() => false)],
    'no headless share ran in the windowed engine',
  );
  assert.ok(ran.length > 2, 'and the headless shares after the first reuse their engine');
}

async function windowedEndingBesideAHeadlessEngine(
  windowedEndsAt: number,
): Promise<{ engines: number; said: string[]; suites: string[] }> {
  const units = [
    { ...SHARE_UNIT('win', 10), windowed: true, accessible: true },
    SHARE_UNIT('h0', 12),
    ...Array.from({ length: 4 }, (_, at) => SHARE_UNIT(`h${String(at + 1)}`, 5)),
  ];
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  let now = 0;
  let engines = 0;
  const suites: string[] = [];
  const said: string[] = [];
  let windowedEnded = (): void => undefined;
  const afterWindowed = new Promise<void>((resolve) => {
    windowedEnded = resolve;
  });
  const slots = { take: () => Promise.resolve('N'), release: () => undefined };
  await runShares<StandInRan>(
    slots,
    units,
    declared,
    2,
    [],
    async (first, index, _lock, reuse) => {
      engines += 1;
      let plan = first;
      let at = index;
      for (;;) {
        suites.push(...plan.suites.map((suite) => suite.path));
        if (plan.windowed) {
          await delay(5);
          now = windowedEndsAt;
        } else {
          await afterWindowed;
          await delay(20);
        }
        const ended: StandInRan = { index: at, printed: { started: null } };
        const next = await reuse?.next(ended);
        if (next === undefined || next === null) {
          if (plan.windowed) {
            windowedEnded();
          }
          return ended;
        }
        reuse?.done(ended);
        plan = next.plan;
        at = next.index;
      }
    },
    1,
    undefined,
    () => now,
    (line) => said.push(line),
    10,
  );
  assert.deepEqual(suites.toSorted(), units.map((unit) => unit.suite).toSorted(), 'every suite ran once');
  return { engines, said, suites };
}

export async function testAWindowedEngineEndingBesideAHeadlessOneAboutToFinishLeavesItTheRest(): Promise<void> {
  const { engines, said } = await windowedEndingBesideAHeadlessEngine(15);
  assert.equal(
    engines,
    2,
    'the headless engine due within a start takes the rest, and no engine is started for it',
  );
  assert.deepEqual(said, [], 'and the windowed engine that ran out of its own kind is not called replaced');
}

export async function testAWindowedEngineEndingBesideABusyHeadlessOneStartsAnotherForTheRest(): Promise<void> {
  const { engines, said } = await windowedEndingBesideAHeadlessEngine(1);
  assert.equal(
    engines,
    3,
    'the headless engine is busy for longer than a start, so a fresh one takes a share',
  );
  assert.deepEqual(said, [], 'and the windowed engine that ran out of its own kind is not called replaced');
}

const OLD_RULE_MAKESPAN = 66;

interface LaneRun {
  readonly headlessInWindowedLane: number;
  readonly makespan: number;
}

async function aGameShapedRun(waiting: number, clockAfterWindowed: number): Promise<LaneRun> {
  const units = [
    { ...SHARE_UNIT('win', 5), windowed: true, accessible: true },
    ...Array.from({ length: waiting }, (_, at) => SHARE_UNIT(`h${String(at)}`, 4)),
  ];
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  const laneTime = [0, 0, 0, 0];
  let now = 0;
  let headlessInWindowedLane = 0;
  const started = (plan: EnginePlan): void => {
    headlessInWindowedLane += plan.lane === 0 && !plan.windowed ? 1 : 0;
    laneTime[plan.lane] = (laneTime[plan.lane] ?? 0) + 10;
  };
  const slots = { take: () => Promise.resolve('N'), release: () => undefined };
  await runShares<StandInRan>(
    slots,
    units,
    declared,
    4,
    [],
    async (first, index, _lock, reuse) => {
      let plan = first;
      let at = index;
      started(plan);
      for (;;) {
        laneTime[plan.lane] = (laneTime[plan.lane] ?? 0) + plan.cost;
        await delay(plan.windowed ? 1 : 10);
        if (plan.windowed) {
          now = clockAfterWindowed;
        }
        const ended: StandInRan = { index: at, printed: { started: null } };
        const next = await reuse?.next(ended);
        if (next === undefined || next === null) {
          return ended;
        }
        reuse?.done(ended);
        plan = next.plan;
        at = next.index;
      }
    },
    1,
    undefined,
    () => now,
    () => undefined,
    10,
  );
  return { headlessInWindowedLane, makespan: Math.max(...laneTime) };
}

export async function testAWindowedLaneStartsAHeadlessEngineWhenMuchWorkWaits(): Promise<void> {
  const run = await aGameShapedRun(40, 8);
  assert.equal(run.headlessInWindowedLane, 1, 'the lane whose windowed engine ended starts a headless one');
  assert.ok(
    run.makespan < OLD_RULE_MAKESPAN,
    `and the run ends sooner than when the lane leaves: ${String(run.makespan)}`,
  );
}

export async function testAWindowedLaneLeavesLittleWorkToALiveEngineDueSoon(): Promise<void> {
  const run = await aGameShapedRun(2, 8);
  assert.equal(run.headlessInWindowedLane, 0, 'a start costs more than waiting for the live engine');
}

export async function testAnOverdueLiveEngineIsNotDueSoon(): Promise<void> {
  const run = await aGameShapedRun(40, 1000);
  assert.equal(run.headlessInWindowedLane, 1, 'the lane starts an engine for the waiting work');
}

export async function testAnEngineOlderThanTheLimitIsHandedNoMoreShares(): Promise<void> {
  const units = Array.from({ length: 12 }, (_, at) => SHARE_UNIT(`s${String(at)}`, 30));
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  let now = 0;
  const rig = reusingEngines(async () => {
    now += 3;
    await delay(1);
  });
  let taken = 0;
  const slots = {
    take: () => {
      taken += 1;
      return Promise.resolve('N');
    },
    release: () => undefined,
  };
  await runShares(slots, units, declared, 1, [], rig.run, 1, 5, () => now);
  assert.ok(
    rig.engines() >= Math.ceil(rig.shares.length / 2),
    'no engine took a third share, past 5 s of age',
  );
  assert.ok(rig.engines() > 1, 'so a fresh engine ran the rest');
  assert.equal(taken, 1, 'on the one slot the lane held');
  assert.deepEqual(
    rig.shares.flatMap((plan) => plan.suites.map((suite) => suite.path)).toSorted(),
    units.map((unit) => unit.suite).toSorted(),
    'and every suite ran once',
  );
}

export async function testAnEngineYoungerThanTheLimitIsStillHandedTheNextShare(): Promise<void> {
  const units = Array.from({ length: 12 }, (_, at) => SHARE_UNIT(`s${String(at)}`, 30));
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  let now = 0;
  const rig = reusingEngines(async () => {
    now += 3;
    await delay(1);
  });
  const slots = { take: () => Promise.resolve('N'), release: () => undefined };
  await runShares(slots, units, declared, 1, [], rig.run, 1, 100_000, () => now);
  assert.equal(rig.engines(), 1, 'one engine took every share');
  assert.ok(rig.shares.length > 2, 'and there were several');
}

export async function testAWindowedEngineOlderThanTheLimitIsReplacedByOneOfItsKind(): Promise<void> {
  const units = Array.from({ length: 8 }, (_, at) => ({
    ...SHARE_UNIT(`w${String(at)}`, 30),
    windowed: true,
    accessible: true,
  }));
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  let now = 0;
  let running = 0;
  let most = 0;
  const rig = reusingEngines(async () => {
    now += 3;
    await delay(1);
  });
  const slots = { take: () => Promise.resolve('N'), release: () => undefined };
  await runShares(
    slots,
    units,
    declared,
    3,
    [],
    async (plan, index, lock, reuse) => {
      running += 1;
      most = Math.max(most, running);
      try {
        return await rig.run(plan, index, lock, reuse);
      } finally {
        running -= 1;
      }
    },
    2,
    5,
    () => now,
  );
  assert.ok(rig.engines() > 2, 'engines were replaced as they aged');
  assert.ok(most <= 2, `no more than two windowed engines ran at once: ${String(most)}`);
  assert.ok(
    rig.shares.every((plan) => plan.windowed && plan.accessible),
    'each replacement is a windowed accessible engine',
  );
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

export function testTheCompileTimeOfAReusedShareIsReadFromTheRunnersLine(): void {
  const printed = readRun('gdharness timing: reused engine, compiled together 450 ms\n');
  assert.equal(printed.reusedCompiledSeconds, 0.45, 'read in seconds');
  assert.equal(printed.started, null, 'and not taken for the start of an engine');
  assert.equal(readRun('').reusedCompiledSeconds, null, 'a share without the line has none');
}

const STRAY_REPORT =
  '\tvar args: PackedStringArray = OS.get_cmdline_args()\n' +
  '\tvar at: int = args.find("-rd")\n' +
  '\tvar dir: String = ProjectSettings.globalize_path(args[at + 1])\n' +
  '\tDirAccess.make_dir_recursive_absolute(dir)\n' +
  '\tvar file: FileAccess = FileAccess.open(dir.path_join("stray.html"), FileAccess.WRITE)\n' +
  '\tfile.store_string("x")\n' +
  '\tfile.close()\n';

export function testAStrayReportFailsOnlyTheShareOfAReusedEngineThatWroteIt(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    { a: sharedEngineSuite(STRAY_REPORT), b: sharedEngineSuite(''), c: sharedEngineSuite('') },
    1,
  );
  try {
    assert.notEqual(run.status, 0, run.said);
    assert.deepEqual(
      run.result.engines.map((engine) => engine.passed),
      [false, true, true],
      'only the share that wrote the report fails',
    );
  } finally {
    run.cleanup();
  }
}

export function testAReportRewrittenUnderTheSameNameFailsTheShareThatRewroteIt(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    { a: sharedEngineSuite(STRAY_REPORT), b: sharedEngineSuite(STRAY_REPORT), c: sharedEngineSuite('') },
    1,
  );
  try {
    assert.notEqual(run.status, 0, run.said);
    assert.deepEqual(
      run.result.engines.map((engine) => engine.passed),
      [false, false, true],
      'each share that wrote the report fails, the one that wrote none passes',
    );
  } finally {
    run.cleanup();
  }
}

const LOADS_NOTHING_MORE =
  '\t# Holds every file handle the engine can open past the suite, as a cache a game keeps may.\n' +
  '\tvar held: Array[FileAccess] = []\n' +
  '\tvar own: String = (get_script() as Script).resource_path\n' +
  '\twhile held.size() < 200000:\n' +
  '\t\tvar handle: FileAccess = FileAccess.open(own, FileAccess.READ)\n' +
  '\t\tif handle == null:\n' +
  '\t\t\tbreak\n' +
  '\t\theld.append(handle)\n' +
  '\tEngine.set_meta("held_files", held)\n' +
  '\n';

export function testASharedEngineThatFindsNoCasesHandsItsShareToAFreshEngine(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    { a: sharedEngineSuite(LOADS_NOTHING_MORE), b: sharedEngineSuite(''), c: sharedEngineSuite('') },
    1,
  );
  try {
    assert.deepEqual(
      run.result.engines.map((engine) => engine.passed),
      [false, true, true],
      `the share that broke its engine fails, and both after it ran and passed: ${run.said}`,
    );
    assert.ok(!run.said.includes('never started'), run.said);
    assert.match(run.said, /ran again in a fresh engine/, 'and the run says why it started another');
  } finally {
    run.cleanup();
  }
}

function sharedEngineSuite(body: string): string {
  return `extends GdUnitTestSuite\n\nfunc test_it() -> void:\n${body}\tassert_bool(true).is_true()\n`;
}

function sharedEngineRun(
  engines: { godotPath: string; gdunit: string },
  suites: Readonly<Record<string, string>>,
  slotCount: number,
  extra: readonly string[] = [],
): { said: string; status: number | null; result: RunResult; cleanup: () => void } {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-shared-engine-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-shared-engine-slots-'));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\nconfig/name="SharedEngine"\n',
    ...Object.fromEntries(Object.entries(suites).map(([name, body]) => [`tests/${name}_test.gd`, body])),
  });
  cpSync(engines.gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
  const times = join(project, 'gate', 'suite-times.json');
  const resultFile = join(project, 'gate', 'result.json');
  mkdirSync(dirname(times), { recursive: true });
  writeFileSync(
    times,
    JSON.stringify(
      Object.fromEntries(
        Object.keys(suites).map((name) => [
          `res://tests/${name}_test.gd`,
          { seconds: 40, cases: { test_it: 40 }, peak: 0.25 * 1024 ** 3 },
        ]),
      ),
    ),
  );
  const ran = spawnSyncHidden(
    process.execPath,
    [
      'build/cli.js',
      'test',
      project,
      '--slots',
      slots,
      '--times',
      times,
      '--result',
      resultFile,
      '--engines',
      '2',
      '--slot-count',
      String(slotCount),
      ...extra,
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, GODOT_PATH: engines.godotPath },
      timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
    },
  );
  const said = `${ran.stdout}${ran.stderr}`;
  const cleanup = (): void => {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
  };
  if (/^Memory had room for /m.test(said)) {
    cleanup();
    assert.fail(`the machine had too little memory free for the run these cases need: ${said}`);
  }
  return { said, status: ran.status, result: readRunResult(resultFile), cleanup };
}

export function testARunDealtSharesOverOneSlotStartsOneEngineForThem(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    { a: sharedEngineSuite(''), b: sharedEngineSuite(''), c: sharedEngineSuite('') },
    1,
  );
  try {
    assert.equal(run.status, 0, run.said);
    assert.deepEqual(
      run.result.engines.map((engine) => engine.suites),
      [['res://tests/a_test.gd'], ['res://tests/b_test.gd'], ['res://tests/c_test.gd']],
      `three shares, a suite each: ${run.said}`,
    );
    assert.match(
      run.said,
      /^Before its first suite the engine spent /m,
      `and one engine was started for them: ${run.said}`,
    );
  } finally {
    run.cleanup();
  }
}

export function testAShareInAReusedEngineHasNoStartTime(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(engines, { a: sharedEngineSuite(''), b: sharedEngineSuite('') }, 1);
  try {
    assert.equal(run.status, 0, run.said);
    const starts = run.result.engines.map((engine) => engine.startSeconds);
    assert.ok(
      (starts[0] ?? 0) > 0 && starts[1] === null,
      `the first share has the start its engine took, and the share after it none rather than 0: ${JSON.stringify(starts)}`,
    );
    const compiled = run.result.engines.map((engine) => engine.compiledSeconds);
    assert.ok(
      compiled.every((seconds) => seconds !== null),
      `and each share has the time its suites compiled together, the reused one from the runner's own line: ${JSON.stringify(compiled)}`,
    );
  } finally {
    run.cleanup();
  }
}

export function testACrashInAReusedEngineFailsOnlyItsShareAndTheLaneGoesOn(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    {
      a: sharedEngineSuite(''),
      b: sharedEngineSuite('\tOS.crash("deliberate")\n'),
      c: sharedEngineSuite(''),
    },
    1,
  );
  try {
    assert.equal(run.status, 1, run.said);
    assert.deepEqual(
      run.result.engines.map((engine) => [engine.suites[0], engine.passed]),
      [
        ['res://tests/a_test.gd', true],
        ['res://tests/b_test.gd', false],
        ['res://tests/c_test.gd', true],
      ],
      `only the share that crashed failed: ${run.said}`,
    );
    assert.deepEqual(
      run.result.engines.map((engine) => engine.startSeconds === null),
      [false, true, false],
      `the share after the crash started an engine of its own: ${JSON.stringify(run.result.engines)}`,
    );
  } finally {
    run.cleanup();
  }
}

export function testAnOutOfMemoryShareInAReusedEngineIsNotRunAgain(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const starving =
    '\tawait get_tree().create_timer(1.5).timeout\n\tprinterr("ERROR: Parameter \\"mem\\" is null.\\n   at: alloc_static (core/os/memory.cpp:75)")\n\tassert_int(1).is_equal(2)\n';
  const waiting = '\tawait get_tree().create_timer(1.5).timeout\n';
  const run = sharedEngineRun(
    engines,
    { a: sharedEngineSuite(waiting), b: sharedEngineSuite(starving), c: sharedEngineSuite(waiting) },
    1,
  );
  try {
    assert.equal(run.status, 1, run.said);
    const logs = run.result.logs ?? '';
    assert.deepEqual(
      ['engine-0-again', 'engine-1-again', 'engine-2-again'].map((name) => existsSync(join(logs, name))),
      [false, false, false],
      `no share ran again: ${logs}`,
    );
  } finally {
    run.cleanup();
  }
}

const STARVING_IN_BEFORE =
  'extends GdUnitTestSuite\n\nfunc before() -> void:\n\tprinterr("ERROR: Parameter \\"mem\\" is null.\\n   at: alloc_static (core/os/memory.cpp:75)")\n\nfunc test_it() -> void:\n\tawait get_tree().create_timer(1.5).timeout\n\tassert_bool(true).is_true()\n';

function enginesRunning(result: RunResult, path: string): boolean[] {
  return result.engines.filter((engine) => engine.suites.includes(path)).map((engine) => engine.passed);
}

function anyRunAgain(logs: string): boolean {
  return existsSync(logs) && readdirSync(logs).some((name) => name.endsWith('-again'));
}

export function testAStarvedEngineWithNoFailedCaseIsNotRunAgain(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    { a: STARVING_IN_BEFORE, b: sharedEngineSuite('\tawait get_tree().create_timer(1.5).timeout\n') },
    2,
  );
  try {
    assert.equal(run.status, 1, run.said);
    assert.equal(run.result.passed, false, run.said);
    assert.deepEqual(enginesRunning(run.result, 'res://tests/a_test.gd'), [false], run.said);
    assert.deepEqual(enginesRunning(run.result, 'res://tests/b_test.gd'), [true], run.said);
    assert.ok(
      run.result.problems.some((problem) => problem.includes('the engine ran out of memory')),
      run.result.problems.join('\n'),
    );
    assert.doesNotMatch(run.said, /runs? again/, run.said);
    assert.equal(anyRunAgain(run.result.logs ?? ''), false, `no engine ran again: ${run.said}`);
  } finally {
    run.cleanup();
  }
}

export function testAStarvedEngineBesideARealFailureLeavesBothNamed(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const failing =
    'extends GdUnitTestSuite\n\nfunc test_it() -> void:\n\tawait get_tree().create_timer(1.5).timeout\n\tassert_int(1).is_equal(2)\n';
  const run = sharedEngineRun(engines, { a: STARVING_IN_BEFORE, b: failing }, 2);
  try {
    assert.equal(run.status, 1, run.said);
    assert.deepEqual(enginesRunning(run.result, 'res://tests/a_test.gd'), [false], run.said);
    assert.deepEqual(enginesRunning(run.result, 'res://tests/b_test.gd'), [false], run.said);
    const { problems } = run.result;
    assert.ok(
      problems.some((problem) => problem.includes('the engine ran out of memory')),
      problems.join('\n'),
    );
    assert.ok(
      problems.some((problem) => problem.includes('res://tests/b_test.gd > test_it failed')),
      problems.join('\n'),
    );
    assert.equal(anyRunAgain(run.result.logs ?? ''), false, `no engine ran again: ${run.said}`);
  } finally {
    run.cleanup();
  }
}

export function testAFailedEngineBesideAStarvedOneIsNotRunToPassOnASecondTry(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const failsFirst =
    'extends GdUnitTestSuite\n\nfunc test_it() -> void:\n\tvar marker := ProjectSettings.globalize_path("res://") + "first-run.txt"\n\tvar seen := FileAccess.file_exists(marker)\n\tvar file := FileAccess.open(marker, FileAccess.READ_WRITE if seen else FileAccess.WRITE)\n\tfile.seek_end()\n\tfile.store_line("ran")\n\tfile.close()\n\tawait get_tree().create_timer(1.5).timeout\n\tassert_bool(seen).is_true()\n';
  const run = sharedEngineRun(engines, { a: STARVING_IN_BEFORE, b: failsFirst }, 2);
  try {
    assert.equal(run.status, 1, run.said);
    assert.equal(run.result.passed, false, run.said);
    assert.deepEqual(enginesRunning(run.result, 'res://tests/a_test.gd'), [false], run.said);
    assert.deepEqual(enginesRunning(run.result, 'res://tests/b_test.gd'), [false], run.said);
    const { problems } = run.result;
    assert.ok(
      problems.some((problem) => problem.includes('res://tests/b_test.gd > test_it failed')),
      problems.join('\n'),
    );
    assert.ok(
      problems.some((problem) => problem.includes('the engine ran out of memory')),
      problems.join('\n'),
    );
    assert.equal(anyRunAgain(run.result.logs ?? ''), false, `no engine ran again: ${run.said}`);
  } finally {
    run.cleanup();
  }
}

export function testAHungShareInAReusedEngineIsEndedByTheDeadlineOfItsOwn(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    {
      a: sharedEngineSuite('\tawait get_tree().create_timer(8.0).timeout\n'),
      b: sharedEngineSuite('\tawait get_tree().create_timer(60.0).timeout\n'),
    },
    1,
    ['--deadline', '12'],
  );
  try {
    assert.equal(run.status, 1, run.said);
    const passed = run.result.engines.map((engine) => engine.passed);
    assert.deepEqual(passed, [true, false], `the hung share failed, the one before it passed: ${run.said}`);
    assert.match(run.said, /the engine ran past the 12 s deadline/, run.said);
    const seconds = run.result.engines.map((engine) => engine.seconds);
    assert.ok(
      (seconds[1] ?? 0) >= 10,
      `after the 12 s of its own, not the 12 s of the engine: ${JSON.stringify(seconds)}`,
    );
  } finally {
    run.cleanup();
  }
}

export function testARunNotDealtInSharesStartsEveryEngineForItsOwnPart(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    { a: sharedEngineSuite(''), b: sharedEngineSuite('\tassert_int(1).is_equal(2)\n') },
    2,
    ['--engines', '1'],
  );
  try {
    assert.equal(run.status, 1, run.said);
    assert.doesNotMatch(run.said, /a share at a time/, run.said);
    const logs = run.result.engines.map((engine) => engine.log ?? '');
    assert.equal(logs.length, 1, 'one engine ran');
    for (const log of logs) {
      assert.equal(basename(log), 'engine.log', 'each wrote the log it always has');
      assert.equal(existsSync(join(dirname(log), 'process.log')), false, 'and none was handed shares');
      assert.equal(existsSync(join(dirname(log), 'shares')), false);
    }
    assert.ok(
      run.result.engines.every((engine) => engine.startSeconds !== null),
      'every engine has its start',
    );
  } finally {
    run.cleanup();
  }
}

export function testEachEnginesFolderNamesItsLaneAndPid(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('lane file regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-lanes-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-lane-slots-'));
  try {
    const failing = (name: string): string =>
      `extends GdUnitTestSuite\n\nfunc test_${name}() -> void:\n\tassert_int(1).is_equal(2)\n`;
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\nconfig/name="LaneFiles"\n',
      'tests/a_test.gd': failing('a'),
      'tests/b_test.gd': failing('b'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const times = join(project, 'times.json');
    writeFileSync(
      times,
      JSON.stringify(
        Object.fromEntries(
          ['a', 'b'].map((name) => [
            `res://tests/${name}_test.gd`,
            { seconds: 100, cases: { [`test_${name}`]: 100 }, peak: 1 },
          ]),
        ),
      ),
    );
    spawnSyncHidden(
      process.execPath,
      [
        'build/cli.js',
        'test',
        project,
        '--slots',
        slots,
        '--engines',
        '2',
        '--slot-count',
        '4',
        '--times',
        times,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, GODOT_PATH: godotPath },
        timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      },
    );
    const runs = join(project, '.godot', 'gdharness', 'test-runs');
    const run = readdirSync(runs).toSorted().at(-1) ?? '';
    const engines = readdirSync(join(runs, run)).filter((name) => /^engine-\d+$/.test(name));
    const lanes = engines.map((name) => laneFileOf(join(runs, run, name)));
    assert.equal(engines.length, 2, `two engines ran: ${engines.join(' ')}`);
    assert.deepEqual(
      lanes.map((lane) => lane?.lane ?? -1).toSorted((a, b) => a - b),
      [0, 1],
      `each engine's folder names its own lane: ${JSON.stringify(lanes)}`,
    );
    const pids = lanes.map((lane) => lane?.pid);
    assert.ok(
      pids.every((pid) => typeof pid === 'number' && pid > 0) && pids[0] !== pids[1],
      `and an engine pid of its own: ${JSON.stringify(lanes)}`,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
  }
}

export function testEveryShareAnEngineIsHandedNamesItsLaneAndPid(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('handed share lane regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-handed-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-handed-slots-'));
  try {
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    const failing = (name: string): string =>
      `extends GdUnitTestSuite\n\nfunc test_${name}() -> void:\n\tassert_int(1).is_equal(2)\n`;
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\nconfig/name="HandedShares"\n',
      ...Object.fromEntries(names.map((name) => [`tests/${name}_test.gd`, failing(name)])),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const times = join(project, 'times.json');
    writeFileSync(
      times,
      JSON.stringify(
        Object.fromEntries(
          names.map((name) => [
            `res://tests/${name}_test.gd`,
            { seconds: 100, cases: { [`test_${name}`]: 100 }, peak: 1 },
          ]),
        ),
      ),
    );
    const ran = spawnSyncHidden(
      process.execPath,
      [
        'build/cli.js',
        'test',
        project,
        '--slots',
        slots,
        '--engines',
        '2',
        '--slot-count',
        '1',
        '--times',
        times,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, GODOT_PATH: godotPath },
        timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      },
    );
    const runs = join(project, '.godot', 'gdharness', 'test-runs');
    const run = readdirSync(runs).toSorted().at(-1) ?? '';
    const shares = readdirSync(join(runs, run)).filter((name) => /^engine-\d+$/.test(name));
    const named = shares.map((name) => laneFileOf(join(runs, run, name)));
    assert.ok(shares.length >= 3, `the suites were dealt as shares: ${shares.join(' ')}\n${ran.stdout}`);
    assert.ok(
      named.every((lane) => lane !== null),
      `every share's folder names a lane and an engine: ${JSON.stringify(named)}`,
    );
    const engines = new Set(named.map((lane) => lane.pid));
    assert.ok(
      engines.size < shares.length,
      `an engine ran more than one share: ${JSON.stringify(named)}\n${ran.stdout}`,
    );
    for (const pid of engines) {
      const ofEngine: number[] = named.flatMap((share) => (share.pid === pid ? [share.lane] : []));
      assert.equal(
        new Set(ofEngine).size,
        1,
        `the shares of engine ${String(pid)} name one lane: ${JSON.stringify(named)}`,
      );
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
  }
}

export function testAHandedShareKeepsItsEnginesLane(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lane-share-'));
  try {
    const first = join(root, 'run', 'engine-0');
    const share = join(root, 'run', 'engine-3');
    mkdirSync(first, { recursive: true });
    mkdirSync(share, { recursive: true });
    writeLaneFile(first, 1, 4242);
    assert.deepEqual(laneFileOf(first), { lane: 1, pid: 4242 }, 'the lane and pid are written');
    assert.equal(existsSync(join(first, 'lane.json.tmp')), false, 'by a rename, leaving no temporary file');
    carryLaneFile(first, share);
    assert.deepEqual(
      laneFileOf(share),
      { lane: 1, pid: 4242 },
      "the share's folder names the same lane and engine",
    );
    writeFileSync(join(share, 'engine.log'), 'x\n');
    new RunLogs(join(root, 'run'), join(root, 'kept')).keepOnly(new Set([join(share, 'engine.log')]));
    assert.deepEqual(
      laneFileOf(join(root, 'kept', 'engine-3')),
      { lane: 1, pid: 4242 },
      'and a log kept beside the main checkout has it too',
    );
    assert.deepEqual(laneFileOf(join(root, 'run', 'engine-3')), { lane: 1, pid: 4242 }, 'and in the run');
    assert.equal(laneFileOf(first), null, 'while a folder whose log was not kept is gone');
  } finally {
    sweep(root);
  }
}

export async function testInTurnsNamesEachItemsLane(): Promise<void> {
  const seen: number[] = [];
  await inTurns([0, 1, 2, 3], 2, async (_item, _index, lane) => {
    seen.push(lane);
    await delay(20);
  });
  assert.deepEqual(
    seen.toSorted((a, b) => a - b),
    [0, 0, 1, 1],
    'two lanes took two items each',
  );
}

export function testATestRunDealsByAndRecordsIntoTheTimesItIsGiven(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('times file regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-times-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-slots-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\nconfig/name="TimesNamed"\n',
      'tests/ok_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_one() -> void:\n\tassert_int(1).is_equal(1)\n\n\nfunc test_two() -> void:\n\tawait get_tree().process_frame\n\tassert_int(2).is_equal(2)\n',
      'tests/other_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_other() -> void:\n\tassert_int(3).is_equal(3)\n',
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const test = (...args: string[]): { said: string; status: number | null } => {
      const ran = spawnSyncHidden(
        process.execPath,
        ['build/cli.js', 'test', project, '--slots', slots, ...args],
        {
          encoding: 'utf8',
          env: { ...process.env, GODOT_PATH: godotPath },
          timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
        },
      );
      return { said: `${ran.stdout}${ran.stderr}`, status: ran.status };
    };
    const own = join(project, '.godot', 'gdharness', 'suite-times.json');
    const gateTimes = join(project, 'gate', 'suite-times.json');
    const first = test('--times', gateTimes);
    assert.equal(first.status, 0, first.said);
    const recorded = readTimes(gateTimes);
    assert.deepEqual(
      Object.keys(recorded['res://tests/ok_test.gd']?.cases ?? {}).toSorted(),
      ['test_one', 'test_two'],
      `what the run took, recorded into the file named: ${JSON.stringify(recorded)}`,
    );
    assert.equal(existsSync(own), false, "and nothing into the project's own");

    writeFileSync(own, '{}\n');
    writeFileSync(
      gateTimes,
      JSON.stringify({
        ...recorded,
        'res://tests/ok_test.gd': { seconds: 30, cases: { test_one: 15, test_two: 15 } },
      }),
    );
    const byGateTimes = test('--engines', '2', '--times', gateTimes);
    assert.equal(byGateTimes.status, 0, byGateTimes.said);
    assert.match(
      byGateTimes.said,
      /^Dealt out case by case, since it took more than an engine's share of this run \(\d+ s\) last time: res:\/\/tests\/ok_test\.gd\.$/m,
      `dealt by the times in the file named, the project's own being empty: ${byGateTimes.said}`,
    );
    assert.equal(readFileSync(own, 'utf8'), '{}\n', "the project's own left as it was");
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
  }
}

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

interface PacedRan extends StandInRan {
  readonly plan: EnginePlan;
  readonly printed: StandInRan['printed'] & Pick<RunPrinted, 'suites'>;
}

async function pacedLane(
  paces: (share: number) => number | null,
  timed = true,
): Promise<{ engines: number; said: string[]; shares: number }> {
  const units = Array.from({ length: 12 }, (_, at) => ({ ...SHARE_UNIT(`s${String(at)}`, 30), timed }));
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  let now = 0;
  let shares = 0;
  const said: string[] = [];
  const slots = { take: () => Promise.resolve('N'), release: () => undefined };
  const ranOf = (plan: EnginePlan, index: number, first: boolean, pace: number | null): PacedRan => ({
    index,
    plan,
    printed: {
      started: first ? { seconds: 10 } : null,
      suites: new Map(
        plan.suites.map((suite) => [
          suite.path,
          {
            path: suite.path,
            cases: [],
            printedClosing: true,
            setUp: null,
            closed:
              pace === null ? null : { verdict: 'PASSED', seconds: (pace * plan.cost) / plan.suites.length },
          },
        ]),
      ),
    },
  });
  let engines = 0;
  await runShares<PacedRan>(
    slots,
    units,
    declared,
    1,
    [],
    async (first, index, _lock, reuse) => {
      engines += 1;
      let plan: EnginePlan = first;
      let at = index;
      let isFirst = true;
      for (;;) {
        shares += 1;
        now += 10;
        await delay(1);
        const ended = ranOf(plan, at, isFirst, paces(shares));
        const next = await reuse?.next(ended);
        if (next === undefined || next === null) {
          return ended;
        }
        reuse?.done(ended);
        isFirst = false;
        plan = next.plan;
        at = next.index;
      }
    },
    1,
    15,
    () => now,
    (line) => said.push(line),
  );
  return { engines, said, shares };
}

export async function testAnOldEngineKeepingItsPaceIsHandedTheNextShare(): Promise<void> {
  const { engines, said } = await pacedLane(() => 1);
  assert.equal(engines, 1, 'one engine took every share');
  assert.deepEqual(said, [], 'and nothing was said');
}

export async function testAnOldEngineThatSlowedIsReplacedNamingThePace(): Promise<void> {
  const { engines, said } = await pacedLane((share) => (share >= 3 ? 1.5 : 1));
  assert.ok(engines > 1, 'a fresh engine took over');
  assert.ok(
    said.some((line) =>
      /^engine \d+ replaced: it is older than 15 s and ran its last share at 1\.5 times its best pace$/.test(
        line,
      ),
    ),
    `the line names the measure: ${JSON.stringify(said)}`,
  );
}

export async function testAnOldEngineWithNoMeasurablePaceIsReplaced(): Promise<void> {
  const unrecorded = await pacedLane(() => 1, false);
  assert.ok(unrecorded.engines > 1, 'with no recorded times it is replaced');
  assert.ok(
    unrecorded.said.every((line) => /^engine \d+ replaced: it is older than 15 s$/.test(line)),
    JSON.stringify(unrecorded.said),
  );
  const unread = await pacedLane(() => null);
  assert.ok(unread.engines > 1, 'with no suite seconds printed it is replaced');
  const single = await pacedLane((share) => (share === 1 ? 1 : null));
  assert.ok(single.engines > 1, 'with one measured share it is replaced');
}

export async function testAnEngineReplacedForItsAgeSaysWhy(): Promise<void> {
  const units = Array.from({ length: 12 }, (_, at) => SHARE_UNIT(`s${String(at)}`, 30));
  const declared = new Map(units.map((unit) => [unit.suite, ['test_one']]));
  let now = 0;
  const rig = reusingEngines(async () => {
    now += 3;
    await delay(1);
  });
  const slots = { take: () => Promise.resolve('N'), release: () => undefined };
  const said: string[] = [];
  await runShares(
    slots,
    units,
    declared,
    1,
    [],
    rig.run,
    1,
    5,
    () => now,
    (line) => said.push(line),
  );
  assert.ok(said.length > 0, 'a replacement is logged');
  assert.ok(
    said.every((line) => /^engine \d+ replaced: it is older than 5 s$/.test(line)),
    `each names its engine and reason: ${JSON.stringify(said)}`,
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
