/** Starting a game with run_project, and the checks and answers around the start. */

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { MAIN_SCENE, readBootNoteAsync, waitSizedTo } from '../boot-note.js';
import { callSignal, limitSlotWaits } from '../call-signal.js';
import { HIDDEN_DESKTOP } from '../desktop.js';
import { runtimeAddonOfAnotherRelease } from '../editor-open.js';
import { diedAtStartOf, startedUntilItRuns } from '../engine-run.js';
import { foldedRepeats, type Severity } from '../game-log.js';
import type { GodotProcess } from '../godot-process.js';
import {
  engineFlagsAmongGameArgs,
  environmentFor,
  resolveHeadless,
  resolveSilent,
  runArguments,
  SAVES_NOT_MOVED_NOTE,
  savesStayPut,
} from '../launch.js';
import { exportedBuild, resolveWithinProject } from '../paths.js';
import { parseProjectGodot } from '../resources.js';
import { readRunRecord } from '../run-record.js';
import { currentRunner, runLine } from '../runner.js';
import { ANNOUNCE_BUDGET_MS, discoverRuntimes } from '../runtime-client.js';
import { runtimeDirectory } from '../runtime-directories.js';
import type { GodotServer } from '../server.js';
import { SERVER_VERSION } from '../server-version.js';
import { gdUnit4Unusable } from '../setup.js';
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
import { editorHasAnotherThan, editorOnTheBridge } from './editor-connection.js';
import { playThroughEditor } from './editor-play.js';
import { adoptRecordedRuns, pickUpWhatTheEditorIsPlaying } from './game-adopt.js';
import {
  type AnnounceBudget,
  type EndedRun,
  endedPreviousRun,
  endedToStartThis,
  previousRunHow,
  previousRunLeft,
  runtimeUp,
} from './game-announce.js';
import { isTheProcessOf } from './game-pick.js';
import { launchKeptGame, spawnGame } from './game-spawn.js';
import { endActiveGame } from './game-stop.js';
import { afterTheImport, importWhatChanged, refreshStaleClasses } from './import-scan.js';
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
import { PATH_SOLUTIONS, SLOTS_BUSY_SOLUTIONS } from './refusals.js';
import { stillRunning } from './run-facts.js';
import {
  announcedPidOf,
  anotherProjectThanOurs,
  anotherServersGameGoing,
  anotherServersGameRefusal,
  everyRuntimeOfOurs,
  holdRun,
  isOfPlace,
} from './run-identity.js';
import { foldedEntriesAnswer } from './run-output.js';
import { runStillGoing } from './run-polling.js';
import { type ScanWait, scanWaitAnswer, untilTheEditorsScanIsWritten } from './scan-wait.js';
import { gdUnit4From, testPathsIn, whenEnded } from './test-run.js';

const OWN_DEBUGGER =
  ' Its debugger is the keeper holding it rather than the editor, so the debug_* tools answer for it all the same: breakpoints stop it, and debug_control pause breaks into it wherever it is, which the editor offers no way to do.';

function bootLimits(args: OperationParams): { readonly frames: number; readonly timeoutMs: number } {
  return {
    frames: readPositiveNumber(args, 'frames') ?? 3,
    timeoutMs: readPositiveNumber(args, 'timeoutMs') ?? 60000,
  };
}

/** Each is named with the call that ends it, since this server did not start them. */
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
  // A project the editor does not have open is named, since a stop naming none looks among the editor's project's games.
  const withProject = project === undefined ? '' : ` and projectPath ${project}`;
  const [only] = stranded;
  return stranded.length === 1 && only !== undefined
    ? ` A game of this project was already running and still is: ${pids}. Starting this one did not end it, because this server did not start it. editor_run stop with pid ${only.pid}${withProject} ends it and leaves this run going.`
    : ` ${stranded.length} games of this project were already running and still are: ${pids}. Starting this one did not end them, because this server did not start them. editor_run stop with the pid of each${withProject} ends it and leaves this run going.`;
}

/**
 * Flags after the `--` are not read by the engine, so a run given --verbose that way gave no hint the flag had
 * gone to the game. Said rather than refused, since a game can read a flag of that name.
 */
