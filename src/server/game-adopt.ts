import { alive } from '../alive.js';
import { editorHelperOutputSize } from '../editor-log.js';
import { errorMessage } from '../errors.js';
import { GameLog } from '../game-log.js';
import type { GodotProcess } from '../godot-process.js';
import { claimRun } from '../orphaned-run.js';
import { isSameDirectory } from '../paths.js';
import { ancestorsIn, descendantsIn, type ProcessTree, processTree } from '../process-children.js';
import {
  couldStillBeTheRecordedRun,
  type EditorPlay,
  everyRunRecord,
  type LatestRun,
  noteIsAbout,
  type RunRecord,
  readEditorRunNote,
  readLatestRun,
  readRunRecord,
} from '../run-record.js';
import { type RuntimeEndpoint, runtimesAnnounced } from '../runtime-announcements.js';
import type { GodotServer } from '../server.js';
import { editorHasAnotherThan, editorPlayingState } from './editor-connection.js';
import { drainErrorReport } from './error-report.js';
import { drainTranscript } from './game-spawn.js';
import { dap } from './language-servers.js';
import { beganBy, exited, playedSince, stillRunning } from './run-facts.js';
import {
  announcedOfTheRunsProject,
  announcedPidOf,
  couldBeOurs,
  gameByCommandLineIn,
  heldByAnotherServer,
  holdRun,
  ourProject,
  playedRun,
  tie,
} from './run-identity.js';

function gameBetween(tree: ProcessTree, pid: number, root: number, games: ReadonlySet<number>): boolean {
  return ancestorsIn(tree, pid, root).some((one) => one !== root && games.has(one));
}

export function editorPickedUpRun(
  project: string | null,
  note: ReturnType<typeof readEditorRunNote>,
  play: EditorPlay | null,
): GodotProcess {
  return {
    pid: null,
    log: new GameLog(),
    transcript: note?.transcript ?? null,
    readOffset: 0,
    projectPath: project,
    startedAt: note?.startedAt ?? Date.now(),
    ...(note?.startedAt === undefined ? { startedAtFound: true } : {}),
    exitCode: null,
    exitSignal: null,
    throughEditor: true,
    brokeOn: null,
    pickedUpPlaying: true,
    helperOutputFrom: project === null ? 0 : editorHelperOutputSize(project),
    ...(play === null ? {} : { play }),
  };
}

const CONSOLE_WATCH_MS = 250;

export function watchThePlayedConsole(server: GodotServer): void {
  if (server.consoleWatch !== null) {
    return;
  }
  const watch = setInterval(() => {
    const run = playedRun(server);
    if (run?.throughEditor !== true || run.transcript === null) {
      clearInterval(watch);
      server.consoleWatch = null;
      return;
    }
    drainErrorReport(server, run);
  }, CONSOLE_WATCH_MS);
  watch.unref();
  server.consoleWatch = watch;
}

export async function pickUpWhatTheEditorIsPlaying(
  server: GodotServer,
  aboutProject?: string,
): Promise<void> {
  if (
    !server.godotBridge.isConnected() ||
    (aboutProject !== undefined && editorHasAnotherThan(server, aboutProject))
  ) {
    return;
  }
  const held = await heldRunsAgainstThePlay(server);
  if (held.stands) {
    return;
  }
  const playing = held.asked ?? (await editorPlayingState(server));
  if (playing?.playing !== true) {
    return;
  }
  await attachToThePlayedGame(server);
  const project = server.godotBridge.getStatus().projectPath ?? null;
  const note = noteOfThePlay(project, playing.play);
  holdRun(server, editorPickedUpRun(project, note, playing.play));
  watchThePlayedConsole(server);
}

async function heldRunsAgainstThePlay(server: GodotServer): Promise<{
  stands: boolean;
  asked: Awaited<ReturnType<typeof editorPlayingState>>;
}> {
  const going = server.runs.findLast((one) => one.throughEditor) ?? null;
  const spawnedGoing = server.runs.some((one) => !one.throughEditor && !givesWayToAPlay(one, false));
  const asked =
    going?.throughEditor === true && going.play !== undefined ? await editorPlayingState(server) : null;
  const superseded = going !== null && asked !== null && playedSince(going, asked.play);
  if (superseded && stillRunning(going)) {
    going.endedUnwatched = true;
  }
  if (going !== null ? !givesWayToAPlay(going, superseded) : spawnedGoing) {
    if (going !== null) {
      await reconnectThePlayedConsole(server, going, asked?.playing);
    }
    return { stands: true, asked };
  }
  return { stands: false, asked };
}

