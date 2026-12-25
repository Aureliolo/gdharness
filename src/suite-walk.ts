import { type Dirent, existsSync, realpathSync, type Stats } from 'node:fs';
import { basename, join } from 'node:path';
import { digestOf, type FileDigests } from './file-digests.js';
import { isLibraryCopy } from './library-copies.js';
import { cannotOpen, contentOf, contentWaitedOn, entriesOf, statOf } from './listed-reads.js';
import { isGodotProject } from './paths.js';

const UNOPENED = 'unopened';

export function walkSeen(
  root: string,
  digests: FileDigests,
  seen: (under: string, digest: string, modified: number) => void,
  unread?: (under: string) => boolean,
): void {
  namesSeen(root, (under, file, folder) => {
    if (folder) {
      return;
    }
    if (unread?.(under) === true) {
      seen(under, UNREAD.digest, UNREAD.modified);
      return;
    }
    let content: Digested | null;
    try {
      content = digestedNow(file, digests);
    } catch (error) {
      content = unopened(error);
    }
    if (content !== null) {
      seen(under, content.digest, content.modified);
    }
  });
}

export interface Digested {
  readonly digest: string;
  readonly modified: number;
}

export const UNREAD: Digested = { digest: '', modified: 0 };

export function unopened(error: unknown): Digested {
  if (!cannotOpen(error)) {
    throw error;
  }
  return { digest: UNOPENED, modified: Date.now() };
}

export function digestedNow(
  file: string,
  digests: FileDigests,
  stat: Stats | undefined = digests.statOf(file),
): Digested | null {
  if (stat === undefined) {
    return null;
  }
  const known = digests.known(file, stat);
  if (known !== null) {
    return { digest: known, modified: stat.mtimeMs };
  }
  const content = contentOf(file);
  if (content === null) {
    return null;
  }
  const digest = digestOf(content.bytes);
  digests.keep(file, stat, digest);
  return { digest, modified: content.modified };
}

export function namesSeen(root: string, seen: (under: string, file: string, folder: boolean) => void): void {
  const real = realPathOf(root) ?? root;
  walkNames(root, '', real, new Set([real]), seen);
}

function realFolder(entry: Dirent, file: string, realParent: string): string | null {
  return entry.isSymbolicLink() ? realPathOf(file) : join(realParent, entry.name);
}

function walkedInto(folder: string): boolean {
  return !existsSync(join(folder, '.gdignore')) && !isGodotProject(folder);
}

function isOwnRecord(directory: string, name: string): boolean {
  return basename(directory) === '.godot' && name.startsWith('gdharness');
}

function walkNames(
  directory: string,
  under: string,
  realHere: string,
  above: ReadonlySet<string>,
  seen: (under: string, file: string, folder: boolean) => void,
): void {
  const entries = entriesOf(directory)
    .filter((entry) => !isOwnRecord(directory, entry.name))
    .toSorted((a, b) => codeUnitOrder(a.name, b.name));
  const names = entries.map((entry) => entry.name);
  for (const entry of entries) {
    const file = join(directory, entry.name);
    const kind = entryKindOf(entry, file, names);
    if (kind === 'file') {
      seen(`${under}${entry.name}`, file, false);
    } else if (kind === 'folder') {
      const real = realFolder(entry, file, realHere);
      if (!entry.name.startsWith('.') && real !== null && !above.has(real)) {
        seen(`${under}${entry.name}/`, file, true);
        if (walkedInto(file)) {
          walkNames(file, `${under}${entry.name}/`, real, new Set([...above, real]), seen);
        }
      }
    }
  }
}

export async function digestWaitedOn(file: string, digests: FileDigests): Promise<Digested | null> {
  try {
    const stat = statOf(file);
    if (stat === undefined) {
      return null;
    }
    const known = digests.known(file, stat);
    if (known !== null) {
      return { digest: known, modified: stat.mtimeMs };
    }
    const content = await contentWaitedOn(file);
    if (content === null) {
      return null;
    }
    const digest = digestOf(content.bytes);
    digests.keep(file, stat, digest);
    return { digest, modified: content.modified };
  } catch (error) {
    return unopened(error);
  }
}

function codeUnitOrder(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
}

function realPathOf(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function entryKindOf(
  entry: ReturnType<typeof entriesOf>[number],
  file: string,
  names: readonly string[],
): 'file' | 'folder' | null {
  const linked = entry.isSymbolicLink() ? statOf(file) : undefined;
  if (linked?.isDirectory() ?? entry.isDirectory()) {
    return 'folder';
  }
  return (linked?.isFile() ?? entry.isFile()) && !isLibraryCopy(entry.name, names) ? 'file' : null;
}
