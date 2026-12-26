import type { EnginePlan } from '../../../src/suite-engine-plans.js';
import type { ShareReuse } from '../../../src/suite-shares.js';
import type { Unit } from '../../../src/suite-units.js';
import { delay } from './waiting.js';

export const SHARE_UNIT = (suite: string, cost: number): Unit => ({
  suite: `res://${suite}.gd`,
  cases: ['test_one'],
  cost,
  timed: true,
  windowed: false,
  accessible: false,
  headless: false,
});

export interface StandInRan {
  readonly index: number;
  readonly printed: { readonly started: { readonly seconds: number } | null };
}

export function reusingEngines(
  between: (plan: EnginePlan, shares: number) => Promise<void> = () => delay(1),
): {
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
