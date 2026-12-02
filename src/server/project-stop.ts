/** Stopping the project's game and saying what ended with it. */

import type { ToolResponse } from '../answer-json.js';
import { GameLog } from '../game-log.js';
import type { EndedThrough, GodotProcess } from '../godot-process.js';
import { isSameDirectory } from '../paths.js';
import { ancestorsIn, descendantsIn, processTree, whyTheProcessTreeFailed } from '../process-children.js';
import { stillTheAnnouncedGame } from '../run-record.js';
import {
  announcementEnded,
  type RuntimeEndpoint,
  runtimesAnnounced,
  type UnspokenRuntime,
} from '../runtime-client.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readBoolean, readNonEmptyString, readNumber } from '../tool-args.js';
import { drainEditorOutput } from './editor-play.js';
import { pickUpWhatTheEditorIsPlaying, tieThePlayedGame, tieThroughTheTree } from './game-adopt.js';
import { currentRun } from './game-pick.js';
import { drainTranscript } from './game-spawn.js';
import { closeLikeAPlayer, type Ending, endActiveGame, stopWaitMs, untilGone } from './game-stop.js';
import { beganBy, cleanVerdict, enterASilentCrash, errorsUnread, runCallOf } from './run-facts.js';
import {
  allAnnouncedForOurProject,
  announcedOfTheRunsProject,
  announcedPidOf,
  anotherProjectsRun,
  anotherProjectThanOurs,
  gameByCommandLineIn,
  noRunToAnswer,
  refusedForAnotherServersGame,
  theProjectsEngine,
} from './run-identity.js';
import { foldedEntriesAnswer } from './run-output.js';
import { runStillGoing } from './run-polling.js';

interface StopVerdict {
  readonly stopped: boolean;
  readonly endedPid?: number | null;
  readonly notSignalled?: number | null;
  readonly stillGoing?: number | null;
  readonly clean?: boolean | undefined;
  readonly note: string;
  readonly withChildren: boolean;
}

/**
 * `stopped` is false when nothing was signalled or the target is still running after the wait, and the run then gets no
 * `endedPid` or `clean`: callers read those as the game being gone, and a note beside `stopped: true` goes unread.
 */
export function stopVerdict(stop: {
  readonly wasRunning: boolean;
  readonly ending: Ending;
  readonly endedPid: number | null;
  readonly throughEditor: boolean;
  readonly exitSignal: string | null;
  readonly clean: boolean | undefined;
  readonly notEndedBecause?: string;
  readonly endedThrough?: EndedThrough;
  readonly notClosedBecause?: string;
  readonly graceful?: boolean;
}): StopVerdict {
  const notClosed =
    stop.notClosedBecause === undefined
      ? ''
      : ` It was asked to close first and was not ended by that: ${stop.notClosedBecause}.`;
  if (!stop.wasRunning) {
    return {
      stopped: true,
      endedPid: stop.endedPid,
      clean: stop.clean,
      note: 'This run was over before the stop, so nothing was ended here: editor_output has what it printed and how it ended. Anything that game started for itself, with OS.create_process or otherwise, is a separate process and may still be running.',
      withChildren: false,
    };
  }
  if (stop.ending === 'unreached') {
    return {
      stopped: false,
      notSignalled: stop.endedPid,
      note: 'Nothing was ended: the editor could not be asked to stop the scene it is playing, so the game may still be running. editor_status says whether the editor is connected and playing.',
      withChildren: false,
    };
  }
  if (stop.ending === 'refused') {
    return {
      stopped: false,
      notSignalled: stop.endedPid,
      note: `Nothing was ended: pid ${stop.endedPid ?? 'unknown'} no longer answers as the process this run was started as (${stop.notEndedBecause ?? 'its engine, its project and when it started'}), so it was not signalled. If that process is still the game, end it yourself, for instance with runtime_invoke calling get_tree().quit() when the game has the runtime addon. If it is not, it belongs to something else.`,
      withChildren: false,
    };
  }
  if (stop.ending === 'lingering') {
    const told = stop.throughEditor
      ? stop.endedPid === null
        ? 'The editor was asked to stop the scene it is playing and was still playing it'
        : `The editor was asked to stop the scene it is playing, and its game, pid ${stop.endedPid}, was still running`
      : `pid ${stop.endedPid ?? 'unknown'} was told to end and was still running`;
    return {
      stopped: false,
      stillGoing: stop.endedPid,
      note: `${told} ${stopWaitMs() / 1000} seconds later, so it has not stopped.${notClosed} editor_status says when it has gone, and editor_run stop asks again.`,
      withChildren: true,
    };
  }
  return endedStopVerdict(stop, notClosed);
}

