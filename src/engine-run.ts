/**
 * One engine run to its end, with what it printed read as it arrives.
 * Streamed rather than collected by execFile, which kills a process that prints past its buffer
 * and reports that as the process failing.
 */

import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { callSignal } from './call-signal.js';
import {
  childBoxNote,
  desktopBoxEnding,
  ensureHelperCompiled,
  type HelperFiles,
  HelperRefused,
  HIDDEN_DESKTOP,
  helperExit,
  helperFailure,
  helperPid,
  spawnOnDesktop,
} from './desktop.js';
import { inASlot, onTheSlot } from './engine-slots.js';
import { countedBy, nowSeconds, type Sample, Spent, sampled, watching } from './engine-spent.js';
import { errorMessage } from './errors.js';
import { GameLog } from './game-log.js';
import type { SpawnedGame } from './godot-process.js';
import { discard, scratchDirectory } from './scratch.js';
import { type ChildProcess, type SpawnOptions, spawnHidden } from './spawn.js';
import {
  CONSOLE_CLOSED,
  diedAsItStarted,
  ENGINE_STARTS,
  START_RETRY_MS,
  START_WINDOW_MS,
} from './start-race.js';
import { windowsStatusOf } from './suite-judge.js';
import { holdChildExit } from './whole-exit.js';

export interface EngineRun {
  readonly log: GameLog;
  readonly exitCode: number | null;
  readonly exitSignal: string | null;
  readonly failure: string | null;
  readonly crashedStarts?: number;
}

export { CONSOLE_CLOSED, ENGINE_STARTS };

/**
 * True for an engine that died as it started: a Windows exception status before any line, or after its banner alone
 * (the engine's other threads can get the banner out first). It never reached the project, so a second
 * start repeats nothing.
 */
export function crashedAtStart(run: EngineRun): boolean {
  return (
    run.failure === null && run.exitSignal === null && diedAsItStarted(run.exitCode, linesOfLog(run.log))
  );
}

/** Within {@link START_WINDOW_MS} of its start only, since output is no proof of how far a longer run got. */
export function diedAtStartOf(game: SpawnedGame): boolean {
  return (
    game.exitSignal === null &&
    (game.endedAt ?? Date.now()) - game.startedAt <= START_WINDOW_MS &&
    diedAsItStarted(game.exitCode, linesOfLog(game.log))
  );
}

/** It keeps a line with its severity word cut off, so one that was not info gets it back. */
function linesOfLog(log: GameLog): string[] {
  return log
    .everything()
    .flatMap((entry) => [
      entry.severity === 'info' ? entry.text : `${entry.severity}: ${entry.text}`,
      ...entry.detail,
    ]);
}

/** A cancelled call is not started again. */
export async function startedUntilItRuns<Ran extends { readonly crashedStarts?: number }>(
  start: () => Promise<Ran>,
  signal: AbortSignal | undefined,
  crashed: (ran: Ran) => boolean,
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((done) => {
      setTimeout(done, ms);
    }),
): Promise<Ran> {
  for (let started = 1; ; started += 1) {
    const ran = await start();
    if (started >= ENGINE_STARTS || signal?.aborted === true || !crashed(ran)) {
      return started === 1 ? ran : { ...ran, crashedStarts: started - 1 };
    }
    await sleep(START_RETRY_MS * 2 ** (started - 1));
  }
}

interface RunOptions {
  readonly timeout?: { readonly ms: number; readonly said: string };
  readonly sample?: () => Promise<Sample>;
  /** Windows only: starts the engine on the hidden desktop, where a window neither shows nor takes the keyboard. */
  readonly desktop?: { readonly directory: string; readonly scratch: string };
  readonly project?: string;
  readonly slotless?: boolean;
}

const ENGINE_PID_WAIT_MS = 10;

const MEASURE_MS = 1000;

/**
 * Runs the engine in an engine slot, so it counts against the same budget as every gate on the machine.
 * The timeout starts with the engine and counts its own processor time while other work crowds the machine,
 * up to eight times the timeout on the clock. A start that crashes is repeated on the same slot.
 */
