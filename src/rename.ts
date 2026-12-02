/**
 * Renaming a class or member across a project: which occurrences are uses of the thing renamed, which are only
 * the same word, and the writes that change the first kind. A class rename reads the files. A member
 * rename reads the occurrences the language server resolves to it, which the server hands in.
 * Everything not changed is answered as a mention.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, posix } from 'node:path';
import {
  type ClassBody,
  type DeclarationKind,
  Lines,
  type Occurrence,
  occurrencesOf,
  type Region,
  type RegionKind,
  regionsOf,
  type ScriptShape,
  shapeOf,
} from './gdscript-source.js';
import type { IgnoredText, ProjectText } from './project-scan.js';

export type EditKind =
  | 'declaration'
  | 'code'
  | 'doc link'
  | 'scene property'
  | 'scene connection'
  | 'resource class'
  | 'path';

export interface Edit {
  readonly file: string;
  readonly offset: number;
  readonly length: number;
  readonly replacement: string;
  readonly kind: EditKind;
}

/**
 * Where an occurrence was left alone. code, string, comment, doc and nodePath are the tokenizer's view. ignored is a file
 * under a `.gdignore`. binary is a .scn or .res, which names dependencies in bytes this cannot rewrite.
 */
type MentionKind = RegionKind | 'scene' | 'text' | 'ignored' | 'binary';

export interface Mention {
  readonly file: string;
  readonly line: number;
  readonly kind: MentionKind;
  readonly text: string;
  readonly why?: string;
}

export interface Plan {
  readonly edits: Edit[];
  readonly mentions: Mention[];
}

export class Script {
  readonly path: string;
  readonly text: string;
  readonly regions: Region[];
  readonly shape: ScriptShape;
  readonly lines: Lines;

  constructor(path: string, text: string) {
    this.path = path;
    this.text = text;
    this.regions = regionsOf(text);
    this.shape = shapeOf(text);
    this.lines = new Lines(text);
  }

  occurrences(name: string): Occurrence[] {
    return occurrencesOf(this.text, name, this.regions);
  }
}

export type ClassId = string;

function classId(file: string, inner: readonly string[]): ClassId {
  return `${file}#${inner.join('.')}`;
}

export function fileOf(id: ClassId): string {
  return id.slice(0, id.lastIndexOf('#'));
}

interface ClassNode {
  readonly id: ClassId;
  readonly file: string;
  readonly inner: readonly string[];
  readonly body: ClassBody;
  parent: ClassId | null;
  native: string | null;
}

/** Extends resolved as the engine does: inner class in scope, then global class, then native, then a quoted path relative to the script. */
export class ClassGraph {
  readonly nodes = new Map<ClassId, ClassNode>();
  readonly declared: ReadonlyMap<string, string>;
  private readonly inFile = new Map<string, ClassNode[]>();

  constructor(scripts: ReadonlyMap<string, Script>, declared: ReadonlyMap<string, string>) {
    this.declared = declared;
    for (const script of scripts.values()) {
      const held: ClassNode[] = [];
      this.inFile.set(script.path, held);
      const add = (body: ClassBody, inner: string[]): void => {
        const id = classId(script.path, inner);
        const node: ClassNode = { id, file: script.path, inner, body, parent: null, native: null };
        this.nodes.set(id, node);
        held.push(node);
        for (const child of body.inner) {
          if (child.name !== null) {
            add(child, [...inner, child.name]);
          }
        }
      };
      add(script.shape.body, []);
    }
    for (const node of this.nodes.values()) {
      const resolved = this.resolve(node, node.body.extendsAs);
      node.parent = resolved.id;
      node.native = resolved.native;
    }
  }

  private resolve(node: ClassNode, written: string | null): { id: ClassId | null; native: string | null } {
    if (written === null) {
      return { id: null, native: 'RefCounted' };
    }
    if (written.startsWith('"') || written.startsWith("'")) {
      const path = resolvedPath(written.slice(1, -1), node.file);
      const id = classId(path, []);
      return this.nodes.has(id) ? { id, native: null } : { id: null, native: null };
    }
    const [first = '', ...rest] = written.split('.');
    for (let depth = node.inner.length; depth >= 0; depth -= 1) {
      const scope = this.nodes.get(classId(node.file, node.inner.slice(0, depth)));
      if (scope?.body.inner.some((child) => child.name === first) === true) {
        const id = classId(node.file, [...node.inner.slice(0, depth), first, ...rest]);
        return this.nodes.has(id) ? { id, native: null } : { id: null, native: null };
      }
    }
    const globalFile = this.declared.get(first);
    if (globalFile !== undefined) {
      const id = classId(globalFile, rest);
      return this.nodes.has(id) ? { id, native: null } : { id: null, native: null };
    }
    return { id: null, native: rest.length === 0 ? first : null };
  }

  ancestors(id: ClassId): ClassId[] {
    const found: ClassId[] = [];
    let at = this.nodes.get(id)?.parent ?? null;
    while (at !== null && !found.includes(at)) {
      found.push(at);
      at = this.nodes.get(at)?.parent ?? null;
    }
    return found;
  }

  named(name: string): ClassId | null {
    const [first = '', ...rest] = name.split('.');
    const file = this.declared.get(first);
    const id = file === undefined ? null : classId(file, rest);
    return id !== null && this.nodes.has(id) ? id : null;
  }

  /** Undefined where none declares it, null where the chain breaks before one does. */
  resolvedFrom(id: ClassId, name: string, kind: DeclarationKind): ClassId | null | undefined {
    const found = [id, ...this.ancestors(id)].find((one) => this.declaration(one, name)?.kind === kind);
    if (found !== undefined) {
      return found;
    }
    return this.nativeBase(id) === null ? null : undefined;
  }

  parentOf(id: ClassId): ClassId | null {
    return this.nodes.get(id)?.parent ?? null;
  }

  declaresStatic(id: ClassId, name: string): boolean {
    return (
      this.nodes
        .get(id)
        ?.body.declarations.some((one) => one.name === name && one.kind === 'func' && one.isStatic) === true
    );
  }

  nativeBase(id: ClassId): string | null {
    const chain = [id, ...this.ancestors(id)];
    return this.nodes.get(chain.at(-1) ?? id)?.native ?? null;
  }

  descendants(id: ClassId): Set<ClassId> {
    const found = new Set<ClassId>([id]);
    for (const node of this.nodes.values()) {
      if (this.ancestors(node.id).includes(id)) {
        found.add(node.id);
      }
    }
    return found;
  }

  bodyAt(file: string, offset: number): ClassId {
    let best = classId(file, []);
    let depth = 0;
    for (const node of this.inFile.get(file) ?? []) {
      if (node.inner.length > depth && node.body.start <= offset && offset <= node.body.end) {
        best = node.id;
        depth = node.inner.length;
      }
    }
    return best;
  }

  innerOf(id: ClassId, name: string): ClassId | null {
    const node = this.nodes.get(id);
    const inner = node === undefined ? null : classId(node.file, [...node.inner, name]);
    return inner !== null && this.nodes.has(inner) ? inner : null;
  }

  outerOf(id: ClassId): ClassId | null {
    const node = this.nodes.get(id);
    return node === undefined || node.inner.length === 0 ? null : classId(node.file, node.inner.slice(0, -1));
  }

  scriptAt(written: string, from: ClassId): ClassId | null {
    const id = classId(resolvedPath(written, fileOf(from)), []);
    return this.nodes.has(id) ? id : null;
  }

  declaration(id: ClassId, name: string): { kind: DeclarationKind; offset: number } | undefined {
    const found = this.nodes.get(id)?.body.declarations.find((one) => one.name === name);
    return found === undefined ? undefined : { kind: found.kind, offset: found.offset };
  }
}

function resolvedPath(written: string, from: string): string {
  if (written.startsWith('res://')) {
    return `res://${posix.normalize(written.slice('res://'.length))}`;
  }
  const directory = posix.dirname(from.slice('res://'.length));
  return `res://${posix.normalize(posix.join(directory, written))}`;
}