function noteOfThePlay(
  project: string | null,
  play: EditorPlay | null,
): ReturnType<typeof readEditorRunNote> {
  const recorded = project === null ? null : readEditorRunNote(project);
  return recorded !== null && noteIsAbout(recorded, play) ? recorded : null;
}

function givesWayToAPlay(going: GodotProcess, superseded: boolean): boolean {
  return superseded || (!stillRunning(going) && typeof going.endedHere === 'string');
}

async function attachToThePlayedGame(server: GodotServer): Promise<void> {
  try {
    await dap(server).attach();
  } catch (error) {
    server.logDebug(`Picked up an editor-played run without its adapter: ${errorMessage(error)}`);
  }
}

async function reconnectThePlayedConsole(
  server: GodotServer,
  going: GodotProcess,
  askedPlaying: boolean | undefined,
): Promise<void> {
  if (
    !going.throughEditor ||
    going.consoleLost !== true ||
    !(askedPlaying ?? (await editorPlayingState(server))?.playing)
  ) {
    return;
  }
  try {
    await dap(server).connect();
    going.log.append('stdout', '[gdharness] the debug adapter was reconnected here\n');
  } catch (error) {
    server.logDebug(`Could not reconnect the adapter for a playing run: ${errorMessage(error)}`);
  }
}

export function ownGameAmong(
  server: GodotServer,
  run: GodotProcess | null,
  running: readonly RuntimeEndpoint[],
  projectPath: string | undefined,
): number | undefined {
  if (run === null || !stillRunning(run)) {
    return undefined;
  }
  if (
    projectPath !== undefined &&
    run.projectPath !== null &&
    !isSameDirectory(run.projectPath, projectPath)
  ) {
    return undefined;
  }
  const its = announcedPidOf(server, run, running);
  return its !== undefined && running.some((one) => one.pid === its) ? its : undefined;
}

export async function ownGameThroughTheTree(
  server: GodotServer,
  run: GodotProcess | null,
  running: readonly RuntimeEndpoint[],
  projectPath: string | undefined,
): Promise<number | undefined> {
  if (run === null || !stillRunning(run) || run.announcedPid !== undefined) {
    return undefined;
  }
  if (
    projectPath !== undefined &&
    run.projectPath !== null &&
    !isSameDirectory(run.projectPath, projectPath)
  ) {
    return undefined;
  }
  const its = await tiedThroughTheTree(server, run, running);
  return its !== undefined && running.some((one) => one.pid === its) ? its : undefined;
}

export async function theRunsAmong(
  server: GodotServer,
  run: GodotProcess | null,
  fresh: readonly RuntimeEndpoint[],
): Promise<RuntimeEndpoint | null> {
  if (fresh.length === 1) {
    return fresh[0] ?? null;
  }
  if (fresh.length === 0 || run === null) {
    return null;
  }
  const pid = run.announcedPid ?? (await tiedThroughTheTree(server, run, fresh));
  return fresh.find((one) => one.pid === pid) ?? null;
}

export async function tieThePlayedGame(server: GodotServer, run: GodotProcess): Promise<void> {
  if (!run.throughEditor || run.errorReport !== undefined || run.announcedPid !== undefined) {
    return;
  }
  const announced = runtimesAnnounced().running;
  if (announcedPidOf(server, run, announced) !== undefined || !stillRunning(run)) {
    return;
  }
  const among = announcedOfTheRunsProject(server, run, announced)
    .map((one) => one.pid)
    .toSorted((one, other) => one - other)
    .join(',');
  if (among === '' || run.treeReadFor === among) {
    return;
  }
  run.treeReadFor = among;
  await tiedThroughTheTree(server, run, announced);
}

async function tiedThroughTheTree(
  server: GodotServer,
  run: GodotProcess,
  announced: readonly RuntimeEndpoint[],
): Promise<number | undefined> {
  if (run.announcedPid !== undefined) {
    return run.announcedPid;
  }
  const ours = announcedOfTheRunsProject(server, run, announced);
  if (ours.length === 0) {
    return undefined;
  }
  const tree = await processTree();
  if (tree === undefined) {
    return undefined;
  }
  return tieThroughTheTree(server, run, tree, ours);
}

export async function gameProcessOf(server: GodotServer, run: GodotProcess): Promise<number | undefined> {
  if (run.gamePid !== undefined) {
    return run.gamePid;
  }
  const announced = runtimesAnnounced().running;
  const tied = await tiedThroughTheTree(server, run, announced);
  if (tied !== undefined) {
    return tied;
  }
  const tree = await processTree();
  if (tree === undefined) {
    return undefined;
  }
  const found = gameByCommandLineIn(server, run, tree);
  if (found !== undefined) {
    run.gamePid = found;
  }
  return found;
}

