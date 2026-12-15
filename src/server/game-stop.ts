/** Ending a played game by closing it, signalling it or asking the editor or the keeper. */

import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../alive.js';
import { errorCode, errorMessage } from '../errors.js';
import type { GodotProcess } from '../godot-process.js';
import { IDLE_STOP_MINUTES, IDLE_STOP_SETTING, idleStopMinutes, usesTheGame } from '../idle-close.js';
import { askTheKeeperToStop } from '../keeper-channel.js';
import { waitFromEnv } from '../launch.js';
import { isSameDirectory } from '../paths.js';
import { clearRunRecord, runningAs, whyNotStillTheRecordedRun } from '../run-record.js';
import { runtimeRequest, runtimesAnnounced } from '../runtime-client.js';
import type { GodotServer } from '../server.js';
import { asParams, readBoolean } from '../tool-args.js';
import { handleViaBridge } from './bridge-calls.js';
import { editorPlayingState } from './editor-connection.js';
import { exited, stillRunning } from './run-facts.js';
import { announcedPidOf, ourProject } from './run-identity.js';
import { untilTheExitIsRecorded } from './run-polling.js';

/** Ten seconds covers a windowed engine closing its renderer on a loaded machine. GDHARNESS_STOP_WAIT_MS sets another. */
export function stopWaitMs(): number {
  return waitFromEnv('GDHARNESS_STOP_WAIT_MS', 10_000);
}

/** A keeper is already running and only ends what it holds, so one silent past this will not answer. */
const KEEPER_ANSWER_MS = 15_000;

/**
 * Answering at once said a process was ended while it still held the game's directory, which Windows cannot remove.
 * Under the Windows console build the run's process is a wrapper that goes first, so the announced pid is used.
 */
export async function untilGone(pids: readonly number[], withinMs = stopWaitMs()): Promise<boolean> {
  const gone = (): boolean => pids.every((pid) => !alive(pid));
  const deadline = Date.now() + withinMs;
  while (!gone() && Date.now() < deadline) {
    await delay(50);
  }
  return gone();
}

/**
 * A game's own close may save, and a windowed engine takes a while to put its renderer down. The runtime answers in
 * the frame it reads the request, so only a game at a breakpoint stays silent. GDHARNESS_CLOSE_WAIT_MS sets another.
 */
function closeWaitMs(): number {
  return waitFromEnv('GDHARNESS_CLOSE_WAIT_MS', 10_000);
}

/**
 * Null when they exited, otherwise why the game has to be ended another way. Ending by process runs no close,
 * so a game keeping a crash mark read every stopped run as a crash. Only a runtime announced for
 * [param projectPath]: a pid is not an identity and a close ends a game as a kill does.
 */
export async function closeLikeAPlayer(
  announced: number,
  alsoGoing: readonly number[],
  projectPath: string | null,
): Promise<string | null> {
  const endpoint = runtimesAnnounced().running.find((one) => one.pid === announced);
  if (endpoint === undefined) {
    return 'its game had no runtime listening to be asked';
  }
  if (projectPath !== null && !isSameDirectory(endpoint.project.path, projectPath)) {
    return `the runtime announced under pid ${announced} is a game of ${endpoint.project.path}, not of this run's project`;
  }
  const asked = await runtimeRequest(endpoint, 'close_game', {}, closeWaitMs());
  if (!asked.ok) {
    return asked.reason === 'error'
      ? `its runtime refused the close (${asked.message})`
      : `its runtime did not answer the close within ${closeWaitMs() / 1000} seconds, as a game held at a breakpoint or stuck in a frame does not`;
  }
  if (await untilGone([announced, ...alsoGoing], closeWaitMs())) {
    return null;
  }
  return asked.payload['acceptsQuit'] === false
    ? `it was asked to close and was still running ${closeWaitMs() / 1000} seconds later. Its tree does not quit on a close by itself (auto_accept_quit is off), so its own handling of the close decides`
    : `it was asked to close and was still running ${closeWaitMs() / 1000} seconds later`;
}

/** How often the server looks for a game nobody has called. */
const FORGOTTEN_LOOK_MS = 5_000;
/** A stop can outlast a look, and a second stop of the same run would signal it twice. */
const stoppingForgotten = new WeakSet<GodotProcess>();

/**
 * Stops each run out of sight that has had no call using a game for its project's idle minutes, through the same
 * path as `editor_run stop`. A call still in flight is use until it ends.
 */
