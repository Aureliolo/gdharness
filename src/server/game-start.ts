/** Starting a game with run_project, and the checks and answers around the start. */

import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { halfAsLongAgain, MAIN_SCENE, readBootNoteAsync, waitSizedTo, writeBootNote } from '../boot-note.js';
import { callSignal } from '../call-signal.js';
import type { StoppedAt } from '../dap_client.js';
import { desktopBoxEnding, HIDDEN_DESKTOP, isBoxVerdict } from '../desktop.js';
import { editorHelperEntries } from '../editor-log.js';
import { runtimeAddonOfAnotherRelease } from '../editor-open.js';
import { diedAtStartOf, startedUntilItRuns } from '../engine-run.js';
import { foldedRepeats, type Severity } from '../game-log.js';
import type { EndedThrough, GodotProcess } from '../godot-process.js';
import {
  engineFlagsAmongGameArgs,
  environmentFor,
  resolveHeadless,
  resolveSilent,
  runArguments,
  SAVES_NOT_MOVED_NOTE,
  savesStayPut,
} from '../launch.js';
import { exportedBuild, isSameDirectory, resolveWithinProject } from '../paths.js';
import { parseProjectGodot } from '../resources.js';
import { readRunRecord } from '../run-record.js';
import { currentRunner, runLine } from '../runner.js';
import {
  ANNOUNCE_BUDGET_MS,
  announcedSince,
  CONSOLE_BOUNDARY,
  discoverRuntimes,
  type RuntimeEndpoint,
} from '../runtime-client.js';
import { runtimeDirectory } from '../runtime-directories.js';
import type { GodotServer } from '../server.js';
import { SERVER_VERSION } from '../server-version.js';
import { gdUnit4Unusable, RUNTIME_SCRIPT } from '../setup.js';
import { ENGINE_STARTS, START_RETRY_MS } from '../start-race.js';
import { endedAsItStarted } from '../start-watch.js';
import { capsFrames, ProjectScripts } from '../suite-plan.js';
import { hasSuitesScene, SUITES_SCENE, suitesSceneArgs } from '../suites-scene.js';
import { caseInSuites, scriptsWithoutCases } from '../test-selection.js';
import {
  type OperationParams,
  readBoolean,
  readNonEmptyString,
  readNonNegativeNumber,
  readPositiveNumber,
  readStringArray,
} from '../tool-args.js';
import { runtimeStaleNote } from './answers.js';
import { editorOnTheBridge } from './editor-launch.js';
import { playThroughEditor } from './editor-play.js';
import {
  adoptRecordedRuns,
  announcedPidOf,
  anotherServersGameGoing,
  anotherServersGameRefusal,
  isTheGameOf,
  pickUpWhatTheEditorIsPlaying,
  theRunsAmong,
  tie,
} from './game-adopt.js';
import { checkState, everyRuntimeOfOurs, isOfPlace, isTheProcessOf, ourProject } from './game-pick.js';
import { drainTranscript, launchKeptGame, spawnGame } from './game-spawn.js';
import { type Ending, endActiveGame, stopWaitMs } from './game-stop.js';
import {
  afterTheImport,
  importWhatChanged,
  refreshStaleClasses,
  type ScanWait,
  scanWaitAnswer,
  untilTheEditorsScanIsWritten,
} from './import-scan.js';
import { breakpointsAsProjectSpells, dapHoldingBreakpointsOf } from './language-servers.js';
import { profileOnStart, runtimeAddonRegistered } from './profile.js';
import {
  checkedProject,
  chosenEngine,
  engineArguments,
  otherEngine,
  type RunEnvironment,
  runEnvironment,
} from './project-checks.js';
import { PATH_SOLUTIONS } from './refusals.js';
import { stillRunning } from './run-facts.js';
import { foldedEntriesAnswer } from './run-output.js';
import { RUN_POLL_MS, runStillGoing } from './run-wait.js';
import { keptHold } from './runtime-calls.js';
import { gdUnit4From, testPathsIn, whenEnded } from './test-run.js';

/** What a run this server starts has instead of the editor's debugger, said where one is started. */
const OWN_DEBUGGER =
  ' Its debugger is the keeper holding it rather than the editor, so the debug_* tools answer for it all the same: breakpoints stop it, and debug_control pause breaks into it wherever it is, which the editor offers no way to do.';

/** The most runs that have ended that a server keeps for reading, the oldest going first. */
const ENDED_RUNS_KEPT = 16;

/** How many frames a boot check runs and how long it may take, from its arguments or the defaults. */
function bootLimits(args: OperationParams): { readonly frames: number; readonly timeoutMs: number } {
  return {
    frames: readPositiveNumber(args, 'frames') ?? 3,
    timeoutMs: readPositiveNumber(args, 'timeoutMs') ?? 60000,
  };
}

/**
 * The run a start ended to happen, or tried to. The pid is the run's own or the one its game
 * announced, and null for a game the editor was playing that never announced one, which is the one
 * kind of run with no number of any sort.
 */
export interface EndedRun {
  readonly pid: number | null;
  readonly ending: Ending;
  /** How the start ended it, when it did: see `GodotProcess.endedThrough`. */
  readonly through?: EndedThrough;
  /** Why a start that asked the run to close first had to end it another way. */
  readonly notClosedBecause?: string;
  /** Why nothing was signalled, for a run whose pid no longer answered as it. */
  readonly notEndedBecause?: string;
}

/**
 * How a start ended the run before it, and why it left one it did not end, as a stop says both. The
 * answer is the only place this survives: the run's log, which also records it, is replaced by the
 * new run's.
 */
export function previousRunHow(ended: EndedRun | null): {
  endedPreviousRunThrough?: EndedThrough;
  previousRunLeftBecause?: string;
  previousRunNotClosedBecause?: string;
} {
  if (ended === null) {
    return {};
  }
  return {
    ...(ended.through === undefined || ended.ending === 'refused'
      ? {}
      : { endedPreviousRunThrough: ended.through }),
    ...(ended.ending === 'refused' && ended.notEndedBecause !== undefined
      ? { previousRunLeftBecause: ended.notEndedBecause }
      : {}),
    ...(ended.notClosedBecause === undefined ? {} : { previousRunNotClosedBecause: ended.notClosedBecause }),
  };
}

/**
 * The field on a start's answer: the number when there is one, true when a run was ended and has
 * none. Absent for a run nothing was signalled for, and for one still running after the wait,
 * which `previousRunLeft` names instead: a caller reading this field is reading whether the run it
 * had is over.
 */
export function endedPreviousRun(ended: EndedRun | null): number | true | undefined {
  if (ended?.ending !== 'gone') {
    return undefined;
  }
  return ended.pid ?? true;
}

/** The field on a start's answer for a run it could not end, which is still going beside the new one. */
export function previousRunLeft(ended: EndedRun | null): number | undefined {
  return (ended?.ending === 'refused' || ended?.ending === 'lingering') && ended.pid !== null
    ? ended.pid
    : undefined;
}

/**
 * The sentence a start adds for the games of its project that were already running and that it
 * did not end, because this server did not start them: each named, and the call that ends it.
 */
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
  // A project the editor does not have open is named, since a stop naming none looks for the pid
  // among the editor's project's games.
  const withProject = project === undefined ? '' : ` and projectPath ${project}`;
  const [only] = stranded;
  return stranded.length === 1 && only !== undefined
    ? ` A game of this project was already running and still is: ${pids}. Starting this one did not end it, because this server did not start it. editor_run stop with pid ${only.pid}${withProject} ends it and leaves this run going.`
    : ` ${stranded.length} games of this project were already running and still are: ${pids}. Starting this one did not end them, because this server did not start them. editor_run stop with the pid of each${withProject} ends it and leaves this run going.`;
}

/** The sentence a start adds to its message when it ended a run to happen. */
export function endedToStartThis(ended: EndedRun | null): string {
  if (ended === null) {
    return '';
  }
  const which =
    ended.pid === null ? 'The game the editor was playing' : `The run that was going, pid ${ended.pid},`;
  if (ended.ending === 'refused') {
    return ` ${which} was not ended: that pid no longer answers as the process the run was started as, so nothing was signalled. If it is still the game, it is running beside this one and you have to end it yourself. If it is not, it belongs to something else.`;
  }
  if (ended.ending === 'unreached') {
    return ` ${which} was not ended here: the editor could not be asked to stop it. The editor stops a play before starting the next, so it is not running beside this one if this start reached the editor.`;
  }
  if (ended.ending === 'lingering') {
    return ` ${which} was told to end to start this one and was still running ${stopWaitMs() / 1000} seconds later, so it is running beside this one: editor_status says when it has gone.`;
  }
  return ` ${which} was ended to start this one. Its output is no longer what editor_output answers about.`;
}

