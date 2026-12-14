import { appendFileSync, closeSync, openSync, readSync } from 'node:fs';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { editorHelperOutputSize } from '../editor-log.js';
import { settledRunSlot, slotForStart } from '../engine-slots.js';
import { errorMessage } from '../errors.js';
import { errorsInReport, GameLog, RAISED_FROM, raisedMark } from '../game-log.js';
import type { GodotProcess } from '../godot-process.js';
import { openTranscript, sweepTranscripts, writeEditorRunNoteAsync } from '../run-record.js';
import { profileFrameFunctions } from '../script-profile.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readBoolean, readNumber, readString } from '../tool-args.js';
import { handleViaBridge } from './bridge-calls.js';
import { drainErrorReport } from './error-report.js';
import { watchThePlayedConsole } from './game-adopt.js';
import {
  type AnnounceBudget,
  type EndedRun,
  endedPreviousRun,
  endedToStartThis,
  previousRunHow,
  previousRunLeft,
  runtimeUp,
} from './game-announce.js';
import {
  adapterBelongsElsewhere,
  breakpointsAsProjectSpells,
  dap,
  dapHoldingBreakpointsOf,
  handleDAP,
} from './language-servers.js';
import { profileOnStart, runtimeAddonRegistered } from './profile.js';
import { projectSpelling, SLOTS_BUSY_SOLUTIONS } from './refusals.js';
import { playOf } from './run-facts.js';
import { holdRun, noteTheLatestRun } from './run-identity.js';
import { type ScanWait, scanWaitAnswer } from './scan-wait.js';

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
 * editor's helper output from where the play begins.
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
 * The editor plays the game, with the debug adapter connected first: its console comes from the
 * adapter, and connecting before the start keeps the first lines and registered breakpoints.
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
  outOfSight: boolean,
): Promise<ToolResponse> {
  const log = new GameLog();
  // Each step before the play says how long it took, so a start that sat for seconds can be placed.
  const connectingFrom = Date.now();
  try {
    await dap(server).connect();
    server.logDebug(`The debug adapter was connected after ${Date.now() - connectingFrom}ms`);
    // Whatever the adapter still holds belongs to the play before this one: its buffer survives the
    // run, and the first drain took the lot, reporting a finished bench's table as the new run's.
    // Dropped before the editor plays, so none of the new run's own is lost.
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
  const slot = await slotForStart(runtimeWaitMs.ms);
  if ('busy' in slot) {
    return server.createErrorResponse(`The game could not be played: ${slot.busy}`, SLOTS_BUSY_SOLUTIONS);
  }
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

  // A file of its own for a run the editor plays, written as the console is drained, so the run
  // survives its server as a spawned one does.
  const startedAt = Date.now();
  // The steps between the play and the announce wait say how long each took: two rename over a file
  // and wait out a process holding it open, which blocks for up to a second.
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
    ...(outOfSight ? { outOfSight: true as const } : {}),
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
 * Moves what the debug adapter heard into the game's log. Pulled on request, not pushed, so its one
 * buffer is read in order and nothing is counted twice. A spawned game has a pipe and nothing to
 * drain.
 */
export function drainEditorOutput(server: GodotServer, game: GodotProcess): void {
  if (!game.throughEditor) {
    return;
  }
  drainErrorReport(server, game);
  if (!server.dapClient) {
    return;
  }
  // With a file, the adapter has already written the lines there and the transcript read fills the
  // log, so draining as well would double them. Without one the buffer is the only copy, as for a
  // run picked up after a reconnect. Emptied and dropped when the report is the console.
  if (game.transcript === null) {
    const heard = server.dapClient.getOutput(true);
    if (game.consoleFromReport !== true) {
      for (const line of heard) {
        game.log.append('stdout', line.endsWith('\n') ? line : `${line}\n`);
      }
    }
  }
  // A gone adapter was the only source of an editor-played run's prints before the report, and
  // getOutput then answers the same nothing as a run between prints, so the loss is recorded as
  // such. A run whose report is its console loses nothing.
  if (!server.dapClient.isConnected() && game.consoleFromReport !== true) {
    game.consoleLost = true;
  }
  recordWhatItBrokeOn(server, game);
}

/**
 * An evaluate of the game the editor plays, with its error breaks held off. It loads every global
 * class script, and one that does not parse breaks the held game before the engine prints it,
 * leaving the adapter waiting. Held off, the error goes into the report marked as the evaluate's.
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
 * itself, [param notes] what the answer tells besides, [param back] the answer of putting the
 * breaks back.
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
 * The error the editor broke the game on, written into the log as a printed one would be. Godot
 * names it only in the `stopped` event, so a game dead at a script error answered `clean`. Not when
 * the game has a report: the engine logs the error first, and the halt would count it twice.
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
