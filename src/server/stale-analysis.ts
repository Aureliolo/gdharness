import { existsSync, readFileSync } from 'node:fs';
import { type cachedClasses, cachedClassesAsync, unknownTypeIn, unloadedTypes } from '../class-cache.js';
import { classesNamedIn, declaredClasses } from '../class-declarations.js';
import {
  contradictedDiagnostics,
  EXTERNAL_MEMBER,
  externalMemberIn,
  type MissingMember,
  missingMemberIn,
} from '../missing-members.js';
import { resolveWithinProject } from '../paths.js';
import type { GodotServer } from '../server.js';
import { staleAnalysisNote, uncachedClassNote } from '../stale-class-notes.js';
import { asParams, type OperationParams, readString } from '../tool-args.js';
import { checkedProject } from './project-checks.js';
import { editorWritesAShortList, sourceOfClass } from './script-classes.js';

function deniedExternalMembers(
  diagnostics: readonly unknown[],
  scriptPath: string,
  cached: ReturnType<typeof cachedClasses>,
  sourceOf: (resourcePath: string) => string | null,
): MissingMember[] {
  const external = diagnostics.filter((entry) =>
    String(asParams(entry)['message']).includes(EXTERNAL_MEMBER),
  );
  if (cached === null) {
    return [];
  }
  const diagnosed = external.length === 0 ? null : sourceOf(scriptPath);
  const lines = diagnosed?.split('\n') ?? [];
  return external
    .map((entry) => {
      const { message, line } = asParams(entry);
      return externalMemberIn(
        String(message),
        typeof line === 'number' ? lines[line - 1] : undefined,
        cached,
      );
    })
    .filter((missing): missing is MissingMember => missing !== null);
}

export async function whereTheFileDisagrees(
  server: GodotServer,
  diagnostics: unknown[],
  args: OperationParams,
): Promise<OperationParams> {
  const messages = diagnostics
    .map((entry) => asParams(entry)['message'])
    .filter((message): message is string => typeof message === 'string');
  const worthChecking = messages.some(
    (message) =>
      missingMemberIn(message) !== null ||
      unknownTypeIn(message) !== null ||
      message.includes(EXTERNAL_MEMBER),
  );
  const project = worthChecking ? checkedProject(server, args) : null;
  if (!project?.ok) {
    return {};
  }
  const projectPath = project.value.path;
  const cached = await cachedClassesAsync(projectPath);
  const sourceOf = (resourcePath: string): string | null => {
    const contained = resolveWithinProject(projectPath, resourcePath);
    if (!contained.ok || !existsSync(contained.absolutePath)) {
      return null;
    }
    try {
      return readFileSync(contained.absolutePath, 'utf8');
    } catch {
      return null;
    }
  };

  const alsoDenied = deniedExternalMembers(
    diagnostics,
    readString(args, 'scriptPath') ?? '',
    cached,
    sourceOf,
  );

  const contradicted = cached === null ? [] : contradictedDiagnostics(messages, cached, sourceOf, alsoDenied);

  const unloaded = messages.some((message) => unknownTypeIn(message) !== null)
    ? unloadedTypes(messages, declaredClasses(projectPath), cached)
    : [];

  return staleAnalysisAnswer(server, projectPath, cached, contradicted, unloaded);
}

function staleAnalysisAnswer(
  server: GodotServer,
  projectPath: string,
  cached: ReturnType<typeof cachedClasses>,
  contradicted: ReturnType<typeof contradictedDiagnostics>,
  unloaded: ReturnType<typeof unloadedTypes>,
): OperationParams {
  const notes: string[] = [];
  if (contradicted.length > 0) {
    notes.push(staleAnalysisNote(contradicted, staleDependencies(projectPath, cached, contradicted)));
  }
  const uncached = unloaded.filter((type) => !type.inTheClassCache);
  if (uncached.length > 0) {
    notes.push(uncachedClassNote(uncached.map((type) => type.type)));
  }
  const stale = unloaded.filter((type) => type.inTheClassCache);
  if (stale.length > 0) {
    const remedy = editorWritesAShortList(server, projectPath)
      ? 'editor_rescan will not clear it here: this editor wrote the class cache from a list shorter than the file on its last scan and writes the same list on every scan, so editor_launch restart is what loads it.'
      : 'editor_rescan clears it, measured against a real editor with waiting the same length ruled out. editor_launch restart also does, and costs more.';
    notes.push(
      `${stale.map((type) => type.type).join(', ')} ${stale.length === 1 ? 'is' : 'are'} in the class cache and still unresolved here, which is the editor's loaded list being behind rather than anything on disk. A game launched now reads the cache and resolves ${stale.length === 1 ? 'it' : 'them'}, so the run and the diagnostics disagree. ${remedy}`,
    );
  }

  return {
    ...(contradicted.length === 0 ? {} : { contradictedByTheFile: contradicted }),
    ...(unloaded.length === 0 ? {} : { typesTheEditorHasNotLoaded: unloaded }),
    ...(notes.length === 0 ? {} : { staleAnalysis: notes.join(' ') }),
  };
}

function staleDependencies(
  projectPath: string,
  cached: ReturnType<typeof cachedClasses>,
  contradicted: ReturnType<typeof contradictedDiagnostics>,
): string[] {
  const dependsOn = new Set<string>();
  for (const one of contradicted.filter((entry) => entry.kind === 'method' || entry.kind === 'property')) {
    const source = cached === null ? null : sourceOfClass(projectPath, one.declaredIn);
    if (source === null || cached === null) {
      continue;
    }
    for (const name of classesNamedIn(source, cached)) {
      if (name !== one.type) {
        dependsOn.add(name);
      }
    }
  }
  return [...dependsOn];
}
