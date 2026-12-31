import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scriptsOf } from './class-graph.js';
import { scriptClassOf } from './csharp.js';
import type { CsharpLspClient, LspEdit } from './csharp-lsp.js';
import { Refusal } from './errors.js';
import { Lines } from './gdscript-regions.js';
import { planMove } from './path-moves.js';
import { ignoredTexts, linksOut, type ProjectText, scanProject } from './project-scan.js';
import { asRecord } from './records.js';
import type { RenameOutcome, RenameRequest } from './rename-context.js';
import { planScenes } from './rename-member.js';
import { type Mention, mentionIgnored, type Plan, PlanBuilder } from './rename-plan.js';
import { asWritten, changedReport, leftAloneReport, stillWorded, summaryOf } from './rename-report.js';
import { resourcePathOf } from './resource-paths.js';
import { rewritesOf } from './rewrites.js';
import { SCENE_OR_RESOURCE, sectionsOf } from './scene-text.js';

const NAME = /^@?[\p{L}_][\p{L}\p{N}\p{Mn}\p{Pc}]*$/u;
const PART_OF_A_NAME = /[\p{L}\p{N}\p{Mn}\p{Pc}]/u;
const SIGNAL_SUFFIX = 'EventHandler';

const SYMBOL_KIND = {
  class: 5,
  method: 6,
  property: 7,
  field: 8,
  constructor: 9,
  enum: 10,
  interface: 11,
  struct: 23,
};
const TYPE_KINDS: ReadonlySet<number> = new Set([
  SYMBOL_KIND.class,
  SYMBOL_KIND.enum,
  SYMBOL_KIND.interface,
  SYMBOL_KIND.struct,
]);

type RenameClient = Pick<CsharpLspClient, 'initialize' | 'getDocumentSymbols' | 'rename'>;

interface Declared {
  readonly name: string;
  readonly kind: number;
  readonly within: string;
  readonly at: { line: number; character: number };
}

