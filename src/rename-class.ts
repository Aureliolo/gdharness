import { ClassGraph, declaredIn, type Script } from './class-graph.js';
import { docLinkAt } from './doc-links.js';
import type { Occurrence } from './gdscript-occurrences.js';
import type { ProjectText } from './project-scan.js';
import {
  type EditKind,
  isWholeString,
  isWrittenKey,
  type MentionKind,
  type Plan,
  PlanBuilder,
} from './rename-plan.js';
import { SCENE_OR_RESOURCE, sectionsOf } from './scene-text.js';

const WHOLE_CLASS_NAME =
  "the whole string is the class's name, as find_children's type, a comparison with get_global_name() or a list of accepted type names takes it, and it was not changed: if it names this class, it no longer matches anything after the rename, and no compile says so";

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
