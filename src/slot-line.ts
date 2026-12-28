import { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { type OsLock, tryOsLock } from './os-lock.js';

const LINE_FOLDER = 'line';
const STILL_WAITING_MS = 30_000;

let ticketsMade = 0;

export class Ticket {
  readonly name: string;
  private readonly folder: string;
  private lock: OsLock | null = null;

  constructor(slots: string, beganMs: number) {
    ticketsMade += 1;
    const began = String(BigInt(beganMs) * 1_000_000n).padStart(20, '0');
    this.name = `${began}-${String(process.pid)}-${String(ticketsMade)}.held`;
    this.folder = join(slots, LINE_FOLDER);
  }

  keep(): void {
    mkdirSync(this.folder, { recursive: true });
    const path = join(this.folder, this.name);
    if (!existsSync(path)) {
      this.lock?.release();
      this.lock = null;
    }
    // Another take probing this file can hold it for a moment, so a failed lock is tried again.
    this.lock ??= tryOsLock(path);
    const now = new Date();
    utimesSync(path, now, now);
  }

  leave(): void {
    this.lock?.release();
    removed(join(this.folder, this.name));
  }
}

export function waitingAhead(slots: string, own: string | undefined): number {
  const folder = join(slots, LINE_FOLDER);
  if (!existsSync(folder)) {
    return 0;
  }
  let ahead = 0;
  for (const name of readdirSync(folder)) {
    if (name === own || !name.endsWith('.held') || !stillWaiting(join(folder, name))) {
      continue;
    }
    if (own === undefined || name.localeCompare(own, 'en', { numeric: true }) < 0) {
      ahead += 1;
    }
  }
  return ahead;
}

function stillWaiting(path: string): boolean {
  try {
    const fresh = Date.now() - statSync(path).mtimeMs < STILL_WAITING_MS;
    const probe = tryOsLock(path);
    if (probe === null) {
      return fresh;
    }
    probe.release();
    if (!fresh) {
      removed(path);
    }
  } catch {
    // Its take removed it meanwhile.
  }
  return false;
}

function removed(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Windows refuses while another take has it open, and the next look past its age removes it.
  }
}
