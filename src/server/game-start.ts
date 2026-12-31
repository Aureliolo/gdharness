import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { limitSlotWaits } from '../call-signal.js';
import { runtimeAddonOfAnotherRelease } from '../editor-open.js';
import { resolveHeadless } from '../launch.js';
import { linkAsked, namesTheRelay, RELAY_PORT } from '../netplay/run-network.js';
import { exportedBuild, resolveWithinProject } from '../paths.js';
import { ProjectScripts } from '../project-scripts.js';
import { currentRunner, runLine } from '../runner.js';
import type { GodotServer } from '../server.js';
import { SERVER_VERSION } from '../server-version.js';
import { gdUnit4Unusable } from '../setup.js';
import { hasSuitesScene, SUITES_SCENE, suitesSceneArgs } from '../suites-scene.js';
import { caseInSuites, scriptsWithoutCases } from '../test-selection.js';
import { type OperationParams, readBoolean, readNonEmptyString, readStringArray } from '../tool-args.js';
import { runAfterCsharpBuild } from './csharp-before-run.js';
import { bootLimits, checkBoot } from './game-check.js';
import { startAfterTheCheck } from './game-launch.js';
import { mainSceneOf, type RunBase, type RunEngine, type RunExported, type RunOptions } from './game-run.js';
import {
  afterTheImport,
  importWhatAddsNoFile,
  importWhatChanged,
  refreshStaleClasses,
} from './import-scan.js';
import {
  checkedProject,
  chosenEngine,
  engineArguments,
  otherEngine,
  runEnvironment,
} from './project-checks.js';
import { PATH_SOLUTIONS } from './refusals.js';
import { damageSave, saveRefusal } from './save-damage.js';
import { untilTheEditorsScanIsWritten } from './scan-wait.js';
import { gdUnit4From } from './test-checks.js';
import { testPathsIn } from './test-paths.js';

const EXECUTABLE_SOLUTIONS = [
  'Give the absolute path of the program, or one relative to the project such as "export/game.exe"',
  'Export the build first with project_export run, if it is not built yet',
];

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
  if (op !== 'start') {
    limitSlotWaits(bootLimits(args).timeoutMs, 'timeoutMs');
  }
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const refusedSave = op === 'save_damage' ? saveRefusal(args) : null;
  if (refusedSave !== null) {
    return server.createErrorResponse(refusedSave);
  }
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

function scriptRefusal(projectPath: string, scene: string): string | null {
  const base = scene.endsWith('.gd')
    ? new ProjectScripts(projectPath).nativeBaseNoMainLoop(`res://${scene}`)
    : null;
  return base === null
    ? null
    : `res://${scene} extends ${base}, and Godot runs only a script that extends SceneTree or MainLoop. Pass such a script, or a scene with this one on its root.`;
}

async function runBuildChecks(server: GodotServer, base: RunBase): Promise<ToolResponse> {
  const { args, project, scene, sceneToRun } = base;
  const build = readNonEmptyString(args, 'executable');
  if (build === undefined && sceneToRun?.ok && !existsSync(sceneToRun.absolutePath)) {
    return server.createErrorResponse(
      `No scene at res://${sceneToRun.relativePath} in the project at ${project.value.path}.`,
      PATH_SOLUTIONS,
    );
  }
  const scriptRefused =
    build === undefined && sceneToRun?.ok ? scriptRefusal(project.value.path, sceneToRun.relativePath) : null;
  if (scriptRefused !== null) {
    return server.createErrorResponse(scriptRefused);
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
  if (exported !== null && readBoolean(args, 'profile') === true) {
    return server.createErrorResponse(
      'An exported build is started without the debugger, because a release build quits on --remote-debug. A profile needs the debugger, so leave out executable to profile the project.',
    );
  }
  return await runEngineArguments(server, { ...base, exported });
}

async function runEngineArguments(server: GodotServer, run: RunExported): Promise<ToolResponse> {
  const { args, op, project, suites } = run;
  if (run.exported !== null && readBoolean(args, 'stopOnError') === true) {
    return server.createErrorResponse(
      'An exported build is started without the debugger, so it cannot stop on a script error. Leave out executable to run the project, or leave out stopOnError.',
    );
  }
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
      op !== 'start' ||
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
  if (exported === null && !sceneToRun && mainSceneOf(project.value.file) === null) {
    return server.createErrorResponse('The project sets no main scene, so there is nothing to run.', [
      'Pass scene to run one scene',
      'Choose the main scene with project_settings set_main_scene',
    ]);
  }
  if (op === 'start' && linkAsked(args) !== undefined && !namesTheRelay(run.given, asked.value.env)) {
    return server.createErrorResponse(
      `network puts a relay between this game and the host, and nothing tells the game its port: write ${RELAY_PORT} in args or env where the game reads the port to connect to.`,
      [
        `Such as args ["--port=${RELAY_PORT}"] or env {"GAME_PORT": "${RELAY_PORT}"}, with the game connecting to 127.0.0.1`,
      ],
    );
  }
  const anotherRuntime =
    exported === null && op === 'start' ? runtimeAddonOfAnotherRelease(project.value.path) : null;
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
  const rest = async (): Promise<ToolResponse> => await runTheGame(server, run);
  return run.exported === null
    ? await runAfterCsharpBuild(server, run.project.value.path, rest)
    : await rest();
}

async function runTheGame(server: GodotServer, run: RunEngine): Promise<ToolResponse> {
  const { args, op, project, sceneToRun, given, flags, asked, engine, exported } = run;
  const waited = await untilTheEditorsScanIsWritten(server, project.value.path);
  const refreshed = await refreshStaleClasses(server, project.value.path);
  if (!refreshed.ok) {
    return refreshed.response;
  }
  const importFirst = op === 'start' ? importWhatAddsNoFile : importWhatChanged;
  const imported = exported === null ? await importFirst(server, project.value.path) : undefined;
  const scanned = await afterTheImport(server, project.value.path, waited, imported);

  const sceneArgument = sceneToRun?.ok ? sceneToRun.relativePath : null;
  if (op === 'save_damage') {
    return await damageSave(server, {
      godotPath: engine.value,
      projectPath: project.value.path,
      scene: sceneArgument,
      args,
      userArgs: given,
      engineArgs: flags,
      engineNote: engine.note,
      scanned,
      asked,
    });
  }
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
  return await startAfterTheCheck(server, {
    ...run,
    refreshed: refreshed.value,
    scanned,
    sceneArgument,
    link: linkAsked(args),
  });
}
