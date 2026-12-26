import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { cachedClasses, staleAgainst } from './class-cache.js';
import { type EngineEnd, exitNamed } from './engine-end.js';
import { watchedEngine } from './engine-launch.js';
import type { EngineRun } from './engine-run.js';
import { GameLog } from './game-log.js';
import { type ImportOutcome, runImport } from './headless.js';
import { staleImports } from './import-freshness.js';
import { unlistedExtensions } from './library-copies.js';
import { readLog } from './log-read.js';
import { named, type RunPrinted } from './run-printed.js';
import { readRun } from './run-read.js';
import { versionFault } from './suite-judge.js';
import type { Launch } from './suite-launch.js';

export function importFault(printed: RunPrinted): string | null {
  const first = printed.errors[0];
  if (first === undefined) {
    return null;
  }
  const warnings = printed.errors.filter((error) => error.warning).length;
  const errors = printed.errors.length - warnings;
  const counted = [
    ...(errors === 0 ? [] : [errors === 1 ? 'an engine error' : `${String(errors)} engine errors`]),
    ...(warnings === 0 ? [] : [warnings === 1 ? 'an engine warning' : `${String(warnings)} engine warnings`]),
  ].join(' and ');
  return `it printed ${counted}, the first ${first.warning ? 'warning' : 'error'} ${JSON.stringify(first.text)}`;
}

export async function importNeeded(
  projectPath: string,
  sources?: ReadonlyMap<string, string>,
): Promise<string | null> {
  const cached = cachedClasses(projectPath);
  if (cached === null) {
    return 'The project has never been imported, so it is imported first.';
  }
  const unlisted = unlistedExtensions(projectPath);
  if (unlisted.length > 0) {
    return `No import has listed the project's extensions, ${named(unlisted)}, so the engine would load none of them, and the project is imported first.`;
  }
  const uncached = staleAgainst(cached, projectPath, sources).toSorted();
  if (uncached.length > 0) {
    return `The class cache does not list ${named(uncached)} where the scripts declare ${uncached.length === 1 ? 'it' : 'them'}, so the project is imported first.`;
  }
  const behind = await staleImports(projectPath);
  const [only] = behind;
  if (only !== undefined && behind.length === 1) {
    return `The import of ${only.path} is out of date, since ${only.reason}, so the project is imported first.`;
  }
  if (behind.length > 1) {
    return `The imports of ${named(behind.map((one) => one.path).toSorted())} are out of date, so the project is imported first.`;
  }
  return null;
}

export async function importProject(launch: Launch, known = false): Promise<string | null> {
  if (!known && (await importNeeded(launch.projectPath)) === null) {
    console.log('The import was skipped: every imported file and the class cache are current.');
    return null;
  }
  const directory = join(launch.runDirectory, 'import');
  mkdirSync(join(directory, 'user'), { recursive: true });
  const log = join(directory, 'import.log');
  const lock = await launch.slots.take();
  try {
    let last: EngineEnd = { code: null, signal: null, ended: null };
    const watched = async (args: readonly string[]): Promise<EngineEnd> => {
      last = await watchedEngine(launch, lock, args, directory, log, launch.silenceFloorSeconds);
      return last;
    };
    const imported = await suiteImport(launch.godotPath, launch.projectPath, importStartOf(watched, log));
    if (imported.extensionsListed !== undefined) {
      console.log(
        `Wrote .godot/extension_list.cfg naming ${named(imported.extensionsListed)}, so the import loads them.`,
      );
    }
    const where = `and everything it printed is in ${launch.logs.named(log)}`;
    const end = importEnd(last);
    if (end !== null) {
      return `${end}, ${where}`;
    }
    // Godot's import exits 0 whatever it printed, so the whole log is read.
    const printed = readRun(readLog(log));
    const wrongEngine =
      launch.godotVersion === null ? null : versionFault(printed.engineVersion, launch.godotVersion);
    if (wrongEngine !== null) {
      return `${wrongEngine}, ${where}`;
    }
    if (!imported.ok) {
      return `${imported.message} ${where}`;
    }
    const fault = importFault(printed);
    return fault === null ? null : `${fault}, ${where}`;
  } finally {
    launch.slots.release(lock);
  }
}

export function importStartOf(
  watched: (args: readonly string[]) => Promise<EngineEnd>,
  log: string,
): (args: readonly string[]) => Promise<EngineRun> {
  return async (args) => {
    const ended = await watched(args);
    const printed = new GameLog();
    printed.append('stdout', readLog(log));
    printed.finish();
    return { log: printed, exitCode: ended.code, exitSignal: ended.signal, failure: ended.ended };
  };
}

export async function suiteImport(
  godotPath: string,
  projectPath: string,
  engine: (args: readonly string[]) => Promise<EngineRun>,
): Promise<ImportOutcome> {
  return await runImport(godotPath, projectPath, {
    forcing: (await staleImports(projectPath)).map((one) => one.path),
    engine,
  });
}

export function importEnd(ended: EngineEnd): string | null {
  if (ended.ended !== null) {
    return ended.ended;
  }
  if (ended.code === null) {
    return `the engine was ended by ${ended.signal ?? 'a signal'}`;
  }
  return ended.code === 0 ? null : `the engine exited ${exitNamed(ended.code)}`;
}
