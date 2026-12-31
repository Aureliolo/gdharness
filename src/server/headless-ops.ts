import { join } from 'node:path';
import { answerJson, type ToolResponse } from '../answer-json.js';
import { callNotes } from '../call-signal.js';
import { staleClassNames } from '../class-cache.js';
import type { LogEntry } from '../game-log.js';
import { engineExtras, type HeadlessOutcome, runOperation } from '../headless.js';
import { statOf } from '../listed-reads.js';
import type { GodotServer } from '../server.js';
import { DEBUG_MODE } from '../server-version.js';
import type { OperationParams } from '../tool-args.js';
import { checkedProject, chosenEngine, containProjectFiles } from './project-checks.js';
import { untilTheEditorsScanIsWritten, withEngineNote, withScanWait } from './scan-wait.js';

export class HeadlessState {
  readonly failedListRebuilds = new Map<string, { file: string; failure: string }>();
}

export async function runHeadless(
  server: GodotServer,
  operation: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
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
    return {
      ok: false,
      message: engine.response.content.map((block) => block.text).join(' '),
      messages: [],
    };
  }
  const scanned = await untilTheEditorsScanIsWritten(server, projectPath);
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
  if (mended.outcome.ok || mended.outcome.slotRefused !== true) {
    server.headless.failedListRebuilds.set(projectPath, { file: fileState(), failure });
  }
  return failure;
}

// A scene that cannot make its C# scripts says so once per try, each from another stack of ours.
export function saidOnce(messages: readonly LogEntry[]): readonly LogEntry[] {
  const first = new Map<string, LogEntry & { times?: number }>();
  for (const entry of messages) {
    const key = JSON.stringify([entry.severity, entry.text, entry.detail[0]]);
    const seen = first.get(key);
    first.set(key, seen === undefined ? entry : { ...seen, times: (seen.times ?? 1) + 1 });
  }
  return [...first.values()];
}

export function headlessOutcomeAnswer(server: GodotServer, outcome: HeadlessOutcome): ToolResponse {
  const extras = engineExtras(outcome.ok ? outcome : { ...outcome, messages: saidOnce(outcome.messages) });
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

export async function rebuildStaleClasses(
  server: GodotServer,
  projectPath: string,
  unreadable = false,
): Promise<ClassRebuild> {
  const running = server.classCache.classRebuilds.get(projectPath);
  if (running !== undefined) {
    const joined = await running;
    if (!joined.ok) {
      if (!joined.outcome.ok && joined.outcome.slotRefused === true) {
        return await rebuildStaleClasses(server, projectPath);
      }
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
