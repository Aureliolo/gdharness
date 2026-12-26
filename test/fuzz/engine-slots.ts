import { jest } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { EngineSlots } from '../../src/engine-slots.js';
import { tryOsLock } from '../../src/os-lock.js';
import type { DeclaredSuite } from '../../src/project-scripts.js';
import { runShares } from '../../src/suite-shares.js';
import type { SuiteTimes } from '../../src/suite-times.js';
import { type CasesBySuite, unitsOf } from '../../src/suite-units.js';
import { sweep } from '../support/sweep.js';

const IDLE_STEPS_BEFORE_HUNG = 100;

class StandInSlots {
  private free: number;
  private readonly waiting: Array<() => void> = [];

  constructor(count: number) {
    this.free = count;
  }

  get freeCount(): number {
    return this.free;
  }

  takeNow(): string | null {
    if (this.free === 0) {
      return null;
    }
    this.free -= 1;
    return 'lock';
  }

  async take(signal?: AbortSignal): Promise<string> {
    for (;;) {
      signal?.throwIfAborted();
      const lock = this.takeNow();
      if (lock !== null) {
        return lock;
      }
      await new Promise<void>((woken, refused) => {
        this.waiting.push(woken);
        signal?.addEventListener(
          'abort',
          () => {
            refused(new Error('the wait for a slot was ended'));
          },
          { once: true },
        );
      });
    }
  }

  release(_lock: string): void {
    this.free += 1;
    this.waiting.shift()?.();
  }
}

interface RunSetup {
  readonly slotCount: number;
  readonly outsideHolds: boolean;
  readonly lanes: number;
  readonly suites: number;
}

interface Ran {
  readonly index: number;
  readonly suites: readonly string[];
}

interface StartedRun {
  readonly slots: StandInSlots;
  readonly settled: () => boolean;
  readonly ran: () => Ran[] | undefined;
}

function suitesOf(count: number): {
  units: ReturnType<typeof unitsOf>;
  declared: CasesBySuite;
  times: SuiteTimes;
} {
  const paths = Array.from({ length: count }, (_, at) => `res://suite_${String(at)}.gd`);
  const suites: DeclaredSuite[] = paths.map((path) => ({
    path,
    cases: ['test_one'],
    windowed: false,
    headless: false,
    together: false,
    accessible: false,
  }));
  const times: SuiteTimes = Object.fromEntries(
    paths.map((path) => [path, { seconds: 40, cases: { test_one: 40 } }]),
  );
  return {
    units: unitsOf(suites, times),
    declared: new Map(paths.map((path) => [path, ['test_one']])),
    times,
  };
}

function takeFreeSlots(slots: StandInSlots, count: number): string[] {
  const taken: string[] = [];
  while (taken.length < count) {
    const lock = slots.takeNow();
    if (lock === null) {
      break;
    }
    taken.push(lock);
  }
  return taken;
}

function startRun(s: fc.Scheduler, setup: RunSetup, peak: { engines: number }): StartedRun {
  const slots = new StandInSlots(setup.slotCount);
  if (setup.outsideHolds && setup.slotCount > 1) {
    slots.takeNow();
    void s.schedule(Promise.resolve(), 'outside run ends').then(() => {
      slots.release('outside');
    });
  }
  const going = new Set<number>();
  const taken = takeFreeSlots(slots, setup.lanes);
  const { units, declared } = suitesOf(setup.suites);
  const run = (
    plan: { readonly suites: ReadonlyArray<{ readonly path: string }> },
    index: number,
  ): Promise<Ran> => {
    const suites = plan.suites.map((suite) => suite.path);
    going.add(index);
    peak.engines = Math.max(peak.engines, going.size);
    assert.ok(
      going.size <= setup.lanes,
      `${String(going.size)} engines going on ${String(setup.lanes)} lanes`,
    );
    return s.schedule(Promise.resolve({ index, suites }), `engine ${String(index)} ends`).finally(() => {
      going.delete(index);
    });
  };
  let result: Ran[] | undefined;
  let settled = false;
  void runShares(slots, units, declared, setup.lanes, taken, run)
    .then(
      (ran) => {
        result = ran;
      },
      () => undefined,
    )
    .finally(() => {
      settled = true;
    });
  return { slots, settled: () => settled, ran: () => result };
}

function advanceToNextTimer(): void {
  if (jest.getTimerCount() > 0) {
    jest.advanceTimersToNextTimer();
  }
}

async function stepUntilEnded(s: fc.Scheduler, started: StartedRun): Promise<boolean> {
  let idle = 0;
  while (!started.settled() && idle < IDLE_STEPS_BEFORE_HUNG) {
    advanceToNextTimer();
    await Promise.resolve();
    if (s.count() > 0) {
      idle = 0;
      await s.waitNext(1);
    } else {
      idle += 1;
    }
  }
  return started.settled();
}

