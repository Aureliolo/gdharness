import assert from 'node:assert/strict';
import type { RunPrinted } from '../../src/run-printed.js';
import type { EnginePlan } from '../../src/suite-engine-plans.js';
import { runShares } from '../../src/suite-shares.js';
import { reusingEngines, SHARE_UNIT, type StandInRan } from '../support/regression/shares.js';
import { delay } from '../support/regression/waiting.js';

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
