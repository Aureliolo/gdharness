import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { csprojOf } from '../csharp-build.js';
import type { GodotProcess } from '../godot-process.js';
import { engineFlagsAmongGameArgs, SAVES_NOT_MOVED_NOTE, savesStayPut } from '../launch.js';
import type { GodotServer } from '../server.js';
import { editorHasAnotherThan, editorOnTheBridge } from './editor-connection.js';
import {
  endedPreviousRun,
  endedToStartThis,
  previousRunHow,
  previousRunLeft,
  runtimeUp,
} from './game-announce.js';
import { runtimeOfTheStart } from './game-retry.js';
import { mainSceneOf, needsItsOwnProcess, type RunPlayed } from './game-run.js';
import { breakpointsAsProjectSpells, dapHoldingBreakpointsOf } from './language-servers.js';
import { profileOnStart, runtimeAddonRegistered } from './profile.js';
import { anotherProjectThanOurs } from './run-identity.js';
import { scanWaitAnswer } from './scan-wait.js';

const OWN_DEBUGGER =
  ' Its debugger is the keeper holding it rather than the editor, so the debug_* tools answer for it all the same: breakpoints stop it, and debug_control pause breaks into it wherever it is, which the editor offers no way to do.';

const HOST_ENDED_NOTE =
  ' If the run this ended was the host the relay leads to, give the client a savesIn of its own, so that its start goes beside the host.';

export function leftRunningNote(
  stranded: readonly { pid: number; protocol: number | null }[],
  project?: string,
): string {
  if (stranded.length === 0) {
    return '';
  }
  const pids = stranded
    .map((one) => (one.protocol === null ? `pid ${one.pid}` : `pid ${one.pid} on protocol ${one.protocol}`))
    .join(', ');
  const withProject = project === undefined ? '' : ` and projectPath ${project}`;
  const [only] = stranded;
  return stranded.length === 1 && only !== undefined
    ? ` A game of this project was already running and still is: ${pids}. Starting this one did not end it, because this server did not start it. editor_run stop with pid ${only.pid}${withProject} ends it and leaves this run going.`
    : ` ${stranded.length} games of this project were already running and still are: ${pids}. Starting this one did not end them, because this server did not start them. editor_run stop with the pid of each${withProject} ends it and leaves this run going.`;
}

export function engineFlagsNote(args: readonly string[]): string | undefined {
  const among = engineFlagsAmongGameArgs(args);
  if (among.length === 0) {
    return undefined;
  }
  const flags = among.join(', ');
  return `${flags} ${among.length === 1 ? 'is a flag' : 'are flags'} the engine reads, and args goes to the game after --, where the engine does not read ${among.length === 1 ? 'it' : 'them'}. engineArgs hands the engine its own flags. ${among.length === 1 ? 'Leave it' : 'Leave them'} in args only for a game that reads ${among.length === 1 ? 'that flag' : 'those flags'} itself.`;
}

function racingNote(headless: boolean, engineArgs: readonly string[]): string | undefined {
  const at = engineArgs.indexOf('--fixed-fps');
  if (!headless || at === -1) {
    return undefined;
  }
  const fps = engineArgs[at + 1] ?? '';
  return `--fixed-fps ${fps} gives every frame 1/${fps} of a second of game time and stops holding frames to the clock, and a headless game has no window's refresh to wait on, so its game time races ahead: one given --fixed-fps 60 ran about two hours of game time in a second, and an animation or timer is over before the next call reaches it. --max-fps does not hold it back. Start it without --fixed-fps to keep it to the clock, and with --max-fps alone to cap its frames.`;
}

function stoppingNote(server: GodotServer, run: RunPlayed): string | undefined {
  return run.stopOnError && server.godotBridge.isConnected()
    ? ` The editor's game cannot be told to stop on a script error, so this one was started here.${OWN_DEBUGGER}`
    : undefined;
}

function whyNotPlayedByTheEditor(run: RunPlayed): string | undefined {
  const { given, flags, asked, otherGodot, silentOnlyHere } = run;
  if (otherGodot !== undefined) {
    return ` The editor plays a game only on its own engine, so a run on another was started here.${OWN_DEBUGGER}`;
  }
  if (given.length > 0 || flags.length > 0) {
    return ` The editor cannot be handed arguments for a game it plays, so this one was started here.${OWN_DEBUGGER}`;
  }
  if (needsItsOwnProcess(asked)) {
    return ` The editor plays a game with its own environment, so a run given one was started here.${OWN_DEBUGGER}`;
  }
  if (silentOnlyHere) {
    return (
      ' The editor cannot play a game silent, which takes an engine flag, so this one was ' +
      `started here, silent as every run is unless asked otherwise, and silent: false plays it through the editor, with sound.${OWN_DEBUGGER}`
    );
  }
  if (csprojOf(run.project.value.path) !== null) {
    return ` The editor keeps a C# exception in its debugger, where editor_output cannot read it, so this C# project's game was started here.${OWN_DEBUGGER}`;
  }
  return undefined;
}

