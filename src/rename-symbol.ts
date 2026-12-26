import { existsSync } from 'node:fs';
import { ClassGraph, declaredIn, type Script, scriptsOf } from './class-graph.js';
import { isIdentifier } from './gdscript-names.js';
import { entryAt, joinedByTheDisk, reachedAt } from './path-joins.js';
import { literalTargets } from './path-literals.js';
import { planMove } from './path-moves.js';
import { relativeWithin } from './paths.js';
import { ignoredTexts, linksOut, type ProjectText, scanProject } from './project-scan.js';
import { planClassRename } from './rename-class.js';
import {
  answerFor,
  nameTaken,
  type Planned,
  type Refused,
  type RenameContext,
  type RenameOutcome,
  type RenameRequest,
  type RenameServices,
} from './rename-context.js';
import { memberRenameStep } from './rename-member-step.js';
import { mentionIgnored } from './rename-plan.js';
import { asWritten, changedReport, leftAloneReport, stillWorded, summaryOf } from './rename-report.js';
import { resourcePathOf } from './resource-paths.js';
import { parseProjectGodot } from './resources.js';
import { rewritesOf } from './rewrites.js';

function usedAsIdentifier(scripts: ReadonlyMap<string, Script>, name: string, most: number): string[] {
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
