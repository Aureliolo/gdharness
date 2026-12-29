import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { callSignal } from '../call-signal.js';
import { type CsType, scriptClassOf } from '../csharp.js';
import { type BuildDiagnostic, buildCsharp } from '../csharp-build.js';
import { modifiedCsScript, newCsScript } from '../csharp-edit.js';
import { resolveWithinProject } from '../paths.js';
import { resourcePathOf } from '../resource-paths.js';
import type { GodotServer } from '../server.js';
import {
  type OperationParams,
  readArray,
  readBoolean,
  readNonEmptyString,
  readString,
} from '../tool-args.js';
import { checkedProject, containProjectFiles } from './project-checks.js';
import { PATH_SOLUTIONS } from './refusals.js';
import { writtenOutThroughALink } from './scene-writes.js';
import { missingScript } from './script-targets.js';

const NOT_COMPILED = 'Nothing was compiled: script_diagnostics on the file runs dotnet build.';

export function isCsharp(path: string | undefined): boolean {
  return path?.toLowerCase().endsWith('.cs') === true;
}

interface CsFile {
  readonly projectPath: string;
  readonly resPath: string;
  readonly absolutePath: string;
  readonly fileName: string;
}

function csFile(server: GodotServer, args: OperationParams): CsFile | { refusal: ToolResponse } {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return { refusal: project.response };
  }
  const location = resolveWithinProject(project.value.path, readString(args, 'scriptPath') ?? '');
  if (!location.ok) {
    return { refusal: server.createErrorResponse(location.reason, PATH_SOLUTIONS) };
  }
  return {
    projectPath: project.value.path,
    resPath: `res://${location.relativePath}`,
    absolutePath: location.absolutePath,
    fileName: basename(location.absolutePath, extname(location.absolutePath)),
  };
}

function refusedWrite(server: GodotServer, args: OperationParams, file: CsFile): ToolResponse | null {
  const contained = containProjectFiles(server, args);
  return contained.ok
    ? writtenOutThroughALink(server, file.projectPath, contained.value, ['scriptPath'])
    : contained.response;
}

function absent(server: GodotServer, file: CsFile): ToolResponse | null {
  return existsSync(file.absolutePath)
    ? null
    : missingScript(server, file.projectPath, file.resPath.slice('res://'.length));
}

function shownType(type: CsType): Record<string, unknown> {
  const { body: _body, line: _line, kind: _kind, inner_classes, ...members } = type;
  return {
    ...members,
    inner_classes: inner_classes.map((inner) => ({ line: inner.line, ...shownType(inner) })),
  };
}

export async function handleCsharpInfo(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const file = csFile(server, args);
  if ('refusal' in file) {
    return file.refusal;
  }
  const missing = absent(server, file);
  if (missing !== null) {
    return missing;
  }
  const text = await readFile(file.absolutePath, 'utf8');
  const type = scriptClassOf(text, file.fileName);
  const notes = [
    ...(type?.name === file.fileName
      ? []
      : [`Godot attaches the class named as its file is, and this file declares no class ${file.fileName}.`]),
    ...(readBoolean(args, 'includeInherited') === true
      ? ['includeInherited is not followed for C#: ask script_info on the base class file.']
      : []),
  ];
  const { name, ...members } = type === null ? { name: null } : shownType(type);
  return server.jsonTextResponse({
    script_path: file.resPath,
    language: 'C#',
    class_name: name,
    ...members,
    line_count: text.replace(/\r?\n$/, '').split('\n').length,
    ...(notes.length === 0 ? {} : { note: notes.join(' ') }),
  });
}

function createRefusal(args: OperationParams, file: CsFile): string | null {
  if (readString(args, 'content') !== undefined) {
    return ['template', 'className', 'extends'].some((key) => readNonEmptyString(args, key) !== undefined)
      ? 'content is the whole file, so template, className and extends cannot be given with it.'
      : null;
  }
  const template = readNonEmptyString(args, 'template');
  if (template !== undefined && template !== 'resource') {
    return `C# has the resource template only, not ${template}: pass extends, or the whole file as content.`;
  }
  const named = readNonEmptyString(args, 'className');
  return named === undefined || named === file.fileName
    ? null
    : `Godot attaches the class named as its file is: name the file ${named}.cs, or leave className out.`;
}