function engineFlagsNote(args: readonly string[]): string | undefined {
  const among = engineFlagsAmongGameArgs(args);
  if (among.length === 0) {
    return undefined;
  }
  const flags = among.join(', ');
  return `${flags} ${among.length === 1 ? 'is a flag' : 'are flags'} the engine reads, and args goes to the game after --, where the engine does not read ${among.length === 1 ? 'it' : 'them'}. engineArgs hands the engine its own flags. ${among.length === 1 ? 'Leave it' : 'Leave them'} in args only for a game that reads ${among.length === 1 ? 'that flag' : 'those flags'} itself.`;
}

/** Without the clock held, a headless game ran 447,692 frames in one second, so waiting 30 frames for an animation found it long over. */
function racingNote(headless: boolean, engineArgs: readonly string[]): string | undefined {
  const at = engineArgs.indexOf('--fixed-fps');
  if (!headless || at === -1) {
    return undefined;
  }
  const fps = engineArgs[at + 1] ?? '';
  return `--fixed-fps ${fps} gives every frame 1/${fps} of a second of game time and stops holding frames to the clock, and a headless game has no window's refresh to wait on, so its game time races ahead: one given --fixed-fps 60 ran about two hours of game time in a second, and an animation or timer is over before the next call reaches it. --max-fps does not hold it back. Start it without --fixed-fps to keep it to the clock, and with --max-fps alone to cap its frames.`;
}

const EXECUTABLE_SOLUTIONS = [
  'Give the absolute path of the program, or one relative to the project such as "export/game.exe"',
  'Export the build first with project_export run, if it is not built yet',
];

const MOST_PRINTED_LINES = 50;

function mainSceneOf(projectFile: string): string | null {
  const scene = parseProjectGodot(readFileSync(projectFile, 'utf8'))['application']?.['run/main_scene'];
  return typeof scene === 'string' && scene !== '' ? scene : null;
}

/**
 * The editor appends `editor/run/main_run_args` to the game it starts, so `--headless` there means it plays headless.
 * That is what lets a headless request still go through the editor, the only route with a debugger.
 */
function editorPlaysHeadless(projectFile: string): boolean {
  const runArgs = parseProjectGodot(readFileSync(projectFile, 'utf8'))['editor']?.['run/main_run_args'];
  return typeof runArgs === 'string' && /(?:^|\s)--headless(?:\s|$)/.test(runArgs);
}

function needsItsOwnProcess(asked: RunEnvironment): boolean {
  return asked.savesIn !== undefined || asked.env !== undefined;
}

interface RunBase {
  args: OperationParams;
  op: string;
  project: { value: { path: string; file: string } };
  suites: string[] | null;
  scene: string | undefined;
  sceneToRun: ReturnType<typeof resolveWithinProject> | null;
}

interface RunExported extends RunBase {
  exported: ReturnType<typeof exportedBuild> | null;
}

interface RunOptions extends RunExported {
  engineCalls: boolean;
  own: string[];
  given: string[];
  flags: readonly string[];
}

interface RunEngine extends RunOptions {
  asked: RunEnvironment;
  otherGodot: string | undefined;
  engine: { value: string; note: string | null; version?: string };
}

interface RunReady extends RunEngine {
  refreshed: readonly string[];
  scanned: ScanWait;
  sceneArgument: string | null;
}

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
  if (op === 'check') {
    limitSlotWaits(bootLimits(args).timeoutMs);
  }
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  // Before the engine is looked for, so a scene the server will not run is not reported as a missing Godot.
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

