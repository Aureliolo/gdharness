/**
 * script_edit rename up to the writes: which symbol is meant, whether the new name is free, the plan
 * and the report. The engine and language server are handed in, so every refusal is reachable without either.
 */

import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { type DeclarationKind, isIdentifier, type Position } from './gdscript-source.js';
import { LSPTimeout } from './lsp_client.js';
import { relativeWithin } from './paths.js';
import { ignoredTexts, linksOut, type ProjectText, type Reach, scanProject } from './project-scan.js';
import {
  ClassGraph,
  type ClassId,
  declaredIn,
  type Edit,
  type EditKind,
  entryAt,
  fileOf,
  joinedByTheDisk,
  literalTargets,
  type Mention,
  mentionIgnored,
  NOT_INHERITED,
  type Plan,
  planClassRename,
  planMemberRename,
  planMove,
  RESOLVED_ELSEWHERE,
  type Resolved,
  type Rewrite,
  reachedAt,
  rewritesOf,
  type Script,
  scriptsOf,
} from './rename.js';
import { parseProjectGodot } from './resources.js';

interface RenameRequest {
  readonly projectPath: string;
  readonly scriptPath: string;
  readonly symbol: string;
  readonly newName: string;
  readonly newScriptPath: string | null;
}

export interface NameTaken {
  readonly as: readonly string[];
  readonly declaredBy: string | null;
}

function answerFor(answers: Readonly<Record<string, NameTaken>>, name: string): NameTaken | undefined {
  // A name such as `constructor` is on every plain object, so an answer without it must not find one.
  return Object.hasOwn(answers, name) ? answers[name] : undefined;
}

export interface RenameServices {
  namesTaken(names: readonly string[], base: string | null): Promise<Record<string, NameTaken>>;
  references(absolute: string, text: string, at: Position): Promise<Located[]>;
  definitions(absolute: string, text: string, at: Position): Promise<Located[]>;
}

interface Located {
  readonly file: string;
  readonly line: number;
  readonly character: number;
}

export type RenameOutcome =
  | {
      readonly ok: true;
      readonly report: Record<string, unknown>;
      readonly rewrites: Rewrite[];
      readonly isClass: boolean;
      readonly moved: { readonly from: string; readonly to: string } | null;
      /**
       * Declaring scripts first, each after the scripts it inherits from: an editor reloading a script
       * type-checks it against its copies of what it uses, so one reloaded earlier fails on old names.
       */
      readonly scriptsInOrder: string[];
      /** Too many to answer with: the caller writes them to a file named under leftAloneDetail. */
      readonly detail: LeftAloneDetail | null;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly advice?: string[];
      readonly conflicts?: string[];
    };

const WHAT: Record<DeclarationKind, string> = {
  func: 'method',
  var: 'variable',
  const: 'constant',
  signal: 'signal',
  enum: 'enum',
  class: 'inner class',
  enumValue: 'enum value',
};

export function resourcePathOf(projectPath: string, absolute: string): string | null {
  const inside = relativeWithin(onDiskSpelling(projectPath), onDiskSpelling(absolute));
  return inside === null || inside === '' ? null : `res://${inside}`;
}

/**
 * Resolves the nearest existing directory and appends the rest. On Windows a move's target can be an 8.3
 * short name against a long project root, which read as outside the project.
 */
export function onDiskSpelling(path: string): string {
  const missing: string[] = [];
  let at = resolve(path);
  for (;;) {
    try {
      return join(realpathSync.native(at), ...missing.toReversed());
    } catch {
      const parent = dirname(at);
      if (parent === at) {
        return resolve(path);
      }
      missing.push(basename(at));
      at = parent;
    }
  }
}

function usedAsIdentifier(scripts: ReadonlyMap<string, Script>, name: string, most: number): string[] {
  // One entry a line, since a line such as `var grunt: Foe = Foe.new()` holds the name twice.
  const found = new Set<string>();
  for (const script of scripts.values()) {
    for (const occurrence of script.occurrences(name)) {
      if (occurrence.kind === 'code' && !occurrence.afterDot) {
        found.add(`${script.path}:${script.lines.positionOf(occurrence.offset).line + 1}`);
        if (found.size >= most) {
          return [...found];
        }
      }
    }
  }
  return [...found];
}

function autoloadNames(texts: readonly ProjectText[]): string[] {
  const settings = texts.find((file) => file.path === 'res://project.godot');
  return settings === undefined ? [] : Object.keys(parseProjectGodot(settings.text)['autoload'] ?? {});
}

