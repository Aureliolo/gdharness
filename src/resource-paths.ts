import { realpathSync } from 'node:fs';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { relativeWithin } from './paths.js';

export function resolvedPath(written: string, from: string): string {
  if (written.startsWith('res://')) {
    return `res://${posix.normalize(written.slice('res://'.length))}`;
  }
  const directory = posix.dirname(from.slice('res://'.length));
  return `res://${posix.normalize(posix.join(directory, written))}`;
}

export function relativeTo(target: string, from: string): string {
  return posix.relative(posix.dirname(from.slice('res://'.length)), target.slice('res://'.length));
}

export function resourcePathOf(projectPath: string, absolute: string): string | null {
  const inside = relativeWithin(onDiskSpelling(projectPath), onDiskSpelling(absolute));
  return inside === null || inside === '' ? null : `res://${inside}`;
}

// On Windows a move's target can be an 8.3 short name against a long project root, which read as
// outside the project.
export function onDiskSpelling(path: string): string {
  const missing: string[] = [];
  let at = resolve(path);
  for (;;) {
    try {
      return join(realpathSync.native(at), ...missing.toReversed());
    } catch {
      const parent = dirname(at);
      if (parent === at) {
        return resolve(path);
      }
      missing.push(basename(at));
      at = parent;
    }
  }
}
