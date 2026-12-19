import { setTimeout as delay } from 'node:timers/promises';
import { alive } from '../alive.js';
import { announceBridge, announcementPath, readAnnouncement } from '../bridge-announce.js';
import { errorMessage } from '../errors.js';
import { usesTheEditorOf } from '../idle-close.js';
import { waitFromEnv } from '../launch.js';
import { callsInFlight, writeLifecycle } from '../lifecycle-log.js';
import type { GodotServer } from '../server.js';
import { SERVER_VERSION } from '../server-version.js';

export class HandoverState {
  bridgeRetry: NodeJS.Timeout | null = null;
  successorWatch: NodeJS.Timeout | null = null;
  stoodDownFor: number | null = null;
  callsToldOf = 0;
  notHandedOverBy: number | null = null;
}

function activityMs(): number {
  return waitFromEnv('GDHARNESS_ACTIVITY_MS', 30_000);
}

export const BRIDGE_RETRY_MS = 2_000;

const SUCCESSOR_CHECK_MS = 10_000;

export const HANDOVER_MS = SUCCESSOR_CHECK_MS + 5_000;

export function bridgeHeldElsewhereSaid(tool: string, holder: number): string {
  return `This gdharness server gave the editor bridge to pid ${String(holder)}, a newer server on the same project, so ${tool} cannot reach the editor from here. Reconnecting this server takes the bridge back.`;
}

const HANDOVER_POLL_MS = 250;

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

function watchForASuccessor(server: GodotServer): void {
  if (server.ownProject === null || server.handover.successorWatch !== null) {
    return;
  }
  const watch = setInterval(() => {
    const successor = supersededBy(server);
    if (server.handover.stoodDownFor === null) {
      if (successor !== null) {
        void standDown(server, successor);
      }
    } else if (successor === null) {
      void takeTheBridgeBack(server);
    } else {
      server.handover.stoodDownFor = successor;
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

async function standDown(server: GodotServer, successor: number): Promise<void> {
  server.handover.stoodDownFor = successor;
  console.error(
    `[SERVER] pid ${successor} now serves ${server.ownProject}, so this server gives up the editor bridge and keeps serving its client.`,
  );
  writeLifecycle('stoodDown', {
    project: server.ownProject,
    successor,
    inFlight: callsInFlight(server.inFlight.values()),
  });
  stopTryingTheBridge(server);
  try {
    await server.godotBridge.stop();
  } catch (error) {
    server.logDebug(`Godot bridge did not stop cleanly: ${errorMessage(error)}`);
  }
}

async function takeTheBridgeBack(server: GodotServer): Promise<void> {
  server.handover.stoodDownFor = null;
  keepTryingTheBridge(server);
  await tryTheBridgeAgain(server);
}

export function stopWatchingForASuccessor(server: GodotServer): void {
  const state = server.handover;
  if (state.successorWatch !== null) {
    clearInterval(state.successorWatch);
    state.successorWatch = null;
  }
}
