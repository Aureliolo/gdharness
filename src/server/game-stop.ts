import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../alive.js';
import { errorCode, errorMessage } from '../errors.js';
import type { GodotProcess } from '../godot-process.js';
import { IDLE_STOP_MINUTES, IDLE_STOP_SETTING, idleStopMinutes, usesTheGame } from '../idle-close.js';
import { askTheKeeperToStop } from '../keeper-channel.js';
import { waitFromEnv } from '../launch.js';
import { isSameDirectory } from '../paths.js';
import { clearRunRecord, runningAs, whyNotStillTheRecordedRun } from '../run-record.js';
import { runtimeRequest, runtimesAnnounced } from '../runtime-client.js';
import type { GodotServer } from '../server.js';
import { asParams, readBoolean } from '../tool-args.js';
import { handleViaBridge } from './bridge-calls.js';
import { editorPlayingState } from './editor-connection.js';
import { exited, stillRunning } from './run-facts.js';
import { announcedPidOf, ourProject } from './run-identity.js';
import { untilTheExitIsRecorded } from './run-polling.js';

export function stopWaitMs(): number {
  return waitFromEnv('GDHARNESS_STOP_WAIT_MS', 10_000);
}

const KEEPER_ANSWER_MS = 15_000;

export async function untilGone(pids: readonly number[], withinMs = stopWaitMs()): Promise<boolean> {
  const gone = (): boolean => pids.every((pid) => !alive(pid));
  const deadline = Date.now() + withinMs;
  while (!gone() && Date.now() < deadline) {
    await delay(50);
  }
  return gone();
}

function closeWaitMs(): number {
  return waitFromEnv('GDHARNESS_CLOSE_WAIT_MS', 10_000);
}

export async function closeLikeAPlayer(
  announced: number,
  alsoGoing: readonly number[],
  projectPath: string | null,
): Promise<string | null> {
  const endpoint = runtimesAnnounced().running.find((one) => one.pid === announced);
  if (endpoint === undefined) {
    return 'its game had no runtime listening to be asked';
  }
  if (projectPath !== null && !isSameDirectory(endpoint.project.path, projectPath)) {
    return `the runtime announced under pid ${announced} is a game of ${endpoint.project.path}, not of this run's project`;
  }
  const asked = await runtimeRequest(endpoint, 'close_game', {}, closeWaitMs());
  if (!asked.ok) {
    return asked.reason === 'error'
      ? `its runtime refused the close (${asked.message})`
      : `its runtime did not answer the close within ${closeWaitMs() / 1000} seconds, as a game held at a breakpoint or stuck in a frame does not`;
  }
  if (await untilGone([announced, ...alsoGoing], closeWaitMs())) {
    return null;
  }
  return asked.payload['acceptsQuit'] === false
    ? `it was asked to close and was still running ${closeWaitMs() / 1000} seconds later. Its tree does not quit on a close by itself (auto_accept_quit is off), so its own handling of the close decides`
    : `it was asked to close and was still running ${closeWaitMs() / 1000} seconds later`;
}

const FORGOTTEN_LOOK_MS = 5_000;
const stoppingForgotten = new WeakSet<GodotProcess>();

export function stopForgottenGames(server: GodotServer): void {
  const look = setInterval(() => {
    const inUse = [...server.inFlight.values()].some((call) => usesTheGame(call.tool));
    for (const run of inUse ? [] : [...server.runs]) {
      void stopIfForgotten(server, run).catch((error: unknown) => {
        server.logDebug(`A forgotten game was not stopped: ${errorMessage(error)}`);
      });
    }
  }, FORGOTTEN_LOOK_MS);
  look.unref();
}

async function stopIfForgotten(server: GodotServer, run: GodotProcess): Promise<void> {
  if (run.outOfSight !== true || !stillRunning(run) || stoppingForgotten.has(run)) {
    return;
  }
  const minutes = run.projectPath === null ? IDLE_STOP_MINUTES : idleStopMinutes(run.projectPath);
  if (minutes <= 0 || Date.now() - Math.max(server.gameUsedAt, run.startedAt) < minutes * 60_000) {
    return;
  }
  stoppingForgotten.add(run);
  run.idleStopped = minutes;
  try {
    await endActiveGame(
      server,
      run,
      `the idle stop that ${IDLE_STOP_SETTING} sets, after ${String(minutes)} minutes with no call`,
      true,
      true,
    );
  } finally {
    stoppingForgotten.delete(run);
    if (typeof run.endedHere !== 'string') {
      delete run.idleStopped;
    }
  }
}

export type Ending = 'gone' | 'lingering' | 'refused' | 'unreached';

const PROFILE_SEND_MS = 5000;

async function untilTheEditorStopsPlaying(server: GodotServer): Promise<boolean> {
  const deadline = Date.now() + stopWaitMs();
  for (;;) {
    if ((await editorPlayingState(server))?.playing === false) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(100);
  }
}

