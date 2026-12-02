/** Scene and resource writes, through the editor or headless. */

import type { ToolResponse } from '../answer-json.js';
import { declaredButUncached, uncachedClassNote } from '../class-cache.js';
import { editorAddonMissing, editorAddonOfAnotherRelease } from '../editor-open.js';
import { engineExtras, type HeadlessOutcome } from '../headless.js';
import { EDITOR_ANSWERS, EDITOR_CALLS } from '../headless-operations.js';
import { resolveWithinProject } from '../paths.js';
import { linksOut } from '../project-scan.js';
import { resourcePathOf } from '../rename-symbol.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readNonEmptyString, readString } from '../tool-args.js';
import { inTurnFor } from '../write-turns.js';
import { handleViaBridge, noEditorYet } from './bridge-calls.js';
import { editorHasOpen, editorsNotYetConnected } from './editor-connection.js';
import { headlessOperation, headlessOutcomeAnswer } from './headless-ops.js';
import { waitForTheEditorOpenedHere } from './language-servers.js';
import { checkedProject, containProjectFiles } from './project-checks.js';
import { PATH_SOLUTIONS } from './refusals.js';
import { rebuildClassCache } from './reload.js';

const TYPE_ARGUMENTS: Readonly<Record<string, string>> = {
  add_node: 'nodeType',
  create_resource: 'resourceType',
  create_scene: 'rootNodeType',
};

/** Handed the project's links out as `linksOut`, since the addon cannot tell a link from a folder and writes nothing behind one. */
const LINKS_OUT_COMMANDS: ReadonlySet<string> = new Set([
  'delete_node',
  'reparent_node',
  'set_node_properties',
  'save_branch',
  'bake_navigation',
  ...Object.values(EDITOR_CALLS['scene_animation'] ?? {})
    .filter(([, effect]) => effect === 'writes')
    .map(([command]) => command),
]);

const WRITTEN_FILE_ARGUMENTS: readonly string[] = ['scenePath', 'resourcePath', 'newPath', 'newScenePath'];

/** A save to a `newPath` only reads the scene it copies, so that one is judged by `newPath` alone. */
function writtenFilesOf(
  command: string,
  args: OperationParams,
  effect: 'reads' | 'writes',
): readonly string[] {
  if (effect === 'reads') {
    return [];
  }
  return command === 'save_scene' && readNonEmptyString(args, 'newPath') !== undefined
    ? ['newPath']
    : WRITTEN_FILE_ARGUMENTS;
}

/**
 * scene_tree and resource_edit read: through the editor when one serves the project, so the answer
 * says whether it holds unsaved changes, else by a headless engine. An editor this server opened is
 * waited for first. A file behind a link out is handed over as the caller wrote it.
 */
export async function readFromFile(
  server: GodotServer,
  args: OperationParams,
  pathKey: 'scenePath' | 'resourcePath',
  operation: 'read_scene_tree' | 'read_resource' | 'read_animations' | 'read_animation_states',
  paramsFor: (file: string) => OperationParams,
  throughTheEditor: () => Promise<ToolResponse>,
): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const projectPath = project.value.path;
  await waitForTheEditorOpenedHere(server, args, []);
  if (editorHasOpen(server, projectPath)) {
    return server.byTheEditor(await throughTheEditor(), 'reads');
  }
  const where = resolveWithinProject(projectPath, readNonEmptyString(args, pathKey) ?? '', {
    forTheEngine: true,
  });
  if (!where.ok) {
    return server.createErrorResponse(where.reason);
  }
  const file = resourcePathOf(projectPath, where.absolutePath) ?? `res://${where.relativePath}`;
  const outcome = await headlessOperation(server, operation, paramsFor(file), projectPath);
  if (!outcome.ok) {
    return headlessOutcomeAnswer(server, outcome);
  }
  return server.jsonTextResponse({
    ...outcome.payload,
    readBy:
      'a headless engine, since no editor serves this project, so unsaved changes in an editor are not seen',
    ...engineExtras(outcome),
  });
}

