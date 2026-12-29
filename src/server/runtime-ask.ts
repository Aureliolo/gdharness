import type { ToolResponse } from '../answer-json.js';
import type { RuntimeEndpoint } from '../runtime-announcements.js';
import { lateAnswer, runtimeRequest } from '../runtime-client.js';
import { discard } from '../scratch.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readBoolean, readPositiveNumber } from '../tool-args.js';
import { captureTargetRefused } from './capture.js';
import { sheetPathsOf } from './clip.js';
import { keptHoldOn } from './game-hold.js';
import { runtimeStaleNote } from './notes.js';
import { type Comparison, comparisonAsked, comparisonRefused } from './picture-baseline.js';
import { ALONGSIDE_NOTE, pictureAnswer, picturesAsked, screenshotScratchFor } from './runtime-pictures.js';
import { longerWaitNote } from './runtime-waits.js';

const BLOCKED_BY_THE_CODE =
  'The code is still holding the main thread, in a call timeoutMs cannot end: the game draws no frames and answers nothing else until it returns. editor_run stop ends the game.';

export class RuntimeCallState {
  readonly heldWhilePending = new Set<number>();
  readonly evaluatedWhilePending = new Set<number>();
  readonly callsOnGames = new Set<CallOnAGame>();
}

interface CallOnAGame {
  readonly pid: number;
  readonly what: string;
  readonly alongside: Set<string>;
}

export async function askTheGame(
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
  const { expectsSheets, expectsScreenshot } = picturesAsked(command, params);
  const saveTo = expectsScreenshot && typeof outputPath === 'string' ? outputPath : null;
  const sendsThePicture = readBoolean(callArgs, 'inline') !== false;
  const comparison = comparisonAsked(callArgs);
  const notAsked = refusedBeforeAsking(server, choice.endpoint, {
    expectsScreenshot,
    sheets: expectsSheets ? sheetPathsOf(params) : undefined,
    saveTo,
    sendsThePicture,
    comparison,
  });
  if (notAsked !== null) {
    return notAsked;
  }
  const { screenshotDir, screenshotPath } = screenshotScratchFor(expectsScreenshot);
  const refused = (message: string): ToolResponse => server.createErrorResponse(message);
  const onGame = startedCallOnAGame(server, choice.endpoint.pid, `${asked.tool} ${asked.op}`);
  const alongside = (): Record<string, unknown> =>
    onGame.alongside.size === 0 ? {} : { ranAlongside: [...onGame.alongside], alongsideNote: ALONGSIDE_NOTE };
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
    return pictureAnswer(server, payload, {
      expectsSheets,
      screenshotPath,
      saveTo,
      sendsThePicture,
      comparison,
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
  shot: {
    expectsScreenshot: boolean;
    sheets: ((path: string) => string[]) | undefined;
    saveTo: string | null;
    sendsThePicture: boolean;
    comparison: Comparison | null;
  },
): ToolResponse | null {
  const projects = [endpoint.project.path];
  const sends = shot.sendsThePicture || shot.comparison !== null;
  const placeRefused = shot.expectsScreenshot
    ? (captureTargetRefused(server, shot.saveTo, sends, projects, shot.sheets) ??
      comparisonRefused(server, shot.comparison, projects))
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
        ? `${reply.message} ${command === 'run_code' ? BLOCKED_BY_THE_CODE : longerWaitNote(asked.tool, asked.op, timeoutMs)}`
        : `The game is ${heldSince.description}, so it answers once it goes on: debug_control continue lets it go, and runtime_invoke op result with requestId ${requestId} then answers with what the call returned.`,
    ...extra,
  });
}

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