type Refused = Extract<RenameOutcome, { ok: false }>;

interface RenameContext {
  readonly request: RenameRequest;
  readonly services: RenameServices;
  readonly declaringPath: string;
  readonly texts: readonly ProjectText[];
  readonly reach: Reach;
  readonly scripts: ReadonlyMap<string, Script>;
  readonly declaring: Script;
  readonly declared: ReturnType<typeof declaredIn>;
}

interface Planned {
  readonly plan: Plan;
  readonly what: string;
  readonly resolvedBy: string;
  readonly took: LanguageServerTook | null;
  readonly overrides: string[];
  /** The scripts whose own interface the rename changes, which every other script is checked against. */
  readonly declaringFiles: string[];
}

function checkedRename(
  request: RenameRequest,
): Refused | { declaringPath: string; named: string | null; moveTo: string | null } {
  const { projectPath, symbol, newName } = request;
  if (!isIdentifier(newName)) {
    return {
      ok: false,
      reason: `${newName} is not a name GDScript accepts: a letter or underscore, then letters, digits and underscores, and not a keyword.`,
    };
  }
  if (newName === symbol) {
    // Sent with a new path, it is a move of the script alone, which is the file move's work.
    const moving =
      request.newScriptPath === null
        ? ''
        : ' resource_edit move moves the script alone, with every path in the project naming it.';
    return {
      ok: false,
      reason: `${symbol} is already called ${newName}, so there is nothing to rename.${moving}`,
    };
  }
  const declaringPath = resourcePathOf(projectPath, request.scriptPath);
  if (declaringPath === null) {
    return { ok: false, reason: `${request.scriptPath} is not inside the project.` };
  }
  let moveTo: string | null = null;
  if (request.newScriptPath !== null) {
    moveTo = resourcePathOf(projectPath, request.newScriptPath);
    if (moveTo === null || !/\.gd$/i.test(moveTo)) {
      return {
        ok: false,
        reason: `newScriptPath must be a .gd path inside the project, and ${request.newScriptPath} is not.`,
      };
    }
    if (existsSync(request.newScriptPath)) {
      return { ok: false, reason: `${moveTo} already exists, so the script cannot be moved there.` };
    }
  }
  const asGiven = relativeWithin(projectPath, request.scriptPath);
  return {
    declaringPath,
    named: asGiven === null || asGiven === '' ? null : `res://${asGiven}`,
    moveTo,
  };
}

export async function renameSymbol(request: RenameRequest, services: RenameServices): Promise<RenameOutcome> {
  const { projectPath, symbol } = request;
  const checked = checkedRename(request);
  if ('ok' in checked) {
    return checked;
  }
  const { named, moveTo } = checked;

  const { texts, reach } = scanProject(projectPath, named === null ? [] : [named]);
  const scripts = scriptsOf(texts);
  const declaringText = texts.find((file) => (file.realPath ?? file.path) === checked.declaringPath);
  const declaringPath = declaringText?.path ?? checked.declaringPath;
  const declaring = scripts.get(declaringPath);
  if (declaring === undefined) {
    return {
      ok: false,
      reason: `${declaringPath} is not among the scripts the engine sees: it is under a directory holding a .gdignore or a project.godot of its own, or one whose name starts with a dot.`,
    };
  }
  const declared = declaredIn(scripts);
  const isClass = declaring.shape.className?.name === symbol;
  const context: RenameContext = {
    request,
    services,
    declaringPath,
    texts,
    reach,
    scripts,
    declaring,
    declared,
  };
  const step = isClass ? await classRenameStep(context) : await memberRenameStep(context);
  if ('ok' in step) {
    return step;
  }
  return renamed(context, step, { moveTo, isClass });
}

async function classRenameStep(context: RenameContext): Promise<Planned | Refused> {
  const { request, services, texts, scripts, declaring, declared } = context;
  const { symbol, newName } = request;
  const conflicts: string[] = [];
  const holder = declared.get(newName);
  if (holder !== undefined) {
    conflicts.push(`${newName} is already the class_name of ${holder}`);
  }
  if (autoloadNames(texts).includes(newName)) {
    conflicts.push(`${newName} is already an autoload in project.godot`);
  }
  for (const place of usedAsIdentifier(scripts, newName, 10)) {
    conflicts.push(`${newName} is already used in code at ${place}`);
  }
  const taken = answerFor(await services.namesTaken([newName], null), newName);
  if (taken !== undefined && taken.as.length > 0) {
    conflicts.push(`${newName} is ${taken.as.join(' and ')}`);
  }
  if (conflicts.length > 0) {
    return nameTaken(symbol, newName, conflicts);
  }
  return {
    plan: planClassRename({ texts, scripts, declaring, oldName: symbol, newName }),
    what: 'class',
    resolvedBy: 'the files',
    took: null,
    overrides: [],
    declaringFiles: [context.declaringPath],
  };
}

