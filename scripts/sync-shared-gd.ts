/**
 * The GDScript helpers beside the operations and again inside each addon, copied from the original.
 *
 * An addon can only preload what is inside it, so each holds a copy, written byte for byte by the
 * build and the suites. Git ignores the copies. A `.uid` is never written here: Godot writes one per
 * script and it is permanent once it exists.
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cacheHome } from '../src/cache-home.js';

const GODOT = join('src', 'godot');

export const SHARED_GDSCRIPT: Readonly<Record<string, readonly string[]>> = {
  'animation_reads.gd': ['gdharness_editor'],
  'declared_values.gd': ['gdharness_editor', 'gdharness_runtime'],
  'file_reads.gd': ['gdharness_editor'],
  'file_walk.gd': ['gdharness_editor'],
  'picture_saves.gd': ['gdharness_editor', 'gdharness_runtime'],
  'property_paths.gd': ['gdharness_editor'],
  'property_values.gd': ['gdharness_editor'],
  'reading.gd': ['gdharness_editor', 'gdharness_runtime'],
  'same_values.gd': ['gdharness_editor'],
  'serialisation.gd': ['gdharness_editor', 'gdharness_runtime'],
  'setting_reads.gd': ['gdharness_editor'],
  'value_shapes.gd': ['gdharness_editor', 'gdharness_runtime'],
};

export function sharedCopies(godot: string = GODOT): { original: string; copy: string }[] {
  return Object.entries(SHARED_GDSCRIPT).flatMap(([file, addons]) =>
    addons.map((addon) => ({
      original: join(godot, 'operations', file),
      copy: join(godot, 'addons', addon, file),
    })),
  );
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The folder of what any sync on this machine wrote, in the cache so it never ships or enters a digest. */
export function syncRecordPath(): string {
  return join(cacheHome(), 'written-helpers');
}

/** Replaces a file in one step, so a process reading it sees the old text or the new and never half. */
function writeWhole(path: string, text: string): void {
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temporary, text);
  // Windows refuses a rename onto a file another process has open for a moment.
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temporary, path);
      return;
    } catch (error) {
      if (attempt >= 50) {
        rmSync(temporary, { force: true });
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

function noteWritten(folder: string, text: string): void {
  try {
    writeFileSync(join(folder, sha256(text)), '', { flag: 'wx' });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
}

/**
 * Writes each missing or outdated copy and answers the copies it wrote.
 *
 * A differing copy is stale when the sync wrote its text, and edited by hand otherwise, which stops
 * the sync before any copy is written. A text is noted before any copy holds it.
 */
export function syncSharedGdscript(godot: string = GODOT): string[] {
  const folder = syncRecordPath();
  const pairs = sharedCopies(godot).map(({ original, copy }) => ({
    original,
    copy,
    wanted: readFileSync(original, 'utf8'),
    held: existsSync(copy) ? readFileSync(copy, 'utf8') : null,
  }));
  const existed = existsSync(folder);
  const judged =
    noteAll(
      folder,
      pairs.map(({ wanted }) => wanted),
    ) && existed;
  const due = pairs.filter(({ held, wanted }) => held !== wanted);
  for (const { original, copy, held } of due) {
    if (held !== null && judged && !existsSync(join(folder, sha256(held)))) {
      throw new Error(
        `${copy} was changed after it was written. It is a copy of ${original}: make the change there, then delete the copy.`,
      );
    }
  }
  for (const { copy, wanted } of due) writeWhole(copy, wanted);
  return due.map(({ copy }) => copy);
}

/**
 * Notes every text the copies are about to hold, answering whether the record took them all. A
 * record that cannot be written, as under a read-only home, judges nothing.
 */
function noteAll(folder: string, texts: readonly string[]): boolean {
  try {
    mkdirSync(folder, { recursive: true });
    for (const text of texts) noteWritten(folder, text);
    return true;
  } catch {
    return false;
  }
}
