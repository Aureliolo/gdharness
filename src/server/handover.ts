/** Taking the bridge port over from an older server, retrying it, and standing down for a newer one. */

import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../alive.js';
import type { ToolResponse } from '../answer-json.js';
import { announceBridge, announcementPath, readAnnouncement } from '../bridge-announce.js';
import { errorMessage } from '../errors.js';
import { usesTheEditor } from '../idle-close.js';
import { waitFromEnv } from '../launch.js';
import type { GodotServer } from '../server.js';
import { SERVER_VERSION } from '../server-version.js';

/** The state of this job on one server, made the first time it is asked for. */
class HandoverState {
  bridgeRetry: NodeJS.Timeout | null = null;
  successorWatch: NodeJS.Timeout | null = null;
  replacedAnswer: ToolResponse | null = null;
  /** [member editorCallsTaken] when the editor was last told calls are being made. */
  callsToldOf = 0;
  /** The predecessor that was still holding the configured port when the wait for it ran out. */
  notHandedOverBy: number | null = null;
}

const handoverStateStates = new WeakMap<GodotServer, HandoverState>();

export function handoverState(server: GodotServer): HandoverState {
  let state = handoverStateStates.get(server);
  if (state === undefined) {
    state = new HandoverState();
    handoverStateStates.set(server, state);
  }
  return state;
}

/**
 * How often the editor is told calls are being made, so a hidden one does not quit as unused while
 * the calls go to tools that never ask it anything. GDHARNESS_ACTIVITY_MS sets another.
 */
function activityMs(): number {
  return waitFromEnv('GDHARNESS_ACTIVITY_MS', 30_000);
}

/**
 * How often to ask again for a bridge port somebody else is holding.
 *
 * Two seconds: the wait is nearly always a server on its way out, which takes a moment, and the
 * cost of asking is one bind that fails immediately.
 */
export const BRIDGE_RETRY_MS = 2_000;

/**
 * How often a server asks whether its project has a newer one.
 *
 * A poll rather than a watch on the file, because the failure modes are not the same size: a watch
 * that misses its event never stands the server down at all, and a read that comes back torn or
 * unreadable is simply asked again ten seconds later.
 *
 * Ten seconds because what a superseded server is holding is the default bridge port, and an
 * editor with nothing announced falls into whoever has it. The cost is one small file read on an
 * unreferenced timer.
 */
const SUCCESSOR_CHECK_MS = 10_000;

/**
 * How long a replacement waits for its predecessor to let go of the configured bridge port before
 * taking another. The predecessor looks for a successor every `SUCCESSOR_CHECK_MS`, and then has
 * its shutdown to get through, so this covers one full check and the shutdown after it. It lets go
 * of the port as it begins to stand down, before its calls are answered.
 */
export const HANDOVER_MS = SUCCESSOR_CHECK_MS + 5_000;

/**
 * How long a server that has been replaced goes on answering calls with that, after letting go of
 * its port, before it exits. A call already sent when it began reaches it within this.
 */
const STAND_DOWN_MS = 3000;

/** The answer of every call a replaced server is asked, with [param successor], the server now serving. */
function replacedSaid(successor: number): string {
  return `This gdharness server was replaced by a newer one on the same project, pid ${String(successor)}, so call again.`;
}

/**
 * How often the port is asked for while waiting. The editor tries again a second after its socket
 * closes, so the port has to be taken well inside that.
 */
const HANDOVER_POLL_MS = 250;

/**
 * Waits for the server this one replaces to let go of the configured port, rather than moving.
 *
 * A reconnect starts the replacement while the old server still holds the port, so the
 * replacement took a free one instead, every other reconnect: the old server stood down seconds
 * later and left the configured port empty for the rest of the session, beside a pin in
 * `.mcp.json` that read as ignored. The old server stands down when the project's announcement
 * names another live server, so this one claims the announcement first, on the same port so a
 * connected editor has no new address to follow, and binds when the port comes free. The editor
 * reconnects to the same address when the old socket closes.
 *
 * Only for this project's own predecessor on the configured port. Anything else holding it is not
 * going to let go on being told, and the bridge moves as before. Neither is a predecessor that
 * does not stand down in time, as a hung one never does, and the bridge then moves and announces
 * where it went.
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
  handoverState(server).notHandedOverBy = taken ? null : announced.pid;
}

/**
 * Keeps asking for the bridge port, because the reason it is busy is nearly always temporary.
 *
 * One server owns the port and the rest get nothing, and the usual way that happens is a
 * harness reconnecting: the replacement starts while the server it replaces is still on its way
 * out. Binding once at startup made that permanent. The session then had every editor tool
 * refusing for the rest of its life, `editor_launch restart` among them, and the only way out
 * was somebody finding the old process and ending it by hand. Nothing should need that.
 *
 * It runs until it succeeds or the server stops, and unref'd, so it never holds the process
 * open on its own.
 */
