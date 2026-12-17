import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { alive } from './alive.js';
import type { EditorPorts } from './launch.js';
import { isSameDirectory } from './paths.js';
import { startTimesOf } from './process-children.js';
import { isRecord } from './records.js';
import { parseProjectGodot } from './resources.js';

export const IDLE_CLOSE_SETTING = 'gdharness/editor/idle_close_minutes';

export const IDLE_CLOSE_MINUTES = 10;

export const IDLE_STOP_SETTING = 'gdharness/game/idle_stop_minutes';

export const IDLE_STOP_MINUTES = 30;

export function idleStopNotice(minutes: number): string {
  return `This game was stopped after ${String(minutes)} minutes with no editor_*, runtime_* or debug_* call, as ${IDLE_STOP_SETTING} says. editor_run start plays it again.`;
}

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

export function usesTheGame(tool: string): boolean {
  return usesTheEditor(tool) || tool.startsWith('debug_');
}

function usesTheEditor(tool: string): boolean {
  return tool.startsWith('editor_') || tool.startsWith('runtime_');
}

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

export function projectOfCall(args: Readonly<Record<string, unknown>>): string | null {
  const named = args['projectPath'];
  return typeof named === 'string' && named !== '' ? named : null;
}

const IDLE_RECORD = join('.godot', 'gdharness-editor-idle.json');

interface IdleClosed {
  readonly pid: number;
  readonly closedAt: string;
  readonly idleMinutes: number;
  readonly arguments: readonly string[];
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
