import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { asParams, readArray, readNumber, readString } from './tool-args.js';
import { changeWholeAsync } from './whole-file.js';

/**
 * What a server learned about a project's class cache and its editor, kept in the project so the
 * next server starts knowing. The editor outlives the server, which is replaced at every reconnect.
 */
interface ClassNote {
  readonly rebuiltWith: readonly string[];
  /**
   * What the last rebuild read and wrote, as digests of the scripts and of the cache file, so a
   * repeat rebuild can be skipped.
   */
  readonly rebuiltFrom?: RebuiltFrom;
  /** The scripts a test run's preflight compiled and found loading, with the fingerprint they were read at. */
  readonly loadedFrom?: LoadedFrom;
  /**
   * The editor whose last scan or save wrote the cache shorter than the file, by pid, or null for
   * one that never said its pid. Absent when no loss has been seen.
   */
  readonly shortListEditorPid?: number | null;
  /**
   * The classes an editor could not see before a scan whose end no server saw, by that editor's
   * pid. Scripts naming them stay compiled without them until reloaded, which the next rescan of
   * that editor does, since by then nothing marks the classes as new.
   */
  readonly unseenBeforeAnUnfinishedScan?: UnfinishedScan;
}

interface LoadedFrom {
  readonly scripts: string;
  readonly checked: readonly string[];
}

interface RebuiltFrom {
  readonly scripts: string;
  readonly cache: string;
}

/** The editor, by pid or null for one that never said it, and what it could not see. */
interface UnfinishedScan {
  readonly editorPid: number | null;
  readonly classes: readonly string[];
}

export function classNotePath(projectPath: string): string {
  return join(projectPath, '.godot', 'gdharness-classes.json');
}

export function readClassNote(projectPath: string): ClassNote | null {
  try {
    return classNoteIn(readFileSync(classNotePath(projectPath), 'utf8'));
  } catch {
    return null;
  }
}

function classNoteIn(text: string | null): ClassNote | null {
  try {
    const fields = asParams(JSON.parse(text ?? ''));
    const rebuiltWith = readArray(fields, 'rebuiltWith');
    if (rebuiltWith === undefined || !rebuiltWith.every((name) => typeof name === 'string')) {
      return null;
    }
    const pid = readNumber(fields, 'shortListEditorPid');
    const unfinished = unfinishedScanIn(fields['unseenBeforeAnUnfinishedScan']);
    const from = rebuiltFromIn(fields['rebuiltFrom']);
    const loaded = loadedFromIn(fields['loadedFrom']);
    return {
      rebuiltWith: rebuiltWith.map(String),
      ...(from === null ? {} : { rebuiltFrom: from }),
      ...(loaded === null ? {} : { loadedFrom: loaded }),
      ...(Object.hasOwn(fields, 'shortListEditorPid') ? { shortListEditorPid: pid ?? null } : {}),
      ...(unfinished === null ? {} : { unseenBeforeAnUnfinishedScan: unfinished }),
    };
  } catch {
    return null;
  }
}

function rebuiltFromIn(value: unknown): RebuiltFrom | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const fields = asParams(value);
  const [scripts, cache] = [readString(fields, 'scripts'), readString(fields, 'cache')];
  return scripts === undefined || cache === undefined ? null : { scripts, cache };
}

function loadedFromIn(value: unknown): LoadedFrom | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const fields = asParams(value);
  const scripts = readString(fields, 'scripts');
  const checked = readArray(fields, 'checked');
  return scripts === undefined || checked === undefined || !checked.every((name) => typeof name === 'string')
    ? null
    : { scripts, checked: checked.map(String) };
}

function unfinishedScanIn(value: unknown): UnfinishedScan | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const fields = asParams(value);
  const classes = readArray(fields, 'classes');
  if (classes === undefined || !classes.every((name) => typeof name === 'string')) {
    return null;
  }
  return { editorPid: readNumber(fields, 'editorPid') ?? null, classes: classes.map(String) };
}

/**
 * Replaces the note of [param projectPath] with what [param change] makes of it, or leaves it when
 * that is null. Updates of one project run in turn so none overwrites another's change. Written whole,
 * since the next server may read it mid-write. A note that cannot be read or written does not throw.
 */
export async function updateClassNote(
  projectPath: string,
  change: (note: ClassNote | null) => ClassNote | null,
): Promise<void> {
  const path = classNotePath(projectPath);
  // The next server learns it afresh when the write does not land.
  try {
    await changeWholeAsync(path, (text) => {
      const changed = change(classNoteIn(text));
      if (changed === null) {
        return null;
      }
      try {
        mkdirSync(dirname(path), { recursive: true });
      } catch {
        return null;
      }
      return `${JSON.stringify(changed, null, 2)}\n`;
    });
  } catch {
    // A note that cannot be read for good, such as a folder at its path, cannot be replaced either.
    // Callers have already done what the note records, so they carry on without it.
  }
}