function spawnedInsteadNote(server: GodotServer, run: RunPlayed): string {
  const { exported, editorWouldPlay } = run;
  if (exported !== null) {
    return ' An exported build is started without a debugger, since a release build quits when given one, so breakpoints and debug_state do not reach it.';
  }
  if (editorHasAnotherThan(server, run.project.value.path)) {
    return ` This game was started here, since ${editorOnTheBridge(server)} has ${server.godotBridge.getStatus().projectPath} open and plays only that project.${OWN_DEBUGGER}`;
  }
  const keptFromTheEditor =
    server.godotBridge.isConnected() && editorWouldPlay ? whyNotPlayedByTheEditor(run) : undefined;
  if (keptFromTheEditor !== undefined) {
    return keptFromTheEditor;
  }
  if (server.godotBridge.isConnected() && !editorWouldPlay) {
    return ` The editor plays this project's games with a window, so a headless run was started here. With --headless in the project's editor/run/main_run_args, which project_settings sets, the editor plays it headless.${OWN_DEBUGGER}`;
  }
  return '';
}

function stopsOnErrorSaid(projectPath: string): string {
  const csharp =
    csprojOf(projectPath) === null
      ? ''
      : ' A C# exception stops it after the frame that threw, with no C# stack to read: editor_output has the backtrace.';
  return ` It stops at the first script error, where debug_state reads the stack and variables and debug_control continue goes on.${csharp}`;
}

function startedMessage(
  server: GodotServer,
  run: RunPlayed,
  started: GodotProcess,
  said: { endedForThis: string; alsoRunning: string; holding: boolean },
): string {
  const held =
    started.keeper !== undefined && said.holding
      ? ' It stops at the lines under breakpoints, and debug_state stack reads where it is held.'
      : '';
  const stops = run.stopOnError ? stopsOnErrorSaid(run.project.value.path) : '';
  const spawnedInstead = stoppingNote(server, run) ?? spawnedInsteadNote(server, run);
  const hostEnded = said.endedForThis !== '' && started.network !== undefined ? HOST_ENDED_NOTE : '';
  return `Use editor_output for what it prints and editor_run stop to end it.${held}${stops}${spawnedInstead}${said.endedForThis}${hostEnded}${said.alsoRunning}`;
}

async function runtimeOfTheExport(
  server: GodotServer,
  run: RunPlayed,
  started: GodotProcess,
): Promise<Record<string, unknown> | undefined> {
  const { project, alreadyPlaying, runtimeWaitMs, own } = run;
  return runtimeAddonRegistered(project.value.path)
    ? await runtimeUp(server, started, project.value.path, alreadyPlaying, runtimeWaitMs, own.length > 0)
    : undefined;
}

export async function spawnedStartAnswer(
  server: GodotServer,
  run: RunPlayed,
  first: GodotProcess,
  cmdArgs: readonly string[],
  launch: () => Promise<GodotProcess | { error: string }>,
): Promise<ToolResponse> {
  const {
    project,
    exported,
    own,
    flags,
    asked,
    engine,
    sceneArgument,
    refreshed,
    scanned,
    ended,
    wereHereFirst,
    headless,
    profiled,
  } = run;
  const { started, runtime } =
    exported !== null
      ? { started: first, runtime: await runtimeOfTheExport(server, run, first) }
      : await runtimeOfTheStart(server, run, first, launch);
  const endedForThis = endedToStartThis(ended);
  const stranded = wereHereFirst.filter((one) => one.pid !== ended?.pid && alive(one.pid));
  const handed = dapHoldingBreakpointsOf(server, project.value.path).breakpointsHeld();
  const alsoRunning = leftRunningNote(stranded, anotherProjectThanOurs(server, project.value.path));
  return server.jsonTextResponse({
    started: true,
    through: 'gdharness',
    engineNote: engine.note ?? undefined,
    alsoRunning: stranded.length === 0 ? undefined : stranded.map((one) => one.pid),
    pid: started.pid,
    executable: exported?.ok === true ? exported.shownAs : undefined,
    scene:
      exported !== null
        ? undefined
        : sceneArgument === null
          ? mainSceneOf(project.value.file)
          : `res://${sceneArgument}`,
    arguments: cmdArgs,
    argsNote: engineFlagsNote(own),
    framesNote: racingNote(headless, flags),
    transcript: started.transcript,
    network: started.network?.report(),
    breakpoints:
      started.keeper === undefined || handed.length === 0
        ? undefined
        : breakpointsAsProjectSpells(project.value.path, handed),
    profile: profileOnStart(profiled, 'gdharness', runtimeAddonRegistered(project.value.path)),
    refreshedClasses: refreshed,
    ...scanWaitAnswer(scanned),
    savesNote: asked.savesIn !== undefined && savesStayPut() ? SAVES_NOT_MOVED_NOTE : undefined,
    endedPreviousRun: endedPreviousRun(ended),
    previousRunLeft: previousRunLeft(ended),
    ...previousRunHow(ended),
    runtime,
    message: startedMessage(server, run, started, { endedForThis, alsoRunning, holding: handed.length > 0 }),
  });
}
