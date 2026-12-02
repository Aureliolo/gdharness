import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import type { HeldBreakpoint } from './dap_client.js';
import { errorMessage } from './errors.js';
import { realAsFarAsItExists, relativeWithin } from './paths.js';
import { isRecord } from './records.js';
import { removeWhole, removeWholeAsync, writeWhole, writeWholeAsync } from './whole-file.js';

/**
 * The breakpoints set through this server, written down in the project.
 *
 * The editor keeps a breakpoint for one play only, so the server resends them before each play. The
 * note lets a successor server take them on. Paths are relative: the reader rebuilds the machine's spelling.
 */
interface BreakpointNote {
  readonly breakpoints: readonly { readonly script: string; readonly lines: readonly number[] }[];
}

export function breakpointNotePath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-breakpoints.json');
}

/** Writes what is held, or takes the note down when nothing is. A failure is logged, not fatal. */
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

/** The text of the note, or null once it is to be taken down because nothing is held inside the project. */
function noteTextOf(projectPath: string, held: readonly HeldBreakpoint[], path: string): string | null {
  // Spelt as debug_breakpoint spells it, the project resolved and the path below it as written:
  // on macOS every /var/folders project is really under /private/var/folders, and a file compared
  // against the unresolved root reads as outside it. A path elsewhere is resolved to be compared.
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

/** The breakpoints an earlier server left for this project. Empty for a note missing, unreadable or the wrong shape. */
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
      // A project path never holds a backslash in a name, since the engine's paths use slashes, so
      // a note spelt with backslashes reads the same on every system.
      const script = written.replaceAll('\\', '/');
      if (isAbsolute(script) || !withinProject(projectPath, join(projectPath, script))) {
        continue;
      }
      const lines = Array.isArray(listed)
        ? listed.filter((line): line is number => Number.isInteger(line) && line > 0)
        : [];
      if (lines.length > 0) {
        // Spelt as debug_breakpoint spells it: the adapter refuses a path not under its project.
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
