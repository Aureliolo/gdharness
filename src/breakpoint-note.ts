import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import type { HeldBreakpoint } from './dap-breakpoints.js';
import { errorMessage } from './errors.js';
import { realAsFarAsItExists, relativeWithin } from './paths.js';
import { isRecord } from './records.js';
import { removeWhole, removeWholeAsync, writeWhole, writeWholeAsync } from './whole-file.js';

interface BreakpointNote {
  readonly breakpoints: readonly { readonly script: string; readonly lines: readonly number[] }[];
}

export function breakpointNotePath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-breakpoints.json');
}

export function writeBreakpointNote(projectPath: string, held: readonly HeldBreakpoint[]): void {
  const path = breakpointNotePath(projectPath);
  try {
    const text = noteTextOf(projectPath, held, path);
    if (!(text === null ? removeWhole(path) : writeWhole(path, text))) {
      console.error(`[SERVER] Could not record the breakpoints at ${path}.`);
    }
  } catch (error) {
    console.error(`[SERVER] Could not record the breakpoints at ${path}: ${errorMessage(error)}`);
  }
}

export async function writeBreakpointNoteAsync(
  projectPath: string,
  held: readonly HeldBreakpoint[],
): Promise<void> {
  const path = breakpointNotePath(projectPath);
  try {
    const text = noteTextOf(projectPath, held, path);
    if (!(await (text === null ? removeWholeAsync(path) : writeWholeAsync(path, text)))) {
      console.error(`[SERVER] Could not record the breakpoints at ${path}.`);
    }
  } catch (error) {
    console.error(`[SERVER] Could not record the breakpoints at ${path}: ${errorMessage(error)}`);
  }
}

function noteTextOf(projectPath: string, held: readonly HeldBreakpoint[], path: string): string | null {
  // macOS puts /var/folders projects under /private/var/folders, so an unresolved root reads a file as outside it.
  const root = realAsFarAsItExists(projectPath);
  const inside = held
    .map((one) => ({
      scriptPath:
        relativeWithin(root, one.scriptPath) === null ? realAsFarAsItExists(one.scriptPath) : one.scriptPath,
      lines: one.lines,
    }))
    .filter((one) => one.lines.length > 0 && withinProject(root, one.scriptPath));
  if (inside.length === 0) {
    return null;
  }
  const note: BreakpointNote = {
    breakpoints: inside.map((one) => ({
      script: relative(root, one.scriptPath).replaceAll('\\', '/'),
      lines: [...one.lines],
    })),
  };
  mkdirSync(dirname(path), { recursive: true });
  return `${JSON.stringify(note, null, 2)}\n`;
}

export function readBreakpointNote(projectPath: string): HeldBreakpoint[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(breakpointNotePath(projectPath), 'utf8'));
    const breakpoints: unknown = isRecord(parsed) ? parsed['breakpoints'] : undefined;
    if (!Array.isArray(breakpoints)) {
      return [];
    }
    const held: HeldBreakpoint[] = [];
    for (const entry of breakpoints as unknown[]) {
      if (!isRecord(entry)) {
        continue;
      }
      const { script: written, lines: listed } = entry;
      if (typeof written !== 'string') {
        continue;
      }
      const script = written.replaceAll('\\', '/');
      if (isAbsolute(script) || !withinProject(projectPath, join(projectPath, script))) {
        continue;
      }
      const lines = Array.isArray(listed)
        ? listed.filter((line): line is number => Number.isInteger(line) && line > 0)
        : [];
      if (lines.length > 0) {
        held.push({ scriptPath: join(realAsFarAsItExists(projectPath), script), lines });
      }
    }
    return held;
  } catch {
    return [];
  }
}

function withinProject(projectPath: string, scriptPath: string): boolean {
  const rel = relativeWithin(projectPath, scriptPath);
  return rel !== null && rel !== '';
}