function newText(args: OperationParams, file: CsFile): string {
  const template = readNonEmptyString(args, 'template') ?? '';
  const base = readNonEmptyString(args, 'extends') ?? (template === 'resource' ? 'Resource' : 'Node');
  return readString(args, 'content') ?? newCsScript(file.fileName, base, template);
}

export async function handleCreateCsharp(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const file = csFile(server, args);
  if ('refusal' in file) {
    return file.refusal;
  }
  const refused = refusedWrite(server, args, file);
  if (refused !== null) {
    return refused;
  }
  if (existsSync(file.absolutePath)) {
    return server.createErrorResponse(`${file.resPath} already exists: script_edit modify adds to it.`);
  }
  const why = createRefusal(args, file);
  if (why !== null) {
    return server.createErrorResponse(why);
  }
  const text = newText(args, file);
  await mkdir(dirname(file.absolutePath), { recursive: true });
  await writeFile(file.absolutePath, text, { flag: 'wx' });
  const type = scriptClassOf(text, file.fileName);
  return server.jsonTextResponse({
    success: true,
    script_path: file.resPath,
    language: 'C#',
    class_name: type?.name ?? null,
    extends: type?.extends ?? null,
    note: NOT_COMPILED,
  });
}

export async function handleModifyCsharp(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const file = csFile(server, args);
  if ('refusal' in file) {
    return file.refusal;
  }
  const refused = refusedWrite(server, args, file) ?? absent(server, file);
  if (refused !== null) {
    return refused;
  }
  const changes = readArray(args, 'modifications') ?? [];
  const written = modifiedCsScript(await readFile(file.absolutePath, 'utf8'), file.fileName, changes);
  if (!written.ok) {
    return server.createErrorResponse(`Nothing was changed. ${written.reason}`);
  }
  await writeFile(file.absolutePath, written.text);
  return server.jsonTextResponse({
    success: true,
    script_path: file.resPath,
    language: 'C#',
    modifications_applied: changes.length,
    note: NOT_COMPILED,
  });
}

export interface CsharpCheck {
  readonly answers: OperationParams[];
  readonly errorsElsewhere: BuildDiagnostic[];
}

function answerFor(scriptPath: string, resPath: string, built: readonly BuildDiagnostic[]): OperationParams {
  const diagnostics = built
    .filter((one) => one.file?.toLowerCase() === resPath.toLowerCase())
    .map(({ file: _file, ...one }) => one);
  const errors = diagnostics.filter((one) => one.severity === 'error').length;
  return { scriptPath, clean: errors === 0, errors, warnings: diagnostics.length - errors, diagnostics };
}

export function elsewhereNote(errorsElsewhere: readonly BuildDiagnostic[]): string {
  const files = [...new Set(errorsElsewhere.map((one) => one.file ?? 'the project itself'))];
  return `The build fails on errors in ${files.join(', ')}, listed under errorsElsewhere, so nothing was compiled.`;
}

export async function csharpDiagnostics(
  server: GodotServer,
  projectPath: string,
  scripts: readonly string[],
): Promise<CsharpCheck | { refusal: ToolResponse }> {
  const built = await buildCsharp(projectPath, callSignal());
  if (!built.ok) {
    return { refusal: server.createErrorResponse(built.reason, [built.next]) };
  }
  const asked = new Set<string>();
  const answers = scripts.map((scriptPath) => {
    const location = resolveWithinProject(projectPath, scriptPath);
    const resPath = location.ok
      ? (resourcePathOf(projectPath, location.absolutePath) ?? `res://${location.relativePath}`)
      : scriptPath;
    asked.add(resPath.toLowerCase());
    return answerFor(scriptPath, resPath, built.diagnostics);
  });
  // A build that fails elsewhere compiles nothing, so those errors are answered too.
  const errorsElsewhere = built.diagnostics.filter(
    (one) => one.severity === 'error' && !asked.has(one.file?.toLowerCase() ?? ''),
  );
  return { answers, errorsElsewhere };
}