/** The wait a start gives its game to announce, and the boot it was sized to when it was. */
export interface AnnounceBudget {
  readonly ms: number;
  readonly sizedToMs?: number;
  /** The scene the start runs, as its boot is noted under: see `MAIN_SCENE`. */
  readonly scene: string;
}

/**
 * The longest boot a start notes for the next one. A game that spends ten minutes doing what its
 * arguments asked before its first frame is a run, not a boot, and the next start of the project
 * without those arguments should not wait for it.
 */
const LONGEST_BOOT_NOTED_MS = 5 * 60_000;

/**
 * Why the desktop helper ended [param run]'s game on a message box nobody can press, or null. A game
 * this server started prints the helper's line into its own transcript. A game an editor plays has
 * the helper of the editor, whose output is read from where this play began, and the verdict is put
 * in the run's log too, which is what editor_output answers from.
 */
export function boxThatEndedTheGame(
  run: Pick<GodotProcess, 'throughEditor' | 'projectPath' | 'helperOutputFrom' | 'log'> | null,
): string | null {
  if (run === null) {
    return null;
  }
  const viaEditor = run.throughEditor && run.projectPath !== null;
  const printed = viaEditor
    ? editorHelperEntries(run.projectPath ?? '', run.helperOutputFrom ?? 0)
    : run.log.all;
  // The editor's helper output holds the editor's own console. What the game printed is the run's
  // own log, which starts where the play did.
  const ending = desktopBoxEnding(
    printed,
    viaEditor ? run.log.all.filter((entry) => !isBoxVerdict(entry.text)) : undefined,
  );
  if (ending !== null && run.throughEditor && !run.log.all.some((entry) => entry.text === ending)) {
    run.log.record('error', ending);
  }
  return ending;
}

/** What was true when the wait for an announcement ran out. */
interface AfterWaiting {
  /** Whether the addon is on disk at all, since a project without it can never announce. */
  readonly addon: boolean;
  readonly budgetMs: number;
  /** The slowest recent boot the budget was sized to, when it was longer than usual for that reason. */
  readonly sizedToMs?: number;
  readonly heldAt: StoppedAt | null;
  readonly running: boolean;
  /**
   * Whether this run was given arguments of its own, which the note names as a reason it might be
   * late. A caller who asks for six years of simulation before the first frame is drawn has bought
   * the delay and has no way to see that from here: the same project announces promptly without it.
   */
  readonly withArgs: boolean;
  /**
   * Whether this server is set up for one project, which decides what a runtime call naming no
   * project meets while the game has not announced: a refusal, or another project's game.
   */
  readonly servesAProject: boolean;
  /**
   * For a run the editor plays, whether the editor has yet said it is playing it. `running` is
   * true either way while the play is within its grace, and the note says which it is: a game
   * that is up and slow to announce, or one the editor has not started yet.
   */
  readonly playingSeen?: boolean;
  /**
   * Whether the run printed the line its runtime prints as it starts listening. A game that quits
   * in the frame after its runtime came up takes the announcement away with it before the wait
   * looks again, and was answered as one that never announced.
   */
  readonly runtimeCameUp?: boolean;
  /**
   * Why the desktop's helper ended the game on a message box nobody can press, which a game that
   * could not create a renderer opens. Nothing is coming from a game ended there.
   */
  readonly endedOnABox?: string;
}

/**
 * What a start says about the runtime it waited for.
 *
 * `listening: false` is four situations, and three of them are not "there is no runtime". A
 * project that boots slower than the budget was told the same thing as a project with no addon
 * installed, so the honest answer, one more call, looked like the hopeless one. `mayYetAnnounce`
 * is the field that separates them: false is final, true means ask again rather than give up.
 */
export function runtimeVerdict(
  endpoint: RuntimeEndpoint | null,
  after: AfterWaiting,
): Record<string, unknown> {
  if (endpoint !== null) {
    return {
      listening: true,
      pid: endpoint.pid,
      port: endpoint.port,
      ...(endpoint.userDir === undefined ? {} : { userDir: endpoint.userDir }),
    };
  }
  if (after.endedOnABox !== undefined) {
    return { listening: false, mayYetAnnounce: false, note: after.endedOnABox, heldAt: null };
  }
  if (!after.addon) {
    return {
      listening: false,
      mayYetAnnounce: false,
      note: 'this project has no gdharness_runtime addon, so the runtime_* tools have nothing to talk to',
    };
  }
  if (after.heldAt !== null) {
    return {
      listening: false,
      mayYetAnnounce: true,
      note: 'the game stopped before its runtime came up, so the runtime_* tools have nothing to talk to yet: debug_control continue lets it carry on',
      heldAt: after.heldAt,
    };
  }
  const state =
    after.playingSeen === false
      ? 'the editor has not yet reported the game as playing, which a restarted editor does not until its scan is over'
      : 'the game is still running';
  // Said when the wait was already longer than usual for this project, so a caller reading the
  // note does not pass a runtimeWaitMs shorter than the one they just had. A wait the ceiling cut
  // short of half as long again is named as the ceiling, since "half as long again as 100000ms"
  // is not what 60000ms is, and the boot itself is the number the caller sizes their own wait to.
  const sized =
    after.sizedToMs === undefined
      ? ''
      : halfAsLongAgain(after.sizedToMs) > after.budgetMs
        ? `, the longest a start waits unasked though the slowest of its last boots took ${after.sizedToMs}ms to announce,`
        : `, half as long again as the ${after.sizedToMs}ms the slowest of its last boots took,`;
  if (!after.running && after.runtimeCameUp === true) {
    return {
      listening: false,
      mayYetAnnounce: false,
      note: "the game's runtime came up and the game quit before this start could reach it, so there is nothing to talk to: editor_output has what it printed, and a scene that is to be inspected has to stay running past its first frame",
      heldAt: null,
    };
  }
  return {
    listening: false,
    mayYetAnnounce: after.running,
    note: after.running
      ? `nothing announced itself within ${after.budgetMs}ms${sized} and ${state}, so it may announce a moment from now: editor_status says whether it has, and editor_run start takes runtimeWaitMs to wait longer than this${after.withArgs ? ', which a run carrying its own arguments may well need, since whatever they ask the game to do before its first frame is inside this wait' : ''}. ${untilItAnnounces(after.servesAProject)}`
      : `nothing announced itself within ${after.budgetMs}ms${sized} and the game is no longer running, so nothing is going to: editor_output has what it printed on the way down`,
    heldAt: null,
  };
}

/**
 * What a runtime call meets while the game it means has not announced.
 *
 * A start under load answered that the game may yet announce, and the next call naming no project
 * was refused for another project's game being the only one announced. Which of two things happens
 * depends on the server: one set up for a project refuses every other project's game, and one set
 * up for none talks to whichever game is the only one announced.
 */
function untilItAnnounces(servesAProject: boolean): string {
  return servesAProject
    ? "Until it does, a runtime_* call for it waits briefly and is then refused, and another project's game answers only a call whose projectPath names that project."
    : "Until it does, a runtime_* call naming no projectPath reaches whichever game is the only one announced, another project's included, so pass projectPath to be sure the answer is this game's.";
}

/**
 * What to say about engine flags handed to the game in [param args], or undefined when there are
 * none. They go after the `--`, where the engine does not read them: a run given --verbose that way
 * printed the same leak warning without its details three runs in a row, with nothing saying the
 * flag had gone to the game. Said rather than refused, since a game can read a flag of that name.
 */
function engineFlagsNote(args: readonly string[]): string | undefined {
  const among = engineFlagsAmongGameArgs(args);
  if (among.length === 0) {
    return undefined;
  }
  const flags = among.join(', ');
  return `${flags} ${among.length === 1 ? 'is a flag' : 'are flags'} the engine reads, and args goes to the game after --, where the engine does not read ${among.length === 1 ? 'it' : 'them'}. engineArgs hands the engine its own flags. ${among.length === 1 ? 'Leave it' : 'Leave them'} in args only for a game that reads ${among.length === 1 ? 'that flag' : 'those flags'} itself.`;
}

