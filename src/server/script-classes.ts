import { existsSync, readFileSync } from 'node:fs';
import { cachedClasses } from '../class-cache.js';
import { classesNamedIn, declaredClasses } from '../class-declarations.js';
import { readClassNote, updateClassNote } from '../class-note.js';
import { resolveWithinProject } from '../paths.js';
import type { GodotServer } from '../server.js';

export function editorWritesAShortList(server: GodotServer, projectPath: string): boolean {
  const recorded = readClassNote(projectPath)?.shortListEditorPid;
  return recorded !== undefined && recorded === (server.godotBridge.getStatus().editorPid ?? null);
}

export function unseenBeforeAnUnfinishedScan(server: GodotServer, projectPath: string): string[] {
  const noted = readClassNote(projectPath)?.unseenBeforeAnUnfinishedScan;
  if (noted === undefined || noted.editorPid !== (server.godotBridge.getStatus().editorPid ?? null)) {
    return [];
  }
  return [...noted.classes];
}

export async function noteUnseenBeforeAnUnfinishedScan(
  server: GodotServer,
  projectPath: string,
  classes: readonly string[],
): Promise<void> {
  const editorPid = server.godotBridge.getStatus().editorPid ?? null;
  await updateClassNote(projectPath, (note) => {
    if (classes.length === 0 && note?.unseenBeforeAnUnfinishedScan === undefined) {
      return null;
    }
    const { unseenBeforeAnUnfinishedScan: _replaced, ...rest } = note ?? { rebuiltWith: [] };
    return {
      ...rest,
      ...(classes.length === 0
        ? {}
        : { unseenBeforeAnUnfinishedScan: { editorPid, classes: [...classes].toSorted() } }),
    };
  });
}

export async function noteAShortListEditor(server: GodotServer, projectPath: string): Promise<void> {
  const editorPid = server.godotBridge.getStatus().editorPid ?? null;
  await updateClassNote(projectPath, (note) => ({
    ...note,
    rebuiltWith: note?.rebuiltWith ?? [],
    shortListEditorPid: editorPid,
  }));
}

export function classesAScriptNames(projectPath: string, scriptPath: string): string[] {
  const resourcePath = scriptPath.startsWith('res://')
    ? scriptPath
    : `res://${scriptPath.replace(/^\/+/, '')}`;
  const source = sourceOfClass(projectPath, resourcePath);
  const known = cachedClasses(projectPath) ?? declaredClasses(projectPath);
  return source === null
    ? []
    : classesNamedIn(source, known).filter((name) => known.get(name) !== resourcePath);
}

export function sourceOfClass(projectPath: string, resourcePath: string): string | null {
  const contained = resolveWithinProject(projectPath, resourcePath);
  if (!contained.ok || !existsSync(contained.absolutePath)) {
    return null;
  }
  try {
    return readFileSync(contained.absolutePath, 'utf8');
  } catch {
    return null;
  }
}
