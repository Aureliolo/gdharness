import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from './alive.js';
import { errorCode } from './errors.js';
import { isSameDirectory } from './paths.js';

const sweptNotes = new Set<string>();

function sweepDeadPartials(path: string): void {
  if (sweptNotes.has(path)) {
    return;
  }
  sweptNotes.add(path);
  const prefix = `${basename(path)}.`;
  try {
    for (const entry of readdirSync(dirname(path))) {
      const found = entry.startsWith(prefix) ? /^(\d+)\.partial$/.exec(entry.slice(prefix.length)) : null;
      const pid = Number(found?.[1]);
      if (found !== null && pid !== process.pid && !alive(pid)) {
        rmSync(join(dirname(path), entry), { force: true });
      }
    }
  } catch {
    // Nothing to list.
  }
}

function refusesForGood(path: string): boolean {
  try {
    const found = statSync(path);
    return found.isDirectory() || (found.mode & 0o222) === 0;
  } catch {
    return false;
  }
}

export const HELD_FILE_MS = 1000;
const HELD_FILE_RETRY_MS = 10;

const HELD_BY_A_READER = new Set(['EPERM', 'EACCES', 'EBUSY']);

export function readWhole(path: string): string | null {
  return waitedOutSync(() => readAttempt(path));
}

export async function readWholeAsync(path: string): Promise<string | null> {
  return await waitedOut(() => readAttempt(path));
}

type Attempt<T> = { readonly done: T } | { readonly held: () => T };

function waitedOutSync<T>(attempt: () => Attempt<T>, began = Date.now()): T {
  const until = began + HELD_FILE_MS;
  for (;;) {
    const tried = attempt();
    if ('done' in tried) {
      return tried.done;
    }
    if (Date.now() >= until) {
      return tried.held();
    }
    sleepBetweenTries();
  }
}

function sleepBetweenTries(): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HELD_FILE_RETRY_MS);
}

async function waitedOut<T>(attempt: () => Attempt<T>): Promise<T> {
  const until = Date.now() + HELD_FILE_MS;
  for (;;) {
    const tried = attempt();
    if ('done' in tried) {
      return tried.done;
    }
    if (Date.now() >= until) {
      return tried.held();
    }
    await delay(HELD_FILE_RETRY_MS);
  }
}

function readAttempt(path: string): Attempt<string | null> {
  try {
    return { done: readFileSync(path, 'utf8') };
  } catch (error) {
    const code = errorCode(error) ?? '';
    if (code === 'ENOENT') {
      return { done: null };
    }
    if (!HELD_BY_A_READER.has(code)) {
      throw error;
    }
    return {
      held: () => {
        throw error;
      },
    };
  }
}

export function actOnHeld(path: string, act: () => void): void {
  waitedOutSync<null>(() => {
    try {
      act();
      return { done: null };
    } catch (error) {
      const refused = (): never => {
        throw error;
      };
      return !HELD_BY_A_READER.has(errorCode(error) ?? '') || refusesForGood(path)
        ? refused()
        : { held: refused };
    }
  });
}

export function writeWhole(path: string, text: string): boolean {
  const began = Date.now();
  finishTurnsOn(path);
  const partial = stagedBeside(path, text);
  return partial !== null && waitedOutSync(() => renameAttempt(partial, path), began);
}

export function writeWholeAsync(path: string, text: string, mode?: number): Promise<boolean> {
  return inTurnOn(path, () => stagedStep(path, text, mode));
}

export function changeWholeAsync(
  path: string,
  change: (text: string | null) => string | null,
): Promise<boolean> {
  return inTurnOn(path, () => {
    const read = readAttempt(path);
    if (!('done' in read)) {
      return { held: () => false };
    }
    const text = change(read.done);
    return text === null ? { done: false } : stagedStep(path, text);
  });
}

type Step<T> = Attempt<T> | { readonly next: () => Attempt<T> };

interface Turn {
  readonly tried: () => boolean;
  readonly fixDeadline: () => void;
}

const turns = new Map<string, Turn[]>();

export function notesInTurn(): number {
  return turns.size;
}

