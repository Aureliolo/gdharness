import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { alive } from './alive.js';
import { mainCheckoutOf } from './checkouts.js';
import { errorCode } from './errors.js';

export function homeOf(projectPath: string): string {
  return mainCheckoutOf(projectPath) ?? projectPath;
}

export const KEPT_RUN_DIRECTORIES = 5;

export const SLOW_RUN_MARK = 'slow-run';

const REQUEST_FILE = 'spec';

export function sweepRunDirectories(runs: string, kept = KEPT_RUN_DIRECTORIES): string[] {
  if (!existsSync(runs)) {
    return [];
  }
  const held: string[] = [];
  const remove = (entry: string): void => {
    try {
      rmSync(join(runs, entry), { recursive: true, force: true });
    } catch (error) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(errorCode(error) ?? '')) {
        throw error;
      }
      held.push(join(runs, entry));
    }
  };
  const ended: { entry: string; started: number; slow: boolean }[] = [];
  for (const entry of readdirSync(runs)) {
    const named = /^(\d+)-(\d+)$/.exec(entry);
    const pid = Number(named?.[2]);
    if (!Number.isInteger(pid)) {
      remove(entry);
    } else if (!alive(pid)) {
      ended.push({
        entry,
        started: Number(named?.[1]),
        slow: existsSync(join(runs, entry, SLOW_RUN_MARK)),
      });
    }
  }
  ended.sort((a, b) => b.started - a.started);
  for (const slow of [false, true]) {
    const alike = ended.filter((one) => one.slow === slow);
    for (const { entry } of alike.slice(kept)) {
      remove(entry);
    }
    for (const { entry } of alike.slice(0, kept)) {
      dropRequests(join(runs, entry));
    }
  }
  return held;
}

function dropRequests(run: string): void {
  for (const entry of readdirSync(run, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      try {
        rmSync(join(run, entry.name, REQUEST_FILE), { force: true });
      } catch {
        // Still held: the next sweep gets it
      }
    }
  }
}

export function heldRunSaid(directory: string): string {
  return `left ${directory}, which another process holds, such as an engine of that run still going`;
}