async function runBuildChecks(server: GodotServer, base: RunBase): Promise<ToolResponse> {
  const { args, project, scene, sceneToRun } = base;
  const build = readNonEmptyString(args, 'executable');
  // A missing scene makes the engine put up a modal alert, headless on Windows too. An exported build carries its
  // scenes in its pack, so the project folder is no measure.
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

async function runEnvironmentAndEngine(server: GodotServer, run: RunOptions): Promise<ToolResponse> {
  const { args, op, project, exported, sceneToRun } = run;
  const asked = runEnvironment(server, args);
  if (!asked.ok) {
    return asked.response;
  }
  // With no main scene the engine puts up a modal box and waits for a click, even headless on Windows.
  if (exported === null && !sceneToRun && mainSceneOf(project.value.file) === null) {
    return server.createErrorResponse('The project sets no main scene, so there is nothing to run.', [
      'Pass scene to run one scene',
      'Choose the main scene with project_settings set_main_scene',
    ]);
  }
  // Before anything ends or starts, so a refused start leaves the run that was going alone.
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

async function runAfterTheEngine(server: GodotServer, run: RunEngine): Promise<ToolResponse> {
  const { args, op, project, sceneToRun, given, flags, asked, engine, exported } = run;
  // The engine fixes its global class list at start and the editor writes its list back over the cache, so a game
  // launched after a `class_name` was written dies on "Could not find type". Rebuilt from the declarations on disk.
  // After any scan the editor has written its own list, which would land over the rebuild.
  const waited = await untilTheEditorsScanIsWritten(server, project.value.path);
  const refreshed = await refreshStaleClasses(server, project.value.path);
  if (!refreshed.ok) {
    return refreshed.response;
  }
  // After the classes, so refreshedClasses still names what the cache lacked. An exported build carries its own imports.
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

async function startAfterTheCheck(server: GodotServer, run: RunReady): Promise<ToolResponse> {
  const { args, project } = run;
  // Asked of the record as well as of this server, since a run started before a reconnect is unknown here and a
  // second engine beside it would leave the first held by nothing. Kept so the answer can say it, since a
  // silently ended run reads as one that died. The editor is asked what it is playing first, as every answer about a run asks.
  await pickUpWhatTheEditorIsPlaying(server, project.value.path);
  await adoptRecordedRuns(server);
  // The note of a place holds one run, so a start would replace another live server's note there.
  const placeTaken = readRunRecord(project.value.path, undefined, run.asked.savesIn);
  if (placeTaken !== null && anotherServersGameGoing(placeTaken)) {
    return anotherServersGameRefusal(server, placeTaken, true);
  }
  let ended: EndedRun | null = null;
  // Only a run of this start's own place (same project, same `user://`) is ended. One of another place goes on beside it.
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

async function startFreshRun(
  server: GodotServer,
  run: RunReady,
  ended: EndedRun | null,
): Promise<ToolResponse> {
  const { args, project, sceneArgument } = run;
  // Taken before anything starts, since a game just ended can still be dying with its announcement on disk.
  const alreadyPlaying = new Set(discoverRuntimes().map((endpoint) => endpoint.pid));
  // Games here before the start that ending the previous run did not take. Read now, since the new game announces too.
  const started = project.value.path;
  // Less the runs this server holds, which are its own.
  const wereHereFirst = everyRuntimeOfOurs(server, anotherProjectThanOurs(server, started)).filter(
    (one) => !server.runs.some((held) => stillRunning(held) && isTheProcessOf(server, held, one.pid)),
  );

  // The editor when it is there, as its debugger is the only session the debug tools reach. Headless, an environment
  // or game arguments mean a spawn, since the editor reads `editor/run/main_run_args` only when it opens the
  // project (measured on 4.7.2). The choice is the debugger or the arguments, not this server's to guess.
  const headless = resolveHeadless(args['headless'], {
    platform: process.platform,
    variables: process.env,
  });
  const runtimeWaitMs = await announceBudget(args, project.value.path, sceneArgument);
  const editorWouldPlay = !headless || editorPlaysHeadless(project.value.file);
  // A silent run is spawned as one with arguments is: `--audio-driver Dummy` is an engine flag the editor takes none of.
  // Only a windowed one, since a headless run is silent already.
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
      headless || server.godotBridge.getStatus().hidden === true,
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
  const launch = async (): Promise<GodotProcess | { error: string; readonly busy?: true }> => {
    const game = await launchKeptGame(
      server,
      engine.value,
      cmdArgs,
      project.value.path,
      needsItsOwnProcess(asked)
        ? environmentFor({ ...asked, runtimeDirectory: runtimeDirectory() })
        : undefined,
      // A window on a desktop of its own, unless the caller asked to see it.
      onTheHiddenDesktop ? HIDDEN_DESKTOP : undefined,
      profiled,
      exported === null,
      engineCalls,
      runtimeWaitMs.ms,
      asked.savesIn,
      engine.version,
    );
    return game;
  };
  const started = await launch();
  if ('error' in started) {
    return server.createErrorResponse(
      `The game could not be started: ${started.error}`,
      'busy' in started
        ? SLOTS_BUSY_SOLUTIONS
        : ['editor_status says which Godot this server runs and whether it answers'],
    );
  }
  holdTheStart(server, started, run);
  return await spawnedStartAnswer(server, run, started, cmdArgs, launch);
}

function holdTheStart(server: GodotServer, started: GodotProcess, run: RunPlayed): void {
  // For a game announcing under a number the run's does not have (the Windows console build): the tie falls to freshness.
  started.announcedBefore = run.alreadyPlaying;
  started.bootScene = run.runtimeWaitMs.scene;
  if (run.headless || (run.args['visible'] !== true && process.platform === 'win32')) {
    started.outOfSight = true;
  }
  // Kept after it exits, since a run that quits on its own is the point of a headless one and dropping it threw its output away.
  // Whether a run is active is exitCode === null.
  holdRun(server, started);
}

/**
 * A still-running start, or one ending after the call answered, is left alone: the run note and editor_output say how it ended.
 * The dead one's transcript and profile go, since its run note is replaced.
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

/** A start that died within the wait is started again whole, so the answer names the start that lives. */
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

/** A caller with an editor open who asked for arguments gets a game the editor is not holding, so the debug tools will not answer about it. */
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
  // Not waited for: a release export ships without the runtime addon, and one that keeps it announces its own folder.
  const { started, runtime } =
    exported !== null
      ? { started: first, runtime: undefined }
      : await runtimeOfTheStart(server, run, first, launch);
  const spawnedInstead = spawnedInsteadNote(server, run);
  const endedForThis = endedToStartThis(ended);
  // A game of this project that was running and this server cannot read. It is not in `ended`, since ending goes
  // through the sweep that drops these, so it is said here. A game announced for this project that this server did not
  // start is not replaced by a spawned start, whether unreachable by protocol gap or simply not held.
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
    // Named here, since a tail on a reconstructed path that does not exist reads like a run that has not printed yet.
    transcript: started.transcript,
    // What the game was handed to stop on, so the caller learns it may already be held.
    breakpoints:
      started.keeper === undefined || handed.length === 0
        ? undefined
        : breakpointsAsProjectSpells(project.value.path, handed),
    profile: profileOnStart(profiled, 'gdharness', runtimeAddonRegistered(project.value.path)),
    refreshedClasses: refreshed,
    ...scanWaitAnswer(scanned),
    // On macOS the engine reads user:// off HOME, so a run asked to save elsewhere saved where the player does.
    savesNote: asked.savesIn !== undefined && savesStayPut() ? SAVES_NOT_MOVED_NOTE : undefined,
    endedPreviousRun: endedPreviousRun(ended),
    previousRunLeft: previousRunLeft(ended),
    ...previousRunHow(ended),
    runtime,
    message: `Use editor_output for what it prints and editor_run stop to end it.${started.keeper !== undefined && handed.length > 0 ? ' It stops at the lines under breakpoints, and debug_state stack reads where it is held.' : ''}${spawnedInstead}${endedForThis}${alsoRunning}`,
  });
}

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

/** A project that will not quit is killed and reported as hung rather than waited on. */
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
  const { boot, hung } = await startedUntilItRuns(
    () => bootOnce(server, godotPath, cmdArgs, env, timeoutMs),
    callSignal(),
    (one) => !one.hung && diedAtStartOf(one.boot),
  );

  const errors = boot.log.count('error');
  const warnings = boot.log.count('warning');
  // What verbose adds is printed as ordinary lines, read nowhere but here, so keeping only problems would drop it.
  const floor: Severity = engineArgs.includes('--verbose') ? 'info' : 'warning';
  // Apart from the problems, so a chatty boot never pushes an error out. A check's run is kept nowhere else.
  const ordinary = boot.log.all.filter((entry) => entry.severity === 'info');
  const printed = floor === 'warning' ? foldedRepeats(ordinary).slice(-MOST_PRINTED_LINES) : [];
  const shown = printed.reduce((sum, entry) => sum + (entry.times ?? 1), 0);
  server.checks.lastCheckAt = Date.now();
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
    // Counted, since a list of the newest lines reads as a run that printed only those.
    printedLinesNotShown:
      floor === 'warning' && ordinary.length > shown ? ordinary.length - shown : undefined,
    ...foldedEntriesAnswer(boot.log, floor),
  });
}
