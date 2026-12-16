/** Taking the bridge port over from an older server, retrying it, and standing down for a newer one. */

import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { announceBridge, announcementPath, readAnnouncement } from '../bridge-announce.js';
import { errorMessage } from '../errors.js';
import { usesTheEditorOf } from '../idle-close.js';
import { waitFromEnv } from '../launch.js';
import type { GodotServer } from '../server.js';
import { SERVER_VERSION } from '../server-version.js';

export class HandoverState {
  bridgeRetry: NodeJS.Timeout | null = null;
  successorWatch: NodeJS.Timeout | null = null;
  replacedAnswer: ToolResponse | null = null;
  callsToldOf = 0;
  notHandedOverBy: number | null = null;
}

/** A hidden editor quits as unused otherwise, while calls go to tools that never ask it anything. GDHARNESS_ACTIVITY_MS sets another. */
function activityMs(): number {
  return waitFromEnv('GDHARNESS_ACTIVITY_MS', 30_000);
}

/** The wait is nearly always a server on its way out, and a failed bind costs nothing. */
export const BRIDGE_RETRY_MS = 2_000;

/**
 * A poll rather than a watch, since a watch that misses its event never stands the server down, while a torn read
 * is asked again. Ten seconds because a superseded server holds the default bridge port, which editors fall into.
 */
const SUCCESSOR_CHECK_MS = 10_000;

/** One full check by the predecessor plus its shutdown. It lets go of the port as it begins to stand down. */
export const HANDOVER_MS = SUCCESSOR_CHECK_MS + 5_000;

/** A call already sent when it began reaches it within this. */
const STAND_DOWN_MS = 3000;

function replacedSaid(successor: number): string {
  return `This gdharness server was replaced by a newer one on the same project, pid ${String(successor)}, so call again.`;
}

/** The editor retries a second after its socket closes, so the port has to be taken well inside that. */
const HANDOVER_POLL_MS = 250;

/**
 * A replacement that took a free port left the configured one empty, so it claims the announcement first, on the
 * same port. Only this project's own predecessor: anything else, or one that does not stand down in time, makes
 * the bridge move and announce where it went.
 */
export async function takeOverFromAPredecessor(server: GodotServer): Promise<void> {
  if (server.ownProject === null) {
    return;
  }
  const wanted = server.godotBridge.configuredPort;
  const announced = readAnnouncement(announcementPath(server.ownProject));
  if (
    announced === null ||
    announced.pid === process.pid ||
    announced.port !== wanted ||
    !alive(announced.pid)
  ) {
    return;
  }
  server.handingOverFrom = announced.pid;
  server.announcedAt = await announceBridge(server.ownProject, {
    host: server.godotBridge.getStatus().host,
    port: wanted,
    version: SERVER_VERSION,
  });
  const until = Date.now() + HANDOVER_MS;
  let taken = false;
  while (!taken && Date.now() < until && !server.shutdownInitiated) {
    try {
      await server.godotBridge.start(false);
      taken = true;
      server.logDebug(`Took port ${wanted} over from pid ${announced.pid}`);
    } catch {
      await delay(HANDOVER_POLL_MS);
    }
  }
  server.handover.notHandedOverBy = taken ? null : announced.pid;
}

/**
 * Binding once made a busy port permanent for the session, usually after a harness reconnect. It runs until it
 * succeeds or the server stops, and unref'd so it never holds the process open.
 */
export function keepTryingTheBridge(server: GodotServer): void {
  const state = server.handover;
  if (state.bridgeRetry !== null || server.shutdownInitiated) {
    return;
  }
  const retry = setInterval(() => {
    void tryTheBridgeAgain(server);
  }, BRIDGE_RETRY_MS);
  retry.unref();
  state.bridgeRetry = retry;
}

async function tryTheBridgeAgain(server: GodotServer): Promise<void> {
  if (server.shutdownInitiated) {
    stopTryingTheBridge(server);
    return;
  }
  try {
    await server.godotBridge.start();
  } catch {
    return;
  }
  server.bridgeStartupError = null;
  stopTryingTheBridge(server);
  const bridgeStatus = server.godotBridge.getStatus();
  console.error(
    `[SERVER] Godot Editor Bridge came up on ${bridgeStatus.host}:${bridgeStatus.port}, and editor tools are live.`,
  );
  await announceTheBridge(server);
}

