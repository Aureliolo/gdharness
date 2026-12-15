/** Spawning a game the server owns, holding it, and keeping its transcript. */

import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { callSignal } from '../call-signal.js';
import {
  type DesktopStart,
  ensureHelperCompiled,
  type HelperFiles,
  HelperRefused,
  HIDDEN_DESKTOP,
  helperExit,
  helperFailure,
  helperPid,
  spawnOnDesktop,
} from '../desktop.js';
import { onTheSlot, slotForCall, slotForStart } from '../engine-slots.js';
import { GameLog } from '../game-log.js';
import type { GodotProcess, SpawnedGame } from '../godot-process.js';
import { launchOutsideTheTree } from '../outside.js';
import { openTranscript, profilePath, readRunRecord, sweepTranscripts } from '../run-record.js';
import { discard, scratchDirectory } from '../scratch.js';
import { PROFILE_FROM_START } from '../script-profile.js';
import type { GodotServer } from '../server.js';
import { type SpawnOptions, spawnHidden, unstartedChild } from '../spawn.js';
import { holdChildExit } from '../whole-exit.js';
import { breakpointsForAGame } from './language-servers.js';
import { noteTheLatestRun, servedBy } from './run-identity.js';

const STREAMS_GRACE_MS = 2_000;

/** Off Windows null. Without [param onDesktop] it runs on the desktop in use with a scratch folder, returned as `ownScratch` to remove. */
function startedByHelper(
  godotPath: string,
  cmdArgs: string[],
  env: NodeJS.ProcessEnv | undefined,
  onDesktop: { readonly directory: string; readonly files: HelperFiles } | undefined,
): { helped: DesktopStart | null; ownScratch: string | null } {
  const options: SpawnOptions = { stdio: ['ignore', 'pipe', 'pipe'], env: env ?? process.env };
  if (onDesktop !== undefined) {
    const helped = spawnOnDesktop(
      {
        desktop: HIDDEN_DESKTOP,
        directory: onDesktop.directory,
        scratch: dirname(onDesktop.files.spec),
        stop: onDesktop.files.stop,
        exit: onDesktop.files.exit,
      },
      godotPath,
      cmdArgs,
      options,
    );
    return { helped, ownScratch: null };
  }
  if (process.platform !== 'win32') {
    return { helped: null, ownScratch: null };
  }
  const ownScratch = scratchDirectory('desktop');
  try {
    const helped = spawnOnDesktop(
      {
        directory: process.cwd(),
        endsWithHelper: true,
        separateErrors: true,
        scratch: ownScratch,
        exit: join(ownScratch, 'exit'),
      },
      godotPath,
      cmdArgs,
      options,
    );
    return { helped, ownScratch };
  } catch (error) {
    discard(ownScratch);
    throw error;
  }
}

/** Ended before it began, with the reason in its log, so callers answer it as any failed start. */
function refusedStart(
  said: string,
): SpawnedGame & { readonly settled: Promise<void>; readonly stop: () => void } {
  const log = new GameLog();
  log.record('error', `the engine could not be started: ${said}`);
  return {
    process: unstartedChild(),
    pid: null,
    log,
    transcript: null,
    readOffset: 0,
    projectPath: null,
    startedAt: Date.now(),
    endedAt: Date.now(),
    exitCode: 1,
    exitSignal: null,
    throughEditor: false,
    brokeOn: null,
    neverStarted: true,
    settled: Promise.resolve(),
    stop: () => undefined,
  };
}

const ENGINE_PID_WAIT_MS = 10;

/**
 * For runs a caller is waiting on. They are held rather than detached on purpose: the answer belongs to the call
 * that asked, and an engine outliving its only reader would never be ended.
 */
export async function spawnGame(
  server: GodotServer,
  godotPath: string,
  cmdArgs: string[],
  env?: NodeJS.ProcessEnv,
  onDesktop?: { readonly directory: string; readonly files: HelperFiles },
  log?: GameLog,
): Promise<SpawnedGame & { readonly settled: Promise<void>; readonly stop: () => void }> {
  if (onDesktop === undefined && process.platform === 'win32') {
    const compiled = await ensureHelperCompiled();
    if (compiled !== null) {
      throw new Error(`the engine could not be started: ${compiled}`);
    }
  }
  // In one of the machine's engine slots, given back once the log is whole, so the caller's limit counts the
  // engine's time and not the wait.
  const held = await slotForCall();
  try {
    const run = spawnHeld(
      server,
      godotPath,
      cmdArgs,
      onTheSlot(env ?? process.env, held.lock),
      onDesktop,
      log,
    );
    void run.settled.finally(held.release);
    if (run.engineFiles !== undefined) {
      await engineKnown(run, run.engineFiles);
    }
    return run;
  } catch (error) {
    held.release();
    if (error instanceof HelperRefused) {
      return refusedStart(error.message);
    }
    throw error;
  }
}

