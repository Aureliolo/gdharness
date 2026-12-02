/** Choosing the engine and checking the project path and file arguments of a call. */

import { extname, isAbsolute, join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { GodotLocator } from '../godot-path.js';
import { recordedEnginePath } from '../harnesses.js';
import { ENGINE_ARGS_SPELLING, engineFlagsRefusal, RESERVED_VARIABLE_PREFIX } from '../launch.js';
import { isSameDirectory, keptInside, notAGodotProject, resolveWithinProject } from '../paths.js';
import { isRecord } from '../records.js';
import type { GodotServer } from '../server.js';
import {
  type OperationParams,
  readNonEmptyString,
  readParams,
  readString,
  readStringArray,
} from '../tool-args.js';
import { PATH_SOLUTIONS, writtenFileRefusal } from './refusals.js';

/**
 * Movie Maker reads every frame back from the renderer and a headless run has none: Godot 4.7.2 crashed on
 * the first frame. A `.png` path is a sequence with a `.wav` beside it, so those must not already exist.
 */
export function movieRefusal(
  engineArgs: readonly string[],
  projects: readonly string[],
  headless: boolean,
): string | null {
  const at = engineArgs.indexOf('--write-movie');
  if (at === -1) {
    return null;
  }
  if (headless) {
    return '--write-movie needs a run that draws, and this one is headless: Movie Maker reads every frame back from the renderer, and the engine crashed on the first frame when asked headless. Start the run with headless: false. It is drawn on a desktop of its own and does not show.';
  }
  return writtenFileRefusal(engineArgs[at + 1] ?? '', {
    named: '--write-movie',
    what: 'a movie',
    extensions: ['.avi', '.png'],
    projects,
    writes: (where) => {
      if (extname(where).toLowerCase() !== '.png') {
        return [where];
      }
      const base = where.slice(0, -'.png'.length);
      return [`${base}00000000.png`, `${base}.wav`];
    },
  });
}

/** The way offered is through what holds the resource, since moving it would leave it where it was. */
function keptSolutions(file: string): string[] {
  return /\.t?scn$/.test(file)
    ? [
        `Write it through the node holding it, with scene_node set on ${file} and a path through the property, such as "mesh/material/albedo_color". scene_node get names the property that holds it`,
      ]
    : [
        `Write it through the file holding it, with resource_edit modify on ${file} and a path through the property, such as "material/albedo_color". resource_edit read names the property that holds it`,
      ];
}

const DESTINATION_ARGUMENTS: ReadonlySet<string> = new Set(['newPath', 'newScriptPath']);

/** Pointing projectPath elsewhere cannot help, since the file moved or copied is in this project. */
function destinationSolutions(key: string): string[] {
  return [
    `Give ${key} inside the project, relative to it, such as "scenes/main.tscn" or "res://scenes/main.tscn". The file goes only where the project is, so copy it elsewhere by hand afterwards`,
  ];
}

/** Each is judged before the engine or editor sees it: both read `../outside.tscn` as a file to open. */
const PROJECT_FILE_ARGUMENTS = [
  'scenePath',
  'instancePath',
  'inherits',
  'scriptPath',
  'resourcePath',
  'newPath',
  'newScriptPath',
  'newScenePath',
  'path',
  'script',
];

/**
 * Searched at any depth, since a Resource tag inside a dictionary, list or keyframe reaches the loader too.
 * Only res:// and uid:// paths are judged: a node path such as "../Player" climbs with `..` legitimately.
 */
function escapingPropertyValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return /^(res|uid):\/\//.test(value) && value.split(/[/\\]/).includes('..')
      ? JSON.stringify(value)
      : undefined;
  }
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  for (const item of Object.values(value)) {
    const found = escapingPropertyValue(item);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

export type Checked<T> = { ok: true; value: T } | { ok: false; response: ToolResponse };

export type EngineChoice =
  | { ok: true; value: string; version: string; note: string | null }
  | { ok: false; response: ToolResponse };

export interface RunEnvironment {
  readonly savesIn?: string;
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * A project other than this server's own runs the engine its harness config names. A record that is no
 * engine is refused. The note names the engine whenever it is not this server's.
 */
export async function chosenEngine(server: GodotServer, projectPath?: string): Promise<EngineChoice> {
  const located = await server.locator.find();
  const theirs =
    projectPath === undefined ||
    (server.ownProject !== null && isSameDirectory(projectPath, server.ownProject))
      ? null
      : recordedEnginePath(projectPath);
  if (theirs !== null && !(located.ok && isSameDirectory(theirs, located.path))) {
    const judged = await server.locator.judge(theirs);
    if (!judged.ok) {
      const refusal = GodotLocator.refusal(judged, { config: projectPath ?? theirs });
      return { ok: false, response: server.createErrorResponse(refusal.message, [...refusal.advice]) };
    }
    return {
      ok: true,
      value: judged.path,
      version: judged.version,
      note: `This ran Godot ${judged.version} at ${judged.path}, which the harness config of ${projectPath} names, rather than this server's ${located.ok ? `engine at ${located.path}` : 'GODOT_PATH, which names none'}.`,
    };
  }
  if (!located.ok) {
    const refusal = GodotLocator.refusal(located);
    return { ok: false, response: server.createErrorResponse(refusal.message, [...refusal.advice]) };
  }
  return { ok: true, value: located.path, version: located.version, note: null };
}

export async function otherEngine(server: GodotServer, path: string): Promise<EngineChoice> {
  if (!isAbsolute(path)) {
    return {
      ok: false,
      response: server.createErrorResponse(`godot must be an absolute path, not "${path}".`),
    };
  }
  const judged = await server.locator.judge(path);
  if (!judged.ok) {
    const refusal = GodotLocator.refusal(judged, { argument: 'godot' });
    return { ok: false, response: server.createErrorResponse(refusal.message, [...refusal.advice]) };
  }
  return {
    ok: true,
    value: judged.path,
    version: judged.version,
    note: `This ran Godot ${judged.version} at ${judged.path}, which godot names.`,
  };
}

export function checkedProject(
  server: GodotServer,
  args: OperationParams,
): Checked<{ path: string; file: string }> {
  const path = readNonEmptyString(args, 'projectPath');
  if (path === undefined) {
    return { ok: false, response: server.createErrorResponse('projectPath is required.') };
  }
  const file = join(path, 'project.godot');
  const why = notAGodotProject(path);
  if (why !== null) {
    return {
      ok: false,
      response: server.createErrorResponse(`Not a Godot project: ${path} ${why}.`, [
        'Point projectPath at the directory holding project.godot',
      ]),
    };
  }
  return { ok: true, value: { path, file } };
}

export function engineArguments(
  server: GodotServer,
  args: OperationParams,
  run: { readonly projectPath: string; readonly headless: boolean; readonly judged: boolean },
): Checked<readonly string[]> {
  const given = readStringArray(args, 'engineArgs') ?? [];
  const refusal = engineFlagsRefusal(given, {
    spelling: ENGINE_ARGS_SPELLING,
    judged: run.judged,
    movie: (flags) => movieRefusal(flags, [run.projectPath], run.headless),
  });
  if (refusal !== null) {
    return { ok: false, response: server.createErrorResponse(refusal) };
  }
  return { ok: true, value: given };
}

/**
 * Refused rather than trimmed. A relative `savesIn` depends on where this server was started, and a
 * `GDHARNESS_` variable is this server's contract with the addon.
 */
export function runEnvironment(server: GodotServer, args: OperationParams): Checked<RunEnvironment> {
  const savesIn = readNonEmptyString(args, 'savesIn');
  if (savesIn !== undefined && !isAbsolute(savesIn)) {
    return {
      ok: false,
      response: server.createErrorResponse(`savesIn must be an absolute path, not "${savesIn}".`, [
        'Pass an absolute directory for user://, such as a new temporary directory',
      ]),
    };
  }
  if (args['env'] === undefined) {
    return { ok: true, value: savesIn === undefined ? {} : { savesIn } };
  }
  const given = readParams(args, 'env');
  if (given === undefined) {
    return {
      ok: false,
      response: server.createErrorResponse('env must be a map of names to string values.', [
        'Pass the variables this run needs, such as {"MY_FLAG": "1"}',
      ]),
    };
  }
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(given)) {
    if (typeof value !== 'string') {
      return {
        ok: false,
        response: server.createErrorResponse(`env values must be strings, and ${name} is ${typeof value}.`, [
          'Pass every value as a string, such as {"WORKERS": "4"}',
        ]),
      };
    }
    if (name.toUpperCase().startsWith(RESERVED_VARIABLE_PREFIX)) {
      return {
        ok: false,
        response: server.createErrorResponse(
          `env may not set ${name}: names beginning with ${RESERVED_VARIABLE_PREFIX} are this server's own.`,
          [
            'GDHARNESS_RUNTIME_DIR is where the game announces itself and this server looks for it',
            'Name the directory for user:// with savesIn rather than by moving the environment yourself',
          ],
        ),
      };
    }
    env[name] = value;
  }
  return { ok: true, value: { ...(savesIn === undefined ? {} : { savesIn }), env } };
}

export function containProjectFiles(server: GodotServer, args: OperationParams): Checked<OperationParams> {
  const projectPath = readString(args, 'projectPath');
  if (!projectPath) {
    return { ok: true, value: args };
  }
  const contained: OperationParams = { ...args };
  for (const key of PROJECT_FILE_ARGUMENTS) {
    const value = readNonEmptyString(args, key);
    if (value === undefined) {
      continue;
    }
    const location = resolveWithinProject(projectPath, value, { forTheEngine: true });
    if (!location.ok) {
      const kept = keptInside(value);
      const solutions =
        kept.inner !== undefined
          ? keptSolutions(kept.file)
          : DESTINATION_ARGUMENTS.has(key)
            ? destinationSolutions(key)
            : PATH_SOLUTIONS;
      return { ok: false, response: server.createErrorResponse(location.reason, solutions) };
    }
    contained[key] = `res://${location.relativePath}`;
  }
  return containNestedFiles(server, args, projectPath, contained);
}

function containNestedFiles(
  server: GodotServer,
  args: OperationParams,
  projectPath: string,
  contained: OperationParams,
): Checked<OperationParams> {
  // A Resource-typed property takes a path, so `properties` carries paths no argument name announces. Only
  // the engine knows which are paths, so what is judged here is leaving the project. The engine refuses the
  // rest.
  const escaping = escapingPropertyValue([args['properties'], args['track']]);
  if (escaping !== undefined) {
    return {
      ok: false,
      response: server.createErrorResponse(
        `The property value ${escaping} resolves outside the project directory.`,
        PATH_SOLUTIONS,
      ),
    };
  }
  // Tile set textures are project files one level down, where no argument name announces them.
  const sources = args['sources'];
  if (Array.isArray(sources)) {
    const listed: readonly unknown[] = sources;
    const resolved: unknown[] = [];
    for (const source of listed) {
      const texture = isRecord(source) ? source['texture'] : undefined;
      if (!isRecord(source) || typeof texture !== 'string') {
        resolved.push(source);
        continue;
      }
      const location = resolveWithinProject(projectPath, texture, { forTheEngine: true });
      if (!location.ok) {
        return { ok: false, response: server.createErrorResponse(location.reason, PATH_SOLUTIONS) };
      }
      resolved.push({ ...source, texture: `res://${location.relativePath}` });
    }
    contained['sources'] = resolved;
  }

  return containPluginName(server, args, projectPath, contained);
}

function containPluginName(
  server: GodotServer,
  args: OperationParams,
  projectPath: string,
  contained: OperationParams,
): Checked<OperationParams> {
  const pluginName = readNonEmptyString(args, 'pluginName');
  if (pluginName !== undefined) {
    const plugin = resolveWithinProject(projectPath, `addons/${pluginName}/plugin.cfg`, {
      forTheEngine: true,
    });
    if (!plugin.ok) {
      return {
        ok: false,
        response: server.createErrorResponse(plugin.reason, [
          'Give the plugin directory name as it appears under addons/, such as "my_plugin"',
        ]),
      };
    }
  }
  return { ok: true, value: contained };
}
