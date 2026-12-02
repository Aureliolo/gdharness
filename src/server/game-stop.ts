/** Ending a played game by closing it, signalling it or asking the editor or the keeper. */

import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../alive.js';
import { errorCode, errorMessage } from '../errors.js';
import type { GodotProcess } from '../godot-process.js';
import { askTheKeeperToStop } from '../keeper-channel.js';
import { waitFromEnv } from '../launch.js';
import { isSameDirectory } from '../paths.js';
import { clearRunRecord, runningAs, whyNotStillTheRecordedRun } from '../run-record.js';
import { runtimeRequest, runtimesAnnounced } from '../runtime-client.js';
import type { GodotServer } from '../server.js';
import { asParams, readBoolean } from '../tool-args.js';
import { handleViaBridge } from './bridge-calls.js';
import { editorPlayingState } from './editor-status.js';
import { announcedPidOf } from './game-adopt.js';
import { ourProject } from './game-pick.js';
import { exited } from './run-facts.js';
import { untilTheExitIsRecorded } from './run-wait.js';

/**
 * How long a stop waits for what it signalled to be gone before it answers.
 *
 * Ten seconds covers a windowed engine closing its renderer on a loaded machine. The kill is
 * immediate on Windows and a SIGTERM elsewhere, which Godot answers by quitting.
 * GDHARNESS_STOP_WAIT_MS sets another.
 */
export function stopWaitMs(): number {
  return waitFromEnv('GDHARNESS_STOP_WAIT_MS', 10_000);
}

/**
 * How long a keeper is given to answer a stop. It is already running and does no more than end what
 * it holds, so a keeper silent past this is one that is not going to answer, and the stop goes on
 * without it.
 */
const KEEPER_ANSWER_MS = 15_000;

/**
 * Whether every process in [param pids] is gone, waited for up to [param withinMs].
 *
 * A stop answered the moment the signal was sent, so it said a process was ended while the process
 * was still there: a caller removing the project straight afterwards found its directory still
 * held by the game, which on Windows cannot be removed. The pids are the game's own where it
 * announced one, since under the Windows console build the run's process is a wrapper that goes
 * before the engine does.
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
 * How long a game asked to close is given to take the close, and then to exit, before the stop ends
 * it. Its own close may save, and a windowed engine takes a while to put its renderer down. The
 * runtime answers in the frame it reads the request, so only a game held at a breakpoint or stuck in
 * a frame stays silent past it. A frame on a loaded machine can take several seconds while a game
 * starts, and three seconds ended such games mid-close. GDHARNESS_CLOSE_WAIT_MS sets another.
 */
function closeWaitMs(): number {
  return waitFromEnv('GDHARNESS_CLOSE_WAIT_MS', 10_000);
}

/**
 * Asks the game announced as [param announced] to close the way a player's close does, and waits
 * for it and every process in [param alsoGoing] to exit. Null when they did, otherwise why the game
 * has to be ended another way, which nothing has done to it yet.
 *
 * Ended by its process, a game runs none of its own close. A game keeping a crash mark takes the
 * mark down only on a close, so every stopped run read as a crash on its next start, which then
 * turned the player's mods off.
 *
 * Only a runtime announced for [param projectPath]: a number is not an identity, and a close ends a
 * game as surely as a kill does, so one announced under the number for another project is left be.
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

/**
 * How a stop went. `gone` is a run that is gone. `lingering` was signalled and was still there when
 * the wait ran out. `refused` was not signalled, because its pid no longer answers as the process
 * the run was started as. `unreached` is a played run whose editor could not be asked to stop it.
 */
export type Ending = 'gone' | 'lingering' | 'refused' | 'unreached';

/**
 * How long a stop waits for a profiled game to send its totals: the runtime waits up to three
 * seconds for its debugger to confirm them, and the request is given that and room to answer.
 */
const PROFILE_SEND_MS = 5000;

/**
 * Whether the editor reports its play over within the stop's wait. An answer that does not come
 * is waited past rather than taken as either.
 */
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
 * Ends whatever is running, whichever way it was started, and says so on the run it ended.
 *
 * The run is kept rather than dropped, so what it printed and how it ended are still what
 * editor_output answers with. Dropped, the answer after a stop fell through to the notes on disk,
 * which are shared by every project on the machine: a played run stopped before it announced was
 * answered with another project's recorded run, refused as not this server's to answer for.
 */
