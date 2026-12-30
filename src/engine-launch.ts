import { closeSync, openSync } from 'node:fs';
import { freemem } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { exitOf } from './alive.js';
import { copiedInto } from './copied-into.js';
import { desktopBoxEnding } from './desktop-box.js';
import type { EngineEnd, EnginePeak } from './engine-end.js';
import { writeLaneFile } from './engine-lanes.js';
import { startedUntilItRuns } from './engine-run.js';
import type { ShareHandoff } from './engine-shares.js';
import { onTheSlot } from './engine-slots.js';
import { type EngineLaunch, engineAt, foundEngine, type StartedEngine, startEngine } from './engine-spawn.js';
import { nowSeconds, Spent, sampled, watching } from './engine-spent.js';
import { lookedAtUntilItEnds, type Watch } from './engine-watch.js';
import { GameLog } from './game-log.js';
import { helperExit, helperFailure } from './helper-files.js';
import { isHeadless } from './launch.js';
import { readLog } from './log-read.js';
import { keepPipelineCache, seedPipelineCache } from './pipeline-cache.js';
import type { RunPrinted } from './run-printed.js';
import { diedAsItStarted, linesAsPrinted } from './start-race.js';
import { SuiteCuts } from './suite-cuts.js';
import { mendAgainNextStart } from './uid-cache.js';

export const WINDOWS_EXCEPTION = 0xc0000000;

export async function watchedEngine(
  launch: EngineLaunch,
  lock: string,
  args: readonly string[],
  directory: string,
  log: string,
  silenceSeconds: number,
  silenceIn?: (printed: RunPrinted) => number,
  shares?: ShareHandoff,
  suiteFinished?: () => void,
  printedMore?: (text: string) => void,
): Promise<EngineEnd> {
  const user = join(directory, 'user');
  const seedBegan = performance.now();
  const draws = !isHeadless(args);
  const seeded = draws ? await seedPipelineCache(user, launch.projectPath, launch.godotPath) : {};
  const seedMs = Math.round(performance.now() - seedBegan);
  try {
    return await startedUntilItRuns(
      () =>
        engineWatchedOnce(
          { ...launch, seedMs },
          lock,
          args,
          directory,
          log,
          silenceSeconds,
          silenceIn,
          shares,
          suiteFinished,
          printedMore,
        ).finally(() => {
          mendAgainNextStart(launch.projectPath);
        }),
      undefined,
      (end) =>
        end.ended === null && end.signal === null && diedAsItStarted(end.code, linesAsPrinted(readLog(log))),
    );
  } finally {
    if (draws) {
      await keepPipelineCache(user, launch.projectPath, launch.godotPath, undefined, seeded);
    }
  }
}

async function engineWatchedOnce(
  launch: EngineLaunch & { readonly seedMs?: number },
  lock: string,
  args: readonly string[],
  directory: string,
  log: string,
  silenceSeconds: number,
  silenceIn?: (printed: RunPrinted) => number,
  shares?: ShareHandoff,
  suiteFinished?: () => void,
  printedMore?: (text: string) => void,
): Promise<EngineEnd> {
  const user = join(directory, 'user');
  const env = onTheSlot({ ...process.env, ...launch.env, APPDATA: user, XDG_DATA_HOME: user }, lock);
  const output = openSync(log, 'w');
  const lane = launch.lane ?? 0;
  const started = await startEngine({ launch, args, directory, lane, output, env });
  if (started.kind === 'refused') {
    return started.end;
  }
  launch.spawned?.(launch.seedMs ?? 0);
  if (process.platform !== 'win32' && started.child.pid !== undefined) {
    writeLaneFile(directory, lane, started.child.pid);
  }
  const { child, stop, piped } = started;
  launch.running.add(stop);
  const outcome: { ended: string | null; silent?: true } = { ended: null };
  const exited = Promise.race([
    exitOf(child),
    new Promise<{ code: null; signal: null }>((settle) => {
      child.once('error', (error: Error) => {
        outcome.ended ??= `the engine did not start: ${error.message}`;
        settle({ code: null, signal: null });
      });
    }),
  ]);
  const copied = piped === null ? null : copiedInto(output, piped, exited);
  const finished = { now: false };
  void exited.then(() => {
    finished.now = true;
  });
  const reading = openSync(log, 'r');
  const engine = engineAt(started);
  if (engine !== undefined) {
    foundEngine(engine);
  }
  let watch: Watch | undefined;
  try {
    const sample = launch.sample ?? sampled;
    const first = await sample();
    watch = {
      launch,
      lock,
      log,
      started,
      reading,
      finished,
      outcome,
      silenceSeconds,
      silenceIn,
      sample,
      running: new Spent(nowSeconds(), first, engine),
      quiet: new Spent(nowSeconds(), first, engine),
      pid: engine,
      priority: undefined,
      size: 0,
      carried: '',
      allowed: { size: -1, seconds: silenceSeconds, clock: silenceSeconds },
      shares,
      printedMore,
      shareNumber: 0,
      shareFrom: 0,
      shareTail: Buffer.alloc(0),
      suites: new SuiteCuts(Number.POSITIVE_INFINITY, suiteFinished),
      deciding: null,
      failure: undefined,
      peak: undefined,
    };
    await lookedAtUntilItEnds(watch, finished);
    await watch.deciding;
  } catch (error) {
    stop();
    throw error;
  } finally {
    closeSync(reading);
    launch.running.delete(stop);
    const pid = watch?.pid ?? engine;
    if (pid !== undefined) {
      watching(pid, false);
    }
  }
  if (watch.failure !== undefined) {
    throw watch.failure;
  }
  return await endOfTheEngine({
    started,
    told: await exited,
    copied,
    output,
    log,
    outcome,
    priority: watch.priority,
    peak: watch.peak,
  });
}

interface EngineFinish {
  readonly started: StartedEngine;
  readonly told: { readonly code: number | null; readonly signal: NodeJS.Signals | null };
  readonly copied: Promise<void> | null;
  readonly output: number;
  readonly log: string;
  readonly outcome: { ended: string | null; silent?: true };
  readonly priority: string | undefined;
  readonly peak: EnginePeak | undefined;
}

const BOX_READ_BYTES = 64 * 1024;

async function endOfTheEngine(finish: EngineFinish): Promise<EngineEnd> {
  const { started, told, copied, output, log, outcome, priority, peak } = finish;
  const { helper } = started;
  const code = helper === null ? told.code : helperExit(helper.exit, told.code);
  const { signal } = told;
  const freeBytes = code !== null && code >>> 0 >= WINDOWS_EXCEPTION ? freemem() : undefined;
  if (copied !== null) {
    await copied;
    closeSync(output);
  }
  const failed = helper === null ? null : helperFailure(helper.error);
  if (failed !== null && helper !== null) {
    outcome.ended ??= `the engine could not be started ${helper.how}: ${failed}`;
  }
  if (helper !== null && outcome.ended === null) {
    const printed = new GameLog();
    printed.append('stdout', readLog(log, BOX_READ_BYTES));
    printed.finish();
    outcome.ended = desktopBoxEnding(printed.all);
  }
  return {
    code,
    signal,
    ended: outcome.ended,
    ...(outcome.silent === true ? { silent: true as const } : {}),
    ...(freeBytes === undefined ? {} : { freeBytes }),
    ...(priority === undefined ? {} : { priority }),
    ...(peak === undefined ? {} : { peak }),
  };
}