/** Written after every start, so the newest server is the one the editor ends up on and an older announcement is moved off. */
export async function announceTheBridge(server: GodotServer): Promise<void> {
  if (server.ownProject === null) {
    return;
  }
  server.announcedAt = await announceBridge(server.ownProject, {
    host: server.godotBridge.getStatus().host,
    port: server.godotBridge.port,
    version: SERVER_VERSION,
  });
  for (const folder of server.godotBridge.alsoServed) {
    await announceBridge(folder, {
      host: server.godotBridge.getStatus().host,
      port: server.godotBridge.port,
      version: SERVER_VERSION,
    });
  }
  watchForASuccessor(server);
}

export function stopTryingTheBridge(server: GodotServer): void {
  const state = server.handover;
  if (state.bridgeRetry !== null) {
    clearInterval(state.bridgeRetry);
    state.bridgeRetry = null;
  }
}

/** A hidden editor counts idle minutes from what it last heard, and calls to other tools never reach it. */
export function tellTheEditorItIsInUse(server: GodotServer): void {
  const tell = setInterval(() => {
    const editorProject = server.godotBridge.getStatus().projectPath;
    const inUse = [...server.inFlight.values()].some((call) =>
      usesTheEditorOf(call.tool, call.project ?? null, editorProject),
    );
    if (server.editorCallsTaken === server.handover.callsToldOf && !inUse) {
      return;
    }
    server.handover.callsToldOf = server.editorCallsTaken;
    server.godotBridge.noteActivity();
  }, activityMs());
  tell.unref();
}

/**
 * A stdio server's end-of-stdin never arrives when a harness reconnects and leaves this process as the child holding
 * the pipe, and such servers took the default bridge port that editors fall back to. The announcement is the signal
 * because both sides read it. A successor has to still be running to count, so one that died does not take this down.
 */
function watchForASuccessor(server: GodotServer): void {
  if (server.ownProject === null || server.handover.successorWatch !== null) {
    return;
  }
  const watch = setInterval(() => {
    const successor = supersededBy(server);
    if (successor !== null) {
      void standDown(server, successor);
    }
  }, SUCCESSOR_CHECK_MS);
  watch.unref();
  server.handover.successorWatch = watch;
}

function supersededBy(server: GodotServer): number | null {
  if (server.ownProject === null) {
    return null;
  }
  const announced = readAnnouncement(announcementPath(server.ownProject));
  if (announced === null || announced.pid === process.pid) {
    return null;
  }
  return alive(announced.pid) ? announced.pid : null;
}

/**
 * The bridge port goes first, so the successor takes its configured port. Calls running or arriving within
 * `STAND_DOWN_MS` are answered with the replacement, since each caller waits on this pipe.
 */
async function standDown(server: GodotServer, successor: number): Promise<void> {
  if (server.handover.replacedAnswer !== null) {
    return;
  }
  console.error(
    `[SERVER] pid ${successor} now serves ${server.ownProject}, so this server is finished and is stopping.`,
  );
  server.noteTheEnd('superseded', { successor });
  const answer = server.createErrorResponse(replacedSaid(successor));
  server.handover.replacedAnswer = answer;
  server.replaced.resolve(answer);
  stopWatchingForASuccessor(server);
  stopTryingTheBridge(server);
  try {
    await server.godotBridge.stop();
  } catch (error) {
    server.logDebug(`Godot bridge did not stop cleanly: ${errorMessage(error)}`);
  }
  await delay(STAND_DOWN_MS);
  await server.handleShutdown(`superseded by ${successor}`, 0);
}

export function stopWatchingForASuccessor(server: GodotServer): void {
  const state = server.handover;
  if (state.successorWatch !== null) {
    clearInterval(state.successorWatch);
    state.successorWatch = null;
  }
}