export async function runEngine(
  executable: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<EngineRun> {
  const signal = callSignal();
  if (options.desktop !== undefined || process.platform === 'win32') {
    const compiled = await ensureHelperCompiled();
    if (compiled !== null) {
      return {
        log: new GameLog(),
        exitCode: null,
        exitSignal: null,
        failure: `it could not be started${options.desktop === undefined ? '' : ' on a desktop of its own'}: ${compiled}`,
      };
    }
  }
  try {
    return await inASlot(
      (lock) =>
        startedUntilItRuns(() => runStarted(executable, args, lock, options, signal), signal, crashedAtStart),
      options.project,
      options.slotless,
    );
  } catch (error) {
    const said = errorMessage(error);
    return {
      log: new GameLog(),
      exitCode: null,
      exitSignal: null,
      failure:
        signal?.aborted === true ? 'the call was cancelled' : `it could not take an engine slot: ${said}`,
    };
  }
}

/** A crashed run's exit code is read from the exit file alone. */
interface Launch {
  readonly child: ChildProcess;
  readonly files: HelperFiles | null;
  readonly scratch: string | null;
}

function launchOf(
  executable: string,
  args: readonly string[],
  lock: string | null,
  desktop: RunOptions['desktop'],
  signal: AbortSignal | undefined,
): Launch {
  const options: SpawnOptions = {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: lock === null ? process.env : onTheSlot(process.env, lock),
    ...(signal === undefined ? {} : { signal }),
  };
  if (desktop === undefined && process.platform !== 'win32') {
    return { child: spawnHidden(executable, args, options), files: null, scratch: null };
  }
  // On Windows every engine starts through the helper, which puts it in its named job.
  const scratch = desktop?.scratch ?? scratchDirectory('desktop');
  let started: ReturnType<typeof spawnOnDesktop>;
  try {
    started = spawnOnDesktop(
      {
        ...(desktop === undefined ? {} : { desktop: HIDDEN_DESKTOP }),
        directory: desktop?.directory ?? process.cwd(),
        endsWithHelper: true,
        ...(desktop === undefined ? { separateErrors: true } : {}),
        scratch,
        exit: join(scratch, 'exit'),
      },
      executable,
      args,
      options,
    );
  } catch (error) {
    if (desktop === undefined) {
      discard(scratch);
    }
    throw error;
  }
  return {
    child: started.child,
    files: started.files,
    scratch: desktop === undefined ? scratch : null,
  };
}

interface RunState {
  pid: number | undefined;
  failure: string | null;
  closed: boolean;
}

async function killPastTimeout(
  child: { kill(): boolean },
  timeout: { readonly ms: number; readonly said: string },
  sample: () => Promise<Sample>,
  state: RunState,
  noticeEngine: () => void,
  engineNoticed: Promise<void>,
): Promise<void> {
  // Counted from the reading that has the engine's pid, so the start through the helper is not charged to it.
  await engineNoticed;
  const spent = new Spent(nowSeconds(), await sample(), state.pid);
  while (!state.closed) {
    await delay(MEASURE_MS);
    noticeEngine();
    spent.counted(await sample(), state.pid);
    const at = nowSeconds();
    const past = spent.past(timeout.ms / 1000, at);
    if (past !== null) {
      state.failure ??= `it ran past its ${timeout.said}${countedBy(spent, past, at)}`;
      child.kill();
      return;
    }
  }
}

/** Null for an engine started without the helper. */
function desktopFailure(files: HelperFiles | null, log: GameLog, desktop: boolean): string | null {
  if (files === null) {
    return null;
  }
  const helperSaid = helperFailure(files.error);
  if (helperSaid !== null) {
    return `it could not be started${desktop ? ' on a desktop of its own' : ''}: ${helperSaid}`;
  }
  const ended = desktopBoxEnding(log.all);
  const note = ended === null ? childBoxNote(log.all) : null;
  if (note !== null) {
    log.record('warning', note);
  }
  return ended;
}

/** A helper that could not start the engine exits with a code of its own, which is no engine's. */
function engineExitCode(files: HelperFiles | null, told: number | null): number | null {
  if (files === null) {
    return told;
  }
  return helperFailure(files.error) === null ? helperExit(files.exit, told) : null;
}

/**
 * Settles on `close` rather than `exit`, since the streams can still hold the last lines a verdict reads.
 * Node emits `close` after a failed start and an abort too.
 */
function runStarted(
  executable: string,
  args: readonly string[],
  lock: string | null,
  options: RunOptions,
  signal: AbortSignal | undefined,
): Promise<EngineRun> {
  return new Promise((resolve) => {
    const log = new GameLog();
    let launched: Launch;
    try {
      launched = launchOf(executable, args, lock, options.desktop, signal);
    } catch (error) {
      if (!(error instanceof HelperRefused)) {
        throw error;
      }
      resolve({ log, exitCode: null, exitSignal: null, failure: error.message });
      return;
    }
    const { child, files, scratch } = launched;
    const whole = holdChildExit(child);
    const engineAt = (): number | undefined => (files === null ? child.pid : helperPid(files.pid));
    child.stdout?.on('data', (chunk: Buffer) => {
      log.append('stdout', chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      log.append('stderr', chunk);
    });
    const state: RunState = { pid: engineAt(), failure: null, closed: false };
    const found = (engine: number): void => {
      watching(engine, true);
    };
    const noticeEngine = (): void => {
      if (state.pid !== undefined) {
        return;
      }
      state.pid = engineAt();
      if (state.pid !== undefined) {
        found(state.pid);
      }
    };
    if (state.pid !== undefined) {
      found(state.pid);
    }
    // Through the helper the engine's pid is written a moment after the start.
    const noticed = (async (): Promise<void> => {
      while (state.pid === undefined && !state.closed) {
        await delay(ENGINE_PID_WAIT_MS);
        noticeEngine();
      }
    })();
    const { timeout } = options;
    if (timeout !== undefined && child.pid !== undefined) {
      void killPastTimeout(child, timeout, options.sample ?? sampled, state, noticeEngine, noticed);
    }
    child.on('error', (error) => {
      state.failure ??=
        error.name === 'AbortError' ? 'the call was cancelled' : `it could not be started: ${error.message}`;
    });
    child.on('close', (code, closedBy) => {
      state.closed = true;
      if (state.pid !== undefined) {
        watching(state.pid, false);
      }
      log.finish();
      // A process that never started has a libuv error number where its exit code would be.
      const started = child.pid !== undefined;
      const told = started ? whole(code) : null;
      state.failure ??= desktopFailure(files, log, options.desktop !== undefined);
      // Read before the helper's files are discarded.
      const exitCode = engineExitCode(files, told);
      discard(scratch);
      resolve({
        log,
        exitCode,
        exitSignal: closedBy,
        failure: state.failure,
      });
    });
  });
}

/** A runtime that keeps only the low byte, as Bun does, turns an access violation into a plain 5. */
export function exitCodeText(code: number | null): string {
  if (code === null) {
    return 'exit code unknown';
  }
  if (code < 0xc0000000) {
    return `exit code ${code}`;
  }
  return `exit code 0x${code.toString(16).toUpperCase()}, ${windowsStatusOf(code)?.meaning ?? 'a Windows error status'}`;
}

export function howItEnded(
  run: Pick<EngineRun, 'exitCode' | 'exitSignal' | 'failure' | 'crashedStarts'> & {
    readonly log?: GameLog;
  },
): string {
  if (run.failure !== null) {
    return run.exitSignal === null ? run.failure : `ended by ${run.exitSignal}, because ${run.failure}`;
  }
  if (run.exitSignal !== null) {
    return `ended by ${run.exitSignal}`;
  }
  const crashed = run.crashedStarts ?? 0;
  const code = exitCodeText(run.exitCode);
  if (crashed === 0) {
    return code;
  }
  // The last start is read from its own output, since it can have run and printed.
  const lines = run.log === undefined ? null : linesOfLog(run.log);
  if (lines === null || !diedAsItStarted(run.exitCode, lines)) {
    const earlier = crashed === 1 ? 'start' : `${String(crashed)} starts`;
    return `${code}, and the ${earlier} before it died as ${crashed === 1 ? 'it' : 'they'} started, printing nothing past the banner`;
  }
  if (lines.length === 0) {
    return `${code}, and printed nothing on any of its ${String(crashed + 1)} starts`;
  }
  // One line is the banner, and only the status of the race is started again on that.
  return `${code}, and died as it started on each of its ${String(crashed + 1)} starts, printing nothing past its banner. Either the engine's start race or a library the project loads causes that`;
}
