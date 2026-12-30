import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { cacheHome } from './cache-home.js';
import { errorMessage } from './errors.js';
import { asParams, readArray, readNumber, readString } from './tool-args.js';
import { writeJson } from './whole-file.js';

const HISTORY_LIMITS = { bytes: 200 * 1024 * 1024, ageMs: 14 * 24 * 60 * 60 * 1000 };
const MOST_FILE_BYTES = 8 * 1024 * 1024;
const BLOB_GRACE_MS = 60 * 60 * 1000;
const PRUNE_EVERY_MS = 5 * 60 * 1000;
const CHANGE_ID = /^\d+-[0-9a-f]{6}$/;
const MOST_DIFF_CELLS = 1_000_000;

export type Held = { readonly bytes: Buffer } | { readonly large: string };

/** One changed file. Without `before` it was there and was not read before the call. */
export interface Seen {
  readonly path: string;
  readonly before: Held | null | undefined;
  readonly after: Held | null;
}

export interface ChangedFile {
  readonly path: string;
  readonly before: string | null;
  readonly after: string | null;
  readonly unknownBefore?: true;
}

export interface Change {
  readonly id: string;
  readonly at: number;
  readonly call: string;
  readonly files: readonly ChangedFile[];
  readonly notKept: readonly string[];
  readonly othersMayBeMissing?: true;
}

export function historyOf(projectPath: string): string {
  const real = realpathSync(projectPath);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  return join(cacheHome(), 'history', createHash('sha256').update(key).digest('hex').slice(0, 16));
}

