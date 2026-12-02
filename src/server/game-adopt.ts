/** Picking up the game the editor plays and the runs another server recorded. */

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
import { type RuntimeEndpoint, runtimesAnnounced } from '../runtime-client.js';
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

/** Its box verdict is read from the editor's helper output as it stands now, so an earlier game's box is never this game's. */
export function editorPickedUpRun(
  project: string | null,
  note: ReturnType<typeof readEditorRunNote>,
  play: EditorPlay | null,
): GodotProcess {
  return {
    pid: null,
    log: new GameLog(),
    // Where to read, not the reading: every path that reports on a run drains the transcript first.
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

/** Without it an error with no print after it, or output once the adapter has gone, reaches the file only when asked. */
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

/**
 * Asked before every answer about a run, since the editor may be given a game by someone else. What it printed
 * before a reconnect is gone, and the answer says so. [param aboutProject]: an editor with another project open
 * plays nothing the call can be about.
 */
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
  // The server that started this play's note, only when it names this editor's project, since the
  // directories are shared by every server on the machine.
  const project = server.godotBridge.getStatus().projectPath ?? null;
  // And only when it is about the play in progress, since a note from an earlier play carries that play's console and start time.
  const note = noteOfThePlay(project, playing.play);
  // No `announcedBefore`: a picked-up run saw nothing announced, so `announcedPidOf` ties it to the one game
  // announced for this project. Without a number `running` stayed true after the game quit.
  holdRun(server, editorPickedUpRun(project, note, playing.play));
  watchThePlayedConsole(server);
}

async function heldRunsAgainstThePlay(server: GodotServer): Promise<{
  stands: boolean;
  asked: Awaited<ReturnType<typeof editorPlayingState>>;
}> {
  // The editor plays one game, so a spawned run going beside it is not the editor's to replace.
  const going = server.runs.findLast((one) => one.throughEditor) ?? null;
  const spawnedGoing = server.runs.some((one) => !one.throughEditor && !givesWayToAPlay(one, false));
  // A run this server ended gives way to a play the editor started since, and so does a played run the editor
  // numbers a later play. A run that ended elsewhere stays: the editor keeps reporting a game ended from outside.
  // A spawned run that finished on its own is output somebody is waiting to read.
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

/**
 * Best effort: the console of an editor-played run comes over the adapter alone, so a failure costs the output
 * rather than the answer. A session and not a socket, since a breakpoint is learned by the session asking.
 */
async function attachToThePlayedGame(server: GodotServer): Promise<void> {
  try {
    await dap(server).attach();
  } catch (error) {
    server.logDebug(`Picked up an editor-played run without its adapter: ${errorMessage(error)}`);
  }
}

/** Reconnected rather than left silent, since the gap is recorded and a silent run would print into nothing. */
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
    // The flag stays set: it marks a hole that reconnecting does not fill, so lines either side are not read as consecutive.
    going.log.append('stdout', '[gdharness] the debug adapter was reconnected here\n');
  } catch (error) {
    server.logDebug(`Could not reconnect the adapter for a playing run: ${errorMessage(error)}`);
  }
}

/** A run that is over, not announced, or of another project is nobody's answer here. */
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

/**
 * A bench that opens a worker after announcing leaves two fresh games, which freshness cannot split, so every
 * runtime call was refused with "pass pid". Asked once, since a tie is kept on the run.
 */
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

/** Several are told apart by the tree: the run's game has no other of them between it and the run, so workers are passed over. */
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

/**
 * Workers that load the runtime inherit the editor's mark and leave several announced games, so the tree tells
 * the game from its workers. Read once per set of announced games, since the tree takes seconds on a loaded machine.
 */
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

/** Asked only when there is something to decide between, since the tree lists every process on the machine. */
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

/** Without a runtime addon, a run under the Windows console wrapper is found by the command lines under the handle. */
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

/**
 * A worker has the game above it and a wrapper announces nothing, so with the Windows console build the engine is
 * found and its workers are not. For an editor-played run the editor's process stands in for the handle.
 */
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
  // The run's own process can have ended by now. The editor's has not, while it plays the run.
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

/** The record names the process and the file, so a run going is reported as running and one ended is answered in full. */
export async function adoptRecordedRuns(server: GodotServer): Promise<void> {
  const project = ourProject(server);
  if (project === null) {
    return;
  }
  // A restart can leave several runs beside one another, one note each. Held ones are told by transcript.
  for (const record of everyRunRecord()) {
    if (
      server.runs.some((held) => held.transcript === record.transcript) ||
      !(couldBeOurs(server, record.projectPath) || couldBeOurs(server, record.servedBy ?? '')) ||
      heldByAnotherServer(record) ||
      !alive(record.pid) ||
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
  // A run it started earlier and moved past is not the run, however new its note.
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
  // A pid that came back around belongs to something else, and taking it would report a finished bench as running.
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
        // Or a process that pid restarted itself into, which the keeper wrote in its place.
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
  // Without it nobody was waiting on the process, so the code is unknown rather than guessed.
  adopted.exitCode = record.exitCode ?? null;
  adopted.exitSignal = record.exitSignal ?? null;
  adopted.exitNotTold = record.exitNotTold === true;
  if (record.endedAt !== undefined) {
    adopted.endedAt = record.endedAt;
  }
  // Not settled for a game just gone with nothing recorded: its keeper writes the exit a moment later.
  const exitMayBeComing = !alive(record.pid) && !exited(adopted);
  if (!exitMayBeComing) {
    adopted.endedUnwatched = !exited(adopted);
  }
}

/** Kept under the run's own project, so a successor looking under its own found nothing. */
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
