/** Class cache rebuilds, imports ahead of a run, and waiting for the editor's scan to be written. */

import { staleImports } from '../import-freshness.js';
import { scriptsWithoutUid } from '../project-scan.js';
import type { GodotServer } from '../server.js';
import { readArray } from '../tool-args.js';
import { type ClassRebuild, headlessOutcomeAnswer, rebuildStaleClasses } from './headless-ops.js';
import type { Checked } from './project-checks.js';
import { reimport } from './reimport.js';
import { type ImportedFirst, type ScanWait, scanWaitMs, untilTheEditorsScanIsWritten } from './scan-wait.js';

/** Class cache rebuilds in progress and their failures. */
export class ClassCacheState {
  /** By project, the stale classes the last class cache rebuild left out, one per line. */
  readonly unlistedClasses = new Map<string, string>();
  /** By project, the class cache rebuild in progress, which a call arriving meanwhile waits on. */
  readonly classRebuilds = new Map<string, Promise<ClassRebuild>>();
}

/**
 * Rebuilds the engine's class cache when the declarations on disk have outgrown it, and
 * answers with the names that were missing from it.
 *
 * The staleness is read from files, so a project whose cache is current pays a directory walk
 * and starts no engine.
 */
export async function refreshStaleClasses(
  server: GodotServer,
  projectPath: string,
): Promise<Checked<readonly string[]>> {
  const rebuilt = await rebuildStaleClasses(server, projectPath);
  return rebuilt.ok
    ? { ok: true, value: rebuilt.listed }
    : { ok: false, response: headlessOutcomeAnswer(server, rebuilt.outcome) };
}

/**
 * Imports what changed on disk since it was imported, before a run reads the imports.
 *
 * An editor takes in a changed file only when its window regains focus, which an editor an
 * agent drives never does, and an engine started without one never imports at all, so a game
 * or a test run read the old import and drew a picture the project no longer held. The check
 * reads the files and starts no engine. Only when it finds something behind does the run pay
 * for project_import reimport, which judges the project with project_import status and imports
 * through the editor when one has the project open. A run is not refused for an import that
 * failed: it is what the caller asked for, and the answer says which files it shows as before.
 */
export async function importWhatChanged(
  server: GodotServer,
  projectPath: string,
): Promise<ImportedFirst | undefined> {
  if (staleImports(projectPath).length === 0) {
    return undefined;
  }
  // The import gives a uid to every script without one, as the editor's scan does, so the files
  // it writes beside them are named as well as the ones it imported.
  const unminted = scriptsWithoutUid(projectPath);
  const began = Date.now();
  const done = await reimport(server, projectPath, undefined, false, scanWaitMs());
  const tookMs = Date.now() - began;
  const stillUnminted = scriptsWithoutUid(projectPath);
  const uidsWritten = unminted
    .filter((script) => !stillUnminted.includes(script))
    .map((script) => `res://${script}`);
  if (!done.ok) {
    const why = done.response.content.map((block) => block.text).join(' ');
    return {
      imported: [],
      notImported: [],
      uidsWritten,
      tookMs,
      note: `Files changed since they were imported could not be imported before this run, so it reads their previous import: ${why}`,
    };
  }
  const imported = (readArray(done.payload, 'reimported') ?? []).map(String);
  const notImported = readArray(done.payload, 'notReimported') ?? [];
  const note =
    done.payload['stillImporting'] === true
      ? `The editor was still importing files changed since they were imported when the wait ran out after ${scanWaitMs() / 1000} seconds, so this run may read their previous import. project_import status says where each stands.`
      : notImported.length > 0
        ? 'The files under notImportedFirst are still on their previous import, so this run shows what they held before. project_import status says why.'
        : undefined;
  return { imported, notImported, uidsWritten, tookMs, ...(note === undefined ? {} : { note }) };
}

/**
 * [param waited] with the import that followed it, and with the wait for the cache the editor
 * writes after importing, which it does by scanning: a game booted in that frame reads a cache
 * being rewritten, as after any other scan.
 */
export async function afterTheImport(
  server: GodotServer,
  projectPath: string,
  waited: ScanWait,
  importedFirst: ImportedFirst | undefined,
): Promise<ScanWait> {
  if (importedFirst === undefined) {
    return waited;
  }
  const settled = await untilTheEditorsScanIsWritten(server, projectPath);
  return {
    waitedMs: waited.waitedMs + settled.waitedMs,
    stillScanning: settled.stillScanning,
    importedFirst,
  };
}
