import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { asArray, asString, get } from '../json.js';

export function fileText(project: string, name: string): string {
  return readFileSync(join(project, name), 'utf8');
}

export function nodeBody(scene: string, name: string): string {
  const found = new RegExp(`\\[node name="${name}"[^\\n]*\\n([\\s\\S]*?)(?=\\r?\\n\\[|$)`).exec(scene);
  assert.ok(found, `the scene has no node ${name}:\n${scene}`);
  return (found[1] ?? '').trim();
}

export function nodePaths(tree: unknown): string[] {
  const children = asArray(get(tree, 'children'), 'children').flatMap(nodePaths);
  return [asString(get(tree, 'path'), 'path'), ...children].toSorted();
}