export async function endActiveGame(
  server: GodotServer,
  running: GodotProcess | null,
  reason: string,
  going: boolean,
  graceful: boolean,
): Promise<Ending> {
  const project = running?.projectPath ?? ourProject(server);
  // A run somebody has ended is not one the next server should offer to pick back up, and the
  // note outlives this process unless it is taken away here. Only this run's place's, because
  // the directories it is looked for in are shared with whatever else is running on this machine,
  // and a run beside this one has a note of its own.
  const clearTheRecord = (): void => {
    if (project !== null) {
      clearRunRecord(project, undefined, running?.savesIn);
    }
  };
  // Except for a run a keeper holds, whose exit the keeper writes into the note as the game goes:
  // cleared first, that exit had nowhere to land, and the stop answered with no code at all.
  const aKeeperHoldsIt = running !== null && going && !running.throughEditor && running.pid !== null;
  if (!aKeeperHoldsIt) {
    clearTheRecord();
  }
  // A run already over is left as it ended. Marked here, one that had quit on its own would be
  // answered as ended by this server, and a second stop would put a run it did end through the
  // pid check again and write over what the first stop recorded.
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

/**
 * Ends [param running] the way a player's close would, or null when it would not close and is
 * left to the other ways. A run that would not close has the reason set on it.
 */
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
  // A game set to restart on exit restarts as it closes, and the run goes on in what it started,
  // which is ended as a run that would not close is.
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

/** Why [param running] would not close as a player's close asks it to, or null when it closed. */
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

/**
 * Tells the editor that the game of [param running] it plays is over, when the editor plays it.
 *
 * The editor holds its play as going until it notices the game has gone, and a play begun
 * before then replaced one it still held as playing: its count of plays did not move, and the
 * new play was given this one's console. Told here, the editor holds the play over at once.
 */
async function tellTheEditorItsClosedGameIsOver(server: GodotServer, running: GodotProcess): Promise<void> {
  if (!running.throughEditor) {
    return;
  }
  const told = await handleViaBridge(server, 'stop_playing', {});
  if (told.isError === true) {
    server.logDebug(`The editor was not told its closed game is over: ${told.content[0]?.text ?? ''}`);
  }
}

/** Ends a run the editor plays by asking the editor to stop it, and waits for the game to go. */
async function endThroughTheEditor(
  server: GodotServer,
  running: GodotProcess,
  announced: number | undefined,
): Promise<Ending> {
  // The editor's answer read rather than thrown away: a bridge that was down, or a stop that
  // failed, was answered "stopped" about a game still playing, and the run then read as ended
  // here for the rest of its life.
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
  // A game that announced no process is judged over by the editor saying so. Waiting on an empty
  // list of processes answered "gone" at once, whatever the editor was doing.
  const stopped =
    announced === undefined ? await untilTheEditorStopsPlaying(server) : await untilGone([announced]);
  if (stopped) {
    running.endedAt = Date.now();
  }
  return stopped ? 'gone' : 'lingering';
}

/** Ends a spawned run by its pid, once the pid is proved to still be the run, and says what was done. */
async function endBySignalling(
  running: GodotProcess,
  pid: number,
  clearTheRecord: () => void,
): Promise<Ending> {
  // A spawned run, held by its keeper rather than by this server, so the number is all there is
  // to end it with, whichever server started it. A number is not an identity, though. The operating system hands
  // a pid out again as soon as it is free, so signalling on the strength of it is how a stop
  // ends up killing whatever came after the run, which is not something that can be taken back.
  //
  // Checked against what this server holds of the run rather than against the note on disk: the
  // run was started here or picked up from that note, so it holds the same engine, project and
  // start, and the note can be gone or name a later run while this one is still going.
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
  // What was signalled, in the run's own log, with the command line the operating system gave for
  // it. A kill by number is the one act here that cannot be taken back, and three runs elsewhere
  // have died with nothing in them to read: a line naming the process this server ended, and what
  // that process said it was, turns "it just stopped" into something somebody can check against
  // the record it was made from.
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
  // Ended by the signal sent here, which is what the run's ending is. Windows has no signal to
  // send: the kill is TerminateProcess with exit code 1, and the keeper records the 1, which reads
  // exactly like a game that exited with 1 of its own accord.
  if (landed && gone) {
    running.exitCode = null;
    running.exitSignal = 'SIGTERM';
    running.endedAt ??= Date.now();
  }
  if (landed) {
    running.endedThrough = 'signal';
  }
  clearTheRecord();
  // Written after the attempt rather than before it, so the line says what happened rather than
  // what was about to. A note that announces an act it has not performed is wrong for every run
  // that was already over by the time it was signalled, which is the ordinary way a run ends.
  running.log.record(
    gone ? 'info' : 'warning',
    signalOutcomeText({ pid, described, declined, gone, landed }),
  );
  return gone ? 'gone' : 'lingering';
}

/**
 * Signals [param pid] to end. [param landed] is whether the signal was delivered and [param
 * declined] why the operating system would not take it, when it was not that the process had gone.
 */
function signalTheProcess(pid: number): { landed: boolean; declined: string | null } {
  try {
    process.kill(pid);
    return { landed: true, declined: null };
  } catch (error) {
    // Every failure read as gone, so a refused signal was logged as a game already over.
    const code = errorCode(error);
    return { landed: false, declined: code === 'ESRCH' ? null : (code ?? errorMessage(error)) };
  }
}

/** The line the run's log gets for a signal sent to [param what.pid] and how it ended. */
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

/**
 * Why [param pid] is not to be trusted as [param running], or null when the process still answers
 * as the one the run was started as.
 */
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
 * Has a profiled run's game send its profiler's totals before a stop ends it.
 *
 * The engine sends them only when the profiler is switched off, and a game ended by its process,
 * which is how the keeper, a signal and the editor all end one, never has it switched off: every
 * stopped profile came back as the frames summed rather than the engine's own count. The runtime
 * switches it off and waits for the debugger to confirm, which runs none of the game's own code,
 * as quitting its tree would. A game that does not answer, as one held at a breakpoint does not,
 * or a runtime without the command, is stopped as before.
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
  // Answered once the debugger has confirmed the totals, and the keeper writes what it holds once
  // more as the game exits, so nothing need be waited for here beyond the answer.
  await runtimeRequest(endpoint, 'send_profile', {}, PROFILE_SEND_MS);
}

