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
import { editorsNotYetConnected } from './editor-launch.js';
import { headlessOperation, headlessOutcomeAnswer } from './headless-ops.js';
import { waitForTheEditorOpenedHere } from './language-servers.js';
import { checkedProject, containProjectFiles } from './project-checks.js';
import { PATH_SOLUTIONS } from './refusals.js';
import { rebuildClassCache } from './reload.js';
import { editorHasOpen } from './settings-write.js';

/**
 * The argument naming the class each editor tool makes, which may be a class_name a project script
 * declares.
 */
const TYPE_ARGUMENTS: Readonly<Record<string, string>> = {
  add_node: 'nodeType',
  create_resource: 'resourceType',
  create_scene: 'rootNodeType',
};

/**
 * The editor commands that follow a node into the scenes naming it, or save a file the scene keeps
 * beside it, which are handed the project's links out as `linksOut`. The addon cannot tell a link
 * from a folder, and writes nothing behind one.
 */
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

/** The arguments of a writing call that name a file it writes, apart from the ones it only reads. */
const WRITTEN_FILE_ARGUMENTS: readonly string[] = ['scenePath', 'resourcePath', 'newPath', 'newScenePath'];

/**
 * The arguments of [param command] that name a file it writes, none for a call that [param effect]
 * says only reads. A save to a `newPath` only reads the scene it copies, so that one is judged by
 * `newPath` alone.
 */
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
 * scene_tree and resource_edit read, which only read a file: through the editor serving the
 * project when there is one, so the answer says whether it holds unsaved changes, and otherwise by
 * a headless engine running the editor's own read on the file.
 *
 * An editor this server opened is waited for first, since one importing the project as it starts
 * is no engine to boot a second beside. One that never connects leaves the file to read all the
 * same.
 *
 * A file inside the project is handed to the engine in the disk's spelling, and one behind a link
 * out as the caller wrote it, so it is read where the link leads.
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
  // The engine opens a file inside the project by the spelling the disk holds, and what lies behind
  // a link out has no place in the project, so it is handed over as written.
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
 * A scene or resource tool: through the editor when one serves the project, and otherwise the
 * editor addon's own tool run by a headless engine, which answers in the same shape. The engine
 * runs every script, as the editor does not, so the tools put back what scripts change there
 * (see headless_check.gd) and refuse what they cannot put back.
 *
 * An editor of the project that is running and has not reached this server holds its own copy of
 * any scene it has open, and a save there would put back what the engine wrote, so a write is
 * refused until that editor connects.
 *
 * A write to a file that leads out of the project through a link is refused before either is
 * asked, since the call describes what is written.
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

/**
 * The refusal of a write to a file that leads out of the project through a link, or null. Each of
 * [param names] that [param args] gives is judged by where its file really is, and the first
 * refused is answered. A file that is not there yet is judged by the folder it would land in.
 */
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

/** An editor tool asked of the editor serving the project, with the note a class missing from the cache calls for. */
async function editorToolThroughTheEditor(
  server: GodotServer,
  projectPath: string,
  asking: { command: string; askedAs: string; effect: 'reads' | 'writes'; typeName: string },
  args: OperationParams,
): Promise<ToolResponse> {
  const { command, askedAs, effect, typeName } = asking;
  const answered = await handleViaBridge(server, command, args, askedAs);
  // The editor's class list is the one its last scan wrote to the cache, so the cache lacking a
  // class a script declares is why the editor called it no class at all.
  if (answered.isError === true && declaredButUncached(projectPath, typeName) !== null) {
    answered.content.push({ type: 'text', text: uncachedClassNote([typeName]) });
  }
  return server.byTheEditor(answered, effect);
}

/**
 * A scene saved as the editor holds it, which only an editor can do: its @tool scripts and layout
 * are in the file only when the editor made them. Never handed to a headless engine, whose save
 * would be the file's, so with no editor the call is refused and says what opens one.
 */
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

/** An editor tool run by a headless engine, after the class cache holds the class [param typeName] declares. */
async function runEditorToolHeadless(
  server: GodotServer,
  projectPath: string,
  tool: { command: string; arguments: OperationParams },
  effect: 'reads' | 'writes',
  typeName: string,
): Promise<ToolResponse> {
  // A headless engine reads the class cache as it starts, so a class a script declares and the
  // cache lacks is put in it first, the way editor_run start does before a game.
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

/** The refusal of a write while an editor of the project is running and has not reached this server, or null. */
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

/**
 * A headless refusal advising editor_launch, with what editor_launch would refuse on first. Told
 * only to open the editor, a caller met a launch refused for the addon and no word of it before.
 */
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

/** What a headless engine's run of an editor tool answers, with how it was read or written. */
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