type StopFacts = Parameters<typeof stopVerdict>[0];

function endedStopVerdict(stop: StopFacts, notClosed: string): StopVerdict {
  if (stop.endedThrough === 'close') {
    return {
      stopped: true,
      endedPid: stop.endedPid,
      clean: stop.clean,
      note: `The game was asked to close, as a player's close asks it, and exited, so its own handling of a close ran.${
        stop.throughEditor ? ' Its exit code stays with the editor that played it.' : ''
      }`,
      withChildren: true,
    };
  }
  return {
    stopped: true,
    endedPid: stop.endedPid,
    clean: stop.clean,
    note: `${
      stop.throughEditor
        ? stop.endedPid === null
          ? 'The editor was asked to stop the scene it is playing. Its game had not announced a runtime, so no process was named under endedPid, and its exit code stays with the editor.'
          : 'The editor was asked to stop the scene it is playing.'
        : 'The process named under endedPid was ended.'
    }${stop.exitSignal === null ? '' : ` It was ended by ${stop.exitSignal} and so has no exit code.`}${notClosed}${
      stop.notClosedBecause !== undefined
        ? ' Ended that way, the game ran none of its own close.'
        : stop.graceful === false
          ? ' It was not asked to close first, since graceful was false, so it ran none of its own close, which a game keeping a crash mark reads as a crash.'
          : ''
    }`,
    withChildren: true,
  };
}

interface GameUnderTheRun {
  readonly pid: number;
  readonly how: 'announced' | 'command line';
  readonly identifiedBy: string;
}

type StartedByTheRun =
  | { readonly unknown: 'platform' | 'no process' }
  | {
      readonly unknown: false;
      readonly games: readonly GameUnderTheRun[];
      readonly others: readonly number[];
    };

interface ChildrenEnded {
  readonly ended: readonly GameUnderTheRun[];
  readonly left: readonly number[];
  readonly unknown: false | 'platform' | 'no process';
}

/** A game gone before the signal reached it is ended all the same: it was listed while the run lived and is gone now, not a worker left. */
function endChildrenAmong(started: StartedByTheRun): ChildrenEnded {
  if (started.unknown !== false) {
    return { ended: [], left: [], unknown: started.unknown };
  }
  for (const game of started.games) {
    try {
      process.kill(game.pid);
    } catch {
      // Gone between the listing and the signal, with the run.
    }
  }
  return { ended: started.games, left: [...started.others], unknown: false };
}

function aboutTheChildren(ended: ChildrenEnded | null, throughEditor: boolean): string {
  const reaches =
    "andChildren ends what it started that is a game of this project: announced as one, or this project's engine run with --path on it.";
  if (ended === null) {
    return throughEditor
      ? `Anything that game started for itself, with OS.create_process or otherwise, is not the editor's to stop and was not signalled. ${reaches}`
      : `Anything that game started for itself, with OS.create_process or otherwise, is a separate process this stop did not signal. ${reaches}`;
  }
  if (ended.unknown === 'platform') {
    // Why, as well as that: a listing killed at its budget on a loaded machine is worth asking for again.
    const why = whyTheProcessTreeFailed();
    return `andChildren was asked for and this platform would not list what the game had started, so nothing else was ended.${why === undefined ? '' : ` The listing failed: ${why}.`}`;
  }
  if (ended.unknown === 'no process') {
    return 'andChildren was asked for and this run has no process id to list under: the editor plays it and its game announced none, so nothing else was ended.';
  }
  return aboutTheChildrenEnded(ended);
}

