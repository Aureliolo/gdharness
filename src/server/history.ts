import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { errorMessage } from '../errors.js';
import {
  blobPath,
  type Change,
  type ChangedFile,
  changeIn,
  changesIn,
  diffLines,
  type Held,
  hashOf,
  historyOf,
  keepChange,
  snapshotOf,
} from '../history.js';
import { resolveWithinProject } from '../paths.js';
import { reloadableInTheEditor } from '../scene-text.js';
import type { GodotServer } from '../server.js';
import { type OperationParams, readBoolean, readNonEmptyString, readString } from '../tool-args.js';
import { toolSpec } from '../tool-definitions.js';
import { editorHasOpen, settingKeysOf } from './editor-connection.js';
import { waitForTheEditorOpenedHere } from './language-servers.js';
import {
  noteOfASettling,
  settleMoveInEditor,
  settleRenameInEditor,
  settleRenameOnDisk,
} from './move-file.js';
import { checkedProject } from './project-checks.js';
import { editorTakes } from './settings-write.js';

const RECORDED_TOOLS = new Set([
  'project_settings',
  'project_import',
  'project_export',
  'scene_create',
  'scene_node',
  'scene_signal',
  'scene_animation',
  'resource_edit',
  'script_edit',
]);
// These write the engine's cache, or build output, and nothing the user wrote.
const NOT_RECORDED = new Set([
  'project_settings create_project',
  'project_import reimport',
  'project_import refresh_uids',
  'project_import refresh_classes',
  'project_export run',
]);
const PATH_ARGUMENTS = [
  'resourcePath',
  'newPath',
  'scenePath',
  'scriptPath',
  'newScenePath',
  'newScriptPath',
];
const TARGET_ARGUMENTS = [
  'nodePath',
  'nodeName',
  'sourceNodePath',
  'playerNodePath',
  'setting',
  'name',
  'symbol',
];
const CLASS_NAME = /^[ \t]*(?:@\w+(?:\([^)\n]*\))?[ \t]+)*class_name[ \t]+(\w+)/m;
const SHOWN_CHANGES = 50;
const SHOWN_DIFF_LINES = 200;

interface Recording {
  open: number;
  readonly before: Map<string, Held>;
  readonly named: Set<string>;
  readonly calls: string[];
}

const recordings = new Map<string, Recording>();

function callName(tool: string, op: string, args: OperationParams): string {
  const said = (names: readonly string[]): string | undefined =>
    names.map((name) => readNonEmptyString(args, name)).find((value) => value !== undefined);
  return [tool, op, said(TARGET_ARGUMENTS), said(PATH_ARGUMENTS)]
    .filter((part) => part !== undefined && part !== '')
    .join(' ');
}

function recordedProject(tool: string, op: string, args: OperationParams): string | null {
  const projectPath = readString(args, 'projectPath');
  if (
    !RECORDED_TOOLS.has(tool) ||
    NOT_RECORDED.has(`${tool} ${op}`) ||
    toolSpec(tool)?.operations?.[op]?.effect === 'read' ||
    projectPath === undefined ||
    !existsSync(join(projectPath, 'project.godot'))
  ) {
    return null;
  }
  return projectPath;
}

/** Calls that overlap on one project are kept as one change, since their writes cannot be told apart. */
function begin(projectPath: string, call: string, named: readonly string[]): Recording {
  const key = historyOf(projectPath);
  const fresh: Recording = { open: 0, before: new Map(), named: new Set(), calls: [] };
  const recording = recordings.get(key) ?? fresh;
  recordings.set(key, recording);
  for (const name of named) {
    recording.named.add(name);
  }
  for (const [path, held] of snapshotOf(projectPath, recording.named)) {
    if (recording.open === 0 || !recording.before.has(path)) {
      recording.before.set(path, held);
    }
  }
  recording.open += 1;
  recording.calls.push(call);
  return recording;
}

function end(projectPath: string, recording: Recording): Change | null {
  recording.open -= 1;
  if (recording.open > 0) {
    return null;
  }
  recordings.delete(historyOf(projectPath));
  const after = snapshotOf(projectPath, recording.named);
  const made = {
    call: recording.calls.join(', '),
    sidecarsAlone: recording.calls.some((call) => call.startsWith('project_import ')),
  };
  return keepChange(projectPath, made, recording.before, after);
}

async function offerUndo(server: GodotServer, projectPath: string, change: Change): Promise<void> {
  if (!editorHasOpen(server, projectPath)) {
    return;
  }
  const history = historyOf(projectPath);
  const kept = (hash: string | null): string => (hash === null ? '' : blobPath(history, hash));
  await server.godotBridge.invokeTool('record_undo', {
    name: `gdharness: ${change.call}`,
    files: change.files.map((file) => ({
      path: file.path,
      before: kept(file.before),
      after: kept(file.after),
    })),
  });
}