function relativeTo(target: string, from: string): string {
  return posix.relative(posix.dirname(from.slice('res://'.length)), target.slice('res://'.length));
}

export function scriptsOf(texts: readonly ProjectText[]): Map<string, Script> {
  const scripts = new Map<string, Script>();
  for (const file of texts) {
    if (/\.gd$/i.test(file.path)) {
      scripts.set(file.path, new Script(file.path, file.text));
    }
  }
  return scripts;
}

export function declaredIn(scripts: ReadonlyMap<string, Script>): Map<string, string> {
  const declared = new Map<string, string>();
  for (const script of scripts.values()) {
    if (script.shape.className !== null) {
      declared.set(script.shape.className.name, script.path);
    }
  }
  return declared;
}

const DOC_LINK_KINDS = new Set([
  'method',
  'member',
  'signal',
  'constant',
  'enum',
  'annotation',
  'theme_item',
]);

interface DocLink {
  readonly kind: string | null;
  readonly parts: readonly string[];
  readonly index: number;
}

function docContentAt(text: string, lineStart: number): number | null {
  let at = lineStart;
  while (text[at] === ' ' || text[at] === '\t') {
    at += 1;
  }
  return text.startsWith('##', at) ? at + 2 : null;
}

function withoutReturn(text: string, end: number): number {
  return text[end - 1] === '\r' ? end - 1 : end;
}

/** Joins `##` lines by a space as Godot reads them, with where each character came from (-1 for a joining space). */
function docBlockAt(text: string, offset: number): { joined: string; from: number[] } | null {
  const lineStartOf = (at: number): number => text.lastIndexOf('\n', at - 1) + 1;
  const contentOf = (lineStart: number): number | null => docContentAt(text, lineStart);
  let top = lineStartOf(offset);
  if (contentOf(top) === null) {
    return null;
  }
  while (top > 0 && contentOf(lineStartOf(top - 1)) !== null) {
    top = lineStartOf(top - 1);
  }
  let joined = '';
  const from: number[] = [];
  for (let line = top; ; ) {
    const content = contentOf(line);
    if (content === null) {
      break;
    }
    const nextBreak = text.indexOf('\n', line);
    const end = withoutReturn(text, nextBreak < 0 ? text.length : nextBreak);
    if (joined.length > 0) {
      joined += ' ';
      from.push(-1);
    }
    joined += text.slice(content, end);
    for (let at = content; at < end; at += 1) {
      from.push(at);
    }
    if (nextBreak < 0) {
      break;
    }
    line = nextBreak + 1;
  }
  return { joined, from };
}