/**
 * What a headless start given --fixed-fps among [param engineArgs] is told, or undefined. The flag
 * stops holding frames to the clock, and headless there is no window's refresh to wait on: a game
 * given --fixed-fps 60 ran 447,692 frames and 7,461 seconds of game time in one second, so a
 * caller waiting 30 frames for an animation halfway through found it long over.
 */
function racingNote(headless: boolean, engineArgs: readonly string[]): string | undefined {
  const at = engineArgs.indexOf('--fixed-fps');
  if (!headless || at === -1) {
    return undefined;
  }
  const fps = engineArgs[at + 1] ?? '';
  return `--fixed-fps ${fps} gives every frame 1/${fps} of a second of game time and stops holding frames to the clock, and a headless game has no window's refresh to wait on, so its game time races ahead: one given --fixed-fps 60 ran about two hours of game time in a second, and an animation or timer is over before the next call reaches it. --max-fps does not hold it back. Start it without --fixed-fps to keep it to the clock, and with --max-fps alone to cap its frames.`;
}

/** What to tell a caller whose file, scene, script or resource path landed outside the project. */
const EXECUTABLE_SOLUTIONS = [
  'Give the absolute path of the program, or one relative to the project such as "export/game.exe"',
  'Export the build first with project_export run, if it is not built yet',
];

/** How many distinct ordinary lines a check's answer carries, the newest kept. */
const MOST_PRINTED_LINES = 50;

/** The scene project.godot names for the game to start in, or null when it names none. */
function mainSceneOf(projectFile: string): string | null {
  const scene = parseProjectGodot(readFileSync(projectFile, 'utf8'))['application']?.['run/main_scene'];
  return typeof scene === 'string' && scene !== '' ? scene : null;
}

/**
 * Whether the editor would play this project without a window.
 *
 * The editor appends `editor/run/main_run_args` to the game it starts, so a project that carries
 * `--headless` there is one the editor plays headless. It is the only way a game the editor owns
 * can be known to open no window, and it is what lets a headless request still go through the
 * editor, which is the only route with a debugger attached.
 */
function editorPlaysHeadless(projectFile: string): boolean {
  const runArgs = parseProjectGodot(readFileSync(projectFile, 'utf8'))['editor']?.['run/main_run_args'];
  return typeof runArgs === 'string' && /(?:^|\s)--headless(?:\s|$)/.test(runArgs);
}

/** Whether [param asked] is anything the editor cannot be given, so the run has to be spawned. */
function needsItsOwnProcess(asked: RunEnvironment): boolean {
  return asked.savesIn !== undefined || asked.env !== undefined;
}

/** What every step of a start knows once the head checks have passed. */
interface RunBase {
  args: OperationParams;
  op: string;
  project: { value: { path: string; file: string } };
  suites: string[] | null;
  scene: string | undefined;
  sceneToRun: ReturnType<typeof resolveWithinProject> | null;
}

/** A start whose executable has been judged. */
interface RunExported extends RunBase {
  exported: ReturnType<typeof exportedBuild> | null;
}

/** A start whose engine arguments have been read. */
interface RunOptions extends RunExported {
  engineCalls: boolean;
  own: string[];
  given: string[];
  flags: readonly string[];
}

/** A start whose environment and engine are known. */
interface RunEngine extends RunOptions {
  asked: RunEnvironment;
  otherGodot: string | undefined;
  engine: { value: string; note: string | null };
}

/** A start whose classes and imports are brought up to date. */
interface RunReady extends RunEngine {
  refreshed: readonly string[];
  scanned: ScanWait;
  sceneArgument: string | null;
}

/** A start whose run is chosen: what it ended, what was here first and how it will be played. */
interface RunPlayed extends RunReady {
  ended: EndedRun | null;
  alreadyPlaying: Set<number>;
  wereHereFirst: { pid: number; protocol: number | null }[];
  headless: boolean;
  runtimeWaitMs: AnnounceBudget;
  editorWouldPlay: boolean;
  silent: boolean;
  silentOnlyHere: boolean;
  profiled: boolean;
}

/**
 * The suites a start was asked to play in the tests addon's suites scene, as the paths
 * project_test would hand gdUnit4, or null for a start naming none.
 */
function suitesToPlay(
  server: GodotServer,
  args: OperationParams,
  projectPath: string,
): { ok: true; value: string[] | null } | { ok: false; response: ToolResponse } {
  if (args['suites'] === undefined) {
    return { ok: true, value: null };
  }
  const refused = (reason: string, solutions?: string[]): { ok: false; response: ToolResponse } => ({
    ok: false,
    response: server.createErrorResponse(reason, solutions),
  });
  if (args['scene'] !== undefined || args['executable'] !== undefined) {
    return refused(
      "suites plays the suites in the tests addon's own scene, so it takes no scene and no executable: leave those out.",
    );
  }
  const cased = caseInSuites(args['suites']);
  if (cased !== null) {
    return refused(cased);
  }
  const paths = testPathsIn(projectPath, args['suites'], 'suites');
  if (!paths.ok) {
    return refused(paths.reason, PATH_SOLUTIONS);
  }
  const missing = paths.value.filter((path) => !existsSync(join(projectPath, path.slice('res://'.length))));
  if (missing.length > 0) {
    return refused(`Nothing at ${missing.join(' and ')} in the project at ${projectPath}.`, PATH_SOLUTIONS);
  }
  if (!hasSuitesScene(projectPath)) {
    return refused(`The project has no ${SUITES_SCENE}, which the tests addon of this release ships.`, [
      `Run  ${runLine(currentRunner(), SERVER_VERSION, `upgrade "${projectPath}"`)}  in a shell, which brings the addons into step with this server`,
    ]);
  }
  const unusable = gdUnit4Unusable(projectPath);
  if (unusable !== null) {
    return refused(`${unusable.reason}.`, [gdUnit4From(unusable.missing)]);
  }
  const asked = new ProjectScripts(projectPath).searchedAsTold(paths.value);
  const caseless = scriptsWithoutCases(projectPath, asked);
  if (caseless.length > 0) {
    const one = caseless.length === 1;
    return refused(
      `${caseless.join(' and ')} ${one ? 'declares' : 'declare'} no case: gdUnit4 runs the functions named test_ at the top level of a script that extends GdUnitTestSuite, and ${one ? 'it has' : 'they have'} none.`,
    );
  }
  return { ok: true, value: asked };
}

export async function handleRunProject(
  server: GodotServer,
  args: OperationParams,
  op: string,
): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  // Before the engine is looked for, so that a scene the server will not run is refused as
  // such rather than as a missing Godot.
  const suites = suitesToPlay(server, args, project.value.path);
  if (!suites.ok) {
    return suites.response;
  }
  const scene = suites.value === null ? readNonEmptyString(args, 'scene') : SUITES_SCENE;
  const sceneToRun =
    scene !== undefined ? resolveWithinProject(project.value.path, scene, { forTheEngine: true }) : null;
  if (sceneToRun && !sceneToRun.ok) {
    return server.createErrorResponse(sceneToRun.reason, PATH_SOLUTIONS);
  }
  return await runBuildChecks(server, { args, op, project, suites: suites.value, scene, sceneToRun });
}

/** A start's checks on the build and the scene it names, before the engine arguments are read. */
async function runBuildChecks(server: GodotServer, base: RunBase): Promise<ToolResponse> {
  const { args, project, scene, sceneToRun } = base;
  const build = readNonEmptyString(args, 'executable');
  // An engine told to play a scene that is not there puts up a modal alert, headless on Windows
  // too, and waits for a click nobody gives. An exported build carries its scenes in its pack, so
  // the project folder is no measure of them.
  if (build === undefined && sceneToRun?.ok && !existsSync(sceneToRun.absolutePath)) {
    return server.createErrorResponse(
      `No scene at res://${sceneToRun.relativePath} in the project at ${project.value.path}.`,
      PATH_SOLUTIONS,
    );
  }
  const exported = build === undefined ? null : exportedBuild(project.value.path, build);
  if (exported !== null && !exported.ok) {
    return server.createErrorResponse(exported.reason, EXECUTABLE_SOLUTIONS);
  }
  if (exported !== null && scene !== undefined) {
    return server.createErrorResponse(
      'An exported build runs the main scene its pack holds, and takes no scene: leave scene out, or run the project without executable.',
    );
  }
  // A release build refuses the debugger's flags and quits, and the profiler is the debugger.
  if (exported !== null && readBoolean(args, 'profile') === true) {
    return server.createErrorResponse(
      'An exported build is started without the debugger, because a release build quits on --remote-debug. A profile needs the debugger, so leave out executable to profile the project.',
    );
  }
  return await runEngineArguments(server, { ...base, exported });
}

