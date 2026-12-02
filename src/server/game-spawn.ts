/** Spawning a game the server owns, holding it, and keeping its transcript. */

import { appendFileSync, closeSync, fstatSync, openSync, readSync } from 'node:fs';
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
import { onTheSlot, slotForCall } from '../engine-slots.js';
import { errorMessage } from '../errors.js';
import { GameLog } from '../game-log.js';
import type { GodotProcess, SpawnedGame } from '../godot-process.js';
import { launchOutsideTheTree } from '../outside.js';
import { openTranscript, profilePath, readRunRecord, sweepTranscripts } from '../run-record.js';
import { CONSOLE_BOUNDARY } from '../runtime-client.js';
import { discard, scratchDirectory } from '../scratch.js';
import { PROFILE_FROM_START } from '../script-profile.js';
import type { GodotServer } from '../server.js';
import { type SpawnOptions, spawnHidden, unstartedChild } from '../spawn.js';
import { holdChildExit } from '../whole-exit.js';
import { drainErrorReport } from './editor-play.js';
import { noteTheLatestRun, servedBy } from './game-adopt.js';
import { playedRun } from './game-pick.js';
import { breakpointsForAGame } from './language-servers.js';

/** How long past its exit a run's output is waited for when something else still holds its pipes. */
const STREAMS_GRACE_MS = 2_000;

/**
 * The engine started through the desktop helper, or null off Windows. On the hidden desktop when
 * [param onDesktop] names it, and otherwise on the desktop in use with a scratch folder of its own,
 * returned as `ownScratch` for the caller to remove.
 */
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
    // A helper that cannot be run throws here, before any exit is there to remove the folder after.
    discard(ownScratch);
    throw error;
  }
}

/**
 * A run for an engine whose helper the system would not run: ended before it began, with the reason
 * in its log and no process behind it, so the callers answer it as any start that failed.
 */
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

/** How often the pid a helper writes for its engine is looked for. */
const ENGINE_PID_WAIT_MS = 10;

/**
 * Appends one console line to the editor-played run's own file, if there is one to write to.
 *
 * Failures are swallowed rather than raised: this runs on a socket event with no caller to
 * answer, and the buffer still has the line for whoever polls next.
 */
export function writeToTranscript(server: GodotServer, line: string): void {
  const run = playedRun(server);
  if (run?.throughEditor !== true) {
    return;
  }
  // From the boundary on the report holds this line too, in order with the errors, and it is
  // already on disk: the game writes it there before the adapter sends it.
  if (run.consoleFromReport === true || line.startsWith(CONSOLE_BOUNDARY)) {
    drainErrorReport(server, run, line);
    if (run.consoleFromReport === true) {
      return;
    }
  }
  if (run.transcript === null) {
    return;
  }
  try {
    appendFileSync(run.transcript, line.endsWith('\n') ? line : `${line}\n`);
  } catch (error) {
    server.logDebug(`Could not write an editor-played run's transcript: ${errorMessage(error)}`);
  }
}

/**
 * The engine as a child process, with everything it prints read into a log as it comes.
 *
 * For the runs a caller is waiting on: a test tier, a boot check. These are held rather than
 * detached on purpose. The answer is the point of them, and an answer belongs to the call that
 * asked, so a server that goes away mid-run takes the only reader with it. Outliving it would
 * leave an engine nobody is reading and nobody will ever end.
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
  // In one of the machine's engine slots, taken before the engine starts and given back once its
  // log is whole, so the caller's own limit counts the engine's time and not the wait. [param
  // project] is the project the run is of, which gives the slot its repository and priority.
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
    // The pid callers read is the engine's, which the helper writes down once it has started it.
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

/** Waits until the helper has written the pid of [param run]'s engine, or has ended without. */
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
  /** The helper's files, for an engine it started on the desktop in use. */
  readonly engineFiles?: HelperFiles;
} {
  // Through the helper the child is the helper, and ending it would leave the engine running on a
  // desktop nobody can see, so the helper is asked to end the engine instead. On Windows an
  // engine on the desktop in use goes through the helper too, which puts it in its named job.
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
  // The same reasoning at the other end of the call: a caller who cancelled is no longer the
  // reader this run is held for, so it is ended with the call rather than at its own timeout.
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
    // Read here, as the exit is seen: under Bun both streams close before it, and the folder the
    // helper wrote its cause in is removed once they have. The exit code alone names nothing.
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
  // The log is whole once both streams have closed, which Node does not promise by `exit`: the
  // last lines can still be in the pipe, and they are the summary, the last case's failure, or
  // the error a boot ended on. Two seconds past the exit at most, because a child the engine
  // started and left running holds the pipe open for as long as it lives.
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
  // The same object the handlers above write the exit into, not a copy of it.
  return Object.assign(started, {
    settled,
    stop,
    ...(ownScratch === null || helped === null ? {} : { engineFiles: helped.files }),
  });
}

