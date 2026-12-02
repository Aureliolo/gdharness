/** Waiting for a run to end. */

import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { callSignal } from '../call-signal.js';
import type { GodotProcess } from '../godot-process.js';
import { type EditorPlay, type RunRecord, readRunRecord, sameRun } from '../run-record.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readNonEmptyString, readPositiveNumber } from '../tool-args.js';
import { drainEditorOutput } from './editor-play.js';
import { editorPlayingState } from './editor-status.js';
import { announcedPidOf, pickUpWhatTheEditorIsPlaying } from './game-adopt.js';
import { currentRun } from './game-pick.js';
import { drainTranscript } from './game-spawn.js';
import { noRunToAnswer } from './project-stop.js';
import { exited, followTheRestart, playedSince, runCallOf, stillRunning } from './run-facts.js';
import { anotherProjectsRun, handleGetDebugOutput } from './run-output.js';
import { keptHold } from './runtime-calls.js';

/**
 * How long after a play the editor is given to start reporting the game as playing.
 *
 * An editor plays a scene when it is ready to, and a restarted one is not ready until its scan is
 * over: it answered the play with "not playing", went on saying so for a moment, and then the
 * game came up. Read as the editor's word on a run, "not playing" said "the game is no longer
 * running" about a game that had not yet begun. Until the editor has reported the run playing
 * once, its "not playing" is the play still on its way, for this long: an editor that has not
 * started a game within it is not going to, and its word stands from then on.
 */
export const PLAY_STARTS_WITHIN_MS = 30_000;

/**
 * Whether a run is still up. For the runs the editor is playing, the editor's word is taken.
 *
 * A run this server spawned has a process to ask the operating system about. A run the editor
 * plays has none: there is no handle here, `exitCode` stays null for as long as the record lasts,
 * and reading that as "still going" turns a game that died during boot into one that may yet
 * announce, which is the answer this was written to stop giving. The editor knows, and is already
 * asked this by `editor_status`. [param editorSays] is null when it will not say, and then the
 * record is what is left. [param editorPlay] is which play the editor says it is in, null when it
 * will not say. [param now] is when the question is asked, for the play that has not
 * started yet.
 */
export function runIsUp(
  run: GodotProcess | null,
  editorSays: boolean | null,
  editorPlay: EditorPlay | null = null,
  now = Date.now(),
): boolean {
  if (run?.throughEditor !== true) {
    return stillRunning(run);
  }
  // Stopped here: the editor's "not playing" inside the grace below would otherwise read as a play
  // still on its way, about a run this server has just had the editor stop.
  if (typeof run.endedHere === 'string') {
    return false;
  }
  // Ahead of the grace too, and of the editor's "playing", which a play begun since also answers.
  if (playedSince(run, editorPlay)) {
    return false;
  }
  // A process that is gone settles it before the editor is taken at its word. Godot went on
  // reporting a game it was playing whose process had been ended from outside, for fifteen seconds
  // and an empty runtime list, which is the editor being stale rather than wrong to consult.
  if (run.announcedPid !== undefined && !alive(run.announcedPid)) {
    return false;
  }
  if (editorSays === false && run.seenPlaying !== true && now - run.startedAt < PLAY_STARTS_WITHIN_MS) {
    return true;
  }
  return editorSays ?? stillRunning(run);
}

/**
 * How long a run's keeper is given to write the exit of a game already seen to have gone.
 * Milliseconds in practice. It is bounded because every answer about the run waits on it.
 */
const EXIT_REPORTED_WITHIN_MS = 2_000;

/**
 * How long a keeper whose game exited is given to say whether it restarted itself into another
 * process: one process listing, which a loaded Windows machine is allowed fifteen seconds for, and
 * the PowerShell it is asked through.
 */
const SUCCESSOR_SOUGHT_WITHIN_MS = 20_000;

/**
 * How long `editor_run wait` waits by default, and how often it looks.
 *
 * The budget matches `project_test`, because the run being waited on is the same kind of thing: a
 * bench or a suite that takes minutes. The interval is what the caller's own shell loops used, and
 * is cheap because looking is a liveness check on a pid rather than anything that touches the game.
 */
const WAIT_FOR_RUN_MS = 600_000;

export const RUN_POLL_MS = 250;

const HOLD_ASKED_EVERY_MS = 1000;

/**
 * How long a wait gives a crashed engine to exit after its crash report is in. Windows holds the
 * process while Windows Error Reporting reports the crash. That takes a few seconds, and once took
 * over a minute on a CI runner. Nothing more comes from the game meanwhile.
 */