function inTurnOn<T>(path: string, first: () => Step<T>): Promise<T> {
  return new Promise<T>((answer, refuse) => {
    const turn = turnOf(first, answer, refuse);
    const key = waitingKeyOf(path) ?? path;
    const line = turns.get(key);
    if (line === undefined) {
      const fresh = [turn];
      turns.set(key, fresh);
      void served(key, fresh);
    } else {
      line.push(turn);
    }
  });
}

function waitingKeyOf(path: string): string | undefined {
  if (turns.has(path)) {
    return path;
  }
  for (const key of turns.keys()) {
    if (isSameDirectory(key, path)) {
      return key;
    }
  }
  return undefined;
}

function turnOf<T>(first: () => Step<T>, answer: (value: T) => void, refuse: (error: unknown) => void): Turn {
  let attempt = first;
  let until: number | undefined;
  const made = Date.now();
  let fixed = false;
  const attempted = (): Attempt<T> => {
    const step = attempt();
    if (!('next' in step)) {
      return step;
    }
    attempt = step.next;
    if (!fixed) {
      until = Date.now() + HELD_FILE_MS;
    }
    return step.next();
  };
  const tried = (): boolean => {
    try {
      until ??= Date.now() + HELD_FILE_MS;
      const step = attempted();
      if ('held' in step && Date.now() < until) {
        return false;
      }
      answer('held' in step ? step.held() : step.done);
    } catch (error) {
      refuse(error);
    }
    return true;
  };
  const fixDeadline = (): void => {
    until ??= made + HELD_FILE_MS;
    fixed = true;
  };
  return { tried, fixDeadline };
}

async function served(key: string, line: Turn[]): Promise<void> {
  for (let turn = line[0]; turn !== undefined; turn = line[0]) {
    if (turn.tried()) {
      line.shift();
    } else {
      await delay(HELD_FILE_RETRY_MS);
    }
  }
  if (turns.get(key) === line) {
    turns.delete(key);
  }
}

function finishTurnsOn(path: string): void {
  const key = waitingKeyOf(path);
  const line = key === undefined ? undefined : turns.get(key);
  if (key === undefined || line === undefined) {
    return;
  }
  turns.delete(key);
  for (const turn of line) {
    turn.fixDeadline();
  }
  for (let turn = line.shift(); turn !== undefined; turn = line.shift()) {
    while (!turn.tried()) {
      sleepBetweenTries();
    }
  }
}

function stagedBeside(path: string, text: string, mode = 0o666): string | null {
  const partial = `${path}.${process.pid}.partial`;
  sweepDeadPartials(path);
  try {
    writeFileSync(partial, text, { encoding: 'utf8', mode });
    return partial;
  } catch {
    return null;
  }
}

function stagedStep(path: string, text: string, mode?: number): Step<boolean> {
  const partial = stagedBeside(path, text, mode);
  return partial === null ? { done: false } : { next: () => renameAttempt(partial, path) };
}

function renameAttempt(partial: string, path: string): Attempt<boolean> {
  try {
    renameSync(partial, path);
    return { done: true };
  } catch (error) {
    const gaveUp = (): boolean => {
      try {
        rmSync(partial, { force: true });
      } catch {
        // Left behind.
      }
      return false;
    };
    const code = errorCode(error) ?? '';
    return !HELD_BY_A_READER.has(code) || refusesForGood(path) ? { done: gaveUp() } : { held: gaveUp };
  }
}

export function removeWhole(path: string): boolean {
  const began = Date.now();
  finishTurnsOn(path);
  return waitedOutSync(() => removeAttempt(path), began);
}

export function removeWholeAsync(path: string): Promise<boolean> {
  return inTurnOn(path, () => removeAttempt(path));
}

function removeAttempt(path: string): Attempt<boolean> {
  try {
    rmSync(path, { force: true });
    return { done: true };
  } catch (error) {
    return HELD_BY_A_READER.has(errorCode(error) ?? '') ? { held: () => false } : { done: false };
  }
}

export function writeJson(file: string, value: unknown): boolean {
  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch {
    return false;
  }
  return writeWhole(file, `${JSON.stringify(value, null, 1)}\n`);
}

export async function writeJsonAsync(file: string, value: unknown): Promise<boolean> {
  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch {
    return false;
  }
  return await writeWholeAsync(file, `${JSON.stringify(value, null, 1)}\n`);
}
