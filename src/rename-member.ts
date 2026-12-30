import type { ClassGraph, ClassId, Script } from './class-graph.js';
import { DOC_KIND, docLinkAt } from './doc-links.js';
import type { Occurrence } from './gdscript-occurrences.js';
import type { RegionKind } from './gdscript-regions.js';
import type { DeclarationKind } from './gdscript-shape.js';
import type { ProjectText } from './project-scan.js';
import { isWholeString, type Plan, PlanBuilder } from './rename-plan.js';
import { SCENE_OR_RESOURCE, SceneReader } from './scene-text.js';

const WHOLE_MEMBER_NAME =
  "the whole string is the member's name, as call, connect, has_method, get, set or a subscript on an object take it, and it was not changed: if it names this member, it no longer finds it after the rename, and no compile says so";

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

export function planScenes(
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
