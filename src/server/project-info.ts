/** The project_info sections and the project search. */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { classesWithAddonsCounted, uncachedFor, uncachedForTheEngineNote } from '../class-cache.js';
import { dictionary } from '../dictionary.js';
import { errorMessage } from '../errors.js';
import { engineExtras, type HeadlessOutcome } from '../headless.js';
import { resolveWithinProject } from '../paths.js';
import { projectFiles, projectStructure, searchProject } from '../project-scan.js';
import { parseProjectGodot } from '../resources.js';
import type { GodotServer } from '../server.js';
import {
  asParams,
  type OperationParams,
  readArray,
  readBoolean,
  readNonEmptyString,
  readPositiveNumber,
  readString,
  readStringArray,
} from '../tool-args.js';
import type { ProjectInfoSection } from '../tool-definitions.js';
import { headlessOperation } from './headless-ops.js';
import { nonEmpty } from './notes.js';
import { checkedProject, chosenEngine, type EngineChoice } from './project-checks.js';
import { isDirectory } from './refusals.js';
import { compileScripts } from './script-diagnostics.js';

interface Section {
  operation: string;
  params: (args: OperationParams, detailed: boolean) => OperationParams;
}

/** `satisfies` against the schema's list keeps the two agreeing: a section in one and not the other is unreachable or refused. */
const PROJECT_INFO_SECTIONS: Readonly<Record<string, Section>> = dictionary<Section>({
  autoloads: { operation: 'list_autoloads', params: () => ({}) },
  classes: { operation: 'list_script_classes', params: () => ({}) },
  input_actions: { operation: 'list_input_actions', params: () => ({}) },
  plugins: { operation: 'list_plugins', params: () => ({}) },
  export_presets: { operation: 'list_export_presets', params: () => ({}) },
  audio_buses: { operation: 'get_audio_buses', params: () => ({}) },
  health: { operation: 'get_project_health', params: () => ({}) },
  validation: {
    operation: 'validate_project',
    params: (args, detailed) => ({ preset: readString(args, 'preset') ?? '', includeSuggestions: detailed }),
  },
} satisfies Record<ProjectInfoSection, Section>);

function classesSectionOf(
  args: OperationParams,
  payload: Record<string, unknown>,
  extras: Record<string, unknown>,
): Record<string, unknown> | string {
  const declared: unknown[] = Array.isArray(payload['classes']) ? payload['classes'] : [];
  const asked = readStringArray(args, 'addonClasses') ?? [];
  const addons = Object.keys(classesWithAddonsCounted(declared, new Set()).inAddons).toSorted();
  const unknownAddons = asked.filter((addon) => !addons.includes(addon));
  if (unknownAddons.length > 0) {
    return `addonClasses names ${unknownAddons.join(', ')}, and no folder of that name under res://addons declares a class. ${addons.length === 0 ? 'No addon declares one.' : `The addons declaring classes are ${addons.join(', ')}.`}`;
  }
  const counted = classesWithAddonsCounted(declared, new Set(asked));
  return {
    ...payload,
    classes: counted.classes,
    ...(Object.keys(counted.inAddons).length > 0 ? { inAddons: counted.inAddons } : {}),
    ...extras,
  };
}