/**
 * A scene or resource tool: through the editor when one serves the project, else the addon's tool
 * run by a headless engine, which puts back what scripts change (see headless_check.gd). A write
 * is refused while a running editor has not reached this server, and behind a link out.
 */
export async function viaEditorOrEngine(
  server: GodotServer,
  command: string,
  args: OperationParams,
  askedAs: string,
  effect: 'reads' | 'writes',
): Promise<ToolResponse> {
  const contained = containProjectFiles(server, args);
  if (!contained.ok) {
    return contained.response;
  }
  const project = checkedProject(server, contained.value);
  if (!project.ok) {
    return project.response;
  }
  const projectPath = project.value.path;
  const behindALink = writtenOutThroughALink(
    server,
    projectPath,
    contained.value,
    writtenFilesOf(command, contained.value, effect),
  );
  if (behindALink !== null) {
    return behindALink;
  }
  const asked: OperationParams = LINKS_OUT_COMMANDS.has(command)
    ? { ...contained.value, linksOut: linksOut(projectPath) }
    : contained.value;
  const typeArgument = TYPE_ARGUMENTS[command];
  const typeName = typeArgument === undefined ? '' : (readString(contained.value, typeArgument) ?? '');
  const waited = await waitForTheEditorOpenedHere(server, contained.value, []);
  if (editorHasOpen(server, projectPath)) {
    return await editorToolThroughTheEditor(
      server,
      projectPath,
      { command, askedAs, effect, typeName },
      asked,
    );
  }
  if (effect === 'writes') {
    const refused = waited ?? (await writeRefusedForAnArrivingEditor(server, projectPath, askedAs));
    if (refused !== null) {
      return refused;
    }
  }
  const run = async (): Promise<ToolResponse> =>
    await runEditorToolHeadless(server, projectPath, { command, arguments: asked }, effect, typeName);
  const written =
    readNonEmptyString(contained.value, 'scenePath') ?? readNonEmptyString(contained.value, 'resourcePath');
  const target =
    effect === 'writes' && written !== undefined
      ? resolveWithinProject(projectPath, written, { forTheEngine: true })
      : null;
  return target?.ok === true ? await inTurnFor(projectPath, target.absolutePath, run) : await run();
}

export function writtenOutThroughALink(
  server: GodotServer,
  projectPath: string,
  args: OperationParams,
  names: readonly string[],
): ToolResponse | null {
  for (const name of names) {
    const given = readNonEmptyString(args, name);
    if (given === undefined) {
      continue;
    }
    const location = resolveWithinProject(projectPath, given);
    if (!location.ok && location.link !== undefined) {
      return server.createErrorResponse(location.reason, PATH_SOLUTIONS);
    }
  }
  return null;
}

async function editorToolThroughTheEditor(
  server: GodotServer,
  projectPath: string,
  asking: { command: string; askedAs: string; effect: 'reads' | 'writes'; typeName: string },
  args: OperationParams,
): Promise<ToolResponse> {
  const { command, askedAs, effect, typeName } = asking;
  const answered = await handleViaBridge(server, command, args, askedAs);
  if (answered.isError === true && declaredButUncached(projectPath, typeName) !== null) {
    answered.content.push({ type: 'text', text: uncachedClassNote([typeName]) });
  }
  return server.byTheEditor(answered, effect);
}