export async function recorded(
  server: GodotServer,
  tool: string,
  op: string,
  args: OperationParams,
  run: () => Promise<ToolResponse>,
): Promise<ToolResponse> {
  const projectPath = recordedProject(tool, op, args);
  if (projectPath === null) {
    return await run();
  }
  const named = PATH_ARGUMENTS.flatMap((name) => readNonEmptyString(args, name) ?? []);
  let recording: Recording | null = null;
  try {
    recording = begin(projectPath, callName(tool, op, args), named);
  } catch (error) {
    console.error(`[SERVER] No history kept of ${tool} ${op}: ${errorMessage(error)}`);
  }
  try {
    return await run();
  } finally {
    if (recording !== null) {
      try {
        const change = end(projectPath, recording);
        if (change !== null) {
          await offerUndo(server, projectPath, change);
        }
      } catch (error) {
        console.error(`[SERVER] No history kept of ${tool} ${op}: ${errorMessage(error)}`);
      }
    }
  }
}

function currentBytes(projectPath: string, path: string): Buffer | null {
  try {
    return readFileSync(join(projectPath, path.slice('res://'.length)));
  } catch {
    return null;
  }
}

function filterOf(projectPath: string, args: OperationParams): ((path: string) => boolean) | string {
  const named = readNonEmptyString(args, 'resourcePath');
  if (named === undefined || /^(res:\/\/|\.)$/.test(named)) {
    return () => true;
  }
  const found = resolveWithinProject(projectPath, named);
  if (!found.ok) {
    return found.reason;
  }
  const path = `res://${found.relativePath}`;
  return (one) => one === path || one.startsWith(`${path}/`);
}

function kindOf(file: ChangedFile): string {
  if (file.before === null) {
    return 'added';
  }
  return file.after === null ? 'removed' : 'changed';
}

function textOf(bytes: Buffer | null): string | null {
  return bytes === null ? '' : bytes.includes(0) ? null : bytes.toString('utf8');
}

function comparedFile(projectPath: string, history: string, file: ChangedFile): Record<string, unknown> {
  const now = currentBytes(projectPath, file.path);
  const hash = now === null ? null : hashOf(now);
  const said = {
    path: file.path,
    change: kindOf(file),
    changedSince: hash !== file.after,
    ...(hash === file.before ? { asBefore: true } : {}),
  };
  const was = textOf(file.before === null ? null : readFileSync(blobPath(history, file.before)));
  const is = textOf(now);
  if (was === null || is === null) {
    return { ...said, binary: true };
  }
  const lines = diffLines(was, is);
  return {
    ...said,
    diff: lines.slice(0, SHOWN_DIFF_LINES),
    ...(lines.length > SHOWN_DIFF_LINES ? { diffLinesLeftOut: lines.length - SHOWN_DIFF_LINES } : {}),
  };
}

interface Asked {
  readonly projectPath: string;
  readonly history: string;
  readonly wanted: (path: string) => boolean;
}

function askedOf(server: GodotServer, args: OperationParams): Asked | ToolResponse {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const projectPath = project.value.path;
  const wanted = filterOf(projectPath, args);
  if (typeof wanted === 'string') {
    return server.createErrorResponse(wanted);
  }
  return { projectPath, history: historyOf(projectPath), wanted };
}

function noChange(server: GodotServer, id: string): ToolResponse {
  return server.createErrorResponse(`There is no kept change ${id} for this project.`, [
    'resource_edit history without id lists the changes that are kept',
  ]);
}

export function handleHistory(server: GodotServer, args: OperationParams): ToolResponse {
  const asked = askedOf(server, args);
  if (!('history' in asked)) {
    return asked;
  }
  const { projectPath, history, wanted } = asked;
  const id = readNonEmptyString(args, 'id');
  if (id !== undefined) {
    const change = changeIn(history, id);
    if (change === null) {
      return noChange(server, id);
    }
    return server.jsonTextResponse({
      id,
      at: new Date(change.at).toISOString(),
      call: change.call,
      diffFrom: 'the copy kept before the call, to the file now',
      files: change.files
        .filter((file) => wanted(file.path))
        .map((file) => comparedFile(projectPath, history, file)),
      ...(change.notKept.length > 0 ? { tooLargeToKeep: change.notKept } : {}),
    });
  }
  const found = changesIn(history).filter((change) => change.files.some((file) => wanted(file.path)));
  return server.jsonTextResponse({
    changes: found.slice(0, SHOWN_CHANGES).map((change) => ({
      id: change.id,
      at: new Date(change.at).toISOString(),
      call: change.call,
      files: change.files.map((file) => ({ path: file.path, change: kindOf(file) })),
      ...(change.notKept.length > 0 ? { tooLargeToKeep: change.notKept } : {}),
    })),
    ...(found.length > SHOWN_CHANGES ? { olderLeftOut: found.length - SHOWN_CHANGES } : {}),
  });
}