/** Read across the lines of its comment, since a link wraps where the prose does, and a rename would otherwise rewrite half a link. */
function docLinkAt(text: string, offset: number): DocLink | null {
  const block = docBlockAt(text, offset);
  const at = block?.from.indexOf(offset) ?? -1;
  if (block === null || at < 0) {
    return null;
  }
  const { joined } = block;
  const open = joined.lastIndexOf('[', at);
  const close = joined.indexOf(']', at);
  if (open < 0 || close < 0) {
    return null;
  }
  const inside = joined.slice(open + 1, close);
  if (inside.includes('[') || inside.includes(']')) {
    return null;
  }
  const match = /^\s*(?:([a-z_]+)\s+)?([\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*)\s*$/u.exec(
    inside,
  );
  if (match === null || (match[1] !== undefined && !DOC_LINK_KINDS.has(match[1]))) {
    return null;
  }
  const path = match[2] ?? '';
  const parts = path.split('.');
  let partAt = open + 1 + inside.trimEnd().length - path.length;
  for (const [index, part] of parts.entries()) {
    if (partAt === at) {
      return { kind: match[1] ?? null, parts, index };
    }
    partAt += part.length + 1;
  }
  return null;
}

const DOC_KIND: Readonly<Record<DeclarationKind, string | null>> = {
  func: 'method',
  var: 'member',
  signal: 'signal',
  const: 'constant',
  enumValue: 'constant',
  enum: 'enum',
  class: null,
};

class PlanBuilder {
  private readonly edits = new Map<string, Edit>();
  private readonly mentions: Mention[] = [];
  private readonly oldName: string;
  private readonly newName: string;

  constructor(oldName: string, newName: string) {
    this.oldName = oldName;
    this.newName = newName;
  }

  edit(
    file: string,
    offset: number,
    kind: EditKind,
    length = this.oldName.length,
    replacement = this.newName,
  ): void {
    const key = `${file}:${offset}`;
    if (!this.edits.has(key)) {
      this.edits.set(key, { file, offset, length, replacement, kind });
    }
  }

  edited(file: string, offset: number): boolean {
    return this.edits.has(`${file}:${offset}`);
  }

  mention(file: string, lines: Lines, offset: number, kind: MentionKind, why?: string): void {
    this.mentions.push({
      file,
      line: lines.positionOf(offset).line + 1,
      kind,
      text: lines.lineAt(offset).trim(),
      ...(why === undefined ? {} : { why }),
    });
  }

  mentionTheRest(texts: readonly ProjectText[], scripts: ReadonlyMap<string, Script>, whyFor: WhyFor): void {
    const already = new Set(this.mentions.map((one) => `${one.file}:${one.line}:${one.kind}:${one.text}`));
    for (const file of texts) {
      const script = scripts.get(file.path);
      const lines = script?.lines ?? new Lines(file.text);
      for (const occurrence of this.unedited(file, script)) {
        const kind: MentionKind = script !== undefined ? occurrence.kind : sceneOrText(file.path);
        const why = whyFor(file.path, occurrence, kind);
        const key = `${file.path}:${lines.positionOf(occurrence.offset).line + 1}:${kind}:${lines.lineAt(occurrence.offset).trim()}`;
        if (already.has(key)) {
          continue;
        }
        already.add(key);
        this.mention(file.path, lines, occurrence.offset, kind, why);
      }
    }
  }

  private unedited(file: ProjectText, script: Script | undefined): Occurrence[] {
    const occurrences =
      script?.occurrences(this.oldName) ??
      occurrencesOf(file.text, this.oldName, [{ kind: 'code', start: 0, end: file.text.length }]);
    return occurrences.filter((occurrence) => !this.edited(file.path, occurrence.offset));
  }

  build(): Plan {
    const edits = [...this.edits.values()].toSorted(
      (a, b) => a.file.localeCompare(b.file) || a.offset - b.offset,
    );
    const mentions = [...this.mentions].toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    return { edits, mentions };
  }
}

type WhyFor = (file: string, occurrence: Occurrence, kind: MentionKind) => string | undefined;

/** Code that writes a name whole usually hands it to something that looks it up at run time, which no compile checks. */
function isWholeString(text: string, offset: number, name: string): boolean {
  const before = text[offset - 1];
  if ((before !== '"' && before !== "'") || text[offset + name.length] !== before) {
    return false;
  }
  // A colon after it makes it a dictionary key or match pattern, the word as data rather than a name looked up.
  let after = offset + name.length + 1;
  while (text[after] === ' ' || text[after] === '\t') {
    after += 1;
  }
  return text[after] !== ':';
}

const WHOLE_CLASS_NAME =
  "the whole string is the class's name, as find_children's type, a comparison with get_global_name() or a list of accepted type names takes it, and it was not changed: if it names this class, it no longer matches anything after the rename, and no compile says so";

const WHOLE_MEMBER_NAME =
  "the whole string is the member's name, as call, connect, has_method, get, set or a subscript on an object take it, and it was not changed: if it names this member, it no longer finds it after the rename, and no compile says so";

/** In the second dictionary form, `{Foe = 1}`, the key is the string "Foe" and no name at all. */
function isWrittenKey(text: string, offset: number, name: string): boolean {
  let before = offset - 1;
  while (before >= 0 && /\s/.test(text[before] ?? '')) {
    before -= 1;
  }
  let after = offset + name.length;
  while (after < text.length && (text[after] === ' ' || text[after] === '\t')) {
    after += 1;
  }
  return (text[before] === '{' || text[before] === ',') && text[after] === '=' && text[after + 1] !== '=';
}

function declaresItsOwn(script: Script, name: string, except: number | null): boolean {
  return script
    .occurrences(name)
    .some(
      (occurrence) =>
        occurrence.kind === 'code' &&
        occurrence.offset !== except &&
        occurrence.declaredAs !== null &&
        occurrence.declaredAs !== 'class_name',
    );
}

interface ClassRenameArguments {
  readonly texts: readonly ProjectText[];
  readonly scripts: ReadonlyMap<string, Script>;
  readonly declaring: Script;
  readonly oldName: string;
  readonly newName: string;
}

export function planClassRename(args: ClassRenameArguments): Plan {
  const { texts, scripts, declaring, oldName, newName } = args;
  const plan = new PlanBuilder(oldName, newName);
  const declarationAt = declaring.shape.className?.offset ?? null;
  const graph = new ClassGraph(scripts, declaredIn(scripts));
  const inherits = (script: Script): boolean => inheritsMember(graph, script, oldName);
  for (const script of scripts.values()) {
    const ownDeclaration = script.path === declaring.path ? declarationAt : null;
    const shadowed = declaresItsOwn(script, oldName, ownDeclaration) || inherits(script);
    for (const occurrence of script.occurrences(oldName)) {
      const kind = classUseKind(script, occurrence, oldName, ownDeclaration, shadowed);
      if (kind !== null) {
        plan.edit(script.path, occurrence.offset, kind);
      }
    }
  }
  planResourceClasses(plan, texts, oldName);
  plan.mentionTheRest(texts, scripts, (file, occurrence, kind) =>
    classMentionWhy(scripts.get(file), occurrence, kind, oldName, inherits),
  );
  return plan.build();
}

function inheritsMember(graph: ClassGraph, script: Script, name: string): boolean {
  return [...graph.nodes.values()].some(
    (node) =>
      node.file === script.path &&
      graph.ancestors(node.id).some((id) => graph.declaration(id, name) !== undefined),
  );
}

function classUseKind(
  script: Script,
  occurrence: Occurrence,
  oldName: string,
  ownDeclaration: number | null,
  shadowed: boolean,
): EditKind | null {
  if (occurrence.kind === 'code') {
    if (occurrence.offset === ownDeclaration) {
      return 'declaration';
    }
    // A member a script inherits hides the class from a bare name, as one it declares itself does.
    const isBareUse =
      !shadowed &&
      !occurrence.afterDot &&
      occurrence.declaredAs === null &&
      !isWrittenKey(script.text, occurrence.offset, oldName);
    return isBareUse ? 'code' : null;
  }
  if (occurrence.kind === 'doc') {
    const link = docLinkAt(script.text, occurrence.offset);
    return link?.index === 0 && !shadowed ? 'doc link' : null;
  }
  return null;
}

function planResourceClasses(plan: PlanBuilder, texts: readonly ProjectText[], oldName: string): void {
  for (const file of texts) {
    if (!SCENE_OR_RESOURCE.test(file.path)) {
      continue;
    }
    for (const section of sectionsOf(file.text)) {
      if (section.kind === 'gd_resource' || section.kind === 'gd_scene') {
        const recorded = section.attributes.get('script_class');
        if (recorded?.value === oldName) {
          plan.edit(file.path, recorded.offset, 'resource class');
        }
      }
    }
  }
}

function classMentionWhy(
  script: Script | undefined,
  occurrence: Occurrence,
  kind: MentionKind,
  oldName: string,
  inherits: (script: Script) => boolean,
): string | undefined {
  if (kind === 'string' && script !== undefined && isWholeString(script.text, occurrence.offset, oldName)) {
    return WHOLE_CLASS_NAME;
  }
  if (kind !== 'code' || script === undefined) {
    return undefined;
  }
  if (occurrence.declaredAs === 'class_name') {
    return `this script declares a class of the same name`;
  }
  if (occurrence.declaredAs !== null || declaresItsOwn(script, oldName, null)) {
    return `this script declares something of its own named ${oldName}, so which uses mean the class cannot be told from the text`;
  }
  if (inherits(script)) {
    return `a class this script inherits from declares something named ${oldName}, so a bare ${oldName} here means that, not the class`;
  }
  if (isWrittenKey(script.text, occurrence.offset, oldName)) {
    return `{${oldName} = ...} writes the string "${oldName}" as a dictionary key, not the class`;
  }
  if (occurrence.afterDot) {
    return `after a dot, a member of something else rather than the class`;
  }
  return undefined;
}

export interface Resolved {
  readonly file: string;
  readonly offset: number;
}

interface MemberRenameArguments {
  readonly texts: readonly ProjectText[];
  readonly scripts: ReadonlyMap<string, Script>;
  readonly graph: ClassGraph;
  readonly root: ClassId;
  readonly family: readonly Resolved[];
  readonly kind: DeclarationKind;
  readonly oldName: string;
  readonly newName: string;
  readonly resolved: readonly Resolved[];
  readonly elsewhere: ReadonlySet<string>;
  readonly heirFiles: ReadonlySet<string>;
}

export const NOT_INHERITED =
  "no class in this file inherits the member, so a bare name here is that class's own local, parameter or member, or a global";

export const RESOLVED_ELSEWHERE = 'the language server resolved this to another declaration of the name';

export function planMemberRename(args: MemberRenameArguments): Plan {
  const { texts, scripts, graph, root, family, kind, oldName, newName, resolved, elsewhere, heirFiles } =
    args;
  const plan = new PlanBuilder(oldName, newName);
  const heirs = graph.descendants(root);
  const docKind = DOC_KIND[kind];
  const familyAt = new Set(family.map((one) => `${one.file}:${one.offset}`));

  for (const one of family) {
    plan.edit(one.file, one.offset, 'declaration');
  }
  for (const one of resolved) {
    const script = scripts.get(one.file);
    const occurrence = script === undefined ? undefined : occurrenceAt(script, one.offset, oldName);
    if (script !== undefined && occurrence !== undefined) {
      planResolved(plan, script, occurrence, familyAt.has(`${one.file}:${one.offset}`), kind);
    }
  }

  // Doc links the language server does not follow: through a class that inherits the member, or in another script.
  for (const script of scripts.values()) {
    planInheritedDocLinks(plan, graph, script, heirs, docKind, oldName);
  }

  planScenes(texts, heirs, kind, oldName, plan);

  plan.mentionTheRest(texts, scripts, (file, occurrence, mentionKind) => {
    const script = scripts.get(file);
    if (
      mentionKind === 'string' &&
      script !== undefined &&
      isWholeString(script.text, occurrence.offset, oldName)
    ) {
      return WHOLE_MEMBER_NAME;
    }
    if (mentionKind !== 'code') {
      return undefined;
    }
    return codeMentionWhy(file, occurrence, heirFiles, elsewhere);
  });
  return plan.build();
}

function planInheritedDocLinks(
  plan: PlanBuilder,
  graph: ClassGraph,
  script: Script,
  heirs: ReadonlySet<ClassId>,
  docKind: string | null,
  oldName: string,
): void {
  for (const occurrence of script.occurrences(oldName)) {
    const owner = occurrence.kind === 'doc' ? docLinkOwner(graph, script, occurrence, docKind) : null;
    if (owner !== null && heirs.has(owner)) {
      plan.edit(script.path, occurrence.offset, 'doc link');
    }
  }
}

function occurrenceAt(script: Script, offset: number, name: string): Occurrence | undefined {
  if (script.text.slice(offset, offset + name.length) !== name) {
    return undefined;
  }
  return script.occurrences(name).find((each) => each.offset === offset);
}

function planResolved(
  plan: PlanBuilder,
  script: Script,
  occurrence: Occurrence,
  isDeclaration: boolean,
  kind: DeclarationKind,
): void {
  const { offset } = occurrence;
  if (occurrence.kind === 'code') {
    plan.edit(script.path, offset, isDeclaration ? 'declaration' : 'code');
  } else if (occurrence.kind === 'doc' && docLinkAt(script.text, offset) !== null) {
    plan.edit(script.path, offset, 'doc link');
  } else {
    const noun = kind === 'func' ? 'method' : 'member';
    plan.mention(
      script.path,
      script.lines,
      offset,
      occurrence.kind,
      `the language server resolved this word to the ${noun}, but it is inside ${insideWhat(occurrence.kind)}, which no rename changes: read it, and change the word by hand if it names the ${noun}`,
    );
  }
}

function insideWhat(kind: RegionKind): string {
  if (kind === 'string') {
    return 'a string';
  }
  return kind === 'nodePath' ? 'a node path' : 'a comment';
}

function docLinkOwner(
  graph: ClassGraph,
  script: Script,
  occurrence: Occurrence,
  docKind: string | null,
): ClassId | null {
  const link = docLinkAt(script.text, occurrence.offset);
  if (link === null || link.index !== link.parts.length - 1 || link.kind !== docKind || docKind === null) {
    return null;
  }
  const qualifiers = link.parts.slice(0, -1);
  if (qualifiers.length === 0) {
    return graph.bodyAt(script.path, occurrence.offset);
  }
  const [first = '', ...rest] = qualifiers;
  const file = graph.declared.get(first);
  return file === undefined ? null : `${file}#${rest.join('.')}`;
}

function codeMentionWhy(
  file: string,
  occurrence: Occurrence,
  heirFiles: ReadonlySet<string>,
  elsewhere: ReadonlySet<string>,
): string {
  if (!occurrence.afterDot && !heirFiles.has(file)) {
    return NOT_INHERITED;
  }
  if (elsewhere.has(`${file}:${String(occurrence.offset)}`)) {
    return RESOLVED_ELSEWHERE;
  }
  return occurrence.afterDot
    ? 'not resolved to this member by the language server: a value whose type the analyser could not tell, so it may be this member and is left for you'
    : 'not resolved to this member by the language server, which gave no single declaration for it';
}

interface Section {
  readonly kind: string;
  readonly attributes: Map<string, { value: string; offset: number }>;
  readonly properties: { key: string; offset: number; value: string }[];
}

function sectionsOf(text: string): Section[] {
  const sections: Section[] = [];
  let current: Section | null = null;
  const scan: BracketState = { depth: 0, inString: false };
  let offset = 0;
  for (const line of text.split('\n')) {
    const atTop = scan.depth === 0 && !scan.inString;
    const header = atTop ? /^\[([a-z_]+)(.*)\]\s*$/.exec(line.replace(/\r$/, '')) : null;
    if (header !== null) {
      current = sectionOfHeader(header, offset);
      sections.push(current);
    } else if (atTop && current !== null) {
      const property = propertyOf(line, offset);
      if (property !== null) {
        current.properties.push(property);
      }
    }
    scanBrackets(line, scan);
    if (header !== null) {
      scan.depth = 0;
    }
    offset += line.length + 1;
  }
  return sections;
}

function propertyOf(line: string, offset: number): Section['properties'][number] | null {
  const property = /^([A-Za-z_][\w/:]*) = (.*)$/.exec(line.replace(/\r$/, ''));
  return property === null ? null : { key: property[1] ?? '', offset, value: property[2] ?? '' };
}

function sectionOfHeader(header: RegExpExecArray, offset: number): Section {
  const attributes = new Map<string, { value: string; offset: number }>();
  const rest = header[2] ?? '';
  const restAt = offset + 1 + (header[1]?.length ?? 0);
  for (const attribute of rest.matchAll(
    /([a-z_]+)=("(?:[^"\\]|\\.)*"|[A-Za-z]+\("(?:[^"\\]|\\.)*"\)|[^\s\]]+)/g,
  )) {
    const raw = attribute[2] ?? '';
    const quoted = raw.startsWith('"');
    attributes.set(attribute[1] ?? '', {
      value: quoted ? raw.slice(1, -1) : raw,
      offset: restAt + attribute.index + (attribute[1]?.length ?? 0) + 1 + (quoted ? 1 : 0),
    });
  }
  return { kind: header[1] ?? '', attributes, properties: [] };
}

