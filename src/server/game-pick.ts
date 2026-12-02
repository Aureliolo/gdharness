/** Choosing which held run a call means and saying when there is none. */

import type { ToolResponse } from '../answer-json.js';
import { MAIN_SCENE } from '../boot-note.js';
import type { GodotProcess } from '../godot-process.js';
import type { GodotServer } from '../server.js';
import { adoptRecordedRuns } from './game-adopt.js';
import { type RunCall, type RunPick, stillRunning } from './run-facts.js';
import { announcedPidOf, isOfProject } from './run-identity.js';

/** When the last editor_run check answered. */
export class CheckState {
  // When this server last answered an editor_run check, whose run is kept nowhere afterwards.
  lastCheckAt: number | null = null;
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

/** Whether [param pid] is the process of [param run], or the one its game announced as. */
export function isTheProcessOf(server: GodotServer, run: GodotProcess, pid: number | undefined): boolean {
  return pid !== undefined && (run.pid === pid || announcedPidOf(server, run) === pid);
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
