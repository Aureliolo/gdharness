import { appendFileSync, closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { errorMessage } from '../errors.js';
import type { GodotProcess } from '../godot-process.js';
import {
  CONSOLE_BOUNDARY,
  consoleBoundaryAt,
  errorReportOf,
  reportAlreadyInTranscript,
} from '../runtime-console.js';
import type { GodotServer } from '../server.js';
import { announcedPidNamedBy, announcedPidOf, playedRun } from './run-identity.js';

const BOUNDARY_WAIT_MS = 2000;

export function drainErrorReport(server: GodotServer, game: GodotProcess, heard?: string): void {
  const report = reportToDrain(server, game, heard);
  if (report === undefined) {
    return;
  }
  let handle: number;
  try {
    handle = openSync(report, 'r');
  } catch {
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
    if (heard?.startsWith(CONSOLE_BOUNDARY) === true) {
      game.errorReport = null;
    }
    return undefined;
  }
  game.errorReport = found;
  game.errorReportOffset = reportTakenBefore(server, game, found);
  return found;
}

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

export function writeToTranscript(server: GodotServer, line: string): void {
  const run = playedRun(server);
  if (run?.throughEditor !== true) {
    return;
  }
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
