/**
 * A class list that only lost classes, rewritten without an engine.
 *
 * The rebuild is a headless engine start, which loads every addon and extension of the project and
 * takes tens of seconds, for a list that most often changed by one removed class.
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  cachedEntries,
  declaredClassLines,
  declaredClassOf,
  eachScript,
  isToolScript,
} from './class-cache.js';
import { readWhole } from './whole-file.js';

const ICON = /^[ \t]*(?:@[a-z_]+(?:\([^)\n]*\))?[ \t]+)*@icon\("([^"\n]*)"\)/m;

/** What the pruned list holds: how many classes, and the ones dropped. */
export interface PrunedList {
  readonly classes: number;
  readonly removed: string[];
}

function fieldOf(entry: string, key: string, pattern: string): string | undefined {
  return new RegExp(String.raw`"${key}":\s*${pattern}`).exec(entry)?.[1];
}

/**
 * Drop from the cache the classes no script declares any more, and answer them, or answer null and
 * leave the file for the engine's rebuild. Null whenever anything but a removal differs: a class
 * missing from the list, one at another path, or with another base, icon, tool or abstract flag, one
 * declared twice, or a list that is not in the engine's own form.
 */
export function prunedClassCache(projectPath: string): PrunedList | null {
  const cachePath = join(projectPath, '.godot', 'global_script_class_cache.cfg');
  const text = readWhole(cachePath);
  const listed = cachedEntries(projectPath);
  if (text === null || listed === null) {
    return null;
  }
  const blocks = [...text.matchAll(/\{[^{}]*\}/g)];
  const first = blocks[0];
  const last = blocks.at(-1);
  if (first === undefined || last === undefined) {
    return null;
  }
  const head = text.slice(0, first.index);
  const tail = text.slice(last.index + last[0].length);
  if (head !== 'list=[' || head + [...listed.values()].join(', ') + tail !== text) {
    return null;
  }
  const lines = declaredClassLines(projectPath);
  const declared = new Map<string, { tool: boolean; icon: string }>();
  let declarations = 0;
  eachScript(projectPath, (_script, source) => {
    const name = declaredClassOf(source);
    if (name === null) {
      return;
    }
    declarations += 1;
    declared.set(name, { tool: isToolScript(source), icon: ICON.exec(source)?.[1] ?? '' });
  });
  if (declarations !== declared.size) {
    return null;
  }
  for (const [name, line] of lines) {
    const entry = listed.get(name);
    const kind = declared.get(name);
    if (
      entry === undefined ||
      kind === undefined ||
      fieldOf(entry, 'language', '&"([^"]*)"') !== 'GDScript' ||
      fieldOf(entry, 'path', '"([^"]*)"') !== line.path ||
      fieldOf(entry, 'base', '&"([^"]*)"') !== line.extends ||
      (fieldOf(entry, 'is_abstract', '(true|false)') === 'true') !== line.abstract ||
      (fieldOf(entry, 'is_tool', '(true|false)') === 'true') !== kind.tool ||
      (fieldOf(entry, 'icon', '"([^"]*)"') ?? '') !== kind.icon
    ) {
      return null;
    }
  }
  const removed = [...listed.keys()].filter((name) => !lines.has(name));
  // A carried entry of another language is kept by the rebuild while its file is there.
  if (removed.some((name) => fieldOf(listed.get(name) ?? '', 'language', '&"([^"]*)"') !== 'GDScript')) {
    return null;
  }
  if (removed.length > 0) {
    const kept = [...listed].filter(([name]) => lines.has(name)).map(([, entry]) => entry);
    writeFileSync(cachePath, head + kept.join(', ') + tail, 'utf8');
  }
  return { classes: lines.size, removed: removed.toSorted() };
}
