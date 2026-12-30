import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from './alive.js';
import { errorMessage } from './errors.js';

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
  | 'save-damage'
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
  'save-damage',
  'script-docs',
  'tests',
];

export function scratchDirectory(kind: ScratchKind): string {
  return mkdtempSync(join(tmpdir(), `gdharness-${kind}-${process.pid}-`));
}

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
      // Still held: the next sweep gets it
    }
  }
}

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
        // Left in the system temporary directory
      }
    }
  });
}
