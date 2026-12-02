/** Polling a run until it is up or has exited. */

import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../alive.js';
import type { GodotProcess } from '../godot-process.js';
import { type EditorPlay, type RunRecord, readRunRecord, sameRun } from '../run-record.js';
import type { GodotServer } from '../server.js';
import { editorPlayingState } from './editor-connection.js';
import { exited, followTheRestart, playedSince, stillRunning } from './run-facts.js';
import { announcedPidOf } from './run-identity.js';

/**
 * How long after a play the editor may take to report the game playing. A restarted editor
 * answers "not playing" until its scan is over, so until it first says playing that word is the
 * play still on its way. After this its word stands.
 */
export const PLAY_STARTS_WITHIN_MS = 30_000;

/**
 * Whether a run is still up, taking the editor's word for a run it plays, since such a run has no
 * handle and its record alone reads "still going" for a game that died in boot. [param editorSays]
 * and [param editorPlay] are null when the editor will not say, and [param now] dates the question.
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
  // Stopped here: the grace below would otherwise read the editor's "not playing" as a play on its way.
  if (typeof run.endedHere === 'string') {
    return false;
  }
  if (playedSince(run, editorPlay)) {
    return false;
  }
  // A gone process settles it first: the editor went on reporting a game ended from outside for fifteen seconds.
  if (run.announcedPid !== undefined && !alive(run.announcedPid)) {
    return false;
  }
  if (editorSays === false && run.seenPlaying !== true && now - run.startedAt < PLAY_STARTS_WITHIN_MS) {
    return true;
  }
  return editorSays ?? stillRunning(run);
}

/** Every answer about the run waits on this, so it is bounded. */
const EXIT_REPORTED_WITHIN_MS = 2_000;

/** One process listing, which a loaded Windows machine may take fifteen seconds for, plus PowerShell. */
const SUCCESSOR_SOUGHT_WITHIN_MS = 20_000;

export const RUN_POLL_MS = 250;

/**
 * Whether a run is still going: `runIsUp` with the editor asked when the operating system has not
 * settled it. Every answer comes through here so no two fields disagree. [param editorSays] is null
 * when the editor would not say.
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

async function spawnedRunStillGoing(run: GodotProcess): Promise<boolean> {
  const going = stillRunning(run);
  // The keeper writes the exit a moment after the process has gone, and answering then leaves no code.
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
  return going || stillRunning(run);
}

/** The exit a run's keeper wrote, taken into [param run], waited for as long as an exit takes. False when never. */
export async function untilTheExitIsRecorded(run: GodotProcess): Promise<boolean> {
  const asked = Date.now();
  let until = asked + EXIT_REPORTED_WITHIN_MS;
  for (;;) {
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

function waitForTheKeeperUntil(record: RunRecord | null, until: number, asked: number): number {
  let waitUntil = until;
  if (record?.endingAt !== undefined) {
    waitUntil = Math.max(waitUntil, record.endingAt + SUCCESSOR_SOUGHT_WITHIN_MS);
  }
  if (record?.keeperPid !== undefined && alive(record.keeperPid)) {
    waitUntil = Math.max(waitUntil, asked + SUCCESSOR_SOUGHT_WITHIN_MS);
  }
  return waitUntil;
}

function takeTheRecordedExit(run: GodotProcess, record: RunRecord): void {
  run.exitCode = record.exitCode ?? null;
  run.exitSignal = record.exitSignal ?? null;
  run.exitNotTold = record.exitNotTold === true;
  if (record.endedAt !== undefined) {
    run.endedAt = record.endedAt;
  }
}