interface BracketState {
  depth: number;
  inString: boolean;
}

const OPENING_BRACKETS = new Set(['[', '{', '(']);
const CLOSING_BRACKETS = new Set([']', '}', ')']);

function scanBrackets(line: string, state: BracketState): void {
  for (let at = 0; at < line.length; at += 1) {
    const character = line.charAt(at);
    if (state.inString) {
      if (character === '\\') {
        at += 1;
      } else if (character === '"') {
        state.inString = false;
      }
    } else if (character === '"') {
      state.inString = true;
    } else if (OPENING_BRACKETS.has(character)) {
      state.depth += 1;
    } else if (CLOSING_BRACKETS.has(character)) {
      state.depth = Math.max(0, state.depth - 1);
    }
  }
}

function resourceReference(value: string): { external: boolean; id: string } | null {
  const match = /^(Ext|Sub)Resource\(\s*"([^"]*)"\s*\)$/.exec(value.trim());
  return match === null ? null : { external: match[1] === 'Ext', id: match[2] ?? '' };
}

class SceneReader {
  private readonly cache = new Map<string, Section[]>();
  private readonly texts: ReadonlyMap<string, string>;
  private readonly uids: ReadonlyMap<string, string>;

  constructor(texts: ReadonlyMap<string, string>, uids: ReadonlyMap<string, string>) {
    this.texts = texts;
    this.uids = uids;
  }

  sections(path: string): Section[] {
    let found = this.cache.get(path);
    if (found === undefined) {
      const text = this.texts.get(path);
      found = text === undefined ? [] : sectionsOf(text);
      this.cache.set(path, found);
    }
    return found;
  }

  external(path: string, id: string): string | null {
    const entry = this.sections(path).find(
      (section) => section.kind === 'ext_resource' && section.attributes.get('id')?.value === id,
    );
    if (entry === undefined) {
      return null;
    }
    const written = entry.attributes.get('path')?.value;
    if (written !== undefined) {
      return resolvedPath(written, path);
    }
    const uid = entry.attributes.get('uid')?.value;
    return uid === undefined ? null : (this.uids.get(uid) ?? null);
  }

  scriptOf(path: string, section: Section, depth = 0): string | null {
    const script = section.properties.find((property) => property.key === 'script');
    if (script !== undefined) {
      const reference = resourceReference(script.value);
      return reference?.external === true ? this.external(path, reference.id) : null;
    }
    const instance = section.attributes.get('instance')?.value;
    const reference = instance === undefined ? null : resourceReference(instance);
    if (reference?.external !== true || depth > 8) {
      return null;
    }
    const scene = this.external(path, reference.id);
    if (scene === null) {
      return null;
    }
    const rootNode = this.sections(scene).find(
      (candidate) => candidate.kind === 'node' && !candidate.attributes.has('parent'),
    );
    return rootNode === undefined ? null : this.scriptOf(scene, rootNode, depth + 1);
  }

  nodesByPath(path: string): Map<string, Section> {
    const nodes = new Map<string, Section>();
    for (const section of this.sections(path)) {
      if (section.kind !== 'node') {
        continue;
      }
      const name = section.attributes.get('name')?.value ?? '';
      const parent = section.attributes.get('parent')?.value;
      nodes.set(parent === undefined ? '.' : parent === '.' ? name : `${parent}/${name}`, section);
    }
    return nodes;
  }
}

