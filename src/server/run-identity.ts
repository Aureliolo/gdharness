/** Which game belongs to this server, and which run an answer is about. */

import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { handedRunSlot } from '../engine-slots.js';
import type { GodotProcess } from '../godot-process.js';
import { isSameDirectory } from '../paths.js';
import {
  ancestorsIn,
  CONSOLE_WRAPPER,
  type CommandLineRead,
  descendantsIn,
  type ProcessTree,
  plainEngineOf,
  processTree,
  readCommandLine,
} from '../process-children.js';
import { everyRunRecord, type LatestRun, type RunRecord, writeLatestRunAsync } from '../run-record.js';
import {
  discoverRuntimes,
  RUNTIME_PROTOCOL,
  type RuntimeEndpoint,
  runtimesAnnounced,
  type UnspokenRuntime,
  whichHalfIsBehind,
} from '../runtime-client.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readNonEmptyString, readNumber } from '../tool-args.js';
import { editorHasAnotherThan } from './editor-connection.js';
import { noteBootOf } from './game-boot.js';
import { beganBy, stillRunning } from './run-facts.js';

/**
 * The announced game the boundary line [param line] names by its announcement, tied to [param
 * run] when it is one this run's own could be. For a run the usual tie left open, because two
 * games of the project announced since the play began: the line is the game saying which it is.
 */