export async function endActiveGame(
  server: GodotServer,
  running: GodotProcess | null,
  reason: string,
  going: boolean,
  graceful: boolean,
): Promise<Ending> {
  const project = running?.projectPath ?? ourProject(server);
  const clearTheRecord = (): void => {
    if (project !== null) {
      clearRunRecord(project, undefined, running?.savesIn);
    }
  };
  const aKeeperHoldsIt = running !== null && going && !running.throughEditor && running.pid !== null;
  if (!aKeeperHoldsIt) {
    clearTheRecord();
  }
  if (!running || !going) {
    return 'gone';
  }
  running.endedHere = reason;
  const announced = announcedPidOf(server, running);
  await sendTheProfileFirst(server, running, announced);
  running.notClosedBecause = undefined;
  if (graceful) {
    const closed = await endByClosing(server, running, announced, project, clearTheRecord);
    if (closed !== null) {
      return closed;
    }
  }
  if (running.throughEditor) {
    return await endThroughTheEditor(server, running, announced);
  }
  if (running.pid === null) {
    return 'gone';
  }
  if (running.keeper !== undefined) {
    const ended = await endThroughTheKeeper(server, running, running.pid, running.keeper);
    if (ended !== null) {
      clearTheRecord();
      return ended;
    }
  }
  return await endBySignalling(running, running.pid, clearTheRecord);
}

async function endByClosing(
  server: GodotServer,
  running: GodotProcess,
  announced: number | undefined,
  project: string | null,
  clearTheRecord: () => void,
): Promise<Ending | null> {
  const why = await whyItWouldNotClose(running, announced, project);
  const spawned = !running.throughEditor && running.pid !== null;
  if (why === null && spawned) {
    await untilTheExitIsRecorded(running);
  }
  const restarted = why === null && spawned && !exited(running) && alive(running.pid);
  if (why === null && !restarted) {
    running.endedThrough = 'close';
    if (spawned) {
      clearTheRecord();
    }
    await tellTheEditorItsClosedGameIsOver(server, running);
    running.endedAt ??= Date.now();
    running.log.record(
      'info',
      `gdharness asked pid ${announced ?? 'unknown'} to close, as a player's close asks it, and it exited.`,
    );
    return 'gone';
  }
  running.notClosedBecause = why ?? `it restarted itself as it closed, into pid ${running.pid ?? 'unknown'}`;
  return null;
}

async function whyItWouldNotClose(
  running: GodotProcess,
  announced: number | undefined,
  project: string | null,
): Promise<string | null> {
  if (announced === undefined) {
    return 'its game announced no runtime to be asked';
  }
  return await closeLikeAPlayer(
    announced,
    running.throughEditor || running.pid === null ? [] : [running.pid],
    project,
  );
}

async function tellTheEditorItsClosedGameIsOver(server: GodotServer, running: GodotProcess): Promise<void> {
  if (!running.throughEditor) {
    return;
  }
  const told = await handleViaBridge(server, 'stop_playing', {});
  if (told.isError === true) {
    server.logDebug(`The editor was not told its closed game is over: ${told.content[0]?.text ?? ''}`);
  }
}

async function endThroughTheEditor(
  server: GodotServer,
  running: GodotProcess,
  announced: number | undefined,
): Promise<Ending> {
  const asked = await handleViaBridge(server, 'stop_playing', {});
  if (asked.isError === true) {
    running.endedHere = null;
    running.log.record(
      'warning',
      `This run was not ended here: the editor could not be asked to stop it (${asked.content[0]?.text ?? 'no reason given'}).`,
    );
    return 'unreached';
  }
  running.endedThrough = 'editor';
  const stopped =
    announced === undefined ? await untilTheEditorStopsPlaying(server) : await untilGone([announced]);
  if (stopped) {
    running.endedAt = Date.now();
  }
  return stopped ? 'gone' : 'lingering';
}

async function endBySignalling(
  running: GodotProcess,
  pid: number,
  clearTheRecord: () => void,
): Promise<Ending> {
  const why = await whyThePidIsNotTheRun(running, pid);
  if (why !== null) {
    clearTheRecord();
    running.endedHere = null;
    running.notEndedBecause = why;
    running.log.record(
      'warning',
      `This run was not ended here: pid ${pid} no longer answers as the process the run was started as (${why}), so nothing was signalled. If that process is still the game, end it yourself. If it is not, it belongs to something else.`,
    );
    return 'refused';
  }
  const signalled = await runningAs(pid);
  const described =
    signalled === null || signalled.kind === 'none'
      ? 'nothing it would name'
      : `${signalled.kind}: ${signalled.text}`;
  const { landed, declined } = signalTheProcess(pid);
  const gone = await untilGone([pid]);
  if (gone) {
    await untilTheExitIsRecorded(running);
  }
  if (landed && gone) {
    running.exitCode = null;
    running.exitSignal = 'SIGTERM';
    running.endedAt ??= Date.now();
  }
  if (landed) {
    running.endedThrough = 'signal';
  }
  clearTheRecord();
  running.log.record(
    gone ? 'info' : 'warning',
    signalOutcomeText({ pid, described, declined, gone, landed }),
  );
  return gone ? 'gone' : 'lingering';
}