function declaredSymbols(symbols: readonly unknown[], within: string): Declared[] {
  return symbols.flatMap((one) => {
    const symbol = asRecord(one);
    const name = (String(symbol['name']).split(/[(:<]/)[0] ?? '').trim().split('.').at(-1) ?? '';
    const start = asRecord(asRecord(symbol['selectionRange'])['start']);
    const children = Array.isArray(symbol['children']) ? (symbol['children'] as unknown[]) : [];
    return [
      {
        name,
        kind: Number(symbol['kind']),
        within,
        at: { line: Number(start['line']), character: Number(start['character']) },
      },
      ...declaredSymbols(children, name),
    ];
  });
}

interface Span {
  readonly start: number;
  readonly end: number;
}

function offsetOf(lines: Lines, at: { line: number; character: number }): number {
  const offset = lines.offsetOf(at);
  if (offset === null) {
    throw new Refusal(
      'The C# language server answered a place the file does not have, so nothing was renamed.',
    );
  }
  return offset;
}

function identifierAround(text: string, { start, end }: Span): Span {
  let from = start;
  while (from > 0 && PART_OF_A_NAME.test(text[from - 1] ?? '')) {
    from -= 1;
  }
  let to = end;
  while (to < text.length && PART_OF_A_NAME.test(text[to] ?? '')) {
    to += 1;
  }
  return { start: from, end: to };
}

// The server answers the smallest difference, "Jum" for "Lea" in Jump to Leap, so each identifier it
// touches is read whole.
function renamedIdentifiers(
  text: string,
  edits: readonly LspEdit[],
  from: string,
  to: string,
): number[] | null {
  const lines = new Lines(text);
  const touched = new Map<number, { end: number; parts: (Span & { newText: string })[] }>();
  for (const edit of edits) {
    const part = {
      start: offsetOf(lines, edit.start),
      end: offsetOf(lines, edit.end),
      newText: edit.newText,
    };
    const whole = identifierAround(text, part);
    const found = touched.get(whole.start) ?? { end: whole.end, parts: [] };
    if (!found.parts.some((one) => one.start === part.start && one.end === part.end)) {
      found.parts.push(part);
    }
    touched.set(whole.start, found);
  }
  for (const [start, { end, parts }] of touched) {
    let now = text.slice(start, end);
    for (const part of parts.toSorted((a, b) => b.start - a.start)) {
      now = now.slice(0, part.start - start) + part.newText + now.slice(part.end - start);
    }
    if (text.slice(start, end) !== from || now !== to) {
      return null;
    }
  }
  return [...touched.keys()];
}

function scriptsInheriting(texts: readonly ProjectText[], declaring: string): Set<string> {
  const classes = texts
    .filter((file) => file.path.endsWith('.cs'))
    .flatMap((file) => {
      const type = scriptClassOf(file.text, basename(file.path, '.cs'));
      return type === null ? [] : [{ path: file.path, name: type.name, extends: type.extends }];
    });
  const found = new Set([declaring]);
  for (let before = 0; before !== found.size; ) {
    before = found.size;
    const names = new Set(classes.filter((one) => found.has(one.path)).map((one) => one.name));
    for (const one of classes) {
      if (names.has(one.extends)) {
        found.add(one.path);
      }
    }
  }
  return found;
}

function planGlobalClass(texts: readonly ProjectText[], oldName: string, plan: PlanBuilder): void {
  for (const file of texts.filter((one) => SCENE_OR_RESOURCE.test(one.path))) {
    for (const section of sectionsOf(file.text)) {
      const scriptClass = section.attributes.get('script_class');
      if (scriptClass?.value === oldName) {
        plan.edit(file.path, scriptClass.offset, 'resource class');
      }
    }
  }
}

function refused(reason: string, advice: string[] = []): RenameOutcome {
  return { ok: false, reason, advice };
}

function chosen(found: readonly Declared[], stem: string): Declared[] | null {
  const own = found.filter((one) => one.within === stem || (one.within !== stem && one.name === stem));
  const members = own.length > 0 ? own : found;
  const real = members.filter((one) => one.kind !== SYMBOL_KIND.constructor);
  return new Set(real.map((one) => one.within)).size > 1 ? null : real;
}

function signalPlan(
  texts: readonly ProjectText[],
  heirs: ReadonlySet<string>,
  symbol: string,
  newName: string,
): Plan {
  const stem = symbol.slice(0, -SIGNAL_SUFFIX.length);
  const plan = new PlanBuilder(stem, newName.slice(0, -SIGNAL_SUFFIX.length));
  planScenes(texts, heirs, 'signal', stem, plan);
  return plan.build();
}

interface Target {
  readonly declaringPath: string;
  readonly declaring: ProjectText;
  readonly declarations: readonly Declared[];
  readonly first: Declared;
  readonly isType: boolean;
  readonly isSignal: boolean;
}

async function targetOf(
  request: RenameRequest,
  client: RenameClient,
  declaring: ProjectText,
): Promise<{ ok: true; target: Target } | RenameOutcome> {
  const { projectPath, scriptPath, symbol, newName } = request;
  await client.initialize(projectPath);
  const symbols = declaredSymbols(await client.getDocumentSymbols(scriptPath, declaring.text), '');
  const named = symbols.filter((one) => one.name === symbol);
  if (named.length === 0) {
    return refused(`${declaring.path} declares no ${symbol}.`, [
      'script_info symbols lists what the script declares',
    ]);
  }
  const stem = basename(declaring.path, '.cs');
  const declarations = chosen(named, stem);
  const first = declarations?.[0];
  if (declarations === null || first === undefined) {
    return refused(
      `${declaring.path} declares ${symbol} in more than one class: ${named.map((one) => one.within).join(', ')}.`,
      ['Rename it from a script that declares only one of them'],
    );
  }
  const taken = symbols.find((one) => one.name === newName && one.within === first.within);
  if (taken !== undefined) {
    return {
      ok: false,
      reason: `${symbol} cannot be renamed to ${newName}: the name is taken.`,
      conflicts: [`${newName} is already declared in ${declaring.path}:${String(taken.at.line + 1)}`],
    };
  }
  return {
    ok: true,
    target: {
      declaringPath: declaring.path,
      declaring,
      declarations,
      first,
      isType: TYPE_KINDS.has(first.kind),
      isSignal:
        first.within === stem &&
        symbol.endsWith(SIGNAL_SUFFIX) &&
        newName.endsWith(SIGNAL_SUFFIX) &&
        new RegExp(`\\bdelegate\\s+[^;(]*\\b${symbol}\\b`).test(declaring.text),
    },
  };
}

function moveAsked(request: RenameRequest, target: Target): { ok: true; to: string | null } | RenameOutcome {
  const { projectPath, symbol, newName, newScriptPath } = request;
  const { declaringPath, first } = target;
  const stem = basename(declaringPath, '.cs');
  let to: string | null = null;
  if (newScriptPath !== null) {
    to = resourcePathOf(projectPath, newScriptPath);
    if (to === null || !to.endsWith('.cs') || existsSync(newScriptPath)) {
      return refused('newScriptPath must be a .cs path inside the project that no file has yet.');
    }
  }
  const isFileClass = first.kind === SYMBOL_KIND.class && symbol === stem;
  if (isFileClass && (to === null || basename(to, '.cs') !== newName)) {
    return refused(
      `${symbol} is the class Godot attaches for ${declaringPath}, which it finds by the file's name.`,
      [`newScriptPath moves the script with it, to ${declaringPath.slice(0, -stem.length - 3)}${newName}.cs`],
    );
  }
  return { ok: true, to };
}

async function editsFromServer(
  request: RenameRequest,
  client: RenameClient,
  target: Target,
): Promise<{ ok: true; edits: Map<string, LspEdit[]> } | RenameOutcome> {
  const { projectPath, scriptPath, symbol, newName } = request;
  const answered = new Map<string, LspEdit[]>();
  for (const declaration of target.declarations) {
    for (const edit of await client.rename(scriptPath, target.declaring.text, declaration.at, newName)) {
      const path = resourcePathOf(projectPath, fileURLToPath(edit.uri));
      if (path === null) {
        return refused(`Renaming ${symbol} would change ${fileURLToPath(edit.uri)}, outside the project.`);
      }
      answered.set(path, [...(answered.get(path) ?? []), edit]);
    }
  }
  return { ok: true, edits: answered };
}

function codeEdits(
  request: RenameRequest,
  texts: readonly ProjectText[],
  target: Target,
  answered: ReadonlyMap<string, LspEdit[]>,
): { ok: true; builder: PlanBuilder } | RenameOutcome {
  const { symbol, newName } = request;
  const { declaringPath, declaring, declarations, first } = target;
  const builder = new PlanBuilder(symbol, newName);
  const own = new Lines(declaring.text);
  const declaredAt = new Set(declarations.map((one) => offsetOf(own, one.at)));
  for (const [path, edits] of answered) {
    const file = texts.find((one) => one.path === path);
    // What a source generator or the build writes is not among the project's files.
    if (file === undefined) {
      continue;
    }
    const offsets = renamedIdentifiers(file.text, edits, symbol, newName);
    if (offsets === null) {
      return refused(
        `The C# language server's edits to ${path} do not turn ${symbol} into ${newName} alone, so nothing was renamed.`,
      );
    }
    for (const offset of offsets) {
      builder.edit(path, offset, path === declaringPath && declaredAt.has(offset) ? 'declaration' : 'code');
    }
  }
  if (!builder.edited(declaringPath, offsetOf(own, first.at))) {
    return refused(`The C# language server renamed nothing for ${symbol}.`, [
      'script_diagnostics says whether the project builds',
    ]);
  }
  return { ok: true, builder };
}

// A rename changes what scenes and resources hold as text too, which the C# server never reads.
function withScenes(
  request: RenameRequest,
  texts: readonly ProjectText[],
  target: Target,
  builder: PlanBuilder,
): Plan {
  const { symbol, newName } = request;
  const { declaringPath, first, isType, isSignal } = target;
  const heirs = new Set([...scriptsInheriting(texts, declaringPath)].map((path) => `${path}#`));
  const ownMember = first.within === basename(declaringPath, '.cs');
  if (isType) {
    planGlobalClass(texts, symbol, builder);
  } else if (ownMember && !isSignal) {
    planScenes(texts, heirs, first.kind === SYMBOL_KIND.method ? 'func' : 'var', symbol, builder);
  }
  builder.mentionTheRest(texts, scriptsOf(texts), () => undefined);
  const plan = builder.build();
  const signal = isSignal ? signalPlan(texts, heirs, symbol, newName).edits : [];
  const mentions = [...plan.mentions, ...(isSignal ? generatedUses(texts, symbol, newName) : [])];
  return {
    edits: [...plan.edits, ...signal],
    mentions: mentions.map((one) => (one.file.endsWith('.cs') ? { ...one, kind: 'code' } : one)),
  };
}

// Godot's source generators write an event, a SignalName entry and an EmitSignal method for each
// signal delegate, and the C# language server renames none of their uses.
function generatedUses(texts: readonly ProjectText[], symbol: string, newName: string): Mention[] {
  const stem = symbol.slice(0, -SIGNAL_SUFFIX.length);
  const renamed = newName.slice(0, -SIGNAL_SUFFIX.length);
  const scripts = texts.filter((file) => /\.(?:cs|gd)$/i.test(file.path));
  return ['', 'EmitSignal'].flatMap((prefix) => {
    const named = new PlanBuilder(`${prefix}${stem}`, `${prefix}${renamed}`);
    named.mentionTheRest(
      scripts,
      scriptsOf(texts),
      () =>
        `Not renamed: Godot generates ${prefix}${stem} from ${symbol}, so where this means the signal it has to read ${prefix}${renamed}.`,
    );
    return named.build().mentions;
  });
}

function withMove(
  { projectPath }: RenameRequest,
  texts: readonly ProjectText[],
  paths: readonly string[],
  from: string,
  to: string,
  plan: Plan,
): Plan {
  return planMove(
    {
      projectPath,
      texts,
      scripts: scriptsOf(texts),
      moves: new Map(paths.map((path) => [path, to])),
      named: [from],
      exists: (path) => existsSync(`${projectPath}/${path.slice('res://'.length)}`),
    },
    plan,
  );
}

export async function renameCsharp(request: RenameRequest, client: RenameClient): Promise<RenameOutcome> {
  const { projectPath, scriptPath, symbol, newName } = request;
  if (!NAME.test(newName) || newName === symbol) {
    return refused(`${newName} is not a new C# name for ${symbol}.`);
  }
  const declaringPath = resourcePathOf(projectPath, scriptPath);
  const { texts, reach } = scanProject(projectPath, declaringPath === null ? [] : [declaringPath]);
  const declaring = texts.find((file) => file.path === declaringPath);
  if (declaringPath === null || declaring === undefined) {
    return refused(`${scriptPath} is not among the scripts the engine sees.`);
  }

  const found = await targetOf(request, client, declaring);
  if (!('target' in found)) {
    return found;
  }
  const { target } = found;
  const move = moveAsked(request, target);
  if (!('to' in move)) {
    return move;
  }
  const answered = await editsFromServer(request, client, target);
  if (!('edits' in answered)) {
    return answered;
  }
  const code = codeEdits(request, texts, target, answered.edits);
  if (!('builder' in code)) {
    return code;
  }

  const { to } = move;
  const scened = withScenes(request, texts, target, code.builder);
  const plan = mentionIgnored(
    to === null ? scened : withMove(request, texts, reach.pathsOf(declaringPath), declaringPath, to, scened),
    ignoredTexts(projectPath),
    symbol,
    to === null ? [] : [declaringPath],
    linksOut(projectPath),
  );

  const moved = to === null ? null : { from: declaringPath, to };
  return outcomeOf(request, texts, target, plan, moved);
}

function outcomeOf(
  { symbol, newName, newScriptPath }: RenameRequest,
  texts: readonly ProjectText[],
  target: Target,
  plan: Plan,
  moved: { from: string; to: string } | null,
): RenameOutcome {
  const rewrites = rewritesOf(
    plan,
    texts,
    moved === null || newScriptPath === null ? null : { ...moved, absoluteTo: newScriptPath },
  );
  const kept = stillWorded(plan.mentions, rewrites, symbol);
  const left = leftAloneReport(asWritten(kept, rewrites), [symbol]);
  return {
    ok: true,
    isClass: target.isType,
    moved,
    scriptsInOrder: [],
    rewrites,
    detail: left.detail,
    report: {
      renamed: {
        what: target.isType ? 'class' : 'member',
        from: symbol,
        to: newName,
        declaredIn: target.declaringPath,
        resolvedBy: 'the C# language server',
      },
      ...(moved === null ? {} : { moved }),
      changed: changedReport(plan.edits, rewrites),
      ...left.lists,
      summary: summaryOf(plan.edits, kept, rewrites, left.counts),
    },
  };
}
