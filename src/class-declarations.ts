import { join, posix } from 'node:path';
import { codeOf } from './gdscript-regions.js';
import { shapeOf } from './gdscript-shape.js';
import { bytesOf } from './listed-reads.js';
import { walkProject } from './project-walk.js';

const DECLARATION = /^(?:@[a-z_]+(?:\([^)\n]*\))?\s+)*class_name\s+([A-Za-z_][A-Za-z0-9_]*)/m;

const TOOL = /^[ \t]*(?:@[a-z_]+(?:\([^)\n]*\))?[ \t]+)*@tool\b/m;

export function isToolScript(source: string): boolean {
  return TOOL.test(codeOf(source));
}

export type Sources = Iterable<readonly [script: string, source: string]>;

export function classDeclarers(
  projectPath: string,
  sources: Sources = scriptSources(projectPath),
): Map<string, string[]> {
  const declarers = new Map<string, string[]>();
  for (const [script, source] of sources) {
    const found = declaredClassOf(source);
    if (found !== null) {
      declarers.set(found, [...(declarers.get(found) ?? []), script]);
    }
  }
  return declarers;
}

function scriptSources(projectPath: string): Map<string, string> {
  const sources = new Map<string, string>();
  eachScript(projectPath, (script, source) => {
    sources.set(script, source);
  });
  return sources;
}

export function declaredClasses(projectPath: string): Map<string, string> {
  return new Map([...classDeclarers(projectPath)].map(([name, scripts]) => [name, scripts.at(-1) ?? '']));
}

interface DeclaredClass {
  readonly path: string;
  readonly extends: string;
  readonly abstract: boolean;
}

const ABSTRACT_HEADER = /^((?:@[\p{L}_][\p{L}\p{N}_]*(?:\([^)]*\))?\s+)*)(?:class_name|extends)\s/mu;

export function declaredClassLines(projectPath: string): Map<string, DeclaredClass> {
  const sources = scriptSources(projectPath);
  const named = new Map<string, string>();
  for (const [script, source] of sources) {
    const found = declaredClassOf(source);
    if (found !== null) {
      named.set(script, found);
    }
  }
  const baseOf = (script: string, seen: Set<string>): string => {
    const extendsAs = shapeOf(sources.get(script) ?? '').body.extendsAs;
    if (extendsAs === null) {
      return 'RefCounted';
    }
    const quote = extendsAs[0];
    if (quote !== '"' && quote !== "'") {
      return extendsAs;
    }
    const given = extendsAs.slice(1, -1);
    const path = given.startsWith('res://')
      ? given
      : posix.join(posix.dirname(script), given).replace(/^res:\/(?!\/)/, 'res://');
    const name = named.get(path);
    if (name !== undefined) {
      return name;
    }
    if (!sources.has(path) || seen.has(path)) {
      return extendsAs;
    }
    seen.add(path);
    return baseOf(path, seen);
  };
  const lines = new Map<string, DeclaredClass>();
  for (const [script, name] of named) {
    const header = ABSTRACT_HEADER.exec(codeOf(sources.get(script) ?? ''))?.[1] ?? '';
    lines.set(name, {
      path: script,
      extends: baseOf(script, new Set([script])),
      abstract: /@abstract\b/u.test(header),
    });
  }
  return lines;
}

export function declaredClassOf(source: string): string | null {
  return DECLARATION.exec(source)?.[1] ?? null;
}

export function eachScript(projectPath: string, each: (script: string, source: string) => void): void {
  for (const folder of walkProject(projectPath, { withOurs: true }).folders) {
    const prefix = folder.folder === '' ? 'res://' : `res://${folder.folder}/`;
    for (const file of folder.files) {
      if (!file.name.endsWith('.gd')) {
        continue;
      }
      const source = bytesOf(join(folder.path, file.name));
      if (source !== null) {
        each(`${prefix}${file.name}`, source.toString('utf8'));
      }
    }
  }
}

export function scriptsInside(projectPath: string): [string, string][] {
  const scripts: [string, string][] = [];
  for (const folder of walkProject(projectPath, { withOurs: true, inside: projectPath }).folders) {
    const prefix = folder.folder === '' ? 'res://' : `res://${folder.folder}/`;
    for (const file of folder.files) {
      if (file.twin || !file.name.endsWith('.gd')) {
        continue;
      }
      const source = bytesOf(join(folder.path, file.name));
      if (source !== null) {
        scripts.push([`${prefix}${file.name}`, source.toString('utf8')]);
      }
    }
  }
  return scripts;
}

export interface NamingScript {
  readonly script: string;
  readonly tool: boolean;
}

export function scriptsNaming(projectPath: string, classes: readonly string[]): NamingScript[] {
  const named = new Map(classes.map((name) => [name, '']));
  const naming: NamingScript[] = [];
  eachScript(projectPath, (script, source) => {
    const declares = DECLARATION.exec(source)?.[1];
    if (declares !== undefined && named.has(declares)) {
      return;
    }
    const code = codeOf(source);
    if (classesNamedIn(code, named).length > 0) {
      naming.push({ script, tool: TOOL.test(code) });
    }
  });
  return naming.toSorted((a, b) => a.script.localeCompare(b.script));
}

export function scriptsDeclaring(projectPath: string, classes: readonly string[]): NamingScript[] {
  const named = new Set(classes);
  const declaring: NamingScript[] = [];
  eachScript(projectPath, (script, source) => {
    const declares = DECLARATION.exec(source)?.[1];
    if (declares !== undefined && named.has(declares)) {
      declaring.push({ script, tool: TOOL.test(codeOf(source)) });
    }
  });
  return declaring.toSorted((a, b) => a.script.localeCompare(b.script));
}

export function classesNamedIn(source: string, known: ReadonlyMap<string, string>): string[] {
  const named = new Set<string>();
  for (const [word] of source.matchAll(/\b[A-Z][A-Za-z0-9_]*\b/g)) {
    if (known.has(word)) {
      named.add(word);
    }
  }
  return [...named].toSorted();
}