function nameTaken(symbol: string, newName: string, conflicts: string[]): Refused {
  return { ok: false, reason: `${symbol} cannot be renamed to ${newName}: the name is taken.`, conflicts };
}

function topmostMethod(graph: ClassGraph, own: ClassId, name: string): ClassId {
  let root = own;
  for (const ancestor of graph.ancestors(own)) {
    if (graph.declaration(ancestor, name)?.kind === 'func') {
      root = ancestor;
    }
  }
  return root;
}

function undeclaredRefusal(context: RenameContext): Refused {
  const { declaring, declaringPath } = context;
  const names = [
    ...(declaring.shape.className === null ? [] : [declaring.shape.className.name]),
    ...declaring.shape.body.declarations.map((one) => one.name),
  ];
  return {
    ok: false,
    reason: `${declaringPath} declares no ${context.request.symbol} at its top level. What it declares there: ${names.join(', ') || 'nothing'}. A local variable or a member of an inner class is not renamed by this call.`,
  };
}

async function memberRenameStep(context: RenameContext): Promise<Planned | Refused> {
  const { request, services, declaringPath, texts, scripts, declaring, declared } = context;
  const { symbol, newName } = request;
  const declaration = declaring.shape.body.declarations.find((one) => one.name === symbol);
  if (declaration === undefined) {
    return undeclaredRefusal(context);
  }
  const kind = declaration.kind;
  const what = WHAT[kind];
  const graph = new ClassGraph(scripts, declared);
  const own: ClassId = `${declaringPath}#`;
  const root = kind === 'func' ? topmostMethod(graph, own, symbol) : own;
  const native = graph.nativeBase(root);
  const taken = await services.namesTaken([symbol, newName], native);
  const engineOwned = answerFor(taken, symbol)?.declaredBy ?? null;
  if (engineOwned !== null) {
    const holder = root === own ? declaringPath : fileOf(root);
    return {
      ok: false,
      reason: `${symbol} is declared by the engine's ${engineOwned}, which ${holder} inherits from, so the script ${kind === 'func' ? 'overrides' : 'shadows'} an engine name rather than declaring its own, and the engine calls it by that name.`,
    };
  }
  const conflicts = memberConflicts(context, { graph, root, what, newOwner: answerFor(taken, newName) });
  if (conflicts.length > 0) {
    return nameTaken(symbol, newName, conflicts);
  }

  const family =
    kind === 'func'
      ? overridingFamily(graph, root, symbol)
      : [{ file: declaringPath, offset: declaration.offset }];
  const took: LanguageServerTook = { references: { asked: 0, ms: 0 }, definitions: { asked: 0, ms: 0 } };
  const heirFiles = new Set([...graph.descendants(root)].map(fileOf));
  const resolved = await resolvedOrRefused(context, { family, took, heirFiles });
  if ('ok' in resolved) {
    return resolved;
  }
  return {
    plan: planMemberRename({
      texts,
      scripts,
      graph,
      root,
      family,
      kind,
      oldName: symbol,
      newName,
      resolved: resolved.ours,
      elsewhere: resolved.elsewhere,
      heirFiles,
    }),
    what,
    resolvedBy: "the editor's language server",
    took,
    overrides: family.map((one) => one.file).filter((file) => file !== fileOf(root)),
    declaringFiles: family.map((one) => one.file),
  };
}

function usesInHeirs(
  scripts: ReadonlyMap<string, Script>,
  graph: ClassGraph,
  root: ClassId,
  newName: string,
): { file: string; line: number }[] {
  const heirs = graph.descendants(root);
  const declaresNewName = (body: ClassId): boolean =>
    [body, ...graph.ancestors(body)].some((id) => graph.declaration(id, newName) !== undefined);
  const inUse: { file: string; line: number }[] = [];
  for (const script of scripts.values()) {
    for (const occurrence of script.occurrences(newName)) {
      const body = graph.bodyAt(script.path, occurrence.offset);
      if (occurrence.kind === 'code' && !occurrence.afterDot && heirs.has(body) && !declaresNewName(body)) {
        inUse.push({ file: script.path, line: script.lines.positionOf(occurrence.offset).line + 1 });
      }
    }
  }
  return inUse;
}

