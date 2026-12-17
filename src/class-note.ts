import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { asParams, readArray, readNumber, readString } from './tool-args.js';
import { changeWholeAsync } from './whole-file.js';

interface ClassNote {
  readonly rebuiltWith: readonly string[];
  readonly rebuiltFrom?: RebuiltFrom;
  readonly loadedFrom?: LoadedFrom;
  readonly shortListEditorPid?: number | null;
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

export async function updateClassNote(
  projectPath: string,
  change: (note: ClassNote | null) => ClassNote | null,
): Promise<void> {
  const path = classNotePath(projectPath);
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
    // Nothing to replace.
  }
}
