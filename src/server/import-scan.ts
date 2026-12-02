/** Class cache rebuilds, imports ahead of a run, and waiting for the editor's scan to be written. */

import { cacheWrittenAt, staleClassNames, withAddonPathsCounted } from '../class-cache.js';
import { withTheSlotFree } from '../engine-slots.js';
import type { HeadlessOutcome } from '../headless.js';
import { staleImports } from '../import-freshness.js';
import { waitFromEnv } from '../launch.js';
import { scriptsWithoutUid } from '../project-scan.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readArray, readNumber } from '../tool-args.js';
import { headlessOperation, headlessOutcomeAnswer } from './headless-ops.js';
import type { Checked } from './project-checks.js';
import { reimport } from './reimport.js';
import { editorHasOpen } from './settings-write.js';

/** The state of this job on one server, made the first time it is asked for. */
class ClassCacheState {
  /** By project, the stale classes the last class cache rebuild left out, one per line. */
  readonly unlistedClasses = new Map<string, string>();
  /** By project, the class cache rebuild in progress, which a call arriving meanwhile waits on. */
  readonly classRebuilds = new Map<string, Promise<ClassRebuild>>();
}

const classCacheStateStates = new WeakMap<GodotServer, ClassCacheState>();

function classCacheState(server: GodotServer): ClassCacheState {
  let state = classCacheStateStates.get(server);
  if (state === undefined) {
    state = new ClassCacheState();
    classCacheStateStates.set(server, state);
  }
  return state;
}

/**
 * How long to wait for the editor's own class-cache write after it reports a scan finished.
 *
 * The write is deferred past the scan, so the file read the instant the editor goes idle is the
 * one about to be replaced. Two seconds because it is a single small file written on the editor's
 * next idle frame, and because this wait only happens where the write can lose something: an
 * editor holding every class the cache holds writes the same file back.
 */
export const CACHE_WRITE_MS = 2_000;

/**
 * How long a start waits for the editor to finish a scan before starting anyway and saying so.
 *
 * The rescan tool's own default, since it is the same wait. A scan of a few hundred scripts takes
 * a second or two. What runs longer is an import of large assets, and a caller who asked for a game
 * is better served by one started with a note than by a refusal to start.
 * GDHARNESS_SCAN_WAIT_MS sets another.
 */
function scanWaitMs(): number {
  return waitFromEnv('GDHARNESS_SCAN_WAIT_MS', 30_000);
}

/**
 * What a start waited for before the game was launched: an editor scan and its cache write, and
 * the imports of files changed on disk, which it brought up to date first.
 */
export interface ScanWait {
  readonly waitedMs: number;
  /** The wait ran out with the editor still scanning, so the game started during the scan. */
  readonly stillScanning: boolean;
  readonly importedFirst?: ImportedFirst;
}

/** The imports a run brought up to date before it started, when any were behind their files. */
interface ImportedFirst {
  readonly imported: readonly string[];
  /** What project_import reimport could not bring up to date, grouped by its status and reason. */
  readonly notImported: readonly unknown[];
  /** The scripts the import gave a `.uid` sidecar, which it writes for every script without one. */
  readonly uidsWritten: readonly string[];
  /**
   * How long the import took. It is outside a run's own limit, so a call that imported can take
   * longer than the limit it was given, and this is what says where the rest went.
   */
  readonly tookMs: number;
  readonly note?: string;
}

/**
 * What a run says about the imports it brought up to date: nothing when none was behind, and
 * otherwise each one, since a caller who changed a picture learns here that the run shows the
 * new one, and a note for any still on its previous import, which the run shows as it was.
 */
export function importedFirstAnswer(importedFirst: ImportedFirst | undefined): {
  importedFirst?: readonly string[];
  importedInAddons?: Readonly<Record<string, number>>;
  notImportedFirst?: readonly unknown[];
  uidsWrittenFirst?: readonly string[];
  uidsWrittenInAddons?: Readonly<Record<string, number>>;
  importTookMs?: number;
  importNote?: string;
} {
  if (importedFirst === undefined) {
    return {};
  }
  const imported = withAddonPathsCounted(importedFirst.imported);
  const uids = withAddonPathsCounted(importedFirst.uidsWritten);
  return {
    ...(imported.own.length === 0 ? {} : { importedFirst: imported.own }),
    ...(Object.keys(imported.inAddons).length === 0 ? {} : { importedInAddons: imported.inAddons }),
    ...(importedFirst.notImported.length === 0 ? {} : { notImportedFirst: importedFirst.notImported }),
    ...(uids.own.length === 0 ? {} : { uidsWrittenFirst: uids.own }),
    ...(Object.keys(uids.inAddons).length === 0 ? {} : { uidsWrittenInAddons: uids.inAddons }),
    importTookMs: importedFirst.tookMs,
    ...(importedFirst.note === undefined ? {} : { importNote: importedFirst.note }),
  };
}

