/** Picking up the game the editor plays and the runs another server recorded. */

import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { editorHelperOutputSize } from '../editor-log.js';
import { handedRunSlot } from '../engine-slots.js';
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
  writeLatestRunAsync,
} from '../run-record.js';
import { type RuntimeEndpoint, runtimesAnnounced } from '../runtime-client.js';
import type { GodotServer } from '../server.js';
import { drainErrorReport } from './editor-play.js';
import { editorPlayingState } from './editor-status.js';
import { announcedOfTheRunsProject, couldBeOurs, ourProject, playedRun } from './game-pick.js';
import { drainTranscript } from './game-spawn.js';
import { editorHasAnotherThan, holdRun, noteBootOf } from './game-start.js';
import { dap } from './language-servers.js';
import { gameByCommandLineIn } from './project-stop.js';
import { beganBy, exited, playedSince, stillRunning } from './run-facts.js';

/**
 * Whether one of [param games] stands between [param pid] and [param root] in [param tree], the
 * two ends excluded.
 */
function gameBetween(tree: ProcessTree, pid: number, root: number, games: ReadonlySet<number>): boolean {
  return ancestorsIn(tree, pid, root).some((one) => one !== root && games.has(one));
}

/**
 * An editor-played run picked up for [param project], reading from [param note]'s transcript when
 * the play left one. Its box verdict is read from the editor's helper output as it stands now, so a
 * box an earlier game was ended on is never this game's.
 */
