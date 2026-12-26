import { existsSync, fstatSync, readSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from './alive.js';
import type { EngineEnd, EnginePeak } from './engine-end.js';
import { handedOver, type ShareHandoff, shareMarker, shareText } from './engine-shares.js';
import { type EngineLaunch, engineAt, foundEngine, type StartedEngine } from './engine-spawn.js';
import { countedBy, nowSeconds, type Sample, type Spent, STARVED } from './engine-spent.js';
import { errorMessage } from './errors.js';
import { helperStep } from './helper-files.js';
import { logLimitBytes, pastTheLogLimit, readLog } from './log-read.js';
import { priorityOf } from './priority.js';
import type { RunPrinted } from './run-printed.js';
import { readRun } from './run-read.js';
import type { SuiteCuts } from './suite-cuts.js';
import { gigabytes } from './words.js';

const LOOK_MS = 500;

const SHARE_LOOK_MS = 25;

const AUTOLOAD_FAILED = 'Failed to instantiate an autoload';

const SCAN_BYTES = 1024 * 1024;

export interface Watch {
  readonly launch: EngineLaunch;
  readonly lock: string;
  readonly log: string;
  readonly started: StartedEngine;
  readonly reading: number;
  readonly finished: { readonly now: boolean };
  readonly outcome: { ended: string | null; silent?: true };
  readonly silenceSeconds: number;
  readonly silenceIn: ((printed: RunPrinted) => number) | undefined;
  readonly sample: () => Promise<Sample>;
  readonly running: Spent;
  readonly quiet: Spent;
  pid: number | undefined;
  priority: string | undefined;
  size: number;
  carried: string;
  allowed: { size: number; seconds: number; clock: number };
  readonly shares: ShareHandoff | undefined;
  readonly printedMore: ((text: string) => void) | undefined;
  shareNumber: number;
  shareFrom: number;
  shareTail: Buffer;
  readonly suites: SuiteCuts;
  deciding: Promise<void> | null;
  failure: Error | undefined;
  peak: EnginePeak | undefined;
}

async function lookAtTheEngine(watch: Watch): Promise<void> {
  if (watch.pid === undefined) {
    watch.pid = engineAt(watch.started);
    if (watch.pid !== undefined) {
      foundEngine(watch.pid);
    }
  }
  if (watch.pid !== undefined) {
    watch.priority = priorityOf(watch.pid) ?? watch.priority;
  }
  const taken = await watch.sample();
  watch.running.counted(taken, watch.pid);
  watch.quiet.counted(taken, watch.pid);
  const at = nowSeconds();
  const gone = watch.finished.now || (watch.pid !== undefined && !alive(watch.pid));
  endIfPastTheDeadline(watch, gone || watch.deciding !== null, at);
  const now = fstatSync(watch.reading).size;
  const grown = now > watch.size;
  if (grown) {
    scanWhatTheLogGained(watch, now, at);
  }
  notePeak(watch, taken, gone);
  if (
    !grown &&
    watch.outcome.ended === null &&
    !gone &&
    watch.deciding === null &&
    watch.quiet.past(watch.silenceSeconds, at, watch.silenceSeconds) !== null
  ) {
    endIfSilent(watch, at);
  }
}

export async function lookedAtUntilItEnds(watch: Watch, finished: { now: boolean }): Promise<void> {
  const oftener = watch.shares !== undefined;
  let sampledAt = Date.now();
  while (!finished.now) {
    await delay(oftener ? SHARE_LOOK_MS : LOOK_MS);
    if (!oftener || Date.now() - sampledAt >= LOOK_MS) {
      sampledAt = Date.now();
      await lookAtTheEngine(watch);
    } else {
      lookAtTheLog(watch);
    }
  }
}

function lookAtTheLog(watch: Watch): void {
  const now = fstatSync(watch.reading).size;
  if (now > watch.size) {
    scanWhatTheLogGained(watch, now, nowSeconds());
  }
}

function notePeak(watch: Watch, taken: Sample, gone: boolean): void {
  const held = watch.pid === undefined ? undefined : taken.memory?.get(watch.pid);
  if (held === undefined || gone) {
    return;
  }
  if (watch.peak === undefined || held > watch.peak.bytes) {
    watch.peak = { bytes: held, suite: watch.suites.suite };
  }
  const budget = watch.launch.memoryBudgetBytes ?? null;
  if (watch.outcome.ended === null && budget !== null && held > budget) {
    const { stoppedIn } = printedNow(watch);
    watch.outcome.ended = `the engine held ${gigabytes(held)} GB of memory, past the --memory-budget of ${gigabytes(budget)} GB${stoppedIn === null ? '' : ` while running ${stoppedIn}`}, so it was ended`;
    watch.started.stop();
  }
}

function endIfPastTheDeadline(watch: Watch, gone: boolean, at: number): void {
  const deadline = watch.launch.deadlineSeconds;
  const over = deadline === null || gone ? null : watch.running.past(deadline, at);
  if (watch.outcome.ended === null && deadline !== null && over !== null) {
    const stoppedIn = printedNow(watch).stoppedIn;
    watch.outcome.ended = `the engine ran past the ${String(deadline)} s deadline${countedBy(watch.running, over, at)}${stoppedIn === null ? '' : ` while running ${stoppedIn}`}, so it was ended`;
    watch.started.stop();
  }
}

function scanWhatTheLogGained(watch: Watch, now: number, at: number): void {
  const chunk = Buffer.alloc(SCAN_BYTES);
  for (let offset = watch.size; offset < now; ) {
    const got = readSync(watch.reading, chunk, 0, Math.min(SCAN_BYTES, now - offset), offset);
    if (got === 0) {
      break;
    }
    const scanned = watch.carried + chunk.toString('utf8', 0, got);
    if (watch.outcome.ended === null && scanned.includes(AUTOLOAD_FAILED)) {
      watch.outcome.ended = 'an autoload did not start, so the engine was ended rather than run without it';
      watch.started.stop();
    }
    watch.carried = scanned.slice(-AUTOLOAD_FAILED.length);
    watch.suites.take(chunk.subarray(0, got));
    watch.printedMore?.(scanned);
    if (watch.shares !== undefined && watch.deciding === null) {
      noticeShareEnd(watch, chunk.subarray(0, got), offset);
    }
    offset += got;
  }
  watch.size = now;
  watch.quiet.restart(at);
  if (watch.outcome.ended === null && watch.size - watch.shareFrom > logLimitBytes()) {
    watch.outcome.ended = pastTheLogLimit(watch.suites.suite);
    watch.started.stop();
  }
}

function printedNow(watch: Watch): RunPrinted {
  return readRun(watch.shares === undefined ? readLog(watch.log) : shareText(watch.log, watch.shareFrom));
}

function noticeShareEnd(watch: Watch, chunk: Buffer, offset: number): void {
  const marker = Buffer.from(shareMarker(watch.shareNumber));
  const joined = Buffer.concat([watch.shareTail, chunk]);
  const base = offset - watch.shareTail.length;
  const found = joined.indexOf(marker);
  const newline = found < 0 ? -1 : joined.indexOf(0x0a, found + marker.length);
  if (newline < 0) {
    watch.shareTail = joined.subarray(found < 0 ? Math.max(0, joined.length - marker.length + 1) : found);
    return;
  }
  watch.shareTail = Buffer.alloc(0);
  const code = Number.parseInt(joined.toString('utf8', found + marker.length, newline), 10);
  handedTheNext(watch, base + newline + 1, code);
}

function handedTheNext(watch: Watch, to: number, code: number): void {
  const { shares } = watch;
  if (shares === undefined) {
    return;
  }
  const number = watch.shareNumber;
  watch.shareNumber += 1;
  const end: EngineEnd = {
    code,
    signal: null,
    ended: null,
    ...(watch.priority === undefined ? {} : { priority: watch.priority }),
    ...(watch.peak === undefined ? {} : { peak: watch.peak }),
  };
  const from = watch.shareFrom;
  watch.deciding = shares
    .ended({ number, from, to, end })
    .then((next) => {
      if (next !== null) {
        watch.shareFrom = to;
      }
      handedOver(shares.directory, number + 1, next?.args ?? null);
      try {
        next?.after?.();
      } catch (error) {
        watch.failure ??= error instanceof Error ? error : new Error(errorMessage(error));
      }
    })
    .catch((error: unknown) => {
      watch.failure ??= error instanceof Error ? error : new Error(errorMessage(error));
      handedOver(shares.directory, number + 1, null);
    })
    .finally(() => {
      const at = nowSeconds();
      watch.running.restart(at);
      watch.quiet.restart(at);
      watch.allowed = { size: -1, seconds: watch.silenceSeconds, clock: watch.silenceSeconds };
      watch.deciding = null;
    });
}

function endIfSilent(watch: Watch, at: number): void {
  if (watch.allowed.size !== watch.size) {
    const earned = watch.silenceIn?.(printedNow(watch)) ?? 0;
    watch.allowed = {
      size: watch.size,
      seconds: Math.max(watch.silenceSeconds, earned),
      clock: Math.max(watch.silenceSeconds, earned * STARVED),
    };
  }
  const silent = watch.quiet.past(watch.allowed.seconds, at, watch.allowed.clock);
  if (silent === null) {
    return;
  }
  const { stoppedIn } = printedNow(watch);
  const { helper } = watch.started;
  const unstarted =
    helper !== null && !existsSync(helper.pid)
      ? `, and it never started ${helper.how}: ${helperStep(helper.step)}`
      : '';
  const howLong =
    silent === 'clock'
      ? `${String(Math.round(watch.quiet.clock(at)))} s on the clock, the machine kept busy by other work`
      : `${String(watch.allowed.seconds)} s${countedBy(watch.quiet, silent, at)}`;
  watch.outcome.ended = `the engine printed nothing for ${howLong}${stoppedIn === null ? '' : ` while running ${stoppedIn}`}, so it was ended${unstarted}`;
  watch.outcome.silent = true;
  watch.started.stop();
}
