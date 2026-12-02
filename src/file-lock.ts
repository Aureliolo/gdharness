/**
 * Lock files naming their holder, `{"pid": 1234, "started": <ms since epoch>}`, unlike the OS locks of
 * `os-lock.ts`. A lock is free once no process has the pid, or one started over START_TOLERANCE_MS away
 * from the time named, or it stays empty UNWRITTEN_MS. A free lock is taken over under `<lock>.steal`,
 * so two takers cannot remove each other's fresh lock.
 */

import { rmSync, statSync } from 'node:fs';
import process from 'node:process';
import { startTimesOf } from './process-children.js';

const START_TOLERANCE_MS = 2000;
const UNWRITTEN_MS = 10_000;

export interface LockHolder {
  readonly pid: number;
  readonly started: number;
}

export function holderOf(content: string): LockHolder | null {
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }
    const { pid, started } = parsed as { pid?: unknown; started?: unknown };
    return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && typeof started === 'number'
      ? { pid, started }
      : null;
  } catch {
    return null;
  }
}

/**
 * [param startOf] answers undefined where the platform will not say, which leaves a live pid holding
 * the lock: a lock wrongly kept costs a wait, one wrongly freed a second holder.
 */
export function lockIsFree(
  content: string,
  writtenAt: number,
  now: number,
  isAlive: (pid: number) => boolean,
  startOf: (pid: number) => number | undefined,
): boolean {
  const holder = holderOf(content);
  if (holder === null) {
    return now - writtenAt > UNWRITTEN_MS;
  }
  if (!isAlive(holder.pid)) {
    return true;
  }
  const started = startOf(holder.pid);
  return started !== undefined && Math.abs(started - holder.started) > START_TOLERANCE_MS;
}

export async function ownStart(): Promise<number> {
  const said = (await startTimesOf([process.pid])).get(process.pid);
  return said ?? Math.round(Date.now() - process.uptime() * 1000);
}

/**
 * Removes [param lock] once [param gone] holds, under its steal file. [param make] makes a file for this
 * process: the steal file, and the lock again on [param retake] unless [param makeLock] does. Tries once.
 */
export async function takenOverUnderSteal(
  lock: string,
  gone: () => Promise<boolean>,
  make: (path: string) => boolean,
  retake = true,
  makeLock = make,
): Promise<boolean> {
  if (!(await gone())) {
    return false;
  }
  const steal = `${lock}.steal`;
  if (!make(steal)) {
    try {
      if (Date.now() - statSync(steal).mtimeMs > UNWRITTEN_MS) {
        rmSync(steal, { force: true });
      }
    } catch {
      // Gone between the two, which is its taker finishing.
    }
    return false;
  }
  try {
    if (!(await gone())) {
      return false;
    }
    try {
      rmSync(lock, { force: true });
    } catch {
      // Held open by a tool locking the file itself: Windows will not remove it, and that tool still
      // holds the lock.
      return false;
    }
    return retake ? makeLock(lock) : true;
  } finally {
    rmSync(steal, { force: true });
  }
}
