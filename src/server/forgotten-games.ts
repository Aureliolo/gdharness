import { errorMessage } from '../errors.js';
import type { GodotProcess } from '../godot-process.js';
import { IDLE_STOP_MINUTES, IDLE_STOP_SETTING, idleStopMinutes, usesTheGame } from '../idle-close.js';
import type { GodotServer } from '../server.js';
import { endActiveGame } from './game-stop.js';
import { type ChildrenEnded, endChildrenAmong, whatTheRunStarted } from './run-children.js';
import { stillRunning } from './run-facts.js';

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

function forgottenFor(server: GodotServer, run: GodotProcess): number | null {
  if (run.outOfSight !== true || !stillRunning(run)) {
    return null;
  }
  const minutes = run.projectPath === null ? IDLE_STOP_MINUTES : idleStopMinutes(run.projectPath);
  const used = Math.max(server.gameUsedAt, run.startedAt);
  return minutes > 0 && Date.now() - used >= minutes * 60_000 ? minutes : null;
}

async function stopIfForgotten(server: GodotServer, run: GodotProcess): Promise<void> {
  if (stoppingForgotten.has(run) || forgottenFor(server, run) === null) {
    return;
  }
  stoppingForgotten.add(run);
  try {
    const children = await whatTheRunStarted(server, run);
    const minutes = forgottenFor(server, run);
    if (minutes === null) {
      return;
    }
    run.idleStopped = minutes;
    const ending = await endActiveGame(
      server,
      run,
      `the idle stop that ${IDLE_STOP_SETTING} sets, after ${String(minutes)} minutes with no call`,
      true,
      true,
    );
    if (ending !== 'refused' && ending !== 'unreached') {
      sayWhatBecameOfTheChildren(run, endChildrenAmong(children));
    }
  } finally {
    stoppingForgotten.delete(run);
    if (typeof run.endedHere !== 'string') {
      delete run.idleStopped;
    }
  }
}

function sayWhatBecameOfTheChildren(run: GodotProcess, children: ChildrenEnded): void {
  if (children.unknown !== false) {
    run.log.record(
      'warning',
      'gdharness could not list what this game had started for itself, so any of it may still be running.',
    );
  }
  if (children.ended.length > 0) {
    run.log.record(
      'info',
      `gdharness ended the games of this project that this one had started: ${pidsOf(children.ended.map((one) => one.pid))}.`,
    );
  }
  if (children.left.length > 0) {
    run.log.record(
      'info',
      `gdharness left what this game had started and is not a game of this project: ${pidsOf(children.left)}.`,
    );
  }
}

function pidsOf(pids: readonly number[]): string {
  return `${pids.length === 1 ? 'pid' : 'pids'} ${pids.join(', ')}`;
}