export function stopForgottenGames(server: GodotServer): void {
  const look = setInterval(() => {
    const inUse = [...server.inFlight.values()].some((call) => usesTheGame(call.tool));
    for (const run of inUse ? [] : [...server.runs]) {
      void stopIfForgotten(server, run).catch((error: unknown) => {
        server.logDebug(`A forgotten game was not stopped: ${errorMessage(error)}`);
      });
    }
  }, FORGOTTEN_LOOK_MS);
  look.unref();
}

async function stopIfForgotten(server: GodotServer, run: GodotProcess): Promise<void> {
  if (run.outOfSight !== true || !stillRunning(run) || stoppingForgotten.has(run)) {
    return;
  }
  const minutes = run.projectPath === null ? IDLE_STOP_MINUTES : idleStopMinutes(run.projectPath);
  if (minutes <= 0 || Date.now() - Math.max(server.gameUsedAt, run.startedAt) < minutes * 60_000) {
    return;
  }
  stoppingForgotten.add(run);
  // Named before the stop is awaited: the run reads as ended once the stop begins, and the game can be gone
  // well before the stop returns.
  run.idleStopped = minutes;
  try {
    await endActiveGame(
      server,
      run,
      `the idle stop that ${IDLE_STOP_SETTING} sets, after ${String(minutes)} minutes with no call`,
      true,
      true,
    );
  } finally {
    stoppingForgotten.delete(run);
    if (typeof run.endedHere !== 'string') {
      delete run.idleStopped;
    }
  }
}

/** `lingering` was still there when the wait ran out. `refused` was not signalled, as its pid no longer answers as the run. */
export type Ending = 'gone' | 'lingering' | 'refused' | 'unreached';

/** The runtime waits up to three seconds for its debugger to confirm the totals. */
const PROFILE_SEND_MS = 5000;

/** An answer that does not come is waited past rather than taken as either. */
async function untilTheEditorStopsPlaying(server: GodotServer): Promise<boolean> {
  const deadline = Date.now() + stopWaitMs();
  for (;;) {
    if ((await editorPlayingState(server))?.playing === false) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(100);
  }
}

/**
 * The run is kept rather than dropped, so editor_output still answers from it. Dropped, the answer fell through
 * to the notes on disk, which every project on the machine shares.
 */
export async function endActiveGame(
  server: GodotServer,
  running: GodotProcess | null,
  reason: string,
  going: boolean,
  graceful: boolean,
): Promise<Ending> {
  const project = running?.projectPath ?? ourProject(server);
  // A run somebody has ended is not one the next server should pick back up. Only this run's place's note, since the
  // directories are shared and a run beside this one has its own.
  const clearTheRecord = (): void => {
    if (project !== null) {
      clearRunRecord(project, undefined, running?.savesIn);
    }
  };
  // Except a run a keeper holds, whose exit the keeper writes into the note: cleared first, the exit had nowhere to land.
  const aKeeperHoldsIt = running !== null && going && !running.throughEditor && running.pid !== null;
  if (!aKeeperHoldsIt) {
    clearTheRecord();
  }
  // A run already over is left as it ended, so a second stop does not overwrite what the first recorded.
  if (!running || !going) {
    return 'gone';
  }
  running.endedHere = reason;
  // Read before anything is signalled, since the announcement goes with the game.
  const announced = announcedPidOf(server, running);
  await sendTheProfileFirst(server, running, announced);
  running.notClosedBecause = undefined;
  if (graceful) {
    const closed = await endByClosing(server, running, announced, project, clearTheRecord);
    if (closed !== null) {
      return closed;
    }
  }
  if (running.throughEditor) {
    return await endThroughTheEditor(server, running, announced);
  }
  if (running.pid === null) {
    return 'gone';
  }
  if (running.keeper !== undefined) {
    const ended = await endThroughTheKeeper(server, running, running.pid, running.keeper);
    if (ended !== null) {
      clearTheRecord();
      return ended;
    }
  }
  return await endBySignalling(running, running.pid, clearTheRecord);
}

async function endByClosing(
  server: GodotServer,
  running: GodotProcess,
  announced: number | undefined,
  project: string | null,
  clearTheRecord: () => void,
): Promise<Ending | null> {
  const why = await whyItWouldNotClose(running, announced, project);
  const spawned = !running.throughEditor && running.pid !== null;
  if (why === null && spawned) {
    await untilTheExitIsRecorded(running);
  }
  // A game set to restart on exit restarts as it closes, and is then ended as a run that would not close is.
  const restarted = why === null && spawned && !exited(running) && alive(running.pid);
  if (why === null && !restarted) {
    running.endedThrough = 'close';
    if (spawned) {
      clearTheRecord();
    }
    await tellTheEditorItsClosedGameIsOver(server, running);
    running.endedAt ??= Date.now();
    running.log.record(
      'info',
      `gdharness asked pid ${announced ?? 'unknown'} to close, as a player's close asks it, and it exited.`,
    );
    return 'gone';
  }
  running.notClosedBecause = why ?? `it restarted itself as it closed, into pid ${running.pid ?? 'unknown'}`;
  return null;
}