export async function noOrderOfSlotWaitsHangsARun(): Promise<void> {
  const peak = { engines: 0 };
  jest.useFakeTimers();
  try {
    await fc.assert(
      fc.property(
        fc.scheduler(),
        fc.integer({ min: 1, max: 3 }),
        fc.boolean(),
        fc.integer({ min: 2, max: 3 }),
        fc.integer({ min: 2, max: 5 }),
        async (s, slotCount, outsideHolds, lanes, suites) => {
          const started = startRun(s, { slotCount, outsideHolds, lanes, suites }, peak);
          if (!(await stepUntilEnded(s, started))) {
            throw new Error(
              `hung: ${String(suites)} suites over ${String(lanes)} lanes, ${String(slotCount)} slots`,
            );
          }
          await s.waitIdle();
          const ran = started.ran() ?? [];
          assert.deepEqual(
            ran.flatMap((engine) => engine.suites).toSorted(),
            suitesOf(suites)
              .units.map((unit) => unit.suite)
              .toSorted(),
          );
          assert.equal(started.slots.freeCount, slotCount);
        },
      ),
      { numRuns: 150, seed: 42 },
    );
  } finally {
    jest.useRealTimers();
  }
  assert.ok(peak.engines >= 2, `at most ${String(peak.engines)} engine ran at once`);
}

export async function anInheritedSlotServesOneTakeAtATime(): Promise<void> {
  const round = fc.record({
    takes: fc.integer({ min: 1, max: 4 }),
    giveBackInherited: fc.boolean(),
  });
  await fc.assert(
    fc.property(fc.array(round, { minLength: 1, maxLength: 4 }), (rounds) => {
      const root = mkdtempSync(join(tmpdir(), 'gdharness-fuzz-inherit-'));
      const lentPath = join(root, 'lent.lock');
      const lent = tryOsLock(lentPath);
      assert.ok(lent, 'the slot to lend is taken');
      const before = process.env['GODOT_ENGINE_HELD'];
      process.env['GODOT_ENGINE_HELD'] = lentPath;
      try {
        const slots = new EngineSlots(join(root, 'slots'), 8);
        let inheritedHeld = false;
        for (const [at, one] of rounds.entries()) {
          const got = Array.from({ length: one.takes }, () => slots.takeFree());
          const inherited = got.filter((lock) => lock === lentPath).length;
          assert.equal(
            inherited,
            inheritedHeld ? 0 : 1,
            `round ${String(at)}: ${JSON.stringify(got.map((lock) => (lock === null ? null : basename(lock))))}`,
          );
          const real = got.filter((lock): lock is string => lock !== null && lock !== lentPath);
          assert.equal(new Set(real).size, real.length, 'no two takes hold one slot');
          assert.equal(real.length, one.takes - inherited);
          inheritedHeld = true;
          for (const lock of real) {
            slots.release(lock);
          }
          if (one.giveBackInherited) {
            slots.release(lentPath);
            inheritedHeld = false;
          }
        }
        slots.releaseAll();
      } finally {
        if (before === undefined) {
          delete process.env['GODOT_ENGINE_HELD'];
        } else {
          process.env['GODOT_ENGINE_HELD'] = before;
        }
        lent.release();
        sweep(root);
      }
    }),
    { numRuns: 10 },
  );
}

type SlotStep =
  | { readonly kind: 'take'; readonly taker: 0 | 1 }
  | { readonly kind: 'release'; readonly taker: 0 | 1; readonly which: number };

function applySlotStep(takers: readonly EngineSlots[], held: string[][], count: number, one: SlotStep): void {
  const mine = held[one.taker] ?? [];
  const taker = takers[one.taker];
  assert.ok(taker);
  if (one.kind === 'take') {
    const total = held.flat().length;
    const lock = taker.takeFree();
    assert.equal(lock !== null, total < count, `${String(total)} of ${String(count)} held`);
    if (lock !== null) {
      assert.ok(!held.flat().includes(lock), 'no lock is held twice');
      mine.push(lock);
    }
  } else if (mine.length > 0) {
    const [lock] = mine.splice(one.which % mine.length, 1);
    assert.ok(lock);
    taker.release(lock);
  }
}

export async function twoTakersNeverHoldOneSlot(): Promise<void> {
  const step: fc.Arbitrary<SlotStep> = fc.oneof(
    fc.record({ kind: fc.constant('take' as const), taker: fc.constantFrom<0 | 1>(0, 1) }),
    fc.record({
      kind: fc.constant('release' as const),
      taker: fc.constantFrom<0 | 1>(0, 1),
      which: fc.nat({ max: 5 }),
    }),
  );
  await fc.assert(
    fc.property(fc.integer({ min: 1, max: 4 }), fc.array(step, { maxLength: 30 }), (count, steps) => {
      const root = mkdtempSync(join(tmpdir(), 'gdharness-fuzz-takers-'));
      try {
        const directory = join(root, 'slots');
        const takers = [new EngineSlots(directory, count), new EngineSlots(directory, count)];
        const held: string[][] = [[], []];
        for (const one of steps) {
          applySlotStep(takers, held, count, one);
        }
        for (const taker of takers) {
          taker.releaseAll();
        }
      } finally {
        sweep(root);
      }
    }),
    { numRuns: 60 },
  );
}
