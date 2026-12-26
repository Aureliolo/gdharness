// The editor writes its class list back over `.godot/global_script_class_cache.cfg`, so a game launched
// in between dies on "Could not find type": https://github.com/godotengine/godot/issues/42786.

import { existsSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { codeOf } from './gdscript-regions.js';
import { shapeOf } from './gdscript-shape.js';
import { bytesOf } from './listed-reads.js';
import { walkProject } from './project-walk.js';
import { isRecord } from './records.js';
import { readWhole, readWholeAsync } from './whole-file.js';

const DECLARATION = /^(?:@[a-z_]+(?:\([^)\n]*\))?\s+)*class_name\s+([A-Za-z_][A-Za-z0-9_]*)/m;

const TOOL = /^[ \t]*(?:@[a-z_]+(?:\([^)\n]*\))?[ \t]+)*@tool\b/m;

export function isToolScript(source: string): boolean {
  return TOOL.test(codeOf(source));
}

type Sources = Iterable<readonly [script: string, source: string]>;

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

function addonOf(path: string): string | undefined {
  return /^res:\/\/addons\/([^/]+)\//.exec(path)?.[1];
}

export function withAddonPathsCounted(paths: readonly string[]): {
  own: string[];
  inAddons: Record<string, number>;
} {
  const own: string[] = [];
  const inAddons: Record<string, number> = {};
  for (const path of paths) {
    const addon = addonOf(path);
    if (addon === undefined) {
      own.push(path);
    } else {
      inAddons[addon] = (inAddons[addon] ?? 0) + 1;
    }
  }
  return { own, inAddons };
}

export function classesWithAddonsCounted(
  classes: readonly unknown[],
  listed: ReadonlySet<string>,
): { classes: unknown[]; inAddons: Record<string, number> } {
  const kept: unknown[] = [];
  const inAddons: Record<string, number> = {};
  for (const entry of classes) {
    const path = isRecord(entry) ? entry['path'] : '';
    const addon = addonOf(typeof path === 'string' ? path : '');
    if (addon === undefined || listed.has(addon)) {
      kept.push(entry);
    } else {
      inAddons[addon] = (inAddons[addon] ?? 0) + 1;
    }
  }
  return { classes: kept, inAddons };
}

export function withAddonClassesCounted(
  rebuilt: Readonly<Record<string, unknown>>,
  listed: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const counted: Record<string, unknown> = { ...rebuilt };
  for (const key of ['added', 'changed']) {
    const names = rebuilt[key];
    if (!Array.isArray(names)) {
      continue;
    }
    const own: unknown[] = [];
    const perAddon: Record<string, number> = {};
    for (const name of names) {
      const addon = addonOf(listed.get(String(name)) ?? '');
      if (addon === undefined) {
        own.push(name);
      } else {
        perAddon[addon] = (perAddon[addon] ?? 0) + 1;
      }
    }
    if (Object.keys(perAddon).length > 0) {
      counted[key] = own;
      counted[`${key}InAddons`] = perAddon;
    }
  }
  return counted;
}

export interface MissingMember {
  readonly member: string;
  readonly type: string;
  readonly kind: 'method' | 'property' | 'member' | 'static method' | 'enum member';
  readonly enum?: string;
}