async function whyItWouldNotClose(
  running: GodotProcess,
  announced: number | undefined,
  project: string | null,
): Promise<string | null> {
  if (announced === undefined) {
    return 'its game announced no runtime to be asked';
  }
  return await closeLikeAPlayer(
    announced,
    running.throughEditor || running.pid === null ? [] : [running.pid],
    project,
  );
}

/** The editor holds its play as going until it notices the game has gone, and a play begun before then took the old one's console. */
async function tellTheEditorItsClosedGameIsOver(server: GodotServer, running: GodotProcess): Promise<void> {
  if (!running.throughEditor) {
    return;
  }
  const told = await handleViaBridge(server, 'stop_playing', {});
  if (told.isError === true) {
    server.logDebug(`The editor was not told its closed game is over: ${told.content[0]?.text ?? ''}`);
  }
}

async function endThroughTheEditor(
  server: GodotServer,
  running: GodotProcess,
  announced: number | undefined,
): Promise<Ending> {
  // The editor's answer is read, since a down bridge or failed stop was answered "stopped" about a game still playing.
  const asked = await handleViaBridge(server, 'stop_playing', {});
  if (asked.isError === true) {
    running.endedHere = null;
    running.log.record(
      'warning',
      `This run was not ended here: the editor could not be asked to stop it (${asked.content[0]?.text ?? 'no reason given'}).`,
    );
    return 'unreached';
  }
  running.endedThrough = 'editor';
  // A game that announced no process is judged over by the editor saying so, since an empty list answered "gone" at once.
  const stopped =
    announced === undefined ? await untilTheEditorStopsPlaying(server) : await untilGone([announced]);
  if (stopped) {
    running.endedAt = Date.now();
  }
  return stopped ? 'gone' : 'lingering';
}

async function endBySignalling(
  running: GodotProcess,
  pid: number,
  clearTheRecord: () => void,
): Promise<Ending> {
  // A pid is not an identity: the operating system hands it out again as soon as it is free, so signalling on its
  // strength can kill what came after the run. Checked against what this server holds of the run, since the note can be gone.
  const why = await whyThePidIsNotTheRun(running, pid);
  if (why !== null) {
    clearTheRecord();
    running.endedHere = null;
    running.notEndedBecause = why;
    running.log.record(
      'warning',
      `This run was not ended here: pid ${pid} no longer answers as the process the run was started as (${why}), so nothing was signalled. If that process is still the game, end it yourself. If it is not, it belongs to something else.`,
    );
    return 'refused';
  }
  // What was signalled goes in the run's log with its command line, since a kill by number cannot be taken back.
  const signalled = await runningAs(pid);
  const described =
    signalled === null || signalled.kind === 'none'
      ? 'nothing it would name'
      : `${signalled.kind}: ${signalled.text}`;
  const { landed, declined } = signalTheProcess(pid);
  const gone = await untilGone([pid]);
  if (gone) {
    await untilTheExitIsRecorded(running);
  }
  // Windows has no signal: the kill is TerminateProcess with exit code 1, which the keeper records as 1, like a game exiting with 1.
  if (landed && gone) {
    running.exitCode = null;
    running.exitSignal = 'SIGTERM';
    running.endedAt ??= Date.now();
  }
  if (landed) {
    running.endedThrough = 'signal';
  }
  clearTheRecord();
  // Written after the attempt, since a note announcing an act not performed is wrong for a run already over.
  running.log.record(
    gone ? 'info' : 'warning',
    signalOutcomeText({ pid, described, declined, gone, landed }),
  );
  return gone ? 'gone' : 'lingering';
}

/** [param declined] is why the operating system would not take the signal, when it was not that the process had gone. */
function signalTheProcess(pid: number): { landed: boolean; declined: string | null } {
  try {
    process.kill(pid);
    return { landed: true, declined: null };
  } catch (error) {
    const code = errorCode(error);
    return { landed: false, declined: code === 'ESRCH' ? null : (code ?? errorMessage(error)) };
  }
}

