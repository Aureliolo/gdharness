import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { UsageError } from './cli/arguments.js';
import { staleImports } from './import-freshness.js';
import { envValue } from './launch.js';
import { keptInside, realAsFarAsItExists, relativeWithin, resolveWithinProject } from './paths.js';
import { scriptsWithoutUid } from './project-scan.js';
import type { OperationParams } from './tool-args.js';
import { readBoolean, readNonEmptyString } from './tool-args.js';
import { flagValue } from './tool-listing.js';
import type { ToolSpec } from './tools/shared.js';

const READ_ONLY_VARIABLE = 'GDHARNESS_READ_ONLY';
const PROTECT_VARIABLE = 'GDHARNESS_PROTECT';
export const READ_ONLY_FLAG = '--read-only';
export const PROTECT_FLAG = '--protect';
const PAUSED_FILE = join('.godot', 'gdharness', 'paused');

export interface Access {
  readonly readOnly: string | null;
  readonly folders: readonly string[];
  readonly foldersFrom: string;
}

function readOnlySetting(args: readonly string[], variables: NodeJS.ProcessEnv): string | null {
  if (args.includes(READ_ONLY_FLAG)) {
    return READ_ONLY_FLAG;
  }
  const value = (envValue(READ_ONLY_VARIABLE, variables) ?? '').trim().toLowerCase();
  if (value === '' || value === '0' || value === 'false') {
    return null;
  }
  if (value === '1' || value === 'true') {
    return READ_ONLY_VARIABLE;
  }
  throw new UsageError(`${READ_ONLY_VARIABLE} takes 1 or 0, not "${value}".`);
}

export function accessSettings(
  args: readonly string[] = process.argv.slice(2),
  variables: NodeJS.ProcessEnv = process.env,
): Access {
  const flag = flagValue(PROTECT_FLAG, args);
  const foldersFrom = flag === undefined ? PROTECT_VARIABLE : PROTECT_FLAG;
  const folders = (flag ?? envValue(PROTECT_VARIABLE, variables) ?? '')
    .split(',')
    .map((folder) => folder.trim())
    .filter((folder) => folder !== '');
  const outside = folders.find((folder) => /^([a-zA-Z]:|[\\/])|(^|[\\/])\.\.([\\/]|$)/.test(folder));
  if (outside !== undefined) {
    throw new UsageError(
      `${foldersFrom} takes folders of the project with commas between, such as "addons,res://assets/source", not "${outside}".`,
    );
  }
  return { readOnly: readOnlySetting(args, variables), folders, foldersFrom };
}

function isFolder(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}

