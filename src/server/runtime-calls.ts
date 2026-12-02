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

export class RuntimeCallState {
  readonly heldWhilePending = new Set<number>();
  readonly evaluatedWhilePending = new Set<number>();
  readonly callsOnGames = new Set<CallOnAGame>();
}

/** Deliberately lower than any game draws, so a game that stopped drawing is called stuck rather than waited on. */
const SLOWEST_FRAME_RATE = 20;

/** The capture's region in window pixels, whether it was cut, the project's draw size and the zoom, as the game said. */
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

interface CallOnAGame {
  readonly pid: number;
  readonly what: string;
  readonly alongside: Set<string>;
}

/** Said on an answer that overlapped another call on the same game, since a batch of calls made a wait look like stalled physics. */
const ALONGSIDE_NOTE =
  'Another call on this game was running while this one was: calls sent together run together and are answered as each finishes, so this answer is not from after the other. Send a call meant to come after another once that one has answered.';

/** Advice on a longer wait for a call that ran out of time: its own timeoutMs where the op takes one, read off its schema. */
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

/** The refusal for a runtime call when this server's run has ended, which the plain "start a game" sentence hides. */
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

export function runtimeTimeoutMs(): number {
  return waitFromEnv('GDHARNESS_RUNTIME_TIMEOUT_MS', 10_000);
}

/**
 * Where the game at [endpoint] is held, when it is the run the editor plays for this server and
 * the session has been told, else null. A session not told answers null whether held or not.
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

/** Where the keeper's debugger holds the game at [param endpoint], else null, so a breakpoint is said before the timeout. */
async function keptHoldOn(server: GodotServer, endpoint: RuntimeEndpoint): Promise<StoppedAt | null> {
  const kept = keptRun(server.runs.findLast((one) => isTheProcessOf(server, one, endpoint.pid)) ?? null);
  if (kept === null || announcedPidOf(server, kept) !== endpoint.pid) {
    return null;
  }
  return await keptHold(kept.keeper);
}

export async function keptHold(keeper: string): Promise<StoppedAt | null> {
  const answered = await askTheKeepersDebugger(keeper, { op: 'stack' }, KEEPER_DEBUG_MS);
  if ('unreached' in answered || !Array.isArray(answered['stack'])) {
    return null;
  }
  const top: unknown = answered['stack'][0];
  const held: unknown = answered['held'];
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
 * Whether an editor-played run is held at a breakpoint. A session connected after the stop never
 * learns it, so the runtime is asked once: a game with the addon answers a ping while running and
 * not while held. Without the addon the answer says it cannot tell.
 */
export async function holdOf(
  server: GodotServer,
  run: GodotProcess,
  going?: boolean,
): Promise<{ heldAt: StoppedAt | null | undefined; heldUnknown?: true; heldNote?: string }> {
  // A run that is over is held nowhere. Asked of the process before the session, since a game that quit
  // has no announcement to ask. A caller that just asked hands its answer in rather than asking twice.
  if (!(going ?? (await runStillGoing(server, run)))) {
    return { heldAt: null };
  }
  // A run started here is held by its keeper's debugger, which no editor session sees.
  if (!run.throughEditor) {
    return { heldAt: run.keeper === undefined ? null : await keptHold(run.keeper) };
  }
  const session = server.dapClient;
  if (session?.holdIsKnown()) {
    return { heldAt: session.whereItStopped() };
  }
  // The run's own announcement, tied now if not before: a picked-up run shares only the project with it.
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
 * Whether [param one] announced since [param run] started, so it can be that run's game. The run
 * stopped just before is still listed while its process dies and could pass for this one. The
 * run's own record of what was up before comes first, and the file's time serves a run without one.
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
 * when it has not by the end. Null when there is no such game or it has announced. Without this a
 * stop then a start refused the next call about the run just stopped.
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
  // Waited for only while it could still be booting. A game with its runtime off on purpose never
  // announces, and every call would otherwise sit out the whole timeout.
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
    // Through a call because a wait can overlap another call tying the run, and a second tie notes a second boot time.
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
 * One command to the running game, and its answer as a tool result. `op` and `projectPath` stay
 * with the server. A capture is answered through a file the server names, so the game cannot
 * point the reader at a path of its own, and the file is gone before the image is returned.
 */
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
  // A server set up for a project answers only about that project's game. A pid picks one game out
  // of several from one project, and with none given the run this server holds is the one meant.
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
  // Said when it was a choice, so a worker's answer is not read as the bench's.
  const ofProject = announced.running.filter(
    (one) => wanted === undefined || isSameDirectory(one.project.path, wanted),
  );
  const chosenAmongSeveral = own !== undefined && ofProject.length > 1;
  const answeredBy = chosenAmongSeveral ? { answeredBy: own } : {};

  // A game the session knows is held answers nothing, so say so at once. Knowledge, not a default:
  // a session opened after the stop asks nothing here.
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

/** A run from a git worktree is not of the project the server was set up for, so the call's own run decides. */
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
  const alongside = (): Record<string, unknown> =>
    onGame.alongside.size === 0 ? {} : { ranAlongside: [...onGame.alongside], alongsideNote: ALONGSIDE_NOTE };
  // A capture the wait ran out on still saves when the game gets to it, so the folder goes after the answer.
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
    // A request the wait ran out on is still going in the game, so it is pending rather than failed.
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

function refusedBeforeAsking(
  server: GodotServer,
  endpoint: RuntimeEndpoint,
  shot: { expectsScreenshot: boolean; saveTo: string | null; sendsThePicture: boolean },
): ToolResponse | null {
  const placeRefused = shot.expectsScreenshot
    ? captureTargetRefused(server, shot.saveTo, shot.sendsThePicture, [endpoint.project.path])
    : null;
  if (placeRefused !== null) {
    return placeRefused;
  }
  const staleNote = runtimeStaleNote(endpoint);
  return staleNote === undefined ? null : server.createErrorResponse(staleNote);
}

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

/** The reply is kept when it comes, so a call that outlived the wait is collected, not made again. */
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
  // The game times a call across a breakpoint it reached, so a short call can read as seconds.
  const held =
    server.runtimeCalls.heldWhilePending.delete(requestId) && payload['elapsed_usec'] !== undefined;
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
      // Sent only when asked for. The addon's default is true, unlike text, since a find means the node drawn or not.
      ...(includeHidden === undefined ? {} : { include_hidden: includeHidden }),
    },
    { tool: 'runtime_inspect', op: 'find', patience },
  );
}

