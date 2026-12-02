/** Calls to a running game: holds, asking the game and its late answers. */

import { existsSync, statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { MAIN_SCENE, readBootNoteAsync, waitSizedTo } from '../boot-note.js';
import type { StoppedAt } from '../dap_client.js';
import { exitCodeText } from '../engine-run.js';
import type { EndedThrough, GodotProcess } from '../godot-process.js';
import { askTheKeepersDebugger } from '../keeper-channel.js';
import { waitFromEnv } from '../launch.js';
import { isSameDirectory } from '../paths.js';
import { isRecord } from '../records.js';
import {
  announcedSince,
  chooseRuntime,
  lateAnswer,
  type RuntimeEndpoint,
  runtimeRequest,
  runtimesAnnounced,
  type UnspokenRuntime,
} from '../runtime-client.js';
import { discard, scratchDirectory } from '../scratch.js';
import type { GodotServer } from '../server.js';
import { RUNTIME_SCRIPT } from '../setup.js';
import {
  asParams,
  type OperationParams,
  readBoolean,
  readNonEmptyString,
  readNumber,
  readPositiveNumber,
  readString,
} from '../tool-args.js';
import { argumentsOf, TOOL_SPECS } from '../tool-definitions.js';
import { captureSavedAndSent, captureTargetRefused } from './capture.js';
import { describeHalt, editorHasAnotherThan, HOLD_PING_MS } from './editor-connection.js';
import { ownGameAmong, ownGameThroughTheTree, theRunsAmong } from './game-adopt.js';
import { currentRun, isTheProcessOf } from './game-pick.js';
import { KEEPER_DEBUG_MS, keptRun } from './language-servers.js';
import { runtimeStaleNote } from './notes.js';
import { stillRunning } from './run-facts.js';
import { announcedPidOf, isTheGameOf, playedRun, refusedForAnotherServersGame, tie } from './run-identity.js';
import { runStillGoing } from './run-polling.js';

/** Calls waiting on a game, and the ones answered while it was held. */
export class RuntimeCallState {
  /** The pending calls answered while the kept game was held, whose timing counts the hold. */
  readonly heldWhilePending = new Set<number>();
  // The game hands the errors an evaluate raises to whatever call it is held inside.
  readonly evaluatedWhilePending = new Set<number>();
  /** The runtime calls being answered, each with the game it went to. */
  readonly callsOnGames = new Set<CallOnAGame>();
}

/**
 * The frame rate a wait counts at, which is deliberately lower than any game draws.
 *
 * Only a bound on patience: the answer comes when the frames have passed, whatever rate they
 * passed at. Twenty is slow enough to cover a game working through a day turn and fast enough
 * that a game which has stopped drawing is still called stuck rather than waited on for a minute.
 */
const SLOWEST_FRAME_RATE = 20;

/**
 * What part of the window a capture is and how it was enlarged, as the game said, for the answer's
 * text: the region in window pixels, whether it was cut to the window, the size the project draws
 * at when that is not the window's, and the zoom. Empty for a capture of the whole screen.
 */
export function captureDetail(payload: OperationParams): string {
  const parts: string[] = [];
  const region = payload['region'];
  if (isRecord(region)) {
    const at = (key: string): string => String(Math.round(Number(region[key]) * 100) / 100);
    parts.push(
      `of the window region at ${at('x')},${at('y')}, ${at('width')}x${at('height')} window pixels${
        payload['clipped'] === true ? ', clipped to the window' : ''
      }`,
    );
  }
  const drawnAt = payload['drawnAt'];
  if (isRecord(drawnAt)) {
    parts.push(
      `at the game's own pixels: it draws at ${String(drawnAt['width'])}x${String(drawnAt['height'])} and stretches that to its window`,
    );
  }
  if (typeof payload['zoom'] === 'number') {
    parts.push(`enlarged ${payload['zoom']} times`);
  }
  const note = typeof payload['note'] === 'string' ? `. ${payload['note']}` : '';
  return parts.length === 0 ? note : `, ${parts.join(', ')}${note}`;
}

/** A runtime call while it is being answered, and the others on the same game it overlapped. */
interface CallOnAGame {
  readonly pid: number;
  readonly what: string;
  readonly alongside: Set<string>;
}

/**
 * Said on an answer that overlapped another call on the same game. A harness sends a batch of tool
 * calls together, and a read, a 120-frame wait and a second read sent that way had the second read
 * answered during the wait: physics looked stalled for two seconds a wait, and a game was searched
 * for the fault for a day.
 */
const ALONGSIDE_NOTE =
  'Another call on this game was running while this one was: calls sent together run together and are answered as each finishes, so this answer is not from after the other. Send a call meant to come after another once that one has answered.';

/**
 * What would wait longer for a runtime call that ran out of time, for [param tool] [param op]
 * after [param waitedMs]: its own timeoutMs where the op takes one, read off its schema. The
 * pending answer told every call to pass timeoutMs, and runtime_wait frames, runtime_input and
 * runtime_capture refuse it, so the advice cost a refused call on a game that had stopped answering.
 */
export function longerWaitNote(tool: string, op: string, waitedMs: number): string {
  const spec = TOOL_SPECS.find((one) => one.name === tool);
  if (spec !== undefined && argumentsOf(spec, op).includes('timeoutMs')) {
    return 'timeoutMs waits longer next time.';
  }
  const how =
    tool === 'runtime_wait' && op === 'frames'
      ? `the wait is counted from the number of frames, at ${SLOWEST_FRAME_RATE} a second on top of GDHARNESS_RUNTIME_TIMEOUT_MS: a game drawing frames more slowly than that is waited on in fewer frames at a time, and a game inside one long frame, such as a long _ready, answers no call however few frames are asked for`
      : 'the wait is GDHARNESS_RUNTIME_TIMEOUT_MS, which is set in the environment the server is started with';
  return `${tool} ${op} takes no timeoutMs: it was given ${waitedMs}ms, and ${how}.`;
}

/**
 * What a runtime call is told when no game is running and the run this server started has ended.
 *
 * The plain refusal says to start a game or play one from the editor, which reads as though nothing
 * had ever run. A caller that had just stopped its run with editor_run stop, or whose game quit on
 * its own, was given the same sentence as one that never started any.
 */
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

/** How an ended run came to its end, as the clause that closes a runtime refusal. */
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

/** How long one runtime request may take. Ten seconds, unless the environment says otherwise. */
export function runtimeTimeoutMs(): number {
  return waitFromEnv('GDHARNESS_RUNTIME_TIMEOUT_MS', 10_000);
}

/**
 * Where the game at [endpoint] is held, when it is the run this server reports on and the
 * session has been told, else null.
 *
 * The session speaks for the run the editor is playing for this server and for no other game
 * on the machine, so a game announced by another project, or a run this server spawned, is
 * never read off it. And only knowledge counts: a session that has not been told answers null
 * here whether the game is held or not, and the caller goes on to ask the game itself.
 */
export function knownHoldOn(
  server: GodotServer,
  endpoint: RuntimeEndpoint,
  announced?: readonly RuntimeEndpoint[],
): StoppedAt | null {
  const run = playedRun(server);
  const session = server.dapClient;
  if (run === null || !run.throughEditor || !stillRunning(run) || session === null) {
    return null;
  }
  if (announcedPidOf(server, run, announced) !== endpoint.pid || !session.holdIsKnown()) {
    return null;
  }
  return session.whereItStopped();
}

/**
 * Where the game this server started is held by its keeper's debugger, when [param endpoint] is
 * that game and it is held. Null otherwise, and for a debugger that does not answer. The editor's
 * session says this of its game before a call goes, and a kept game said nothing: a call that met
 * a breakpoint waited out the whole runtime timeout, then said only that the game might be held.
 */
async function keptHoldOn(server: GodotServer, endpoint: RuntimeEndpoint): Promise<StoppedAt | null> {
  const kept = keptRun(server.runs.findLast((one) => isTheProcessOf(server, one, endpoint.pid)) ?? null);
  if (kept === null || announcedPidOf(server, kept) !== endpoint.pid) {
    return null;
  }
  return await keptHold(kept.keeper);
}

/**
 * Where the game that [param keeper] keeps is held by its debugger, in the shape the editor's
 * session reports a stop in. Null when it is running, or its debugger does not answer.
 */
export async function keptHold(keeper: string): Promise<StoppedAt | null> {
  const answered = await askTheKeepersDebugger(keeper, { op: 'stack' }, KEEPER_DEBUG_MS);
  if ('unreached' in answered || !Array.isArray(answered['stack'])) {
    return null;
  }
  const top: unknown = answered['stack'][0];
  const held: unknown = answered['held'];
  // The error that stopped it, Breakpoint, Paused or Stepped, or nothing for a stop asked for.
  const heldFor = isRecord(held) ? held['reason'] : undefined;
  const said = typeof heldFor === 'string' ? heldFor : '';
  const reason = { '': 'pause', Paused: 'pause', Breakpoint: 'breakpoint', Stepped: 'step' }[said];
  const frame = isRecord(top) ? top : null;
  const where =
    frame === null
      ? 'between frames'
      : `at ${String(frame['script'])}:${String(frame['line'])} in ${String(frame['name'])}`;
  return {
    reason: reason ?? 'exception',
    description: `held by its debugger ${where}${said === '' ? '' : ` (${said})`}`,
    text: reason === undefined ? said : '',
  };
}

/**
 * Whether an editor-played run is held at a breakpoint, from the session when it knows and from
 * the runtime when it does not.
 *
 * The debug session knows once it has been told by a `stopped` event, let the game go itself, or
 * found frames on attach. A session that connected after the stop is none of those: measured on a
 * real editor, the adapter answers such a session a thread and no frames while the game sits at
 * its breakpoint, and that is the session every replacement server has after a reconnect. Reading
 * its null as "running" is how a game that draws nothing and answers nothing was reported running,
 * and how `debug_state stack` refused with "running, not stopped" about a game that was stopped.
 *
 * The runtime can still tell. A game with the addon accepts a connection and answers a ping in
 * milliseconds while it runs, and accepts the connection and never answers while it is held,
 * which `editor_status` already reports per game. So when the session cannot say, the runtime is
 * asked once with a short wait, and its answer is recorded on the session so the next read does
 * not ask again. A game without the addon leaves the question open, and the answer says so
 * rather than guessing.
 */
export async function holdOf(
  server: GodotServer,
  run: GodotProcess,
  going?: boolean,
): Promise<{ heldAt: StoppedAt | null | undefined; heldUnknown?: true; heldNote?: string }> {
  // A run that is over is held nowhere. Asked of the process before the session, because a
  // session that never learned the hold has only the announcement to ask, and a game that has
  // quit has none: the answer was "cannot be told from here, a game that answers nothing is
  // held", about a run whose exit the same answer was reporting. Whether it is over is asked
  // the way `editor_output` asks it, of the editor for a run the editor plays, and a caller
  // that has just asked hands the answer in rather than asking twice: the record alone says a
  // played run is going for as long as it lasts, and editor_status carried that note beside
  // its own `processActive: false`.
  if (!(going ?? (await runStillGoing(server, run)))) {
    return { heldAt: null };
  }
  // A run started here is held by the debugger its keeper holds, which no session of the editor's
  // sees: a game sitting at a breakpoint was answered heldAt null while debug_state read its stack.
  if (!run.throughEditor) {
    return { heldAt: run.keeper === undefined ? null : await keptHold(run.keeper) };
  }
  const session = server.dapClient;
  if (session?.holdIsKnown()) {
    return { heldAt: session.whereItStopped() };
  }
  // The run's own announcement, tied now when it was not before: a run picked up before its
  // game announced has no number yet, and the project is the one fact the pick-up and the
  // announcement share.
  const its = announcedPidOf(server, run);
  const endpoint = its === undefined ? undefined : runtimesAnnounced().running.find((one) => one.pid === its);
  if (endpoint === undefined) {
    return {
      heldAt: undefined,
      heldUnknown: true,
      heldNote:
        'Whether this run is held at a breakpoint cannot be told from here: this server connected to the debugger after any stop, the adapter reports a stop only to the sessions connected when it happened, and the run has announced no runtime to ask instead. A game that draws nothing and answers nothing is held. debug_control continue lets a held game go.',
    };
  }
  const reply = await runtimeRequest(endpoint, 'ping', {}, HOLD_PING_MS);
  if (reply.ok) {
    session?.learnedRunning();
    return { heldAt: session?.whereItStopped() ?? null };
  }
  if (reply.reason === 'busy') {
    return {
      heldAt: {
        reason: 'unanswered',
        description: `the game accepted a runtime connection and did not answer a ping within ${HOLD_PING_MS}ms, which is what a game held at a breakpoint does, and what one stuck in a long frame does. This server connected to the debugger after the stop, so the adapter will not show it the stack. debug_control continue lets a held game go`,
        text: '',
      },
    };
  }
  return { heldAt: undefined, heldUnknown: true, heldNote: reply.message };
}

/**
 * Whether [param one] announced since [param run] started, so it can be that run's game.
 *
 * Only an announcement written since this run started can be its game. The run stopped just
 * before it is still listed while its process is dying (on Linux, until it is reaped), and it
 * is a game of the same project naming no editor, so it passed for this run's own: the call
 * went to it and met a closed port. The run's own record of what was up before it comes first,
 * as it does in announcedPidOf. The file's time is for a run started without one.
 */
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

/**
 * The run this server holds and its project, when the run is going, has not been tied to a game
 * and could announce one for [param projectPath], else null.
 */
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
    !existsSync(join(project, RUNTIME_SCRIPT)) ||
    !(await runStillGoing(server, run))
  ) {
    return null;
  }
  return { run, project };
}

