import { isRecord } from '../records.js';

export interface Taken {
  readonly step: unknown;
  readonly frames: number;
}

export interface ShrinkLimits {
  readonly runs: number;
  readonly ms: number;
}

export interface Shrunk {
  readonly steps: readonly unknown[];
  readonly leftOut: number;
  readonly atLimit: boolean;
  readonly repeats: boolean;
}

/** The steps a game ran before it ended in the same fault, or null. */
export type FailsAfter = (steps: readonly unknown[]) => Promise<number | null>;

const isInput = (one: Taken): boolean => isRecord(one.step) && one.step['input'] !== undefined;

// A step left out leaves its time behind as a wait.
function stepsOf(taken: readonly Taken[], left: ReadonlySet<Taken>, mostFrames: number): unknown[] {
  const steps: unknown[] = [];
  let waited = 0;
  const wait = (): void => {
    for (; waited > 0; waited -= mostFrames) {
      steps.push({ frames: Math.min(waited, mostFrames) });
    }
    waited = 0;
  };
  for (const one of taken) {
    if (left.has(one) || (waited > 0 && !isInput(one))) {
      waited += one.frames;
    } else {
      wait();
      steps.push(one.step);
    }
  }
  wait();
  return steps;
}

export async function shrunkSteps(
  taken: readonly Taken[],
  mostFrames: number,
  limits: ShrinkLimits,
  failsAfter: FailsAfter,
): Promise<Shrunk> {
  const until = Date.now() + limits.ms;
  let runs = 0;
  const spent = (): boolean => runs >= limits.runs || Date.now() >= until;
  const left = new Set<Taken>();
  let steps: readonly unknown[] = stepsOf(taken, left, mostFrames);
  const answer = (atLimit: boolean, repeats = true): Shrunk => ({
    steps,
    leftOut:
      taken.filter((one) => isInput(one)).length -
      steps.filter((step) => isInput({ step, frames: 0 })).length,
    atLimit,
    repeats,
  });
  const tried = async (without: readonly Taken[]): Promise<boolean> => {
    runs += 1;
    const candidate = stepsOf(taken, new Set([...left, ...without]), mostFrames);
    const ran = await failsAfter(candidate);
    if (ran === null) {
      return false;
    }
    for (const one of without) {
      left.add(one);
    }
    steps = candidate.slice(0, Math.max(ran, 1));
    return true;
  };
  if (!(await tried([]))) {
    return answer(false, false);
  }
  let kept = taken.filter((one) => isInput(one));
  let size = Math.ceil(kept.length / 2);
  while (size > 0) {
    let dropped = false;
    for (let at = 0; at < kept.length; ) {
      if (spent()) {
        return answer(true);
      }
      const piece = kept.slice(at, at + size);
      if (await tried(piece)) {
        kept = kept.filter((one) => !left.has(one));
        dropped = true;
      } else {
        at += size;
      }
    }
    if (size > 1) {
      size = Math.ceil(size / 2);
    } else if (!dropped) {
      size = 0;
    }
  }
  return answer(false);
}
