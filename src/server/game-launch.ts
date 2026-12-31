import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { MAIN_SCENE, readBootNoteAsync, waitSizedTo } from '../boot-note.js';
import { csprojOf } from '../csharp-build.js';
import { HIDDEN_DESKTOP } from '../desktop.js';
import type { GodotProcess } from '../godot-process.js';
import { environmentFor, resolveHeadless, resolveSilent, runArguments } from '../launch.js';
import { openRunNetwork, withRelayPort } from '../netplay/run-network.js';
import { capsFrames } from '../project-settings.js';
import { parseProjectGodot } from '../resources.js';
import { readRunRecord } from '../run-record.js';
import { ANNOUNCE_BUDGET_MS, discoverRuntimes } from '../runtime-announcements.js';
import { runtimeDirectory } from '../runtime-directories.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readBoolean, readNonNegativeNumber } from '../tool-args.js';
import { editorHasAnotherThan } from './editor-connection.js';
import { playThroughEditor } from './editor-play.js';
import { adoptRecordedRuns, pickUpWhatTheEditorIsPlaying } from './game-adopt.js';
import type { AnnounceBudget, EndedRun } from './game-announce.js';
import { isTheProcessOf } from './game-pick.js';
import { holdTheStart } from './game-retry.js';
import { needsItsOwnProcess, type RunPlayed, type RunReady } from './game-run.js';
import { launchKeptGame } from './game-spawn.js';
import { spawnedStartAnswer } from './game-start-answer.js';
import { endActiveGame } from './game-stop.js';
import { SLOTS_BUSY_SOLUTIONS } from './refusals.js';
import { followTheRestart, stillRunning } from './run-facts.js';
import {
  announcedPidOf,
  anotherProjectThanOurs,
  anotherServersGameGoing,
  anotherServersGameRefusal,
  everyRuntimeOfOurs,
  isOfPlace,
} from './run-identity.js';
import { runStillGoing } from './run-polling.js';

function editorPlaysHeadless(projectFile: string): boolean {
  const runArgs = parseProjectGodot(readFileSync(projectFile, 'utf8'))['editor']?.['run/main_run_args'];
  return typeof runArgs === 'string' && /(?:^|\s)--headless(?:\s|$)/.test(runArgs);
}

export async function startAfterTheCheck(server: GodotServer, run: RunReady): Promise<ToolResponse> {
  const { args, project } = run;
  await pickUpWhatTheEditorIsPlaying(server, project.value.path);
  await adoptRecordedRuns(server);
  const placeTaken = readRunRecord(project.value.path, undefined, run.asked.savesIn);
  if (placeTaken !== null && anotherServersGameGoing(placeTaken)) {
    return anotherServersGameRefusal(server, placeTaken, true);
  }
  let ended: EndedRun | null = null;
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
  const alreadyPlaying = new Set(discoverRuntimes().map((endpoint) => endpoint.pid));
  const started = project.value.path;
  const wereHereFirst = everyRuntimeOfOurs(server, anotherProjectThanOurs(server, started)).filter(
    (one) => !server.runs.some((held) => stillRunning(held) && isTheProcessOf(server, held, one.pid)),
  );

  const headless = resolveHeadless(args['headless'], {
    platform: process.platform,
    variables: process.env,
  });
  const runtimeWaitMs = await announceBudget(args, project.value.path, sceneArgument);
  const editorWouldPlay = !headless || editorPlaysHeadless(project.value.file);
  const silent = resolveSilent(args['silent']) && !headless;
  const silentOnlyHere = silent && !editorPlaysHeadless(project.value.file);
  const profiled = readBoolean(args, 'profile') === true;
  const stopOnError = readBoolean(args, 'stopOnError') === true;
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
    stopOnError,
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
    stopOnError,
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
  const network = run.link === undefined ? undefined : await openRunNetwork(run.link);
  const toTheRelay = (value: string): string =>
    network === undefined ? value : withRelayPort(value, network.port);
  const env =
    asked.env === undefined
      ? undefined
      : Object.fromEntries(Object.entries(asked.env).map(([name, value]) => [name, toTheRelay(value)]));
  const cmdArgs = runArguments({
    projectPath: exported === null ? project.value.path : null,
    headless,
    scene: sceneArgument,
    userArgs: given.map(toTheRelay),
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
      needsItsOwnProcess(asked) || exported !== null
        ? environmentFor({
            ...asked,
            ...(env === undefined ? {} : { env }),
            ...(exported === null
              ? { runtimeDirectory: runtimeDirectory() }
              : { runtimeDirectory: resolve(runtimeDirectory()), exportedFrom: resolve(project.value.path) }),
          })
        : undefined,
      onTheHiddenDesktop ? HIDDEN_DESKTOP : undefined,
      profiled,
      exported === null,
      engineCalls,
      runtimeWaitMs.ms,
      stopOnError,
      asked.savesIn,
      engine.version,
    );
    if (network !== undefined && !('error' in game)) {
      game.network = network;
    }
    return game;
  };
  const started = await launch();
  if ('error' in started) {
    network?.close();
    return server.createErrorResponse(
      `The game could not be started: ${started.error}`,
      'busy' in started
        ? SLOTS_BUSY_SOLUTIONS
        : ['editor_status says which Godot this server runs and whether it answers'],
    );
  }
  holdTheStart(server, started, run);
  const answer = await spawnedStartAnswer(server, run, started, cmdArgs, launch);
  const held = server.runs.find((one) => one.network === network);
  if (held === undefined) {
    network?.close();
  } else {
    network?.closeWith(() => stillRunning(held) || followTheRestart(held));
  }
  return answer;
}

function theEditorPlaysIt(server: GodotServer, run: RunPlayed): boolean {
  const { exported, given, flags, asked, otherGodot, editorWouldPlay, silentOnlyHere } = run;
  return (
    exported === null &&
    run.sceneArgument?.endsWith('.gd') !== true &&
    server.godotBridge.isConnected() &&
    !editorHasAnotherThan(server, run.project.value.path) &&
    editorWouldPlay &&
    given.length === 0 &&
    flags.length === 0 &&
    !needsItsOwnProcess(asked) &&
    !silentOnlyHere &&
    !run.stopOnError &&
    csprojOf(run.project.value.path) === null &&
    otherGodot === undefined
  );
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
