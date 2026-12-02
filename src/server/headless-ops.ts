/** Running one headless engine operation and turning its outcome into an answer. */

import { join } from 'node:path';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { callNotes } from '../call-signal.js';
import { staleClassNames } from '../class-cache.js';
import { engineExtras, type HeadlessOutcome, runOperation } from '../headless.js';
import { statOf } from '../listed-reads.js';
import type { GodotServer } from '../server.js';
import { DEBUG_MODE } from '../server-version.js';
import type { OperationParams } from '../tool-args.js';
import { checkedProject, chosenEngine, containProjectFiles } from './project-checks.js';
import { untilTheEditorsScanIsWritten, withEngineNote, withScanWait } from './scan-wait.js';

export class HeadlessState {
  /** Tried again once the list file changes. */
  readonly failedListRebuilds = new Map<string, { file: string; failure: string }>();
}

/** The engine's stderr comes back under `engine_messages`. */
export async function runHeadless(
  server: GodotServer,
  operation: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  // Before the engine is looked for, so a path the server will not open is not reported as a missing Godot.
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
    // The refusal as built, since it names the path and its advice.
    return {
      ok: false,
      message: engine.response.content.map((block) => block.text).join(' '),
      messages: [],
    };
  }
  // An engine resolves classes from the cache as it starts, so one started while the editor rewrites it
  // fails on correct scripts.
  const scanned = await untilTheEditorsScanIsWritten(server, projectPath);
  // A class_name written by anything but script_edit reads as a missing base class until the cache is rebuilt.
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
  // The plain engine runs every script of a scene, an editor only tool scripts. A write refused for that
  // is run once more by an engine started as the editor.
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
 * No reading of the files tells an unreadable list from a sound one, so only an engine that started on it can.
 * The note goes on the answer of the call being answered.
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

/** A failed rebuild is not run again until the list file changes, so one list costs one engine. */
async function rebuildAnUnreadableClassList(
  server: GodotServer,
  projectPath: string,
): Promise<string | undefined> {
  const listFile = join(projectPath, '.godot', 'global_script_class_cache.cfg');
  const fileState = (): string => {
    const stat = statOf(listFile);
    return stat === undefined ? 'none' : `${stat.size} ${stat.mtimeMs}`;
  };
  const failed = server.headless.failedListRebuilds.get(projectPath);
  if (failed !== undefined && failed.file === fileState()) {
    return failed.failure;
  }
  const mended = await rebuildStaleClasses(server, projectPath, true);
  if (mended.ok) {
    server.headless.failedListRebuilds.delete(projectPath);
    return undefined;
  }
  const failure = mended.outcome.ok ? 'the rebuild gave no reason' : mended.outcome.message;
  server.headless.failedListRebuilds.set(projectPath, { file: fileState(), failure });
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

export const REFRESH_CLASS_CACHE = 'refresh_class_cache';

export type ClassRebuild = { ok: true; listed: string[] } | { ok: false; outcome: HeadlessOutcome };

/**
 * A rebuild leaves some classes out, such as a script extending itself, and those are not rebuilt for
 * again until the set changes. [param unreadable] rebuilds whatever the files say.
 */
export async function rebuildStaleClasses(
  server: GodotServer,
  projectPath: string,
  unreadable = false,
): Promise<ClassRebuild> {
  // Calls sent together find the same classes missing, so they share one rebuild.
  const running = server.classCache.classRebuilds.get(projectPath);
  if (running !== undefined) {
    const joined = await running;
    if (!joined.ok) {
      return joined;
    }
    const after = await rebuildStaleClasses(server, projectPath);
    return after.ok ? { ok: true, listed: [...joined.listed, ...after.listed] } : after;
  }
  const rebuild = rebuildStaleClassesNow(server, projectPath, unreadable).finally(() => {
    server.classCache.classRebuilds.delete(projectPath);
  });
  server.classCache.classRebuilds.set(projectPath, rebuild);
  return await rebuild;
}

async function rebuildStaleClassesNow(
  server: GodotServer,
  projectPath: string,
  unreadable: boolean,
): Promise<ClassRebuild> {
  const stale = staleClassNames(projectPath);
  if (
    !unreadable &&
    (stale.length === 0 || stale.join('\n') === server.classCache.unlistedClasses.get(projectPath))
  ) {
    return { ok: true, listed: [] };
  }
  const outcome = await headlessOperation(server, REFRESH_CLASS_CACHE, {}, projectPath);
  if (!outcome.ok) {
    return { ok: false, outcome };
  }
  const left = staleClassNames(projectPath);
  if (left.length === 0) {
    server.classCache.unlistedClasses.delete(projectPath);
  } else {
    server.classCache.unlistedClasses.set(projectPath, left.join('\n'));
  }
  return { ok: true, listed: stale.filter((name) => !left.includes(name)) };
}
