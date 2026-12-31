import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { errorMessage } from './errors.js';
import { startTimesOf } from './process-children.js';
import { isRecord } from './records.js';
import { writeWholeAsync } from './whole-file.js';

export function announcementPath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-bridge.json');
}

export interface BridgeAnnouncement {
  readonly protocol: number;
  readonly host: string;
  readonly port: number;
  readonly pid: number;
  readonly version: string;
  readonly startedAt: string;
}

export const BRIDGE_ANNOUNCE_PROTOCOL = 1;

export const BRIDGE_KEY = randomBytes(32).toString('hex');
export const BRIDGE_KEY_HEADER = 'x-gdharness-key';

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

export async function announceBridge(
  projectPath: string,
  bridge: { host: string; port: number; version: string },
): Promise<string | null> {
  const path = announcementPath(projectPath);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const announcement: BridgeAnnouncement & { key: string } = {
      key: BRIDGE_KEY,
      protocol: BRIDGE_ANNOUNCE_PROTOCOL,
      host: bridge.host,
      port: bridge.port,
      pid: process.pid,
      version: bridge.version,
      startedAt: new Date().toISOString(),
    };
    if (!(await writeWholeAsync(path, `${JSON.stringify(announcement, null, 2)}\n`, 0o600))) {
      console.error(`[SERVER] Could not announce the editor bridge at ${path}.`);
      return null;
    }
    return path;
  } catch (error) {
    console.error(`[SERVER] Could not announce the editor bridge at ${path}: ${errorMessage(error)}`);
    return null;
  }
}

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
