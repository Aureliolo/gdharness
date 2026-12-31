import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { onlyReads } from '../access.js';
import type { ToolResponse } from '../answer-json.js';
import { MAIN_SCENE, readBootNoteAsync, waitSizedTo } from '../boot-note.js';
import { exitCodeText } from '../engine-run.js';
import type { EndedThrough, GodotProcess } from '../godot-process.js';
import { isSameDirectory } from '../paths.js';
import {
  announcedSince,
  type RuntimeEndpoint,
  runtimesAnnounced,
  type UnspokenRuntime,
} from '../runtime-announcements.js';
import { chooseRuntime } from '../runtime-choice.js';
import type { GodotServer } from '../server.js';
import { RUNTIME_SCRIPT } from '../setup.js';
import { asParams, type OperationParams } from '../tool-args.js';
import { ownGameAmong, ownGameThroughTheTree, theRunsAmong } from './game-adopt.js';
import { refusedForAHeldGame, theEditorsSessionStoppedOn } from './game-hold.js';
import { currentRun, isTheProcessOf } from './game-pick.js';
import { stillRunning } from './run-facts.js';
import { isTheGameOf, refusedForAnotherServersGame, tie } from './run-identity.js';
import { runStillGoing } from './run-polling.js';
import { askTheGame } from './runtime-ask.js';
import { runtimeTimeoutMs } from './runtime-waits.js';

export function ourRunEnded(
  run: {
    readonly pid: number | null;
    readonly throughEditor: boolean;
    readonly endedAt?: number;
    readonly endedThrough?: EndedThrough;
    readonly exitCode: number | null;
    readonly exitSignal: string | null;
  },
  now: number,
): string {
  const which = `${run.throughEditor ? 'played in the editor' : 'started'}${run.pid === null ? '' : ` (pid ${run.pid})`}`;
  const when =
    run.endedAt === undefined ? '' : ` ${Math.max(0, Math.round((now - run.endedAt) / 1000))}s ago`;
  const how = howOurRunEnded(run);
  return `No game with the runtime addon is running: the game this server ${which} ended${when}, and ${how}. editor_output has what it printed, and editor_run start runs it again.`;
}

const ENDED_THROUGH_TEXT: Readonly<Record<EndedThrough, string>> = {
  close: 'this server asked it to close',
  keeper: 'this server ended it through the keeper holding it',
  signal: 'this server signalled it',
  editor: 'this server asked the editor to stop it',
};

function howOurRunEnded(run: {
  readonly endedThrough?: EndedThrough;
  readonly exitCode: number | null;
  readonly exitSignal: string | null;
}): string {
  if (run.endedThrough !== undefined) {
    return ENDED_THROUGH_TEXT[run.endedThrough];
  }
  if (run.exitCode !== null) {
    return `it exited by itself with ${exitCodeText(run.exitCode)}`;
  }
  return run.exitSignal === null ? 'it is no longer running' : `it was ended by ${run.exitSignal}`;
}

function announcedSinceTheStart(run: GodotProcess, one: RuntimeEndpoint): boolean {
  if (run.announcedBefore !== undefined) {
    return !run.announcedBefore.has(one.pid);
  }
  try {
    return statSync(one.file).mtimeMs >= run.startedAt;
  } catch {
    return false;
  }
}

async function runThatMayStillAnnounce(
  server: GodotServer,
  run: GodotProcess | null,
  projectPath: string | null | undefined,
): Promise<{ run: GodotProcess; project: string } | null> {
  const project = projectPath ?? run?.projectPath ?? null;
  if (
    run === null ||
    project === null ||
    run.announcedPid !== undefined ||
    (run.projectPath !== null && !isSameDirectory(run.projectPath, project)) ||
    (run.shippedRuntime === undefined && !existsSync(join(project, RUNTIME_SCRIPT))) ||
    !(await runStillGoing(server, run))
  ) {
    return null;
  }
  return { run, project };
}

async function ownRunOnItsWay(
  server: GodotServer,
  held: GodotProcess | null,
  projectPath: string | null | undefined,
  budgetMs: number,
): Promise<string | null> {
  const waiting = await runThatMayStillAnnounce(server, held, projectPath);
  if (waiting === null) {
    return null;
  }
  const { run, project } = waiting;
  const already = runtimesAnnounced().running;
  if (already.some((one) => announcedSinceTheStart(run, one) && isTheGameOf(server, run, one))) {
    return null;
  }
  const which = run.throughEditor ? 'the game the editor is playing for it' : `pid ${run.pid ?? 'unknown'}`;
  const comingUpUntil =
    run.startedAt + waitSizedTo(await readBootNoteAsync(project, run.bootScene ?? MAIN_SCENE)) + budgetMs;
  const remaining = comingUpUntil - Date.now();
  if (remaining <= 0) {
    const seconds = Math.round((Date.now() - run.startedAt) / 1000);
    return `The game this server started (${which}) has been running for ${seconds}s and has not announced its runtime, so there is nothing to talk to. A game that keeps the runtime off, as a project's own loader can for some scenes, never announces. editor_output says what it has printed.`;
  }
  const fresh = await announcedSince(project, new Set(already.map((one) => one.pid)), {
    budgetMs: Math.min(budgetMs, remaining),
    accept: (one) => isTheGameOf(server, run, one),
    giveUp: () => !server.runs.includes(run) || theEditorsSessionStoppedOn(server, run) || !stillRunning(run),
  });
  const endpoint = await theRunsAmong(server, run, fresh);
  if (fresh.length > 0 && endpoint === null) {
    return null;
  }
  if (endpoint !== null) {
    const tiedMeanwhile = (): boolean => run.announcedPid !== undefined;
    if (!tiedMeanwhile()) {
      tie(server, run, endpoint);
    }
    return null;
  }
  if (!server.runs.includes(run) || !(await runStillGoing(server, run))) {
    return null;
  }
  return `The game this server started (${which}) is still coming up and has not announced its runtime after a wait of ${Math.min(budgetMs, remaining)}ms, so there is nothing to talk to yet. It is still running: ask again in a moment rather than starting another.`;
}

