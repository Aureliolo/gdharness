/** Running one headless engine operation and turning its outcome into an answer. */

import { join } from 'node:path';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { callNotes } from '../call-signal.js';
import { engineExtras, type HeadlessOutcome, runOperation } from '../headless.js';
import { statOf } from '../listed-reads.js';
import type { GodotServer } from '../server.js';
import { DEBUG_MODE } from '../server-version.js';
import type { OperationParams } from '../tool-args.js';
import {
  REFRESH_CLASS_CACHE,
  rebuildStaleClasses,
  untilTheEditorsScanIsWritten,
  withEngineNote,
  withScanWait,
} from './import-scan.js';
import { checkedProject, chosenEngine, containProjectFiles } from './project-checks.js';

/** The state of this job on one server, made the first time it is asked for. */
class HeadlessState {
  /**
   * By project, the rebuild of a class list the engine could not read that failed, with the list
   * file's size and time when it did. It is tried again once the file changes.
   */
  readonly failedListRebuilds = new Map<string, { file: string; failure: string }>();
}

const headlessStateStates = new WeakMap<GodotServer, HeadlessState>();

function headlessState(server: GodotServer): HeadlessState {
  let state = headlessStateStates.get(server);
  if (state === undefined) {
    state = new HeadlessState();
    headlessStateStates.set(server, state);
  }
  return state;
}

/**
 * A tool answered by the operations script: the project checked, the file arguments
 * contained, the engine found, and the script's answer handed on as it is. Whatever the
 * engine said on stderr along the way comes back with it under `engine_messages`.
 */
export async function runHeadless(
  server: GodotServer,
  operation: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  // Before the engine is looked for, so that a path the server will not open is refused as
  // such rather than as a missing Godot.
  const contained = containProjectFiles(server, args);
  if (!contained.ok) {
    return contained.response;
  }
  const { op: _op, projectPath: _projectPath, ...params } = contained.value;
  return headlessOutcomeAnswer(
    server,
    await headlessOperation(server, operation, params, project.value.path),
  );
}

export async function headlessOperation(
  server: GodotServer,
  operation: string,
  params: OperationParams,
  projectPath: string,
): Promise<HeadlessOutcome> {
  const engine = await chosenEngine(server, projectPath);
  if (!engine.ok) {
    // The refusal as built, with its reason and advice, rather than a sentence of its own: this
    // and the uid refresh both used to answer "No Godot executable found" over a GODOT_PATH that
    // was set, and threw away the one answer that named the path.
    return {
      ok: false,
      message: engine.response.content.map((block) => block.text).join(' '),
      messages: [],
    };
  }
  // Every operation boots an engine on the project, and an engine resolves the project's classes
  // from the cache as it starts, so one started while the editor rewrites it fails on correct
  // scripts. A class cache rebuilt here would also be written over by the editor's list.
  const scanned = await untilTheEditorsScanIsWritten(server, projectPath);
  // The engine resolves a class_name from the cache as it starts, so a script written since by
  // anything but script_edit read as a missing base class, and its users' calls as members
  // missing on a Variant, until somebody called project_import refresh_classes.
  const rebuilt =
    operation === REFRESH_CLASS_CACHE
      ? { ok: true as const, listed: [] }
      : await rebuildStaleClasses(server, projectPath);
  if (!rebuilt.ok) {
    return rebuilt.outcome;
  }
  server.logDebug(`Running ${operation} in ${projectPath}: ${JSON.stringify(params)}`);
  const run = (editor: boolean): Promise<HeadlessOutcome> =>
    runOperation(
      {
        godotPath: engine.value,
        script: server.operationsScript,
        debug: DEBUG_MODE,
        ...(editor ? { editor: true } : {}),
      },
      operation,
      params,
      projectPath,
    );
  let outcome = await run(false);
  // The plain engine runs every script of a scene as it instances it, which an editor does for
  // tool scripts only. A write it refused because those scripts changed the scene is run once
  // more by an engine started as the editor, which answers either the write or a refusal worded
  // for a tool script.
  if (operation === 'run_editor_tool' && !outcome.ok && outcome.scriptsChanged === true) {
    outcome = await run(true);
  }
  const told: HeadlessOutcome =
    outcome.ok && rebuilt.listed.length > 0
      ? { ...outcome, payload: { ...outcome.payload, classesRebuiltFirst: rebuilt.listed } }
      : outcome;
  const mended = await withAnUnreadableClassListRebuilt(server, operation, told, projectPath);
  return withScanWait(withEngineNote(mended, engine.note), scanned);
}

/**
 * [param outcome], with the class list rebuilt after it when its engine could not read the list.
 * No reading of the files tells that list apart from a sound one, so only an engine that started
 * on it can, and the operation it ran knew no class_name. The note saying so goes on the answer of
 * the call being answered, whichever fields of this outcome its tool keeps, and on the outcome
 * outside a call.
 */
async function withAnUnreadableClassListRebuilt(
  server: GodotServer,
  operation: string,
  outcome: HeadlessOutcome,
  projectPath: string,
): Promise<HeadlessOutcome> {
  if (operation === REFRESH_CLASS_CACHE || outcome.classListUnreadable !== true) {
    return outcome;
  }
  const failure = await rebuildAnUnreadableClassList(server, projectPath);
  const said =
    "The engine could not read the class list, so this call ran knowing no class_name, and an error naming one of the project's classes comes from that.";
  const classListNote =
    failure === undefined
      ? `${said} The list has been rebuilt from the scripts, so the next call knows them.`
      : `${said} Rebuilding the list failed, and is tried again once the list file changes: ${failure}`;
  const notes = callNotes();
  if (notes !== undefined) {
    notes.classList.add(classListNote);
    return outcome;
  }
  return outcome.ok
    ? { ...outcome, payload: { ...outcome.payload, classListNote } }
    : { ...outcome, message: `${outcome.message} ${classListNote}` };
}

/**
 * The class list of [param projectPath] rebuilt, or why that failed. A rebuild that failed is not
 * run again until the list file changes, so a list no rebuild can write costs one engine rather
 * than one after every operation.
 */
async function rebuildAnUnreadableClassList(
  server: GodotServer,
  projectPath: string,
): Promise<string | undefined> {
  const listFile = join(projectPath, '.godot', 'global_script_class_cache.cfg');
  const fileState = (): string => {
    const stat = statOf(listFile);
    return stat === undefined ? 'none' : `${stat.size} ${stat.mtimeMs}`;
  };
  const failed = headlessState(server).failedListRebuilds.get(projectPath);
  if (failed !== undefined && failed.file === fileState()) {
    return failed.failure;
  }
  const mended = await rebuildStaleClasses(server, projectPath, true);
  if (mended.ok) {
    headlessState(server).failedListRebuilds.delete(projectPath);
    return undefined;
  }
  const failure = mended.outcome.ok ? 'the rebuild gave no reason' : mended.outcome.message;
  headlessState(server).failedListRebuilds.set(projectPath, { file: fileState(), failure });
  return failure;
}

export function headlessOutcomeAnswer(server: GodotServer, outcome: HeadlessOutcome): ToolResponse {
  const extras = engineExtras(outcome);
  if (!outcome.ok) {
    const response = server.createErrorResponse(outcome.message);
    if (Object.keys(extras).length > 0) {
      response.content.push({ type: 'text', text: answerJson(extras) });
    }
    return response;
  }
  return server.jsonTextResponse({ ...outcome.payload, ...extras });
}