interface Put {
  readonly path: string;
  readonly from: Buffer | null;
  readonly to: Buffer | null;
}

async function settlePuts(
  server: GodotServer,
  projectPath: string,
  puts: readonly Put[],
  settingsBefore: ReadonlyMap<string, unknown> | null,
): Promise<{ ok: boolean; report: Record<string, unknown> }> {
  const written = puts.filter((put) => put.to !== null).map((put) => put.path);
  const removed = puts.filter((put) => put.to === null).map((put) => put.path);
  const scripts = written.filter((path) => path.endsWith('.gd'));
  const classOf = (bytes: Buffer | null): string | undefined =>
    CLASS_NAME.exec(bytes?.toString('utf8') ?? '')?.[1];
  if (!editorHasOpen(server, projectPath)) {
    const rebuildCache = puts.some(
      (put) => put.path.endsWith('.gd') && classOf(put.from) !== classOf(put.to),
    );
    return await settleRenameOnDisk(server, projectPath, scripts, { rebuildCache, moved: false });
  }
  const settled = await settleMoveInEditor(
    server,
    projectPath,
    { moved: [], scenesChanged: written.filter(reloadableInTheEditor), scriptsInOrder: scripts },
    settingsBefore,
  );
  if (written.some((path) => path.endsWith('bus_layout.tres'))) {
    await editorTakes(server, 'adopt_audio_bus_layout', {});
  }
  if (removed.length === 0) {
    return settled;
  }
  const gone = await settleRenameInEditor(server, projectPath, [], {
    gone: removed,
    oldClass: null,
    newClass: null,
  });
  return { ok: settled.ok && gone.ok, report: { ...gone.report, ...settled.report } };
}

function plannedPuts(
  projectPath: string,
  history: string,
  files: readonly ChangedFile[],
): { puts: Put[]; since: string[] } {
  const puts: Put[] = [];
  const since: string[] = [];
  for (const file of files) {
    const now = currentBytes(projectPath, file.path);
    const hash = now === null ? null : hashOf(now);
    if (hash === file.before) {
      continue;
    }
    if (hash !== file.after) {
      since.push(file.path);
    }
    const to = file.before === null ? null : readFileSync(blobPath(history, file.before));
    puts.push({ path: file.path, from: now, to });
  }
  return { puts, since };
}

function writePuts(projectPath: string, puts: readonly Put[]): void {
  for (const put of puts) {
    const absolute = join(projectPath, put.path.slice('res://'.length));
    if (put.to === null) {
      for (const file of [absolute, `${absolute}.uid`, `${absolute}.import`]) {
        rmSync(file, { force: true });
      }
    } else {
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, put.to);
    }
  }
}

export async function handleRestore(server: GodotServer, args: OperationParams): Promise<ToolResponse> {
  const asked = askedOf(server, args);
  if (!('history' in asked)) {
    return asked;
  }
  const { projectPath, history, wanted } = asked;
  const id = readNonEmptyString(args, 'id') ?? '';
  const change = changeIn(history, id);
  if (change === null) {
    return noChange(server, id);
  }
  const waited = await waitForTheEditorOpenedHere(server, args, []);
  if (waited !== null) {
    return waited;
  }
  const { puts, since } = plannedPuts(
    projectPath,
    history,
    change.files.filter((one) => wanted(one.path)),
  );
  if (since.length > 0 && readBoolean(args, 'overwrite') !== true) {
    return server.createErrorResponse(
      `Nothing was restored: ${since.join(', ')} changed since that call, and restoring would drop what was done to ${since.length === 1 ? 'it' : 'them'} since.`,
      [
        `resource_edit history with id ${id} shows the difference`,
        'resourcePath restores only the files under it',
        'overwrite: true restores over those changes, and the restore is kept in the history too',
      ],
    );
  }
  if (puts.length === 0) {
    return server.jsonTextResponse({
      ok: true,
      written: false,
      note: 'Every file named is already as it was before that call.',
    });
  }
  const settingsBefore = editorHasOpen(server, projectPath) ? settingKeysOf(projectPath) : null;
  writePuts(projectPath, puts);
  const settled = await settlePuts(server, projectPath, puts, settingsBefore);
  const note = noteOfASettling(settled, 'The files were restored. ok is false for what came after.');
  return server.jsonTextResponse({
    ok: settled.ok,
    written: true,
    restored: puts.filter((put) => put.to !== null).map((put) => put.path),
    removed: puts.filter((put) => put.to === null).map((put) => put.path),
    ...(since.length > 0 ? { overwrote: since } : {}),
    ...settled.report,
    ...(note === undefined ? {} : { note }),
  });
}