function countedProcesses(n: number): string {
  return `${n} ${n === 1 ? 'process' : 'processes'}`;
}

function howTheGamesWereIdentified(games: readonly GameUnderTheRun[]): string {
  const announced = games.filter((one) => one.how === 'announced').length;
  const byCommandLine = games.length - announced;
  return [
    announced === 0
      ? ''
      : `${announced} announced as ${announced === 1 ? 'a game' : 'games'} of this project`,
    byCommandLine === 0
      ? ''
      : `${byCommandLine} this project's engine run with --path on it, by ${byCommandLine === 1 ? 'its' : 'their'} command line`,
  ]
    .filter((part) => part !== '')
    .join(' and ');
}

function aboutTheChildrenEnded(ended: ChildrenEnded): string {
  const counted = countedProcesses;
  const how = howTheGamesWereIdentified(ended.ended);
  const endedToo =
    ended.ended.length === 0
      ? "The game had started nothing that is a game of this project, announced as one or this project's engine run with --path on it, so nothing else was ended."
      : `${counted(ended.ended.length)} the game had started for itself ${ended.ended.length === 1 ? 'was' : 'were'} ended with it, named under endedChildren with what identified ${ended.ended.length === 1 ? 'it' : 'each'} under identifiedBy: ${how}.`;
  const leftToo =
    ended.left.length === 0
      ? ''
      : ` ${counted(ended.left.length)} it had started ${ended.left.length === 1 ? 'was' : 'were'} left, named under childrenLeft: neither announced as a game of this project nor this project's engine run with --path on it, so what ${ended.left.length === 1 ? 'it is' : 'they are'} cannot be told from here.`;
  return `${endedToo}${leftToo}`;
}

/** A process under the run that is not a game of this project is left and named, since a pid is not a licence to signal. */
function childrenFields(ended: ChildrenEnded | null): Record<string, unknown> {
  if (ended === null) {
    return {};
  }
  return {
    endedChildren: ended.ended.map((one) => one.pid),
    identifiedBy:
      ended.ended.length === 0
        ? undefined
        : Object.fromEntries(ended.ended.map((one) => [String(one.pid), one.identifiedBy])),
    childrenLeft: ended.left.length === 0 ? undefined : ended.left,
    childrenUnknown: ended.unknown === false ? undefined : true,
  };
}

export async function handleStopProject(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  // Before anything is picked to end. A reconnect leaves the editor-played run unrecorded, and adopting the last
  // spawned run would offer a pid nobody asked about for killing.
  await pickUpWhatTheEditorIsPlaying(server, readNonEmptyString(args, 'projectPath'));
  const picked = await currentRun(server, runCallOf(args));
  const askedPid = readNumber(args, 'pid');
  const stopped = 'run' in picked ? picked.run : null;
  if (askedPid !== undefined && isNotTheRunsGame(server, stopped, askedPid)) {
    return await stopAnnouncedGame(server, askedPid, readBoolean(args, 'andChildren') === true, args);
  }
  if ('refusal' in picked) {
    return picked.refusal;
  }
  if (!stopped) {
    return await noRunToAnswer(server, args);
  }
  const elsewhere = anotherProjectsRun(server, stopped.projectPath, args, 'stopped');
  if (elsewhere !== null) {
    return elsewhere;
  }
  await tieThePlayedGame(server, stopped);
  drainEditorOutput(server, stopped);
  drainTranscript(stopped);
  const wasRunning = await runStillGoing(server, stopped);
  // Read now, since the sweep it may take is of the announcements and the game's is about to go.
  const announcedPid = announcedPidOf(server, stopped) ?? null;
  const endedPid = stopped.pid ?? announcedPid;
  // Listed before the run is ended, since POSIX hands the children to init when the parent goes. Which are games is
  // read now too, since a sweep after the stop reads a worker that went down with its parent as never one.
  const children =
    readBoolean(args, 'andChildren') === true && wasRunning ? await whatTheRunStarted(server, stopped) : null;
  server.logDebug('Stopping the running game');
  const ending = await endActiveGame(
    server,
    stopped,
    'editor_run stop',
    wasRunning,
    readBoolean(args, 'graceful') !== false,
  );
  const refused = ending === 'refused' || ending === 'unreached';
  // Another process than before the stop when the game restarted itself as it closed.
  const endedIn = stopped.throughEditor ? endedPid : (stopped.pid ?? endedPid);
  const ended = childrenEnded(children, refused);
  // The announcement goes with the game here, not on the next sweep, since a pid the OS hands out again would read as the
  // game still starting. By both numbers, since under the Windows console build the run holds the wrapper and the
  // announcement is the engine's, its child.
  if (wasRunning && !refused) {
    await dropTheAnnouncementsOf([endedPid, endedIn, announcedPid]);
  }
  enterASilentCrash(stopped);
  const verdict = stopVerdict({
    wasRunning,
    ending,
    endedPid: endedIn,
    throughEditor: stopped.throughEditor,
    exitSignal: stopped.exitSignal,
    clean: cleanVerdict(stopped),
    ...whyTheStopDidNotEnd(stopped),
    graceful: readBoolean(args, 'graceful') !== false,
  });
  return stopAnswer(server, stopped, verdict, ended, wasRunning);
}