export async function handleRuntimeCommand(
  server: GodotServer,
  command: string,
  args: unknown,
  asked: { tool: string; op: string; patience?: number },
): Promise<ToolResponse> {
  const timeoutMs = asked.patience ?? runtimeTimeoutMs();
  const callArgs = asParams(args);
  const { op: _op, projectPath, pid, outputPath, inline: _inline, ...params } = callArgs;
  const pidGiven = typeof pid === 'number';
  const aboutProject = typeof projectPath === 'string' ? projectPath : undefined;
  const picked = pidGiven ? { run: null } : await currentRun(server, { projectPath: aboutProject });
  if ('refusal' in picked) {
    return picked.refusal;
  }
  const held = picked.run;
  const aboutRun = aboutProject ?? projectOfTheRunMeant(server, pid, held) ?? server.ownProject;
  const waited = pidGiven ? null : await ownRunOnItsWay(server, held, aboutRun, timeoutMs);
  if (waited !== null) {
    return server.createErrorResponse(waited, [
      'editor_status lists it under runtimes once it has announced',
      'editor_output says what it has printed so far',
    ]);
  }
  const announced = runtimesAnnounced();
  const wanted = aboutRun ?? undefined;
  const own = pidGiven
    ? undefined
    : (ownGameAmong(server, held, announced.running, wanted) ??
      (await ownGameThroughTheTree(server, held, announced.running, wanted)));
  const choice = chooseRuntime(announced.running, wanted, announced.unspoken, pidGiven ? pid : own);
  if ('problem' in choice) {
    return noGameToChoose(server, choice.problem, {
      named: pidGiven,
      announced,
      wanted,
      ended: held,
    });
  }
  const ofProject = announced.running.filter(
    (one) => wanted === undefined || isSameDirectory(one.project.path, wanted),
  );
  const chosenAmongSeveral = own !== undefined && ofProject.length > 1;
  const answeredBy = chosenAmongSeveral ? { answeredBy: own } : {};

  const heldRefusal = await refusedForTheGameChosen(server, choice.endpoint, announced.running);
  if (heldRefusal !== null) {
    return heldRefusal;
  }
  return await askTheGame(server, command, {
    endpoint: choice.endpoint,
    params: askedOfTheGame(params, choice.endpoint),
    callArgs,
    outputPath,
    timeoutMs,
    asked,
    own,
    chosenAmongSeveral,
    answeredBy,
  });
}

function askedOfTheGame(params: OperationParams, endpoint: RuntimeEndpoint): OperationParams {
  return onlyReads(endpoint.project.path) ? { ...params, reads_only: true } : params;
}

function projectOfTheRunMeant(server: GodotServer, pid: unknown, held: GodotProcess | null): string | null {
  if (typeof pid === 'number') {
    return server.runs.findLast((one) => isTheProcessOf(server, one, pid))?.projectPath ?? null;
  }
  return stillRunning(held) ? (held?.projectPath ?? null) : null;
}

async function refusedForTheGameChosen(
  server: GodotServer,
  endpoint: RuntimeEndpoint,
  running: readonly RuntimeEndpoint[],
): Promise<ToolResponse | null> {
  return (
    (await refusedForAnotherServersGame(server, [endpoint.pid])) ??
    (await refusedForAHeldGame(server, endpoint, running))
  );
}

function noGameToChoose(
  server: GodotServer,
  problem: string,
  call: {
    named: boolean;
    announced: { running: readonly RuntimeEndpoint[]; unspoken: readonly UnspokenRuntime[] };
    wanted: string | undefined;
    ended: GodotProcess | null;
  },
): ToolResponse {
  const { announced, wanted, ended } = call;
  const nothingAnnounced =
    !call.named &&
    announced.unspoken.length === 0 &&
    !announced.running.some((one) => wanted === undefined || isSameDirectory(one.project.path, wanted));
  if (
    nothingAnnounced &&
    ended !== null &&
    !stillRunning(ended) &&
    (wanted === undefined || ended.projectPath === null || isSameDirectory(ended.projectPath, wanted))
  ) {
    return server.createErrorResponse(
      ourRunEnded({ ...ended, pid: ended.pid ?? ended.announcedPid ?? null }, Date.now()),
    );
  }
  return server.createErrorResponse(problem);
}