export const CRASH_EXIT_GRACE_MS = 10_000;

/**
 * Waits for the run to end, then answers exactly as editor_output does.
 *
 * Without this a caller watching a headless run had to poll the process from a shell, once per
 * session, and that loop is easy to write inside out: a test with its polarity reversed returns
 * at once on a live run and reads as a run that finished. The pid and the liveness check are
 * both already here, so the waiting belongs here too.
 *
 * A wait that runs out is not a failure. The answer says `running` either way, and the note says
 * which of the two happened so that "still going" is never read as "ended and printed nothing".
 */
export async function handleWaitForRun(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  await pickUpWhatTheEditorIsPlaying(server, readNonEmptyString(args, 'projectPath'));
  const picked = await currentRun(server, runCallOf(args));
  if ('refusal' in picked) {
    return picked.refusal;
  }
  const run = picked.run;
  if (!run) {
    return await noRunToAnswer(server, args);
  }
  const elsewhere = anotherProjectsRun(server, run.projectPath, args, 'waited on');
  if (elsewhere !== null) {
    return elsewhere;
  }
  const budgetMs = readPositiveNumber(args, 'timeoutMs') ?? WAIT_FOR_RUN_MS;
  const began = Date.now();
  const until = began + budgetMs;
  // Drained as it goes rather than once at the end: the pipes are what the output is read from,
  // and a run that fills them while nobody reads blocks on its own print. Stopped when the caller
  // cancels, since nobody is left to answer and a played run is asked of the editor on every
  // pass. The run itself is not this call's to end, so it goes on.
  const ended = await pollUntilTheRunEnds(server, run, until);
  if (!(await runStillGoing(server, run))) {
    return await handleGetDebugOutput(server, args);
  }
  const after = Date.now() - began;
  return await handleGetDebugOutput(
    server,
    args,
    ended === 'held'
      ? { heldAfterMs: after }
      : ended === 'crashed'
        ? { crashedAfterMs: after }
        : { ranOutMs: budgetMs },
  );
}

/**
 * Polls [param run] until it ends, is held by its debugger, is crashed, the caller cancels or
 * [param until] passes. Answers which of held or crashed stopped it, and other for the rest.
 */
async function pollUntilTheRunEnds(
  server: GodotServer,
  run: GodotProcess,
  until: number,
): Promise<'held' | 'crashed' | 'other'> {
  const cancelled = callSignal();
  let holdAsked = 0;
  let crashedAt: number | undefined;
  // The caller's cancellation aborts the signal while the loop awaits, so it is read afresh each time.
  const notCancelled = (): boolean => cancelled?.aborted !== true;
  while (notCancelled() && (await runStillGoing(server, run)) && Date.now() < until) {
    drainEditorOutput(server, run);
    drainTranscript(run);
    // A game held by its debugger cannot end until something lets it go, and a wait sat out its
    // whole budget on one stopped at a breakpoint. Asked once a second, since a run started here
    // is asked through its keeper's debugger.
    if (Date.now() - holdAsked >= HOLD_ASKED_EVERY_MS) {
      holdAsked = Date.now();
      if (await heldByItsDebugger(server, run)) {
        return 'held';
      }
      crashedAt ??= run.log.crashReport() === undefined ? undefined : Date.now();
    }
    if (crashedAt !== undefined && Date.now() - crashedAt >= CRASH_EXIT_GRACE_MS) {
      return 'crashed';
    }
    await delay(RUN_POLL_MS);
  }
  return 'other';
}

/**
 * Whether [param run] is stopped where its debugger says, as a breakpoint, a pause or a step
 * leaves it. Not a game that leaves a ping unanswered, which one in a long frame does as well.
 */
async function heldByItsDebugger(server: GodotServer, run: GodotProcess): Promise<boolean> {
  if (!run.throughEditor) {
    return run.keeper !== undefined && (await keptHold(run.keeper)) !== null;
  }
  return server.dapClient?.holdIsKnown() === true && server.dapClient.whereItStopped() !== null;
}