export function missingMemberIn(message: string): MissingMember | null {
  const inferred =
    /The (method|property) "([^"(]+)(?:\(\))?" is not present on the inferred type "([^"]+)"/.exec(message);
  if (inferred !== null) {
    return {
      kind: inferred[1] === 'property' ? 'property' : 'method',
      member: inferred[2] ?? '',
      type: inferred[3] ?? '',
    };
  }
  const called = /Static function "([A-Za-z_]\w*)\(\)" not found in base "([A-Za-z_]\w*)"/.exec(message);
  if (called !== null) {
    return { kind: 'static method', member: called[1] ?? '', type: called[2] ?? '' };
  }
  const inBase = /Cannot find member "([A-Za-z_]\w*)" in base "([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*))?"/.exec(
    message,
  );
  if (inBase === null) {
    return null;
  }
  const member = inBase[1] ?? '';
  const type = inBase[2] ?? '';
  const enumName = inBase[3];
  return enumName === undefined
    ? { kind: 'member', member, type }
    : { kind: 'enum member', member, type, enum: enumName };
}

export const EXTERNAL_MEMBER = 'Could not resolve external class member "';

export function externalMemberIn(
  message: string,
  line: string | undefined,
  classes: ReadonlyMap<string, string>,
): MissingMember | null {
  const member = new RegExp(String.raw`${EXTERNAL_MEMBER}([A-Za-z_]\w*)"`).exec(message)?.[1];
  if (member === undefined || line === undefined) {
    return null;
  }
  for (const [, type] of line.matchAll(new RegExp(String.raw`\b([A-Za-z_]\w*)\s*\.\s*${member}\b`, 'g'))) {
    if (type !== undefined && classes.has(type)) {
      return { kind: 'member', member, type };
    }
  }
  return null;
}

function baseScriptOf(
  source: string,
  from: string,
  classes: ReadonlyMap<string, string>,
): string | undefined {
  const found =
    /^(?:@\w+(?:\([^)]*\))?\s+)*(?:class_name\s+\w+\s+)?extends\s+(?:"([^"]+)"|'([^']+)'|([A-Za-z_]\w*))/m.exec(
      source,
    );
  const quoted = found?.[1] ?? found?.[2];
  if (quoted !== undefined) {
    return quoted.startsWith('res://')
      ? quoted
      : posix.join(posix.dirname(from), quoted).replace(/^res:\/(?!\/)/, 'res://');
  }
  const named = found?.[3];
  return named === undefined ? undefined : classes.get(named);
}

export function declaresMember(source: string, missing: MissingMember): boolean {
  const name = missing.member.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const top = String.raw`^(?:@\w+(?:\([^)]*\))?\s+)*`;
  const declared = (kinds: string): boolean =>
    new RegExp(String.raw`${top}(?:${kinds})\s+${name}\b`, 'm').test(source);
  if (missing.kind === 'method') {
    return new RegExp(String.raw`${top}(?:static\s+)?func\s+${name}\s*\(`, 'm').test(source);
  }
  if (missing.kind === 'static method') {
    return new RegExp(String.raw`${top}static\s+func\s+${name}\s*\(`, 'm').test(source);
  }
  if (missing.kind === 'enum member') {
    return enumValues(source, missing.enum ?? '').includes(missing.member);
  }
  const kinds =
    missing.kind === 'property'
      ? String.raw`(?:static\s+)?(?:var|func)|const|enum|class|signal`
      : String.raw`static\s+(?:var|func)|const|enum|class`;
  return declared(kinds) || enumValues(source, null).includes(missing.member);
}

