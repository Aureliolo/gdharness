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

let ownStarted: Promise<number> | undefined;

export function ownStart(): Promise<number> {
  ownStarted ??= startTimesOf([process.pid]).then(
    (said) => said.get(process.pid) ?? startFromUptime(),
    () => startFromUptime(),
  );
  return ownStarted;
}

function startFromUptime(): number {
  return Math.round(Date.now() - process.uptime() * 1000);
}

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
      // gone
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
      // Held open by a tool locking the file itself: Windows will not remove it.
      return false;
    }
    return retake ? makeLock(lock) : true;
  } finally {
    rmSync(steal, { force: true });
  }
}
