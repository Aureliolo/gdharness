/**
 * Starting and watching the engines a command runs on its own, shared by `gdharness test` and `gdharness spread`:
 * the options both read, how many engines the machine has room for, and one engine started on a desktop of its own.
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, freemem } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import process from 'node:process';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { alive, exitOf } from './alive.js';
import { copiedInto } from './copied-into.js';
import {
  desktopBoxEnding,
  ensureHelperCompiled,
  HelperRefused,
  HIDDEN_DESKTOP,
  helperExit,
  helperFailure,
  helperPid,
  helperStep,
  spawnOnDesktop,
  windowedDesktop,
} from './desktop.js';
import { startedUntilItRuns } from './engine-run.js';
import { handedOver, type ShareHandoff, shareMarker, shareText } from './engine-shares.js';
import { onTheSlot } from './engine-slots.js';
import { countedBy, nowSeconds, type Sample, Spent, STARVED, sampled, watching } from './engine-spent.js';
import { EngineUsageError, errorCode, errorMessage } from './errors.js';
import { GameLog } from './game-log.js';
import { mainCheckoutOf } from './harnesses.js';
import { wholeFlag } from './launch.js';
import { logLimitBytes, pastTheLogLimit, readLog } from './log-read.js';
import { relativeWithin } from './paths.js';
import { keepPipelineCache, seedPipelineCache } from './pipeline-cache.js';
import { priorityOf } from './priority.js';
import { type ChildProcess, runHidden, spawnHidden } from './spawn.js';
import { diedAsItStarted, linesAsPrinted } from './start-race.js';
import { type EngineEnd, type EnginePeak, type RunPrinted, readRun, SuiteCuts } from './suite-judge.js';

export const MOST_ENGINES = 4;
export const SILENCE_FLOOR_SECONDS = 300;

export const WINDOWS_EXCEPTION = 0xc0000000;

const LOOK_MS = 500;

const SHARE_LOOK_MS = 25;

const AUTOLOAD_FAILED = 'Failed to instantiate an autoload';

const SCAN_BYTES = 1024 * 1024;

export function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}`;
}

export function godotNamed(value: string | undefined, cwd: string): string | null {
  return value === undefined ? null : resolve(cwd, value);
}

export function coresNamed(value: string | undefined): number | null {
  const cores = wholeFlag(value, '--cores');
  // A Windows affinity mask is one bit a processor of one group, which holds 64.
  const most = Math.min(availableParallelism(), 64);
  if (cores !== null && cores > most) {
    throw new EngineUsageError(
      `--cores ${String(cores)} is more than the ${String(most)} processors a run can be held to here.`,
    );
  }
  return cores;
}

/**
 * The first line that is two or three numbers joined by dots and then dotted words, the first starting with
 * a letter, as `--version` prints it.
 */
export function versionPrinted(text: string): string | null {
  for (const line of text.split(/\r?\n/u)) {
    const version = line.trim();
    if (/^\d+\.\d+(?:\.\d+)?\.[A-Za-z][\w-]*(?:\.[\w-]+)*$/u.test(version)) {
      return version;
    }
  }
  return null;
}

export function versionNamed(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  const version = value.replace(/^v/, '');
  if (!/^\d+\.\d+(?:\.\d+)?$/u.test(version) && versionPrinted(version) !== version) {
    throw new EngineUsageError(
      `--godot-version takes a version such as 4.7.2 or 4.7.2.stable, not ${value}.`,
    );
  }
  return version;
}

/**
 * Read from [param cwd] only when it is there and not in the project, so a path that is nowhere is refused as
 * missing from the project rather than as outside it. A `:test_case` after a script stays.
 */
export function resPathOf(entry: string, projectPath: string, cwd: string): string {
  if (entry.startsWith('res://')) {
    return entry;
  }
  const caseAt = /^(.*\.gd):(\w+)$/.exec(entry);
  const file = caseAt?.[1] ?? entry;
  const fromProject = resolve(projectPath, file);
  const fromHere = resolve(cwd, file);
  const absolute =
    isAbsolute(file) || (!existsSync(fromProject) && existsSync(fromHere)) ? fromHere : fromProject;
  const inside = relativeWithin(projectPath, absolute);
  if (inside === null) {
    throw new EngineUsageError(`${entry} is not inside the project at ${projectPath}.`);
  }
  const path = `res://${inside}`;
  return caseAt === null ? path : `${path}:${caseAt[2] ?? ''}`;
}

