/** Class cache rebuilds, imports ahead of a run, and waiting for the editor's scan to be written. */

import { staleImports } from '../import-freshness.js';
import { scriptsWithoutUid } from '../project-scan.js';
import type { GodotServer } from '../server.js';
import { readArray } from '../tool-args.js';
import { type ClassRebuild, headlessOutcomeAnswer, rebuildStaleClasses } from './headless-ops.js';
import type { Checked } from './project-checks.js';
import { reimport } from './reimport.js';
import { type ImportedFirst, type ScanWait, scanWaitMs, untilTheEditorsScanIsWritten } from './scan-wait.js';

export class ClassCacheState {
  readonly unlistedClasses = new Map<string, string>();
  readonly classRebuilds = new Map<string, Promise<ClassRebuild>>();
}

/** The staleness is read from files, so a current cache costs a directory walk and no engine. */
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
 * An editor imports a changed file only when its window regains focus, which a driven editor never does,
 * and an engine started without one never imports. The check starts no engine. A run is not refused for
 * an import that failed: the answer says which files it shows as before.
 */
export async function importWhatChanged(
  server: GodotServer,
  projectPath: string,
): Promise<ImportedFirst | undefined> {
  if (staleImports(projectPath).length === 0) {
    return undefined;
  }
  // The import gives every script without a uid one, as the editor's scan does.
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

/** A game booted while the editor rewrites the cache after its scan would read it half written. */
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
