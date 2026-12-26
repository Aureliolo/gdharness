import { readFileSync } from 'node:fs';
import { type ProfileTotals, profileTotalsOf } from './profile-totals.js';
import { isRecord } from './records.js';
import { writeWhole, writeWholeAsync } from './whole-file.js';

type ProfileFile =
  | { readonly connected: false; readonly listeningSince: number }
  | (ProfileTotals & { readonly connected: true });

export function writeProfileFile(path: string, file: ProfileFile): boolean {
  return writeWhole(path, JSON.stringify(file));
}

const PROFILE_WRITE_MS = 500;

const LAST_WRITE_TRIES = 5;

interface ProfileFileWriter {
  readonly changed: (totals: ProfileTotals) => void;
  readonly finish: (last: ProfileTotals | null) => void;
}

export function profileFileWriter(path: string): ProfileFileWriter {
  let latest: ProfileTotals | null = null;
  let timer: NodeJS.Timeout | null = null;
  const again = (written: boolean): void => {
    if (!written) {
      timer ??= setTimeout(write, PROFILE_WRITE_MS);
    }
  };
  const write = (): void => {
    timer = null;
    if (latest !== null) {
      void writeWholeAsync(path, JSON.stringify({ ...latest, connected: true })).then(again, () => {
        again(false);
      });
    }
  };
  return {
    changed: (totals) => {
      const first = latest === null;
      latest = totals;
      if (first) {
        write();
      } else {
        timer ??= setTimeout(write, PROFILE_WRITE_MS);
      }
    },
    finish: (last) => {
      if (timer !== null) {
        clearTimeout(timer);
      }
      latest = last ?? latest;
      if (latest === null) {
        return;
      }
      let tries = 0;
      while (!writeProfileFile(path, { ...latest, connected: true }) && tries < LAST_WRITE_TRIES) {
        tries += 1;
      }
    },
  };
}

export function readProfileFile(path: string): ProfileFile | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed)) {
      return null;
    }
    const { connected, listeningSince } = parsed;
    if (connected === false) {
      return typeof listeningSince === 'number' ? { connected, listeningSince } : null;
    }
    const totals = connected === true ? profileTotalsOf(parsed) : null;
    return totals === null ? null : { ...totals, connected: true };
  } catch {
    return null;
  }
}

export interface ProfileMark {
  readonly takenAt: number;
  readonly projectPath: string | null;
  readonly runStartedAt: number;
  readonly coveredMs: number;
  readonly totals: ProfileTotals;
}

export function writeProfileMark(path: string, mark: ProfileMark): boolean {
  return writeWhole(path, JSON.stringify(mark));
}

export async function writeProfileMarkAsync(path: string, mark: ProfileMark): Promise<boolean> {
  return await writeWholeAsync(path, JSON.stringify(mark));
}

export function readProfileMark(path: string): ProfileMark | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isRecord(parsed)) {
      return null;
    }
    const { takenAt, projectPath, runStartedAt, coveredMs } = parsed;
    const totals = profileTotalsOf(parsed['totals']);
    if (
      typeof takenAt !== 'number' ||
      (typeof projectPath !== 'string' && projectPath !== null) ||
      typeof runStartedAt !== 'number' ||
      typeof coveredMs !== 'number' ||
      totals === null
    ) {
      return null;
    }
    return { takenAt, projectPath, runStartedAt, coveredMs, totals };
  } catch {
    return null;
  }
}
