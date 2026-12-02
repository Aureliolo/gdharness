import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { realAsFarAsItExists } from './paths.js';

export interface GitCheckout {
  readonly top: string;
  readonly common: string;
  readonly linked: boolean;
  /** A `.git` file naming a git folder of its own (`--separate-git-dir`), which has no `commondir`. */
  readonly separate?: true;
}

export function gitTopOf(start: string): string | null {
  let top = resolve(start);
  while (!existsSync(join(top, '.git'))) {
    const up = dirname(top);
    if (up === top) {
      return null;
    }
    top = up;
  }
  return top;
}

/**
 * A linked worktree's `.git` is a file pointing at its entry under the main `.git` (`gitdir:`, absolute or
 * relative), whose `commondir` points at the main one. A `.git` file that cannot be read throws.
 */
export function gitCheckoutOf(start: string): GitCheckout | null {
  const top = gitTopOf(start);
  if (top === null) {
    return null;
  }
  const marker = join(top, '.git');
  if (statSync(marker).isDirectory()) {
    return { top, common: marker, linked: false };
  }
  const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(marker, 'utf8'))?.[1]?.trim();
  if (pointer === undefined) {
    return null;
  }
  const entry = resolve(top, pointer);
  const commonFile = join(entry, 'commondir');
  if (!existsSync(commonFile)) {
    return { top, common: entry, linked: true, separate: true };
  }
  return { top, common: resolve(entry, readFileSync(commonFile, 'utf8').trim()), linked: true };
}

/**
 * The folder holding the shared `.git`, so a worktree has its repository's name. The path is resolved
 * first, so another spelling or a link reaches the same name. Null for a bare repository.
 */
export function repositoryNameOf(start: string): string | null {
  try {
    const found = gitCheckoutOf(realAsFarAsItExists(resolve(start)));
    if (found === null) {
      return null;
    }
    const common = realAsFarAsItExists(found.common);
    return basename(common) === '.git' ? basename(dirname(common)) : null;
  } catch {
    return null;
  }
}