/** A start's checks on the profiler flags and the engine arguments it was given. */
async function runEngineArguments(server: GodotServer, run: RunExported): Promise<ToolResponse> {
  const { args, op, project, suites } = run;
  const engineCalls = readBoolean(args, 'engineCalls') === true;
  if (engineCalls && readBoolean(args, 'profile') !== true) {
    return server.createErrorResponse(
      "engineCalls times the profiler's calls through engine methods, so it works only with profile: true.",
      ['editor_run start with profile: true and engineCalls: true, or without engineCalls'],
    );
  }
  const own = readStringArray(args, 'args') ?? [];
  const given = suites === null ? own : [...own, ...suitesSceneArgs(project.value.path, suites)];
  const flags = engineArguments(server, args, {
    projectPath: project.value.path,
    headless:
      op === 'check' ||
      resolveHeadless(args['headless'], { platform: process.platform, variables: process.env }),
    judged: false,
  });
  if (!flags.ok) {
    return flags.response;
  }
  return await runEnvironmentAndEngine(server, { ...run, engineCalls, own, given, flags: flags.value });
}

/** A start's checks on its environment, main scene and engine, and the engine it will run on. */
async function runEnvironmentAndEngine(server: GodotServer, run: RunOptions): Promise<ToolResponse> {
  const { args, op, project, exported, sceneToRun } = run;
  const asked = runEnvironment(server, args);
  if (!asked.ok) {
    return asked.response;
  }
  // Asked to run a project with no main scene, the engine puts up a modal box and waits for
  // a click, even headless on Windows: a process on a pipe that never exits.
  if (exported === null && !sceneToRun && mainSceneOf(project.value.file) === null) {
    return server.createErrorResponse('The project sets no main scene, so there is nothing to run.', [
      'Pass scene to run one scene',
      'Choose the main scene with project_settings set_main_scene',
    ]);
  }
  // Before anything ends or starts, so a refused start leaves the run that was going alone. A
  // check only boots the game and reads what it printed, so it asks the runtime nothing.
  const anotherRuntime =
    exported === null && op !== 'check' ? runtimeAddonOfAnotherRelease(project.value.path) : null;
  if (anotherRuntime !== null) {
    return server.createErrorResponse(
      `${anotherRuntime.why}, so a game started on it would be asked nothing.`,
      anotherRuntime.remedies,
    );
  }
  const otherGodot = readNonEmptyString(args, 'godot');
  if (otherGodot !== undefined && exported !== null) {
    return server.createErrorResponse(
      'An exported build is its own engine, and takes no godot: leave godot out, or run the project without executable.',
    );
  }
  // An exported build is its own engine, so it needs no Godot here to start.
  const engine =
    exported?.ok === true
      ? { ok: true as const, value: exported.absolutePath, note: null }
      : otherGodot === undefined
        ? await chosenEngine(server, project.value.path)
        : await otherEngine(server, otherGodot);
  if (!engine.ok) {
    return engine.response;
  }
  return await runAfterTheEngine(server, { ...run, asked: asked.value, otherGodot, engine });
}

/** A start once its engine is found: the class cache and imports brought up to date, then a boot check or the run. */
async function runAfterTheEngine(server: GodotServer, run: RunEngine): Promise<ToolResponse> {
  const { args, op, project, sceneToRun, given, flags, asked, engine, exported } = run;
  // The engine fixes its list of global classes when it starts and the editor writes that
  // list back over the cache, so a game launched after a `class_name` was written dies at its
  // first screen on "Could not find type". Rebuilt here from the declarations on disk rather
  // than reported: the caller asked for a game, and this is what it takes to have one. After any
  // scan the editor is running has written its own list, which would otherwise land over the
  // rebuild, and which a game booted in the middle of reads half-written.
  const waited = await untilTheEditorsScanIsWritten(server, project.value.path);
  const refreshed = await refreshStaleClasses(server, project.value.path);
  if (!refreshed.ok) {
    return refreshed.response;
  }
  // After the classes, so refreshedClasses still names what the files declared that the cache
  // lacked, whatever the import writes into the cache after it. An exported build carries its
  // own imports.
  const imported = exported === null ? await importWhatChanged(server, project.value.path) : undefined;
  const scanned = await afterTheImport(server, project.value.path, waited, imported);

  const sceneArgument = sceneToRun?.ok ? sceneToRun.relativePath : null;
  if (op === 'check') {
    return await checkBoot(
      server,
      engine.value,
      project.value.path,
      sceneArgument,
      args,
      given,
      scanned,
      asked,
      flags,
      engine.note,
    );
  }
  return await startAfterTheCheck(server, { ...run, refreshed: refreshed.value, scanned, sceneArgument });
}

/** A start that ends the run before it, when this server holds one of the same project. */
async function startAfterTheCheck(server: GodotServer, run: RunReady): Promise<ToolResponse> {
  const { args, project } = run;
  // Asked of the record as well as of this server, because a run started before a reconnect is
  // one this process has never heard of. Starting a second engine beside it would leave the
  // first running with nothing holding it and its note overwritten, which is the one way
  // detaching a run could turn into a leak.
  // Kept so the answer can say it. A start that quietly ends the run somebody was reading is
  // the same silence as a run dying on its own, and the caller reads the second as the first:
  // a bench that stops mid-measurement with nothing said sends them looking at their engine.
  // Whether there is one to end is asked the way every other answer asks it, so a played run
  // the editor says is over is not "ended" here and then reported as ended. A played run
  // that is going is named by the number its game announced, when it announced one. The editor
  // is asked what it is playing first, as every answer about a run asks it: a replacement
  // server had no record of the game the editor was playing, so its start had the editor stop
  // that game and said nothing about it.
  await pickUpWhatTheEditorIsPlaying(server, project.value.path);
  await adoptRecordedRuns(server);
  // The note of a place holds one run, so a start here would replace the note of a game another
  // live server is running in the same place.
  const placeTaken = readRunRecord(project.value.path, undefined, run.asked.savesIn);
  if (placeTaken !== null && anotherServersGameGoing(placeTaken)) {
    return anotherServersGameRefusal(server, placeTaken, true);
  }
  let ended: EndedRun | null = null;
  // Only a run of this start's own place is ended: the same project writing into the same
  // `user://`. A run of another place goes on beside it, and ending it stopped a bench in one
  // worktree when a start came from another, and the answer's `ended` went unread.
  const before = server.runs.find((one) => isOfPlace(server, one, project.value.path, run.asked.savesIn));
  const going = before !== undefined && (await runStillGoing(server, before));
  if (going) {
    server.logDebug('Ending the running game before starting another');
    const endingFrom = Date.now();
    const ending = await endActiveGame(
      server,
      before,
      'editor_run start, which ends the run that was going before it starts another',
      true,
      readBoolean(args, 'graceful') !== false,
    );
    ended = {
      pid: before.pid ?? announcedPidOf(server, before) ?? null,
      ending,
      ...(before.endedThrough === undefined ? {} : { through: before.endedThrough }),
      ...(before.notEndedBecause === undefined ? {} : { notEndedBecause: before.notEndedBecause }),
      ...(before.notClosedBecause === undefined ? {} : { notClosedBecause: before.notClosedBecause }),
    };
    server.logDebug(`The running game was ${ended.ending} after ${Date.now() - endingFrom}ms`);
  }

  return await startFreshRun(server, run, ended);
}

