import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { staleImports } from '../import-freshness.js';
import { scriptsWithoutUid } from '../project-scan.js';
import type { GodotServer } from '../server.js';
import { RUNTIME_SCRIPT } from '../setup.js';
import { readArray } from '../tool-args.js';
import { type ClassRebuild, headlessOutcomeAnswer, rebuildStaleClasses } from './headless-ops.js';
import type { Checked } from './project-checks.js';
import { reimport } from './reimport.js';
import { type ImportedFirst, type ScanWait, scanWaitMs, untilTheEditorsScanIsWritten } from './scan-wait.js';

export class ClassCacheState {
  readonly unlistedClasses = new Map<string, string>();
  readonly classRebuilds = new Map<string, Promise<ClassRebuild>>();
}

export async function refreshStaleClasses(
  server: GodotServer,
  projectPath: string,
): Promise<Checked<readonly string[]>> {
  const rebuilt = await rebuildStaleClasses(server, projectPath);
  return rebuilt.ok
    ? { ok: true, value: rebuilt.listed }
    : { ok: false, response: headlessOutcomeAnswer(server, rebuilt.outcome) };
}

export async function importWhatChanged(
  server: GodotServer,
  projectPath: string,
): Promise<ImportedFirst | undefined> {
  if ((await staleImports(projectPath)).length === 0) {
    return undefined;
  }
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

// The engine writes a .import beside an asset and a .uid beside a script as it imports, and a run of a
// project that was never set up writes none.
export async function importWhatAddsNoFile(
  server: GodotServer,
  projectPath: string,
): Promise<ImportedFirst | undefined> {
  if (existsSync(join(projectPath, RUNTIME_SCRIPT))) {
    return await importWhatChanged(server, projectPath);
  }
  const stale = (await staleImports(projectPath)).map((one) => one.path);
  const added = [
    ...stale.filter((path) => !existsSync(join(projectPath, `${path.slice('res://'.length)}.import`))),
    ...(stale.length === 0 ? [] : scriptsWithoutUid(projectPath).map((script) => `res://${script}`)),
  ];
  if (added.length === 0) {
    return await importWhatChanged(server, projectPath);
  }
  return {
    imported: [],
    notImported: stale,
    uidsWritten: [],
    tookMs: 0,
    note: `Nothing was imported before this run: the project has no gdharness addon, so its folder is left as it was, and importing would write files beside ${added.slice(0, 3).join(', ')}${added.length > 3 ? ` and ${added.length - 3} more` : ''}. The game loads none of what is not imported: project_import imports it, or open the project in the editor once.`,
  };
}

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
