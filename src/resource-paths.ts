import { posix } from 'node:path';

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