/** A start with no run left before it: how it is to be played, and then played. */
async function startFreshRun(
  server: GodotServer,
  run: RunReady,
  ended: EndedRun | null,
): Promise<ToolResponse> {
  const { args, project, sceneArgument } = run;
  // Taken before anything starts, so the game waited for below is one nobody had seen: a game
  // that has just been ended can still be dying with its announcement on disk.
  const alreadyPlaying = new Set(discoverRuntimes().map((endpoint) => endpoint.pid));
  // Games of this project that were here before the start and that ending the previous run did
  // not take with it. Read now rather than afterwards, because the game about to start announces
  // itself too and would otherwise be reported as something it left behind.
  const started = project.value.path;
  // Less the runs this server holds: they are its own, listed with the runs, and are not left
  // behind by a start that goes beside them.
  const wereHereFirst = everyRuntimeOfOurs(server, anotherProjectThanOurs(server, started)).filter(
    (one) => !server.runs.some((held) => stillRunning(held) && isTheProcessOf(server, held, one.pid)),
  );

  // The editor when it is there: a game it plays is a game its debugger is holding, and that
  // session is the only thing the debug tools can reach. A game started here as its own
  // process is invisible to them, whatever port they are pointed at.
  //
  // A headless run goes through the editor only when the project's own run arguments say the
  // editor would play it headless too. Otherwise it is spawned: answering a request for no
  // window with a window would be answering a different question.
  //
  // A run asking for an environment of its own is spawned for the same reason: the editor plays
  // the game as a child of itself with the environment it was started with, and a session
  // cannot restart the editor to move one variable. That is how a game gets a `user://` of its
  // own, which Godot takes no flag for, so the only windowed run a session could watch was one
  // writing into the player's saves.
  //
  // And a run carrying the game's own arguments is spawned whatever else is true, because the
  // editor cannot be given any: it builds the game's command line out of
  // `editor/run/main_run_args`, which it reads when it opens the project. Measured against
  // 4.7.2, and both halves: a value the addon wrote into the live settings was not on the
  // command line of the game played a moment later, saving it to disk did not change that, and
  // the same value put there before the editor started arrived. So the choice is the debugger
  // or the arguments, and which one a caller wanted is not this server's to guess.
  const headless = resolveHeadless(args['headless'], {
    platform: process.platform,
    variables: process.env,
  });
  const runtimeWaitMs = await announceBudget(args, project.value.path, sceneArgument);
  const editorWouldPlay = !headless || editorPlaysHeadless(project.value.file);
  // A silent run is spawned for the reason a run with arguments is: silence is an engine flag,
  // `--audio-driver Dummy`, and the editor takes none for a game it plays. Only a windowed one:
  // a headless run is silent already, and so is one the editor plays headless.
  const silent = resolveSilent(args['silent']) && !headless;
  const silentOnlyHere = silent && !editorPlaysHeadless(project.value.file);
  const profiled = readBoolean(args, 'profile') === true;
  return await playOrSpawn(server, {
    ...run,
    ended,
    alreadyPlaying,
    wereHereFirst,
    headless,
    runtimeWaitMs,
    editorWouldPlay,
    silent,
    silentOnlyHere,
    profiled,
  });
}

/** A start played through the editor when it can be, and otherwise spawned here. */
async function playOrSpawn(server: GodotServer, run: RunPlayed): Promise<ToolResponse> {
  const {
    args,
    project,
    exported,
    given,
    flags,
    asked,
    engine,
    engineCalls,
    sceneArgument,
    refreshed,
    scanned,
    ended,
    alreadyPlaying,
    runtimeWaitMs,
    headless,
    silent,
    profiled,
  } = run;
  if (theEditorPlaysIt(server, run)) {
    return await playThroughEditor(
      server,
      sceneArgument,
      refreshed,
      scanned,
      project.value.path,
      alreadyPlaying,
      runtimeWaitMs,
      ended,
      profiled,
      engineCalls,
    );
  }

  const onTheHiddenDesktop = !headless && args['visible'] !== true;
  const cmdArgs = runArguments({
    projectPath: exported === null ? project.value.path : null,
    headless,
    scene: sceneArgument,
    userArgs: given,
    engineArgs: flags,
    silent,
    ...(onTheHiddenDesktop && process.platform === 'win32'
      ? { hiddenWindow: { projectCapsFrames: exported === null && capsFrames(project.value.path) } }
      : {}),
  });
  server.logDebug(`Running Godot project: ${engine.value} ${cmdArgs.join(' ')}`);
  const launch = async (): Promise<GodotProcess | { error: string }> => {
    const game = await launchKeptGame(
      server,
      engine.value,
      cmdArgs,
      project.value.path,
      needsItsOwnProcess(asked)
        ? environmentFor({ ...asked, runtimeDirectory: runtimeDirectory() })
        : undefined,
      // A window on a desktop of its own, where it renders and neither shows nor takes the keyboard,
      // unless the caller asked to see it. A headless run has no window to put anywhere.
      onTheHiddenDesktop ? HIDDEN_DESKTOP : undefined,
      profiled,
      exported === null,
      engineCalls,
      asked.savesIn,
    );
    return game;
  };
  const started = await launch();
  if ('error' in started) {
    return server.createErrorResponse(`The game could not be started: ${started.error}`, [
      'editor_status says which Godot this server runs and whether it answers',
    ]);
  }
  holdTheStart(server, started, run);
  return await spawnedStartAnswer(server, run, started, cmdArgs, launch);
}

/** Makes [param started] the run this server holds for a start spawned here. */
function holdTheStart(server: GodotServer, started: GodotProcess, run: RunPlayed): void {
  // For a game that announces after the start's wait under a number the run's does not have,
  // which the Windows console build does: the tie then falls to freshness, as a played run's.
  started.announcedBefore = run.alreadyPlaying;
  started.bootScene = run.runtimeWaitMs.scene;
  // Kept after it exits rather than dropped, because a run that quits on its own is the whole
  // point of a headless one: a bench, a report, a tool scene. Dropping the reference on exit
  // threw its output away before anybody could read it, and left editor_output answering "no
  // game is running" about a run that had just printed its answer. Whether a run is *active* is
  // exitCode === null, which is what the callers below now ask.
  holdRun(server, started);
}

/**
 * A whole new start, when [param dead] died as it started within the wait the call was making
 * anyway, or null. A start still running, or one that ends after the call has answered, is left
 * as it is: the run note and editor_output say how it ended. The dead one's transcript and profile
 * go, since its run note is replaced by the new start's.
 */
async function startedAfterADeath(
  server: GodotServer,
  dead: GodotProcess,
  run: RunPlayed,
  launch: () => Promise<GodotProcess | { error: string }>,
  starts: number,
): Promise<GodotProcess | null> {
  if (
    starts >= ENGINE_STARTS ||
    process.platform !== 'win32' ||
    dead.transcript === null ||
    dead.pid === null ||
    !(await endedAsItStarted({
      pid: dead.pid,
      output: dead.transcript,
      until: dead.startedAt + run.runtimeWaitMs.ms,
      exitCode: () => {
        const note = readRunRecord(run.project.value.path, undefined, dead.savesIn);
        return note?.pid === dead.pid && note.startedAt === dead.startedAt ? (note.exitCode ?? null) : null;
      },
    }))
  ) {
    return null;
  }
  rmSync(dead.transcript, { force: true });
  if (dead.profile !== undefined) {
    rmSync(dead.profile, { force: true });
  }
  await delay(START_RETRY_MS * 2 ** (starts - 1));
  const next = await launch();
  if ('error' in next) {
    return null;
  }
  holdTheStart(server, next, run);
  return next;
}

/**
 * The runtime of a start spawned here, waited for as long as the call waits. A start that died as
 * it started inside that wait is started again whole and waited for in turn, so the answer names
 * the start that lives.
 */
async function runtimeOfTheStart(
  server: GodotServer,
  run: RunPlayed,
  first: GodotProcess,
  launch: () => Promise<GodotProcess | { error: string }>,
): Promise<{ started: GodotProcess; runtime: Record<string, unknown> }> {
  let started = first;
  for (let starts = 1; ; starts += 1) {
    const runtime = await runtimeUp(
      server,
      started,
      run.project.value.path,
      run.alreadyPlaying,
      run.runtimeWaitMs,
      run.given.length > 0,
    );
    const next = await startedAfterADeath(server, started, run, launch, starts);
    if (next === null) {
      return { started, runtime };
    }
    started = next;
  }
}

/**
 * Whether the editor on the bridge has a project open other than [param projectPath]. Such an
 * editor plays only its own project, so a start for this one is a game of its own, and nothing is
 * asked of the editor on its behalf.
 */
