/** Waiting for the scan of the editor and for its class list to be written. */

import { cacheWrittenAt, withAddonPathsCounted } from '../class-cache.js';
import { withTheSlotFree } from '../engine-slots.js';
import type { HeadlessOutcome } from '../headless.js';
import { waitFromEnv } from '../launch.js';
import type { GodotServer } from '../server.js';
import { asParams, type OperationParams, readNumber } from '../tool-args.js';
import { editorHasOpen } from './editor-connection.js';

/** The editor writes the cache a frame after the scan, so a read the instant it goes idle gets the file about to be replaced. */
export const CACHE_WRITE_MS = 2_000;

/**
 * How long a start waits for a scan before starting anyway and saying so. The rescan tool's default.
 * A caller who asked for a game is better served by one with a note than by a refusal.
 * GDHARNESS_SCAN_WAIT_MS sets another.
 */
export function scanWaitMs(): number {
  return waitFromEnv('GDHARNESS_SCAN_WAIT_MS', 30_000);
}

export interface ScanWait {
  readonly waitedMs: number;
  readonly stillScanning: boolean;
  readonly importedFirst?: ImportedFirst;
}

export interface ImportedFirst {
  readonly imported: readonly string[];
  readonly notImported: readonly unknown[];
  readonly uidsWritten: readonly string[];
  /** Outside a run's own limit, so this says where the rest of a longer call went. */
  readonly tookMs: number;
  readonly note?: string;
}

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

export function withEngineNote<T extends { readonly engineNote?: string }>(
  outcome: T,
  note: string | null,
): T {
  return note === null ? outcome : { ...outcome, engineNote: note };
}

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
 * What a caller is told about the wait for the editor's scan. A game's complaints are in
 * `editor_output` and a headless engine's in `engine_messages`, and a headless engine can write the
 * class cache that a running scan overwrites.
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

function scanEndFrom(since: number | undefined, answered: number, sawAScan: boolean): number | null {
  if (since !== undefined && since >= 0) {
    return answered - since;
  }
  return sawAScan ? answered : null;
}

function editorIsScanning(status: OperationParams): boolean {
  return status['scanning'] === true || status['importing'] === true || status['pending'] === true;
}

/**
 * Waits out the scan of an editor on this project and the class cache write after it, so a game
 * is not started against a cache being rewritten. An editor that cannot answer is not waited for.
 */
export async function untilTheEditorsScanIsWritten(
  server: GodotServer,
  projectPath: string,
): Promise<ScanWait> {
  if (!editorHasOpen(server, projectPath)) {
    return { waitedMs: 0, stillScanning: false };
  }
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
      await new Promise((settle) => {
        setTimeout(settle, 100);
      });
      continue;
    }
    // Measured from when the answer came back, never earlier than the addon's clock read. From the
    // question's send, a slow answer would move the end back and a cache written just before the scan
    // would read as the editor's write after it. Placed late costs at most the window.
    const since = readNumber(status, 'sinceScanFinishedMs');
    scanEndedAt = scanEndFrom(since, answered, sawAScan);
    break;
  }
  return await untilTheCacheIsWritten(projectPath, { started, sawAScan, scanEndedAt });
}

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
      await new Promise((settle) => {
        setTimeout(settle, 50);
      });
    }
  }
  return {
    waitedMs: sawAScan || waitedForTheWrite ? Date.now() - started : 0,
    stillScanning: false,
  };
}