function childrenEnded(children: StartedByTheRun | null, refused: boolean): ChildrenEnded | null {
  return children === null || refused ? null : endChildrenAmong(children);
}

function isNotTheRunsGame(server: GodotServer, stopped: GodotProcess | null, pid: number): boolean {
  return stopped === null || (pid !== stopped.pid && pid !== announcedPidOf(server, stopped));
}

function stopAnswer(
  server: GodotServer,
  stopped: GodotProcess,
  verdict: ReturnType<typeof stopVerdict>,
  ended: ChildrenEnded | null,
  wasRunning: boolean,
): ToolResponse {
  return server.jsonTextResponse({
    stopped: verdict.stopped,
    through: stopped.throughEditor ? 'editor' : 'gdharness',
    // How this stop ended it, in the answer, since the run's log is where nobody looked.
    endedThrough: wasRunning ? stopped.endedThrough : undefined,
    notClosedBecause: wasRunning ? stopped.notClosedBecause : undefined,
    // One run is one process: a bench fanning out workers had the printing process ended and the rest left writing,
    // so a stop that names the process it ended can be compared against what the game started.
    endedPid: verdict.endedPid,
    notSignalled: verdict.notSignalled,
    stillGoing: verdict.stillGoing,
    ...childrenFields(ended),
    // A played run picked up after a reconnect and gone since has no exit code and is over all the same. Read before the
    // stop, since the kill's exit lands while this answer is built.
    exitedBeforeStop: !wasRunning,
    exitCode: stopped.exitCode,
    exitSignal: stopped.exitSignal ?? undefined,
    errors: stopped.log.count('error'),
    warnings: stopped.log.count('warning'),
    clean: verdict.clean,
    errorsUnread: errorsUnread(stopped) ? true : undefined,
    note: verdict.withChildren
      ? `${verdict.note} ${aboutTheChildren(ended, stopped.throughEditor)}`
      : verdict.note,
    ...foldedEntriesAnswer(stopped.log),
  });
}

async function dropTheAnnouncementsOf(pids: readonly (number | null)[]): Promise<void> {
  for (const pid of new Set(pids)) {
    if (pid !== null) {
      await announcementEnded(pid);
    }
  }
}

function whyTheStopDidNotEnd(stopped: GodotProcess): {
  notEndedBecause?: string;
  endedThrough?: EndedThrough;
  notClosedBecause?: string;
} {
  return {
    ...(stopped.notEndedBecause === undefined ? {} : { notEndedBecause: stopped.notEndedBecause }),
    ...(stopped.endedThrough === undefined ? {} : { endedThrough: stopped.endedThrough }),
    ...(stopped.notClosedBecause === undefined ? {} : { notClosedBecause: stopped.notClosedBecause }),
  };
}