async function engineKnown(run: SpawnedGame, files: HelperFiles): Promise<void> {
  while (run.exitCode === null && run.exitSignal === null) {
    const pid = helperPid(files.pid);
    if (pid !== undefined) {
      run.pid = pid;
      return;
    }
    await delay(ENGINE_PID_WAIT_MS);
  }
  const pid = helperPid(files.pid);
  if (pid !== undefined) {
    run.pid = pid;
  }
}

function spawnHeld(
  server: GodotServer,
  godotPath: string,
  cmdArgs: string[],
  env?: NodeJS.ProcessEnv,
  onDesktop?: { readonly directory: string; readonly files: HelperFiles },
  given?: GameLog,
): SpawnedGame & {
  readonly settled: Promise<void>;
  readonly stop: () => void;
  readonly engineFiles?: HelperFiles;
} {
  // Through the helper the child is the helper, so ending it would leave the engine running on a desktop
  // nobody sees. The helper is asked to end the engine instead.
  const { helped, ownScratch } = startedByHelper(godotPath, cmdArgs, env, onDesktop);
  const exitFile = helped?.files.exit;
  const child =
    helped === null
      ? spawnHidden(godotPath, cmdArgs, {
          stdio: ['ignore', 'pipe', 'pipe'],
          ...(env ? { env } : {}),
        })
      : helped.child;
  const whole = holdChildExit(child);
  const stop = (): void => {
    if (helped === null) {
      child.kill();
    } else {
      helped.stop();
    }
  };
  // A caller who cancelled is no longer the reader this run is held for, so it ends with the call.
  const cancelled = callSignal();
  if (cancelled !== undefined) {
    const end = (): void => {
      if (child.exitCode === null && child.signalCode === null) {
        server.logDebug(
          `The call waiting on pid ${(helped === null ? child.pid : helped.pid()) ?? 'unknown'} was cancelled, so it is being ended.`,
        );
        stop();
      }
    };
    if (cancelled.aborted) {
      end();
    } else {
      cancelled.addEventListener('abort', end, { once: true });
      child.once('exit', () => {
        cancelled.removeEventListener('abort', end);
      });
    }
  }
  const log = given ?? new GameLog();
  const started: SpawnedGame = {
    process: child,
    pid: child.pid ?? null,
    log,
    transcript: null,
    readOffset: 0,
    projectPath: null,
    startedAt: Date.now(),
    exitCode: null,
    exitSignal: null,
    throughEditor: false,
    brokeOn: null,
  };
  child.stdout?.on('data', (data: Buffer) => {
    log.append('stdout', data);
  });
  child.stderr?.on('data', (data: Buffer) => {
    log.append('stderr', data);
  });
  child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
    server.logDebug(`Godot process exited with code ${code ?? 'none'}, signal ${signal ?? 'none'}`);
    started.exitCode = exitFile === undefined ? whole(code) : helperExit(exitFile, whole(code));
    started.exitSignal = code === null ? signal : null;
    started.endedAt = Date.now();
    // Read as the exit is seen: under Bun both streams close before it, and the helper's folder is removed after.
    if (helped !== null && helperPid(helped.files.pid) === undefined) {
      const said = helperFailure(helped.files.error);
      if (said !== null) {
        log.record('error', `the engine could not be started: ${said}`);
        started.neverStarted = true;
      }
    }
  });
  child.on('error', (err: Error) => {
    console.error('Failed to start Godot process:', err);
    log.append('stderr', `${err.message}\n`);
    started.exitCode = -1;
  });
  // The log is whole only once both streams close, which `exit` does not promise: the last lines are the
  // summary or the boot error. Two seconds past the exit at most, since a child the engine left running holds the pipe.
  const settled = new Promise<void>((resolve) => {
    let open = 2;
    const done = (): void => {
      log.finish();
      resolve();
    };
    const closed = (): void => {
      open -= 1;
      if (open === 0) {
        done();
      }
    };
    child.stdout?.once('close', closed);
    child.stderr?.once('close', closed);
    child.once('exit', () => {
      setTimeout(done, STREAMS_GRACE_MS).unref();
    });
    child.once('error', () => {
      done();
    });
  });
  if (ownScratch !== null) {
    const ended = new Promise<void>((resolve) => {
      child.once('exit', () => {
        resolve();
      });
      child.once('error', () => {
        resolve();
      });
    });
    void Promise.all([settled, ended]).then(() => {
      discard(ownScratch);
    });
  }
  return Object.assign(started, {
    settled,
    stop,
    ...(ownScratch === null || helped === null ? {} : { engineFiles: helped.files }),
  });
}