export function editorPickedUpRun(
  project: string | null,
  note: ReturnType<typeof readEditorRunNote>,
  play: EditorPlay | null,
): GodotProcess {
  return {
    pid: null,
    log: new GameLog(),
    // The file the answer reads back from, which every path that reports on a run drains before
    // it answers. What is picked up here is where to read, not the reading.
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

/** How often an editor-played run's report is read into its transcript between prints. */
const CONSOLE_WATCH_MS = 250;

/**
 * Keeps an editor-played run's transcript up with its report while the run is the one held.
 *
 * The adapter's lines are written as they arrive, and a drain follows each one, but an error with
 * no print after it, or anything once the adapter has gone, would otherwise reach the file only
 * when somebody asked, and a transcript being watched is exactly one nobody is asking about.
 */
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
  // Never a reason on its own for the process to stay up.
  watch.unref();
  server.consoleWatch = watch;
}

/**
 * The run the connected editor is playing, picked back up after a reconnect.
 *
 * A reconnect leaves this server with no memory of anything, and the note on disk is written only
 * by runs this server spawns, so an editor-played run leaves none. What was adopted instead was
 * the last spawned run of the same project, and the answer then described that one: a different
 * scene, its own pid, its own transcript, forty rows of its output, and every number in it
 * plausible. A bench's output is a table somebody attributes to the change they just made, so
 * reading another run's rows as your own is a confident wrong measurement with nothing in the
 * payload to contradict it. Two fields did flip, `through` and `pid`, and they are exactly the
 * two a caller reads past when the shape is what they asked for.
 *
 * So the editor is asked first. It is on the bridge, it is holding the run, and it answers what
 * is playing right now, which beats a note about what was started once. Asked before every answer
 * about a run rather than at connect time, because the editor may be given a game to play by
 * somebody who is not this server at all.
 *
 * What it printed before the reconnect is gone: the adapter buffer went with the old server. The
 * answer says so rather than presenting a short log as the whole run.
 *
 * [param aboutProject] is the project the call is about, when it names one. An editor that has
 * another project open plays only that one, so its play is nothing the call can be about, and
 * taking it up would put it where a run of the named project belongs, or end a run held here.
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
  // The file the server that started this play was writing, when it left one. Only when it names
  // this editor's project: these directories are shared by every server on the machine, and a
  // note from another project's run would put its output under this one's heading, which is the
  // fault this whole method exists to end.
  const project = server.godotBridge.getStatus().projectPath ?? null;
  // And only when it is about the play in progress: the note stays after its play, and one from an
  // earlier play gave this one that play's console and start time. A note that cannot say which
  // play it is about is not used, since nothing then separates it from any other.
  const note = noteOfThePlay(project, playing.play);
  // No `announcedBefore`: a picked-up run saw nothing announced, so `announcedPidOf` ties it to
  // the one game announced for this project, and the run is asked of the operating system the
  // way the run that started it was. Without a number `running` stayed true after the game had
  // quit for as long as the record lasted, beside a status call taking the editor's word that
  // nothing was playing.
  holdRun(server, editorPickedUpRun(project, note, playing.play));
  watchThePlayedConsole(server);
}

/**
 * Whether the runs held here stand against taking up what the editor plays, with the editor's
 * answer about its play when it was asked.
 */
async function heldRunsAgainstThePlay(server: GodotServer): Promise<{
  stands: boolean;
  asked: Awaited<ReturnType<typeof editorPlayingState>>;
}> {
  // The editor plays one game, so at most one held run is its play. A spawned run going beside it
  // is not the editor's to replace, and is not replaced.
  const going = server.runs.findLast((one) => one.throughEditor) ?? null;
  const spawnedGoing = server.runs.some((one) => !one.throughEditor && !givesWayToAPlay(one, false));
  // A run this server ended gives way to a play the editor has started since, which is the current
  // run: the editor was told to stop, so its "playing" is a new play. So does a played run the
  // editor numbers a later play than, whoever ended it. Otherwise a run that ended somewhere else
  // stays: the editor goes on reporting a game whose process was ended from outside, so for a
  // played run with no number "playing" can be the same play, still being reported. A spawned
  // run that finished on its own is output somebody is waiting to read, which a scene played in
  // the editor meanwhile is not.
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

/** The note an earlier server left of the editor's play of [param project], when it is of [param play]. */
function noteOfThePlay(
  project: string | null,
  play: EditorPlay | null,
): ReturnType<typeof readEditorRunNote> {
  const recorded = project === null ? null : readEditorRunNote(project);
  return recorded !== null && noteIsAbout(recorded, play) ? recorded : null;
}

/** Whether [param going] is a run that a play the editor has started since replaces. */
function givesWayToAPlay(going: GodotProcess, superseded: boolean): boolean {
  return superseded || (!stillRunning(going) && typeof going.endedHere === 'string');
}

/**
 * Attaches the debug adapter to the game the editor plays.
 *
 * Best effort: the console of an editor-played run comes over the adapter and nothing else, so
 * a failure here costs the output rather than the answer, and the answer says which run it is
 * about either way. A session and not only a socket, because whether the run is held at a
 * breakpoint is learned by the session asking, and a picked-up run is exactly the one whose
 * stop was reported to a server that is gone: with a socket alone, editor_output said running
 * about a game sitting on a breakpoint until something else happened to attach.
 */
async function attachToThePlayedGame(server: GodotServer): Promise<void> {
  try {
    await dap(server).attach();
  } catch (error) {
    server.logDebug(`Picked up an editor-played run without its adapter: ${errorMessage(error)}`);
  }
}

/**
 * An editor-played run whose adapter has gone, with the editor still playing it, reconnected to
 * its adapter. [param askedPlaying] is what the editor already said, when it was asked.
 *
 * Reconnected rather than left silent: the gap is already recorded and cannot be filled, and the
 * alternative to trying is a run that prints for another hour into nothing.
 */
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
    // The flag stays set. It says the log has a hole in it, which reconnecting does not
    // fill: whatever was printed while nobody was holding the console is gone for good, and
    // a caller reading the lines either side of this marker would otherwise read them as
    // consecutive.
    going.log.append('stdout', '[gdharness] the debug adapter was reconnected here\n');
  } catch (error) {
    server.logDebug(`Could not reconnect the adapter for a playing run: ${errorMessage(error)}`);
  }
}

