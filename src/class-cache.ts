// The editor writes its class list back over `.godot/global_script_class_cache.cfg`, so a game launched
// in between dies on "Could not find type": https://github.com/godotengine/godot/issues/42786.

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { classDeclarers, declaredClasses, type Sources } from './class-declarations.js';
import { readWhole, readWholeAsync } from './whole-file.js';

export function cachedClasses(projectPath: string): Map<string, string> | null {
  return classesIn(readWhole(classCachePath(projectPath)));
}

export async function cachedClassesAsync(projectPath: string): Promise<Map<string, string> | null> {
  return classesIn(await readWholeAsync(classCachePath(projectPath)));
}

function classCachePath(projectPath: string): string {
  return join(projectPath, '.godot', 'global_script_class_cache.cfg');
}

function classesIn(text: string | null): Map<string, string> | null {
  if (text === null) {
    return null;
  }
  const listed = new Map<string, string>();
  for (const entry of text.matchAll(/"class":\s*&"([^"]+)"[\s\S]*?"path":\s*"([^"]+)"/g)) {
    listed.set(entry[1] ?? '', entry[2] ?? '');
  }
  return listed;
}

export function cachedEntries(projectPath: string): Map<string, string> | null {
  return entriesIn(readWhole(classCachePath(projectPath)));
}

export async function cachedEntriesAsync(projectPath: string): Promise<Map<string, string> | null> {
  return entriesIn(await readWholeAsync(classCachePath(projectPath)));
}

function entriesIn(text: string | null): Map<string, string> | null {
  if (text === null) {
    return null;
  }
  const listed = new Map<string, string>();
  for (const entry of text.matchAll(/\{[^{}]*\}/g)) {
    const named = /"class":\s*&"([^"]+)"/.exec(entry[0])?.[1];
    if (named !== undefined) {
      listed.set(named, entry[0]);
    }
  }
  return listed;
}

export function cacheChangesBetween(
  before: ReadonlyMap<string, string> | null,
  after: ReadonlyMap<string, string> | null,
): { added: string[]; removed: string[]; changed: string[] } | Record<string, never> {
  if (before === null || after === null) {
    return {};
  }
  const added = [...after.keys()].filter((name) => !before.has(name)).toSorted();
  const removed = [...before.keys()].filter((name) => !after.has(name)).toSorted();
  const changed = [...after.keys()]
    .filter((name) => before.has(name) && before.get(name) !== after.get(name))
    .toSorted();
  return { added, removed, changed };
}

export function unknownTypeIn(message: string): string | null {
  const found =
    /(?:Could not find (?:base class|type)|Cannot find class|Identifier) "?([A-Za-z_][A-Za-z0-9_]*)"?(?: not declared| in the current scope|\b)/.exec(
      message,
    );
  return found?.[1] ?? null;
}

export interface UnloadedType {
  readonly type: string;
  readonly declaredIn: string;
  readonly inTheClassCache: boolean;
}

export function unloadedTypes(
  messages: readonly string[],
  declared: ReadonlyMap<string, string>,
  cached: ReadonlyMap<string, string> | null,
): UnloadedType[] {
  const seen = new Set<string>();
  const found: UnloadedType[] = [];
  for (const message of messages) {
    const type = unknownTypeIn(message);
    const declaredIn = type === null ? undefined : declared.get(type);
    if (type === null || declaredIn === undefined || seen.has(type)) {
      continue;
    }
    seen.add(type);
    found.push({ type, declaredIn, inTheClassCache: cached?.has(type) === true });
  }
  return found;
}

export function uncachedFor(
  projectPath: string,
  messagesPer: readonly (readonly string[])[],
): UnloadedType[][] {
  if (!messagesPer.some((messages) => messages.some((message) => unknownTypeIn(message) !== null))) {
    return messagesPer.map(() => []);
  }
  const declared = declaredClasses(projectPath);
  const cached = cachedClasses(projectPath);
  return messagesPer.map((messages) =>
    unloadedTypes(messages, declared, cached).filter((type) => !type.inTheClassCache),
  );
}

