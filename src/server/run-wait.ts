/** Waiting for a run to end. */

import { setTimeout as delay } from 'node:timers/promises';
import type { ToolResponse } from '../answer-json.js';
import { callSignal } from '../call-signal.js';
import type { GodotProcess } from '../godot-process.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readNonEmptyString, readPositiveNumber } from '../tool-args.js';
import { drainEditorOutput } from './editor-play.js';
import { pickUpWhatTheEditorIsPlaying } from './game-adopt.js';
import { currentRun } from './game-pick.js';
import { drainTranscript } from './game-spawn.js';
import { runCallOf } from './run-facts.js';
import { anotherProjectsRun, noRunToAnswer } from './run-identity.js';
import { handleGetDebugOutput } from './run-output.js';
import { RUN_POLL_MS, runStillGoing } from './run-polling.js';
import { keptHold } from './runtime-calls.js';

/**
 * How long `editor_run wait` waits by default, and how often it looks.
 *
 * The budget matches `project_test`, because the run being waited on is the same kind of thing: a
 * bench or a suite that takes minutes. The interval is what the caller's own shell loops used, and
 * is cheap because looking is a liveness check on a pid rather than anything that touches the game.
 */
const WAIT_FOR_RUN_MS = 600_000;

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
