import { type Dirent, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, parse, resolve } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { parseProjectGodot } from '../resources.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readNonEmptyString } from '../tool-args.js';
import { chosenEngine } from './project-checks.js';

const DEPTH = 5;
const FOLDERS = 5000;

function driveRootRefusal(folder: string): string | null {
  return folder === parse(folder).root
    ? `${folder} is a whole drive: give a folder below it, such as the one your games are in.`
    : null;
}

function entriesOrNone(folder: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
}

function describe(folder: string): Record<string, unknown> {
  const application = parseProjectGodot(readFileSync(join(folder, 'project.godot'), 'utf8'))['application'];
  return {
    path: folder,
    name: application?.['config/name'] ?? null,
    mainScene: application?.['run/main_scene'] ?? null,
  };
}

export function findProjects(server: GodotServer, args: OperationParams): ToolResponse {
  const given = readNonEmptyString(args, 'projectPath') ?? '';
  const folder = resolve(given);
  const refused = driveRootRefusal(folder);
  if (refused !== null) {
    return server.createErrorResponse(refused);
  }
  if (!existsSync(folder)) {
    return server.createErrorResponse(`There is no folder at ${folder}: give one that holds projects.`);
  }
  const projects: Record<string, unknown>[] = [];
  const queue: { folder: string; depth: number }[] = [{ folder, depth: 0 }];
  let searched = 0;
  let truncated = false;
  for (const at of queue) {
    if (searched >= FOLDERS) {
      truncated = true;
      break;
    }
    searched += 1;
    const entries = entriesOrNone(at.folder);
    if (entries.some((entry) => entry.isFile() && entry.name === 'project.godot')) {
      projects.push(describe(at.folder));
      continue;
    }
    const below = entries.filter(
      (entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules',
    );
    if (at.depth >= DEPTH) {
      truncated ||= below.length > 0;
      continue;
    }
    for (const entry of below) {
      queue.push({ folder: join(at.folder, entry.name), depth: at.depth + 1 });
    }
  }
  return server.jsonTextResponse({
    projects,
    foldersSearched: searched,
    ...(truncated
      ? {
          truncated,
          note: `The search stops ${DEPTH} folders down and after ${FOLDERS} folders: name a folder nearer the projects.`,
        }
      : {}),
  });
}

export async function createProject(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const given = readNonEmptyString(args, 'projectPath') ?? '';
  const folder = resolve(given);
  const refused = driveRootRefusal(folder);
  if (refused !== null) {
    return server.createErrorResponse(refused);
  }
  const file = join(folder, 'project.godot');
  if (existsSync(file)) {
    return server.createErrorResponse(
      `${folder} already holds a project.godot, so nothing was written. project_settings set changes it.`,
    );
  }
  const engine = await chosenEngine(server, folder);
  if (!engine.ok) {
    return engine.response;
  }
  const name = readNonEmptyString(args, 'name') ?? parse(folder).base;
  const feature = /^\d+\.\d+/.exec(engine.version)?.[0];
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    file,
    [
      'config_version=5',
      '',
      '[application]',
      '',
      `config/name=${JSON.stringify(name)}`,
      ...(feature === undefined ? [] : [`config/features=PackedStringArray("${feature}")`]),
      '',
    ].join('\n'),
  );
  const created = ['project.godot'];
  const ignore = join(folder, '.gitignore');
  if (!existsSync(ignore)) {
    writeFileSync(ignore, '.godot/\n');
    created.push('.gitignore');
  }
  return server.jsonTextResponse({ path: folder, name, godotVersion: engine.version, created });
}