function signalOutcomeText(what: {
  pid: number;
  described: string;
  declined: string | null;
  gone: boolean;
  landed: boolean;
}): string {
  const { pid, described, declined, gone, landed } = what;
  if (declined !== null) {
    return `gdharness could not signal pid ${pid}: the operating system refused it (${declined}). It had described that process as ${described}.`;
  }
  if (!gone) {
    return `gdharness signalled pid ${pid}, which the operating system described as ${described}, and it was still running ${stopWaitMs() / 1000} seconds later.`;
  }
  return landed
    ? `gdharness ended pid ${pid}, which the operating system described as ${described}.`
    : `gdharness signalled pid ${pid} and it was already gone. The operating system had described it as ${described}.`;
}

async function whyThePidIsNotTheRun(running: GodotProcess, pid: number): Promise<string | null> {
  const { startedBy, command, projectPath } = running;
  if (startedBy === undefined || command === undefined || projectPath === null) {
    return 'this server holds no engine, project and start of it to check the process against';
  }
  return await whyNotStillTheRecordedRun({
    pid,
    transcript: running.transcript ?? '',
    startedAt: running.startedAt,
    startedBy,
    projectPath,
    arguments: [],
    command,
    ...(running.exported === true ? { exported: true as const } : {}),
  });
}

/**
 * The engine sends its totals only when the profiler is switched off, which ending by process never does, so a
 * stopped profile came back as frames summed. A game that does not answer is stopped as before.
 */
async function sendTheProfileFirst(
  server: GodotServer,
  run: GodotProcess,
  announced: number | undefined,
): Promise<void> {
  if (announced === undefined) {
    return;
  }
  const profiled = run.throughEditor ? await theEditorIsProfiling(server) : run.profile !== undefined;
  const endpoint = profiled ? runtimesAnnounced().running.find((one) => one.pid === announced) : undefined;
  if (endpoint === undefined) {
    return;
  }
  // The keeper writes what it holds once more as the game exits, so nothing more is waited for here.
  await runtimeRequest(endpoint, 'send_profile', {}, PROFILE_SEND_MS);
}

async function theEditorIsProfiling(server: GodotServer): Promise<boolean> {
  const read = await handleViaBridge(server, 'profile_read', {});
  if (read.isError === true) {
    return false;
  }
  const held = asParams(JSON.parse(read.content[0]?.text ?? '{}'));
  return readBoolean(held, 'profiled') === true && readBoolean(held, 'complete') !== true;
}

/**
 * Asked first because the keeper needs no proof, and the proof (a PowerShell query and `tasklist` on Windows) failed on a loaded machine.
 * The process itself is always waited on, so an answer cannot make a running game read as ended.
 */
async function endThroughTheKeeper(
  server: GodotServer,
  run: GodotProcess,
  pid: number,
  keeper: string,
  again = true,
): Promise<Ending | null> {
  const asked = await askTheKeeperToStop(keeper, KEEPER_ANSWER_MS);
  if (typeof asked !== 'string') {
    server.logDebug(`The keeper of pid ${pid} could not be asked to end it (${asked.unreached})`);
    return null;
  }
  if (asked === 'signalled') {
    run.endedThrough = 'keeper';
  }
  const gone = await untilGone([pid]);
  if (gone) {
    await untilTheExitIsRecorded(run);
  }
  if (gone && again && run.pid !== null && restartedAwayFrom(run, pid)) {
    run.log.record(
      'info',
      `gdharness had the keeper end pid ${pid}, which restarted itself into pid ${run.pid}.`,
    );
    return await endThroughTheKeeper(server, run, run.pid, keeper, false);
  }
  if (asked === 'signalled' && gone) {
    run.exitCode = null;
    run.exitSignal = 'SIGTERM';
    run.endedAt ??= Date.now();
  }
  run.log.record(gone ? 'info' : 'warning', keeperEndingText(pid, gone, asked === 'signalled'));
  return gone ? 'gone' : 'lingering';
}

function restartedAwayFrom(run: GodotProcess, pid: number): boolean {
  return run.pid !== null && run.pid !== pid && !exited(run) && alive(run.pid);
}

function keeperEndingText(pid: number, gone: boolean, signalled: boolean): string {
  if (!gone) {
    return `gdharness had the keeper holding pid ${pid} end it, and it was still running ${stopWaitMs() / 1000} seconds later.`;
  }
  return signalled
    ? `gdharness ended pid ${pid} through the keeper holding it.`
    : `gdharness asked the keeper holding pid ${pid} to end it, and it had already gone.`;
}