function overridingFamily(graph: ClassGraph, root: ClassId, name: string): Resolved[] {
  const family: Resolved[] = [];
  for (const id of graph.descendants(root)) {
    const found = graph.declaration(id, name);
    if (found?.kind === 'func') {
      family.push({ file: fileOf(id), offset: found.offset });
    }
  }
  return family;
}

function memberConflicts(
  context: RenameContext,
  found: { graph: ClassGraph; root: ClassId; what: string; newOwner: NameTaken | undefined },
): string[] {
  const { request, scripts } = context;
  const { symbol, newName } = request;
  const { graph, root, what } = found;
  const conflicts: string[] = [];
  const newOwner = found.newOwner?.declaredBy ?? null;
  if (newOwner !== null) {
    conflicts.push(`${newName} is declared by the engine's ${newOwner}, which this class inherits from`);
  }
  for (const id of new Set([root, ...graph.ancestors(root), ...graph.descendants(root)])) {
    if (graph.declaration(id, newName) !== undefined) {
      conflicts.push(
        `${newName} is already declared in ${id.endsWith('#') ? fileOf(id) : `${fileOf(id)}, class ${id.slice(id.lastIndexOf('#') + 1)}`}`,
      );
    }
  }
  // A bare use of the new name in a class inheriting the member is a local, parameter or global that
  // shadows or is shadowed by it, which SHADOWED_VARIABLE-as-error rejects. Where the chain declares the
  // new name, the use is that member's.
  const inUse = usesInHeirs(scripts, graph, root, newName);
  if (inUse.length > 0) {
    const places = inUse
      .toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line)
      .slice(0, 10)
      .map((place) => `${place.file}:${place.line}`);
    conflicts.push(
      `${newName} is already used in code in a class that declares or inherits ${symbol}, as a local, a parameter or another name the renamed ${what} would shadow or be shadowed by, at ${places.join(', ')}${inUse.length > places.length ? ` and ${inUse.length - places.length} more` : ''}`,
    );
  }
  return conflicts;
}

async function resolvedOrRefused(
  context: RenameContext,
  asked: { family: Resolved[]; took: LanguageServerTook; heirFiles: ReadonlySet<string> },
): Promise<Resolution | Refused> {
  const { request, services, declaringPath, texts, scripts } = context;
  const { projectPath, symbol } = request;
  const { family, took, heirFiles } = asked;
  let resolved: Resolution | null;
  try {
    resolved = await resolveMember(projectPath, texts, scripts, family, symbol, services, took, heirFiles);
  } catch (error) {
    if (!(error instanceof LSPTimeout)) {
      throw error;
    }
    // The server took the request and is working, which is not the editor missing: that advice would send
    // the caller to open an open editor.
    return {
      ok: false,
      reason: `The editor's language server took the ${error.method} request for ${symbol} and had not answered it after ${String(error.seconds)}s, so nothing was renamed.${error.method === 'textDocument/references' ? " Godot answers a references request by looking for the name's text in every script and resolving each match, so a name also written as a common local takes longest." : ''}`,
      advice: [
        'script_diagnostics on the declaring script says whether the language server is answering other requests',
        'The request that ran out is still being answered by the editor, and another sent now waits behind it',
      ],
    };
  }
  if (resolved === null) {
    const first = family[0];
    const script = first === undefined ? undefined : scripts.get(first.file);
    const line =
      first === undefined || script === undefined ? 0 : script.lines.positionOf(first.offset).line + 1;
    return {
      ok: false,
      reason: `The language server resolved nothing at ${first?.file ?? declaringPath}:${line}, where ${symbol} is declared, not even the declaration, so it is not analysing that script and its answer would rename nothing.`,
      advice: [
        'script_diagnostics on that script says whether the editor can parse it',
        "editor_status says whether the editor connected is this project's",
      ],
    };
  }
  return resolved;
}