/**
 * The process the game of a run announced itself as, tied to the run when it has not been yet.
 *
 * A game that announces inside the start's wait is tied there. One that announces after it, a
 * project that boots for longer than the budget, was never tied at all: a played run went on
 * being judged from the editor's word alone and answered cpu with "nothing here has its process
 * id" while the same call listed the game under runtimes. Tied here to the process the run
 * holds when that is what announced, which is certain, and otherwise to the one game of this
 * project the start did not see announced before it played, and for a picked-up run, which saw
 * nothing, to the one game announced at all.
 *
 * One and not the first of several: a bench opens many workers from one project, and a run tied
 * to the wrong worker is reported over the moment that worker finishes.
 *
 * A game that says which editor played it is told apart from one that does not, or that names
 * another editor: the editor addon marks its environment with its process id and the runtime
 * announces what the game inherited, so a game of the same project that another server started
 * beside the editor's is not the one, however fresh its announcement. The mark reaches whatever
 * the game starts for itself too, so a bench and its workers all carry it and the count still
 * decides between them. Games from a runtime addon that announces no editor are judged by
 * freshness alone, as before.
 */
export function announcedPidOf(
  server: GodotServer,
  run: GodotProcess,
  announced?: readonly RuntimeEndpoint[],
): number | undefined {
  if (run.announcedPid !== undefined) {
    return run.announcedPid;
  }
  // The caller's sweep when it has one: a status call asks this once per announced game, and a
  // bench with thirty workers announced would otherwise read the directory thirty times over.
  const ours = announcedOfTheRunsProject(server, run, announced ?? runtimesAnnounced().running);
  const own = ours.find((one) => one.pid === run.pid);
  if (own !== undefined) {
    tie(server, run, own);
    return run.announcedPid;
  }
  const before = run.announcedBefore ?? new Set<number>();
  const candidates = ours.filter((one) => !before.has(one.pid) && isTheGameOf(server, run, one));
  const theOne = candidates.length === 1 ? candidates[0] : undefined;
  if (theOne !== undefined) {
    tie(server, run, theOne);
  }
  return run.announcedPid;
}

/**
 * The announced process of the run this server holds, when it is among [param running] and the
 * run is of [param projectPath] when one is named: the game a runtime call means when it names
 * none. A run that is over, or whose game is not announced, or of another project, is nobody's
 * answer here, and the call is judged as it was without this.
 */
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
 * `ownGameAmong` for the run that nothing else could tie, asked of the process tree.
 *
 * A bench that announces after the start's wait and opens a worker before anything asks is two
 * games of the project, both fresh, and freshness cannot pick between them: every runtime call
 * from the session that started the bench was refused with "pass pid" from then on. The tree
 * can, which costs an ask of the operating system, so it is asked here, where the answer is
 * needed, and once, since a tie is kept on the run. Nothing to ask when the run has been tied
 * already, which is `ownGameAmong` having judged the tie and found the game gone or elsewhere.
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

/**
 * Which of the games that announced at once is [param run]'s, or null when none can be told.
 *
 * One is the run's by being the only one. Several are told apart by the process tree, where the
 * run's game is the one with no other of them between it and the run, which is how a worker the
 * game started is passed over.
 */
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
 * Ties a played run to its game through the process tree, so the report its errors are in is read.
 *
 * Its report is found by the game it is tied to, and the announcements alone tie only when one
 * game of the project could be the run's. A played game whose workers load the runtime leaves
 * several, since they inherit the editor's mark from its environment, and the run went on with
 * its errors unread. The tree tells the game from its workers, which have it between them and the editor.
 * Read once for each set of announced games, since the tree lists every process on the machine
 * and takes seconds to read on a loaded one.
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

/**
 * `announcedPidOf` continued through the process tree: the run's own game when nothing else
 * could tie it, at the cost of asking the operating system for the tree, which lists every process
 * on the machine. Asked only when there is something to decide between, and the tie sticks.
 */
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

/**
 * The process doing [param run]'s work, announced or not: the announced game, tied through the
 * tree where it has to be, and otherwise the engine the command lines name under the handle,
 * which is what a run under the Windows console wrapper with no runtime addon has. Undefined
 * when it is the handle itself or nothing says. Kept on the run once found.
 */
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
 * The game of [param run] found in [param tree], and tied to the run when found.
 *
 * The announced process under the run's own with no announced process between the two: a
 * worker has the game above it and a wrapper announces nothing, so with the Windows console
 * build, whose handle is a wrapper that starts the engine as its child, the engine is found and
 * its workers are not. For a run the editor plays, whose game the editor started, the editor's
 * process stands in for the handle. The handle itself when it is announced, which is the
 * ordinary engine. One and not the first of several, as everywhere a tie is made.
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