function enumValues(source: string, named: string | null): string[] {
  const opening =
    named === null
      ? /^enum\s*\{([^}]*)\}/gm
      : new RegExp(String.raw`^enum\s+${named.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\s*\{([^}]*)\}`, 'gm');
  const values: string[] = [];
  for (const [, body] of source.matchAll(opening)) {
    const uncommented = (body ?? '')
      .split('\n')
      .map((line) => line.replace(/#.*$/, ''))
      .join('\n');
    for (const part of uncommented.split(',')) {
      const value = /^\s*([A-Za-z_]\w*)/.exec(part)?.[1];
      if (value !== undefined) {
        values.push(value);
      }
    }
  }
  return values;
}

export function unknownTypeIn(message: string): string | null {
  const found =
    /(?:Could not find (?:base class|type)|Cannot find class|Identifier) "?([A-Za-z_][A-Za-z0-9_]*)"?(?: not declared| in the current scope|\b)/.exec(
      message,
    );
  return found?.[1] ?? null;
}

interface UnloadedType {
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

export function classesNamedIn(source: string, known: ReadonlyMap<string, string>): string[] {
  const named = new Set<string>();
  for (const [word] of source.matchAll(/\b[A-Z][A-Za-z0-9_]*\b/g)) {
    if (known.has(word)) {
      named.add(word);
    }
  }
  return [...named].toSorted();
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

export interface Contradicted extends MissingMember {
  readonly declaredIn: string;
}

export function contradictedDiagnostics(
  messages: readonly string[],
  classes: ReadonlyMap<string, string>,
  sourceOf: (resourcePath: string) => string | null,
  alsoDenied: readonly MissingMember[] = [],
): Contradicted[] {
  const keyOf = (missing: MissingMember): string =>
    [missing.type, missing.enum ?? '', missing.member].join('.');
  const denials = [
    ...messages
      .map((message) => missingMemberIn(message))
      .filter((missing): missing is MissingMember => missing !== null),
    ...alsoDenied,
  ];
  const calledOnTheClass = new Set(
    denials.filter((missing) => missing.kind === 'static method').map((missing) => keyOf(missing)),
  );
  const read = new Map<string, string | null>();
  const sourceAt = (path: string): string | null => {
    if (!read.has(path)) {
      read.set(path, sourceOf(path));
    }
    return read.get(path) ?? null;
  };
  const found = new Map<string, Contradicted>();
  for (const missing of denials) {
    const key = keyOf(missing);
    if (found.has(key) || (missing.kind === 'method' && calledOnTheClass.has(key))) {
      continue;
    }
    const seen = new Set<string>();
    let at = classes.get(missing.type);
    while (at !== undefined && !seen.has(at)) {
      seen.add(at);
      const source = sourceAt(at);
      if (source === null) {
        break;
      }
      if (declaresMember(source, missing)) {
        found.set(key, { ...missing, declaredIn: at });
        break;
      }
      at = baseScriptOf(source, at, classes);
    }
  }
  return [...found.values()];
}

export function staleAnalysisNote(
  contradicted: readonly Contradicted[],
  dependsOn: readonly string[],
): string {
  if (contradicted.length === 0) {
    return '';
  }
  const types = new Set(contradicted.map((one) => one.type));
  const onInstances = contradicted.filter((one) => one.kind === 'method' || one.kind === 'property');
  const onTheClass = contradicted.filter(
    (one) => one.kind === 'member' || one.kind === 'static method' || one.kind === 'enum member',
  );
  return [
    `The editor is reporting against an older copy of ${types.size === 1 ? 'a type' : 'some types'} ` +
      'named under contradictedByTheFile. Each member listed is declared in the script under its ' +
      'declaredIn, the class itself or a project class it extends, so those diagnostics are wrong ' +
      'however the code is written.',
    instanceRemedy(onInstances, dependsOn, onTheClass.length > 0),
    classRemedy(onTheClass),
  ]
    .filter((part) => part !== '')
    .join(' ');
}

function written(one: Contradicted): string {
  return [one.type, ...(one.enum === undefined ? [] : [one.enum]), one.member].join('.');
}

function declaringScripts(entries: readonly Contradicted[]): string[] {
  return [...new Set(entries.map((one) => one.declaredIn))].toSorted();
}

function instanceRemedy(
  entries: readonly Contradicted[],
  dependsOn: readonly string[],
  besideOthers: boolean,
): string {
  if (entries.length === 0) {
    return '';
  }
  const declaring = declaringScripts(entries);
  const lever =
    dependsOn.length === 0
      ? ', and the named types depend on no other global class, so that lever is not available here. ' +
        'That is the common case rather than the awkward one: an edit near a type that depends on ' +
        'something refreshes it before the fault is noticed, which is why a type with no ' +
        'dependencies is where this turns up'
      : `, so changing ${[...dependsOn].toSorted().join(' or ')} and then rescanning is worth a try`;
  return (
    `${besideOthers ? `For ${entries.map(written).join(', ')}, run` : 'Run'} editor_rescan first: ` +
    'it costs about half a second, and it has cleared this in every reproduction measured since the ' +
    'scan timing was fixed: both in one project, the scan returning in 243ms and 275ms, and one in ' +
    'another where the same call also rebuilt the copy. ' +
    'The fault behind it is that a script the editor has loaded keeps the copy it built, and nothing ' +
    `rebuilds that copy when the file changes. ${
      declaring.length === 1
        ? `editor_rescan with reloadScript set to ${declaring[0]} recompiles that copy`
        : `editor_rescan with reloadScript set to ${JSON.stringify(declaring)} recompiles those copies`
    } from the file into the same ` +
    'object and answers with what that added under methodsAdded and constantsAdded. Read that and the ' +
    'next diagnostics as two readings, because they are of two things: measured in one window on ' +
    'one editor, the analyser resolved a call to a newly added method while the built copy of that ' +
    'same script did not have it. So the reload is worth doing and is not what clears these. The ' +
    'scan is. The other lever measured is that a held type is refreshed when something it ' +
    `depends on changes rather than when it changes itself${lever}. editor_launch restart has always ` +
    'worked and costs a window. project_import refresh_classes does not, and answers added: [] while ' +
    'this is happening.'
  );
}

function classRemedy(entries: readonly Contradicted[]): string {
  if (entries.length === 0) {
    return '';
  }
  const declaring = declaringScripts(entries);
  const reload =
    declaring.length === 1
      ? `editor_rescan with reloadScript set to ${declaring[0]}`
      : `editor_rescan with reloadScript set to ${JSON.stringify(declaring)}`;
  return (
    `For ${entries.map(written).join(', ')}, run ${reload} first. In the one project ` +
    'that has reproduced a stale enum member, three times, the reload cleared it at once each time, ' +
    'and the one plain editor_rescan tried left the diagnostic standing.'
  );
}

export interface NotReloaded {
  readonly scriptPath: string;
  readonly problem: string;
  readonly tool?: true;
}

export function notReloadedNote(broughtIn: readonly string[], notReloaded: readonly NotReloaded[]): string {
  const tried = notReloaded.filter((one) => one.tool !== true).map((one) => one.scriptPath);
  const tools = notReloaded.filter((one) => one.tool === true).map((one) => one.scriptPath);
  const all = [...tried, ...tools];
  const remedies: string[] = [];
  if (tried.length > 0) {
    remedies.push(
      `For ${tried.join(', ')}: editor_rescan with reloadScript on ${tried.length === 1 ? 'it' : 'each'}, or editor_launch restart.`,
    );
  }
  if (tools.length > 0) {
    remedies.push(
      `For ${tools.join(', ')}, ${tools.length === 1 ? 'a @tool script' : '@tool scripts'}, which ${tools.length === 1 ? 'runs' : 'run'} inside the editor and ${tools.length === 1 ? 'is' : 'are'} not reloaded from inside a call: editor_launch restart.`,
    );
  }
  return `The scan brought in ${broughtIn.join(', ')}, and ${all.join(', ')} ${all.length === 1 ? 'names one of them and' : 'name them and'} could not be reloaded, so the editor still holds the copy it compiled before and reports what that copy has to the language server. dependentsNotReloaded says what each failed on. ${remedies.join(' ')}`;
}

export interface FailedReload {
  readonly script: string;
  readonly code: number;
  readonly codeName: string;
  readonly heldBefore: readonly string[];
  readonly heldAfter: readonly string[];
  readonly constantsBefore: readonly string[];
  readonly constantsAfter: readonly string[];
  readonly names: readonly string[];
  readonly restored: boolean;
  readonly restoredAs: string;
  readonly builtOn?: string;
  readonly builtOnUnchecked?: boolean;
}

export interface ReloadedFirst {
  readonly scriptPath: string;
  readonly reloadedFor: string;
  readonly methodsAdded?: readonly string[];
  readonly constantsAdded?: readonly string[];
}

export function reloadDifference(reloaded: {
  readonly methods?: readonly string[];
  readonly heldBefore?: readonly string[];
  readonly constants?: readonly string[];
  readonly heldConstantsBefore?: readonly string[];
}): Record<string, unknown> {
  const between = (
    before: readonly string[] | undefined,
    after: readonly string[] | undefined,
  ): { added: string[]; removed: string[] } | null => {
    if (before === undefined || after === undefined) {
      return null;
    }
    const was = new Set(before);
    const is = new Set(after);
    return { added: after.filter((name) => !was.has(name)), removed: before.filter((name) => !is.has(name)) };
  };
  const methods = between(reloaded.heldBefore, reloaded.methods);
  const constants = between(reloaded.heldConstantsBefore, reloaded.constants);
  return {
    ...(reloaded.methods === undefined ? {} : { methodsHeld: reloaded.methods.length }),
    ...(methods === null ? {} : { methodsAdded: methods.added, methodsRemoved: methods.removed }),
    ...(reloaded.constants === undefined ? {} : { constantsHeld: reloaded.constants.length }),
    ...(constants === null ? {} : { constantsAdded: constants.added, constantsRemoved: constants.removed }),
  };
}

export function failedReloadNote(failed: FailedReload): string {
  const missing = (before: readonly string[], after: readonly string[]): string[] =>
    before.filter((name) => !after.includes(name));
  const lost = [
    ...missing(failed.heldBefore, failed.heldAfter),
    ...missing(failed.constantsBefore, failed.constantsAfter),
  ];
  const unchanged =
    lost.length === 0 &&
    missing(failed.heldAfter, failed.heldBefore).length === 0 &&
    missing(failed.constantsAfter, failed.constantsBefore).length === 0;
  const answered =
    failed.codeName === '' ? `error ${failed.code}` : `error ${failed.code}, ${failed.codeName}`;
  const unusable =
    'A failed compile leaves the copy the editor holds unusable, measured on 4.7.2: the editor can make no instance of it, and one it already made has lost its methods, while its member lists read as before.';
  let copy: string;
  if (!failed.restored) {
    copy = `${unusable} The editor compiled it again from the text it was built from, and that failed too${failed.restoredAs === '' ? '' : ` (${failed.restoredAs})`}, so it stays that way until the script compiles: reload it then, or restart the editor with editor_launch restart.`;
  } else if (unchanged) {
    copy =
      'The copy the editor holds was compiled again from the text it was built from, which puts it back as it was, with the members it held before, which listMembers lists.';
  } else {
    copy = `The copy the editor holds was compiled again from the text it was built from and changed even so${lost.length === 0 ? '' : `, and has lost ${lost.join(', ')}`}: anything diagnosed against it now is answered from what is left, and reloading it once it compiles rebuilds it.`;
  }
  const advice =
    failed.names.length === 0
      ? ''
      : ` If they deny a member of ${failed.names.join(' or ')} that its file declares, the editor's copy of that class is behind: reload that class first with reloadScript and then this script, the order that cleared it in the one project that has met this.`;
  const order =
    failed.builtOn === undefined
      ? advice
      : ` ${failed.builtOn}${failed.builtOnUnchecked === true ? advice : ''}`;
  return (
    `${failed.script} did not compile: Godot answered ${answered}. ${copy} ` +
    `script_diagnostics on it gives the errors.${order}`
  );
}

export function uncachedClassNote(types: readonly string[]): string {
  if (types.length === 0) {
    return '';
  }
  const one = types.length === 1;
  return (
    `${types.join(', ')} ${one ? 'is declared' : 'are declared'} in this project and missing from ` +
    `.godot/global_script_class_cache.cfg, so a game launched now would not resolve ${one ? 'it' : 'them'} ` +
    'either. Try editor_rescan first: it asks the editor already running and starts nothing, and it ' +
    'cleared this in 314ms in a second project with a 31-worker fan-out still importing. It is not ' +
    'always enough, because a file another engine has already imported reads as settled and the ' +
    'walk does not look inside it. project_import refresh_classes rewrites the cache from the ' +
    'declarations on disk and does reach that case, at the cost of a short headless engine, which ' +
    'is worth knowing when something else is already running against this project.'
  );
}

export function uncachedForTheEngineNote(projectPath: string, types: readonly UnloadedType[]): string {
  if (types.length === 0) {
    return '';
  }
  const one = types.length === 1;
  const named = types.map((type) => `${type.type} (${type.declaredIn})`).join(', ');
  const cacheExists = existsSync(join(projectPath, '.godot', 'global_script_class_cache.cfg'));
  const state = cacheExists
    ? `missing from .godot/global_script_class_cache.cfg, which is where the engine that compiled these scripts resolves a class name from, so the error is the cache being behind the files rather than the script.`
    : `the engine that compiled these scripts resolves a class name from .godot/global_script_class_cache.cfg, which has not been written yet, as in a project no editor has opened, so the error is the missing cache rather than the script.`;
  return (
    `${named} ${one ? 'is' : 'are'} declared in this project${cacheExists ? ' and' : ', but'} ${state} ` +
    `The cache was rebuilt from the declarations on disk before these scripts were compiled, and the rebuild could not list ${one ? 'it' : 'them'}. ` +
    'project_import refresh_classes names why under skipped.'
  );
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