/** [param outcome] naming the engine that ran it, when [param note] says it was not the server's. */
export function withEngineNote<T extends { readonly engineNote?: string }>(
  outcome: T,
  note: string | null,
): T {
  return note === null ? outcome : { ...outcome, engineNote: note };
}

/** [param outcome] carrying what was waited for before it, in its answer or its refusal. */
export function withScanWait(outcome: HeadlessOutcome, scanned: ScanWait): HeadlessOutcome {
  if (scanned.waitedMs === 0) {
    return outcome;
  }
  const said = scanWaitAnswer(scanned, 'engine');
  if (outcome.ok) {
    return { ...outcome, payload: { ...outcome.payload, ...said } };
  }
  return said.scanNote === undefined
    ? outcome
    : { ...outcome, message: `${outcome.message} ${said.scanNote}` };
}

/**
 * What a caller is told about the wait for the editor's scan before [param started] began.
 *
 * Apart for a game and a headless engine because the two are read in different places: a game's
 * complaints are in `editor_output`, and a headless engine's come back with the answer under
 * `engine_messages`. And a headless engine can write the class cache, which a scan still running
 * writes over when it finishes.
 */
export function scanWaitAnswer(
  scanned: ScanWait,
  started: 'game' | 'engine' = 'game',
): {
  waitedForEditorScanMs?: number;
  scanNote?: string | undefined;
  importedFirst?: readonly string[];
  importedInAddons?: Readonly<Record<string, number>>;
  notImportedFirst?: readonly unknown[];
  uidsWrittenFirst?: readonly string[];
  uidsWrittenInAddons?: Readonly<Record<string, number>>;
  importNote?: string;
} {
  const imports = importedFirstAnswer(scanned.importedFirst);
  if (scanned.waitedMs === 0) {
    return imports;
  }
  const still = `The editor was still scanning the project after ${scanWaitMs() / 1000} seconds, so`;
  return {
    ...imports,
    waitedForEditorScanMs: scanned.waitedMs,
    scanNote: !scanned.stillScanning
      ? undefined
      : started === 'game'
        ? `${still} this game started during the scan and may have read a class cache being rewritten. If ` +
          'editor_output shows "Could not find type" for a class that is declared, editor_rescan ' +
          'waits for the scan to finish, and a start after it reads the finished cache.'
        : `${still} the engine answering this started during the scan and may have read a class cache being ` +
          'rewritten, and a class cache it wrote can be written over when the scan finishes. If ' +
          'engine_messages shows "Could not find type" for a class that is declared, editor_rescan waits ' +
          'for the scan to finish, and the same call after it reads the finished cache.',
  };
}

/** The headless operation that rebuilds the class cache from the declarations on disk. */
export const REFRESH_CLASS_CACHE = 'refresh_class_cache';

/** A class cache rebuild's outcome: the classes it listed, or the engine's failure. */
export type ClassRebuild = { ok: true; listed: string[] } | { ok: false; outcome: HeadlessOutcome };

/** When the last scan ended: [param since] before [param answered] when the editor says, else when a scan was seen. */
function scanEndFrom(since: number | undefined, answered: number, sawAScan: boolean): number | null {
  if (since !== undefined && since >= 0) {
    return answered - since;
  }
  return sawAScan ? answered : null;
}