function signalTheProcess(pid: number): { landed: boolean; declined: string | null } {
  try {
    process.kill(pid);
    return { landed: true, declined: null };
  } catch (error) {
    const code = errorCode(error);
    return { landed: false, declined: code === 'ESRCH' ? null : (code ?? errorMessage(error)) };
  }
}

function signalOutcomeText(what: {
  pid: number;
  described: string;
  declined: string | null;
  gone: boolean;
  landed: boolean;
}): string {
  const { pid, described, declined, gone, landed } = what;
  if (declined !== null) {
    return `gdharness could not signal pid ${pid}: the operating system refused it (${declined}). It had described that process as ${described}.`;
  }
  if (!gone) {
    return `gdharness signalled pid ${pid}, which the operating system described as ${described}, and it was still running ${stopWaitMs() / 1000} seconds later.`;
  }
  return landed
    ? `gdharness ended pid ${pid}, which the operating system described as ${described}.`
    : `gdharness signalled pid ${pid} and it was already gone. The operating system had described it as ${described}.`;
}

async function whyThePidIsNotTheRun(running: GodotProcess, pid: number): Promise<string | null> {
  const { startedBy, command, projectPath } = running;
  if (startedBy === undefined || command === undefined || projectPath === null) {
    return 'this server holds no engine, project and start of it to check the process against';
  }
  return await whyNotStillTheRecordedRun({
    pid,
    transcript: running.transcript ?? '',
    startedAt: running.startedAt,
    startedBy,
    projectPath,
    arguments: [],
    command,
    ...(running.exported === true ? { exported: true as const } : {}),
  });
}

async function sendTheProfileFirst(
  server: GodotServer,
  run: GodotProcess,
  announced: number | undefined,
): Promise<void> {
  if (announced === undefined) {
    return;
  }
  const profiled = run.throughEditor ? await theEditorIsProfiling(server) : run.profile !== undefined;
  const endpoint = profiled ? runtimesAnnounced().running.find((one) => one.pid === announced) : undefined;
  if (endpoint === undefined) {
    return;
  }
  await runtimeRequest(endpoint, 'send_profile', {}, PROFILE_SEND_MS);
}

async function theEditorIsProfiling(server: GodotServer): Promise<boolean> {
  const read = await handleViaBridge(server, 'profile_read', {});
  if (read.isError === true) {
    return false;
  }
  const held = asParams(JSON.parse(read.content[0]?.text ?? '{}'));
  return readBoolean(held, 'profiled') === true && readBoolean(held, 'complete') !== true;
}

async function endThroughTheKeeper(
  server: GodotServer,
  run: GodotProcess,
  pid: number,
  keeper: string,
  again = true,
): Promise<Ending | null> {
  const asked = await askTheKeeperToStop(keeper, KEEPER_ANSWER_MS);
  if (typeof asked !== 'string') {
    server.logDebug(`The keeper of pid ${pid} could not be asked to end it (${asked.unreached})`);
    return null;
  }
  if (asked === 'signalled') {
    run.endedThrough = 'keeper';
  }
  const gone = await untilGone([pid]);
  if (gone) {
    await untilTheExitIsRecorded(run);
  }
  if (gone && again && run.pid !== null && restartedAwayFrom(run, pid)) {
    run.log.record(
      'info',
      `gdharness had the keeper end pid ${pid}, which restarted itself into pid ${run.pid}.`,
    );
    return await endThroughTheKeeper(server, run, run.pid, keeper, false);
  }
  if (asked === 'signalled' && gone) {
    run.exitCode = null;
    run.exitSignal = 'SIGTERM';
    run.endedAt ??= Date.now();
  }
  run.log.record(gone ? 'info' : 'warning', keeperEndingText(pid, gone, asked === 'signalled'));
  return gone ? 'gone' : 'lingering';
}

function restartedAwayFrom(run: GodotProcess, pid: number): boolean {
  return run.pid !== null && run.pid !== pid && !exited(run) && alive(run.pid);
}

function keeperEndingText(pid: number, gone: boolean, signalled: boolean): string {
  if (!gone) {
    return `gdharness had the keeper holding pid ${pid} end it, and it was still running ${stopWaitMs() / 1000} seconds later.`;
  }
  return signalled
    ? `gdharness ended pid ${pid} through the keeper holding it.`
    : `gdharness asked the keeper holding pid ${pid} to end it, and it had already gone.`;
}
