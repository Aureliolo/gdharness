/**
 * What the engine knows about the project's `class_name` declarations, against what is on disk.
 *
 * Godot fixes its global class list at start and the editor writes it back over
 * `.godot/global_script_class_cache.cfg`, so a game launched in between dies on "Could not find type":
 * https://github.com/godotengine/godot/issues/42786. Read from files, since it is asked before every run.
 */

import { existsSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { codeOf, shapeOf } from './gdscript-source.js';
import { bytesOf } from './listed-reads.js';
import { walkProject } from './project-walk.js';
import { isRecord } from './records.js';
import { readWhole, readWholeAsync } from './whole-file.js';

/**
 * What a `class_name` line looks like, including the annotations that may share it: `@abstract
 * class_name X` is one line in Godot 4.5 and later, and `@tool` and `@icon("...")` sit there too.
 * The same shape as the engine-side scanner in `operations/class_cache.gd`.
 */
const DECLARATION = /^(?:@[a-z_]+(?:\([^)\n]*\))?\s+)*class_name\s+([A-Za-z_][A-Za-z0-9_]*)/m;

/**
 * A `@tool` annotation, alone on its line or among the annotations sharing one, as [DECLARATION]
 * reads them. Read at the line start alone, `@icon("res://i.svg") @tool class_name Foo` would pass
 * for an ordinary script and be reloaded from inside a call.
 */
const TOOL = /^[ \t]*(?:@[a-z_]+(?:\([^)\n]*\))?[ \t]+)*@tool\b/m;

/** Whether [param source] is a `@tool` script, which runs inside the editor. Read from its code. */
export function isToolScript(source: string): boolean {
  return TOOL.test(codeOf(source));
}

/**
 * Every `class_name` declared under the project, to its scripts in the engine's scan order. A
 * directory holding a `.gdignore` is stepped over, as the engine does.
 */
export function classDeclarers(projectPath: string): Map<string, string[]> {
  const declarers = new Map<string, string[]>();
  eachScript(projectPath, (script, source) => {
    const found = declaredClassOf(source);
    if (found !== null) {
      declarers.set(found, [...(declarers.get(found) ?? []), script]);
    }
  });
  return declarers;
}

/**
 * Every `class_name` declared under the project, with the script a first scan gives it: the last of
 * its declarers, since the scan registers them in turn and each registration replaces the path.
 */
export function declaredClasses(projectPath: string): Map<string, string> {
  return new Map([...classDeclarers(projectPath)].map(([name, scripts]) => [name, scripts.at(-1) ?? '']));
}

/** A `class_name` a project script declares, with what it extends and whether it is abstract. */
interface DeclaredClass {
  readonly path: string;
  /**
   * The class it extends: a project class, an engine class, or as written when it names neither. A
   * base script with no class_name is passed through to what that script extends.
   */
  readonly extends: string;
  readonly abstract: boolean;
}

const ABSTRACT_HEADER = /^((?:@[\p{L}_][\p{L}\p{N}_]*(?:\([^)]*\))?\s+)*)(?:class_name|extends)\s/mu;

/**
 * Every class_name declared under the project, as [method declaredClasses] finds them, with what
 * each extends and whether it is abstract, read from the scripts because the class cache lags them.
 */
