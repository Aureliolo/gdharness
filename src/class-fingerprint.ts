import { createHash } from 'node:crypto';
import { type Dirent, realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

const SCRIPT_EXTENSIONS = ['.gd', '.cs'];

export async function scriptsFingerprint(projectPath: string): Promise<string> {
  const lines: string[] = [];
  await collectScripts(projectPath, '', new Set(), lines);
  lines.push(await statLine(join(projectPath, 'project.godot'), 'project.godot'));
  return digestOf(lines.toSorted());
}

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
