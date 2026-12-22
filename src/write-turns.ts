import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from 'node:fs';
import { join, relative } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { alive } from './alive.js';
import { holderOf, lockIsFree, ownStart, takenOverUnderSteal } from './file-lock.js';
import { startTimesOf } from './process-children.js';
import { Turns } from './turns.js';
import { removeWholeAsync } from './whole-file.js';

const WRITES_FOLDER = 'gdharness-writes';

const TURN_LOOK_MS = 100;

const HOLDER_ASKED_AFTER_MS = 1000;

const GIVE_BACK_TRIES = 5;

export function writeLockOf(projectPath: string, file: string): string {
  const named = relative(projectPath, file).split('\\').join('/');
  const key = process.platform === 'win32' ? named.toLowerCase() : named;
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 16);
  return join(projectPath, '.godot', WRITES_FOLDER, `${hash}.lock`);
}

export async function inTurnFor<T>(projectPath: string, file: string, write: () => Promise<T>): Promise<T> {
  const lock = writeLockOf(projectPath, file);
  return await queued.run(() => takeTurn(projectPath, file, lock, write), lock);
}

const queued = new Turns<string>();

async function takeTurn<T>(
  projectPath: string,
  file: string,
  lock: string,
  write: () => Promise<T>,
): Promise<T> {
  mkdirSync(join(projectPath, '.godot', WRITES_FOLDER), { recursive: true });
  const holder = JSON.stringify({ pid: process.pid, started: ownStart(), file });
  const starts = new Map<number, number | undefined>();
  while (!(await tryTake(lock, holder, starts))) {
    await delay(TURN_LOOK_MS);
  }
  let result: T;
  try {
    result = await write();
  } catch (error) {
    await giveBack(lock);
    throw error;
  }
  if (!(await giveBack(lock))) {
    throw new Error(
      `The write to ${file} finished, but its lock file ${lock} could not be removed. Remove it so later writes to ${file} can run.`,
    );
  }
  return result;
}

export async function tryTake(
  lock: string,
  holder: string,
  starts: Map<number, number | undefined>,
): Promise<boolean> {
  return (
    made(lock, holder) ||
    (await takenOverUnderSteal(
      lock,
      () => gone(lock, starts),
      (path) => made(path, holder),
    ))
  );
}

async function giveBack(lock: string): Promise<boolean> {
  for (let tries = 0; tries < GIVE_BACK_TRIES; tries += 1) {
    if (await removeWholeAsync(lock)) {
      return true;
    }
    await delay(TURN_LOOK_MS);
  }
  return false;
}

function made(path: string, content: string): boolean {
  let file: number;
  try {
    file = openSync(path, 'wx');
  } catch {
    return false;
  }
  try {
    writeSync(file, content);
  } finally {
    closeSync(file);
  }
  return true;
}

async function gone(lock: string, starts: Map<number, number | undefined>): Promise<boolean> {
  let content: string;
  let writtenAt: number;
  try {
    content = readFileSync(lock, 'utf8');
    writtenAt = statSync(lock).mtimeMs;
  } catch {
    return false;
  }
  const pid = holderOf(content)?.pid;
  if (pid !== undefined && !starts.has(pid) && alive(pid)) {
    if (Date.now() - writtenAt < HOLDER_ASKED_AFTER_MS) {
      return false;
    }
    starts.set(pid, pid === process.pid ? ownStart() : (await startTimesOf([pid])).get(pid));
  }
  return lockIsFree(content, writtenAt, Date.now(), alive, (asked) => starts.get(asked));
}
