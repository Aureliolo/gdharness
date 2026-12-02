import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { errorMessage } from './errors.js';
import type { EditorPorts } from './launch.js';
import { isRecord } from './records.js';
import { removeWhole, writeWholeAsync } from './whole-file.js';

/**
 * A restart is quit then launch. The server can end in the gap, since the upgrade that prompted it
 * reconnects the harness, and a young successor would say an editor may yet connect. So the restart
 * writes down what it is about to do, in the project, for the successor to read.
 */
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

/** A failure here is logged, not fatal: only a successor's explanation is lost. */
export async function noteRestartBegun(note: RestartNote): Promise<void> {
  const path = restartNotePath(note.projectPath);
  try {
    mkdirSync(dirname(path), { recursive: true });
    // Whole or not at all: a successor reading it mid-write would read no note, which says nothing is owed.
    if (!(await writeWholeAsync(path, `${JSON.stringify(note, null, 2)}\n`))) {
      console.error(`[SERVER] Could not record the restart at ${path}.`);
    }
  } catch (error) {
    console.error(`[SERVER] Could not record the restart at ${path}: ${errorMessage(error)}`);
  }
}

/** Null for a missing, unreadable or misshapen file, which all mean nothing is owed. */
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

/**
 * Any server may do it: unlike the bridge announcement, the note is a debt, not a live address a
 * replacement might hold.
 */
export function restartSettled(projectPath: string): void {
  try {
    // Through the whole-file removal, which yields to a write still waiting on a reader: a plain removal
    // finds nothing and the note lands after it.
    if (!removeWhole(restartNotePath(projectPath))) {
      console.error('[SERVER] Could not clear the restart note: a reader holds it.');
    }
  } catch (error) {
    console.error(`[SERVER] Could not clear the restart note: ${errorMessage(error)}`);
  }
}
