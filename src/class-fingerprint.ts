import { createHash } from 'node:crypto';
import { type Dirent, realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

const SCRIPT_EXTENSIONS = ['.gd', '.cs'];

/**
 * A digest of what the class rebuild reads: every script under the project outside `.godot`, and
 * `project.godot`, each by relative path, size and modification time. One stat per file and no
 * reads. A wider set than the engine reads only costs a rebuild, so it judges neither `.gdignore`
 * nor what a script declares.
 */
export async function scriptsFingerprint(projectPath: string): Promise<string> {
  const lines: string[] = [];
  await collectScripts(projectPath, '', new Set(), lines);
  lines.push(await statLine(join(projectPath, 'project.godot'), 'project.godot'));
  return digestOf(lines.toSorted());
}

/**
 * A digest of the cache file's content. Its modification time is no use: every engine start over
 * the project, a test run's own among them, writes the same list again and moves it.
 */
export async function cacheFingerprint(projectPath: string): Promise<string> {
  try {
    return digestOf([await readFile(join(projectPath, '.godot', 'global_script_class_cache.cfg'), 'utf8')]);
  } catch {
    return digestOf(['missing']);
  }
}

function digestOf(lines: readonly string[]): string {
  return createHash('sha1').update(lines.join('\n')).digest('hex');
}

async function statLine(path: string, name: string): Promise<string> {
  try {
    const found = await stat(path);
    return `${name}|${found.size}|${found.mtimeMs}`;
  } catch {
    return `${name}|missing`;
  }
}

async function collectScripts(
  directory: string,
  relative: string,
  entered: Set<string>,
  lines: string[],
): Promise<void> {
  // A link back up the tree would otherwise be walked for ever.
  let real: string;
  try {
    real = realpathSync(directory);
  } catch {
    return;
  }
  if (entered.has(real)) {
    return;
  }
  entered.add(real);
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const name = relative === '' ? entry.name : `${relative}/${entry.name}`;
    const path = join(directory, entry.name);
    if ((entry.isDirectory() || entry.isSymbolicLink()) && name !== '.godot') {
      await collectScripts(path, name, entered, lines);
    }
    if (!entry.isDirectory() && SCRIPT_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) {
      lines.push(await statLine(path, name));
    }
  }
}
