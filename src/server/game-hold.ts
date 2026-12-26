import type { ToolResponse } from '../answer-json.js';
import type { StoppedAt } from '../dap-client.js';
import type { GodotProcess } from '../godot-process.js';
import { askTheKeepersDebugger } from '../keeper-channel.js';
import { isRecord } from '../records.js';
import { type RuntimeEndpoint, runtimesAnnounced } from '../runtime-announcements.js';
import { runtimeRequest } from '../runtime-client.js';
import type { GodotServer } from '../server.js';
import { describeHalt, editorHasAnotherThan, HOLD_PING_MS } from './editor-connection.js';
import { isTheProcessOf } from './game-pick.js';
import { KEEPER_DEBUG_MS, keptRun } from './language-servers.js';
import { stillRunning } from './run-facts.js';
import { announcedPidOf, playedRun } from './run-identity.js';
import { runStillGoing } from './run-polling.js';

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

export async function keptHoldOn(server: GodotServer, endpoint: RuntimeEndpoint): Promise<StoppedAt | null> {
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

export async function holdOf(
  server: GodotServer,
  run: GodotProcess,
  going?: boolean,
): Promise<{ heldAt: StoppedAt | null | undefined; heldUnknown?: true; heldNote?: string }> {
  if (!(going ?? (await runStillGoing(server, run)))) {
    return { heldAt: null };
  }
  if (!run.throughEditor) {
    return { heldAt: run.keeper === undefined ? null : await keptHold(run.keeper) };
  }
  const session = server.dapClient;
  if (session?.holdIsKnown()) {
    return { heldAt: session.whereItStopped() };
  }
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

export async function refusedForAHeldGame(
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
