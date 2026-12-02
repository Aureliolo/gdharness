/** The error report an editor-played game writes, and the transcript of its console. */

import { appendFileSync, closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { errorMessage } from '../errors.js';
import type { GodotProcess } from '../godot-process.js';
import {
  CONSOLE_BOUNDARY,
  consoleBoundaryAt,
  errorReportOf,
  reportAlreadyInTranscript,
} from '../runtime-client.js';
import type { GodotServer } from '../server.js';
import { announcedPidNamedBy, announcedPidOf, playedRun } from './run-identity.js';

/**
 * How long the report's boundary line waits for the adapter to deliver its copy before the report
 * becomes the console anyway. The editor relays a game's prints once a frame, so the copy arrives
 * within a frame or two. What this absorbs is an editor under load. A print the adapter delivers
 * later than this from before the line is dropped, and nothing after the line is lost either way.
 */
const BOUNDARY_WAIT_MS = 2000;

/**
 * Moves what the game has reported into the run, for a run the editor plays.
 *
 * The game the editor plays prints to the editor's own stderr, and the debug adapter relays
 * what the game prints and not what it reports: a `push_error` raised in one reached neither
 * `editor_output` nor the transcript, and the run was answered clean while the game had just
 * refused something out loud. The runtime addon takes the report where it is made, with a
 * Logger in the game, and writes it beside the announcement in the lines the engine itself
 * prints, so they are read here the way a run this server started is read from its transcript:
 * into the transcript when the run has one, which the transcript read then picks up, and
 * straight into the log when it has none. By offset, since the file is the game's and grows
 * while nobody is reading.
 *
 * From the runtime's boundary line on the report carries the prints as well, and becomes the
 * run's one source. See `consoleFromReport`. The switch waits for the adapter to deliver that
 * line, [param heard] when it has just done so, because the prints before it arrive only over
 * the adapter and must be written first. A run with no adapter to wait for switches when the
 * line is in the report: one picked up after a reconnect, whose boundary went by before this
 * server, and one whose adapter has gone. So does one whose adapter is connected and has not
 * delivered the line in `BOUNDARY_WAIT_MS`: waiting on it for good would hold back every error
 * after the line for as long as the adapter relays nothing.
 */
export function drainErrorReport(server: GodotServer, game: GodotProcess, heard?: string): void {
  const report = reportToDrain(server, game, heard);
  if (report === undefined) {
    return;
  }
  let handle: number;
  try {
    handle = openSync(report, 'r');
  } catch {
    // Swept, or not there yet: the same answer as a game that has reported nothing.
    return;
  }
  try {
    const reported = takeNewReportBytes(server, game, handle, heard);
    if (reported === null) {
      return;
    }
    if (game.transcript !== null) {
      appendFileSync(game.transcript, reported);
    } else {
      game.log.append('stderr', reported);
    }
  } finally {
    closeSync(handle);
  }
}

/**
 * The report file of [param game] to read, found and remembered on the run when it was not yet.
 * Undefined when the game has none to read.
 */
function reportToDrain(server: GodotServer, game: GodotProcess, heard?: string): string | undefined {
  if (game.errorReport === null) {
    return undefined;
  }
  if (game.errorReport !== undefined) {
    return game.errorReport;
  }
  const its =
    announcedPidOf(server, game) ??
    (heard?.startsWith(CONSOLE_BOUNDARY) === true ? announcedPidNamedBy(server, game, heard) : undefined);
  const found = its === undefined ? null : errorReportOf(its);
  if (found === null) {
    // Past the boundary with no report to switch to, the adapter's prints are written from
    // here on, and a report found later would hold them a second time from its boundary on.
    if (heard?.startsWith(CONSOLE_BOUNDARY) === true) {
      game.errorReport = null;
    }
    return undefined;
  }
  game.errorReport = found;
  game.errorReportOffset = reportTakenBefore(server, game, found);
  return found;
}

/**
 * What the open report [param handle] holds past the run's offset, which it moves on. Null when
 * nothing new was written, and empty when what is new waits behind the boundary line.
 */
function takeNewReportBytes(
  server: GodotServer,
  game: GodotProcess,
  handle: number,
  heard?: string,
): Buffer | null {
  const from = game.errorReportOffset ?? 0;
  const size = fstatSync(handle).size;
  if (size <= from) {
    return null;
  }
  const buffer = Buffer.alloc(size - from);
  const read = readSync(handle, buffer, 0, buffer.length, from);
  const reported = holdBackAtTheBoundary(server, game, buffer.subarray(0, read), heard);
  game.errorReportOffset = from + reported.length;
  return reported.length === 0 ? null : reported;
}

/**
 * [param reported] cut at the runtime's boundary line while the adapter has yet to deliver it,
 * or whole once the run's console comes from the report.
 */
function holdBackAtTheBoundary(
  server: GodotServer,
  game: GodotProcess,
  reported: Buffer,
  heard?: string,
): Buffer {
  if (game.consoleFromReport === true) {
    return reported;
  }
  const boundary = consoleBoundaryAt(reported);
  if (boundary === -1) {
    return reported;
  }
  game.boundaryInReportSince ??= Date.now();
  if (
    heard?.startsWith(CONSOLE_BOUNDARY) === true ||
    game.pickedUpPlaying === true ||
    server.dapClient?.isConnected() !== true ||
    Date.now() - game.boundaryInReportSince >= BOUNDARY_WAIT_MS
  ) {
    game.consoleFromReport = true;
    return reported;
  }
  return reported.subarray(0, boundary);
}

/**
 * Where to start reading [param report] for [param game]: the start, unless the run was picked
 * up with the transcript of the server before this one, which already holds part of it.
 */
function reportTakenBefore(server: GodotServer, game: GodotProcess, report: string): number {
  if (game.pickedUpPlaying !== true || game.transcript === null) {
    return 0;
  }
  try {
    return reportAlreadyInTranscript(readFileSync(game.transcript), readFileSync(report));
  } catch (error) {
    server.logDebug(`Could not compare a picked-up run's report with its transcript: ${errorMessage(error)}`);
    return 0;
  }
}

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