/**
 * Whether a run is still going, asked of whoever can say: `runIsUp`, with the editor asked
 * for its word when the operating system has not already settled it.
 *
 * The operating system, for every run with a process to ask about. The editor, for a run it is
 * playing: that run has no process number of its own, so `stillRunning` alone can only say yes
 * for as long as the record lasts, and editor_output said `running: true` about such a game for
 * the rest of the session while its own note claimed the editor had been asked. editor_run wait
 * sat out its whole budget on the same reading. Every answer about whether a run is going comes
 * through here, so no two fields of one answer disagree about it. [param editorSays] is the
 * editor's word when the caller has just asked for it, null when the editor would not say.
 *
 * The editor is asked only when there is no process to ask: a played run whose game announced
 * is judged by that process, and a wait polling four times a second for an hour would
 * otherwise put fourteen thousand questions to the editor for an answer the operating system
 * already gave. The editor's word is still taken when the caller has it in hand.
 */
export async function runStillGoing(
  server: GodotServer,
  run: GodotProcess,
  editorSays?: boolean | null,
): Promise<boolean> {
  if (!run.throughEditor) {
    return await spawnedRunStillGoing(run);
  }
  const announced = announcedPidOf(server, run);
  if (announced !== undefined && !alive(announced)) {
    return false;
  }
  if (announced !== undefined && editorSays === undefined) {
    return stillRunning(run);
  }
  const state = editorSays === undefined ? await editorPlayingState(server) : undefined;
  const said = state === undefined ? (editorSays ?? null) : (state?.playing ?? null);
  const play = state?.play ?? null;
  if (said === true && !playedSince(run, play)) {
    run.seenPlaying = true;
  }
  return runIsUp(run, said, play);
}

/** Whether a run this server spawned or picked up from a note is still going, settled by the keeper's exit. */
async function spawnedRunStillGoing(run: GodotProcess): Promise<boolean> {
  const going = stillRunning(run);
  // The keeper that holds the game writes its exit into the record the moment it ends, which can
  // be a moment after the process has gone: answered then, the run was over with no exit code
  // and nothing saying why.
  if (
    !going &&
    run.pid !== null &&
    !exited(run) &&
    run.endedUnwatched !== true &&
    typeof run.endedHere !== 'string' &&
    !(await untilTheExitIsRecorded(run))
  ) {
    run.endedUnwatched = true;
  }
  // Asked again, since the wait may have followed the game into the process it restarted into.
  return going || stillRunning(run);
}

/**
 * The exit a run's keeper wrote for [param run], taken into it, waited for as long as an exit
 * takes to be reported. False when the record never said.
 *
 * Read from the record because nothing here holds the game: the keeper does, and the keeper is
 * the one process that can wait on it. The record is the same one a replacement server reads, so
 * the server that started a run and the one that picked it up answer its exit alike.
 */
export async function untilTheExitIsRecorded(run: GodotProcess): Promise<boolean> {
  const asked = Date.now();
  let until = asked + EXIT_REPORTED_WITHIN_MS;
  for (;;) {
    // Or the process the game restarted itself into, which carries the run on.
    if (followTheRestart(run) && alive(run.pid)) {
      return true;
    }
    const found = run.projectPath === null ? null : readRunRecord(run.projectPath, undefined, run.savesIn);
    const record = found !== null && found.pid === run.pid && sameRun(run, found) ? found : null;
    if (
      record !== null &&
      (record.exitCode !== undefined || record.exitSignal !== undefined || record.exitNotTold === true)
    ) {
      takeTheRecordedExit(run, record);
      return true;
    }
    until = waitForTheKeeperUntil(record, until, asked);
    if (Date.now() >= until) {
      return false;
    }
    await delay(50);
  }
}

/** The time to wait for [param record]'s exit until, which its keeper can push past [param until]. */
function waitForTheKeeperUntil(record: RunRecord | null, until: number, asked: number): number {
  let waitUntil = until;
  // The keeper looking for a process the game restarted itself into, which takes a listing.
  if (record?.endingAt !== undefined) {
    waitUntil = Math.max(waitUntil, record.endingAt + SUCCESSOR_SOUGHT_WITHIN_MS);
  }
  // A keeper still alive is on its way to writing the exit, however late it heard of it. One that
  // has gone will write nothing, and the run is settled as the two seconds say.
  if (record?.keeperPid !== undefined && alive(record.keeperPid)) {
    waitUntil = Math.max(waitUntil, asked + SUCCESSOR_SOUGHT_WITHIN_MS);
  }
  return waitUntil;
}

/** Takes the exit the keeper wrote in [param record] into [param run]. */
function takeTheRecordedExit(run: GodotProcess, record: RunRecord): void {
  run.exitCode = record.exitCode ?? null;
  run.exitSignal = record.exitSignal ?? null;
  run.exitNotTold = record.exitNotTold === true;
  if (record.endedAt !== undefined) {
    run.endedAt = record.endedAt;
  }
}
