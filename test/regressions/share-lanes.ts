import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchedEngine } from '../../src/engine-launch.js';
import { FirstCheck } from '../../src/suite-compile.js';
import { takenLanes } from '../../src/suite-deal.js';
import type { EnginePlan } from '../../src/suite-engine-plans.js';
import { runShares } from '../../src/suite-shares.js';
import { reusingEngines, SHARE_UNIT, type StandInRan } from '../support/regression/shares.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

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
