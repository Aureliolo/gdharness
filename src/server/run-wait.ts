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

/** The budget matches `project_test`, since the run is a bench or suite taking minutes. Looking is a pid check. */
const WAIT_FOR_RUN_MS = 600_000;

const HOLD_ASKED_EVERY_MS = 1000;

/** Windows holds a crashed process while Windows Error Reporting runs, which once took over a minute on CI. */
export const CRASH_EXIT_GRACE_MS = 10_000;

/**
 * Waits for the run to end, then answers as editor_output does. A wait that runs out is not a
 * failure, and the note says which happened so "still going" is never read as "ended silent".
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
  // Drained as it goes, since a run that fills the pipes unread blocks on its own print. Stopped on
  // cancel. The run itself is not this call's to end.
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

async function pollUntilTheRunEnds(
  server: GodotServer,
  run: GodotProcess,
  until: number,
): Promise<'held' | 'crashed' | 'other'> {
  const cancelled = callSignal();
  let holdAsked = 0;
  let crashedAt: number | undefined;
  const notCancelled = (): boolean => cancelled?.aborted !== true;
  while (notCancelled() && (await runStillGoing(server, run)) && Date.now() < until) {
    drainEditorOutput(server, run);
    drainTranscript(run);
    // A game held by its debugger cannot end until let go. Asked once a second, through the keeper's debugger.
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

/** Not a game that leaves a ping unanswered, which one in a long frame does as well. */
async function heldByItsDebugger(server: GodotServer, run: GodotProcess): Promise<boolean> {
  if (!run.throughEditor) {
    return run.keeper !== undefined && (await keptHold(run.keeper)) !== null;
  }
  return server.dapClient?.holdIsKnown() === true && server.dapClient.whereItStopped() !== null;
}