/**
 * For `editor_run start`: the run keeps going and printing while the server is restarted, which kills an ordinary
 * child. Output goes to a file, since a pipe with no reader fills and blocks the writer, and the file is read by
 * offset by the next server.
 */
export async function launchKeptGame(
  server: GodotServer,
  godotPath: string,
  cmdArgs: string[],
  projectPath: string,
  env: NodeJS.ProcessEnv | undefined,
  desktop: string | undefined,
  profiled: boolean,
  debugged: boolean,
  engineCalls: boolean,
  slotWaitMs: number,
  savesIn?: string,
  engineVersion?: string,
): Promise<GodotProcess | { error: string; readonly busy?: true }> {
  // In an engine slot like every engine started for a call. The keeper takes the lock over once it has handed the
  // pid back and frees it when the run ends. One the keeper never took over names this server, which frees it.
  const slot = await slotForStart(slotWaitMs);
  if ('busy' in slot) {
    return { error: slot.busy, busy: true };
  }
  // From the slot rather than the call, since the wait to announce is counted from here.
  const startedAt = Date.now();
  const transcript = openTranscript(startedAt);
  closeSync(transcript.fd);
  // Through a launcher and a keeper, since the harness kills this server's process tree at every reconnect,
  // however detached. The keeper is the game's parent and writes its record and exit.
  const profile = profiled ? profilePath(transcript.path) : undefined;
  const gameEnv = onTheSlot(
    profiled ? { ...(env ?? process.env), [PROFILE_FROM_START]: '1' } : (env ?? process.env),
    slot.lock,
  );
  let launched: Awaited<ReturnType<typeof launchOutsideTheTree>>;
  try {
    launched = await launchOutsideTheTree({
      command: godotPath,
      args: cmdArgs,
      env: gameEnv,
      run: {
        transcript: transcript.path,
        startedAt,
        projectPath,
        ...(savesIn === undefined ? {} : { savesIn }),
        ...servedBy(server),
        serverPid: process.pid,
        ...profileOfAKeptRun(profile, engineCalls),
        ...(debugged ? { breakpoints: breakpointsForAGame(server, projectPath) } : { debugged: false }),
        ...(engineVersion === undefined ? {} : { engineVersion }),
        slot: { lock: slot.lock },
      },
      ...(desktop === undefined ? {} : { desktop }),
    });
  } catch (error) {
    slot.release();
    throw error;
  }
  if ('error' in launched) {
    slot.release();
    return launched;
  }
  slot.leave();
  const startedBy = Date.now();
  await noteTheLatestRun(server, { projectPath, pid: launched.pid, startedAt });
  sweepTranscripts();
  const keeper = keeperOfTheLaunch(projectPath, savesIn, startedAt, launched.pid);
  return {
    pid: launched.pid,
    log: new GameLog(),
    transcript: transcript.path,
    readOffset: 0,
    projectPath,
    ...(savesIn === undefined ? {} : { savesIn }),
    startedAt,
    startedBy,
    ...(keeper === undefined ? {} : { keeper }),
    ...(profile === undefined ? {} : { profile }),
    ...(debugged ? {} : { exported: true as const }),
    command: godotPath,
    exitCode: null,
    exitSignal: null,
    throughEditor: false,
    brokeOn: null,
  };
}

function profileOfAKeptRun(
  profile: string | undefined,
  engineCalls: boolean,
): { profile?: string; engineCalls?: boolean } {
  return {
    ...(profile === undefined ? {} : { profile }),
    ...(profile !== undefined && engineCalls ? { engineCalls } : {}),
  };
}

function keeperOfTheLaunch(
  projectPath: string,
  savesIn: string | undefined,
  startedAt: number,
  pid: number,
): string | undefined {
  const noted = readRunRecord(projectPath, undefined, savesIn);
  return noted?.startedAt === startedAt &&
    (noted.pid === pid || (noted.restartedFrom ?? []).some((one) => one.pid === pid))
    ? noted.keeper
    : undefined;
}

/** By offset, since the file may be written by a process this server did not start, before it was running. */
export function drainTranscript(game: GodotProcess): void {
  if (game.transcript === null) {
    return;
  }
  let handle: number;
  try {
    handle = openSync(game.transcript, 'r');
  } catch {
    // A missing or swept transcript answers as a run that printed nothing.
    return;
  }
  try {
    const size = fstatSync(handle).size;
    if (size <= game.readOffset) {
      return;
    }
    const buffer = Buffer.alloc(size - game.readOffset);
    const read = readSync(handle, buffer, 0, buffer.length, game.readOffset);
    game.readOffset += read;
    game.log.append('transcript', buffer.subarray(0, read));
  } finally {
    closeSync(handle);
  }
}