/** A property's saved value under its name, and a connection naming the signal on its emitter or the method on its receiver. */
function planScenes(
  texts: readonly ProjectText[],
  heirs: ReadonlySet<ClassId>,
  kind: DeclarationKind,
  oldName: string,
  plan: PlanBuilder,
): void {
  const byPath = new Map(texts.map((file) => [file.path, file.text]));
  const uids = new Map<string, string>();
  for (const file of texts) {
    if (/\.uid$/i.test(file.path)) {
      uids.set(file.text.trim(), file.path.slice(0, -'.uid'.length));
    }
  }
  const scene: SceneRename = {
    reader: new SceneReader(byPath, uids),
    inherits: (script) => script !== null && heirs.has(`${script}#`),
    oldName,
    plan,
  };
  for (const file of texts) {
    if (!SCENE_OR_RESOURCE.test(file.path) || !file.text.includes(oldName)) {
      continue;
    }
    if (kind === 'var') {
      planSceneProperties(scene, file.path);
    }
    if (kind === 'signal' || kind === 'func') {
      planSceneConnections(scene, file.path, kind);
    }
  }
}

interface SceneRename {
  readonly reader: SceneReader;
  readonly inherits: (script: string | null) => boolean;
  readonly oldName: string;
  readonly plan: PlanBuilder;
}

function planSceneProperties(scene: SceneRename, path: string): void {
  for (const section of scene.reader.sections(path)) {
    if (!['node', 'resource', 'sub_resource'].includes(section.kind)) {
      continue;
    }
    const property = section.properties.find((one) => one.key === scene.oldName);
    if (property !== undefined && scene.inherits(scene.reader.scriptOf(path, section))) {
      scene.plan.edit(path, property.offset, 'scene property');
    }
  }
}

function planSceneConnections(scene: SceneRename, path: string, kind: 'signal' | 'func'): void {
  const nodes = scene.reader.nodesByPath(path);
  for (const section of scene.reader.sections(path)) {
    if (section.kind !== 'connection') {
      continue;
    }
    const attribute = section.attributes.get(kind === 'signal' ? 'signal' : 'method');
    const node = nodes.get(section.attributes.get(kind === 'signal' ? 'from' : 'to')?.value ?? '');
    if (
      attribute?.value === scene.oldName &&
      node !== undefined &&
      scene.inherits(scene.reader.scriptOf(path, node))
    ) {
      scene.plan.edit(path, attribute.offset, 'scene connection');
    }
  }
}

interface MoveArguments {
  readonly projectPath: string;
  readonly texts: readonly ProjectText[];
  readonly scripts: ReadonlyMap<string, Script>;
  readonly moves: ReadonlyMap<string, string>;
  /** Every other occurrence is a mention: the file moved, or the directory, whose path also opens strings built at run time. */
  readonly named: readonly string[];
  readonly exists: (path: string) => boolean;
}

type Spelling = 'gdscript' | 'raw' | 'text' | 'plain';

interface Literal {
  readonly offset: number;
  readonly value: string;
  readonly spelling: Spelling;
  readonly quote: string;
  readonly prefix: string;
  /** The file's folder or the project's root. Null where it is no path. */
  readonly base: 'file' | 'root' | null;
}

/** `ResourceLoader` reads a relative path from the root. Covers C#'s type argument, any space or line break, and a raw, StringName, NodePath or verbatim prefix. */
const FROM_THE_ROOT =
  /(?:(?<![.\w])load|\bResourceLoader\s*\.\s*\w+|\bGD\s*\.\s*Load|\b(?:change_scene_to_file|ChangeSceneToFile))\s*(?:<[^()]*>)?\s*\(\s*[rR&^@]*$/;
const TEXT_IN_A_SCENE =
  /^(?:\s*(?:text|tooltip_text|placeholder_text|resource_name)\s*=\s*|\[node\b.*\s(?:name=|groups=\[(?:"[^"]*",\s*)*))$/;
const SEMICOLON_COMMENTS = /\/(?:project\.godot|override\.cfg)$|\.(?:tscn|escn|tres|cfg|gdextension)$/i;
export const SCENE_OR_RESOURCE_EXTENSIONS = ['.tscn', '.escn', '.tres'] as const;
const SCENE_OR_RESOURCE = new RegExp(
  `(?:${SCENE_OR_RESOURCE_EXTENSIONS.join('|').replaceAll('.', '\\.')})$`,
  'i',
);

/** An `.escn` is an imported scene: told to reload one, the editor closes its tab instead. */
export function reloadableInTheEditor(path: string): boolean {
  return /\.(?:tscn|tres)$/i.test(path);
}

/**
 * A kind of file nobody listed reads against the file, as a move always has. `.import` files and comment
 * lines of text formats hold no relative path. In a scene, text and names are no path. `load` is from the root.
 */
function relativeBase(file: ProjectText, offset: number): Literal['base'] {
  const quoteAt = offset - 1;
  const before = file.text.slice(file.text.lastIndexOf('\n', quoteAt - 1) + 1, quoteAt);
  if (/\.import$/i.test(file.path) || (SEMICOLON_COMMENTS.test(file.path) && /^\s*;/.test(before))) {
    return null;
  }
  if (SCENE_OR_RESOURCE.test(file.path) && TEXT_IN_A_SCENE.test(before)) {
    return null;
  }
  return FROM_THE_ROOT.test(file.text.slice(Math.max(0, quoteAt - 200), quoteAt)) ? 'root' : 'file';
}

const PLAIN_STRING = /"((?:[^"\\\n]|\\.)*)"/g;

function gdscriptSpelling(prefix: string): Spelling {
  return prefix.includes('r') ? 'raw' : 'gdscript';
}

function literalsOf(file: ProjectText, script: Script | undefined): Literal[] {
  const found: Literal[] = [];
  if (script !== undefined) {
    for (const region of script.regions) {
      if (region.kind !== 'string') {
        continue;
      }
      const literal = file.text.slice(region.start, region.end);
      const quote = /["']/.exec(literal);
      if (
        quote === null ||
        literal.startsWith('"""', quote.index) ||
        literal.startsWith("'''", quote.index)
      ) {
        continue;
      }
      const offset = region.start + quote.index + 1;
      found.push({
        offset,
        value: literal.slice(quote.index + 1, -1),
        spelling: gdscriptSpelling(literal.slice(0, quote.index)),
        quote: quote[0],
        prefix: literal.slice(0, quote.index),
        base: relativeBase(file, offset),
      });
    }
    return found;
  }
  const spelling = SEMICOLON_COMMENTS.test(file.path) ? 'text' : 'plain';
  for (const match of file.text.matchAll(PLAIN_STRING)) {
    found.push({
      offset: match.index + 1,
      value: match[1] ?? '',
      spelling,
      quote: '"',
      prefix: '',
      base: relativeBase(file, match.index + 1),
    });
  }
  return found;
}

const GDSCRIPT_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['a', '\u0007'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
  ['v', '\v'],
  ["'", "'"],
  ['"', '"'],
  ['\\', '\\'],
  ['\n', ''],
]);
const TEXT_ESCAPES: ReadonlyMap<string, string> = new Map([
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
]);
const ESCAPE = /\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{6})|([\s\S]))/g;
const CONTROL_CHARACTER = /\p{Cc}/u;

type Span = readonly [start: number, end: number];

interface Decoded {
  readonly text: string;
  readonly spans: readonly Span[];
}

function escapedChars(
  [, short, long, other]: readonly (string | undefined)[],
  escapes: ReadonlyMap<string, string>,
  spelling: Spelling,
): string | null {
  const hex = short ?? long;
  if (hex !== undefined) {
    const point = Number.parseInt(hex, 16);
    return point > 0x10ffff ? null : String.fromCodePoint(point);
  }
  const char = other ?? '';
  const known = escapes.get(char);
  return /[uU]/.test(char) || (known === undefined && spelling !== 'text') ? null : (known ?? char);
}

/**
 * GDScript's tokenizer (`gdscript_tokenizer.cpp`) takes [constant GDSCRIPT_ESCAPES] and errors on any other, a raw
 * string has none. The variant parser (`variant_parser.cpp`) takes [constant TEXT_ESCAPES], and any other stands for itself.
 */
