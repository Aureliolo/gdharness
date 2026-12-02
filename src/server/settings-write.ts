/** Writing project settings, and how the editor takes a change made on disk. */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolResponse } from '../answer-json.js';
import { errorMessage } from '../errors.js';
import { AddonOfAnotherRelease } from '../godot-bridge.js';
import { projectFiles } from '../project-scan.js';
import { reloadableInTheEditor, SCENE_OR_RESOURCE_EXTENSIONS } from '../rename.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readArray, readString } from '../tool-args.js';
import { editorHasOpen, settingKeysOf } from './editor-connection.js';
import { runHeadless } from './headless-ops.js';
import { checkedProject } from './project-checks.js';

const AUDIO_BUS_OPS: ReadonlySet<string> = new Set([
  'add_audio_bus',
  'remove_audio_bus',
  'set_audio_bus_effect',
  'set_audio_bus_volume',
  'rename_audio_bus',
  'set_audio_bus_send',
]);

/** A player plays on Master when its bus name is gone, so one left on a renamed bus goes quiet. Scripts are only named. */
function rewriteBusNamed(
  projectPath: string,
  from: string,
  to: string,
): { report: Record<string, unknown>; changed: string[] } {
  const quoted = (name: string): string => name.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  const giving = new Set([`bus = &"${quoted(from)}"`, `bus = "${quoted(from)}"`]);
  const rewritten: { file: string; lines: number[] }[] = [];
  for (const file of projectFiles(projectPath, SCENE_OR_RESOURCE_EXTENSIONS)) {
    const absolute = join(projectPath, file);
    const lines = readFileSync(absolute, 'utf8').split('\n');
    const at: number[] = [];
    const after = lines.map((line, index) => {
      const ending = line.endsWith('\r') ? '\r' : '';
      if (!giving.has(line.slice(0, line.length - ending.length))) {
        return line;
      }
      at.push(index + 1);
      return `bus = &"${quoted(to)}"${ending}`;
    });
    if (at.length > 0) {
      writeFileSync(absolute, after.join('\n'));
      rewritten.push({ file: `res://${file}`, lines: at });
    }
  }
  const namedInScripts: { file: string; line: number; text: string }[] = [];
  for (const file of projectFiles(projectPath, ['.gd'])) {
    const lines = readFileSync(join(projectPath, file), 'utf8').split('\n');
    for (const [index, line] of lines.entries()) {
      if (line.includes(`"${from}"`)) {
        namedInScripts.push({ file: `res://${file}`, line: index + 1, text: line.trim() });
      }
    }
  }
  return {
    report: { rewritten, ...(namedInScripts.length > 0 ? { namedInScripts } : {}) },
    changed: rewritten.map((one) => one.file),
  };
}

export function changedSettings(
  before: ReadonlyMap<string, unknown> | null,
  after: ReadonlyMap<string, unknown> | null,
): string[] | null {
  if (before === null || after === null) {
    return null;
  }
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names]
    .filter((name) => JSON.stringify(before.get(name)) !== JSON.stringify(after.get(name)))
    .toSorted();
}

/** Handed to the editor beside what changed, since a checkout may already hold the value and the editor would write its old one back. */
export function settingsNamedBy(op: string, args: OperationParams): string[] {
  const text = (key: string): string => readString(args, key) ?? '';
  switch (op) {
    case 'set':
    case 'unset':
      return text('setting') === '' ? [] : [text('setting')];
    case 'add_autoload':
    case 'remove_autoload':
      return text('name') === '' ? [] : [`autoload/${text('name')}`];
    case 'set_main_scene':
      return ['application/run/main_scene'];
    case 'add_input_action':
    case 'remove_input_action':
      return text('actionName') === '' ? [] : [`input/${text('actionName')}`];
    case 'enable_plugin':
    case 'disable_plugin':
      return ['editor_plugins/enabled'];
    default:
      return [];
  }
}

function unsavedScenesNote(unsavedScenes: readonly string[]): { note?: string } {
  if (unsavedScenes.length === 0) {
    return {};
  }
  const one = unsavedScenes.length === 1;
  return {
    note: `${unsavedScenes.join(', ')} ${one ? 'is' : 'are'} open in the editor with unsaved edits, so ${one ? 'it was' : 'they were'} not read again from the file and still ${one ? 'gives' : 'give'} the old bus. Saving there writes it back.`,
  };
}

interface SettingsWrite {
  readonly op: string;
  readonly args: OperationParams;
  readonly projectPath: string;
  readonly before: Parameters<typeof changedSettings>[0];
  readonly written: ToolResponse;
  readonly renamed: ReturnType<typeof rewriteBusNamed> | null;
}