export function hashOf(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function blobPath(history: string, hash: string): string {
  return join(history, 'blobs', hash);
}

export function heldAt(absolute: string): Held | null {
  try {
    const found = statSync(absolute);
    if (!found.isFile()) {
      return null;
    }
    return found.size > MOST_FILE_BYTES
      ? { large: `${found.size} ${found.mtimeMs}` }
      : { bytes: readFileSync(absolute) };
  } catch {
    return null;
  }
}

export function sameHeld(a: Held | null, b: Held | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  if ('large' in a || 'large' in b) {
    return 'large' in a && 'large' in b && a.large === b.large;
  }
  return a.bytes.equals(b.bytes);
}

function keptBlob(history: string, one: Held | null | undefined): string | null {
  if (one === null || one === undefined || 'large' in one) {
    return null;
  }
  const hash = hashOf(one.bytes);
  const file = blobPath(history, hash);
  if (existsSync(file)) {
    const now = new Date();
    utimesSync(file, now, now);
  } else {
    writeFileSync(file, one.bytes);
  }
  return hash;
}

const pruned = new Map<string, number>();

const tooLarge = (one: Held | null | undefined): boolean =>
  one !== null && one !== undefined && 'large' in one;

export function keepChange(
  projectPath: string,
  made: { call: string; missed: boolean },
  seen: readonly Seen[],
): Change | null {
  if (seen.length === 0) {
    return null;
  }
  const history = historyOf(projectPath);
  mkdirSync(join(history, 'blobs'), { recursive: true });
  const files: ChangedFile[] = [];
  const notKept: string[] = [];
  for (const { path, before, after } of seen) {
    if (tooLarge(before) || tooLarge(after)) {
      notKept.push(path);
    } else {
      files.push({
        path,
        before: keptBlob(history, before),
        after: keptBlob(history, after),
        ...(before === undefined ? { unknownBefore: true as const } : {}),
      });
    }
  }
  const at = Date.now();
  const change: Change = {
    id: `${at}-${randomBytes(3).toString('hex')}`,
    at,
    call: made.call,
    files,
    notKept,
    ...(made.missed ? { othersMayBeMissing: true as const } : {}),
  };
  writeJson(join(history, 'changes', `${change.id}.json`), change);
  // Pruning reads every kept change, so it is not done after each one.
  if (at - (pruned.get(history) ?? 0) > PRUNE_EVERY_MS) {
    pruned.set(history, at);
    setImmediate(() => {
      try {
        pruneHistory(history);
      } catch (error) {
        console.error(`[SERVER] The history was not pruned: ${errorMessage(error)}`);
      }
    });
  }
  return change;
}

export function changeIn(history: string, id: string): Change | null {
  if (!CHANGE_ID.test(id)) {
    return null;
  }
  try {
    const read = asParams(JSON.parse(readFileSync(join(history, 'changes', `${id}.json`), 'utf8')));
    const files = (readArray(read, 'files') ?? []).map(asParams).map((file) => ({
      path: readString(file, 'path') ?? '',
      before: readString(file, 'before') ?? null,
      after: readString(file, 'after') ?? null,
      ...(file['unknownBefore'] === true ? { unknownBefore: true as const } : {}),
    }));
    return {
      id,
      at: readNumber(read, 'at') ?? 0,
      call: readString(read, 'call') ?? '',
      files,
      notKept: (readArray(read, 'notKept') ?? []).map(String),
      ...(read['othersMayBeMissing'] === true ? { othersMayBeMissing: true as const } : {}),
    };
  } catch {
    return null;
  }
}

export function changesIn(history: string): Change[] {
  const folder = join(history, 'changes');
  if (!existsSync(folder)) {
    return [];
  }
  return readdirSync(folder)
    .flatMap((name) => changeIn(history, name.replace(/\.json$/, '')) ?? [])
    .toSorted((a, b) => b.at - a.at);
}

export function pruneHistory(history: string, limits = HISTORY_LIMITS): void {
  if (!existsSync(history)) {
    return;
  }
  forgetOldProjects(history, limits.ageMs);
  const blobs = join(history, 'blobs');
  const wanted = new Set<string>();
  let bytes = 0;
  let full = false;
  for (const [at, change] of changesIn(history).entries()) {
    const added = change.files
      .flatMap((file) => [file.before, file.after])
      .filter((hash): hash is string => hash !== null && !wanted.has(hash));
    const size = [...new Set(added)].reduce((sum, hash) => sum + sizeOf(blobPath(history, hash)), 0);
    full ||= at > 0 && (bytes + size > limits.bytes || Date.now() - change.at > limits.ageMs);
    if (full) {
      rmSync(join(history, 'changes', `${change.id}.json`), { force: true });
    } else {
      bytes += size;
      for (const hash of added) {
        wanted.add(hash);
      }
    }
  }
  if (!existsSync(blobs)) {
    return;
  }
  for (const name of readdirSync(blobs)) {
    const file = join(blobs, name);
    // Another server may hold a blob whose change it has not written yet.
    if (!wanted.has(name) && Date.now() - statSync(file).mtimeMs > BLOB_GRACE_MS) {
      rmSync(file, { force: true });
    }
  }
}

function forgetOldProjects(history: string, ageMs: number): void {
  const all = dirname(history);
  for (const name of readdirSync(all)) {
    const other = join(all, name);
    try {
      if (other !== history && Date.now() - statSync(join(other, 'changes')).mtimeMs > ageMs) {
        rmSync(other, { recursive: true, force: true });
      }
    } catch {
      // Another server's folder in the making.
    }
  }
}

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

function commonLines(a: readonly string[], b: readonly string[]): [number, number][] {
  if (a.length * b.length > MOST_DIFF_CELLS) {
    return [];
  }
  const width = b.length + 1;
  const length = new Int32Array((a.length + 1) * width);
  const at = (i: number, j: number): number => length[i * width + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      length[i * width + j] = a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (at(i + 1, j) >= at(i, j + 1)) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

/** "-4: text" is line 4 of the old text, "+4: text" line 4 of the new one. */
export function diffLines(old: string, now: string): string[] {
  const a = old.split(/\r?\n/);
  const b = now.split(/\r?\n/);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) {
    head += 1;
  }
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a.at(-1 - tail) === b.at(-1 - tail)) {
    tail += 1;
  }
  const middleA = a.slice(head, a.length - tail);
  const middleB = b.slice(head, b.length - tail);
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  for (const [toA, toB] of [...commonLines(middleA, middleB), [middleA.length, middleB.length] as const]) {
    for (; i < toA; i += 1) {
      lines.push(`-${head + i + 1}: ${middleA[i] ?? ''}`);
    }
    for (; j < toB; j += 1) {
      lines.push(`+${head + j + 1}: ${middleB[j] ?? ''}`);
    }
    i += 1;
    j += 1;
  }
  return lines;
}