function renamed(
  context: RenameContext,
  step: Planned,
  where: { moveTo: string | null; isClass: boolean },
): RenameOutcome {
  const { request, declaringPath, texts, reach, scripts, declared } = context;
  const { projectPath, symbol, newName } = request;
  const { moveTo, isClass } = where;
  const { what, resolvedBy, took, overrides, declaringFiles } = step;
  let plan = step.plan;
  if (moveTo !== null) {
    const moves = new Map(reach.pathsOf(declaringPath).map((path) => [path, moveTo]));
    joinedByTheDisk({
      projectPath,
      targets: literalTargets(texts, scripts, projectPath),
      references: moves,
      resolve: reachedAt,
      entry: entryAt,
    });
    plan = planMove(
      {
        projectPath,
        texts,
        scripts,
        moves,
        named: [declaringPath],
        exists: (path) => existsSync(`${projectPath}/${path.slice('res://'.length)}`),
      },
      plan,
    );
  }
  plan = mentionIgnored(
    plan,
    ignoredTexts(projectPath),
    symbol,
    moveTo === null ? [] : [declaringPath],
    linksOut(projectPath),
  );
  const rewrites = rewritesOf(
    plan,
    texts,
    moveTo === null || request.newScriptPath === null
      ? null
      : { from: declaringPath, to: moveTo, absoluteTo: request.newScriptPath },
  );
  const kept = stillWorded(plan.mentions, rewrites, symbol);
  const left = leftAloneReport(asWritten(kept, rewrites), [symbol]);
  const graph = new ClassGraph(scripts, declared);
  const rank = (path: string): number =>
    (declaringFiles.includes(path) ? 0 : 1000) + graph.ancestors(`${path}#`).length;
  const scriptsInOrder = rewrites
    .map((rewrite) => rewrite.path)
    .filter((path) => /\.gd$/i.test(path))
    .toSorted((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((path) => (path === declaringPath && moveTo !== null ? moveTo : path));
  return {
    ok: true,
    isClass,
    moved: moveTo === null ? null : { from: declaringPath, to: moveTo },
    scriptsInOrder,
    rewrites,
    detail: left.detail,
    report: {
      renamed: { what, from: symbol, to: newName, declaredIn: declaringPath, resolvedBy },
      ...(took === null ? {} : { languageServer: took }),
      ...(overrides.length > 0 ? { overridesRenamed: overrides } : {}),
      ...(moveTo === null ? {} : { moved: { from: declaringPath, to: moveTo } }),
      changed: changedReport(plan.edits, rewrites),
      ...left.lists,
      summary: summaryOf(plan.edits, kept, rewrites, left.counts),
    },
  };
}

/**
 * Two passes: the topmost declaration's references miss an override's own uses (measured on 4.7.2),
 * so each other occurrence is asked where it is declared, one request each. A bare name in a file
 * where no class inherits the member is never asked. Null when the first pass resolves nothing.
 */
async function resolveMember(
  projectPath: string,
  texts: readonly ProjectText[],
  scripts: ReadonlyMap<string, Script>,
  family: readonly Resolved[],
  name: string,
  services: RenameServices,
  took: LanguageServerTook,
  heirFiles: ReadonlySet<string>,
): Promise<Resolution | null> {
  const asking: Asking = {
    projectPath,
    scripts,
    absoluteOf: new Map(texts.map((file) => [file.path, file.absolute])),
    keptUnder: new Map(texts.map((file) => [file.realPath ?? file.path, file.path])),
    services,
    took,
  };
  const ours = new Map<string, Resolved>();
  const elsewhere = new Set<string>();
  const root = family[0];
  if (root === undefined) {
    return { ours: [], elsewhere };
  }
  const seeded = await askServer(asking, 'references', root);
  if (seeded.length === 0) {
    return null;
  }
  for (const place of seeded) {
    ours.set(placeKey(place), place);
  }
  await sweepDefinitions(asking, {
    name,
    declarations: new Set(family.map(placeKey)),
    heirFiles,
    ours,
    elsewhere,
  });
  return { ours: [...ours.values()], elsewhere };
}

async function sweepDefinitions(
  asking: Asking,
  sweep: {
    name: string;
    declarations: ReadonlySet<string>;
    heirFiles: ReadonlySet<string>;
    ours: Map<string, Resolved>;
    elsewhere: Set<string>;
  },
): Promise<void> {
  for (const script of asking.scripts.values()) {
    for (const occurrence of script.occurrences(sweep.name)) {
      await sortOccurrence(asking, sweep, { file: script.path, offset: occurrence.offset }, occurrence);
    }
  }
}

async function sortOccurrence(
  asking: Asking,
  sweep: {
    declarations: ReadonlySet<string>;
    heirFiles: ReadonlySet<string>;
    ours: Map<string, Resolved>;
    elsewhere: Set<string>;
  },
  place: Resolved,
  occurrence: { kind: string; afterDot: boolean },
): Promise<void> {
  const { declarations, heirFiles, ours, elsewhere } = sweep;
  if (occurrence.kind !== 'code' || ours.has(placeKey(place))) {
    return;
  }
  if (!occurrence.afterDot && !heirFiles.has(place.file)) {
    return;
  }
  const only = soleDefinition(await askServer(asking, 'definitions', place));
  if (only === undefined) {
    return;
  }
  if (declarations.has(placeKey(only))) {
    ours.set(placeKey(place), place);
  } else {
    elsewhere.add(placeKey(place));
  }
}

interface Asking {
  readonly projectPath: string;
  readonly scripts: ReadonlyMap<string, Script>;
  readonly absoluteOf: ReadonlyMap<string, string>;
  readonly keptUnder: ReadonlyMap<string, string>;
  readonly services: RenameServices;
  readonly took: LanguageServerTook;
}

function placeKey(place: Resolved): string {
  return `${place.file}:${place.offset}`;
}

function soleDefinition(declared: readonly Resolved[]): Resolved | undefined {
  return declared.length === 1 ? declared[0] : undefined;
}

function resolvedPlace(asking: Asking, located: Located): Resolved | null {
  const real = resourcePathOf(asking.projectPath, located.file);
  const file = real === null ? null : (asking.keptUnder.get(real) ?? null);
  const offset = file === null ? null : asking.scripts.get(file)?.lines.offsetOf(located);
  return file === null || offset === null || offset === undefined ? null : { file, offset };
}

async function askServer(
  asking: Asking,
  question: 'references' | 'definitions',
  place: Resolved,
): Promise<Resolved[]> {
  const script = asking.scripts.get(place.file);
  const absolute = asking.absoluteOf.get(place.file);
  if (script === undefined || absolute === undefined) {
    return [];
  }
  const started = performance.now();
  try {
    const answered = await asking.services[question](
      absolute,
      script.text,
      script.lines.positionOf(place.offset),
    );
    return answered.map((one) => resolvedPlace(asking, one)).filter((one): one is Resolved => one !== null);
  } finally {
    asking.took[question].asked += 1;
    asking.took[question].ms += Math.round(performance.now() - started);
  }
}

/** The places that are the member, and places in code resolved to exactly one other declaration, as `file:offset`. */
interface Resolution {
  readonly ours: Resolved[];
  readonly elsewhere: ReadonlySet<string>;
}

/** So a slow rename says which request was slow and by how much. */
interface LanguageServerTook {
  references: { asked: number; ms: number };
  definitions: { asked: number; ms: number };
}

export function changedReport(
  edits: readonly Edit[],
  rewrites: readonly Rewrite[],
): Record<string, unknown>[] {
  return rewrites.map((rewrite) => {
    const lines = rewrite.after.split('\n');
    const byLine = new Map<number, Set<EditKind>>();
    const firstAt = new Map<number, number>();
    const starts: number[] = [0];
    for (let at = rewrite.before.indexOf('\n'); at !== -1; at = rewrite.before.indexOf('\n', at + 1)) {
      starts.push(at + 1);
    }
    let count = 0;
    for (const edit of edits) {
      if (edit.file !== rewrite.path) {
        continue;
      }
      count += 1;
      let line = 0;
      while (line + 1 < starts.length && (starts[line + 1] ?? 0) <= edit.offset) {
        line += 1;
      }
      byLine.set(line, (byLine.get(line) ?? new Set()).add(edit.kind));
      const column = edit.offset - (starts[line] ?? 0);
      firstAt.set(line, Math.min(firstAt.get(line) ?? column, column));
    }
    return {
      file: rewrite.path,
      edits: count,
      lines: [...byLine.entries()]
        .toSorted(([a], [b]) => a - b)
        .map(([line, kinds]) => ({
          line: line + 1,
          kinds: [...kinds],
          text: (() => {
            const whole = (lines[line] ?? '').replace(/\r$/, '');
            const indent = whole.length - whole.trimStart().length;
            return quoted(whole.trim(), (firstAt.get(line) ?? 0) - indent);
          })(),
        })),
    };
  });
}

/** A scene path such as `res://Player.gd` mentions the class name until the move edits it. */
function stillWorded(mentions: readonly Mention[], rewrites: readonly Rewrite[], symbol: string): Mention[] {
  const after = new Map(rewrites.map((rewrite) => [rewrite.path, rewrite.after.split('\n')]));
  return mentions.filter((mention) => {
    const line = mention.line < 1 ? undefined : after.get(mention.file)?.[mention.line - 1];
    return mention.why !== undefined || line === undefined || line.includes(symbol);
  });
}

/** A line holding an edit and a mention is quoted as it reads after, under leftAlone too. */
export function asWritten(mentions: readonly Mention[], rewrites: readonly Rewrite[]): Mention[] {
  const after = new Map(rewrites.map((rewrite) => [rewrite.path, rewrite.after.split('\n')]));
  return mentions.map((mention) => {
    const line = mention.line < 1 ? undefined : after.get(mention.file)?.[mention.line - 1];
    return line === undefined ? mention : { ...mention, text: line.replace(/\r$/, '').trim() };
  });
}

/**
 * Prose mentions and code certainly another symbol go by file and line, not quoted: quoting each made
 * a common word's answer too big to read. What stays quoted might still be the member, or has a why.
 */
export function leftAloneReport(mentions: readonly Mention[], terms: readonly string[]): LeftAlone {
  const { full, prose, others, counts, textOf } = groupMentions(mentions, terms);
  // A string with a why names the thing by its name whole, or was resolved to it, and is the
  // likeliest entry to break something silently, so it is put where a reader starts.
  const loudFirst = (mention: Mention): number =>
    mention.kind === 'string' && mention.why !== undefined ? 0 : 1;
  const leftAlone = full.toSorted((a, b) => loudFirst(a) - loudFirst(b));
  const inProse = [...prose.values()];
  const otherSymbols = [...others.entries()].map(([why, files]) => ({
    why,
    files: [...files.entries()].map(([file, lines]) => ({ file, lines })),
  }));
  const grouped =
    inProse.reduce((sum, group) => sum + group.lines.length, 0) +
    otherSymbols.reduce((sum, reason) => sum + reason.files.reduce((n, one) => n + one.lines.length, 0), 0);
  if (grouped <= LEFT_ALONE_ANSWER_LINES) {
    return {
      lists: {
        leftAlone,
        ...(inProse.length > 0 ? { leftAloneInProse: inProse } : {}),
        ...(otherSymbols.length > 0 ? { leftAloneOtherSymbols: otherSymbols } : {}),
      },
      counts,
      detail: null,
    };
  }
  const withText = (file: string, lines: readonly number[]): { line: number; text: string }[] =>
    lines.map((line) => ({ line, text: textOf.get(`${file}:${String(line)}`) ?? '' }));
  return {
    lists: {
      leftAlone,
      leftAloneDetail: {
        inProse: { files: new Set(inProse.map((group) => group.file)).size, occurrences: counts.inProse },
        otherSymbols: otherSymbols.map((reason) => ({
          why: reason.why,
          files: reason.files.length,
          occurrences: reason.files.reduce((n, one) => n + one.lines.length, 0),
        })),
      },
    },
    counts,
    detail: {
      leftAloneInProse: inProse.map((group) => ({
        file: group.file,
        kind: group.kind,
        lines: withText(group.file, group.lines),
      })),
      leftAloneOtherSymbols: otherSymbols.map((reason) => ({
        why: reason.why,
        files: reason.files.map((one) => ({ file: one.file, lines: withText(one.file, one.lines) })),
      })),
    },
  };
}

function groupMentions(
  mentions: readonly Mention[],
  terms: readonly string[],
): {
  full: Mention[];
  prose: Map<string, { file: string; kind: string; lines: number[] }>;
  others: Map<string, Map<string, number[]>>;
  counts: { quoted: number; inProse: number; otherSymbols: number };
  textOf: Map<string, string>;
} {
  const full: Mention[] = [];
  const prose = new Map<string, { file: string; kind: string; lines: number[] }>();
  // By reason first, so a reason is said once however many files it covers.
  const others = new Map<string, Map<string, number[]>>();
  const counts = { quoted: 0, inProse: 0, otherSymbols: 0 };
  const add = (lines: number[], line: number): void => {
    if (!lines.includes(line)) {
      lines.push(line);
    }
  };
  const textOf = new Map<string, string>();
  for (const mention of mentions) {
    textOf.set(`${mention.file}:${String(mention.line)}`, mention.text);
  }
  for (const mention of mentions) {
    if (PROSE_KINDS.has(mention.kind) && mention.why === undefined) {
      const key = `${mention.file}\n${mention.kind}`;
      const group = prose.get(key) ?? { file: mention.file, kind: mention.kind, lines: [] };
      add(group.lines, mention.line);
      prose.set(key, group);
      counts.inProse += 1;
    } else if (
      mention.kind === 'code' &&
      (mention.why === NOT_INHERITED || mention.why === RESOLVED_ELSEWHERE)
    ) {
      const files = others.get(mention.why) ?? new Map<string, number[]>();
      const lines = files.get(mention.file) ?? [];
      add(lines, mention.line);
      files.set(mention.file, lines);
      others.set(mention.why, files);
      counts.otherSymbols += 1;
    } else {
      full.push({ ...mention, text: quotedAround(mention.text, terms) });
      counts.quoted += 1;
    }
  }
  return { full, prose, others, counts, textOf };
}

/** Past this many grouped lines they go to a file, since the answer outgrows what a client shows inline. */
export const LEFT_ALONE_ANSWER_LINES = 300;

export interface LeftAloneDetail {
  readonly leftAloneInProse: { file: string; kind: string; lines: { line: number; text: string }[] }[];
  readonly leftAloneOtherSymbols: {
    why: string;
    files: { file: string; lines: { line: number; text: string }[] }[];
  }[];
}

/** Under `.godot`, which version control leaves out. Keeps the newest ten. Answers the path. */
let detailWrites = 0;

export function writeLeftAloneDetail(projectPath: string, symbol: string, detail: LeftAloneDetail): string {
  const directory = join(projectPath, '.godot', 'gdharness-renames');
  mkdirSync(directory, { recursive: true });
  // Time then this process's write count, so names sort oldest first and two servers in one millisecond differ.
  detailWrites += 1;
  const path = join(
    directory,
    `${String(Date.now())}-${String(detailWrites).padStart(6, '0')}-${String(process.pid)}-${symbol}.json`,
  );
  writeFileSync(path, `${JSON.stringify(detail, null, 2)}\n`, 'utf8');
  const kept = readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .toSorted()
    .toReversed();
  for (const old of kept.slice(10)) {
    rmSync(join(directory, old), { force: true });
  }
  return path;
}

/** A comment, doc line, string or text file sharing the name with nothing more to say. */
const PROSE_KINDS: ReadonlySet<string> = new Set(['comment', 'doc', 'string', 'text']);

/** How much of a line an answer quotes. A longer one is cut to the part around what it is about. */
const QUOTED_CHARS = 240;

/** Whole, or the [constant QUOTED_CHARS] around [param at], marked with ... where cut. */
function quoted(line: string, at: number): string {
  if (line.length <= QUOTED_CHARS) {
    return line;
  }
  const start = Math.max(0, Math.min(at - Math.floor(QUOTED_CHARS / 3), line.length - QUOTED_CHARS));
  const end = start + QUOTED_CHARS;
  return `${start > 0 ? '...' : ''}${line.slice(start, end)}${end < line.length ? '...' : ''}`;
}

function quotedAround(text: string, terms: readonly string[]): string {
  const at = terms.map((term) => text.indexOf(term)).filter((found) => found >= 0);
  return quoted(text, at.length > 0 ? Math.min(...at) : 0);
}

interface LeftAlone {
  readonly lists: Record<string, unknown>;
  readonly detail: LeftAloneDetail | null;
  readonly counts: { readonly quoted: number; readonly inProse: number; readonly otherSymbols: number };
}

export function summaryOf(
  edits: readonly Edit[],
  mentions: readonly Mention[],
  rewrites: readonly Rewrite[],
  left: LeftAlone['counts'],
): Record<string, unknown> {
  const count = (values: readonly string[]): Record<string, number> => {
    const counted: Record<string, number> = {};
    for (const value of values) {
      counted[value] = (counted[value] ?? 0) + 1;
    }
    return counted;
  };
  return {
    filesChanged: rewrites.length,
    edits: edits.length,
    editsByKind: count(edits.map((edit) => edit.kind)),
    // Per list as well as in all: a total beside a quoted list a tenth its size read as dropped entries.
    leftAlone: { total: mentions.length, ...left },
    leftAloneByKind: count(mentions.map((mention) => mention.kind)),
  };
}