/**
 * A project_settings write: to the file through a headless engine, then taken up by the editor
 * when one serves the project, which would otherwise write its old values back on its next save.
 */
export async function handleProjectSettingsWrite(
  server: GodotServer,
  op: string,
  operation: string,
  args: OperationParams,
): Promise<ToolResponse> {
  const project = checkedProject(server, args);
  if (!project.ok) {
    return project.response;
  }
  const projectPath = project.value.path;
  const served = editorHasOpen(server, projectPath);
  const before = served ? settingKeysOf(projectPath) : null;
  const written = await runHeadless(server, operation, args);
  if (written.isError === true) {
    return written;
  }
  const renamed =
    op === 'rename_audio_bus'
      ? rewriteBusNamed(projectPath, readString(args, 'busName') ?? '', readString(args, 'newBusName') ?? '')
      : null;
  if (!served) {
    return renamed === null
      ? written
      : server.jsonTextResponse({
          ...asParams(JSON.parse(written.content[0]?.text ?? '{}')),
          ...renamed.report,
        });
  }
  return await settingsTakenByTheEditor(server, { op, args, projectPath, before, written, renamed });
}

async function settingsTakenByTheEditor(server: GodotServer, write: SettingsWrite): Promise<ToolResponse> {
  const { op, written, renamed } = write;
  const answer = asParams(JSON.parse(written.content[0]?.text ?? '{}'));
  if (AUDIO_BUS_OPS.has(op)) {
    const adopted = await editorTakes(server, 'adopt_audio_bus_layout', {});
    if (renamed === null || renamed.changed.length === 0) {
      return server.jsonTextResponse({ ...answer, ...renamed?.report, ...adopted });
    }
    const told: OperationParams = {};
    const changed = renamed.changed.filter(reloadableInTheEditor);
    const reread = await editorTakes(server, 'files_moved', { moved: [], changed }, told);
    const unsavedScenes = (readArray(told, 'unsavedScenes') ?? []).map(String);
    return server.jsonTextResponse({
      ...answer,
      ...renamed.report,
      ...adopted,
      ...reread,
      editor: {
        reloadedScenes: (readArray(told, 'reloadedScenes') ?? []).map(String),
        ...(unsavedScenes.length > 0 ? { unsavedScenes } : {}),
      },
      ...unsavedScenesNote(unsavedScenes),
    });
  }
  return await adoptChangedSettings(server, write, answer);
}

async function adoptChangedSettings(
  server: GodotServer,
  write: SettingsWrite,
  answer: OperationParams,
): Promise<ToolResponse> {
  const { op, args, projectPath, before, written } = write;
  const diffed = changedSettings(before, settingKeysOf(projectPath));
  const changed = diffed === null ? null : [...new Set([...diffed, ...settingsNamedBy(op, args)])].toSorted();
  if (changed === null) {
    return server.jsonTextResponse({
      ...answer,
      editorNote:
        'project.godot could not be read on both sides of the write, so what it changed is unknown and the open editor was not told: it may still hold the old values and write them back the next time it saves. editor_launch restart loads the file.',
    });
  }
  if (changed.length === 0) {
    return written;
  }
  const adopting: OperationParams = {};
  const taken = await editorTakes(server, 'adopt_project_settings', { settings: changed }, adopting);
  if (taken['editorNote'] !== undefined) {
    return server.jsonTextResponse({ ...answer, ...taken });
  }
  // What the editor says it took, since the addon passes over a name it cannot place in a section.
  const adopted = Array.isArray(adopting['adopted']) ? adopting['adopted'].map(String) : [];
  const passedOver = changed.filter((name) => !adopted.includes(name));
  return server.jsonTextResponse({
    ...answer,
    editorAdopted: adopted,
    ...(passedOver.length > 0 ? { editorPassedOver: passedOver } : {}),
  });
}

export async function editorTakes(
  server: GodotServer,
  command: string,
  args: OperationParams,
  answered: OperationParams = {},
): Promise<OperationParams> {
  try {
    const result = await server.godotBridge.invokeTool(command, args);
    if (typeof result === 'object' && result !== null) {
      Object.assign(answered, result);
    }
    return {};
  } catch (error) {
    const message = errorMessage(error);
    return {
      editorNote:
        error instanceof AddonOfAnotherRelease
          ? `The open editor was not asked to take the change, so it still holds the old values, answers them when asked, and writes them back over the file the next time it saves. ${message}`
          : `The open editor could not take the change (${message}), so it still holds the old values, answers them when asked, and writes them back over the file the next time it saves. editor_launch restart loads the file again.`,
    };
  }
}