function nothingToSearchAt(projectPath: string, relativePath: string): string {
  // The folders inside the deepest part of the path that is a folder, so a typo names something near it.
  const parts = relativePath.split('/').filter((part) => part !== '');
  let kept = parts.length - 1;
  while (kept > 0 && !isDirectory(join(projectPath, ...parts.slice(0, kept)))) {
    kept -= 1;
  }
  const within = parts.slice(0, kept).join('/');
  const folders = readdirSync(join(projectPath, within), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .toSorted();
  const listed = within === '' ? "The project's folders are" : `The folders in res://${within}/ are`;
  return `There is nothing at res://${relativePath} to search.${folders.length === 0 ? '' : ` ${listed} ${folders.join(', ')}.`}`;
}

function sectionParamsOf(
  params: OperationParams,
  compiled: OperationParams | undefined,
  section: string,
): OperationParams {
  return {
    ...params,
    ...(compiled !== undefined && (section === 'health' || section === 'validation') ? { compiled } : {}),
  };
}

/** A section that fails says so without hiding the rest. */
export async function handleProjectInfo(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const include = readStringArray(args, 'include') ?? [];
  // Read by the validation section alone, so without it they would change nothing.
  const forValidation = ['preset', 'detail'].filter((name) => args[name] !== undefined);
  if (forValidation.length > 0 && !include.includes('validation')) {
    return server.createErrorResponse(
      `${forValidation.join(' and ')} ${forValidation.length === 1 ? 'is' : 'are'} read only by the validation section, which this call does not include: add "validation" to include, or leave ${forValidation.length === 1 ? 'it' : 'them'} out.`,
    );
  }
  if (args['addonClasses'] !== undefined && !include.includes('classes')) {
    return server.createErrorResponse(
      'addonClasses is read only by the classes section, which this call does not include: add "classes" to include, or leave it out.',
    );
  }
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const engine = await chosenEngine(server, project.value.path);
  if (!engine.ok) {
    return engine.response;
  }

  return await projectInfoOf(server, args, include, project, engine);
}

async function projectInfoOf(
  server: GodotServer,
  args: OperationParams,
  include: readonly string[],
  project: { readonly value: { readonly path: string; readonly file: string } },
  engine: Extract<EngineChoice, { ok: true }>,
): Promise<ToolResponse> {
  const application = parseProjectGodot(readFileSync(project.value.file, 'utf8'))['application'] ?? {};
  const name = application['config/name'];
  const mainScene = application['run/main_scene'];
  const info: Record<string, unknown> = {
    name: typeof name === 'string' && name !== '' ? name : basename(project.value.path),
    path: project.value.path,
    mainScene: typeof mainScene === 'string' && mainScene !== '' ? mainScene : null,
    godotVersion: engine.version,
    engineNote: engine.note ?? undefined,
    structure: projectStructure(project.value.path),
  };
  return await projectInfoSections(server, args, include, project, info);
}

async function projectInfoSections(
  server: GodotServer,
  args: OperationParams,
  include: readonly string[],
  project: { readonly value: { readonly path: string } },
  info: Record<string, unknown>,
): Promise<ToolResponse> {
  const sectionExtras = (outcome: HeadlessOutcome): Record<string, unknown> => {
    const { engineNote: _named, ...rest } = outcome;
    return engineExtras(rest);
  };

  const detailed = args['detail'] === 'full';
  // Both sections judge the scripts, and an engine stops reading at the first script that fails, so
  // they are compiled once for both.
  const compiledScripts =
    include.includes('health') || include.includes('validation')
      ? await compiledForProjectInfo(server, project.value.path)
      : undefined;
  for (const section of include) {
    const spec = PROJECT_INFO_SECTIONS[section];
    if (spec === undefined) {
      continue;
    }
    const params = sectionParamsOf(spec.params(args, detailed), compiledScripts, section);
    const outcome = await headlessOperation(server, spec.operation, params, project.value.path);
    if (section === 'classes' && outcome.ok && Array.isArray(outcome.payload['classes'])) {
      const classes = classesSectionOf(args, outcome.payload, sectionExtras(outcome));
      if (typeof classes === 'string') {
        return server.createErrorResponse(classes);
      }
      info[section] = classes;
      continue;
    }
    info[section] = outcome.ok
      ? { ...outcome.payload, ...sectionExtras(outcome) }
      : { error: outcome.message, ...sectionExtras(outcome) };
  }
  return server.jsonTextResponse(info);
}

async function compiledForProjectInfo(server: GodotServer, projectPath: string): Promise<OperationParams> {
  const scripts = projectFiles(projectPath, ['.gd']).map((script) => `res://${script}`);
  if (scripts.length === 0) {
    return { checked: 0, failures: [] };
  }
  const checked = await compileScripts(server, projectPath, scripts);
  if (!checked.ok) {
    return { not_checked: `no headless engine could compile the scripts: ${checked.message}` };
  }
  const failures = checked.payload.scripts.map(asParams);
  const uncached = uncachedFor(
    projectPath,
    failures.map((failure) =>
      (readArray(failure, 'errors') ?? []).map((entry) => String(asParams(entry)['message'])),
    ),
  );
  return {
    checked: checked.payload.checked.length,
    ...nonEmpty({ classesRebuiltFirst: checked.classesRebuiltFirst }),
    failures: failures.map((failure, at) => {
      const types = uncached[at] ?? [];
      return types.length === 0
        ? failure
        : { ...failure, note: uncachedForTheEngineNote(projectPath, types) };
    }),
  };
}

function fileTypes(args: OperationParams): { fileTypes?: readonly string[] } {
  const extensions = readStringArray(args, 'fileTypes');
  return extensions === undefined ? {} : { fileTypes: extensions };
}

export function handleSearchProject(server: GodotServer, args: OperationParams): ToolResponse {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  // Each line is searched on its own, so a query spanning two could never match.
  if (/[\r\n]/.test(readString(args, 'query') ?? '')) {
    return server.createErrorResponse(
      'query holds a line break, and project_search matches one line at a time: search for one of its lines.',
    );
  }
  const given = readNonEmptyString(args, 'path');
  const place = given === undefined ? null : resolveWithinProject(project.value.path, given, { root: true });
  if (place !== null && !place.ok) {
    return server.createErrorResponse(place.reason);
  }
  if (place !== null && !existsSync(place.absolutePath)) {
    return server.createErrorResponse(nothingToSearchAt(project.value.path, place.relativePath));
  }
  return runProjectSearch(server, args, project.value.path, place);
}

function runProjectSearch(
  server: GodotServer,
  args: OperationParams,
  projectPath: string,
  place: { readonly absolutePath: string } | null,
): ToolResponse {
  try {
    return server.jsonTextResponse(
      searchProject(projectPath, {
        query: readString(args, 'query') ?? '',
        ...fileTypes(args),
        ...(place === null ? {} : { within: place.absolutePath }),
        regex: readBoolean(args, 'regex') ?? false,
        caseSensitive: readBoolean(args, 'caseSensitive') ?? false,
        maxResults: readPositiveNumber(args, 'maxResults') ?? 100,
      }),
    );
  } catch (error) {
    return server.createErrorResponse(`Search failed: ${errorMessage(error)}`);
  }
}