function decodedValue(value: string, spelling: Spelling): Decoded | null {
  const spans: Span[] = [];
  let text = '';
  const copy = (from: number, to: number): void => {
    text += value.slice(from, to);
    for (let at = from; at < to; at += 1) {
      spans.push([at, at + 1]);
    }
  };
  if (spelling === 'raw' || spelling === 'plain') {
    copy(0, value.length);
    return { text, spans };
  }
  const escapes = spelling === 'gdscript' ? GDSCRIPT_ESCAPES : TEXT_ESCAPES;
  let done = 0;
  for (const match of value.matchAll(ESCAPE)) {
    const chars = escapedChars(match, escapes, spelling);
    if (chars === null) {
      return null;
    }
    copy(done, match.index);
    done = match.index + match[0].length;
    text += chars;
    for (let unit = 0; unit < chars.length; unit += 1) {
      spans.push([match.index, done]);
    }
  }
  copy(done, value.length);
  return { text, spans };
}

interface Reading {
  readonly autoload: string;
  readonly text: string;
  readonly spans: readonly Span[];
  readonly read: string;
}

/**
 * Null where it names no file: an escape the engine refuses, or a control character. A backslash in a path is a
 * separator on every platform (`String::simplify_path`). Plain text no engine decodes keeps its backslashes.
 */
function readingOf(literal: Literal): Reading | null {
  const autoload = literal.value.startsWith('*') ? '*' : '';
  const decoded = decodedValue(literal.value.slice(autoload.length), literal.spelling);
  if (decoded === null || CONTROL_CHARACTER.test(decoded.text)) {
    return null;
  }
  const { text, spans } = decoded;
  return { autoload, text, spans, read: literal.spelling === 'plain' ? text : text.replaceAll('\\', '/') };
}

/** Prose or a note naming `\t` names no path. A doubled backslash stays a path. */
function readWithAnEscape(written: string): boolean {
  return written.replaceAll('\\\\', '').includes('\\');
}

function targetOf(literal: Literal, from: string, projectPath: string | undefined): string | null {
  const read = readingOf(literal)?.read;
  if (read === undefined || read === '') {
    return null;
  }
  if (read.startsWith('res://')) {
    return resolvedPath(read, from);
  }
  if (read.startsWith('uid://')) {
    return null;
  }
  const disk = diskPlace(read, projectPath);
  if (disk !== null) {
    return disk.target;
  }
  const plain = literal.spelling === 'plain';
  if (literal.base === null || (plain && readWithAnEscape(read))) {
    return null;
  }
  const target = resolvedPath(read, literal.base === 'root' ? 'res://_' : from);
  return target.startsWith('res://..') ? null : target;
}

interface DiskPlace {
  readonly target: string | null;
  readonly root: number;
}

const ABSOLUTE_PATH = /^\/|:\//;

/**
 * The engine takes a path as absolute when it starts with a slash or holds `:/` (`String::is_absolute_path`),
 * and `localize_path` turns one inside the project into `res://`. A leading slash never makes a path relative.
 */
function diskPlace(read: string, projectPath: string | undefined): DiskPlace | null {
  if (!ABSOLUTE_PATH.test(read)) {
    return null;
  }
  const outside = { target: null, root: 0 };
  if (projectPath === undefined) {
    return outside;
  }
  const folder = projectPath.replaceAll('\\', '/').replace(/\/+$/, '');
  const head = read.slice(0, folder.length);
  const same = process.platform === 'win32' ? head.toLowerCase() === folder.toLowerCase() : head === folder;
  const inside = same ? /^\/+([^/].*)$/s.exec(read.slice(folder.length)) : null;
  const body = inside?.[1];
  return body === undefined
    ? outside
    : { target: `res://${posix.normalize(body)}`, root: read.length - body.length };
}

export function literalTargets(
  texts: readonly ProjectText[],
  scripts: ReadonlyMap<string, Script>,
  projectPath?: string,
): Set<string> {
  const targets = new Set<string>();
  for (const file of texts) {
    for (const literal of literalsOf(file, scripts.get(file.path))) {
      const target = targetOf(literal, file.path, projectPath);
      if (target !== null) {
        targets.add(target);
      }
    }
  }
  return targets;
}

export interface JoinArguments {
  readonly projectPath: string;
  readonly targets: ReadonlySet<string>;
  readonly references: Map<string, string>;
  readonly resolve: (absolute: string) => string | null;
  readonly entry: (absolute: string) => string | null;
}

export function entryAt(absolute: string): string | null {
  try {
    const found = lstatSync(absolute, { bigint: true });
    return `${found.dev}:${found.ino}`;
  } catch {
    return null;
  }
}

export function reachedAt(absolute: string): string | null {
  try {
    return realpathSync.native(absolute);
  } catch {
    return null;
  }
}

/** A path through another link to the file reaches it too, and is a different path. */
function sameRoute(target: string, moved: string, entry: (path: string) => string | null): boolean {
  const names = (path: string): string[] => path.slice('res://'.length).split('/').filter(Boolean);
  const [wanted, own] = [names(target), names(moved)];
  if (wanted.length !== own.length) {
    return false;
  }
  return wanted.every((_name, at) => {
    const last = at === wanted.length - 1;
    const prefix = (path: string, parts: string[]): string =>
      last ? path : `res://${parts.slice(0, at + 1).join('/')}`;
    const there = entry(prefix(target, wanted));
    return there !== null && there === entry(prefix(moved, own));
  });
}

/**
 * Adds each res:// spelling that reaches the same directory entry as a moved file, as `res://DESK.tscn` reaches
 * `res://desk.tscn` on Windows and macOS. The file system answers every spelling, so where it keeps two apart
 * (Linux) or a name is a hard link, nothing is added. Each distinct spelling is resolved once.
 */
export function joinedByTheDisk(args: JoinArguments): void {
  const { targets, references, resolve } = args;
  const asked = (ask: (absolute: string) => string | null): ((path: string) => string | null) => {
    const answers = new Map<string, string | null>();
    return (path) => {
      if (!answers.has(path)) {
        answers.set(path, ask(`${args.projectPath}/${path.slice('res://'.length)}`));
      }
      return answers.get(path) ?? null;
    };
  };
  const reach = asked(resolve);
  const entry = asked(args.entry);
  const folderOf = (path: string): string => {
    const parts = path.slice('res://'.length).split('/').filter(Boolean);
    return parts.length < 2 ? 'res://' : `res://${parts.slice(0, -1).join('/')}`;
  };
  interface Moved {
    path: string;
    goesTo: string;
  }
  const group = <T>(map: Map<string, T[]>, key: string, one: T): void => {
    const found = map.get(key);
    if (found === undefined) {
      map.set(key, [one]);
    } else {
      found.push(one);
    }
  };
  // A spelling reaches a moved file only from the file's real folder, so one question per folder rules out every target elsewhere.
  const inFolder = new Map<string, Moved[]>();
  for (const [path, goesTo] of references) {
    const folder = reach(folderOf(path));
    if (folder !== null) {
      group(inFolder, folder, { path, goesTo });
    }
  }
  const movedAt = new Map<string, Map<string, Moved[]>>();
  const movedIn = (folder: string): Map<string, Moved[]> => {
    let moved = movedAt.get(folder);
    if (moved === undefined) {
      moved = new Map();
      for (const one of inFolder.get(folder) ?? []) {
        const at = reach(one.path);
        if (at !== null) {
          group(moved, at, one);
        }
      }
      movedAt.set(folder, moved);
    }
    return moved;
  };
  for (const target of targets) {
    const folder = references.has(target) ? null : reach(folderOf(target));
    const at = folder === null || !inFolder.has(folder) ? null : reach(target);
    const goesTo =
      at === null || folder === null
        ? undefined
        : movedIn(folder)
            .get(at)
            ?.find((one) => sameRoute(target, one.path, entry))?.goesTo;
    if (goesTo !== undefined) {
      references.set(target, goesTo);
    }
  }
}

