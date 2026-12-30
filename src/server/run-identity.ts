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
} from '../runtime-announcements.js';
import { whichHalfIsBehind } from '../runtime-choice.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readNonEmptyString, readNumber } from '../tool-args.js';
import { editorHasAnotherThan } from './editor-connection.js';
import { noteBootOf } from './game-boot.js';
import { beganBy, stillRunning } from './run-facts.js';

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
export function announcedPidOf(
  server: GodotServer,
  run: GodotProcess,
  announced?: readonly RuntimeEndpoint[],
): number | undefined {
  if (run.announcedPid !== undefined) {
    return run.announcedPid;
  }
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

export function tie(server: GodotServer, run: GodotProcess, endpoint: RuntimeEndpoint): void {
  run.announcedPid = endpoint.pid;
  noteBootOf(server, run, endpoint);
  handedRunSlot(run, endpoint.pid);
}

function playedByOurEditor(server: GodotServer, endpoint: RuntimeEndpoint): boolean {
  const editor = server.godotBridge.getStatus().editorPid;
  return editor === undefined || endpoint.editorPid === editor;
}

export function isTheGameOf(
  server: GodotServer,
  run: GodotProcess | null,
  endpoint: RuntimeEndpoint,
): boolean {
  if (run === null || isAnotherRunsGame(server, run, endpoint.pid)) {
    return false;
  }
  if (run.throughEditor) {
    return playedByOurEditor(server, endpoint);
  }
  const editor = server.godotBridge.getStatus().editorPid;
  return endpoint.editorPid === undefined || endpoint.editorPid !== editor;
}

function isAnotherRunsGame(server: GodotServer, run: GodotProcess, pid: number): boolean {
  return server.runs.some((other) => other !== run && (other.pid === pid || other.announcedPid === pid));
}

export function servedBy(server: GodotServer): { servedBy?: string } {
  const mine = ourProject(server);
  return mine === null ? {} : { servedBy: mine };
}

export async function noteTheLatestRun(server: GodotServer, latest: LatestRun): Promise<void> {
  const mine = ourProject(server);
  if (mine !== null) {
    await writeLatestRunAsync(mine, latest);
  }
}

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

export function couldBeOurs(server: GodotServer, project: string): boolean {
  const mine = ourProject(server);
  if (mine === null) {
    return false;
  }
  return isSameDirectory(mine, project);
}

export function ourProject(server: GodotServer): string | null {
  const status = server.godotBridge.getStatus();
  return server.ownProject ?? (status.connected ? (status.projectPath ?? null) : null);
}

export function playedRun(server: GodotServer): GodotProcess | null {
  return server.runs.findLast((one) => one.throughEditor) ?? null;
}

export function isOfProject(server: GodotServer, run: GodotProcess, project: string): boolean {
  return run.projectPath === null
    ? !editorHasAnotherThan(server, project)
    : isSameDirectory(run.projectPath, project);
}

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

const ENDED_RUNS_KEPT = 16;

export function anotherProjectThanOurs(server: GodotServer, asked: string | undefined): string | undefined {
  if (asked === undefined) {
    return undefined;
  }
  const status = server.godotBridge.getStatus();
  const ours = server.ownProject ?? (status.connected ? (status.projectPath ?? null) : null);
  return ours !== null && ours !== '' && isSameDirectory(ours, asked) ? undefined : asked;
}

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

function engineNamesOf(executable: string): string[] {
  const plain = plainEngineOf(executable);
  return plain === executable ? [executable] : [executable, plain];
}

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

export function heldByAnotherServer(record: RunRecord): boolean {
  const { serverPid } = record;
  return serverPid !== undefined && serverPid !== process.pid && alive(serverPid);
}

// Windows reuses an ended game's pid, so a note's pid names nothing once the game ended.
export function anotherServersGameGoing(record: RunRecord): boolean {
  return record.endedAt === undefined && heldByAnotherServer(record) && alive(record.pid);
}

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
  const asked = `${pids.join(',')}|${going.map((one) => one.pid).join(',')}`;
  const clearAt = notDescendants.get(asked);
  if (clearAt !== undefined && Date.now() - clearAt < DESCENDANT_CLEAR_FOR_MS) {
    return null;
  }
  const tree = await processTree();
  if (tree === undefined) {
    return null;
  }
  const found =
    going.find((one) => pids.some((pid) => ancestorsIn(tree, pid, one.pid).includes(one.pid))) ?? null;
  if (found === null) {
    if (notDescendants.size >= 64) {
      notDescendants.clear();
    }
    notDescendants.set(asked, Date.now());
  }
  return found;
}

const DESCENDANT_CLEAR_FOR_MS = 60_000;

const notDescendants = new Map<string, number>();

export async function refusedForAnotherServersGame(
  server: GodotServer,
  pids: readonly number[],
): Promise<ToolResponse | null> {
  const record = await recordOfAnotherServersGame(pids);
  return record === null ? null : anotherServersGameRefusal(server, record, false);
}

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

function nothingOfOursIsRunning(server: GodotServer, aboutProject?: string): string {
  const status = server.godotBridge.getStatus();
  const about = anotherProjectThanOurs(server, aboutProject);
  const noEditor = !status.connected
    ? ' No editor is connected, so a game the editor is playing cannot be seen from here at all:' +
      ' editor_status says whether one is on its way, and a run of yours that is still up is' +
      ' reachable again once it is.'
    : '';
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

function aRuntimeOfOursIsAnswering(server: GodotServer, project?: string): RuntimeEndpoint | null {
  return announcedForOurProject(server, discoverRuntimes(), project);
}

function aRuntimeOfOursIsTooFarOff(server: GodotServer, project?: string): UnspokenRuntime | null {
  return announcedForOurProject(server, runtimesAnnounced().unspoken, project);
}

function announcedForOurProject<T extends { project: { path: string } }>(
  server: GodotServer,
  announced: readonly T[],
  project?: string,
): T | null {
  return allAnnouncedForOurProject(server, announced, project)[0] ?? null;
}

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
