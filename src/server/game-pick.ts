/** Choosing which held run a call means and saying when there is none. */

import type { ToolResponse } from '../answer-json.js';
import { MAIN_SCENE } from '../boot-note.js';
import type { GodotProcess } from '../godot-process.js';
import type { GodotServer } from '../server.js';
import { adoptRecordedRuns } from './game-adopt.js';
import { type RunCall, type RunPick, stillRunning } from './run-facts.js';
import { announcedPidOf, isOfProject } from './run-identity.js';

export class CheckState {
  lastCheckAt: number | null = null;
}

/**
 * Asked before every answer about a run, since a reconnect is invisible from here and the only
 * sign of a run is the record the previous server left.
 */
export async function currentRun(server: GodotServer, call: RunCall = {}): Promise<RunPick> {
  await adoptRecordedRuns(server);
  return pickRun(server, call);
}

/**
 * The run whose process the call names by pid, else the only run going, else a refusal listing them.
 * A call naming a project picks among that folder's runs. With none going, the newest held is meant.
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

export function isTheProcessOf(server: GodotServer, run: GodotProcess, pid: number | undefined): boolean {
  return pid !== undefined && (run.pid === pid || announcedPidOf(server, run) === pid);
}

function severalRunsGoing(server: GodotServer, going: readonly GodotProcess[]): ToolResponse {
  const listed = going.map((one) => runInWords(server, one));
  return server.createErrorResponse(
    `${going.length} runs of this server are going: ${listed.join('; ')}. Name one with pid.`,
    ['Pass pid, the number of the run to answer about', 'editor_status lists them under game.runs'],
  );
}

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
