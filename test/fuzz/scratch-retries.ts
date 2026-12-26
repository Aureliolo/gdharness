import { jest } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { discardUsing } from '../../src/scratch.js';

const RETRY_WAITS = [250, 500, 1000, 2000, 4000, 8000, 16000];

interface RetryModel {
  tries: number;
  failuresLeft: number;
  waiting: boolean;
  due: number;
  step: number;
}

function modelTry(model: RetryModel): boolean {
  model.tries += 1;
  if (model.failuresLeft > 0) {
    model.failuresLeft -= 1;
    return false;
  }
  return true;
}

function modelTimerFires(model: RetryModel): void {
  if (modelTry(model)) {
    model.waiting = false;
    return;
  }
  model.step += 1;
  const after = RETRY_WAITS[model.step];
  model.waiting = after !== undefined;
  model.due += after ?? 0;
}

function modelCall(model: RetryModel, at: number): void {
  if (!modelTry(model) && !model.waiting) {
    model.waiting = true;
    model.step = 0;
    model.due = at + (RETRY_WAITS[0] ?? 0);
  }
}

function retryTriesBy(failures: number, calls: readonly number[], until: number): number {
  const model: RetryModel = { tries: 0, failuresLeft: failures, waiting: false, due: 0, step: 0 };
  let next = 0;
  for (;;) {
    const call = calls[next] ?? Number.POSITIVE_INFINITY;
    const timer = model.waiting ? model.due : Number.POSITIVE_INFINITY;
    if (Math.min(call, timer) > until) {
      return model.tries;
    }
    if (timer < call) {
      modelTimerFires(model);
    } else {
      next += 1;
      modelCall(model, call);
    }
  }
}

export async function theRetryScheduleHoldsWhateverFails(): Promise<void> {
  await fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 10 }),
      fc.uniqueArray(fc.integer({ min: 0, max: 20000 }), { maxLength: 4 }),
      fc.uniqueArray(fc.integer({ min: 0, max: 80000 }), { maxLength: 6 }),
      (failures, firstCalls, probes) => {
        const calls = [0, ...firstCalls.map((at) => at * 2 + 1)].toSorted((a, b) => a - b);
        const root = mkdtempSync(join(tmpdir(), 'gdharness-fuzz-scratch-'));
        const path = join(root, 'held');
        mkdirSync(path);
        let tries = 0;
        let left = failures;
        const remove = (target: string): void => {
          tries += 1;
          if (left > 0) {
            left -= 1;
            throw new Error('busy');
          }
          rmSync(target, { recursive: true, force: true });
        };
        jest.useFakeTimers();
        try {
          const points = [...new Set([...calls, ...probes.map((at) => at * 2 + 1), 100_000])].toSorted(
            (a, b) => a - b,
          );
          let clock = 0;
          for (const point of points) {
            jest.advanceTimersByTime(point - clock);
            clock = point;
            if (calls.includes(point)) {
              discardUsing(remove, [path]);
            }
            assert.equal(tries, retryTriesBy(failures, calls, point), `tries by ${String(point)} ms`);
          }
        } finally {
          jest.useRealTimers();
          rmSync(root, { recursive: true, force: true });
        }
      },
    ),
    { numRuns: 100 },
  );
}