/**
 * Ties [param run] to the game that announced as [param endpoint], and notes the boot for the
 * next start of the project. The one place a tie is made, so a run tied by the wait, by a
 * status call after it or through the process tree is noted the same way: the headless starts
 * downstream are tied by the second, and a note written by the first alone left them waiting
 * the usual budget on every start.
 */
export function tie(server: GodotServer, run: GodotProcess, endpoint: RuntimeEndpoint): void {
  run.announcedPid = endpoint.pid;
  noteBootOf(server, run, endpoint);
  handedRunSlot(run, endpoint.pid);
}

/**
 * Whether an announced game could be one the connected editor played.
 *
 * A game is the editor's when it names this one: every runtime of this protocol announces the
 * editor that played it, so a game announcing none was started by something other than the
 * editor. Everything passes when this server does not know which editor it has.
 */
function playedByOurEditor(server: GodotServer, endpoint: RuntimeEndpoint): boolean {
  const editor = server.godotBridge.getStatus().editorPid;
  return editor === undefined || endpoint.editorPid === editor;
}

/**
 * Whether an announced game could be [param run]'s own: the editor's, for a run the editor
 * plays, and for a run started here one that names no editor, since a game this server spawned
 * inherited no editor to name and one that names the connected editor is that editor's game.
 * No run at all is nothing's game.
 */
export function isTheGameOf(
  server: GodotServer,
  run: GodotProcess | null,
  endpoint: RuntimeEndpoint,
): boolean {
  if (run === null) {
    return false;
  }
  if (run.throughEditor) {
    return playedByOurEditor(server, endpoint);
  }
  const editor = server.godotBridge.getStatus().editorPid;
  return endpoint.editorPid === undefined || endpoint.editorPid !== editor;
}

/**
 * The run some earlier server started, picked back up.
 *
 * What was lost in a reconnect is recovered here: the record names the process and the file, so
 * a run still going goes on being reported as running and one that ended is answered with
 * everything it printed. Both beat "No game is running", which was the answer to either.
 */