/**
 * For runs nothing names, such as one a server before a reconnect left no note for. Otherwise the only way to end one was
 * runtime_invoke, which a game held at a breakpoint or hung does not answer.
 */
async function stopAnnouncedGame(
  server: GodotServer,
  pid: number,
  andChildren: boolean,
  args: OperationParams,
): Promise<ToolResponse> {
  const another = await refusedForAnotherServersGame(server, [pid]);
  if (another !== null) {
    return another;
  }
  const announced = runtimesAnnounced();
  const among = (project?: string): RuntimeEndpoint | UnspokenRuntime | undefined =>
    [
      ...allAnnouncedForOurProject(server, announced.running, project),
      ...allAnnouncedForOurProject(server, announced.unspoken, project),
    ].find((one) => one.pid === pid);
  const about = anotherProjectThanOurs(server, readNonEmptyString(args, 'projectPath'));
  const game = among(about);
  if (game === undefined && about !== undefined) {
    const ours = among();
    if (ours !== undefined && !isSameDirectory(ours.project.path, about)) {
      return server.createErrorResponse(
        `pid ${pid} is a game of ${ours.project.path}, and this call names ${about}, so nothing was signalled. Stop it with editor_run stop and that pid, without projectPath or with projectPath ${ours.project.path}.`,
      );
    }
  }
  if (game === undefined) {
    return server.createErrorResponse(
      `pid ${pid} is not a game announced for this project, so nothing was signalled. editor_status lists this project's games under runtimes. A game that announces no runtime is ended by the server holding its run, or with andChildren by a stop of the run that started it.`,
    );
  }
  const read =
    game.announcedAt === undefined
      ? null
      : await stillTheAnnouncedGame(pid, game.project.path, game.announcedAt);
  if (read === null) {
    return server.createErrorResponse(
      `pid ${pid} announced itself as a game of this project, but the operating system does not describe it as this project's engine run started before that announcement (the engine with --path on the project and no editor flag), so nothing was signalled. If it is still the game, runtime_invoke can ask it to quit.`,
    );
  }
  const run = runOfAnAnnouncedGame(pid, game.project.path, game.announcedAt);
  const children = andChildren ? await whatTheRunStarted(server, run) : null;
  const notClosedBecause =
    readBoolean(args, 'graceful') === false ? undefined : await closeLikeAPlayer(pid, [], game.project.path);
  const closed = notClosedBecause === null;
  const landed = closed || signalAnAnnouncedGame(pid);
  const gone = closed || (await untilGone([pid]));
  const ended = children === null ? null : endChildrenAmong(children);
  if (gone) {
    await announcementEnded(pid);
  }
  return announcedGameStopAnswer(server, { pid, closed, landed, gone, notClosedBecause, ended, read });
}

function announcedGameStopAnswer(
  server: GodotServer,
  what: {
    pid: number;
    closed: boolean;
    landed: boolean;
    gone: boolean;
    notClosedBecause: string | null | undefined;
    ended: ChildrenEnded | null;
    read: NonNullable<Awaited<ReturnType<typeof stillTheAnnouncedGame>>>;
  },
): ToolResponse {
  const { pid, closed, landed, gone, notClosedBecause, ended, read } = what;
  const notClosed =
    notClosedBecause === undefined || notClosedBecause === null
      ? ''
      : ` It was asked to close first and was not ended by that: ${notClosedBecause}.`;
  return server.jsonTextResponse({
    stopped: gone,
    through: 'gdharness',
    endedPid: gone ? pid : undefined,
    stillGoing: gone ? undefined : pid,
    // By number when it would not close: no keeper holds a game no server here started.
    ...(closed ? { endedThrough: 'close' } : landed ? { endedThrough: 'signal' } : {}),
    ...(notClosedBecause === undefined || notClosedBecause === null ? {} : { notClosedBecause }),
    ...childrenFields(ended),
    exitedBeforeStop: !closed && !landed,
    note: `${whatBecameOfAStoppedGame(pid, { closed, gone, landed })} identified by its announcement and by its command line, ${read.executable} run with --path ${read.projectPath ?? ''}. Nothing here read what it printed or holds its exit code, so neither is in this answer.${notClosed}${
      gone ? '' : ' editor_status says when it has gone.'
    } ${aboutTheChildren(ended, false)}`,
  });
}