export function keepTryingTheBridge(server: GodotServer): void {
  const state = handoverState(server);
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
    // Still somebody else's. The next tick asks again, and until then editor_status says so.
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

/**
 * Says where the bridge is, inside the project, so the editor can find it wherever it landed.
 *
 * Written after every start, which is what makes the newest server the one the editor ends up
 * on: an abandoned predecessor holding the old port has an older announcement, and the editor
 * moves off it by itself rather than waiting for somebody to end a process.
 */
export async function announceTheBridge(server: GodotServer): Promise<void> {
  if (server.ownProject === null) {
    return;
  }
  server.announcedAt = await announceBridge(server.ownProject, {
    host: server.godotBridge.getStatus().host,
    port: server.godotBridge.port,
    version: SERVER_VERSION,
  });
  watchForASuccessor(server);
}

export function stopTryingTheBridge(server: GodotServer): void {
  const state = handoverState(server);
  if (state.bridgeRetry !== null) {
    clearInterval(state.bridgeRetry);
    state.bridgeRetry = null;
  }
}

/**
 * Tells the connected editor, every [function activityMs], that calls using it or its game came
 * in since it was last told or are still being answered. A hidden editor counts its idle minutes
 * from what it last heard, and calls to other tools never reach it, so they do not count.
 */
export function tellTheEditorItIsInUse(server: GodotServer): void {
  const tell = setInterval(() => {
    const inUse = [...server.inFlight.values()].some((call) => usesTheEditor(call.tool));
    if (server.editorCallsTaken === handoverState(server).callsToldOf && !inUse) {
      return;
    }
    handoverState(server).callsToldOf = server.editorCallsTaken;
    server.godotBridge.noteActivity();
  }, activityMs());
  tell.unref();
}

/**
 * Stops this server once another one has taken over its project.
 *
 * A stdio server's life is its stdin, and there is a handler for the end of it. It never
 * arrives: a harness that reconnects spawns the replacement and leaves this process running as
 * its child, still holding the pipe open, so nothing here is ever told it is finished. Six of
 * them were found alive on one machine, one for every version a project had moved through in a
 * day, the oldest from nine hours earlier.
 *
 * None of them is reachable. The editor follows the announcement and the replacement has
 * rewritten it. What they do instead is worse than nothing: the first one started took the
 * default bridge port and the rest moved off it, so the oldest, most out of date server on the
 * machine is the one every editor with nothing announced falls back to, and it answers them.
 *
 * The announcement is the signal because it is already the one both sides read, and it carries
 * the process that wrote it. A successor has to still be running to count, so that a
 * replacement which died without withdrawing does not take the last server with it.
 */
function watchForASuccessor(server: GodotServer): void {
  if (server.ownProject === null || handoverState(server).successorWatch !== null) {
    return;
  }
  const watch = setInterval(() => {
    const successor = supersededBy(server);
    if (successor !== null) {
      void standDown(server, successor);
    }
  }, SUCCESSOR_CHECK_MS);
  // Never a reason on its own for the process to stay up.
  watch.unref();
  handoverState(server).successorWatch = watch;
}

/** The live server that has taken this project's announcement, or null while it is still ours. */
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
 * Stops this server for [param successor], the newer server of its project. The bridge port goes
 * first, so the successor takes the port it was configured with. Every call still running is
 * answered at once with the replacement, and so is every call arriving in the next
 * `STAND_DOWN_MS`, since each caller waits on this pipe until it is answered. Then it exits.
 */
async function standDown(server: GodotServer, successor: number): Promise<void> {
  if (handoverState(server).replacedAnswer !== null) {
    return;
  }
  console.error(
    `[SERVER] pid ${successor} now serves ${server.ownProject}, so this server is finished and is stopping.`,
  );
  server.noteTheEnd('superseded', { successor });
  const answer = server.createErrorResponse(replacedSaid(successor));
  handoverState(server).replacedAnswer = answer;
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
  const state = handoverState(server);
  if (state.successorWatch !== null) {
    clearInterval(state.successorWatch);
    state.successorWatch = null;
  }
}
