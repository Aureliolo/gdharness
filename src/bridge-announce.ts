import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { errorMessage } from './errors.js';
import { startTimesOf } from './process-children.js';
import { isRecord } from './records.js';
import { writeWholeAsync } from './whole-file.js';

/**
 * Where this server says its editor bridge is, so an editor can find it without an agreed port.
 *
 * Inside the project, not under TMP, which the harness and the editor's starter spell differently.
 * `.godot` is gitignored everywhere and not replaced wholesale by an install of ours.
 */
export function announcementPath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-bridge.json');
}

/** What the editor reads: enough to reach this bridge, and to tell a live one from a leftover. */
export interface BridgeAnnouncement {
  readonly protocol: number;
  readonly host: string;
  readonly port: number;
  readonly pid: number;
  readonly version: string;
  readonly startedAt: string;
}

/** Raised with the file, so a reader that stops understanding it can say so rather than guess. */
export const BRIDGE_ANNOUNCE_PROTOCOL = 1;

/** What the announcement says, or null when it is missing, unreadable or the wrong shape. */
export function readAnnouncement(path: string): BridgeAnnouncement | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed)) {
      return null;
    }
    const { protocol, host, port, pid, version, startedAt } = parsed;
    if (
      protocol !== BRIDGE_ANNOUNCE_PROTOCOL ||
      typeof host !== 'string' ||
      typeof port !== 'number' ||
      typeof pid !== 'number' ||
      typeof version !== 'string' ||
      typeof startedAt !== 'string'
    ) {
      return null;
    }
    return { protocol, host, port, pid, version, startedAt };
  } catch {
    return null;
  }
}

export interface AnnouncedServer {
  readonly version: string;
  readonly pid: number;
}

/**
 * The server [param announcement] describes, when the process under its pid could have written it.
 * [param startedAt] is that process's start, or undefined when gone or unknown. A pid is reused, so
 * it must predate the announcement, with a second of slack for platforms that report whole seconds.
 */
export function serverBehind(
  announcement: BridgeAnnouncement,
  startedAt: number | undefined,
): AnnouncedServer | null {
  if (startedAt === undefined) {
    return null;
  }
  const announcedAt = Date.parse(announcement.startedAt);
  if (Number.isNaN(announcedAt) || startedAt > announcedAt + 1000) {
    return null;
  }
  return { version: announcement.version, pid: announcement.pid };
}

/**
 * The server serving [param projectPath] right now, as its own announcement says, or null. `upgrade`
 * names it as the running one, since the version in a harness's config is that only after a reconnect.
 */
export async function serverServing(projectPath: string): Promise<AnnouncedServer | null> {
  const announcement = readAnnouncement(announcementPath(projectPath));
  if (announcement === null) {
    return null;
  }
  return serverBehind(announcement, (await startTimesOf([announcement.pid])).get(announcement.pid));
}

function announcementIsOurs(path: string): boolean {
  return readAnnouncement(path)?.pid === process.pid;
}

/** Writes where this bridge is. A failure is not fatal: the editor falls back to its configured port. */
export async function announceBridge(
  projectPath: string,
  bridge: { host: string; port: number; version: string },
): Promise<string | null> {
  const path = announcementPath(projectPath);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const announcement: BridgeAnnouncement = {
      protocol: BRIDGE_ANNOUNCE_PROTOCOL,
      host: bridge.host,
      port: bridge.port,
      pid: process.pid,
      version: bridge.version,
      startedAt: new Date().toISOString(),
    };
    if (!(await writeWholeAsync(path, `${JSON.stringify(announcement, null, 2)}\n`))) {
      console.error(`[SERVER] Could not announce the editor bridge at ${path}.`);
      return null;
    }
    return path;
  } catch (error) {
    console.error(`[SERVER] Could not announce the editor bridge at ${path}: ${errorMessage(error)}`);
    return null;
  }
}

/**
 * Takes the announcement down, only while it is still this process's own: a replaced server's path
 * now holds the replacement's file, and removing it would take the live bridge's address with it.
 */
export function withdrawBridge(path: string | null): void {
  if (path === null || !announcementIsOurs(path)) {
    return;
  }
  try {
    rmSync(path, { force: true });
  } catch (error) {
    console.error(`[SERVER] Could not withdraw the editor bridge announcement: ${errorMessage(error)}`);
  }
}
