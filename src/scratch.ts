import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from './alive.js';
import { errorMessage } from './errors.js';

/**
 * Giving back a scratch directory must not decide the call that made it. A killed engine drops its
 * Windows handles late, so an immediate removal answers EBUSY, and `rmSync` retries are ignored.
 * Retries are timed here, and a failure never throws: from a `finally` it replaces the answer.
 */

const SWEPT = { recursive: true, force: true } as const;

const AGAIN_AFTER_MS = [250, 500, 1000, 2000, 4000, 8000, 16000] as const;

const waiting = new Set<string>();

const atExit = new Set<string>();

export interface Surviving {
  path: string;
  reason: string;
}

type ScratchKind =
  | 'answers'
  | 'desktop'
  | 'editor-capture'
  | 'export'
  | 'import'
  | 'keeper'
  | 'keeper-exit'
  | 'keeper-stop'
  | 'params'
  | 'runtime-screenshot'
  | 'script-docs'
  | 'tests';

const KINDS: readonly ScratchKind[] = [
  'answers',
  'desktop',
  'editor-capture',
  'export',
  'import',
  'keeper',
  'keeper-exit',
  'keeper-stop',
  'params',
  'runtime-screenshot',
  'script-docs',
  'tests',
];

/**
 * Named for [param kind] and this process, so a later process can tell an abandoned one from one in
 * use.
 */
export function scratchDirectory(kind: ScratchKind): string {
  return mkdtempSync(join(tmpdir(), `gdharness-${kind}-${process.pid}-`));
}

/**
 * Removes scratch directories whose process is gone and every earlier try failed on. A killed
 * server runs nothing on exit. Live servers share the temp directory, so a live one is left alone.
 */
export function sweepAbandonedScratch(directory = tmpdir()): void {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return;
  }
  const named = new RegExp(`^gdharness-(${KINDS.join('|')})-(\\d+)-[A-Za-z0-9]{6}$`);
  for (const entry of entries) {
    const owner = named.exec(entry)?.[2];
    if (owner === undefined || alive(Number(owner))) {
      continue;
    }
    try {
      remove(join(directory, entry));
    } catch {
      // Still held, by something that outlived its server. The next sweep gets it.
    }
  }
}

/** Split from {@link discard} so the independence is testable without a locked handle. */
export function discardWith(
  removePath: (path: string) => void,
  paths: readonly (string | null | undefined)[],
): Surviving[] {
  const left: Surviving[] = [];
  for (const path of paths) {
    if (!path) {
      continue;
    }
    try {
      removePath(path);
    } catch (error) {
      left.push({ path, reason: errorMessage(error) });
    }
  }
  return left;
}

/**
 * Removes every path now and answers those that would not go. They are retried on timers that keep
 * nothing alive, and once at process exit.
 */
export function discard(...paths: (string | null | undefined)[]): Surviving[] {
  return discardUsing(remove, paths);
}

export function discardUsing(
  removePath: (path: string) => void,
  paths: readonly (string | null | undefined)[],
): Surviving[] {
  const left = discardWith(removePath, paths);
  for (const { path } of left) {
    tryAgain(path, 0, removePath);
  }
  return left;
}

/**
 * Resolves once nothing awaits a retry, or after [param withinMs]. For a caller reporting what is
 * left behind.
 */
export async function untilDiscarded(withinMs: number): Promise<void> {
  const deadline = Date.now() + withinMs;
  while (waiting.size > 0 && Date.now() < deadline) {
    await delay(50);
  }
}

function remove(path: string): void {
  rmSync(path, SWEPT);
}

function tryAgain(path: string, attempt: number, removePath: (path: string) => void): void {
  if (attempt === 0) {
    if (waiting.has(path)) {
      return;
    }
    waiting.add(path);
    atExit.delete(path);
    lastTryOnExit();
  }
  const after = AGAIN_AFTER_MS[attempt];
  if (after === undefined || !existsSync(path)) {
    waiting.delete(path);
    if (after === undefined) {
      atExit.add(path);
    }
    return;
  }
  setTimeout(() => {
    try {
      removePath(path);
      waiting.delete(path);
    } catch {
      tryAgain(path, attempt + 1, removePath);
    }
  }, after).unref();
}

let lastTryWatched = false;

/** The last try, as the process goes: the engine that held a path is usually gone by then. */
function lastTryOnExit(): void {
  if (lastTryWatched) {
    return;
  }
  lastTryWatched = true;
  process.once('exit', () => {
    for (const path of [...waiting, ...atExit]) {
      try {
        remove(path);
      } catch {
        // Left in the system temporary directory, whose contents nobody is promised.
      }
    }
  });
}