/**
 * Each string naming a moved file is written in the same style, and in each moved file every relative path is
 * rewritten, since it names a different file once moved.
 */
export function planMove(args: MoveArguments, plan: Plan): Plan {
  const { texts, scripts, moves, named, exists, projectPath } = args;
  const edits = [...plan.edits];
  const mentions = [...plan.mentions];
  const editedAt = new Set(edits.map((one) => `${one.file}:${one.offset}`));
  const add = (file: string, offset: number, length: number, replacement: string): void => {
    if (!editedAt.has(`${file}:${offset}`)) {
      editedAt.add(`${file}:${offset}`);
      edits.push({ file, offset, length, replacement, kind: 'path' });
    }
  };
  for (const file of texts) {
    const script = scripts.get(file.path);
    const goesTo = moves.get(file.path);
    for (const literal of literalsOf(file, script)) {
      const moved = movedLiteral(literal, { from: file.path, goesTo, moves, exists, projectPath });
      if (moved !== null) {
        add(file.path, moved.offset, moved.length, moved.replacement);
      }
    }
    mentionNamedPaths(file, script, named, edits, mentions);
  }
  return {
    edits: edits.toSorted((a, b) => a.file.localeCompare(b.file) || a.offset - b.offset),
    mentions: mentions.toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
  };
}

function mentionNamedPaths(
  file: ProjectText,
  script: Script | undefined,
  named: readonly string[],
  edits: readonly Edit[],
  mentions: Mention[],
): void {
  const lines = script?.lines ?? new Lines(file.text);
  for (const path of named) {
    for (const { pattern, why } of namedSpellings(path)) {
      for (const match of file.text.matchAll(pattern)) {
        const offset = match.index;
        if (isEdited(edits, file.path, offset)) {
          continue;
        }
        mentions.push({
          file: file.path,
          line: lines.positionOf(offset).line + 1,
          kind: mentionKindAt(script, file.path, offset),
          text: lines.lineAt(offset).trim(),
          why,
        });
      }
    }
  }
}

interface MoveContext {
  readonly from: string;
  readonly goesTo: string | undefined;
  readonly moves: ReadonlyMap<string, string>;
  readonly exists: (path: string) => boolean;
  readonly projectPath: string;
}

interface MovedPlace {
  readonly path: string;
  readonly root: number;
}

function movedPlace(read: string, base: Literal['base'], context: MoveContext): MovedPlace | null {
  const { from, goesTo, moves, exists, projectPath } = context;
  if (read.startsWith('res://')) {
    const path = movedPath(read, base, from, goesTo, moves, exists);
    return path === null ? null : { path, root: 'res://'.length };
  }
  const disk = diskPlace(read, projectPath);
  if (disk !== null) {
    const path = disk.target === null ? undefined : moves.get(disk.target);
    return path === undefined ? null : { path, root: disk.root };
  }
  const path = movedPath(read, base, from, goesTo, moves, exists);
  return path === null ? null : { path, root: 0 };
}

function movedLiteral(literal: Literal, context: MoveContext): TextChange | null {
  const reading = readingOf(literal);
  if (reading === null || reading.read === '' || reading.read.startsWith('uid://')) {
    return null;
  }
  const moved = movedPlace(reading.read, literal.base, context);
  // A relative path between two files that moved together reads the same and is no edit, or the answer lists files written as they were.
  if (moved === null || moved.path === reading.read) {
    return null;
  }
  return spelledAs(moved, reading, literal);
}

interface Segment {
  readonly name: string;
  readonly separator: string;
  readonly start: number;
}

function segmentsOf(text: string, plain: boolean): Segment[] {
  const pattern = plain ? /([^/]*)(\/*)/g : /([^\\/]*)([\\/]*)/g;
  return [...text.matchAll(pattern)]
    .filter((one) => one[0] !== '')
    .map((one) => ({ name: one[1] ?? '', separator: one[2] ?? '', start: one.index }));
}

function mostUsed(runs: readonly string[]): string | null {
  const counts = new Map<string, number>();
  for (const run of runs.filter((one) => one !== '')) {
    counts.set(run, (counts.get(run) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [run, count] of counts) {
    if (best === null || count > (counts.get(best) ?? 0)) {
      best = run;
    }
  }
  return best;
}

interface Splice {
  readonly start: number;
  readonly end: number;
  readonly middle: string;
}

/** The end is shared only where [param own] ends on a name: a trailing slash the disk also reaches the file by is not kept. */
function sharedParts(own: readonly Segment[], names: readonly string[]): { head: number; tail: number } {
  const room = Math.min(own.length, names.length);
  let head = 0;
  while (head < room - 1 && own[head]?.name === names[head]) {
    head += 1;
  }
  let tail = 0;
  while (
    own.at(-1)?.separator === '' &&
    tail < room - head &&
    own.at(-1 - tail)?.name === names.at(-1 - tail)
  ) {
    tail += 1;
  }
  return { head, tail };
}

/**
 * Where [param body] differs from what [param original] wrote after its first [param root] characters. The shared
 * start and end stay as written, escapes included. The middle takes the separator the original's changed part
 * used most (first on a tie), else the whole path's.
 */
function splice(body: string, root: number, original: Reading, plain: boolean): Splice {
  const own = segmentsOf(original.text.slice(root), plain);
  const names = body.split('/');
  const { head, tail } = sharedParts(own, names);
  const changed = own.slice(head, own.length - tail);
  const separator =
    mostUsed(changed.map((one) => one.separator)) ?? mostUsed(own.map((one) => one.separator)) ?? '/';
  const fresh = names.slice(head, names.length - tail);
  const middle = fresh
    .map((name, at) => (at < fresh.length - 1 || tail > 0 ? name + separator : name))
    .join('');
  const from = root + (own[head]?.start ?? 0);
  const to = tail > 0 ? root + (own.at(-tail)?.start ?? 0) : original.text.length;
  const at = (index: number): Span => original.spans[index] ?? [original.text.length, original.text.length];
  // The first changed character starts the splice and the last ends it, so a line continuation beside it is kept.
  const start = from === to ? (from === 0 ? 0 : at(from - 1)[1]) : at(from)[0];
  return { start, end: from === to ? start : at(to - 1)[1], middle };
}

interface TextChange {
  readonly offset: number;
  readonly length: number;
  readonly replacement: string;
}

function escapedIn(text: string, quote: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`);
}

/**
 * Only the part of the path that moves is written anew. A raw string that cannot hold the new path in its quote
 * takes the other quote, or loses its `r` and escapes the path where both quotes occur.
 */
function spelledAs(moved: MovedPlace, original: Reading, literal: Literal): TextChange {
  const body = moved.path.startsWith('res://') ? moved.path.slice('res://'.length) : moved.path;
  const plain = literal.spelling === 'plain';
  const { autoload } = original;
  const value = literal.value.slice(autoload.length);
  const { start, end, middle } = splice(body, moved.root, original, plain);
  const inPlace = (inner: string): TextChange => ({
    offset: literal.offset + autoload.length,
    length: value.length,
    replacement: value.slice(0, start) + inner + value.slice(end),
  });
  if (plain || (literal.spelling === 'raw' && !middle.includes(literal.quote))) {
    return inPlace(middle);
  }
  if (literal.spelling !== 'raw') {
    return inPlace(escapedIn(middle, literal.quote));
  }
  const whole = value.slice(0, start) + middle + value.slice(end);
  const other = literal.quote === '"' ? "'" : '"';
  const switched = !whole.includes(other);
  const quote = switched ? other : literal.quote;
  return {
    offset: literal.offset - 1 - literal.prefix.length,
    length: literal.prefix.length + 1 + autoload.length + value.length + 1,
    replacement:
      (switched ? literal.prefix : literal.prefix.replaceAll('r', '')) +
      quote +
      autoload +
      (switched ? whole : escapedIn(whole, quote)) +
      quote,
  };
}

function movedPath(
  read: string,
  base: Literal['base'],
  from: string,
  goesTo: string | undefined,
  moves: ReadonlyMap<string, string>,
  exists: (path: string) => boolean,
): string | null {
  const isAbsolute = read.startsWith('res://');
  if (!isAbsolute && base === null) {
    return null;
  }
  const fromRoot = base === 'root' && !isAbsolute;
  const target = resolvedPath(read, fromRoot ? 'res://_' : from);
  const targetGoesTo = moves.get(target);
  if (targetGoesTo !== undefined) {
    if (fromRoot) {
      return targetGoesTo.slice('res://'.length);
    }
    return isAbsolute ? targetGoesTo : relativeTo(targetGoesTo, goesTo ?? from);
  }
  if (goesTo !== undefined && !isAbsolute && !fromRoot && /\.[a-z0-9]+$/i.test(read) && exists(target)) {
    return relativeTo(target, goesTo);
  }
  return null;
}

function escapedForPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function namedSpellings(path: string): { pattern: RegExp; why: string }[] {
  // Not a longer name that only begins with it: res://levels is not res://levels_old, and a sentence's full stop is no part.
  const after = String.raw`(?![\w-]|\.\w)`;
  const spellings = [
    {
      pattern: new RegExp(`${escapedForPattern(path)}${after}`, 'g'),
      why: `names ${path} outside a string the engine reads as a path`,
    },
  ];
  // Also as a path from the project's root, as a build script or a note names a file. Not the end of a longer path.
  const fromRoot = path.startsWith('res://') ? path.slice('res://'.length) : '';
  if (fromRoot !== '') {
    spellings.push({
      pattern: new RegExp(`(?<![\\w./-])${escapedForPattern(fromRoot)}${after}`, 'g'),
      why: `names ${path} as ${fromRoot}, a path from the project's root without res://, which the engine does not read as one`,
    });
  }
  return spellings;
}

