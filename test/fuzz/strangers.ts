import assert from 'node:assert/strict';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import {
  CONFIRMED_FOR_MS,
  JUDGED_AFTER_MS,
  STARTED_AFTER_ANNOUNCING_MS,
  strangersAmong,
  untilJudged,
} from '../../src/runtime-announcements.js';

let strangerRuns = 0;

interface JudgedFile {
  readonly writtenAt: number;
  readonly judgedAt: number;
  readonly stranger: boolean;
}

function needsJudging(
  had: JudgedFile | undefined,
  one: { readonly writtenAt: number },
  now: number,
): boolean {
  return (
    now - one.writtenAt >= JUDGED_AFTER_MS &&
    (had === undefined ||
      had.writtenAt !== one.writtenAt ||
      (!had.stranger && now - had.judgedAt > CONFIRMED_FOR_MS))
  );
}

function platformSaying(
  step: { readonly fails: boolean; readonly starts: readonly (number | undefined)[] },
  toJudge: readonly { readonly pid: number; readonly writtenAt: number }[],
  asked: Promise<void>,
): (pids: readonly number[]) => Promise<Map<number, number>> {
  return async (pids) => {
    await asked;
    if (step.fails) {
      throw new Error('the platform would not say');
    }
    const began = new Map<number, number>();
    for (const pid of pids) {
      const offset = step.starts[pid - 100];
      if (offset !== undefined) {
        began.set(pid, (toJudge.find((one) => one.pid === pid)?.writtenAt ?? 0) + offset);
      }
    }
    return began;
  };
}

export async function aStrangerIsJudgedOnceAndForTheFileAsWritten(): Promise<void> {
  const ask = fc.record({
    kind: fc.constantFrom('ask', 'ask', 'land'),
    now: fc.constantFrom(10_000, 61_000, 62_000, 62_001, 121_999, 122_001, 122_002, 300_000),
    files: fc.array(fc.record({ slot: fc.constantFrom(0, 1, 2), writtenAt: fc.constantFrom(1000, 2000) }), {
      maxLength: 3,
    }),
    starts: fc.array(fc.constantFrom(undefined, 0, 1999, 2000, 2001, 90_000), { minLength: 3, maxLength: 3 }),
    fails: fc.boolean(),
  });
  await fc.assert(
    fc.property(fc.array(ask, { maxLength: 16 }), async (steps) => {
      strangerRuns += 1;
      const name = (slot: number): string => `run-${String(strangerRuns)}-file-${String(slot)}`;
      const known = new Map<string, JudgedFile>();
      let pending: (() => void) | null = null;
      const releasers: (() => void)[] = [];
      const release = (): void => {
        for (const one of releasers.splice(0)) {
          one();
        }
      };
      try {
        for (const step of steps) {
          if (step.kind === 'land') {
            release();
            await untilJudged();
            pending?.();
            pending = null;
            continue;
          }
          const candidates = step.files
            .filter((one, at, all) => all.findIndex((other) => other.slot === one.slot) === at)
            .map((one) => ({ file: name(one.slot), pid: 100 + one.slot, writtenAt: one.writtenAt }));
          const toJudge = candidates.filter((one) => needsJudging(known.get(one.file), one, step.now));
          const expected = candidates
            .filter((one) => {
              const had = known.get(one.file);
              return had?.stranger === true && had.writtenAt === one.writtenAt;
            })
            .map((one) => one.file);
          const startsNow = pending === null && toJudge.length > 0;
          const asked = new Promise<void>((landed) => {
            releasers.push(landed);
          });
          const startTimes = platformSaying(step, toJudge, asked);
          const got = strangersAmong(candidates, step.now, startTimes);
          assert.deepEqual(
            [...got].toSorted(),
            expected.toSorted(),
            JSON.stringify({ step, known: [...known] }),
          );
          if (startsNow) {
            pending = () => {
              if (step.fails) {
                return;
              }
              for (const one of toJudge) {
                const offset = step.starts[one.pid - 100];
                known.set(one.file, {
                  writtenAt: one.writtenAt,
                  judgedAt: step.now,
                  stranger: offset !== undefined && offset > STARTED_AFTER_ANNOUNCING_MS,
                });
              }
            };
          }
        }
      } finally {
        release();
        await untilJudged();
      }
    }),
    { numRuns: 1500 },
  );
}
