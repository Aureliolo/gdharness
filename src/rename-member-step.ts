import { ClassGraph, type ClassId, fileOf, type Script } from './class-graph.js';
import type { DeclarationKind } from './gdscript-shape.js';
import { LSPTimeout } from './lsp-errors.js';
import {
  answerFor,
  type LanguageServerTook,
  type NameTaken,
  nameTaken,
  type Planned,
  type Refused,
  type RenameContext,
} from './rename-context.js';
import { type Resolution, resolveMember } from './rename-lookup.js';
import { planMemberRename, type Resolved } from './rename-member.js';

const WHAT: Record<DeclarationKind, string> = {
  func: 'method',
  var: 'variable',
  const: 'constant',
  signal: 'signal',
  enum: 'enum',
  class: 'inner class',
  enumValue: 'enum value',
};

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

export async function memberRenameStep(context: RenameContext): Promise<Planned | Refused> {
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