export function homeOf(projectPath: string): string {
  return mainCheckoutOf(projectPath) ?? projectPath;
}

/**
 * A passing run removes its own, so those left failed or were cut off, and the next run usually tries to reproduce
 * the failure: removing every one took the log of an engine that died mid-run with it.
 */
export const KEPT_RUN_DIRECTORIES = 5;

/** A directory without it counts as a failed or cut-off run. */
export const SLOW_RUN_MARK = 'slow-run';

/**
 * Runs marked with {@link SLOW_RUN_MARK} and the rest are counted apart. Answers the directories left because
 * another process holds them, such as an engine that outlived its run.
 */
export function sweepRunDirectories(runs: string, kept = KEPT_RUN_DIRECTORIES): string[] {
  if (!existsSync(runs)) {
    return [];
  }
  const held: string[] = [];
  const remove = (entry: string): void => {
    try {
      rmSync(join(runs, entry), { recursive: true, force: true });
    } catch (error) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(errorCode(error) ?? '')) {
        throw error;
      }
      held.push(join(runs, entry));
    }
  };
  const ended: { entry: string; started: number; slow: boolean }[] = [];
  for (const entry of readdirSync(runs)) {
    const named = /^(\d+)-(\d+)$/.exec(entry);
    const pid = Number(named?.[2]);
    if (!Number.isInteger(pid)) {
      remove(entry);
    } else if (!alive(pid)) {
      ended.push({
        entry,
        started: Number(named?.[1]),
        slow: existsSync(join(runs, entry, SLOW_RUN_MARK)),
      });
    }
  }
  ended.sort((a, b) => b.started - a.started);
  for (const slow of [false, true]) {
    for (const { entry } of ended.filter((one) => one.slow === slow).slice(kept)) {
      remove(entry);
    }
  }
  return held;
}

export function heldRunSaid(directory: string): string {
  return `left ${directory}, which another process holds, such as an engine of that run still going`;
}

/** With what held it below [param most] when something did. */
export function roomFor(
  most: number,
  processors: number,
  processorsSaid = `the machine has ${plural(processors, 'processor')}`,
): { engines: number; held: string | undefined } {
  const engines = Math.max(1, Math.min(most, processors));
  return engines >= most ? { engines, held: undefined } : { engines, held: processorsSaid };
}

/** Answered in order. [param run] is given its own lane's number, counting from 0. */
export async function inTurns<T, R>(
  items: readonly T[],
  at: number,
  run: (item: T, index: number, lane: number) => Promise<R>,
): Promise<R[]> {
  const answers: R[] = [];
  // One iterator for every lane, so each item is taken once, by whichever lane is free first.
  const queue = items.entries();
  const lane = async (_: unknown, number: number): Promise<void> => {
    for (const [index, item] of queue) {
      answers[index] = await run(item, index, number);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(at, items.length)) }, lane));
  return answers;
}

export const LANE_FILE = 'lane.json';