/** Whether the editor's session is profiling the game it plays and has not had its totals. */
async function theEditorIsProfiling(server: GodotServer): Promise<boolean> {
  const read = await handleViaBridge(server, 'profile_read', {});
  if (read.isError === true) {
    return false;
  }
  const held = asParams(JSON.parse(read.content[0]?.text ?? '{}'));
  return readBoolean(held, 'profiled') === true && readBoolean(held, 'complete') !== true;
}

/**
 * [param run] ended by the keeper holding it, or null when the keeper could not be asked, which
 * leaves the stop to proving the pid is still the run and signalling it.
 *
 * Asked first because the keeper needs no proof, and the proof is what failed: on Windows it is a
 * PowerShell query and `tasklist`, and a machine loaded by the game itself started neither in time.
 * The keeper is already running and ends the game through the handle it holds. Whatever answers,
 * the process itself is waited on, so an answer cannot make a running game read as ended.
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
  // Followed into a process the game restarted itself into as it went, which the keeper ends too.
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

/** Whether [param run] went on in another process than [param pid], which its game restarted itself into. */
function restartedAwayFrom(run: GodotProcess, pid: number): boolean {
  return run.pid !== null && run.pid !== pid && !exited(run) && alive(run.pid);
}

/** The line a run's log gets once the keeper holding [param pid] was asked to end it. */
function keeperEndingText(pid: number, gone: boolean, signalled: boolean): string {
  if (!gone) {
    return `gdharness had the keeper holding pid ${pid} end it, and it was still running ${stopWaitMs() / 1000} seconds later.`;
  }
  return signalled
    ? `gdharness ended pid ${pid} through the keeper holding it.`
    : `gdharness asked the keeper holding pid ${pid} to end it, and it had already gone.`;
}
