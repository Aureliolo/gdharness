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
 * How long the boundary line waits for the adapter's copy before the report becomes the console
 * anyway. The editor relays prints once a frame, so this absorbs a loaded editor.
 */
const BOUNDARY_WAIT_MS = 2000;

/**
 * Moves the game's reports into the run. The adapter relays prints, not reports like `push_error`,
 * which the runtime addon writes to a report. From the boundary line the report is the one source:
 * once the adapter delivered it ([param heard]), is gone, or times out.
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

/** The report file of [param game], found and remembered on the run. Undefined when it has none. */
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
 * nothing is new, empty when it waits behind the boundary line.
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
 * [param reported] cut at the boundary line while the adapter has yet to deliver it, or whole once
 * the report is the console.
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
 * Where to start reading [param report]: the start, unless the run was picked up with the previous
 * server's transcript, which already holds part.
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
 * Appends one console line to the editor-played run's file. Failures are swallowed: this runs on a
 * socket event with no caller, and the buffer still has the line.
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
