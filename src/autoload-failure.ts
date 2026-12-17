import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LogEntry } from './game-log.js';
import { parseProjectGodot } from './resources.js';
import { notCompiledIn } from './script-origins.js';
import { autoloadPaths } from './setup.js';

export function scriptsAutoloaded(projectPath: string): Map<string, string> {
  const scripts = new Map<string, string>();
  let settings: Record<string, Record<string, unknown>>;
  try {
    settings = parseProjectGodot(readFileSync(join(projectPath, 'project.godot'), 'utf8'));
  } catch {
    return scripts;
  }
  for (const [name, path] of autoloadPaths(settings, projectPath)) {
    if (!path.endsWith('.tscn')) {
      scripts.set(`res://${path}`, name);
      continue;
    }
    const scene = join(projectPath, path);
    if (!existsSync(scene)) {
      continue;
    }
    try {
      for (const named of readFileSync(scene, 'utf8').matchAll(
        /^\[ext_resource\b[^\]]*\btype="Script"[^\]]*\bpath="(res:\/\/[^"]+)"/gm,
      )) {
        for (const script of named.slice(1, 2)) {
          scripts.set(script, name);
        }
      }
    } catch {
      // The engine says why it did not load.
    }
  }
  return scripts;
}

export function autoloadNotCompiled(
  entry: LogEntry,
  autoloaded: ReadonlyMap<string, string>,
): { name: string; path: string } | null {
  const path = notCompiledIn(entry);
  const name = path === undefined ? undefined : autoloaded.get(path);
  return path === undefined || name === undefined ? null : { name, path };
}
