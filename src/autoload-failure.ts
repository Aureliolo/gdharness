/**
 * An autoload that did not compile, read off a test run's log as it fills.
 *
 * The engine and gdUnit4 go on after an autoload fails to compile, so every case calling into it
 * fails the same way on every pass, and a loop waiting for the call to succeed prints the same
 * script error until the run is killed. Such a run answers nothing about the code.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LogEntry } from './game-log.js';
import { parseProjectGodot } from './resources.js';
import { notCompiledIn } from './script-origins.js';
import { autoloadPaths } from './setup.js';

/**
 * The scripts the project's autoloads load as the engine starts, each with the autoload's name:
 * an autoload's own script, or the scripts its scene names.
 */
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
      // A scene that cannot be read names no script here, and the engine says why it did not load.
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
