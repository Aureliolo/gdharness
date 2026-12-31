import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cacheHome } from '../src/cache-home.js';

const GODOT = join('src', 'godot');

export const SHARED_GDSCRIPT: Readonly<Record<string, readonly string[]>> = {
  'animation_reads.gd': ['gdharness_editor'],
  'animation_tracks.gd': ['gdharness_editor', 'gdharness_runtime'],
  'declared_values.gd': ['gdharness_editor', 'gdharness_runtime'],
  'deserialisation.gd': ['gdharness_editor', 'gdharness_runtime'],
  'file_walk.gd': ['gdharness_editor'],
  'picture_saves.gd': ['gdharness_editor', 'gdharness_runtime'],
  'property_fitting.gd': ['gdharness_editor'],
  'property_paths.gd': ['gdharness_editor', 'gdharness_runtime'],
  'property_values.gd': ['gdharness_editor'],
  'reading.gd': ['gdharness_editor', 'gdharness_runtime'],
  'resource_reads.gd': ['gdharness_editor'],
  'same_values.gd': ['gdharness_editor'],
  'scene_file_reads.gd': ['gdharness_editor'],
  'scene_laying.gd': ['gdharness_editor'],
  'serialisation.gd': ['gdharness_editor', 'gdharness_runtime'],
  'setting_reads.gd': ['gdharness_editor'],
  'shader_check.gd': ['gdharness_editor'],
  'snippet.gd': ['gdharness_editor', 'gdharness_runtime'],
  'value_parsing.gd': ['gdharness_editor'],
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

export function syncRecordPath(): string {
  return join(cacheHome(), 'written-helpers');
}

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

function noteAll(folder: string, texts: readonly string[]): boolean {
  try {
    mkdirSync(folder, { recursive: true });
    for (const text of texts) noteWritten(folder, text);
    return true;
  } catch {
    return false;
  }
}