function whatBecameOfAStoppedGame(
  pid: number,
  how: { closed: boolean; gone: boolean; landed: boolean },
): string {
  const held = 'a game of this project that no server here was holding,';
  if (how.closed) {
    return `pid ${pid} was asked to close, as a player's close asks it, and exited: ${held}`;
  }
  if (!how.gone) {
    return `pid ${pid} was told to end and was still running ${stopWaitMs() / 1000} seconds later, so it has not stopped: ${held}`;
  }
  return how.landed
    ? `pid ${pid} was ended: ${held}`
    : `pid ${pid} had already gone when it was signalled: ${held}`;
}

/** The game's own number is the only process there is here. */
function runOfAnAnnouncedGame(
  pid: number,
  projectPath: string,
  announcedAt: number | undefined,
): GodotProcess {
  return {
    pid,
    log: new GameLog(),
    transcript: null,
    readOffset: 0,
    projectPath,
    startedAt: announcedAt ?? Date.now(),
    startedAtFound: true,
    exitCode: null,
    exitSignal: null,
    throughEditor: false,
    brokeOn: null,
    announcedPid: pid,
  };
}

function signalAnAnnouncedGame(pid: number): boolean {
  try {
    process.kill(pid);
    return true;
  } catch {
    // Gone between being judged and being signalled.
    return false;
  }
}

/**
 * A game is announced as one of the project, or has the project's engine run with `--path` on it, for benches whose
 * workers announce nothing. To any depth, since under the Windows console wrapper a worker is the grandchild.
 * An unlistable platform or a run with no process is said, not read as nothing started.
 */
async function whatTheRunStarted(server: GodotServer, run: GodotProcess): Promise<StartedByTheRun> {
  const tree = await processTree();
  if (tree === undefined) {
    return { unknown: 'platform' };
  }
  const announced = announcedOfTheRunsProject(server, run, runtimesAnnounced().running);
  const games = new Set(announced.map((one) => one.pid));
  const own =
    announcedPidOf(server, run, announced) ??
    tieThroughTheTree(server, run, tree, announced) ??
    run.gamePid ??
    gameByCommandLineIn(server, run, tree);
  if (own !== undefined && run.announcedPid === undefined) {
    run.gamePid = own;
  }
  const roots = [run.pid, own].filter((one): one is number => one !== null && one !== undefined);
  if (roots.length === 0) {
    return { unknown: 'no process' };
  }
  // Either can have ended by now, and both began after the run was asked for.
  const under = new Set(roots.flatMap((root) => descendantsIn(tree, root, beganBy(run))));
  for (const root of roots) {
    under.delete(root);
  }
  const started = [...under].toSorted((a, b) => a - b);
  const found: GameUnderTheRun[] = [];
  const others: number[] = [];
  for (const pid of started) {
    if (games.has(pid)) {
      found.push({ pid, how: 'announced', identifiedBy: 'announced as a game of this project' });
      continue;
    }
    // A worker is started with the game's own executable, and a wrapper's name differs from it.
    const engines = [...roots, ...roots.flatMap((root) => ancestorsIn(tree, pid, root))];
    const read = theProjectsEngine(run, tree, pid, engines);
    if (read !== null) {
      found.push({
        pid,
        how: 'command line',
        identifiedBy: `${read.executable} run with --path ${read.projectPath ?? ''}, this project's engine on this project`,
      });
      continue;
    }
    others.push(pid);
  }
  return { unknown: false, games: found, others };
}