/** Only an editor saves a scene as it holds it, so with none the call is refused and says what opens one. */
export async function saveFromTheEditor(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const { op: _op, ...asks } = args;
  const contained = containProjectFiles(server, asks);
  if (!contained.ok) {
    return contained.response;
  }
  const project = checkedProject(server, contained.value);
  if (!project.ok) {
    return project.response;
  }
  const command = EDITOR_ANSWERS['scene_create']?.['save'];
  if (command === undefined) {
    throw new Error('scene_create save has no editor command');
  }
  const behindALink = writtenOutThroughALink(
    server,
    project.value.path,
    contained.value,
    writtenFilesOf(command, contained.value, 'writes'),
  );
  if (behindALink !== null) {
    return behindALink;
  }
  if (!server.godotBridge.isConnected()) {
    const refused = await noEditorYet(server, contained.value, [
      'Leave from out to save the file as it loads, which needs no editor',
    ]);
    if (refused !== null) {
      return refused;
    }
  }
  return await editorToolThroughTheEditor(
    server,
    project.value.path,
    { command, askedAs: 'scene_create save', effect: 'writes', typeName: '' },
    contained.value,
  );
}

async function runEditorToolHeadless(
  server: GodotServer,
  projectPath: string,
  tool: { command: string; arguments: OperationParams },
  effect: 'reads' | 'writes',
  typeName: string,
): Promise<ToolResponse> {
  // A headless engine reads the class cache as it starts, so an uncached declared class is put in first.
  const declaring = declaredButUncached(projectPath, typeName);
  if (declaring !== null) {
    const rebuilt = await rebuildClassCache(server, projectPath);
    if (!rebuilt.ok) {
      return headlessOutcomeAnswer(server, rebuilt);
    }
  }
  const outcome = await headlessOperation(server, 'run_editor_tool', tool, projectPath);
  if (!outcome.ok) {
    return withLaunchBlocker(headlessOutcomeAnswer(server, outcome), projectPath);
  }
  return headlessAnswer(server, outcome, effect, typeName, declaring);
}

async function writeRefusedForAnArrivingEditor(
  server: GodotServer,
  projectPath: string,
  askedAs: string,
): Promise<ToolResponse | null> {
  const arriving = await editorsNotYetConnected(server, projectPath);
  if (arriving === undefined || arriving.length === 0) {
    return null;
  }
  const pids = arriving.map((one) => `pid ${one.pid}`).join(', ');
  return server.createErrorResponse(
    `${askedAs} was not run: an editor of this project is running (${pids}) and has not reached this server, and saving a scene or resource it holds would put back what a write made around it.`,
    [
      'editor_status names it under editorsNotYetConnected and says when it has connected, and the write then goes through it',
      `If it never connects it is not reaching this server: end ${arriving.length === 1 ? 'that pid' : 'those pids'} and ask again`,
    ],
  );
}

/** Told only to open the editor, a caller met a launch refused for the addon with no word of it. */
function withLaunchBlocker(response: ToolResponse, projectPath: string): ToolResponse {
  const advised = response.content.some(
    (part) => part.type === 'text' && part.text.includes('editor_launch'),
  );
  const blocker = advised
    ? (editorAddonMissing(projectPath) ?? editorAddonOfAnotherRelease(projectPath))
    : null;
  if (blocker !== null) {
    response.content.push({
      type: 'text',
      text: `editor_launch opens no editor here yet: ${blocker.why}. ${blocker.remedies.join('. ')}.`,
    });
  }
  return response;
}

function headlessAnswer(
  server: GodotServer,
  outcome: Extract<HeadlessOutcome, { ok: true }>,
  effect: 'reads' | 'writes',
  typeName: string,
  declaring: string | null,
): ToolResponse {
  return server.jsonTextResponse({
    ...outcome.payload,
    ...(declaring === null
      ? {}
      : {
          classCacheRebuilt: `${typeName} is declared in ${declaring} and .godot/global_script_class_cache.cfg did not list it, which is where an engine resolves a class name from, so the cache was rebuilt from the declarations on disk before the write.`,
        }),
    ...(effect === 'reads'
      ? {
          readBy:
            'a headless engine, since no editor serves this project, so unsaved changes in an editor are not seen',
        }
      : { writtenBy: 'a headless engine, since no editor serves this project' }),
    ...engineExtras(outcome),
  });
}
