/** Stopping the project's game and saying what ended with it. */

import type { ToolResponse } from '../answer-json.js';
import { GameLog } from '../game-log.js';
import type { EndedThrough, GodotProcess } from '../godot-process.js';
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
  whyTheProcessTreeFailed,
} from '../process-children.js';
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
import {
  announcedPidOf,
  pickUpWhatTheEditorIsPlaying,
  refusedForAnotherServersGame,
  tieThePlayedGame,
  tieThroughTheTree,
} from './game-adopt.js';
import {
  allAnnouncedForOurProject,
  announcedOfTheRunsProject,
  currentRun,
  everyRuntimeOfOurs,
  nothingOfOursIsRunning,
} from './game-pick.js';
import { drainTranscript } from './game-spawn.js';
import { anotherProjectThanOurs } from './game-start.js';
import { closeLikeAPlayer, type Ending, endActiveGame, stopWaitMs, untilGone } from './game-stop.js';
import { beganBy, cleanVerdict, enterASilentCrash, errorsUnread, runCallOf } from './run-facts.js';
import { anotherProjectsRun, foldedEntriesAnswer } from './run-output.js';
import { runStillGoing } from './run-wait.js';

/** What a stop answers about the run it was asked to end, apart from what that run had started. */
interface StopVerdict {
  readonly stopped: boolean;
  readonly endedPid?: number | null;
  readonly notSignalled?: number | null;
  /** The process told to end that had not gone by the end of the wait. */
  readonly stillGoing?: number | null;
  readonly clean?: boolean | undefined;
  readonly note: string;
  /** Whether the note goes on to say what became of the processes the run had started. */
  readonly withChildren: boolean;
}

/**
 * The verdict of a stop. `stopped` is false when nothing was signalled, and when what was told to
 * end is still running at the end of the wait, and the run is then given no `endedPid` and no
 * `clean`: a caller reads those fields as the game being gone and its verdict in, and a refusal or a
 * game still going said only in a note beside `stopped: true` is one nobody reads. A windowed game
 * left running on a Windows runner answered `stopped: true` that way.
 */