export async function adoptRecordedRuns(server: GodotServer): Promise<void> {
  const project = ourProject(server);
  if (project === null) {
    return;
  }
  // Every run of ours still going and not held yet, since a restart can leave several beside one
  // another, one note each. Held ones are told by their transcript, which is one per run.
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

/** The run that ended last, picked up from its note when this server holds nothing at all. */
async function adoptTheLastEndedRun(server: GodotServer, project: string): Promise<void> {
  const found = [readRunRecord(project), startedForUs(project)];
  // The run a server of this project started last, when one said: a run it started earlier and
  // moved past is not the run, however recently its note was the newest left.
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
  // Alive, and still the run this record describes. The second half is asked once, here, where
  // a run is picked up: a pid that came back around belongs to something else, and taking it
  // for the run would report a finished bench as running and offer its number to be killed.
  if (!alive(record.pid) || !(await couldStillBeTheRecordedRun(record))) {
    settleAnEndedAdoption(adopted, record);
  }
  holdRun(server, adopted);
}

/**
 * Whether the run [param record] notes is another server's: the process that started it is still
 * running. A server answers only for the games it started, and for those of a server that has
 * gone, which the next server of the folder takes over. A note with no server process is read as
 * one whose server has gone.
 */
function heldByAnotherServer(record: RunRecord): boolean {
  const { serverPid } = record;
  return serverPid !== undefined && serverPid !== process.pid && alive(serverPid);
}

/**
 * Whether [param record] notes a game another live server is running now. A note keeps the pid of
 * a game that ended while its server lives on, and Windows hands that number to a later game, so
 * the note of a game that ended names nothing.
 */
export function anotherServersGameGoing(record: RunRecord): boolean {
  return heldByAnotherServer(record) && record.endedAt === undefined && alive(record.pid);
}

/**
 * The note of a game another live server started, among the games going with one of [param pids]
 * as their process or as a process under it, or null. A worker a game opened is under its run's
 * process, so the process tree is read once and only when such a server has a game going.
 */
async function recordOfAnotherServersGame(pids: readonly number[]): Promise<RunRecord | null> {
  if (pids.length === 0) {
    return null;
  }
  const going = everyRunRecord().filter((one) => anotherServersGameGoing(one));
  if (going.length === 0) {
    return null;
  }
  const direct = going.find((one) =>
    pids.some((pid) => pid === one.pid || (one.restartedFrom ?? []).some((before) => before.pid === pid)),
  );
  if (direct !== undefined) {
    return direct;
  }
  const tree = await processTree();
  if (tree === undefined) {
    return null;
  }
  return going.find((one) => pids.some((pid) => ancestorsIn(tree, pid, one.pid).includes(one.pid))) ?? null;
}

/**
 * The refusal for a call that names or needs a game another live server started, or null when
 * none of [param pids] is one. It names the folder whose server holds the game and where the call
 * works.
 */
export async function refusedForAnotherServersGame(
  server: GodotServer,
  pids: readonly number[],
): Promise<ToolResponse | null> {
  const record = await recordOfAnotherServersGame(pids);
  return record === null ? null : anotherServersGameRefusal(server, record, false);
}

/**
 * The refusal naming the folder whose server runs the game [param record] notes. A start would
 * replace that game's note, so it is told to use a folder or `savesIn` of its own instead.
 */
export function anotherServersGameRefusal(
  server: GodotServer,
  record: RunRecord,
  starting: boolean,
): ToolResponse {
  const folder = record.servedBy ?? record.projectPath;
  const held = `The game with pid ${record.pid} was started by the server of ${folder}, which is running`;
  if (starting) {
    return server.createErrorResponse(
      `${held}, and it holds this project folder and its user:// folder, so nothing was started: a server answers only for the games it started. Start in the session serving ${folder}, or from a worktree of its own with its own server.`,
      [
        `Start in the session serving ${folder}`,
        'A worktree is its own project folder, served by its own server',
      ],
    );
  }
  return server.createErrorResponse(
    `${held}, so nothing was done to it: a server answers only for the games it started. Make this call in the session serving ${folder}.`,
    [`Make the call in the session serving ${folder}`],
  );
}

/**
 * The record of the run among [param found] that [param latest] says this project's servers
 * started last, or the newest of them when none said.
 */
function recordOfTheRun(found: (RunRecord | null)[], latest: LatestRun | null): RunRecord | null {
  if (latest === null) {
    // The newer of the two, since each is left behind once its run is over.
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

/** The run [param record] describes, as this server holds a run picked up from a note. */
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

/** Records on [param adopted] how the run [param record] describes ended, for one no longer going. */
function settleAnEndedAdoption(adopted: GodotProcess, record: RunRecord): void {
  adopted.log.finish();
  // The code the server that started it wrote down, when there was one to write. Without it
  // nobody was waiting on the process and what it exited with is nowhere, which is said as
  // unknown rather than guessed at.
  adopted.exitCode = record.exitCode ?? null;
  adopted.exitSignal = record.exitSignal ?? null;
  adopted.exitNotTold = record.exitNotTold === true;
  if (record.endedAt !== undefined) {
    adopted.endedAt = record.endedAt;
  }
  // Not settled for a game just gone with nothing recorded yet: its keeper writes the exit a
  // moment after the game ends, and settled here the run read as ended with no code while the
  // code was being written. The wait every answer makes for that write has it instead. A pid
  // now held by something else stays settled, since that game ended well before.
  const exitMayBeComing = !alive(record.pid) && !exited(adopted);
  if (!exitMayBeComing) {
    adopted.endedUnwatched = !exited(adopted);
  }
}

/**
 * The project this server serves, for the note of a run it starts, or nothing when it names none.
 */
export function servedBy(server: GodotServer): { servedBy?: string } {
  const mine = ourProject(server);
  return mine === null ? {} : { servedBy: mine };
}

/** Writes down [param latest] as the run this project's servers started last. See `LatestRun`. */
export async function noteTheLatestRun(server: GodotServer, latest: LatestRun): Promise<void> {
  const mine = ourProject(server);
  if (mine !== null) {
    await writeLatestRunAsync(mine, latest);
  }
}

/**
 * The newest run left on disk of another project that a server serving [param project] started,
 * or null. Kept under the run's own project, so a successor looking under its own found nothing.
 */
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