export function declaredClassLines(projectPath: string): Map<string, DeclaredClass> {
  const sources = new Map<string, string>();
  eachScript(projectPath, (script, source) => {
    sources.set(script, source);
  });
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

/**
 * Every script the engine would import, handed to [param each] as its `res://` path and source. A
 * directory with a `.gdignore` or its own `project.godot` is skipped, links are followed.
 */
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

/**
 * Each script inside the project as its `res://` path and its source, in the scan's order. A script
 * a link reaches is listed once, and none behind a link out of the project.
 */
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

/** A script naming a class, and whether it is a `@tool` script, which runs inside the editor. */
export interface NamingScript {
  readonly script: string;
  readonly tool: boolean;
}

/**
 * The project's scripts whose code names any of [param classes], other than their declarers, by path.
 *
 * Code only, comments and strings taken out, because what is found gets reloaded: a comment with the
 * word "Settings" once got the editor addon's tool executor reloaded mid-call and killed the editor.
 */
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

/**
 * The project's scripts declaring any of [param classes], in order of path, which are reloaded
 * before a script naming one. Godot keeps a parse of each script for others to resolve its class
 * through, and a renamed class stays on its old name there until the declaring script is reloaded.
 */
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

/**
 * Each class the cache lists, to the whole of its entry (base, path, icon and the rest) as the file
 * writes it, or null when there is no cache.
 */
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

/**
 * The classes added to, removed from and changed in the cache between [param before] and
 * [param after], each sorted, or nothing when either is unknown.
 */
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

/**
 * [param paths] with those inside an addon counted per addon rather than named, for the same reason
 * as its classes: the first run after gdUnit4 is copied in gives its two hundred scripts a uid, and
 * naming them buried the few lines the run had to say.
 */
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

/**
 * project_info's [param classes], each {name, path}, with those an addon declares counted per addon
 * under `inAddons` unless the addon is in [param listed]. Two large addons made the answer large
 * enough for a harness to move it out of the conversation.
 */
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

/**
 * [param rebuilt], a cache rebuild's answer, with addon classes counted per addon rather than named
 * and the project's own named. [param listed] is the rebuilt cache. Naming two hundred addon classes
 * buried the few lines a clean tier answers in.
 */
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

/**
 * A member a diagnostic says is missing, and the global class missing it. `method` and `property` are
 * looked for on an instance, `member` and `static method` on the class, and `enum member` in the
 * enum `enum` names.
 */
export interface MissingMember {
  readonly member: string;
  readonly type: string;
  readonly kind: 'method' | 'property' | 'member' | 'static method' | 'enum member';
  readonly enum?: string;
}

/**
 * The member and type a diagnostic says is missing, or null for any other diagnostic.
 * Shapes: "is not present on the inferred type", "Cannot find member ... in base" and "Static function
 * ... not found in base". Godot names an inner class's enum `Peal::Inner.Kind`, which is not read.
 */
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

/** A diagnostic naming only the member of another class it could not resolve. */
export const EXTERNAL_MEMBER = 'Could not resolve external class member "';

/**
 * The member an "external class member" diagnostic says is missing, and its class, read from
 * [param line]. Godot names only the member, so the class is the identifier before `.LIMIT`, taken
 * only when in [param classes]. Any other route, such as a preloaded constant, is left unread.
 */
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

/**
 * The script [param source] extends, as a resource path, or undefined for a native base or none.
 * A class name is looked up in [param classes]. A quoted path is taken as written, and one without
 * `res://` is read against [param from], the script's own path, as Godot reads it.
 */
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

/**
 * Whether [param source] declares [param missing] itself. Only its own declarations, never a base:
 * {@link contradictedDiagnostics} walks the bases. A member nothing declares says nothing either
 * way, and a contradiction needs the member found, so the conservative answer is the useful one.
 */
export function declaresMember(source: string, missing: MissingMember): boolean {
  const name = missing.member.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // At the start of a line with nothing before it but annotations: a global class's own members sit
  // at column 0, and one indented under `class Inner:` belongs to the inner class. `Peal.LIMIT` with
  // LIMIT declared only in Peal.Inner is denied rightly.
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
  // What the class itself answers by name: a static variable or function, a constant, an enum or inner
  // class, and the values of an unnamed enum. A plain variable or signal is not among them, and Godot
  // rightly denies `Peal.speed` for `var speed`. An instance answers all of those and more.
  const kinds =
    missing.kind === 'property'
      ? String.raw`(?:static\s+)?(?:var|func)|const|enum|class|signal`
      : String.raw`static\s+(?:var|func)|const|enum|class`;
  return declared(kinds) || enumValues(source, null).includes(missing.member);
}

/**
 * The values of every enum at the top of [param source] called [param named], or every unnamed one
 * when null. Read from the braces a line at a time so a word in a trailing comment does not count.
 * An inner class's enums are not read.
 */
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

/**
 * The type name a diagnostic says it cannot resolve, or null for any other diagnostic.
 *
 * "Not declared in the current scope" is loose, since a typo produces it too. That is safe because
 * nothing is claimed from the message alone: only a name declared on disk makes it wrong.
 */
export function unknownTypeIn(message: string): string | null {
  const found =
    /(?:Could not find (?:base class|type)|Cannot find class|Identifier) "?([A-Za-z_][A-Za-z0-9_]*)"?(?: not declared| in the current scope|\b)/.exec(
      message,
    );
  return found?.[1] ?? null;
}

/** A class the project declares that a diagnostic says cannot be resolved, and where to look. */
interface UnloadedType {
  readonly type: string;
  readonly declaredIn: string;
  /** Whether the cache a launched game reads already lists it, which decides the remedy. */
  readonly inTheClassCache: boolean;
}

/**
 * The types a diagnostic could not resolve that the project declares anyway.
 *
 * Which list has the class decides the remedy. Cached but unresolved by the editor: the editor is
 * behind, and only a restart clears it. On disk but not cached: `refresh_classes` rewrites the cache.
 */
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

/**
 * For each script's engine errors in [param messagesPer], the classes the project declares that the
 * errors could not resolve and the cache does not list. Declarations are read only when an error
 * could name a class, since the walk reads every script.
 */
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

/**
 * The script declaring the class [param name] when the cache does not list it, or null. An engine
 * knows a class_name only from the cache, so until it is rebuilt a create naming it is refused. Read
 * only when the cache lacks the name.
 */
export function declaredButUncached(projectPath: string, name: string): string | null {
  if (name === '' || cachedClasses(projectPath)?.has(name) === true) {
    return null;
  }
  return declaredClasses(projectPath).get(name) ?? null;
}

/**
 * The global classes a script names, which its analysed copy is built from, matched by name and not
 * parsed. A word in a string can match and costs one touch, while missing one costs a restart.
 */
export function classesNamedIn(source: string, known: ReadonlyMap<string, string>): string[] {
  const named = new Set<string>();
  for (const [word] of source.matchAll(/\b[A-Z][A-Za-z0-9_]*\b/g)) {
    if (known.has(word)) {
      named.add(word);
    }
  }
  return [...named].toSorted();
}

/** The ways an engine says a script names a class it does not know. */
const UNKNOWN_CLASS = [
  /Identifier "([A-Za-z_][A-Za-z0-9_]*)" not declared/,
  /Could not find type "([A-Za-z_][A-Za-z0-9_]*)"/,
  /Could not find base class "([A-Za-z_][A-Za-z0-9_]*)"/,
  /Could not resolve class "([A-Za-z_][A-Za-z0-9_]*)"/,
];

/**
 * The classes [param messages] call unknown that [param after] lists and [param before] did not,
 * by name. A rebuild runs in an engine holding the old list, so its autoloads are compiled against it.
 * A missing list knew no class.
 */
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

/** A diagnostic the file on disk disproves, and the script that disproves it. */
export interface Contradicted extends MissingMember {
  readonly declaredIn: string;
}

/**
 * The diagnostics among [param messages] that the files contradict, with no filesystem of its own.
 * A type the cache does not list is passed over. One entry per member: a static function called on
 * the class is denied twice, and the static reading decides so a plain `func` cannot satisfy it.
 */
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
    // Up the chain of project scripts, because a member is the type's whether its own file or a
    // base declares it: `Store extends PriceList` has `item_sells` from price_list.gd.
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

/**
 * What to tell a caller whose diagnostics the files contradict. It leads with the scan, which has
 * cleared this elsewhere, so the figures are attributed, and `waitedMs` is its return time. Enum
 * members and constants run the other way, in {@link classRemedy}.
 */
export function staleAnalysisNote(
  contradicted: readonly Contradicted[],
  dependsOn: readonly string[],
): string {
  if (contradicted.length === 0) {
    return '';
  }
  // Counted by type rather than by diagnostic: two members missing from one class is two entries
  // and one stale type.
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

/**
 * The remedy for methods and properties the diagnostics deny, which the scan has cleared. Named by
 * member only when members of the class itself are listed beside them, since those are answered the
 * other way round.
 */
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

/**
 * The remedy for what the diagnostics deny on the class itself (enum members, constants, static
 * functions): the reload first. A downstream project measured it on enum members only, so the
 * reading is attributed and the sentence says which kind was unmeasured.
 */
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

/** A script naming a class a scan brought in that was not reloaded, and why. */
export interface NotReloaded {
  readonly scriptPath: string;
  readonly problem: string;
  /** Left alone for being a `@tool` script, rather than tried and refused. */
  readonly tool?: true;
}

/**
 * What a caller is told about scripts naming a class the scan brought in that were not reloaded, with
 * the remedy for each. A refused one is retried with `reloadScript`. A `@tool` script is not,
 * since `reloadScript` refuses it for the same reason the rescan did.
 */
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

/** A reload the editor refused, and what the copy it holds had before and has now. */
export interface FailedReload {
  readonly script: string;
  readonly code: number;
  /** Godot's own name for [member code], empty when the editor gave none. */
  readonly codeName: string;
  readonly heldBefore: readonly string[];
  readonly heldAfter: readonly string[];
  readonly constantsBefore: readonly string[];
  readonly constantsAfter: readonly string[];
  /** The project's global classes the script's file names, other than its own. */
  readonly names: readonly string[];
  /**
   * Whether the editor compiled the copy again from the text it held before, which makes it usable
   * again.
   */
  readonly restored: boolean;
  /** Godot's own name for why that compile failed too, when it did. */
  readonly restoredAs: string;
  /**
   * What the editor said of the scripts this one is compiled against being held behind their files,
   * in place of the advice to find such a class by reading the errors.
   */
  readonly builtOn?: string;
  /** Set when the editor would not say, which leaves the advice as the one way to find such a class. */
  readonly builtOnUnchecked?: boolean;
}

/** A script reloaded ahead of one that failed to compile against the copy of it the editor held. */
export interface ReloadedFirst {
  readonly scriptPath: string;
  /** The script that failed against the old copy, and was compiled again after. */
  readonly reloadedFor: string;
  readonly methodsAdded?: readonly string[];
  readonly constantsAdded?: readonly string[];
}

/**
 * What a reload changed in the editor's copy, from its member lists before and after, with the count
 * afterwards. The count catches a reload that compiled nothing and answered OK. Enum values come as
 * `Kind.SHORT` among the constants.
 */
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

/**
 * What a failed reload leaves, measured on 4.7.2: the copy is unusable while its member lists read
 * as before. The addon compiles the copy's source again, and the note says it is as it was only when
 * that worked. Reloading a class the script names first cleared it.
 */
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

/**
 * What to tell a caller whose diagnostics name a class the cache has not got. The scan goes first
 * since it starts no engine, and `refresh_classes` may be forbidden beside a bench. A file another
 * engine already imported is skipped by the scan, which is what `refresh_classes` is for.
 */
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

/**
 * The same state met by a headless engine compiling the scripts, where no editor is open to scan.
 * The engine resolves a class only from the cache file, so the remedy is the one that rewrites it.
 */
export function uncachedForTheEngineNote(projectPath: string, types: readonly UnloadedType[]): string {
  if (types.length === 0) {
    return '';
  }
  const one = types.length === 1;
  const named = types.map((type) => `${type.type} (${type.declaredIn})`).join(', ');
  // A project never opened has no cache at all, and saying a class is missing from a file that is
  // not there sends a caller looking for a stale one.
  const cacheExists = existsSync(join(projectPath, '.godot', 'global_script_class_cache.cfg'));
  const state = cacheExists
    ? `missing from .godot/global_script_class_cache.cfg, which is where the engine that compiled these scripts resolves a class name from, so the error is the cache being behind the files rather than the script.`
    : `the engine that compiled these scripts resolves a class name from .godot/global_script_class_cache.cfg, which has not been written yet, as in a project no editor has opened, so the error is the missing cache rather than the script.`;
  // Every compile here rebuilds the cache first, so a class still missing is one the rebuild left out.
  return (
    `${named} ${one ? 'is' : 'are'} declared in this project${cacheExists ? ' and' : ', but'} ${state} ` +
    `The cache was rebuilt from the declarations on disk before these scripts were compiled, and the rebuild could not list ${one ? 'it' : 'them'}. ` +
    'project_import refresh_classes names why under skipped.'
  );
}

/**
 * When the cache was last written, or null when there is none. The editor writes the file after the
 * scan reports itself finished, so comparing times tells whether the answer about to be given still
 * describes the file.
 */
export function cacheWrittenAt(projectPath: string): number | null {
  const cache = join(projectPath, '.godot', 'global_script_class_cache.cfg');
  try {
    return statSync(cache).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Which of [param names] are declared by a script written after [param since]. A file taken away
 * and put back (a stash, a checkout, a move) is newer than a cache the editor wrote while it was
 * gone, and a rescan picks that class up, so no restart is needed.
 */
export function declaredSince(
  projectPath: string,
  paths: ReadonlyMap<string, string>,
  names: readonly string[],
  since: number,
): string[] {
  return names.filter((name) => {
    const path = paths.get(name);
    if (path === undefined || !path.startsWith('res://')) {
      return false;
    }
    try {
      return statSync(join(projectPath, path.slice('res://'.length))).mtimeMs > since;
    } catch {
      return false;
    }
  });
}

/**
 * The classes a cache records at a path that is not on disk, by name. Every entry must name a file.
 * A stale editor still holding a renamed script's class causes it, and the next engine fails on
 * `Could not parse global class`.
 */
export function cachedAtMissingPaths(cached: Map<string, string>, projectPath: string): string[] {
  return [...cached]
    .filter(
      ([, path]) => path.startsWith('res://') && !existsSync(join(projectPath, path.slice('res://'.length))),
    )
    .map(([name]) => name)
    .toSorted();
}

/**
 * The declarations a given cache records at none of their scripts, or not at all. A name declared by
 * several scripts is current at any of them, as is a carried script of another language.
 */
export function staleAgainst(cached: Map<string, string>, projectPath: string): string[] {
  const languages = cachedLanguages(projectPath);
  const holds = (name: string, scripts: readonly string[]): boolean => {
    const held = cached.get(name);
    return (
      held !== undefined &&
      (scripts.includes(held) || isCarried(held, languages.get(name) ?? 'GDScript', projectPath))
    );
  };
  return [...classDeclarers(projectPath)]
    .filter(([name, scripts]) => !holds(name, scripts))
    .map(([name]) => name);
}

/**
 * Whether the rebuild carries an entry of [param language] at [param path]: another language's while
 * its file is there, a C# one only at a `.cs` file. A GDExtension language's extension is unknown, so
 * its entry is taken at any file, as the rebuild does.
 */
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

/** A class the cache records and the editor is not holding, with the script that declares it. */
export interface UnseenClass {
  readonly className: string;
  readonly path: string;
}

/**
 * The classes a running editor still holds that the project no longer declares, the other direction
 * from {@link unseenByEditor}. The editor writes its list back over the rebuilt cache, so the entry
 * returns and the next engine dies on "File not found". A rescan does not drop a gone class.
 */
export function heldButGone(projectPath: string, editorHolds: readonly string[]): string[] {
  const declared = declaredClasses(projectPath);
  return editorHolds.filter((name) => !declared.has(name)).toSorted();
}

/**
 * The classes on disk a running editor cannot resolve, whatever the cache says. Every other check
 * compares files with files, so a class its scan skipped because another engine had imported the file
 * passes them all. Only the editor can say, so it is asked.
 */
export function unseenByEditor(projectPath: string, editorHolds: readonly string[]): UnseenClass[] {
  const held = new Set(editorHolds);
  // The declarations rather than the cache: a class the cache lost is one the editor probably lost
  // too, and reading the cache first kept those out of this answer.
  return (
    [...declaredClasses(projectPath)]
      .filter(([name]) => !held.has(name))
      .map(([className, path]) => ({ className, path }))
      // Sorted as `heldButGone` is, with the same comparison rather than a locale-aware one: the
      // order of a directory walk would otherwise reorder a note whenever a file is renamed.
      .toSorted((one, other) =>
        one.className < other.className ? -1 : one.className > other.className ? 1 : 0,
      )
  );
}
