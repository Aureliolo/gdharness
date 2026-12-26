import { appendFileSync, closeSync, openSync, readSync } from 'node:fs';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { editorHelperOutputSize } from '../editor-log.js';
import { settledRunSlot, slotForStart } from '../engine-slots.js';
import { errorMessage } from '../errors.js';
import { errorsInReport, GameLog, RAISED_FROM, raisedMark } from '../game-log.js';
import type { GodotProcess } from '../godot-process.js';
import { profileFrameFunctions } from '../profile-capture.js';
import { openTranscript, sweepTranscripts, writeEditorRunNoteAsync } from '../run-record.js';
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
  const connectingFrom = Date.now();
  try {
    await dap(server).connect();
    server.logDebug(`The debug adapter was connected after ${Date.now() - connectingFrom}ms`);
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

  const sendingFrom = Date.now();
  const breakpoints = await dapHoldingBreakpointsOf(server, projectPath).reapplyBreakpoints();
  server.logDebug(`Breakpoints were sent again after ${Date.now() - sendingFrom}ms`);

  const slot = await slotForStart(runtimeWaitMs.ms);
  if ('busy' in slot) {
    return server.createErrorResponse(`The game could not be played: ${slot.busy}`, SLOTS_BUSY_SOLUTIONS);
  }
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

  const startedAt = Date.now();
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

  const runtime = await runtimeUp(server, played, projectPath, alreadyPlaying, runtimeWaitMs, false);
  settledRunSlot(played);
  return server.jsonTextResponse({
    started: true,
    through: 'editor',
    scene: scene === null ? 'the main scene' : `res://${scene}`,
    profile: profileOnStart(profiled, 'editor', runtimeAddonRegistered(projectPath)),
    refreshedClasses,
    ...scanWaitAnswer(scanned),
    debugPort: readNumber(playAnswer, 'debugPort'),
    endedPreviousRun: endedPreviousRun(ended),
    previousRunLeft: previousRunLeft(ended),
    ...previousRunHow(ended),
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

export function drainEditorOutput(server: GodotServer, game: GodotProcess): void {
  if (!game.throughEditor) {
    return;
  }
  drainErrorReport(server, game);
  if (!server.dapClient) {
    return;
  }
  if (game.transcript === null) {
    const heard = server.dapClient.getOutput(true);
    if (game.consoleFromReport !== true) {
      for (const line of heard) {
        game.log.append('stdout', line.endsWith('\n') ? line : `${line}\n`);
      }
    }
  }
  if (!server.dapClient.isConnected() && game.consoleFromReport !== true) {
    game.consoleLost = true;
  }
  recordWhatItBrokeOn(server, game);
}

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