/**
 * The engine as a process of its own, printing into a file this server reads rather than into
 * a pipe this server holds.
 *
 * For `editor_run start`, whose whole promise is a run that keeps going and keeps printing
 * while the caller does other things. The harness restarts this server whenever it likes, and
 * an ordinary child goes down with its parent: a bench forty minutes into a sweep was killed
 * twice in one session by a reconnect nobody asked for. Detaching is what makes the run the
 * operating system's rather than this process's.
 *
 * Its output goes to a file for that reason and one more. A pipe with no reader fills and then
 * blocks whatever is writing into it, so surviving the server down a pipe would only trade a
 * killed run for a wedged one. A file is read by offset whenever somebody asks, which is also
 * what leaves the bytes there for the next server to read.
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
  savesIn?: string,
): Promise<GodotProcess | { error: string }> {
  // In one of the machine's engine slots, like every engine started for a call. The keeper takes
  // the lock over once it has handed the game's pid back, and gives it back when the run ends,
  // since the run outlives this server. So a started run leaves the lock to it, and one the keeper
  // never took over names this server, which frees it by going.
  const slot = await slotForCall();
  // From the slot rather than the call, since the wait to announce is counted from here: counted
  // from the call, a 24-minute wait for a slot spent the whole of it before the engine began.
  const startedAt = Date.now();
  const transcript = openTranscript(startedAt);
  // The keeper opens it again for the game. This server only ever reads it.
  closeSync(transcript.fd);
  // Through a launcher and a keeper rather than as this server's child. The harness ends a server
  // by killing its process tree at every reconnect, and a run spawned here went with it however
  // detached it was. The keeper is the game's parent, writes its record and its exit, and is
  // nobody's child here once the launcher has gone.
  const profile = profiled ? profilePath(transcript.path) : undefined;
  // A profiled game is told so, and holds its start until the keeper's switch reaches it.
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

/** The profile fields of a kept run's launch record: none for a run that is not profiled. */
function profileOfAKeptRun(
  profile: string | undefined,
  engineCalls: boolean,
): { profile?: string; engineCalls?: boolean } {
  return {
    ...(profile === undefined ? {} : { profile }),
    ...(profile !== undefined && engineCalls ? { engineCalls } : {}),
  };
}

/** The keeper the run note names for the game launched as [param pid], when it names one. */
function keeperOfTheLaunch(
  projectPath: string,
  savesIn: string | undefined,
  startedAt: number,
  pid: number,
): string | undefined {
  // Written by the keeper before it handed the pid back.
  const noted = readRunRecord(projectPath, undefined, savesIn);
  // Or the note of a game that has already restarted itself, which names the keeper all the same.
  return noted?.startedAt === startedAt &&
    (noted.pid === pid || (noted.restartedFrom ?? []).some((one) => one.pid === pid))
    ? noted.keeper
    : undefined;
}

/**
 * Read whatever the run has printed since this was last asked.
 *
 * By offset rather than by watching, because the file is written by a process this server may
 * not have started and may not have been running when the lines were printed. Reading from
 * where it left off is the same act whether the run is this server's or one it has picked up.
 */
export function drainTranscript(game: GodotProcess): void {
  if (game.transcript === null) {
    return;
  }
  let handle: number;
  try {
    handle = openSync(game.transcript, 'r');
  } catch {
    // A transcript that is not there yet, or has been swept: neither is worth failing a read
    // of the log over, and both answer the same as a run that has printed nothing.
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