/** Written under a temporary name and then renamed, so a reader never sees half of it. */
export function writeLaneFile(directory: string, lane: number, pid: number): void {
  const file = join(directory, LANE_FILE);
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ lane, pid })}\n`);
  renameSync(temporary, file);
}

export function carryLaneFile(from: string, to: string): void {
  const said = readFileSync(join(from, LANE_FILE), 'utf8');
  const temporary = join(to, `${LANE_FILE}.tmp`);
  writeFileSync(temporary, said);
  renameSync(temporary, join(to, LANE_FILE));
}

export interface EngineLaunch {
  readonly godotPath: string;
  readonly projectPath: string;
  readonly deadlineSeconds: number | null;
  readonly running: Set<() => void>;
  readonly cores: number | null;
  readonly sample?: () => Promise<Sample>;
  /** An engine sampled holding more private memory than this is ended. */
  readonly memoryBudgetBytes?: number | null;
  readonly lane?: number;
  readonly windowed?: boolean;
}

/**
 * Taskset execs the command in its own place, so the pid is the engine's. Elsewhere unchanged: Windows
 * holds a process through the helper and macOS cannot.
 */
export function heldToCores(
  cores: number | null,
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): { command: string; args: string[] } {
  return cores === null || platform !== 'linux'
    ? { command, args: [...args] }
    : { command: 'taskset', args: ['-c', `0-${String(cores - 1)}`, command, ...args] };
}

const SETPRIV_PATHS = ['/usr/bin/setpriv', '/bin/setpriv'];

/**
 * Setpriv execs the command in its own place, so the pid is the engine's. Unchanged where Linux has no
 * setpriv and on macOS.
 * Windows ties the engine to the runner through the helper's job.
 */
export function endingWithRunner(
  command: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  setpriv: string | null = SETPRIV_PATHS.find((path) => existsSync(path)) ?? null,
): { command: string; args: string[] } {
  return platform !== 'linux' || setpriv === null
    ? { command, args: [...args] }
    : { command: setpriv, args: ['--pdeathsig', 'KILL', '--', command, ...args] };
}

/**
 * Both streams go into [param log] through one handle, keeping the printed order. The engine is ended after [param silenceSeconds]
 * of silence, the run's deadline, {@link logLimitBytes} printed, or an autoload failing to start. [param silenceIn] gives
 * the silence what was running has earned by its record. An engine that dies as it starts is started again.
 */
export async function watchedEngine(
  launch: EngineLaunch,
  lock: string,
  args: readonly string[],
  directory: string,
  log: string,
  silenceSeconds: number,
  silenceIn?: (printed: RunPrinted) => number,
  shares?: ShareHandoff,
): Promise<EngineEnd> {
  const user = join(directory, 'user');
  const seeded = await seedPipelineCache(user, launch.projectPath, launch.godotPath);
  try {
    return await startedUntilItRuns(
      () => engineWatchedOnce(launch, lock, args, directory, log, silenceSeconds, silenceIn, shares),
      undefined,
      (end) =>
        end.ended === null && end.signal === null && diedAsItStarted(end.code, linesAsPrinted(readLog(log))),
    );
  } finally {
    await keepPipelineCache(user, launch.projectPath, launch.godotPath, undefined, seeded);
  }
}

async function engineWatchedOnce(
  launch: EngineLaunch,
  lock: string,
  args: readonly string[],
  directory: string,
  log: string,
  silenceSeconds: number,
  silenceIn?: (printed: RunPrinted) => number,
  shares?: ShareHandoff,
): Promise<EngineEnd> {
  const user = join(directory, 'user');
  const env = onTheSlot({ ...process.env, APPDATA: user, XDG_DATA_HOME: user }, lock);
  const output = openSync(log, 'w');
  const lane = launch.lane ?? 0;
  const started = await startEngine({ launch, args, directory, lane, output, env });
  if (started.kind === 'refused') {
    return started.end;
  }
  // Windows has the helper write the pid before the engine runs.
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
      // The end of what was scanned, so a marker split between two reads is still found.
      carried: '',
      allowed: { size: -1, seconds: silenceSeconds, clock: silenceSeconds },
      shares,
      shareNumber: 0,
      shareFrom: 0,
      shareTail: Buffer.alloc(0),
      suites: new SuiteCuts(),
      deciding: null,
      failure: undefined,
      peak: undefined,
    };
    await lookedAtUntilItEnds(watch, finished);
    await watch.deciding;
  } catch (error) {
    // Ended before the failure goes on, since nothing else holds a way to end it once this returns.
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

interface HelperFiles {
  readonly error: string;
  readonly how: string;
  readonly pid: string;
  readonly step: string;
  readonly exit: string;
}

interface StartedEngine {
  readonly kind: 'started';
  readonly child: ChildProcess;
  readonly stop: () => void;
  readonly piped: readonly Readable[] | null;
  readonly helper: HelperFiles | null;
}

type Started = StartedEngine | { readonly kind: 'refused'; readonly end: EngineEnd };

interface EngineStart {
  readonly launch: EngineLaunch;
  readonly args: readonly string[];
  readonly directory: string;
  readonly lane: number;
  readonly output: number;
  readonly env: NodeJS.ProcessEnv;
}

async function startEngine(start: EngineStart): Promise<Started> {
  let started: Started | undefined;
  try {
    // Every engine on a desktop of its own, headless too: an engine that fails to start shows a modal alert even with
    // --headless, which on the desktop in use takes the keyboard. The helper also clears the bit that hides a crash.
    started = process.platform === 'win32' ? await startOnHiddenDesktop(start) : startOnThisDesktop(start);
    return started;
  } finally {
    if (started?.kind !== 'started' || started.piped === null) {
      closeSync(start.output);
    }
  }
}

async function startOnHiddenDesktop(start: EngineStart): Promise<Started> {
  const { launch, args, directory, lane, env } = start;
  const where = 'on a desktop of its own';
  const compiled = await ensureHelperCompiled();
  if (compiled !== null) {
    return {
      kind: 'refused',
      end: { code: null, signal: null, ended: `the engine could not be started ${where}: ${compiled}` },
    };
  }
  const how = {
    desktop: launch.windowed === true ? windowedDesktop(lane) : HIDDEN_DESKTOP,
    directory: launch.projectPath,
    endsWithHelper: true,
    scratch: directory,
    stop: join(directory, 'stop'),
    exit: join(directory, 'exit'),
    lane: { file: join(directory, LANE_FILE), number: lane },
    ...(launch.cores === null ? {} : { affinity: (1n << BigInt(launch.cores)) - 1n }),
  };
  // A pipe, copied into the log here: an engine on Windows spends 1.5 to 4 ms on every line written to a file
  // and 0.04 ms on one written to a pipe. The helper hands the engine its stdout for both streams, so lines
  // stay in order.
  let onDesktop: ReturnType<typeof spawnOnDesktop>;
  try {
    onDesktop = spawnOnDesktop(how, launch.godotPath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
      cwd: directory,
    });
  } catch (error) {
    if (error instanceof HelperRefused) {
      return { kind: 'refused', end: { code: null, signal: null, ended: error.message } };
    }
    throw error;
  }
  const helped = onDesktop.child;
  return {
    kind: 'started',
    child: helped,
    stop: () => {
      onDesktop.stop();
    },
    piped: [helped.stdout, helped.stderr].filter((stream): stream is Readable => stream !== null),
    helper: {
      error: onDesktop.files.error,
      how: where,
      pid: onDesktop.files.pid,
      step: onDesktop.files.step,
      exit: onDesktop.files.exit,
    },
  };
}

function startOnThisDesktop(start: EngineStart): StartedEngine {
  const { launch, args, output, env } = start;
  const ending = endingWithRunner(launch.godotPath, args);
  const held = heldToCores(launch.cores, ending.command, ending.args);
  const child = spawnHidden(held.command, held.args, {
    stdio: ['ignore', output, output],
    env,
    cwd: launch.projectPath,
    detached: true,
  });
  return {
    kind: 'started',
    child,
    stop: () => {
      endTree(child);
    },
    piped: null,
    helper: null,
  };
}

function engineAt(started: StartedEngine): number | undefined {
  return started.helper === null ? started.child.pid : helperPid(started.helper.pid);
}

function foundEngine(engine: number): void {
  watching(engine, true);
}

interface Watch {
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
  /** [param clock] bounds the silence on the clock while other work keeps the machine busy. */
  allowed: { size: number; seconds: number; clock: number };
  readonly shares: ShareHandoff | undefined;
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
  // An engine that exited while the sample was taken has no processor time left to read, so its last stretch
  // counts by the clock. The hidden desktop's helper exits a moment after the engine it started.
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

/** An engine taking shares waits on this run at each share's end, so its log is read oftener than it is sampled. */
async function lookedAtUntilItEnds(watch: Watch, finished: { now: boolean }): Promise<void> {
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

export function gigabytes(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(2);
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

/**
 * The engine is not counted silent or late meanwhile, and the next share counts from the moment it is
 * handed over.
 */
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
    // Only what a case has earned by its record stretches on a crowded machine. A hung engine drawing
    // frames uses processor too, so the floor holds on the clock.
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

function endTree(child: ChildProcess): void {
  if (child.pid === undefined) {
    return;
  }
  if (process.platform === 'win32') {
    runHidden('taskkill', ['/T', '/F', '/PID', String(child.pid)]).catch(() => {
      // Gone already.
    });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // Gone already.
  }
}