export function announcedPidNamedBy(
  server: GodotServer,
  run: GodotProcess,
  line: string,
): number | undefined {
  const linePid = /runtime-(\d+)\.json$/.exec(line.trim())?.[1];
  if (linePid === undefined) {
    return undefined;
  }
  const before = run.announcedBefore ?? new Set<number>();
  const theOne = announcedOfTheRunsProject(server, run, runtimesAnnounced().running).find(
    (one) => one.pid === Number(linePid) && !before.has(one.pid) && isTheGameOf(server, run, one),
  );
  if (theOne !== undefined) {
    tie(server, run, theOne);
  }
  return run.announcedPid;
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
 * The announced games of [param run]'s project. A run started here names its project, which a
 * server started without one and with no editor connected has no other way of knowing. A run
 * that names none is judged by this server's, as everything else is.
 */
export function announcedOfTheRunsProject<T extends { project: { path: string } }>(
  server: GodotServer,
  run: GodotProcess,
  announced: readonly T[],
): T[] {
  const project = run.projectPath;
  if (project === null) {
    return allAnnouncedForOurProject(server, announced);
  }
  return announced.filter((one) => isSameDirectory(project, one.project.path));
}

export function allAnnouncedForOurProject<T extends { project: { path: string } }>(
  server: GodotServer,
  announced: readonly T[],
  project?: string,
): T[] {
  const status = server.godotBridge.getStatus();
  const mine = project ?? server.ownProject ?? (status.connected ? (status.projectPath ?? null) : null);
  if (mine === null) {
    return [];
  }
  return announced.filter((one) => isSameDirectory(mine, one.project.path));
}

/**
 * Whether a run left on disk belongs to the project this server serves.
 *
 * The note lives in the runtime directory, which is per machine rather than per project, so two
 * servers running beside each other share it. Answering about the other one's run would be the
 * worst kind of wrong answer: the right shape, about the wrong game, and nothing in it saying
 * so. Compared against the project this server was told to serve, then against the one the
 * editor on the bridge has open.
 *
 * With neither, the answer is no. Yes would rest on the reasoning that a server which cannot
 * name a project has nothing to compare against and the run is probably its own, which
 * reads "I do not know whose this is" as "it is mine", about a note whose whole purpose is to
 * let a server pick a run back up and end it. A regression suite, whose servers are started
 * with no project and no editor, adopted a bench belonging to another project on the same
 * machine and killed it before starting its own run: six times in fifty minutes, silently,
 * while its owner bisected their own code looking for the cause.
 *
 * A server that cannot say whose a run is answers "No game is running" about it, which is the
 * true answer to the question it can actually ask.
 */
export function couldBeOurs(server: GodotServer, project: string): boolean {
  const mine = ourProject(server);
  if (mine === null) {
    return false;
  }
  // A note from a version that did not record the project. It cannot be shown to be this
  // server's, and the reason to keep reading it is the same reason it is not killed by pid
  // alone: the cost of being wrong lands on somebody else.
  return isSameDirectory(mine, project);
}

/**
 * The project this server answers for: the one it was told to serve, or else the one the editor
 * on the bridge has open, or null when it can name neither.
 */
export function ourProject(server: GodotServer): string | null {
  const status = server.godotBridge.getStatus();
  return server.ownProject ?? (status.connected ? (status.projectPath ?? null) : null);
}

/** The run the editor plays for this server, when it holds one. */
export function playedRun(server: GodotServer): GodotProcess | null {
  return server.runs.findLast((one) => one.throughEditor) ?? null;
}

/** Whether [param run] is of [param project], which a run of no known project is of the editor's. */
export function isOfProject(server: GodotServer, run: GodotProcess, project: string): boolean {
  return run.projectPath === null
    ? !editorHasAnotherThan(server, project)
    : isSameDirectory(run.projectPath, project);
}

/**
 * Whether [param run] is of the place [param project] and [param savesIn] name: that project,
 * writing into the same folder for `user://`, which is the project's own when none is named.
 */
export function isOfPlace(
  server: GodotServer,
  run: GodotProcess,
  project: string,
  savesIn: string | undefined,
): boolean {
  const sameSaves =
    run.savesIn === undefined || savesIn === undefined
      ? run.savesIn === savesIn
      : isSameDirectory(run.savesIn, savesIn);
  return sameSaves && isOfProject(server, run, project);
}

/** The most runs that have ended that a server keeps for reading, the oldest going first. */
const ENDED_RUNS_KEPT = 16;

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

/** [param executable] and, when it is the console wrapper, the engine it starts. */
function engineNamesOf(executable: string): string[] {
  const plain = plainEngineOf(executable);
  return plain === executable ? [executable] : [executable, plain];
}

/** The refusal for a call whose pid or project names no run this server holds. */
export async function noRunToAnswer(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const pid = readNumber(args, 'pid');
  const asked = readNonEmptyString(args, 'projectPath');
  const another = await refusedForAnotherServersGame(
    server,
    pid !== undefined
      ? [pid]
      : everyRuntimeOfOurs(server, anotherProjectThanOurs(server, asked)).map((one) => one.pid),
  );
  if (another !== null) {
    return another;
  }
  if (pid !== undefined) {
    return server.createErrorResponse(`This server holds no run with pid ${pid}.`, [
      'editor_status lists the games running on the machine under runtimes, and this server holds under game.run or game.runs',
    ]);
  }
  return server.createErrorResponse(nothingOfOursIsRunning(server, readNonEmptyString(args, 'projectPath')));
}

/**
 * Whether [param pid]'s command line says it is [param run]'s project's engine run on that
 * project: `--path` resolving to the project, no editor flag, and an executable named as one of
 * [param engines] is, or as the engine Godot's Windows console wrapper starts, since
 * `X_console.exe` is a wrapper that runs `X.exe` beside it. The reading when it is, null when
 * it is not or the run names no project to compare.
 */
export function theProjectsEngine(
  run: GodotProcess,
  tree: ProcessTree,
  pid: number,
  engines: readonly number[],
): CommandLineRead | null {
  const project = run.projectPath;
  if (project === null) {
    return null;
  }
  const read = readCommandLine(tree.get(pid)?.command ?? '');
  if (
    read.executable === '' ||
    read.editor ||
    read.projectPath === null ||
    !isSameDirectory(read.projectPath, project)
  ) {
    return null;
  }
  const names = engines.flatMap((one) =>
    engineNamesOf(readCommandLine(tree.get(one)?.command ?? '').executable),
  );
  const sameName = (one: string, other: string): boolean =>
    one !== '' && (process.platform === 'win32' ? one.toLowerCase() === other.toLowerCase() : one === other);
  return names.some((name) => sameName(name, read.executable)) ? read : null;
}

/**
 * The process doing [param run]'s work when that is not the process the run holds and nothing
 * announced it, found by command line: under the handle, or under the editor for a run it
 * plays, the project's engine with no such engine between the two. A worker has the game above
 * it, and the wrapper and the editor are not the game: the wrapper by its name, the editor by
 * its flag. Not asked when the handle is the game itself, which is the ordinary engine, since
 * then its one worker would be the only candidate.
 */
export function gameByCommandLineIn(
  server: GodotServer,
  run: GodotProcess,
  tree: ProcessTree,
): number | undefined {
  const root = run.pid ?? (run.throughEditor ? server.godotBridge.getStatus().editorPid : undefined);
  if (root === undefined || run.projectPath === null) {
    return undefined;
  }
  const rootRead = readCommandLine(tree.get(root)?.command ?? '');
  const rootIsTheGame =
    !rootRead.editor &&
    !CONSOLE_WRAPPER.test(rootRead.executable) &&
    rootRead.projectPath !== null &&
    isSameDirectory(rootRead.projectPath, run.projectPath);
  if (rootIsTheGame) {
    return undefined;
  }
  const isEngine = (pid: number): boolean => theProjectsEngine(run, tree, pid, [root]) !== null;
  const outermostEngines = descendantsIn(tree, root, root === run.pid ? beganBy(run) : undefined).filter(
    (pid) => isEngine(pid) && !ancestorsIn(tree, pid, root).some((one) => one !== root && isEngine(one)),
  );
  return outermostEngines.length === 1 ? outermostEngines[0] : undefined;
}

/**
 * The refusal for a stop or a wait whose `projectPath` names a project other than the run's, or
 * null when it names none or the same one.
 *
 * Taken rather than refused outright, since a call copied from the start carries it and the start
 * requires it: refusing it failed a stop that would have done exactly what was meant. Checked
 * rather than ignored, because the one thing it can say is which project's run is meant, and a
 * stop that ended another project's run while being told this one was the worse answer.
 */
export function anotherProjectsRun(
  server: GodotServer,
  runsProject: string | null,
  args: OperationParams,
  act: string,
): ToolResponse | null {
  const project = readNonEmptyString(args, 'projectPath');
  if (project === undefined || runsProject === null || isSameDirectory(runsProject, project)) {
    return null;
  }
  return server.createErrorResponse(
    `The run this server holds is of ${runsProject}, not ${project}, so nothing was ${act}. A run of ${project} is held by the server that started it, in that project's own session.`,
  );
}

/**
 * Whether the run [param record] notes is another server's: the process that started it is still
 * running. A server answers only for the games it started, and for those of a server that has
 * gone, which the next server of the folder takes over. A note with no server process is read as
 * one whose server has gone.
 */
export function heldByAnotherServer(record: RunRecord): boolean {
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
 * What to say when this server has no run to answer about.
 *
 * "No game is running" is two situations now that a server only claims what it can show is its
 * own: nothing is running anywhere, and something is running that belongs to somebody else.
 * They call for different things, and a caller who has just started a game and is being told
 * nothing is running needs the second one spelled out rather than left to be inferred from a
 * sentence that is true about this server and false about the machine.
 */
function nothingOfOursIsRunning(server: GodotServer, aboutProject?: string): string {
  const status = server.godotBridge.getStatus();
  // A call naming another project than this server's is about that project's games. The editor
  // plays only its own, so its game is no answer to the call.
  const about = anotherProjectThanOurs(server, aboutProject);
  // The third situation, and the one this used to answer as either of the others. A game the
  // editor is playing is reached by asking the editor, so while no editor is connected there is
  // nothing to ask and a run that is alive on screen is invisible here. That window is ordinary:
  // a reconnect replaces this process and the addon takes up to half a minute to dial back in,
  // and a played game now outlives that, so being told "no game is running" about one somebody
  // is watching is a thing that happens rather than a thing that might. Said first, because it
  // is the only one of the three a caller can act on by waiting.
  const noEditor = !status.connected
    ? ' No editor is connected, so a game the editor is playing cannot be seen from here at all:' +
      ' editor_status says whether one is on its way, and a run of yours that is still up is' +
      ' reachable again once it is.'
    : '';
  // A game this server did not start that has announced its runtime: neither of the two sources
  // above can see it, and the runtime directory can. Asked before anything else is said, because
  // the sentence this used to reach for tells the caller to start a game.
  //
  // What a start then does depends on who is holding the game, and this branch is reached when
  // nothing here is: a run the editor is playing would have been picked up above. So the start is
  // spawned, and a spawned start is a second process. Measured, with a runtime announced for this
  // project and no editor: `started: true` with a new pid, the announced game still running, and
  // nothing ended. The reading that a start replaces the game that is playing came from a game
  // the editor was playing, which is the one case this branch cannot be about.
  // A stop naming no project looks for the pid among the editor's project's games.
  const withProject = about === undefined ? '' : ` and projectPath ${about}`;
  const live = aRuntimeOfOursIsAnswering(server, about);
  if (live !== null) {
    return (
      `A game is running for ${live.project.path} and has announced its runtime on port ${live.port}, pid ${live.pid},` +
      ' but this server did not start it and cannot reach it through the editor, so editor_run and' +
      ` editor_output have nothing to answer about. The runtime_* tools reach it now, and editor_run stop with pid ${live.pid}${withProject} ends it.` +
      ' A run started here is a separate process rather than a replacement, so starting one leaves' +
      ' this game running as well.'
    );
  }
  // The same game, announced in a protocol this server cannot speak. The sweep above drops those,
  // so nothing here could see it and the sentence below would tell the caller to start one, which
  // replaces the game that is playing. The state is an upgrade that moves the runtime protocol:
  // installing replaces the addon on disk the moment a pin moves, while a server already spawned
  // stays the version it was, so a game started in between announces something this server will
  // not read. Only that kind of upgrade, which is the minority. Measured downstream across
  // 0.13.31 to 0.13.35, where the protocol did not move and the game stayed reachable throughout.
  //
  // Without offering the runtime_* tools, because this server cannot reach it either. What it can
  // say is that the game is there and which half is behind.
  //
  // Not that starting another would end it, which is what the branch above says about a game the
  // editor is playing and is false here. A start this server spawns is a separate process:
  // measured, with a game announcing a protocol ahead of the server, and `editor_run start`
  // answered `started: true` with a new pid while the announced game went on running, unmentioned
  // and unreachable. The two branches look alike and the game underneath them is not the same one.
  const unreadable = aRuntimeOfOursIsTooFarOff(server, about);
  if (unreadable !== null) {
    const behind = whichHalfIsBehind([unreadable]);
    return (
      `A game is running for ${unreadable.project.path}, pid ${unreadable.pid}, announced in protocol` +
      ` ${unreadable.protocol}. This server speaks ${RUNTIME_PROTOCOL}, so ${behind}.` +
      ` Until then the runtime_* tools cannot reach it, and editor_run stop with pid ${unreadable.pid}${withProject} ends it.` +
      ' A run started here is a separate process rather than a replacement, so starting one leaves' +
      ' this game running as well.'
    );
  }
  const mine = ourProject(server);
  const record =
    everyRunRecord().find((one) => mine === null || !isSameDirectory(one.projectPath, mine)) ?? null;
  if (record === null) {
    // A caller looks here for a check's lines, and "No game is running" alone sent it looking for a
    // run that never existed.
    const checkedAt = server.checks.lastCheckAt;
    const checked =
      checkedAt === null
        ? ''
        : ` The editor_run check ${Math.round((Date.now() - checkedAt) / 1000)}s ago kept no run: its answer held what the game printed, under entries and printed.`;
    return `No game is running.${checked}${noEditor} Start one with editor_run.`;
  }
  const ours =
    mine === null
      ? 'this server was started without GDHARNESS_PROJECT and has no editor connected, so it cannot say whose that run is'
      : `this server serves ${mine}`;
  return `No game of this server's is running.${noEditor} A run started from ${record.projectPath} is recorded on this machine, and ${ours}, so it is not this server's to answer for or to end. Start one with editor_run.`;
}

/**
 * An announced runtime for the project this server serves, or null.
 *
 * Only for this project, and only when this server can say which project that is. The containment
 * this sits beside exists because a server that adopts whatever it finds in a shared runtime
 * directory killed another project's bench six times in fifty minutes, so widening it to any
 * announcement would undo that: this reports rather than acts, and still declines to speak for a
 * run it cannot show is its own.
 */
function aRuntimeOfOursIsAnswering(server: GodotServer, project?: string): RuntimeEndpoint | null {
  return announcedForOurProject(server, discoverRuntimes(), project);
}

/**
 * An announced runtime for this project that this server was not built to read.
 *
 * Kept apart from the one above because what can be said about it is different: there is a game
 * and no way to reach it, so the answer names it and which half is behind rather than offering
 * tools that would not work.
 */
function aRuntimeOfOursIsTooFarOff(server: GodotServer, project?: string): UnspokenRuntime | null {
  return announcedForOurProject(server, runtimesAnnounced().unspoken, project);
}

/**
 * Whichever of the announced games is this server's own project, or [param project] when it is
 * given, out of any of the lists.
 */
function announcedForOurProject<T extends { project: { path: string } }>(
  server: GodotServer,
  announced: readonly T[],
  project?: string,
): T | null {
  return allAnnouncedForOurProject(server, announced, project)[0] ?? null;
}

/**
 * Every game announced for this project, whether or not this server speaks its protocol.
 *
 * Both lists, because what makes a game something a start leaves behind is that it is running and
 * not this server's, and being readable has nothing to do with it.
 */
export function everyRuntimeOfOurs(
  server: GodotServer,
  project?: string,
): { pid: number; protocol: number | null }[] {
  const announced = runtimesAnnounced();
  return [
    ...allAnnouncedForOurProject(server, announced.running, project).map((one) => ({
      pid: one.pid,
      protocol: null,
    })),
    ...allAnnouncedForOurProject(server, announced.unspoken, project).map((one) => ({
      pid: one.pid,
      protocol: one.protocol,
    })),
  ];
}
