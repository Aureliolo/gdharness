/**
 * A hidden editor that quit after going unused, and what opens it again. The editor addon quits a hidden editor with no call
 * for the minutes the project's setting names, unless a scene holds unsaved changes or a game is playing. It writes this record
 * first, so the next server whose call needs an editor opens one again the same way.
 */

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { alive } from './alive.js';
import type { EditorPorts } from './launch.js';
import { isSameDirectory } from './paths.js';
import { startTimesOf } from './process-children.js';
import { isRecord } from './records.js';
import { parseProjectGodot } from './resources.js';

/**
 * The project setting holding the minutes a hidden editor waits with no call before it quits, 0 for never. Mirrors
 * `IDLE_SETTING` in the editor addon's plugin.gd.
 */
export const IDLE_CLOSE_SETTING = 'gdharness/editor/idle_close_minutes';

/** The minutes when the setting is absent. Mirrors `IDLE_MINUTES` in plugin.gd. */
export const IDLE_CLOSE_MINUTES = 10;

/**
 * The project setting holding the minutes a game out of sight waits with no call before the server stops it, 0 for never.
 */
export const IDLE_STOP_SETTING = 'gdharness/game/idle_stop_minutes';

/** The minutes when the setting is absent. */
export const IDLE_STOP_MINUTES = 30;

/** What editor_status and editor_output say of a run the server stopped as forgotten. */
export function idleStopNotice(minutes: number): string {
  return `This game was stopped after ${String(minutes)} minutes with no editor_*, runtime_* or debug_* call, as ${IDLE_STOP_SETTING} says. editor_run start plays it again.`;
}

/** The minutes [param projectPath] sets, or the default when the setting is absent or not a number. */
export function idleStopMinutes(projectPath: string): number {
  try {
    const held = parseProjectGodot(readFileSync(join(projectPath, 'project.godot'), 'utf8'))['gdharness']?.[
      'game/idle_stop_minutes'
    ];
    return typeof held === 'number' && held >= 0 ? held : IDLE_STOP_MINUTES;
  } catch {
    return IDLE_STOP_MINUTES;
  }
}

/** Whether a call to [param tool] uses a game, which keeps it from being stopped as forgotten. */
export function usesTheGame(tool: string): boolean {
  return usesTheEditor(tool) || tool.startsWith('debug_');
}

/** Whether a call to [param tool] uses the editor or its game, and so keeps a hidden editor open. */
function usesTheEditor(tool: string): boolean {
  return tool.startsWith('editor_') || tool.startsWith('runtime_');
}

/**
 * Whether a call keeps the editor of [param editorProject] open: an editor or runtime call about that
 * project, or one that names none. A call about another folder is that folder's editor's business.
 */
export function usesTheEditorOf(
  tool: string,
  callProject: string | null,
  editorProject: string | undefined,
): boolean {
  if (!usesTheEditor(tool)) {
    return false;
  }
  return callProject === null || editorProject === undefined || isSameDirectory(callProject, editorProject);
}

/** The project a call names, or null. */
export function projectOfCall(args: Readonly<Record<string, unknown>>): string | null {
  const named = args['projectPath'];
  return typeof named === 'string' && named !== '' ? named : null;
}

/** Where the record lies in a project. Mirrors `IDLE_RECORD` in plugin.gd. */
const IDLE_RECORD = join('.godot', 'gdharness-editor-idle.json');

interface IdleClosed {
  readonly pid: number;
  readonly closedAt: string;
  readonly idleMinutes: number;
  readonly arguments: readonly string[];
  /** The scenes it had open, which it opens again from its layout. */
  readonly scenes: readonly string[];
}

export function idleClosed(projectPath: string): IdleClosed | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(projectPath, IDLE_RECORD), 'utf8'));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const { pid, closedAt, idleMinutes, arguments: given, scenes } = parsed;
  if (
    typeof pid !== 'number' ||
    typeof closedAt !== 'string' ||
    typeof idleMinutes !== 'number' ||
    !Array.isArray(given) ||
    !Array.isArray(scenes)
  ) {
    return null;
  }
  return {
    pid,
    closedAt,
    idleMinutes,
    arguments: given.filter((word): word is string => typeof word === 'string'),
    scenes: scenes.filter((scene): scene is string => typeof scene === 'string'),
  };
}

/**
 * Whether the editor [param record] names is still running as it quits: its pid is alive and started before the record
 * was written. A process given the pid later is not the editor, and one whose start the platform would not say is taken as it.
 */
export async function stillQuitting(record: IdleClosed): Promise<boolean> {
  if (!alive(record.pid)) {
    return false;
  }
  const started = (await startTimesOf([record.pid])).get(record.pid);
  return started === undefined || started < Date.parse(record.closedAt) + 1000;
}

export function idleSettled(projectPath: string): void {
  rmSync(join(projectPath, IDLE_RECORD), { force: true });
}

export function portsIn(words: readonly string[]): EditorPorts | null {
  const after = (flag: string): number => {
    const at = words.indexOf(flag);
    return at === -1 ? Number.NaN : Number(words[at + 1]);
  };
  const lsp = after('--lsp-port');
  const dap = after('--dap-port');
  return Number.isInteger(lsp) && lsp > 0 && Number.isInteger(dap) && dap > 0 ? { lsp, dap } : null;
}