/**
 * Whether the editor's debug session is stopped, as far as [param run] is concerned. A run started
 * here beside an editor of another project is held by its keeper, so a stop in the editor's own
 * play says nothing about it.
 */
export function theEditorsSessionStoppedOn(server: GodotServer, run: GodotProcess | null): boolean {
  if (
    run !== null &&
    !run.throughEditor &&
    run.projectPath !== null &&
    editorHasAnotherThan(server, run.projectPath)
  ) {
    return false;
  }
  return server.dapClient?.isStopped() === true;
}

/**
 * The project a call names when it is another than this server's own, or than the connected
 * editor's for a server with none. A call naming no project is about that one's games.
 */
export function anotherProjectThanOurs(server: GodotServer, asked: string | undefined): string | undefined {
  if (asked === undefined) {
    return undefined;
  }
  const status = server.godotBridge.getStatus();
  const ours = server.ownProject ?? (status.connected ? (status.projectPath ?? null) : null);
  return ours !== null && ours !== '' && isSameDirectory(ours, asked) ? undefined : asked;
}

export function editorHasAnotherThan(server: GodotServer, projectPath: string): boolean {
  const open = server.godotBridge.getStatus().projectPath;
  return (
    server.godotBridge.isConnected() &&
    open !== undefined &&
    open !== '' &&
    !isSameDirectory(open, projectPath)
  );
}

/**
 * Whether the editor itself can play this start: it has this project open, and the start needs
 * nothing it cannot be handed.
 */
function theEditorPlaysIt(server: GodotServer, run: RunPlayed): boolean {
  const { exported, given, flags, asked, otherGodot, editorWouldPlay, silentOnlyHere } = run;
  return (
    exported === null &&
    server.godotBridge.isConnected() &&
    !editorHasAnotherThan(server, run.project.value.path) &&
    editorWouldPlay &&
    given.length === 0 &&
    flags.length === 0 &&
    !needsItsOwnProcess(asked) &&
    !silentOnlyHere &&
    otherGodot === undefined
  );
}

/**
 * What a start spawned here says about why the editor did not play it. Said rather than left to
 * be noticed: a caller who has an editor open and asked for arguments has been handed a game
 * that editor is not holding, so the debug tools will not answer about it however connected the
 * editor is.
 */
function spawnedInsteadNote(server: GodotServer, run: RunPlayed): string {
  const { exported, given, flags, asked, otherGodot, editorWouldPlay, silentOnlyHere } = run;
  if (exported !== null) {
    return ' An exported build is started without a debugger, since a release build quits when given one, so breakpoints and debug_state do not reach it.';
  }
  if (editorHasAnotherThan(server, run.project.value.path)) {
    return ` This game was started here, since ${editorOnTheBridge(server)} has ${server.godotBridge.getStatus().projectPath} open and plays only that project.${OWN_DEBUGGER}`;
  }
  const editorWouldHaveIt = server.godotBridge.isConnected() && editorWouldPlay;
  if (editorWouldHaveIt && otherGodot !== undefined) {
    return ` The editor plays a game only on its own engine, so a run on another was started here.${OWN_DEBUGGER}`;
  }
  if (editorWouldHaveIt && (given.length > 0 || flags.length > 0)) {
    return ` The editor cannot be handed arguments for a game it plays, so this one was started here.${OWN_DEBUGGER}`;
  }
  if (editorWouldHaveIt && needsItsOwnProcess(asked)) {
    return ` The editor plays a game with its own environment, so a run given one was started here.${OWN_DEBUGGER}`;
  }
  if (editorWouldHaveIt && silentOnlyHere) {
    return (
      ' The editor cannot play a game silent, which takes an engine flag, so this one was ' +
      `started here, silent as every run is unless asked otherwise, and silent: false plays it through the editor, with sound.${OWN_DEBUGGER}`
    );
  }
  if (server.godotBridge.isConnected() && !editorWouldPlay) {
    return ` The editor plays this project's games with a window, so a headless run was started here. With --headless in the project's editor/run/main_run_args, which project_settings sets, the editor plays it headless.${OWN_DEBUGGER}`;
  }
  return '';
}

/** The answer of a start spawned here: the process, its command line and what was ended and left. */
async function spawnedStartAnswer(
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
  // Not waited for: a release export ships without the runtime addon, and one that keeps it
  // announces the folder it runs from rather than this project.
  const { started, runtime } =
    exported !== null
      ? { started: first, runtime: undefined }
      : await runtimeOfTheStart(server, run, first, launch);
  const spawnedInstead = spawnedInsteadNote(server, run);
  const endedForThis = endedToStartThis(ended);
  // A game of this project that was already running and that this server cannot read. It is not
  // in `ended`, because ending a run goes through the sweep that drops these, so the start left
  // it running and said nothing: two games, one of them unmentioned and unreachable. Said on the
  // answer that caused it rather than only in the refusal a later call would have given.
  // Readable or not. A game announced for this project that this server did not start is one a
  // spawned start does not replace, whether the reason it cannot be reached is a protocol gap or
  // simply that nothing here holds it: the refusals for those two states both said a start would
  // end it, and a start measured against each left it running.
  const stranded = wereHereFirst.filter((one) => one.pid !== ended?.pid && alive(one.pid));
  // The set the game was started with: nothing has changed it since the launch read it.
  const handed = dapHoldingBreakpointsOf(server, project.value.path).breakpointsHeld();
  const alsoRunning = leftRunningNote(stranded, anotherProjectThanOurs(server, project.value.path));
  return server.jsonTextResponse({
    started: true,
    through: 'gdharness',
    engineNote: engine.note ?? undefined,
    alsoRunning: stranded.length === 0 ? undefined : stranded.map((one) => one.pid),
    pid: started.pid,
    executable: exported?.ok === true ? exported.shownAs : undefined,
    // Named for a start that left it to the project, whose command line names no scene.
    scene:
      exported !== null
        ? undefined
        : sceneArgument === null
          ? mainSceneOf(project.value.file)
          : `res://${sceneArgument}`,
    arguments: cmdArgs,
    argsNote: engineFlagsNote(own),
    framesNote: racingNote(headless, flags),
    // Named here rather than only by editor_output, because a caller who wants to watch the
    // file had to make a second call to learn it and a reconstructed name is worse than no
    // name: a tail on a path that does not exist reports nothing, which is exactly what a run
    // that has not printed yet looks like.
    transcript: started.transcript,
    // What the game was handed to stop on, as a played run's answer says, so a caller learns here
    // that the game may already be held rather than from the next debug_state.
    breakpoints:
      started.keeper === undefined || handed.length === 0
        ? undefined
        : breakpointsAsProjectSpells(project.value.path, handed),
    profile: profileOnStart(profiled, 'gdharness', runtimeAddonRegistered(project.value.path)),
    refreshedClasses: refreshed,
    ...scanWaitAnswer(scanned),
    // Said on the start that asked for it rather than left to the player's save list: on macOS
    // the engine reads user:// off HOME, so a run asked to save elsewhere saved where they do.
    savesNote: asked.savesIn !== undefined && savesStayPut() ? SAVES_NOT_MOVED_NOTE : undefined,
    // Which run this start ended, when it ended one, so a bench that stopped is answered for
    // here rather than looked for in the engine.
    endedPreviousRun: endedPreviousRun(ended),
    previousRunLeft: previousRunLeft(ended),
    ...previousRunHow(ended),
    runtime,
    message: `Use editor_output for what it prints and editor_run stop to end it.${started.keeper !== undefined && handed.length > 0 ? ' It stops at the lines under breakpoints, and debug_state stack reads where it is held.' : ''}${spawnedInstead}${endedForThis}${alsoRunning}`,
  });
}

/**
 * Waits for the game just started to be something the runtime tools can talk to, and says so.
 *
 * A start answered the moment the engine was asked to play, and the runtime binds its port and
 * announces itself some way into the boot after that, so the first `runtime_*` call after a
 * start was routinely answered "No game with the runtime addon is running" about a game that
 * was starting. Twice in one session the way through was to make the same call again.
 *
 * A project with no runtime addon on disk can never announce, so it is not waited for: the
 * autoload is deliberately not asked about, because a project is free to bring the addon up
 * through a script of its own rather than by registering the addon's path.
 *
 * `listening: false` alone is two situations spelled the same way: a runtime that is never
 * coming, and one that announced a moment after the budget ran out. A project whose boot takes
 * longer than the budget was being told its runtime was not there, when one more call would
 * have found it. `mayYetAnnounce` separates them, and is the field to read before giving up:
 * false is final, true is not yet. `runtimeWaitMs` waits longer for a project that needs it.
 */
