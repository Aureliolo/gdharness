/** Playing a game through the editor, draining its output and evaluating in it. */

import { appendFileSync, closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { editorHelperOutputSize } from '../editor-log.js';
import { settledRunSlot, slotForCall } from '../engine-slots.js';
import { errorMessage } from '../errors.js';
import { errorsInReport, GameLog, RAISED_FROM, raisedMark } from '../game-log.js';
import type { GodotProcess } from '../godot-process.js';
import { openTranscript, sweepTranscripts, writeEditorRunNoteAsync } from '../run-record.js';
import {
  CONSOLE_BOUNDARY,
  consoleBoundaryAt,
  errorReportOf,
  reportAlreadyInTranscript,
  runtimesAnnounced,
} from '../runtime-client.js';
import { profileFrameFunctions } from '../script-profile.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readBoolean, readNumber, readString } from '../tool-args.js';
import { handleViaBridge } from './bridge-calls.js';
import { announcedPidOf, isTheGameOf, noteTheLatestRun, tie, watchThePlayedConsole } from './game-adopt.js';
import { announcedOfTheRunsProject } from './game-pick.js';
import {
  type AnnounceBudget,
  type EndedRun,
  endedPreviousRun,
  endedToStartThis,
  holdRun,
  previousRunHow,
  previousRunLeft,
  runtimeUp,
} from './game-start.js';
import { type ScanWait, scanWaitAnswer } from './import-scan.js';
import {
  adapterBelongsElsewhere,
  breakpointsAsProjectSpells,
  dap,
  dapHoldingBreakpointsOf,
  handleDAP,
} from './language-servers.js';
import { profileOnStart, runtimeAddonRegistered } from './profile.js';
import { projectSpelling } from './refusals.js';
import { playOf } from './run-facts.js';

/** The text of [param path] from byte [param from] to byte [param to], or nothing when it cannot be read. */
function bytesBetween(path: string, from: number, to: number): string {
  if (to <= from) {
    return '';
  }
  let handle: number;
  try {
    handle = openSync(path, 'r');
  } catch {
    return '';
  }
  try {
    const buffer = Buffer.alloc(to - from);
    const read = readSync(handle, buffer, 0, buffer.length, from);
    return buffer.subarray(0, read).toString('utf8');
  } finally {
    closeSync(handle);
  }
}

/**
 * The run of a game an editor plays, with no process of its own. Its box verdict is read from the
 * editor's helper output from where the play begins, so a box an earlier game was ended on is not
 * this game's.
 */
export function gameTheEditorPlays(
  game: Omit<
    GodotProcess,
    'pid' | 'readOffset' | 'exitCode' | 'exitSignal' | 'throughEditor' | 'brokeOn' | 'helperOutputFrom'
  > & { readonly projectPath: string },
): GodotProcess {
  return {
    pid: null,
    readOffset: 0,
    exitCode: null,
    exitSignal: null,
    throughEditor: true,
    brokeOn: null,
    helperOutputFrom: editorHelperOutputSize(game.projectPath),
    ...game,
  };
}

/**
 * How long the report's boundary line waits for the adapter to deliver its copy before the report
 * becomes the console anyway. The editor relays a game's prints once a frame, so the copy arrives
 * within a frame or two. What this absorbs is an editor under load. A print the adapter delivers
 * later than this from before the line is dropped, and nothing after the line is lost either way.
 */
const BOUNDARY_WAIT_MS = 2000;

/**
 * The editor plays the game, and the debug adapter is connected first so nothing is missed.
 *
 * The adapter is where an editor-played game's console comes from: there is no pipe to read,
 * and the editor's own Output dock is not something a server can see. Connecting before the
 * game starts is what puts its first lines in the log rather than losing them, and the
 * breakpoints a caller set earlier are already registered by then.
 */
export async function playThroughEditor(
  server: GodotServer,
  scene: string | null,
  refreshedClasses: readonly string[],
  scanned: ScanWait,
  projectPath: string,
  alreadyPlaying: ReadonlySet<number>,
  runtimeWaitMs: AnnounceBudget,
  ended: EndedRun | null,
  profiled: boolean,
  engineCalls: boolean,
): Promise<ToolResponse> {
  const log = new GameLog();
  // Each step before the play says how long it took, since a start that sat nine seconds between
  // ending the last game and playing this one left nothing to say which step it sat in.
  const connectingFrom = Date.now();
  try {
    await dap(server).connect();
    server.logDebug(`The debug adapter was connected after ${Date.now() - connectingFrom}ms`);
    // Whatever the adapter is still holding belongs to the play before this one. Its buffer
    // survives the run that filled it, and the first drain after a new play took the lot: a
    // finished bench's ten-row table arrived at indices 0 to 29 of the new run's answer, under
    // the new run's startedAt, with the engine's banner in the middle as the only boundary. A
    // scene that cannot print a bench table was reported as having printed one. Dropped before
    // the editor is asked to play, so nothing of the new run's own is thrown away with it.
    server.dapClient?.getOutput(true);
  } catch (error) {
    return server.createErrorResponse(
      `The editor is connected but its debug adapter is not: ${errorMessage(error)}`,
      [
        `This asked on port ${dap(server).port}, which is where the connected editor says it serves`,
        "Godot binds its debug adapter once, as the editor starts, and reports a failure only in the editor's own log panel: editor_launch rebind binds it again in place",
        'GDHARNESS_DAP_PORT points this server at another one',
      ],
    );
  }

  const stranger = await adapterBelongsElsewhere(server);
  if (stranger !== null) {
    return server.createErrorResponse(stranger, [
      'editor_status names the editor on the bridge and the port it says it serves',
      'GDHARNESS_DAP_PORT points this server at the right one',
      'Closing the other editor, or moving its debug adapter port in its editor settings, frees this one',
    ]);
  }

  // Every breakpoint held, sent again: the editor keeps one set through the adapter for a
  // single play, measured, so the second play through a breakpoint ran straight past it.
  const sendingFrom = Date.now();
  const breakpoints = await dapHoldingBreakpointsOf(server, projectPath).reapplyBreakpoints();
  server.logDebug(`Breakpoints were sent again after ${Date.now() - sendingFrom}ms`);

  // In one of the machine's engine slots, like every engine started for a call, taken before the
  // play so a full machine holds the play rather than the game.
  const slot = await slotForCall();
  // Armed before the play rather than switched on after it, so the profiler goes on as the game's
  // debugger session starts, which is before any of its scripts have run.
  if (profiled) {
    const armed = await handleViaBridge(server, 'profile_start', {
      arm: true,
      frameFunctions: profileFrameFunctions(projectPath),
      engineCalls,
    });
    if (armed.isError === true) {
      slot.release();
      return armed;
    }
  }
  const answer = await handleViaBridge(
    server,
    'play_scene',
    scene === null ? {} : { scenePath: `res://${scene}` },
  );
  if (answer.isError === true) {
    slot.release();
    return answer;
  }

  // A file of its own for a run the editor plays. Its console comes over the adapter and used to
  // live only in the buffer of the server holding it, so a reconnect took the whole run's output
  // with it and the answer could explain the loss but not undo it. Written here as it is drained,
  // the run survives its server the way a spawned one does.
  const startedAt = Date.now();
  // The steps between the play and the announce wait say how long each took, as the ones before
  // the play do: on the Windows leg the wait began 705 ms after a play whose game announced at 300,
  // and found it at once, with nothing to say which of these held the server. Two of them rename
  // over a file and wait out a process holding it open, which blocks for up to a second.
  const steps: string[] = [];
  let stepFrom = startedAt;
  const step = (name: string): void => {
    const now = Date.now();
    steps.push(`${name} ${now - stepFrom}ms`);
    stepFrom = now;
  };
  const transcript = openTranscript(startedAt);
  closeSync(transcript.fd);
  step('transcript');
  const playAnswer = asParams(JSON.parse(answer.content[0]?.text ?? '{}'));
  const which = playOf(playAnswer);
  const played = gameTheEditorPlays({
    log,
    transcript: transcript.path,
    projectPath,
    startedAt,
    announcedBefore: alreadyPlaying,
    seenPlaying: readBoolean(playAnswer, 'playing') === true,
    ...(which === null ? {} : { play: which }),
    bootScene: runtimeWaitMs.scene,
    slot,
  });
  holdRun(server, played);
  await noteTheLatestRun(server, { projectPath, pid: null, startedAt });
  step('latest run');
  watchThePlayedConsole(server);
  await writeEditorRunNoteAsync({
    projectPath,
    transcript: transcript.path,
    startedAt,
    ...(which === null ? {} : { play: which }),
  });
  step('run note');
  sweepTranscripts();
  step('sweep');
  server.logDebug(`After the play: ${steps.join(', ')}`);

  // No arguments, by construction: a run carrying any is started by this server rather than played
  // by the editor, so the editor path cannot be the one that bought itself a long boot.
  const runtime = await runtimeUp(server, played, projectPath, alreadyPlaying, runtimeWaitMs, false);
  // A game that did not announce inside the wait is tied later or never, and nothing ends a lock
  // naming this server until it goes, so the slot is given back rather than held for a run it
  // cannot see end.
  settledRunSlot(played);
  return server.jsonTextResponse({
    started: true,
    through: 'editor',
    scene: scene === null ? 'the main scene' : `res://${scene}`,
    profile: profileOnStart(profiled, 'editor', runtimeAddonRegistered(projectPath)),
    refreshedClasses,
    ...scanWaitAnswer(scanned),
    // Which port the editor's debugger took, since it is the one port Godot has no command
    // line option for and the addon moves itself off when another editor is holding it.
    debugPort: readNumber(playAnswer, 'debugPort'),
    endedPreviousRun: endedPreviousRun(ended),
    previousRunLeft: previousRunLeft(ended),
    ...previousRunHow(ended),
    // What the game was told to stop on before it started, so a play that runs through a line
    // the caller asked for is checked against this rather than against memory. Absent when
    // nothing is held, and the refusals only when there were any.
    breakpoints:
      breakpoints.applied.length === 0
        ? undefined
        : breakpointsAsProjectSpells(projectPath, breakpoints.applied),
    breakpointsRefused:
      breakpoints.refused.length === 0
        ? undefined
        : breakpoints.refused.map((one) => ({
            scriptPath: projectSpelling(projectPath, one.scriptPath),
            reason: one.reason,
          })),
    runtime,
    message:
      'The editor is playing it, so its debugger holds it: the debug_* tools can reach it, ' +
      "editor_output reads its console through the debug adapter and the runtime's report of it, and editor_run stop ends it." +
      endedToStartThis(ended),
  });
}

/**
 * Moves what the debug adapter has heard into the game's log.
 *
 * Pulled when somebody asks rather than pushed as it arrives, so the one buffer the adapter
 * keeps is read in order and nothing is counted twice. A game this server spawned has a pipe
 * instead and nothing to drain.
 */
export function drainEditorOutput(server: GodotServer, game: GodotProcess): void {
  if (!game.throughEditor) {
    return;
  }
  drainErrorReport(server, game);
  if (!server.dapClient) {
    return;
  }
  // With a file, the lines are already in it: the adapter writes them there as they arrive, and
  // the log is filled from the file by the transcript read, which is the same path a run this
  // server spawned takes from its pipe. Draining the buffer here as well would put every line in
  // twice. Without a file, the buffer is the only copy and this is the only thing that empties
  // it, which is a run picked up after a reconnect whose first server left no note. Emptied and
  // dropped when the report is the console, which holds the same prints.
  if (game.transcript === null) {
    const heard = server.dapClient.getOutput(true);
    if (game.consoleFromReport !== true) {
      for (const line of heard) {
        game.log.append('stdout', line.endsWith('\n') ? line : `${line}\n`);
      }
    }
  }
  // An adapter that has gone was the only source of an editor-played run's prints before the
  // runtime wrote them to its report, and losing it is silent from here: getOutput answers
  // nothing, which is the same nothing a run between prints gives. So a long run went on being
  // reported clean with no entries and nothing saying the console had stopped arriving, while
  // the game's own log had every line. Silence that could mean two things is recorded as the
  // one it is. A run whose report is its console has lost nothing with the adapter.
  if (!server.dapClient.isConnected() && game.consoleFromReport !== true) {
    game.consoleLost = true;
  }
  recordWhatItBrokeOn(server, game);
}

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
 * An evaluate of the game the editor plays, [param game] when this server started it, with the
 * game's error breaks held off while it runs.
 *
 * An evaluate loads the script of every global class (core/debugger/remote_debugger.cpp). One
 * that does not parse breaks the held game on its parse error before the engine prints it
 * (modules/gdscript/gdscript.cpp, reload). The editor asks that break for no stack, so the
 * adapter waits on one for good. Measured against a real editor: the evaluate went unanswered,
 * every debug call after it timed out, and the game stayed held where nothing could let it go.
 *
 * Held off, the error is printed into the game's report instead. Each error the evaluate raised
 * is marked as its own, so the run stays clean. A script among them that does not parse leaves
 * the frames unreadable until the next stop, as [method GodotDAPClient.markUnreadable] says.
 */
export async function evaluateInAPlayedGame(
  server: GodotServer,
  game: GodotProcess | null,
  args: unknown,
): Promise<ToolResponse> {
  if (game !== null) {
    drainErrorReport(server, game);
  }
  const from = game?.errorReportOffset ?? 0;
  const held = await handleViaBridge(server, 'error_breaks', { ignore: true });
  let answer: ToolResponse;
  let back: ToolResponse | null = null;
  try {
    answer = await handleDAP(server, 'dap_evaluate', args);
  } finally {
    if (held.isError !== true) {
      back = await handleViaBridge(server, 'error_breaks', {});
    }
  }
  const raised = game === null ? [] : raisedByAnEvaluate(server, game, from);
  if (answer.isError === true) {
    return answer;
  }
  const evaluated = asParams(JSON.parse(answer.content[0]?.text ?? '{}'));
  const { failed, notes } = whatAnEvaluateRaised(server, evaluated, raised, back);
  const { note: _replaced, ...rest } = evaluated;
  return {
    content: [
      {
        type: 'text',
        text: answerJson({
          ...rest,
          ...(failed === '' ? {} : { failed }),
          ...(notes.length === 0 ? {} : { note: notes.join(' ') }),
        }),
      },
    ],
  };
}

/**
 * What the errors an evaluate raised say of it: [param failed] is the text of those it raised
 * itself, and [param notes] are what the answer tells the caller besides. [param back] is the
 * answer of putting the error breaks back, when that was asked.
 */
function whatAnEvaluateRaised(
  server: GodotServer,
  evaluated: OperationParams,
  raised: { text: string; file: string }[],
  back: ToolResponse | null,
): { failed: string; notes: string[] } {
  const notes: string[] = [];
  const failed = raised
    .filter((error) => error.file === RAISED_FROM['debug_state evaluate'])
    .map((error) => error.text)
    .join(' ');
  // The adapter's note says a null may be a failure nobody can tell apart, and the report tells it.
  const unsure = readString(evaluated, 'note');
  if (unsure !== undefined && failed === '') {
    notes.push(unsure);
  }
  const scripts = [...new Set(raised.map((error) => error.file).filter((file) => file.startsWith('res://')))];
  if (scripts.length > 0) {
    const unparsed = `An evaluate loads the script of every global class in the project first, and so loaded ${scripts.join(' and ')}, which ${scripts.length === 1 ? 'does' : 'do'} not parse. Until the game next stops, the engine answers every frame's variables with none and lets the game go on rather than answer an evaluate, so neither is asked: debug_control step_over stops it at the next line, where both read true again. script_diagnostics on the script gives its errors, and once it parses an evaluate leaves the frames alone.`;
    dap(server).markUnreadable(unparsed);
    notes.push(unparsed);
  }
  const restored =
    back === null || back.isError === true
      ? undefined
      : readString(asParams(JSON.parse(back.content[0]?.text ?? '{}')), 'note');
  if (restored !== undefined) {
    notes.push(restored);
  }
  return { failed, notes };
}

/**
 * The errors [param game] reported since byte [param from] of its report, each marked as raised by
 * an evaluate, so the run stays clean. None for a game with no report.
 */
function raisedByAnEvaluate(
  server: GodotServer,
  game: GodotProcess,
  from: number,
): { text: string; file: string }[] {
  if (typeof game.errorReport !== 'string') {
    return [];
  }
  drainErrorReport(server, game);
  const raised = errorsInReport(bytesBetween(game.errorReport, from, game.errorReportOffset ?? from));
  for (const error of raised) {
    const mark = raisedMark('debug_state evaluate', error.text, error.file);
    if (game.transcript !== null) {
      appendFileSync(game.transcript, mark);
    } else {
      game.log.append('stderr', mark);
    }
  }
  return raised;
}

/**
 * The announced game the boundary line [param line] names by its announcement, tied to [param
 * run] when it is one this run's own could be. For a run the usual tie left open, because two
 * games of the project announced since the play began: the line is the game saying which it is.
 */
function announcedPidNamedBy(server: GodotServer, run: GodotProcess, line: string): number | undefined {
  const linePid = /runtime-(\d+)\.json$/.exec(line.trim())?.[1];
  if (linePid === undefined) {
    return undefined;
  }
  const before = run.announcedBefore ?? new Set<number>();
  const theOne = announcedOfTheRunsProject(server, run, runtimesAnnounced().running).find(
    (one) => one.pid === Number(linePid) && !before.has(one.pid) && isTheGameOf(server, run, one),
  );
  if (theOne !== undefined) {
    tie(server, run, theOne);
  }
  return run.announcedPid;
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
 * The error the editor broke the game on, written into the log the way a printed one would be.
 *
 * Godot prints none of it. It halts the game and names the error in the `stopped` event alone,
 * so a log built from what the adapter printed held no trace of it: a game sitting dead at a
 * script error counted zero errors and answered `clean`, while every runtime call against it
 * timed out with nothing anywhere saying why. Measured against a real editor, where a save
 * carrying one bad field broke the game on load and editor_output reported a clean run.
 *
 * Not when the game reports its own errors: the engine logs the error before it breaks on it,
 * measured against a real editor with the report read and the halt seen in one answer, so a
 * run with a report already has the error as an entry with its `at:` line and backtrace, and
 * recording the halt as well counted one error twice. The halt still says where the game is
 * held, under heldAt.
 */
function recordWhatItBrokeOn(server: GodotServer, game: GodotProcess): void {
  const halt = server.dapClient?.whereItStopped() ?? null;
  if (
    halt?.reason !== 'exception' ||
    halt.text === '' ||
    game.brokeOn === halt.text ||
    typeof game.errorReport === 'string'
  ) {
    return;
  }
  game.brokeOn = halt.text;
  game.log.record('error', halt.text);
}