/** Whether the editor's scan status says a scan, an import or a pending scan is under way. */
function editorIsScanning(status: OperationParams): boolean {
  return status['scanning'] === true || status['importing'] === true || status['pending'] === true;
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
 * The class cache rebuilt when the declarations on disk name a class it lacks, with the classes
 * the rebuild then listed. A rebuild leaves some out, such as a script extending itself, and
 * those are not rebuilt for again until the set changes, so a list no rebuild completes costs one
 * engine rather than one before every call. [param unreadable] rebuilds whatever the files say,
 * for a list an engine reported it could not read, which no reading of the files can tell.
 */
export async function rebuildStaleClasses(
  server: GodotServer,
  projectPath: string,
  unreadable = false,
): Promise<ClassRebuild> {
  // Calls sent together each find the same classes missing. Unshared, each starts its own rebuild
  // engine, waits for a slot of its own and writes the same cache file.
  const running = classCacheState(server).classRebuilds.get(projectPath);
  if (running !== undefined) {
    const joined = await running;
    if (!joined.ok) {
      return joined;
    }
    const after = await rebuildStaleClasses(server, projectPath);
    return after.ok ? { ok: true, listed: [...joined.listed, ...after.listed] } : after;
  }
  const rebuild = rebuildStaleClassesNow(server, projectPath, unreadable).finally(() => {
    classCacheState(server).classRebuilds.delete(projectPath);
  });
  classCacheState(server).classRebuilds.set(projectPath, rebuild);
  return await rebuild;
}

async function rebuildStaleClassesNow(
  server: GodotServer,
  projectPath: string,
  unreadable: boolean,
): Promise<ClassRebuild> {
  const stale = staleClassNames(projectPath);
  if (
    !unreadable &&
    (stale.length === 0 || stale.join('\n') === classCacheState(server).unlistedClasses.get(projectPath))
  ) {
    return { ok: true, listed: [] };
  }
  const outcome = await headlessOperation(server, REFRESH_CLASS_CACHE, {}, projectPath);
  if (!outcome.ok) {
    return { ok: false, outcome };
  }
  const left = staleClassNames(projectPath);
  if (left.length === 0) {
    classCacheState(server).unlistedClasses.delete(projectPath);
  } else {
    classCacheState(server).unlistedClasses.set(projectPath, left.join('\n'));
  }
  return { ok: true, listed: stale.filter((name) => !left.includes(name)) };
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

/**
 * Waits out a scan the editor open on this project is running, and the class cache write that
 * follows it, so a game is not started against a cache being rewritten.
 *
 * The editor rewrites `.godot/global_script_class_cache.cfg` a frame after it stops reporting a
 * scan, measured on 4.7.2, and a game reads the file as it boots. A start a few seconds after a
 * formatter rewrote scripts booted a game that resolved no global class at all, 95 "Could not
 * find type" errors, while the file read whole straight afterwards. The same start again booted
 * clean. So a scan that is running is waited for, and then the write: until the file is newer
 * than the scan's end, or until the write would have landed.
 *
 * Only an editor on this project can be asked, and one that cannot answer is not waited for:
 * the start is what the caller asked for, and this only decides when it happens.
 */
export async function untilTheEditorsScanIsWritten(
  server: GodotServer,
  projectPath: string,
): Promise<ScanWait> {
  if (!editorHasOpen(server, projectPath)) {
    return { waitedMs: 0, stillScanning: false };
  }
  // An editor's scan can take minutes, which a slot held between engines would idle through.
  return await withTheSlotFree(async () => await untilTheScanIsWritten(server, projectPath));
}

async function untilTheScanIsWritten(server: GodotServer, projectPath: string): Promise<ScanWait> {
  const started = Date.now();
  let sawAScan = false;
  let scanEndedAt: number | null = null;
  for (;;) {
    let status: OperationParams;
    try {
      status = asParams(await server.godotBridge.invokeTool('scan_status', {}));
    } catch {
      return { waitedMs: Date.now() - started, stillScanning: false };
    }
    const answered = Date.now();
    if (editorIsScanning(status)) {
      sawAScan = true;
      if (Date.now() - started >= scanWaitMs()) {
        return { waitedMs: Date.now() - started, stillScanning: true };
      }
      await new Promise((settle) => setTimeout(settle, 100));
      continue;
    }
    // Measured from when the answer came back, which is no earlier than when the addon read its
    // clock, so the end is never placed before it happened. Placed from when the question was
    // sent, an answer slow to arrive moved the end back by as long as it took, and a cache written
    // just before the scan ended, by the rebuild before this one, read as the editor's write
    // after it: the comparison then ran against a file the editor was about to replace. Placed
    // late, a write in that stretch is waited past to the end of the window, which costs up to
    // that window and still reads the right file.
    const since = readNumber(status, 'sinceScanFinishedMs');
    scanEndedAt = scanEndFrom(since, answered, sawAScan);
    break;
  }
  return await untilTheCacheIsWritten(projectPath, { started, sawAScan, scanEndedAt });
}

/** The wait for the editor's class cache to be written after the scan [param scan] saw end. */
async function untilTheCacheIsWritten(
  projectPath: string,
  scan: { readonly started: number; readonly sawAScan: boolean; readonly scanEndedAt: number | null },
): Promise<ScanWait> {
  const { started, sawAScan, scanEndedAt } = scan;
  let waitedForTheWrite = false;
  if (scanEndedAt !== null) {
    const writeDue = scanEndedAt + CACHE_WRITE_MS;
    while (Date.now() < writeDue && (cacheWrittenAt(projectPath) ?? 0) < scanEndedAt) {
      waitedForTheWrite = true;
      await new Promise((settle) => setTimeout(settle, 50));
    }
  }
  return {
    waitedMs: sawAScan || waitedForTheWrite ? Date.now() - started : 0,
    stillScanning: false,
  };
}