export function protectedRefusal(
  projectPath: string,
  paths: readonly string[],
  access: Access = accessSettings(),
): string | null {
  for (const folder of access.folders) {
    const kept = realAsFarAsItExists(resolve(projectPath, folder.replace(/^res:\/\//, '')));
    for (const path of paths) {
      const found = resolveWithinProject(projectPath, keptInside(path).file, {
        root: true,
        forTheEngine: true,
      });
      if (!found.ok) {
        continue;
      }
      const real = realAsFarAsItExists(found.absolutePath);
      // A folder that holds a protected one takes it along when it is moved.
      if (relativeWithin(kept, real) !== null || (isFolder(real) && relativeWithin(real, kept) !== null)) {
        const shown = `res://${folder.replace(/^res:\/\//, '')}`;
        return `Nothing was written: res://${found.relativePath} is in ${shown}, which ${access.foldersFrom} keeps this server from writing to. Write outside it, or ask the user to take the folder out of ${access.foldersFrom} where this server is configured and reconnect.`;
      }
    }
  }
  return null;
}

export async function importRefusal(
  projectPath: string,
  forced: readonly string[] = [],
): Promise<string | null> {
  const access = accessSettings();
  if (access.folders.length === 0 || !existsSync(join(projectPath, 'project.godot'))) {
    return null;
  }
  const behind = await staleImports(projectPath);
  const refused = protectedRefusal(
    projectPath,
    [...forced, ...behind.map((one) => one.path), ...scriptsWithoutUid(projectPath)],
    access,
  );
  return refused === null
    ? null
    : `${refused} An import writes beside every file that is behind or has no uid, so none runs while one there is.`;
}

const WRITTEN_ARGUMENTS = [
  'scenePath',
  'scriptPath',
  'resourcePath',
  'newPath',
  'newScriptPath',
  'newScenePath',
  'outputPath',
];

function isRecording(spec: ToolSpec, op: string): boolean {
  return spec.name === 'runtime_input' && op === 'record';
}

// The editor's selection and tabs name files and write none. A replace is checked against the files
// it finds.
function writesNoNamedFile(spec: ToolSpec, op: string, args: OperationParams): boolean {
  if (spec.name === 'editor_launch' || spec.name.startsWith('debug_') || spec.name.startsWith('runtime_')) {
    return true;
  }
  return (
    (spec.name === 'resource_edit' && op === 'replace') ||
    (spec.name === 'scene_node' && op === 'run' && readBoolean(args, 'save') !== true)
  );
}

function writtenBy(spec: ToolSpec, op: string, args: OperationParams): string[] {
  if (isRecording(spec, op)) {
    const file = readNonEmptyString(args, 'file');
    return file === undefined || file.startsWith('user://') ? [] : [file];
  }
  if (writesNoNamedFile(spec, op, args)) {
    return [];
  }
  if (spec.name === 'project_settings') {
    return ['project.godot'];
  }
  if (spec.name === 'project_export' && op !== 'run' && op !== 'deploy') {
    return ['export_presets.cfg'];
  }
  const copies =
    op === 'save_as' ||
    op === 'copy' ||
    (spec.name === 'scene_create' && readNonEmptyString(args, 'newPath') !== undefined);
  const renames = spec.name === 'script_edit' && op === 'rename';
  const names = copies ? ['newPath'] : renames ? ['newScriptPath'] : WRITTEN_ARGUMENTS;
  return names.flatMap((name) => readNonEmptyString(args, name) ?? []);
}

function unplacedRecordRefusal(
  spec: ToolSpec,
  op: string,
  args: OperationParams,
  access: ReturnType<typeof accessSettings>,
): string | null {
  return isRecording(spec, op) && writtenBy(spec, op, args).length > 0
    ? `Nothing was written: pass projectPath with record, so file can be checked against ${access.foldersFrom}, or name a file under user://.`
    : null;
}

// An open editor imports on its own when it starts or scans.
function makesTheEditorImport(spec: ToolSpec, op: string): boolean {
  return (
    spec.name === 'editor_rescan' || (spec.name === 'editor_launch' && (op === 'open' || op === 'restart'))
  );
}

export function onlyReads(project: string): boolean {
  return accessSettings().readOnly !== null || existsSync(join(project, PAUSED_FILE));
}

export async function accessRefusal(
  spec: ToolSpec,
  op: string | null,
  args: OperationParams,
  project: string | null,
): Promise<string | null> {
  const access = accessSettings();
  const effect = op === null ? spec.effect : spec.operations?.[op]?.effect;
  if (effect === 'read') {
    return null;
  }
  const called = op === null ? spec.name : `${spec.name} ${op}`;
  if (access.readOnly !== null) {
    return `${called} changes something, and this server is read-only, as ${access.readOnly} says. Ops that only read, such as project_search, still work. To run this one, ask the user to take ${access.readOnly} out of where this server is configured and reconnect.`;
  }
  if (project !== null && existsSync(join(project, PAUSED_FILE))) {
    return `${called} changes or runs something, and the user paused the agent in the editor. Ops that only read, such as project_search, still work. Ask the user to turn off Pause agent in the gdharness dock.`;
  }
  const projectPath = readNonEmptyString(args, 'projectPath');
  if (access.folders.length === 0 || readBoolean(args, 'preview') === true) {
    return null;
  }
  if (projectPath === undefined) {
    return unplacedRecordRefusal(spec, op ?? '', args, access);
  }
  const refused = protectedRefusal(projectPath, writtenBy(spec, op ?? '', args), access);
  if (refused !== null) {
    return refused;
  }
  return makesTheEditorImport(spec, op ?? '') ? await importRefusal(projectPath) : null;
}