/**
 * Waits for the game this server started to announce, when it is still coming up, and says so
 * when it has not by the end of the wait. Null when there is no such game, or it has announced.
 *
 * Issue #609: a stop and then a start straight away, and the next runtime_* call was refused with
 * "announced itself and its process is gone" about the run that had just been stopped, telling
 * the caller to start another while the new game was seconds from answering. With nothing
 * announced the refusal looked only at games that had gone, and the run this server holds, which
 * it had itself said may yet announce, was not asked about at all. A caller reaching for
 * runtime_wait here is asking to wait for exactly that game.
 */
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
  // Waited for only while it could still be booting: the wait a start gives this project, and
  // one call's timeout past that. A game that keeps its runtime off on purpose, as a project's
  // bench workers do, never announces, and every call against it would otherwise sit out the
  // whole timeout before saying so.
  const comingUpUntil =
    run.startedAt + waitSizedTo(await readBootNoteAsync(project, run.bootScene ?? MAIN_SCENE)) + budgetMs;
  const remaining = comingUpUntil - Date.now();
  if (remaining <= 0) {
    const seconds = Math.round((Date.now() - run.startedAt) / 1000);
    return `The game this server started (${which}) has been running for ${seconds}s and has not announced its runtime, so there is nothing to talk to. A game that keeps the runtime off, as a project's own loader can for some scenes, never announces. editor_output says what it has printed.`;
  }
  const fresh = await announcedSince(project, new Set(already.map((one) => one.pid)), {
    budgetMs: Math.min(budgetMs, remaining),
    // The run held, which this call took above: another call replacing it mid-wait replaces this.
    accept: (one) => isTheGameOf(server, run, one),
    giveUp: () => !server.runs.includes(run) || theEditorsSessionStoppedOn(server, run) || !stillRunning(run),
  });
  const endpoint = await theRunsAmong(server, run, fresh);
  if (fresh.length > 0 && endpoint === null) {
    // Several, and the tree told none of them as the run's: the choice after this names them.
    return null;
  }
  if (endpoint !== null) {
    // Through a call because the wait above can overlap another call tying the same run, and a
    // second tie would note a second, later boot time for it.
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

/**
 * One command to the running game, and its answer as a tool result.
 *
 * `op` and `projectPath` are the server's business and stay here: the first chose the
 * command, the second chooses the game when more than one is running. A capture is answered
 * through a file the server names, so a game cannot point the reader at a path of its own
 * choosing, and the file is gone again before the image is returned.
 */
export async function handleRuntimeCommand(
  server: GodotServer,
  command: string,
  args: unknown,
  asked: { tool: string; op: string; patience?: number },
): Promise<ToolResponse> {
  const timeoutMs = asked.patience ?? runtimeTimeoutMs();
  const callArgs = asParams(args);
  // inline is the server's to act on, so it is kept from the game with the rest of these.
  const { op: _op, projectPath, pid, outputPath, inline: _inline, ...params } = callArgs;
  const pidGiven = typeof pid === 'number';
  const aboutProject = typeof projectPath === 'string' ? projectPath : undefined;
  // With no pid the run meant is the one this server holds, and with several going none is.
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
  // A server set up for a project answers about that project's game and no other. Two
  // projects open in two harness sessions are two games announced on the same machine, and
  // without this the second one to start is a game this server would talk to as readily as
  // its own, with nothing in the answer saying which it reached. A pid picks one game out of
  // several running from one project, which is what a bench with workers is, and with none
  // given the game this server started or plays is the one meant when it is among them: a
  // caller who started a bench and asks about it was refused with "pass pid" the moment the
  // bench opened its first worker.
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
  // Said when it was a choice: several games of the project are running and this one was
  // taken for being the run this server holds, which a caller reading a worker's answer as the
  // bench's would otherwise have no way to see.
  const ofProject = announced.running.filter(
    (one) => wanted === undefined || isSameDirectory(one.project.path, wanted),
  );
  const chosenAmongSeveral = own !== undefined && ofProject.length > 1;
  const answeredBy = chosenAmongSeveral ? { answeredBy: own } : {};

  // A game the session knows is held answers nothing, and what a caller got for asking was the
  // whole runtime timeout, ten seconds, and then a guess that it may be paused at a breakpoint.
  // The session was told, so it says so at once and says what lets the game go. Knowledge and
  // not a default: a session opened after the stop has not been told and asks nothing here.
  const heldRefusal = await refusedForTheGameChosen(server, choice.endpoint, announced.running);
  if (heldRefusal !== null) {
    return heldRefusal;
  }
  return await askTheGame(server, command, {
    endpoint: choice.endpoint,
    params,
    callArgs,
    outputPath,
    timeoutMs,
    asked,
    own,
    chosenAmongSeveral,
    answeredBy,
  });
}

/**
 * The folder of the game a runtime call naming no project means: the run of [param pid], else the
 * run this server holds while it goes. A run from a git worktree is not of the project the server
 * was set up for, and without this a bare call went to the main checkout's game and a pid of the
 * worktree's game was refused as another project's.
 */
function projectOfTheRunMeant(server: GodotServer, pid: unknown, held: GodotProcess | null): string | null {
  if (typeof pid === 'number') {
    return server.runs.findLast((one) => isTheProcessOf(server, one, pid))?.projectPath ?? null;
  }
  return stillRunning(held) ? (held?.projectPath ?? null) : null;
}

/** The refusal for a runtime call whose game is another live server's or is held by a debugger, or null. */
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

/** The refusal for a runtime call when the game it names is held by a debugger, or null. */
async function refusedForAHeldGame(
  server: GodotServer,
  endpoint: RuntimeEndpoint,
  running: readonly RuntimeEndpoint[],
): Promise<ToolResponse | null> {
  const held = knownHoldOn(server, endpoint, running);
  if (held !== null) {
    return server.createErrorResponse(
      `The game (pid ${endpoint.pid}) is held by the editor's debugger, ${describeHalt(held)}, and answers no runtime call while it is.`,
      [
        'debug_control continue lets it go, after which this call answers',
        'debug_state stack reads where it is held, and debug_state scopes what it is holding there',
        'editor_output says heldAt for the run, and editor_run stop ends it',
      ],
    );
  }
  const keptHeld = await keptHoldOn(server, endpoint);
  if (keptHeld === null) {
    return null;
  }
  return server.createErrorResponse(
    `The game (pid ${endpoint.pid}) is ${keptHeld.description}, and answers no runtime call while it is.`,
    [
      'debug_control continue lets it go, after which this call answers',
      'debug_state stack reads where it is held, and debug_state variables what it is holding there',
      'editor_run stop ends it',
    ],
  );
}

/**
 * The refusal for a runtime call that found no game to talk to: the run this server held having
 * ended when nothing is announced, else [param problem].
 */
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

/** The command put to the chosen game and its answer, with a screenshot saved and sent where one is expected. */
async function askTheGame(
  server: GodotServer,
  command: string,
  call: {
    endpoint: RuntimeEndpoint;
    params: Record<string, unknown>;
    callArgs: OperationParams;
    outputPath: unknown;
    timeoutMs: number;
    asked: { tool: string; op: string; patience?: number };
    own: number | undefined;
    chosenAmongSeveral: boolean;
    answeredBy: Record<string, unknown>;
  },
): Promise<ToolResponse> {
  const { params, callArgs, outputPath, timeoutMs, asked, own, chosenAmongSeveral, answeredBy } = call;
  const choice = { endpoint: call.endpoint };
  const expectsScreenshot = command === 'capture_screenshot' || command === 'capture_viewport';
  // Checked before the game is asked, so a refused place costs no capture.
  const saveTo = expectsScreenshot && typeof outputPath === 'string' ? outputPath : null;
  const sendsThePicture = readBoolean(callArgs, 'inline') !== false;
  const notAsked = refusedBeforeAsking(server, choice.endpoint, {
    expectsScreenshot,
    saveTo,
    sendsThePicture,
  });
  if (notAsked !== null) {
    return notAsked;
  }
  const { screenshotDir, screenshotPath } = screenshotScratchFor(expectsScreenshot);
  const refused = (message: string): ToolResponse => server.createErrorResponse(message);
  const onGame = startedCallOnAGame(server, choice.endpoint.pid, `${asked.tool} ${asked.op}`);
  // Read as the answer is made, since a call that starts after this one adds itself here.
  const alongside = (): Record<string, unknown> =>
    onGame.alongside.size === 0 ? {} : { ranAlongside: [...onGame.alongside], alongsideNote: ALONGSIDE_NOTE };
  // A capture the wait ran out on still saves into its folder when the game gets to it, so the
  // folder goes once the game has answered rather than when the wait ends.
  let savedLater = false;
  try {
    const reply = await runtimeRequest(
      choice.endpoint,
      command,
      screenshotPath ? { ...params, output_path: screenshotPath } : params,
      timeoutMs,
      expectsScreenshot ? () => discard(screenshotDir) : 'keep',
    );
    savedLater = !reply.ok && reply.stillWithTheGame === true;
    // A request the wait ran out on is still going in the game, so it is answered as pending
    // rather than as a failure: the call has not failed, and a caller told it had repeated calls
    // that had already run.
    if (!reply.ok && reply.requestId !== undefined) {
      return await pendingAnswer(server, choice.endpoint, reply, {
        command,
        timeoutMs,
        asked,
        extra: { ...answeredBy, ...alongside() },
      });
    }
    if (!reply.ok) {
      return refused(reply.message);
    }

    const { id: _id, ...payload } = reply.payload;
    if (!expectsScreenshot) {
      return server.jsonTextResponse({ ...payload, ...answeredBy, ...alongside() });
    }

    return screenshotAnswer(server, payload, {
      screenshotPath,
      saveTo,
      sendsThePicture,
      fromPid: chosenAmongSeveral ? own : undefined,
      ranWith: [...onGame.alongside],
    });
  } finally {
    server.runtimeCalls.callsOnGames.delete(onGame);
    if (!savedLater) {
      discard(screenshotDir);
    }
  }
}

/** The refusal for a call that must not reach the game (a refused capture place, another release's runtime), or null. */
function refusedBeforeAsking(
  server: GodotServer,
  endpoint: RuntimeEndpoint,
  shot: { expectsScreenshot: boolean; saveTo: string | null; sendsThePicture: boolean },
): ToolResponse | null {
  // Checked before the game is asked, so a refused place costs no capture.
  const placeRefused = shot.expectsScreenshot
    ? captureTargetRefused(server, shot.saveTo, shot.sendsThePicture, [endpoint.project.path])
    : null;
  if (placeRefused !== null) {
    return placeRefused;
  }
  // The game is not asked: an answer from another release's runtime is that release's answer.
  const staleNote = runtimeStaleNote(endpoint);
  return staleNote === undefined ? null : server.createErrorResponse(staleNote);
}

/** A call now running on the game with this pid, noted beside every call already running on it. */
function startedCallOnAGame(server: GodotServer, pid: number, what: string): CallOnAGame {
  const onGame: CallOnAGame = { pid, what, alongside: new Set() };
  for (const other of server.runtimeCalls.callsOnGames) {
    if (other.pid === onGame.pid) {
      other.alongside.add(onGame.what);
      onGame.alongside.add(other.what);
    }
  }
  server.runtimeCalls.callsOnGames.add(onGame);
  return onGame;
}

/** The pending answer for a request the wait ran out on, noting a breakpoint the call itself reached. */
async function pendingAnswer(
  server: GodotServer,
  endpoint: RuntimeEndpoint,
  reply: { message: string; requestId?: number },
  call: {
    command: string;
    timeoutMs: number;
    asked: { tool: string; op: string; patience?: number };
    extra: Record<string, unknown>;
  },
): Promise<ToolResponse> {
  const { command, timeoutMs, asked, extra } = call;
  const requestId = reply.requestId;
  // The call itself can be what reached the breakpoint, which no check before it could see.
  const heldSince = await keptHoldOn(server, endpoint);
  if (heldSince !== null && requestId !== undefined) {
    server.runtimeCalls.heldWhilePending.add(requestId);
  }
  return server.jsonTextResponse({
    pending: true,
    requestId,
    command,
    waitedMs: timeoutMs,
    ...(heldSince === null ? {} : { heldAt: heldSince }),
    note:
      heldSince === null
        ? `${reply.message} ${longerWaitNote(asked.tool, asked.op, timeoutMs)}`
        : `The game is ${heldSince.description}, so it answers once it goes on: debug_control continue lets it go, and runtime_invoke op result with requestId ${requestId} then answers with what the call returned.`,
    ...extra,
  });
}

/** The answer to a screenshot call: the capture checked, saved where asked and described. */
function screenshotAnswer(
  server: GodotServer,
  payload: Record<string, unknown>,
  shot: {
    screenshotPath: string | null;
    saveTo: string | null;
    sendsThePicture: boolean;
    fromPid: number | undefined;
    ranWith: string[];
  },
): ToolResponse {
  const { screenshotPath, saveTo, sendsThePicture, fromPid, ranWith } = shot;
  const returnedPath = readString(payload, 'path');
  if (readString(payload, 'type') !== 'screenshot_file' || !returnedPath || !screenshotPath) {
    return server.createErrorResponse(`The game answered a capture with ${JSON.stringify(payload)}`);
  }
  if (normalize(returnedPath) !== normalize(screenshotPath)) {
    return server.createErrorResponse(
      `Rejected screenshot file path outside the managed capture path: '${returnedPath}'`,
    );
  }
  const dimensions = `${readNumber(payload, 'width') ?? 0}x${readNumber(payload, 'height') ?? 0} ${
    readString(payload, 'format') ?? 'unknown'
  }`;
  const kept = captureSavedAndSent(
    server,
    screenshotPath,
    saveTo,
    sendsThePicture,
    readString(payload, 'jpegPath'),
  );
  if (!kept.ok) {
    return kept.response;
  }
  return {
    content: [
      {
        type: 'text',
        text: `Screenshot captured: ${dimensions}${fromPid === undefined ? '' : ` from pid ${fromPid}, the game this server holds`}${captureDetail(payload)}${kept.said}${ranWith.length === 0 ? '' : `\n\nRan alongside ${ranWith.join(', ')}. ${ALONGSIDE_NOTE}`}`,
      },
      ...kept.images,
    ],
  };
}

/**
 * runtime_invoke result: what became of a request whose wait ran out, by the id its pending
 * answer gave.
 *
 * The reply is kept when it comes, so a call that outlived the wait is collected rather than made
 * again to find out what it did.
 */
export function handleLateAnswer(server: GodotServer, args: OperationParams): ToolResponse {
  const requestId = readPositiveNumber(args, 'requestId') ?? 0;
  const late = lateAnswer(requestId);
  if (late === undefined) {
    return server.createErrorResponse(
      `No request ${requestId} is waiting to be collected here: an id is kept only from a pending answer this server gave, and only for its fifty most recent.`,
    );
  }
  if (late.state === 'waiting') {
    return server.jsonTextResponse({
      pending: true,
      requestId,
      command: late.command,
      sentAgoMs: Date.now() - late.sentAt,
      note: 'The game has not answered it yet. It is still being listened for, and this answers with the reply once it comes.',
    });
  }
  if (late.state === 'never') {
    return server.createErrorResponse(
      `Request ${requestId} ('${late.command}') got no answer: ${late.why} Read the state back to see whether it ran.`,
    );
  }
  const reply = late.reply;
  if (!reply.ok) {
    return server.createErrorResponse(
      `Request ${requestId} ('${late.command}') was answered with a refusal: ${reply.message}`,
    );
  }
  const { id: _id, ...payload } = reply.payload;
  // The game times a call from its start to its end, and a breakpoint the call reached held the
  // game in between, so a call of three lines read as fourteen seconds.
  const held =
    server.runtimeCalls.heldWhilePending.delete(requestId) && payload['elapsed_usec'] !== undefined;
  // The game leaves errors out of an answer that raised none.
  const evaluated =
    server.runtimeCalls.evaluatedWhilePending.delete(requestId) && payload['errors'] !== undefined;
  return server.jsonTextResponse({
    ...payload,
    requestId,
    answeredAfterMs: late.answeredAt - late.sentAt,
    ...(held
      ? {
          elapsedNote:
            'The game was held by its debugger while this call ran, and elapsed_usec runs from the start of the call to its end, so it counts the time held as well as the call.',
        }
      : {}),
    ...(evaluated
      ? {
          errorsNote:
            "debug_state evaluate ran while the game was held inside this call, and the game counts what an evaluate raises as raised by the call it is held in, so errors can hold an expression's failure as well as the call's own.",
        }
      : {}),
  });
}

/** runtime_inspect find: only the filters that were given are sent, so the game decides. */
export async function handleFindRuntimeNodes(
  server: GodotServer,
  args: OperationParams,
  patience: number,
): Promise<ToolResponse> {
  const filters: Record<string, unknown> = {};
  const className = readNonEmptyString(args, 'className');
  const script = readNonEmptyString(args, 'script');
  const namePattern = readNonEmptyString(args, 'namePattern');
  const group = readNonEmptyString(args, 'group');
  const says = readNonEmptyString(args, 'says');
  if (className !== undefined) filters['class'] = className;
  if (script !== undefined) filters['script'] = script;
  if (namePattern !== undefined) filters['name'] = namePattern;
  if (group !== undefined) filters['group'] = group;
  if (says !== undefined) filters['says'] = says;
  if (Object.keys(filters).length === 0) {
    return server.createErrorResponse(
      'runtime_inspect find needs at least one of className, script, namePattern, group, says.',
    );
  }
  // One property off every node found, when the caller names one. A panel of a dozen labels is
  // one question and was a dozen calls: find the labels, then read each one, by which time the
  // panel had been rebuilt and half the paths were gone.
  const property = readNonEmptyString(args, 'property');
  const includeHidden = readBoolean(args, 'includeHidden');
  return await handleRuntimeCommand(
    server,
    'find_nodes',
    {
      ...filters,
      ...whichGame(args),
      root: readNonEmptyString(args, 'nodePath') ?? '/root',
      limit: readPositiveNumber(args, 'limit') ?? 100,
      ...(property === undefined ? {} : { property }),
      // Sent only when asked for, so what goes over the wire stays what the caller named. The
      // default lives on the addon side and is true there, unlike the same argument on text: a
      // find names a class or a group and means the node whether or not it is drawn, while text
      // is what somebody reads off the screen.
      ...(includeHidden === undefined ? {} : { include_hidden: includeHidden }),
    },
    { tool: 'runtime_inspect', op: 'find', patience },
  );
}

/**
 * runtime_wait: the game is given as long as the wait asks for, and a little longer for the
 * answer to travel, before it is called busy.
 */
export async function handleRuntimeWait(
  server: GodotServer,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  if (op === 'frames') {
    const frames = readPositiveNumber(args, 'frames') ?? 1;
    // Long enough for the frames themselves, which the flat patience is not: 600 frames is ten
    // seconds at sixty a second and the answer arrived as the call gave up on it, twice in one
    // session. Counted at a rate no game running at all falls under, because a game busy enough
    // to be worth waiting on is exactly the one drawing slowly. Off the standing patience rather
    // than off `timeoutMs`, which this op does not take: how long a run of frames is worth
    // waiting for is the count, and a second knob on it is one nobody could set correctly.
    const waited = patienceForFrames(frames, runtimeTimeoutMs());
    return await handleRuntimeCommand(
      server,
      'wait_frames',
      { ...whichGame(args), frames },
      { tool: 'runtime_wait', op, patience: waited },
    );
  }
  if (op === 'seconds') {
    // As given, so a refusal names the value that was sent rather than a default.
    const seconds = args['seconds'] ?? 0;
    // As long as the game takes at its own time scale, which only the game knows and caps at the
    // ceiling a wait has, and the standing patience on top for the answer to arrive.
    return await handleRuntimeCommand(
      server,
      'wait_seconds',
      { ...whichGame(args), seconds },
      { tool: 'runtime_wait', op, patience: 120_000 + runtimeTimeoutMs() },
    );
  }

  if (op === 'watch') {
    const property = readNonEmptyString(args, 'property');
    if (property === undefined && readNonEmptyString(args, 'signal') === undefined) {
      return server.createErrorResponse(
        'runtime_wait watch needs signal, to record a signal, or property, to record a property every frame.',
      );
    }
    return await handleRuntimeCommand(
      server,
      'watch_signal',
      {
        ...whichGame(args),
        path: readNonEmptyString(args, 'nodePath') ?? '',
        signal: readString(args, 'signal') ?? '',
        ...(property === undefined ? {} : { property }),
      },
      { tool: 'runtime_wait', op },
    );
  }
  const watch = readPositiveNumber(args, 'watch');
  if (op === 'recorded') {
    if (watch === undefined) {
      return server.createErrorResponse(
        'runtime_wait recorded needs watch, the number runtime_wait watch answered for a property.',
      );
    }
    return await handleRuntimeCommand(
      server,
      'watch_recorded',
      { ...whichGame(args), watch },
      { tool: 'runtime_wait', op },
    );
  }
  return await handleSignalOrUntilWait(server, op, args, watch);
}

/** runtime_wait signal and until: a signal or a property waited for, in the game, up to the timeout. */
async function handleSignalOrUntilWait(
  server: GodotServer,
  op: string,
  args: OperationParams,
  watch: number | undefined,
): Promise<ToolResponse> {
  const timeoutMs = readPositiveNumber(args, 'timeoutMs') ?? 5000;
  // The op's requiresOneOf has been checked: a wait for words without a node searches the whole
  // game, and a property belongs to one node, so a wait for one names it.
  const nodePath = readNonEmptyString(args, 'nodePath') ?? '/root';
  const patience = Math.max(runtimeTimeoutMs(), timeoutMs + 5000);
  return op === 'signal'
    ? await handleRuntimeCommand(
        server,
        'wait_signal',
        {
          ...whichGame(args),
          path: nodePath,
          signal: readString(args, 'signal') ?? '',
          timeout_ms: timeoutMs,
          ...(watch === undefined ? {} : { watch }),
        },
        { tool: 'runtime_wait', op, patience },
      )
    : await handleRuntimeCommand(server, 'wait_until', waitUntilArguments(args, nodePath, timeoutMs), {
        tool: 'runtime_wait',
        op,
        patience,
      });
}

/** The arguments of a wait_until sent to the game for [param nodePath], with only the optional ones that were given. */
function waitUntilArguments(
  args: OperationParams,
  nodePath: string,
  timeoutMs: number,
): Record<string, unknown> {
  return {
    ...whichGame(args),
    path: nodePath,
    property: readString(args, 'property') ?? '',
    value: args['value'],
    ...(readString(args, 'compare') === undefined ? {} : { compare: readString(args, 'compare') }),
    // Only when asked for, so a caller waiting on a property is not also asking about
    // words: the game reads whichever of the two it was given and refuses neither.
    ...(readNonEmptyString(args, 'says') === undefined ? {} : { says: readNonEmptyString(args, 'says') }),
    ...(readBoolean(args, 'includeHidden') === undefined
      ? {}
      : { include_hidden: readBoolean(args, 'includeHidden') }),
    timeout_ms: timeoutMs,
  };
}

/** The call an editor_rescan answers. */
/** A scratch folder for the capture of a screenshot call, and the file in it, or null for both when no capture is expected. */
function screenshotScratchFor(expectsScreenshot: boolean): {
  screenshotDir: string | null;
  screenshotPath: string | null;
} {
  const screenshotDir = expectsScreenshot ? scratchDirectory('runtime-screenshot') : null;
  return { screenshotDir, screenshotPath: screenshotDir ? join(screenshotDir, 'capture.png') : null };
}

/**
 * How long a wait of this many frames is given before the game is called stuck, which is never
 * less than [param atLeast], the patience every other command gets.
 */
export function patienceForFrames(frames: number, atLeast: number): number {
  return Math.max(atLeast, (frames / SLOWEST_FRAME_RATE) * 1000 + atLeast);
}

/**
 * The two arguments that pick a game for a runtime command, carried as the caller gave them.
 *
 * Every runtime tool takes them and every op forwards them, so they are lifted off the call in
 * one place rather than named at each of the thirteen sites, where one site forgetting `pid`
 * would be a tool that refuses a bench's workers while the others answer.
 */
export function whichGame(args: OperationParams): { projectPath: unknown; pid: unknown } {
  return { projectPath: args['projectPath'], pid: args['pid'] };
}

/**
 * Whether the editor on the bridge has a project open other than [param projectPath]. Such an
 * editor plays only its own project, so a start for this one is a game of its own, and nothing is
 * asked of the editor on its behalf.
 */
/**
 * Whether the editor's debug session is stopped, as far as [param run] is concerned. A run started
 * here beside an editor of another project is held by its keeper, so a stop in the editor's own
 * play says nothing about it.
 */
export function theEditorsSessionStoppedOn(server: GodotServer, run: GodotProcess | null): boolean {
  if (
    run !== null &&
    !run.throughEditor &&
    run.projectPath !== null &&
    editorHasAnotherThan(server, run.projectPath)
  ) {
    return false;
  }
  return server.dapClient?.isStopped() === true;
}