export async function runtimeUp(
  server: GodotServer,
  started: GodotProcess,
  projectPath: string,
  before: ReadonlySet<number>,
  budget: AnnounceBudget,
  withArgs: boolean,
): Promise<Record<string, unknown>> {
  const budgetMs = budget.ms;
  if (!existsSync(join(projectPath, RUNTIME_SCRIPT))) {
    return runtimeVerdict(null, {
      addon: false,
      budgetMs,
      heldAt: null,
      running: false,
      withArgs,
      servesAProject: server.ownProject !== null,
    });
  }
  const probe: AnnounceProbe = {
    asking: null,
    editorAskedAt: 0,
    editorFirstAskedAt: 0,
    editorSaysGoing: true,
    editorAsks: 0,
    holding: null,
    keeperAskedAt: 0,
    heldHere: null,
  };
  const waitBegan = Date.now();
  // Counted from the run's start rather than from here, since the boot the budget is sized to is
  // measured from there and the answer says "within" the budget: counted from here, whatever the
  // start did after the play lengthened the wait unsaid, and a loaded machine that took two
  // seconds over it found a game announcing two seconds past a five-second budget.
  const runBegan = Math.min(started.startedAt, waitBegan);
  const fresh = await announcedSince(projectPath, before, {
    budgetMs: Math.max(runBegan + budgetMs - waitBegan, 0),
    // Not a game of this project that somebody else started: for a run the editor plays, one
    // naming another editor as the one that played it, or none where the project's games name
    // theirs. For a run started here, it is one naming the editor at all, since a game this server
    // spawned inherited no editor to name. A start that took a stranger's game for its own
    // answered listening about a process it did not start while its own was still booting,
    // and a spawned start judged by the played rule waited its whole budget on its own game.
    // The run held rather than one picked up from disk: the start that waits here has just taken it.
    accept: (one) => isTheGameOf(server, started, one),
    giveUp: () => giveUpOnTheAnnouncement(server, started, probe),
  });
  // How the wait ended, for the log a slow start is read back from: what it found, how long it
  // took, how often the editor was asked on the way and how far into the wait it was first asked.
  // A run started here never asks the editor, and "last said playing" about an editor nobody
  // asked is the closure's starting value rather than an answer. The end is also given as wall
  // time in epoch milliseconds, so it can be set against a file's modification time from the
  // server's own clock rather than from when a reader got the line.
  const asked =
    probe.editorAsks === 0
      ? 'editor not asked'
      : `editor asked ${probe.editorAsks === 1 ? 'once' : `${probe.editorAsks} times`}, last said ${probe.editorSaysGoing ? 'playing' : 'not playing'}, first asked ${probe.editorFirstAskedAt - waitBegan}ms in`;
  const waitEnded = Date.now();
  server.logDebug(
    `announce wait ended after ${waitEnded - waitBegan}ms: ${
      fresh.length === 0 ? 'nothing announced' : `pid ${fresh.map((one) => one.pid).join(', ')} announced`
    }, ${asked}, ended at ${waitEnded}`,
  );
  return await verdictOnTheAnnouncement(server, started, fresh, { budget, withArgs });
}

/**
 * Whether the wait for an announcement is over without one. A game held at a breakpoint set
 * before the run is not booting any more, and waiting out the budget on one says nothing. It
 * cannot announce until it is let go. Nor is there anything to wait for once the process is
 * over: a boot that fails on a parse error is gone in half a second, and sitting out the rest of
 * the budget delays the answer that says so. The announcement is looked for before this is
 * asked, so a game that announced and then quit is still found. A run the editor plays has no
 * process to ask, so the editor is asked instead: without that a played scene that died on boot
 * was waited for the whole budget and then reported, correctly, as no longer running.
 */
function giveUpOnTheAnnouncement(server: GodotServer, run: GodotProcess, probe: AnnounceProbe): boolean {
  if (theEditorsSessionStoppedOn(server, run)) {
    return true;
  }
  if (!run.throughEditor) {
    if (!stillRunning(run)) {
      return true;
    }
    askTheKeeperBesidesTheLooks(probe, run.keeper);
    return probe.heldHere !== null;
  }
  askTheEditorBesidesTheLooks(server, probe, run);
  return !probe.editorSaysGoing;
}

/**
 * A run started here is held by the debugger its keeper holds, which the editor's session
 * never sees, so the keeper is asked beside the looks, no more often than the wait loop asks.
 */
function askTheKeeperBesidesTheLooks(probe: AnnounceProbe, keeper: string | undefined): void {
  if (keeper === undefined || probe.holding !== null || Date.now() - probe.keeperAskedAt < RUN_POLL_MS) {
    return;
  }
  probe.keeperAskedAt = Date.now();
  probe.holding = keptHold(keeper)
    .then((held) => {
      probe.heldHere = held;
    })
    .finally(() => {
      probe.holding = null;
    });
}

/**
 * The editor is asked about a run it is playing no more often than the wait loop asks it, so
 * a look every fifty milliseconds does not become a request every fifty milliseconds, and
 * beside the looks rather than between them: an editor that does not answer holds the
 * question for a second, and an announcement that lands in that second should not wait it out.
 */
function askTheEditorBesidesTheLooks(server: GodotServer, probe: AnnounceProbe, run: GodotProcess): void {
  if (probe.asking !== null || Date.now() - probe.editorAskedAt < RUN_POLL_MS) {
    return;
  }
  probe.editorAskedAt = Date.now();
  if (probe.editorAsks === 0) {
    probe.editorFirstAskedAt = probe.editorAskedAt;
  }
  probe.editorAsks += 1;
  probe.asking = runStillGoing(server, run)
    .then((going) => {
      probe.editorSaysGoing = going;
    })
    .finally(() => {
      probe.asking = null;
    });
}

/** Ties [param going] to the game it announced, unless it is already tied to one. */
function tieTheAnnouncedGame(
  server: GodotServer,
  going: GodotProcess | null,
  endpoint: RuntimeEndpoint | null,
): void {
  if (endpoint !== null && going !== null && going.announcedPid === undefined) {
    tie(server, going, endpoint);
  }
}

/**
 * Where the debugger holds the game of [param going], or null. The editor's session is read for
 * a run the editor plays, and the keeper only when [param unannouncedAndGoing].
 */
async function whereTheStartedGameIsHeld(
  server: GodotServer,
  going: GodotProcess | null,
  unannouncedAndGoing: boolean,
): Promise<StoppedAt | null> {
  if (going === null || going.throughEditor) {
    return server.dapClient?.whereItStopped() ?? null;
  }
  return unannouncedAndGoing && going.keeper !== undefined ? await keptHold(going.keeper) : null;
}