export async function handleRuntimeWait(
  server: GodotServer,
  op: string,
  args: OperationParams,
): Promise<ToolResponse> {
  if (op === 'frames') {
    const frames = readPositiveNumber(args, 'frames') ?? 1;
    // Long enough for the frames themselves, counted at a rate below any running game, off the standing
    // patience since this op takes no `timeoutMs`.
    const waited = patienceForFrames(frames, runtimeTimeoutMs());
    return await handleRuntimeCommand(
      server,
      'wait_frames',
      { ...whichGame(args), frames },
      { tool: 'runtime_wait', op, patience: waited },
    );
  }
  if (op === 'seconds') {
    const seconds = args['seconds'] ?? 0;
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

async function handleSignalOrUntilWait(
  server: GodotServer,
  op: string,
  args: OperationParams,
  watch: number | undefined,
): Promise<ToolResponse> {
  const timeoutMs = readPositiveNumber(args, 'timeoutMs') ?? 5000;
  // A wait for words without a node searches the whole game, and a property belongs to one node.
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
    ...(readNonEmptyString(args, 'says') === undefined ? {} : { says: readNonEmptyString(args, 'says') }),
    ...(readBoolean(args, 'includeHidden') === undefined
      ? {}
      : { include_hidden: readBoolean(args, 'includeHidden') }),
    timeout_ms: timeoutMs,
  };
}

function screenshotScratchFor(expectsScreenshot: boolean): {
  screenshotDir: string | null;
  screenshotPath: string | null;
} {
  const screenshotDir = expectsScreenshot ? scratchDirectory('runtime-screenshot') : null;
  return { screenshotDir, screenshotPath: screenshotDir ? join(screenshotDir, 'capture.png') : null };
}

export function patienceForFrames(frames: number, atLeast: number): number {
  return Math.max(atLeast, (frames / SLOWEST_FRAME_RATE) * 1000 + atLeast);
}

/** Lifted in one place, so no site forgetting `pid` makes a tool refuse a bench's workers. */
export function whichGame(args: OperationParams): { projectPath: unknown; pid: unknown } {
  return { projectPath: args['projectPath'], pid: args['pid'] };
}

/** A run started here beside another project's editor is held by its keeper, so the editor's stop says nothing. */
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
