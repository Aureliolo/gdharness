import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { errorMessage } from './errors.js';
import type { EditorPorts } from './launch.js';
import { isRecord } from './records.js';
import { removeWhole, writeWholeAsync } from './whole-file.js';

export interface RestartNote {
  readonly projectPath: string;
  readonly editorPid: number | null;
  readonly ports: EditorPorts;
  readonly quitAt: string;
  readonly byPid: number;
}

export function restartNotePath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-restart.json');
}

export async function noteRestartBegun(note: RestartNote): Promise<void> {
  const path = restartNotePath(note.projectPath);
  try {
    mkdirSync(dirname(path), { recursive: true });
    if (!(await writeWholeAsync(path, `${JSON.stringify(note, null, 2)}\n`))) {
      console.error(`[SERVER] Could not record the restart at ${path}.`);
    }
  } catch (error) {
    console.error(`[SERVER] Could not record the restart at ${path}: ${errorMessage(error)}`);
  }
}

export function restartOwed(projectPath: string): RestartNote | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(restartNotePath(projectPath), 'utf8'));
    if (!isRecord(parsed)) {
      return null;
    }
    const { projectPath: notedFor, editorPid, ports, quitAt, byPid } = parsed;
    const { lsp, dap }: Record<string, unknown> = isRecord(ports) ? ports : {};
    if (
      typeof notedFor !== 'string' ||
      (typeof editorPid !== 'number' && editorPid !== null) ||
      typeof lsp !== 'number' ||
      typeof dap !== 'number' ||
      typeof quitAt !== 'string' ||
      typeof byPid !== 'number'
    ) {
      return null;
    }
    return { projectPath: notedFor, editorPid, ports: { lsp, dap }, quitAt, byPid };
  } catch {
    return null;
  }
}

export function restartSettled(projectPath: string): void {
  try {
    if (!removeWhole(restartNotePath(projectPath))) {
      console.error('[SERVER] Could not clear the restart note: a reader holds it.');
    }
  } catch (error) {
    console.error(`[SERVER] Could not clear the restart note: ${errorMessage(error)}`);
  }
}