export function tieThroughTheTree(
  server: GodotServer,
  run: GodotProcess,
  tree: ProcessTree,
  announced: readonly RuntimeEndpoint[],
): number | undefined {
  const root = run.pid ?? (run.throughEditor ? server.godotBridge.getStatus().editorPid : undefined);
  if (root === undefined) {
    return undefined;
  }
  const games = new Set(announced.map((one) => one.pid));
  const own = announced.find((one) => one.pid === root);
  if (own !== undefined) {
    tie(server, run, own);
    return own.pid;
  }
  const under = new Set(descendantsIn(tree, root, root === run.pid ? beganBy(run) : undefined));
  const directlyUnder = announced.filter(
    (one) => under.has(one.pid) && !gameBetween(tree, one.pid, root, games),
  );
  const theOne = directlyUnder.length === 1 ? directlyUnder[0] : undefined;
  if (theOne !== undefined) {
    tie(server, run, theOne);
  }
  return theOne?.pid;
}

export async function adoptRecordedRuns(server: GodotServer): Promise<void> {
  const project = ourProject(server);
  if (project === null) {
    return;
  }
  for (const record of everyRunRecord()) {
    if (
      server.runs.some((held) => held.transcript === record.transcript) ||
      !alive(record.pid) ||
      heldByAnotherServer(record) ||
      !(couldBeOurs(server, record.projectPath) || couldBeOurs(server, record.servedBy ?? '')) ||
      !(await couldStillBeTheRecordedRun(record))
    ) {
      continue;
    }
    const adopted = adoptionOf(record);
    drainTranscript(adopted);
    holdRun(server, adopted);
  }
  if (server.runs.length === 0) {
    await adoptTheLastEndedRun(server, project);
  }
}

async function adoptTheLastEndedRun(server: GodotServer, project: string): Promise<void> {
  const found = [readRunRecord(project), startedForUs(project)];
  const latest = readLatestRun(project);
  const record = recordOfTheRun(found, latest);
  if (
    record === null ||
    !(couldBeOurs(server, record.projectPath) || couldBeOurs(server, record.servedBy ?? '')) ||
    heldByAnotherServer(record)
  ) {
    return;
  }
  const adopted = adoptionOf(record);
  drainTranscript(adopted);
  if (!alive(record.pid) || !(await couldStillBeTheRecordedRun(record))) {
    settleAnEndedAdoption(adopted, record);
  }
  holdRun(server, adopted);
}

function recordOfTheRun(found: (RunRecord | null)[], latest: LatestRun | null): RunRecord | null {
  if (latest === null) {
    return found.reduce<RunRecord | null>(
      (newest, one) => (one !== null && (newest === null || one.startedAt > newest.startedAt) ? one : newest),
      null,
    );
  }
  return (
    found.find(
      (one) =>
        one !== null &&
        one.startedAt === latest.startedAt &&
        (one.pid === latest.pid || (one.restartedFrom ?? []).some((before) => before.pid === latest.pid)),
    ) ?? null
  );
}

function adoptionOf(record: RunRecord): GodotProcess {
  claimRun(record, process.pid);
  return {
    pid: record.pid,
    log: new GameLog(),
    transcript: record.transcript,
    readOffset: 0,
    projectPath: record.projectPath,
    ...(record.savesIn === undefined ? {} : { savesIn: record.savesIn }),
    startedAt: record.startedAt,
    startedBy: record.startedBy,
    ...(record.keeper === undefined ? {} : { keeper: record.keeper }),
    ...(record.profile === undefined ? {} : { profile: record.profile }),
    command: record.command,
    exitCode: null,
    exitSignal: null,
    throughEditor: false,
    brokeOn: null,
    pickedUp: true,
    ...(record.exported === true ? { exported: true as const } : {}),
    ...(record.restartedFrom === undefined ? {} : { restartedFrom: record.restartedFrom }),
  };
}

function settleAnEndedAdoption(adopted: GodotProcess, record: RunRecord): void {
  adopted.log.finish();
  adopted.exitCode = record.exitCode ?? null;
  adopted.exitSignal = record.exitSignal ?? null;
  adopted.exitNotTold = record.exitNotTold === true;
  if (record.endedAt !== undefined) {
    adopted.endedAt = record.endedAt;
  }
  const exitMayBeComing = !alive(record.pid) && !exited(adopted);
  if (!exitMayBeComing) {
    adopted.endedUnwatched = !exited(adopted);
  }
}

function startedForUs(project: string): RunRecord | null {
  return (
    everyRunRecord().find(
      (one) =>
        one.servedBy !== undefined &&
        isSameDirectory(one.servedBy, project) &&
        !isSameDirectory(one.projectPath, project),
    ) ?? null
  );
}
