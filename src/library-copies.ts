import { existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { walkProject } from './project-walk.js';
import { readWhole, readWholeAsync } from './whole-file.js';

interface FreedCopies {
  /** Renamed aside so the next engine can make its own copy. */
  readonly setAside: readonly string[];
  readonly swept: readonly string[];
}

/**
 * Frees the `~` library copy an editor-mode engine (editor, import, export) loads on Windows. A
 * copy another engine has mapped cannot be deleted or overwritten but can be renamed, so it is
 * moved aside, and leftovers are deleted once nothing holds them. Elsewhere nothing is done.
 */
export function freeLibraryCopies(
  projectPath: string,
  platform: NodeJS.Platform = process.platform,
): FreedCopies {
  return platform === 'win32' ? freeCopiesOf(windowsLibraries(projectPath)) : { setAside: [], swept: [] };
}

export async function freeLibraryCopiesAsync(
  projectPath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<FreedCopies> {
  return platform === 'win32'
    ? freeCopiesOf(await windowsLibrariesAsync(projectPath))
    : { setAside: [], swept: [] };
}

function freeCopiesOf(libraries: readonly string[]): FreedCopies {
  const setAside: string[] = [];
  const swept: string[] = [];
  for (const library of libraries) {
    const folder = dirname(library);
    const copy = `~${basename(library)}`;
    const aside = setAsideCopy(folder, copy);
    if (aside !== null) {
      setAside.push(aside);
    }
    swept.push(...sweepLeftovers(folder, copy));
  }
  return { setAside, swept };
}

function setAsideCopy(folder: string, copy: string): string | null {
  if (!existsSync(join(folder, copy))) {
    return null;
  }
  const aside = join(folder, `${copy}.aside-${process.pid}-${Date.now()}`);
  try {
    renameSync(join(folder, copy), aside);
    return aside;
  } catch {
    // Not checked further: the engine says "Error copying library" if it still cannot copy.
    return null;
  }
}

function sweepLeftovers(folder: string, copy: string): string[] {
  const swept: string[] = [];
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return swept;
  }
  for (const name of names) {
    if (name.length > copy.length && name.toLowerCase().startsWith(copy.toLowerCase())) {
      try {
        unlinkSync(join(folder, name));
        swept.push(join(folder, name));
      } catch {
        // Still mapped by the engine that made it, which is the one case left for a later run.
      }
    }
  }
  return swept;
}

/**
 * Whether [param name] is a file a Windows engine makes beside a library it loads: the `~` copy,
 * its symbols (`~`, base name, `_`, a number, `.pdb`), or a copy named after the copy with more
 * after it. They come and go with every engine start and are none of the project's files.
 */
export function isLibraryCopy(name: string, siblings: Iterable<string>): boolean {
  if (!name.startsWith('~')) {
    return false;
  }
  const rest = name.slice(1).toLowerCase();
  for (const sibling of siblings) {
    const library = sibling.toLowerCase();
    if (!library.endsWith('.dll')) {
      continue;
    }
    const base = library.slice(0, -'.dll'.length);
    if (
      rest.startsWith(library) ||
      (rest.startsWith(`${base}_`) && rest.endsWith('.pdb') && /^\d+$/.test(rest.slice(base.length + 1, -4)))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Writes `.godot/extension_list.cfg` for a project without one, naming every `.gdextension`
 * manifest, and answers the `res://` paths written. Without it a fresh clone's first import runs
 * with no extension and its classes fail to compile. Dot names and `.gdignore` folders are skipped.
 */
export function seedExtensionList(projectPath: string): string[] | null {
  const list = join(projectPath, '.godot', 'extension_list.cfg');
  if (existsSync(list)) {
    return null;
  }
  const found = unlistedExtensions(projectPath);
  if (found.length === 0) {
    return [];
  }
  mkdirSync(dirname(list), { recursive: true });
  writeFileSync(list, `${found.join('\n')}\n`);
  return found;
}

/**
 * The `res://` paths of every `.gdextension` manifest when there is no `.godot/extension_list.cfg`,
 * sorted. The engine loads only what the list names.
 */
export function unlistedExtensions(projectPath: string): string[] {
  if (existsSync(join(projectPath, '.godot', 'extension_list.cfg'))) {
    return [];
  }
  const found: string[] = [];
  for (const folder of walkProject(projectPath, { withOurs: true }).folders) {
    const resDirectory = folder.folder === '' ? 'res://' : `res://${folder.folder}/`;
    for (const file of folder.files) {
      if (file.name.endsWith('.gdextension')) {
        found.push(`${resDirectory}${file.name}`);
      }
    }
  }
  return found.toSorted();
}

/**
 * Every Windows library the extensions name, as absolute paths. A project no editor has opened has
 * no list and no copies.
 */
function windowsLibraries(projectPath: string): string[] {
  const libraries = new Set<string>();
  for (const manifest of manifestsListed(projectPath, readWhole(listPath(projectPath)))) {
    addLibraries(libraries, projectPath, manifest, readWhole(manifest));
  }
  return [...libraries];
}

async function windowsLibrariesAsync(projectPath: string): Promise<string[]> {
  const libraries = new Set<string>();
  for (const manifest of manifestsListed(projectPath, await readWholeAsync(listPath(projectPath)))) {
    addLibraries(libraries, projectPath, manifest, await readWholeAsync(manifest));
  }
  return [...libraries];
}

function listPath(projectPath: string): string {
  return join(projectPath, '.godot', 'extension_list.cfg');
}

function manifestsListed(projectPath: string, listed: string | null): string[] {
  const manifests: string[] = [];
  for (const line of listed?.split(/\r?\n/) ?? []) {
    const manifest = resolveResource(projectPath, projectPath, line.trim());
    if (manifest !== null) {
      manifests.push(manifest);
    }
  }
  return manifests;
}

function addLibraries(
  libraries: Set<string>,
  projectPath: string,
  manifest: string,
  text: string | null,
): void {
  if (text === null) {
    return;
  }
  for (const library of manifestLibraries(projectPath, manifest, text)) {
    libraries.add(library);
  }
}

function manifestLibraries(projectPath: string, manifest: string, text: string): string[] {
  const libraries: string[] = [];
  let inLibraries = false;
  for (const row of text.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]/.exec(row)?.[1];
    if (section !== undefined) {
      inLibraries = section.trim() === 'libraries';
      continue;
    }
    const named = inLibraries ? /^\s*windows[\w.]*\s*=\s*"([^"]+)"/.exec(row)?.[1] : undefined;
    // A path without res:// is the engine's to read beside the manifest.
    const library = named === undefined ? null : resolveResource(projectPath, dirname(manifest), named);
    if (library !== null) {
      libraries.push(library);
    }
  }
  return libraries;
}

function resolveResource(projectPath: string, relativeTo: string, path: string): string | null {
  if (path === '') {
    return null;
  }
  if (path.startsWith('res://')) {
    return join(projectPath, path.slice('res://'.length));
  }
  return isAbsolute(path) ? path : join(relativeTo, path);
}
