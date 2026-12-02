/** Choosing which held run a call means and saying when there is none. */

import type { ToolResponse } from '../answer-json.js';
import { MAIN_SCENE } from '../boot-note.js';
import type { GodotProcess } from '../godot-process.js';
import { isSameDirectory } from '../paths.js';
import { everyRunRecord } from '../run-record.js';
import {
  discoverRuntimes,
  RUNTIME_PROTOCOL,
  type RuntimeEndpoint,
  runtimesAnnounced,
  type UnspokenRuntime,
  whichHalfIsBehind,
} from '../runtime-client.js';
import type { GodotServer } from '../server.js';
import { adoptRecordedRuns, announcedPidOf } from './game-adopt.js';
import { anotherProjectThanOurs, editorHasAnotherThan } from './game-start.js';
import { type RunCall, type RunPick, stillRunning } from './run-facts.js';

/** The state of this job on one server, made the first time it is asked for. */
class CheckState {
  // When this server last answered an editor_run check, whose run is kept nowhere afterwards.
  lastCheckAt: number | null = null;
}

const checkStateStates = new WeakMap<GodotServer, CheckState>();

export function checkState(server: GodotServer): CheckState {
  let state = checkStateStates.get(server);
  if (state === undefined) {
    state = new CheckState();
    checkStateStates.set(server, state);
  }
  return state;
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
export function nothingOfOursIsRunning(server: GodotServer, aboutProject?: string): string {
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
    const checkedAt = checkState(server).lastCheckAt;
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

/**
 * Whichever run this server should answer about: the one it is holding, or one left on disk.
 *
 * Asked before every answer about a run, because a reconnect is invisible from here: this
 * server has no memory of having started anything, and the only sign that something is running
 * is the record the server before it left.
 */
export async function currentRun(server: GodotServer, call: RunCall = {}): Promise<RunPick> {
  await adoptRecordedRuns(server);
  return pickRun(server, call);
}

/**
 * The run a call means, and the one place that reads the runs held for a call.
 *
 * The run whose process the call names by pid, else the only run going, else a refusal that lists
 * each run going and says to name one. A call naming a project means the runs of that folder when
 * this server holds any, so it picks one where only one of them goes. With no run going, the
 * newest run held is meant, which is how a run that has quit is still read.
 */
export function pickRun(server: GodotServer, call: RunCall = {}): RunPick {
  if (call.pid !== undefined) {
    return { run: server.runs.findLast((one) => isTheProcessOf(server, one, call.pid)) ?? null };
  }
  const asked = call.projectPath;
  const ofProject = asked === undefined ? [] : server.runs.filter((one) => isOfProject(server, one, asked));
  const pool = ofProject.length > 0 ? ofProject : server.runs;
  const going = pool.filter((one) => stillRunning(one));
  if (going.length > 1) {
    return { refusal: severalRunsGoing(server, going) };
  }
  return { run: going[0] ?? pool.at(-1) ?? null };
}

/** The run the editor plays for this server, when it holds one. */
export function playedRun(server: GodotServer): GodotProcess | null {
  return server.runs.findLast((one) => one.throughEditor) ?? null;
}

/** Whether [param pid] is the process of [param run], or the one its game announced as. */
export function isTheProcessOf(server: GodotServer, run: GodotProcess, pid: number | undefined): boolean {
  return pid !== undefined && (run.pid === pid || announcedPidOf(server, run) === pid);
}

/** Whether [param run] is of [param project], which a run of no known project is of the editor's. */
function isOfProject(server: GodotServer, run: GodotProcess, project: string): boolean {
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

/** The refusal for a call that names no run while [param going] are running: each is listed. */
function severalRunsGoing(server: GodotServer, going: readonly GodotProcess[]): ToolResponse {
  const listed = going.map((one) => runInWords(server, one));
  return server.createErrorResponse(
    `${going.length} runs of this server are going: ${listed.join('; ')}. Name one with pid.`,
    ['Pass pid, the number of the run to answer about', 'editor_status lists them under game.runs'],
  );
}

/** [param run] as a sentence names it: its process, project and scene. */
function runInWords(server: GodotServer, run: GodotProcess): string {
  const pid = run.pid ?? announcedPidOf(server, run);
  const scene =
    run.bootScene === undefined
      ? 'scene not recorded'
      : run.bootScene === MAIN_SCENE
        ? 'the main scene'
        : `res://${run.bootScene}`;
  const project = run.projectPath ?? server.godotBridge.getStatus().projectPath ?? 'no project recorded';
  const saves = run.savesIn === undefined ? '' : `, user:// in ${run.savesIn}`;
  return `${run.throughEditor ? 'the game the editor plays' : `pid ${pid ?? 'unknown'}`} (${project}, ${scene}${saves})`;
}
