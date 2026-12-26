import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cachedClasses } from '../../../src/class-cache.js';
import type { HeadlessOutcome } from '../../../src/headless.js';
import { runOperation } from '../../../src/headless.js';

export function rebuildClassList(godotPath: string, project: string): Promise<HeadlessOutcome> {
  return runOperation(
    { godotPath, script: resolve('src', 'godot', 'operations', 'godot_operations.gd'), debug: false },
    'refresh_class_cache',
    {},
    project,
  );
}

export function listedPaths(project: string): Map<string, string> {
  const written = readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8');
  const names = [...written.matchAll(/"class": &"([^"]*)"/g)].map((found) => found[1]);
  assert.equal(new Set(names).size, names.length, `each class listed once: ${names.join(', ')}`);
  return cachedClasses(project) ?? new Map<string, string>();
}