export function stopVerdict(stop: {
  readonly wasRunning: boolean;
  readonly ending: Ending;
  readonly endedPid: number | null;
  readonly throughEditor: boolean;
  readonly exitSignal: string | null;
  readonly clean: boolean | undefined;
  /** Which property of the run the pid no longer answered to, for a stop that was refused. */
  readonly notEndedBecause?: string;
  readonly endedThrough?: EndedThrough;
  /** Why the game was not ended by the close the stop asked for first. */
  readonly notClosedBecause?: string;
  /** False for a stop given graceful: false, which asks no close. */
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

/** The verdict of a stop that signalled the run and found it gone, with the note on how it went. */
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

/** A process under the run that is a game of its project, and what says so. */
interface GameUnderTheRun {
  readonly pid: number;
  readonly how: 'announced' | 'command line';
  /** The sentence for the answer: what identified this process as the project's game. */
  readonly identifiedBy: string;
}

/**
 * The processes under a run's, read while the run lived: the games of its project and the rest,
 * or why they could not be read.
 */
type StartedByTheRun =
  | { readonly unknown: 'platform' | 'no process' }
  | {
      readonly unknown: false;
      readonly games: readonly GameUnderTheRun[];
      readonly others: readonly number[];
    };

/** What a stop did about the processes under the run's, or why it could not do anything. */
interface ChildrenEnded {
  readonly ended: readonly GameUnderTheRun[];
  readonly left: readonly number[];
  readonly unknown: false | 'platform' | 'no process';
}

/** [param executable] and, when it is the console wrapper, the engine it starts. */
function engineNamesOf(executable: string): string[] {
  const plain = plainEngineOf(executable);
  return plain === executable ? [executable] : [executable, plain];
}

/**
 * Ends the games among what the run started, and names the rest.
 *
 * Signalled after the run is, and a game that was gone before the signal reached it is ended all
 * the same: one that exits as its slice ends, or one the platform takes down with its parent. It
 * was listed while the run lived and it is gone now, which is the state the caller asked for,
 * whichever side brought it about, and it is not a worker left.
 */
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

/**
 * What a stop says about the processes the game started for itself: left running unless the stop
 * was asked to end them, and then what it ended, what it left, or that the platform would not say.
 */
function aboutTheChildren(ended: ChildrenEnded | null, throughEditor: boolean): string {
  const reaches =
    "andChildren ends what it started that is a game of this project: announced as one, or this project's engine run with --path on it.";
  if (ended === null) {
    return throughEditor
      ? `Anything that game started for itself, with OS.create_process or otherwise, is not the editor's to stop and was not signalled. ${reaches}`
      : `Anything that game started for itself, with OS.create_process or otherwise, is a separate process this stop did not signal. ${reaches}`;
  }
  if (ended.unknown === 'platform') {
    // Why, as well as that: a listing killed at its budget on a loaded machine is worth asking for
    // again, and one the system refused is not.
    const why = whyTheProcessTreeFailed();
    return `andChildren was asked for and this platform would not list what the game had started, so nothing else was ended.${why === undefined ? '' : ` The listing failed: ${why}.`}`;
  }
  if (ended.unknown === 'no process') {
    return 'andChildren was asked for and this run has no process id to list under: the editor plays it and its game announced none, so nothing else was ended.';
  }
  return aboutTheChildrenEnded(ended);
}

/** The processes of a name, counted with the noun in its right number. */
function countedProcesses(n: number): string {
  return `${n} ${n === 1 ? 'process' : 'processes'}`;
}

/** What identified [param games] as games of the project: their announcement or their command line. */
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

/** What a stop says it ended among the game's own processes, and what it left. */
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

/**
 * The fields a stop answers with about what the game had started, when it was asked to end those:
 * the processes the operating system listed under the run's, to any depth, that are games of this
 * project, announced as one or this project's engine run with --path on it, signalled here or taken
 * down with the run before the signal reached them, each with what identified it. A process under
 * the run that is neither is left and named, since what it is cannot be told from here and a
 * number is not a licence to signal.
 */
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

/** editor_run stop: the game is ended and its verdict answered, errors and warnings kept. */
export async function handleStopProject(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  // Before anything is picked to end. A reconnect leaves the editor-played run unrecorded, and
  // what would otherwise be adopted here is the last run this project spawned: a pid belonging
  // to something nobody asked about, offered to be killed while the run the caller means goes on.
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
  // Read before the stop, since a game that goes on the stop is one that was running.
  const wasRunning = await runStillGoing(server, stopped);
  // Read now rather than after the stop, since the sweep it may take is of the announcements
  // and the game's is about to go.
  const announcedPid = announcedPidOf(server, stopped) ?? null;
  const endedPid = stopped.pid ?? announcedPid;
  // Listed before the run is ended, because ending it is what makes them somebody else's
  // children: POSIX hands them to init the moment the parent goes, and the question "whose are
  // you" has no answer after that. Which of them are games is read now too, since a sweep taken
  // after the stop reads a worker that went down with its parent as never having been one.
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
  // The process the run was in when it ended, which is another than the one it was in before the
  // stop when the game restarted itself as it closed.
  const endedIn = stopped.throughEditor ? endedPid : (stopped.pid ?? endedPid);
  // Nothing under a pid that is not the run's is the run's to end either.
  const ended = childrenEnded(children, refused);
  // The announcement of the game just ended goes with it, here rather than on the next sweep,
  // because a number the operating system hands out again before that sweep reads as the game
  // still starting for as long as the newcomer lives. By the number the game announced under
  // as well as by the run's own, since the two differ for the Windows console build: the run
  // holds the wrapper and the announcement is the engine's, the wrapper's child, which goes
  // with it. Measured: the child was listed under the wrapper and gone two seconds after the
  // wrapper was killed.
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

/** The children of a run ended with it, or none when it was not ended or had none to end. */
function childrenEnded(children: StartedByTheRun | null, refused: boolean): ChildrenEnded | null {
  return children === null || refused ? null : endChildrenAmong(children);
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

/** Whether [param pid] is not the process of [param stopped], or of its announced game. */
function isNotTheRunsGame(server: GodotServer, stopped: GodotProcess | null, pid: number): boolean {
  return stopped === null || (pid !== stopped.pid && pid !== announcedPidOf(server, stopped));
}

/** The answer of editor_run stop for [param stopped], once [param verdict] has judged how it ended. */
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
    // How this stop ended it, for a stop that did: by asking the game to close, through the
    // keeper holding the game, by a signal to its pid, or by asking the editor. A caller checking
    // a stop reads the answer, and the run's log, where this was said before, is the one place
    // nobody looked.
    endedThrough: wasRunning ? stopped.endedThrough : undefined,
    notClosedBecause: wasRunning ? stopped.notClosedBecause : undefined,
    // What was ended, named. One run is one process, and a game that started others is not one
    // of them: a bench fanning out to thirty-one workers with OS.create_process had the process
    // that prints ended and thirty left grinding, which went on writing their slice files until
    // the next run of the same bench read their lines as its own and reported 107.9% of runs
    // won. A stop that says which process it ended is one a caller can compare against what they
    // know their game started. One that says "stopped" is not. For a run the editor plays the
    // number is the one its game announced, when it announced one: the process is the same
    // whichever side ended it.
    endedPid: verdict.endedPid,
    notSignalled: verdict.notSignalled,
    stillGoing: verdict.stillGoing,
    ...childrenFields(ended),
    // Whether there was anything left to stop. A run whose exit nobody collected, which is a
    // played run picked up after a reconnect and gone since, has no exit code and is over all
    // the same. Answering false there said a game had been ended that had ended itself. Read
    // before the stop and not off the exit code after it: the kill's exit lands while this answer
    // is being built, so the code was there for a run this very stop had ended, and on Linux the
    // answer said it had exited before the stop.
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

/** Drops the announcement under each of [param pids] that is a number, once its game is ended. */
async function dropTheAnnouncementsOf(pids: readonly (number | null)[]): Promise<void> {
  for (const pid of new Set(pids)) {
    if (pid !== null) {
      await announcementEnded(pid);
    }
  }
}

/** The fields of [param stopped] that say why a stop did not end or close the run, when they do. */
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
 * editor_run stop with a pid: a game of this project that no server here is holding, ended by its
 * number once its announcement and its command line both say it is this project's game.
 *
 * For the runs nothing names: one a server before a reconnect started and left no note for, or
 * one started some other way. Without this the only way to end one was to ask it to quit through
 * runtime_invoke, which a game held at a breakpoint or hung does not answer, and killing it by
 * hand is not something a caller should have to do to a game the harness launched.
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

/** The answer of editor_run stop for a game of this project stopped by its number. */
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

/** The first clause of the note for a game of this project stopped by its number, saying how it ended. */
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

/**
 * What the children of an announced game are listed under, as the run of a stop would be: the
 * game's own number, which is the only process there is here.
 */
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

/** Signals [param pid], and whether it took the signal rather than being gone in between. */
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
 * What [param run] has started for itself, read while it is still there to be asked about:
 * every process under the run's, to any depth, sorted into the games of the run's project and
 * the rest.
 *
 * Being under the run is the property a stranger's bench cannot have, and what says a process
 * is a game at all rather than whatever else a game might start is one of two things: it is
 * announced as a game of the project, or its command line is the project's engine run with
 * `--path` on the project. The second is for the bench whose workers announce nothing on
 * purpose: a project that keeps the runtime out of its benches, so that thirty-one workers do
 * not each bind a port, was the fan-out this argument was written for and the one it could not
 * reach, thirty engines named under childrenLeft as things that could not be told apart. The
 * engine is the executable of the run's own process or of one between the child and it, since a
 * worker is started with the game's own executable and a wrapper's name differs from it, and an
 * editor is refused whatever its path says.
 *
 * To any depth rather than one, because the process the run holds is not always the game: the
 * Windows console build is a wrapper whose child is the engine, and a worker the engine opens is
 * the wrapper's grandchild. The run's own game is not something it started, so it is neither
 * listed nor, when it is under the handle, taken for a worker. Under the game as well as under
 * the handle, since a run the editor plays has no handle and its game is all there is to list
 * under.
 *
 * A platform that would not list its processes, and a run with no process to list under, are
 * each said rather than read as a game that started nothing.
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
    // The engine is what the run's own process is, or what stands between this one and it: a
    // worker is started with the game's own executable, and a wrapper's name differs from it.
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

/**
 * Whether [param pid]'s command line says it is [param run]'s project's engine run on that
 * project: `--path` resolving to the project, no editor flag, and an executable named as one of
 * [param engines] is, or as the engine Godot's Windows console wrapper starts, since
 * `X_console.exe` is a wrapper that runs `X.exe` beside it. The reading when it is, null when
 * it is not or the run names no project to compare.
 */
function theProjectsEngine(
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
