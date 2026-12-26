import type { EngineSlots } from './engine-slots.js';
import type { RunPrinted } from './run-printed.js';
import type { EnginePlan } from './suite-engine-plans.js';
import { rowsNow } from './suite-rows.js';
import { Shares } from './suite-share-queue.js';
import type { CasesBySuite, Unit } from './suite-units.js';

const ENGINE_AGE_LIMIT_SECONDS = 300;

const ENGINE_SLOWED_RATIO = 1.3;

const ENGINE_PACE_MIN_EXPECTED_SECONDS = 10;

function kindOf(
  plan: Pick<EnginePlan, 'windowed' | 'accessible'>,
): 'headless' | { readonly accessible: boolean } {
  return plan.windowed ? { accessible: plan.accessible } : 'headless';
}

export async function runShares<
  T extends {
    readonly index: number;
    readonly plan?: EnginePlan;
    readonly verdict?: { readonly faults: readonly string[] };
    readonly printed?: { readonly started: { readonly seconds: number } | null } & Partial<
      Pick<RunPrinted, 'suites' | 'leftOut'>
    >;
  },
>(
  slots: Pick<EngineSlots, 'take' | 'release'>,
  units: readonly Unit[],
  declared: CasesBySuite,
  lanes: number,
  taken: readonly string[],
  run: (plan: EnginePlan, index: number, lock: string, reuse?: ShareReuse<T>) => Promise<T>,
  windowedMost = 1,
  ageLimit = ENGINE_AGE_LIMIT_SECONDS,
  clock: () => number = () => performance.now() / 1000,
  say: (line: string) => void = () => undefined,
  start?: number,
): Promise<T[]> {
  const shares = new Shares(units, declared, lanes, windowedMost, start);
  const handedOut = new AbortController();
  if (shares.empty) {
    handedOut.abort();
  }
  let engines = 0;
  const busyUntil = new Map<number, number>();
  const empty = (): boolean => shares.empty;
  const liveTakesTheRest = (): boolean =>
    shares.headlessNext() &&
    shares.headlessWaiting() <=
      2 *
        shares.startSeconds() *
        [...busyUntil.values()].filter(
          (until) => until >= clock() && until - clock() <= shares.startSeconds(),
        ).length;
  const slotTaken = async (held: { lock: string | null }): Promise<string | null> => {
    try {
      held.lock ??= await slots.take(handedOut.signal);
    } catch (error) {
      if (handedOut.signal.aborted) {
        return null;
      }
      throw error;
    }
    return held.lock;
  };
  const draw = (
    at: number,
    reusing?: 'headless' | { readonly accessible: boolean },
  ): { readonly plan: EnginePlan; readonly index: number } | null => {
    const plan = shares.next(at, reusing);
    if (plan === null) {
      return null;
    }
    if (empty()) {
      handedOut.abort();
    }
    const index = engines;
    engines += 1;
    return { plan, index };
  };
  const learned = (one: T): void => {
    const { plan, printed } = one;
    if (plan === undefined || printed?.suites === undefined || printed.leftOut === undefined) {
      return;
    }
    for (const { suite, func, count } of rowsNow(plan.suites, {
      suites: printed.suites,
      leftOut: printed.leftOut,
    })) {
      shares.rowsFound(suite, func, count);
    }
    if (empty()) {
      handedOut.abort();
    }
  };
  const runDrawn = async (
    first: { readonly plan: EnginePlan; readonly index: number },
    lock: string,
    at: number,
  ): Promise<T[]> => {
    const ran: T[] = [];
    const retired: { why: string | null } = { why: null };
    const kindDone = { now: false };
    const busy = (plan: EnginePlan, starting: boolean): void => {
      if (plan.windowed) {
        return;
      }
      const expected = shares.expected(plan);
      busyUntil.set(
        at,
        expected === null
          ? Number.POSITIVE_INFINITY
          : clock() + (starting ? shares.startSeconds() : 0) + expected,
      );
    };
    busy(first.plan, true);
    const sameKindNext = (old: boolean): ReturnType<typeof draw> => {
      const drawn = empty() || old ? null : draw(at, kindOf(first.plan));
      kindDone.now = drawn === null && !old;
      if (drawn !== null) {
        busy(drawn.plan, false);
      }
      return drawn;
    };
    const redealt: string[] = [];
    const bornAt = clock();
    const paces: number[] = [];
    const paceOf = (ended: T): number | null => {
      const { plan, printed } = ended;
      const expected = plan === undefined ? null : shares.expected(plan);
      if (plan === undefined || printed?.suites === undefined || expected === null) {
        return null;
      }
      if (expected < ENGINE_PACE_MIN_EXPECTED_SECONDS) {
        return null;
      }
      const took = plan.suites.reduce(
        (sum, suite) => sum + (printed.suites?.get(suite.path)?.closed?.seconds ?? 0),
        0,
      );
      return took / expected;
    };
    const slowedBy = (ended: T): number | null => {
      const pace = paceOf(ended);
      if (pace !== null) {
        paces.push(pace);
      }
      const last = paces.at(-1);
      const earlier = paces.slice(0, -1);
      if (last === undefined || earlier.length === 0) {
        return null;
      }
      const ratio = last / Math.min(...earlier);
      return Number.isFinite(ratio) ? ratio : null;
    };
    const noted = (one: T): void => {
      learned(one);
      const started = one.printed?.started?.seconds;
      if (started !== undefined) {
        shares.noteStart(started);
      }
      ran.push(one);
    };
    const reuse: ShareReuse<T> = {
      next: (ended) => {
        learned(ended);
        const ratio = slowedBy(ended);
        const past = clock() - bornAt > ageLimit;
        const old = past && (ratio === null || ratio >= ENGINE_SLOWED_RATIO);
        if (old && !empty()) {
          retired.why =
            ratio === null
              ? `it is older than ${String(ageLimit)} s`
              : `it is older than ${String(ageLimit)} s and ran its last share at ${ratio.toFixed(1)} times its best pace`;
          say(`engine ${String(ended.index)} replaced: ${retired.why}`);
        }
        return Promise.resolve(sameKindNext(old));
      },
      done: noted,
      unreached: (plan, paths) => {
        const back = shares.giveBack(plan, paths);
        redealt.push(...back);
        return back;
      },
    };
    try {
      noted(await run(first.plan, first.index, lock, reuse));
    } finally {
      busyUntil.delete(at);
      shares.ended(first.plan);
    }
    const last = ran.at(-1);
    if (retired.why === null && !kindDone.now && last !== undefined && !empty()) {
      const why = last.verdict?.faults[0] ?? 'it ended with shares left';
      const back =
        redealt.length === 0 ? '' : ` (its unreached suites go back to the deal: ${redealt.join(', ')})`;
      say(`engine ${String(last.index)} replaced: ${why}${back}`);
    }
    return ran;
  };
  const lane = async (at: number): Promise<T[]> => {
    const held = { lock: taken[at] ?? null };
    const ran: T[] = [];
    let leftToLive = (): boolean => false;
    try {
      while (!(empty() || leftToLive())) {
        const lock = await slotTaken(held);
        if (lock === null) {
          break;
        }
        const drawn = draw(at);
        if (drawn === null) {
          break;
        }
        ran.push(...(await runDrawn(drawn, lock, at)));
        leftToLive = liveTakesTheRest;
      }
      return ran;
    } finally {
      if (held.lock !== null) {
        slots.release(held.lock);
      }
    }
  };
  const started = Array.from({ length: lanes }, (_, at) => lane(at));
  try {
    await Promise.all(started);
  } finally {
    handedOut.abort();
  }
  return (await Promise.all(started)).flat().toSorted((a, b) => a.index - b.index);
}

interface DrawnShare {
  readonly plan: EnginePlan;
  readonly index: number;
}

export interface ShareReuse<T> {
  readonly unreached: (plan: EnginePlan, paths: readonly string[]) => readonly string[];
  readonly next: (ended: T) => Promise<DrawnShare | null>;
  readonly done: (ran: T) => void;
}