function isEdited(edits: readonly Edit[], file: string, offset: number): boolean {
  return edits.some((one) => one.file === file && one.offset <= offset && offset < one.offset + one.length);
}

function mentionKindAt(script: Script | undefined, file: string, offset: number): MentionKind {
  const region = script?.regions.find((one) => one.start <= offset && offset < one.end);
  return region !== undefined ? region.kind : sceneOrText(file);
}

function sceneOrText(file: string): 'scene' | 'text' {
  return SCENE_OR_RESOURCE.test(file) ? 'scene' : 'text';
}

/**
 * Files under a `.gdignore` are not changed, since the engine does not load them, but a copy shipped or vendored
 * from there is broken by the change all the same, so it is answered as a mention. A link out of the project is named once.
 */
export function mentionIgnored(
  plan: Plan,
  ignored: readonly IgnoredText[],
  name: string | null,
  movedFrom: readonly string[],
  linksOut: readonly string[],
): Plan {
  const mentions = [...plan.mentions];
  const whys: Record<IgnoredText['why'], string> = {
    gdignore: 'under a directory holding a .gdignore, which the engine does not load, so it was not changed',
    project:
      'in a folder holding a project.godot of its own, which the engine does not load as part of this project, so it was not changed',
  };
  for (const link of linksOut) {
    mentions.push({
      file: link,
      line: 0,
      kind: 'ignored',
      text: '',
      why: 'a link that leads out of the project, so nothing behind it was read or changed',
    });
  }
  for (const file of ignored) {
    const why = whys[file.why];
    const lines = new Lines(file.text);
    const offsets =
      name === null
        ? []
        : occurrencesOf(file.text, name, [{ kind: 'code', start: 0, end: file.text.length }]).map(
            (one) => one.offset,
          );
    for (const path of movedFrom) {
      let at = file.text.indexOf(path);
      while (at >= 0) {
        offsets.push(at);
        at = file.text.indexOf(path, at + path.length);
      }
    }
    const seen = new Set<number>();
    for (const offset of offsets) {
      const line = lines.positionOf(offset).line + 1;
      if (!seen.has(line)) {
        seen.add(line);
        mentions.push({ file: file.path, line, kind: 'ignored', text: lines.lineAt(offset).trim(), why });
      }
    }
  }
  return {
    edits: plan.edits,
    mentions: mentions.toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
  };
}

export interface Rewrite {
  readonly path: string;
  readonly absolute: string;
  readonly before: string;
  readonly after: string;
  readonly writeTo: string;
}

export function rewritesOf(
  plan: Plan,
  texts: readonly ProjectText[],
  move: { from: string; to: string; absoluteTo: string } | null,
): Rewrite[] {
  const byPath = new Map(texts.map((file) => [file.path, file]));
  const byFile = new Map<string, Edit[]>();
  for (const edit of plan.edits) {
    byFile.set(edit.file, [...(byFile.get(edit.file) ?? []), edit]);
  }
  if (move !== null && !byFile.has(move.from)) {
    byFile.set(move.from, []);
  }
  const rewrites: Rewrite[] = [];
  for (const [path, edits] of byFile) {
    const file = byPath.get(path);
    if (file === undefined) {
      continue;
    }
    let after = file.text;
    let lastStart = Number.POSITIVE_INFINITY;
    for (const edit of [...edits].toSorted((a, b) => b.offset - a.offset)) {
      if (edit.offset + edit.length > lastStart) {
        throw new Error(`two edits overlap in ${path} at offset ${edit.offset}`);
      }
      after = after.slice(0, edit.offset) + edit.replacement + after.slice(edit.offset + edit.length);
      lastStart = edit.offset;
    }
    rewrites.push({
      path,
      absolute: file.absolute,
      before: file.text,
      after,
      writeTo: move?.from === path ? move.absoluteTo : file.absolute,
    });
  }
  return rewrites.toSorted((a, b) => a.path.localeCompare(b.path));
}

/** Each file is checked against what the plan was made from first. A failure part way puts back every file written. */
export function applyRewrites(rewrites: readonly Rewrite[]): void {
  for (const rewrite of rewrites) {
    refuseIfStale(rewrite);
  }
  const done: { rewrite: Rewrite; movedUid: boolean }[] = [];
  try {
    for (const rewrite of rewrites) {
      done.push({ rewrite, movedUid: writeRewrite(rewrite) });
    }
  } catch (error) {
    for (const { rewrite, movedUid } of done.toReversed()) {
      putBack(rewrite, movedUid);
    }
    throw error;
  }
}

function refuseIfStale(rewrite: Rewrite): void {
  const now = readFileSync(rewrite.absolute, 'utf8');
  if (now !== rewrite.before) {
    throw new Error(
      `${rewrite.path} changed on disk while the rename was being worked out, so nothing was written`,
    );
  }
  if (rewrite.writeTo !== rewrite.absolute && existsSync(rewrite.writeTo)) {
    throw new Error(`${rewrite.writeTo} already exists, so nothing was written`);
  }
}

function writeRewrite(rewrite: Rewrite): boolean {
  mkdirSync(dirname(rewrite.writeTo), { recursive: true });
  const staging = `${rewrite.writeTo}.gdharness-rename`;
  writeFileSync(staging, rewrite.after, 'utf8');
  renameSync(staging, rewrite.writeTo);
  if (rewrite.writeTo === rewrite.absolute) {
    return false;
  }
  unlinkSync(rewrite.absolute);
  if (!existsSync(`${rewrite.absolute}.uid`)) {
    return false;
  }
  renameSync(`${rewrite.absolute}.uid`, `${rewrite.writeTo}.uid`);
  return true;
}

function putBack(rewrite: Rewrite, movedUid: boolean): void {
  try {
    writeFileSync(rewrite.absolute, rewrite.before, 'utf8');
    if (rewrite.writeTo !== rewrite.absolute) {
      unlinkSync(rewrite.writeTo);
      if (movedUid) {
        renameSync(`${rewrite.writeTo}.uid`, `${rewrite.absolute}.uid`);
      }
    }
  } catch {
    // Put back for every file, so one that will not go back does not stop the rest.
  }
}