export function declaredButUncached(projectPath: string, name: string): string | null {
  if (name === '' || cachedClasses(projectPath)?.has(name) === true) {
    return null;
  }
  return declaredClasses(projectPath).get(name) ?? null;
}

const UNKNOWN_CLASS = [
  /Identifier "([A-Za-z_][A-Za-z0-9_]*)" not declared/,
  /Could not find type "([A-Za-z_][A-Za-z0-9_]*)"/,
  /Could not find base class "([A-Za-z_][A-Za-z0-9_]*)"/,
  /Could not resolve class "([A-Za-z_][A-Za-z0-9_]*)"/,
];

export function classesStartedWithout(
  messages: readonly { readonly text: string }[],
  before: ReadonlyMap<string, string> | null,
  after: ReadonlyMap<string, string>,
): string[] {
  const named = new Set<string>();
  for (const { text } of messages) {
    for (const shape of UNKNOWN_CLASS) {
      const name = shape.exec(text)?.[1];
      if (name !== undefined && after.has(name) && before?.has(name) !== true) {
        named.add(name);
      }
    }
  }
  return [...named].toSorted();
}

export function cacheWrittenAt(projectPath: string): number | null {
  const cache = join(projectPath, '.godot', 'global_script_class_cache.cfg');
  try {
    return statSync(cache).mtimeMs;
  } catch {
    return null;
  }
}

export function declaredSince(
  projectPath: string,
  paths: ReadonlyMap<string, string>,
  names: readonly string[],
  since: number,
): string[] {
  return names.filter((name) => {
    const path = paths.get(name);
    if (!path?.startsWith('res://')) {
      return false;
    }
    try {
      return statSync(join(projectPath, path.slice('res://'.length))).mtimeMs > since;
    } catch {
      return false;
    }
  });
}

export function cachedAtMissingPaths(cached: Map<string, string>, projectPath: string): string[] {
  return [...cached]
    .filter(
      ([, path]) => path.startsWith('res://') && !existsSync(join(projectPath, path.slice('res://'.length))),
    )
    .map(([name]) => name)
    .toSorted();
}

export function staleAgainst(cached: Map<string, string>, projectPath: string, sources?: Sources): string[] {
  const languages = cachedLanguages(projectPath);
  const holds = (name: string, scripts: readonly string[]): boolean => {
    const held = cached.get(name);
    return (
      held !== undefined &&
      (scripts.includes(held) || isCarried(held, languages.get(name) ?? 'GDScript', projectPath))
    );
  };
  return [...classDeclarers(projectPath, sources)]
    .filter(([name, scripts]) => !holds(name, scripts))
    .map(([name]) => name);
}

function isCarried(path: string, language: string, projectPath: string): boolean {
  if (language === 'GDScript' || (language === 'C#' && !path.endsWith('.cs'))) {
    return false;
  }
  return path.startsWith('res://') && existsSync(join(projectPath, path.slice('res://'.length)));
}

function cachedLanguages(projectPath: string): Map<string, string> {
  return new Map(
    [...(cachedEntries(projectPath) ?? [])].map(([name, entry]) => [
      name,
      /"language":\s*&"([^"]+)"/.exec(entry)?.[1] ?? 'GDScript',
    ]),
  );
}

export function staleClassNames(projectPath: string): string[] {
  const cached = cachedClasses(projectPath);
  return cached === null ? [...declaredClasses(projectPath).keys()] : staleAgainst(cached, projectPath);
}

export interface UnseenClass {
  readonly className: string;
  readonly path: string;
}

export function heldButGone(projectPath: string, editorHolds: readonly string[]): string[] {
  const declared = declaredClasses(projectPath);
  return editorHolds.filter((name) => !declared.has(name)).toSorted();
}

export function unseenByEditor(projectPath: string, editorHolds: readonly string[]): UnseenClass[] {
  const held = new Set(editorHolds);
  return [...declaredClasses(projectPath)]
    .filter(([name]) => !held.has(name))
    .map(([className, path]) => ({ className, path }))
    .toSorted((one, other) =>
      one.className < other.className ? -1 : one.className > other.className ? 1 : 0,
    );
}
