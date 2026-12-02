/** Choosing the engine and checking the project path and file arguments of a call. */

import { statSync } from 'node:fs';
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
 * Why a run cannot write the movie [param engineArgs] asks for, or null when it asks for none or may.
 *
 * Movie Maker reads every frame back from the renderer, and a headless run has none: Godot 4.7.2 asked
 * for one headless crashed on its first frame, in the dummy renderer's texture lookup. A `.png` path
 * is a sequence, written as the path's name with eight digits for each frame and a `.wav` beside it,
 * so those are what must not already be there. An `.avi` is the one file.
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

/**
 * What to tell a caller who named a resource built into [file] where a file goes. Moving it into
 * a file of its own or a path to the project would both leave it where it was, so the way offered
 * is through what holds it, which takes a path through a property into the resource it holds.
 */
function keptSolutions(file: string): string[] {
  return /\.t?scn$/.test(file)
    ? [
        `Write it through the node holding it, with scene_node set on ${file} and a path through the property, such as "mesh/material/albedo_color". scene_node get names the property that holds it`,
      ]
    : [
        `Write it through the file holding it, with resource_edit modify on ${file} and a path through the property, such as "material/albedo_color". resource_edit read names the property that holds it`,
      ];
}

/** The arguments naming where a file goes rather than one the project holds. */
const DESTINATION_ARGUMENTS: ReadonlySet<string> = new Set(['newPath', 'newScriptPath']);

/**
 * What to tell a caller whose [key] lands outside the project. Pointing projectPath elsewhere
 * cannot help, since the file being moved or copied is in this project.
 */
function destinationSolutions(key: string): string[] {
  return [
    `Give ${key} inside the project, relative to it, such as "scenes/main.tscn" or "res://scenes/main.tscn". The file goes only where the project is, so copy it elsewhere by hand afterwards`,
  ];
}

/**
 * The arguments that name a file inside the project, on every tool that has them. Each is
 * judged before the engine or the editor sees it and handed over as the `res://` path the
 * project knows it by: both read `../outside.tscn` as a file to open and an absolute path as a
 * project file, so the boundary belongs on this side.
 */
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
 * The first resource path in [value] that walks out of the project, at any depth, if there is one.
 *
 * At any depth because a Resource tag inside a dictionary, a list or a keyframe reaches the
 * engine's loader as much as a bare path does. Only a res:// or uid:// path is judged: a node path
 * climbs with `..` as a matter of course ("../Player" is a sibling), and was refused as leaving the
 * project. Anything else given to a property holding a Resource is refused by the addon, which
 * knows which properties those are.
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

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export type Checked<T> = { ok: true; value: T } | { ok: false; response: ToolResponse };

/** The engine a call runs, and what the answer says of it when it is not this server's. */
export type EngineChoice =
  | { ok: true; value: string; version: string; note: string | null }
  | { ok: false; response: ToolResponse };

/** What a run was asked to carry: where its saves go, and any variables of its own. */
export interface RunEnvironment {
  readonly savesIn?: string;
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * The engine for [param projectPath], or the refusal to send when there is none.
 *
 * A project other than this server's own runs the engine its own harness config names, when that
 * names one. A record that is no engine is refused. A second checkout of a game, pinned to an older engine, ran its suites on
 * this server's newer one and printed errors only the newer engine has, with nothing naming it.
 * The note names the engine whenever it is not this server's.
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

/** The engine a run names with godot in place of this server's, judged like any other. */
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

/** The project the call names, checked to be one. */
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

/**
 * The engine's own flags a run is to be handed, or the refusal saying why these cannot be. The
 * schema has already refused a list holding anything but strings.
 */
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
 * The environment a run was asked for: a directory for its `user://`, variables of its own, or
 * neither, which is this server's own environment unchanged.
 *
 * Refused rather than trimmed, in both directions a caller can get it wrong. A relative
 * `savesIn` is a directory relative to wherever this server happens to have been started, which
 * is not a place the caller can point at afterwards. A `GDHARNESS_` variable is this server's
 * contract with the addon, and a run given its own would announce itself where nothing looks.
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

/**
 * Every file argument judged against the project and rewritten as its `res://` path, and a
 * plugin name judged as the directory under addons/ it names.
 */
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

/** The file paths a call carries one level down, in its properties and tile set sources, and its plugin name. */
function containNestedFiles(
  server: GodotServer,
  args: OperationParams,
  projectPath: string,
  contained: OperationParams,
): Checked<OperationParams> {
  // A property whose type is a Resource takes the path of one, so `properties` carries file
  // paths that no argument name announces. Only the engine knows which of them are paths, so
  // what is judged here is the one thing a path can do that a caption cannot: leave the
  // project. The engine refuses anything that is not a res:// or uid:// path once it knows the
  // type, and the two together keep `properties` inside the same boundary as scenePath.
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
  // The textures a tile set is built from are project files like any argument above, one level
  // down, where no argument name announces them: `../../x.png` became `res://../../x.png`.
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

/** The plugin name of a call, judged as the directory under addons/ it names. */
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