/** The verdict on the run just started once the announcement wait is over: its runtime, or why none. */
async function verdictOnTheAnnouncement(
  server: GodotServer,
  going: GodotProcess,
  fresh: readonly RuntimeEndpoint[],
  start: { budget: AnnounceBudget; withArgs: boolean },
): Promise<Record<string, unknown>> {
  const { budget, withArgs } = start;
  const budgetMs = budget.ms;
  // Kept on the run: a number the game gave for itself, which is what the announcement was
  // waited for. For a run the editor plays it is the only process the run has, so its liveness
  // is the editor's word without it. For a run started here it is usually the run's own number
  // and not always: the Windows console build is a wrapper that starts the engine as its child,
  // so the game announces a number the run's process does not have, and a runtime call asking for
  // this server's own game found nothing under the run's. Only when it is this run's:
  // `announcedSince` excludes everything that was already announced before the start.
  const endpoint = await theRunsAmong(server, going, fresh);
  tieTheAnnouncedGame(server, going, endpoint);
  if (endpoint === null && fresh.length > 1) {
    return {
      listening: true,
      pids: fresh.map((one) => one.pid),
      note: `${fresh.length} games of this project announced at once and none could be told from the process tree as this run's own game rather than one it started, so none is taken as its runtime. editor_status lists them under runtimes.`,
    };
  }
  // Only asked when there is no announcement to answer with: a game that announced is up, and
  // asking the editor about a played one costs a round trip the answer would not use.
  const running = endpoint !== null || (await runStillGoing(server, going));
  if (!running) {
    drainTranscript(going);
  }
  const endedOnABox = running ? null : boxThatEndedTheGame(going);
  const verdict = runtimeVerdict(endpoint, {
    addon: true,
    ...(endedOnABox === null ? {} : { endedOnABox }),
    budgetMs,
    ...(budget.sizedToMs === undefined ? {} : { sizedToMs: budget.sizedToMs }),
    heldAt: await whereTheStartedGameIsHeld(server, going, endpoint === null && running),
    running,
    withArgs,
    servesAProject: server.ownProject !== null,
    ...(going.throughEditor ? { playingSeen: going.seenPlaying === true } : {}),
    runtimeCameUp: !running && going.log.all.some((entry) => entry.text.startsWith(CONSOLE_BOUNDARY)),
  });
  // Listening is not answering: a game on another build's runtime addon is asked nothing, and a
  // start that says only that it listened leaves the caller to learn it from the first refusal.
  const staleNote = endpoint === null ? undefined : runtimeStaleNote(endpoint);
  return staleNote === undefined ? verdict : { ...verdict, addonIsStale: true, staleNote };
}

/**
 * The wait a start gives its game to announce: what the caller asked for, or else the usual
 * budget sized to the project's last boot, and which of the two it was.
 */
async function announceBudget(
  args: OperationParams,
  projectPath: string,
  scene: string | null,
): Promise<AnnounceBudget> {
  const key = scene ?? MAIN_SCENE;
  const asked = readNonNegativeNumber(args, 'runtimeWaitMs');
  if (asked !== undefined) {
    return { ms: asked, scene: key };
  }
  const lastBoot = await readBootNoteAsync(projectPath, key);
  const ms = waitSizedTo(lastBoot);
  return lastBoot !== null && ms > ANNOUNCE_BUDGET_MS
    ? { ms, sizedToMs: lastBoot, scene: key }
    : { ms, scene: key };
}

/**
 * How long [param run]'s game took to announce, noted for the next start of its project.
 *
 * From the announcement's own time rather than from when the tie was made, since a game tied
 * late, at the first status call after the start's wait ran out, announced well before that
 * call. Only a reading that can be one: a file older than the run is a stranger's, and a boot
 * of more than a few minutes is a run doing what it was asked before its first frame, which is
 * not what the next start should be sized to.
 */
export function noteBootOf(server: GodotServer, run: GodotProcess, endpoint: RuntimeEndpoint): void {
  if (run.projectPath === null || run.bootScene === undefined) {
    return;
  }
  let announcedAt: number;
  try {
    announcedAt = statSync(endpoint.file).mtimeMs;
  } catch {
    return;
  }
  const took = announcedAt - run.startedAt;
  server.logDebug(
    `boot of pid ${endpoint.pid} announced ${Math.round(took)}ms after the start of ${run.projectPath}`,
  );
  if (took > 0 && took <= LONGEST_BOOT_NOTED_MS) {
    writeBootNote(run.projectPath, run.bootScene, took);
  }
}

/**
 * Holds [param started] as a run, in place of the runs of its place that were held, since a start
 * ends the run it replaces. A run the editor plays replaces the play it was before: the editor
 * plays one game.
 */
export function holdRun(server: GodotServer, started: GodotProcess): void {
  const place = started.projectPath ?? ourProject(server);
  const replaced = server.runs.filter(
    (one) =>
      one !== started &&
      ((place !== null && isOfPlace(server, one, place, started.savesIn)) ||
        (one.throughEditor && started.throughEditor)),
  );
  for (const one of replaced) {
    server.runs.splice(server.runs.indexOf(one), 1);
  }
  server.runs.push(started);
  const ended = server.runs.filter((one) => !stillRunning(one) && one !== started);
  for (const one of ended.slice(0, Math.max(ended.length - ENDED_RUNS_KEPT, 0))) {
    server.runs.splice(server.runs.indexOf(one), 1);
  }
}

/** One start of a boot check's engine, ended at [param timeoutMs] where it has not ended by itself. */
async function bootOnce(
  server: GodotServer,
  godotPath: string,
  cmdArgs: string[],
  env: NodeJS.ProcessEnv | undefined,
  timeoutMs: number,
): Promise<{
  readonly boot: Awaited<ReturnType<typeof spawnGame>>;
  readonly hung: boolean;
  readonly crashedStarts?: number;
}> {
  const started = await spawnGame(server, godotPath, cmdArgs, env, undefined, undefined);
  const hungUp = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      started.process.kill();
      resolve(true);
    }, timeoutMs);
    whenEnded(started, () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  await started.settled;
  return { boot: started, hung: hungUp };
}

/**
 * editor_run check: the project booted headless and left to quit after a few frames, which
 * is what a commit gate does by hand. A project that will not quit is killed and reported as
 * hung rather than waited on forever.
 */
async function checkBoot(
  server: GodotServer,
  godotPath: string,
  projectPath: string,
  scene: string | null,
  args: OperationParams,
  userArgs: readonly string[],
  scanned: ScanWait,
  asked: RunEnvironment,
  engineArgs: readonly string[],
  engineNote: string | null,
): Promise<ToolResponse> {
  const { frames, timeoutMs } = bootLimits(args);
  const cmdArgs = runArguments({
    projectPath,
    headless: true,
    scene,
    quitAfter: frames,
    userArgs,
    engineArgs,
  });
  const env = needsItsOwnProcess(asked)
    ? environmentFor({ ...asked, runtimeDirectory: runtimeDirectory() })
    : undefined;
  // An engine that died as it started never reached the project, so the boot is started again.
  const { boot, hung } = await startedUntilItRuns(
    () => bootOnce(server, godotPath, cmdArgs, env, timeoutMs),
    callSignal(),
    (one) => !one.hung && diedAtStartOf(one.boot),
  );

  const errors = boot.log.count('error');
  const warnings = boot.log.count('warning');
  // What verbose adds is printed as ordinary lines, the leaked instances among them, and a
  // check's run is read nowhere but here, so an answer keeping only the problems would drop
  // everything the flag was passed for.
  const floor: Severity = engineArgs.includes('--verbose') ? 'info' : 'warning';
  // Apart from the problems, so a chatty boot never pushes an error out of entries. A check's run
  // is kept nowhere for editor_output, so lines left out here cannot be read at all.
  const ordinary = boot.log.all.filter((entry) => entry.severity === 'info');
  const printed = floor === 'warning' ? foldedRepeats(ordinary).slice(-MOST_PRINTED_LINES) : [];
  const shown = printed.reduce((sum, entry) => sum + (entry.times ?? 1), 0);
  checkState(server).lastCheckAt = Date.now();
  return server.jsonTextResponse({
    booted: !hung && boot.exitCode === 0 && errors === 0,
    hung,
    engineNote: engineNote ?? undefined,
    exitCode: boot.neverStarted === true ? null : boot.exitCode,
    exitSignal: boot.exitSignal ?? undefined,
    durationMs: Date.now() - boot.startedAt,
    frames,
    errors,
    warnings,
    arguments: cmdArgs,
    argsNote: engineFlagsNote(userArgs),
    ...scanWaitAnswer(scanned),
    savesNote: asked.savesIn !== undefined && savesStayPut() ? SAVES_NOT_MOVED_NOTE : undefined,
    printed: printed.length > 0 ? printed : undefined,
    // Counted rather than left to be inferred: a printed list holding the newest lines reads as
    // a run that printed only those.
    printedLinesNotShown:
      floor === 'warning' && ordinary.length > shown ? ordinary.length - shown : undefined,
    ...foldedEntriesAnswer(boot.log, floor),
  });
}

/** What the wait for a game's announcement has learnt from the editor and the keeper beside its looks. */
interface AnnounceProbe {
  asking: Promise<void> | null;
  editorAskedAt: number;
  editorFirstAskedAt: number;
  editorSaysGoing: boolean;
  editorAsks: number;
  holding: Promise<void> | null;
  keeperAskedAt: number;
  heldHere: StoppedAt | null;
}
