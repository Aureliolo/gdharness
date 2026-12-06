import { createHash } from 'node:crypto';
import {
  closeSync,
  cpSync,
  type Dirent,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cacheHome } from './cache-home.js';
import { ownStart } from './file-lock.js';
import { realAsFarAsItExists } from './paths.js';
import { isRecord } from './records.js';
import { parseProjectGodot } from './resources.js';
import { tryTake } from './write-turns.js';

/**
 * A test run's engine has its own user://, where Godot keeps the shader cache, so a cold drawing
 * engine recompiled every shader. The cache is kept per project and handed to the next run on the
 * same engine build, copied rather than shared since runs go side by side.
 */
const NAME = 'shader_cache';

/**
 * The Vulkan driver's pipeline cache (user://vulkan/pipelines.<method>.<device>.cache) travels with
 * the shader cache, since building it cold costs a first draw two to nine seconds. The editor's
 * `.editor.cache` is not a game's. The engine judges validity itself.
 */
const PIPELINES = 'vulkan';

const PIPELINE_FILE = /^pipelines\..+\.cache$/;

const EDITOR_PIPELINE_SUFFIX = '.editor.cache';

function pipelineFilesIn(folder: string): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((e) => e.isFile() && PIPELINE_FILE.test(e.name) && !e.name.endsWith(EDITOR_PIPELINE_SUFFIX))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** How deep under a run's user folder the cache is looked for: Godot/app_userdata/<name>/. */
const DEPTH = 4;

const RECORD = 'kept.json';

/**
 * Raised whenever the record's reading changes. A server of another release reads this one's record
 * as another build's and replaces the set whole, and a gate trying a newer release runs beside a
 * game's builders on the older one, so each reading keeps its own set.
 */
const RECORD_FORMAT = 2;

function keptHome(home: string): string {
  return join(home, 'pipeline-caches');
}

function keptFor(projectPath: string, home: string): string {
  // The engine picks user:// by these settings, so a fresh checkout of a game shares its cache. The
  // path, as the file system spells it, stands in only when the project file is unreadable.
  const identity = layoutOf(projectPath);
  const key = createHash('sha256')
    .update(
      `${RECORD_FORMAT}|${identity === '' ? `path:${realAsFarAsItExists(resolve(projectPath))}` : `layout:${identity}`}`,
    )
    .digest('hex')
    .slice(0, 16);
  return join(keptHome(home), key);
}

const builds = new Map<string, string>();

const HASH_CHUNK = 4 * 1024 * 1024;

/**
 * The engine build as its bytes, since each checkout of a game may carry its own copy of the same
 * Godot at its own path and time. Hashed once per file state in a server's life.
 */
function engineBuild(godotPath: string): string | null {
  try {
    const engine = statSync(godotPath);
    const state = [resolve(godotPath), engine.size, engine.mtimeMs].join('|');
    const known = builds.get(state);
    if (known !== undefined) {
      return known;
    }
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(HASH_CHUNK);
    const fd = openSync(godotPath, 'r');
    try {
      for (let read = readSync(fd, chunk); read > 0; read = readSync(fd, chunk)) {
        hash.update(chunk.subarray(0, read));
      }
    } finally {
      closeSync(fd);
    }
    const build = `${engine.size}|${hash.digest('hex')}`;
    builds.set(state, build);
    return build;
  } catch {
    return null;
  }
}

function cacheUnder(user: string): string | null {
  return findCache(user, user, DEPTH);
}

function findCache(user: string, folder: string, depth: number): string | null {
  let entries: Dirent[];
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name === NAME) {
      return relative(user, join(folder, entry.name));
    }
  }
  if (depth === 0) {
    return null;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const found = findCache(user, join(folder, entry.name), depth - 1);
      if (found !== null) {
        return found;
      }
    }
  }
  return null;
}

/** Every file under [param folder] by its path there, with forward slashes, and its size. */
function listing(folder: string): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const entry of readdirSync(folder, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) {
      const path = join(entry.parentPath, entry.name);
      sizes.set(relative(folder, path).split(sep).join('/'), statSync(path).size);
    }
  }
  return sizes;
}

function bytesIn(sizes: ReadonlyMap<string, number>): number {
  return [...sizes.values()].reduce((total, size) => total + size, 0);
}

function gather(from: string, into: string, paths: readonly string[]): void {
  for (const path of paths) {
    mkdirSync(dirname(join(into, path)), { recursive: true });
    cpSync(join(from, path), join(into, path));
  }
}

interface Kept {
  readonly project: string;
  readonly engine: string;
  readonly where: string;
  readonly bytes: number;
  readonly layout: string;
}

/**
 * The project's settings that decide which folder under the user data its engine reads, as the
 * project file spells them, plus a hash of `override.cfg`. A cache kept under another name is in a
 * folder the engine no longer reads.
 */
function layoutOf(projectPath: string): string {
  try {
    const application =
      parseProjectGodot(readFileSync(join(projectPath, 'project.godot'), 'utf8'))['application'] ?? {};
    return JSON.stringify([
      application['config/name'],
      application['config/use_custom_user_dir'],
      application['config/custom_user_dir_name'],
      overrideOf(projectPath),
    ]);
  } catch {
    return '';
  }
}

function overrideOf(projectPath: string): string {
  try {
    return createHash('sha256')
      .update(readFileSync(join(projectPath, 'override.cfg')))
      .digest('hex');
  } catch {
    return '';
  }
}

function keptRecord(kept: string): Kept | null {
  try {
    const record: unknown = JSON.parse(readFileSync(join(kept, RECORD), 'utf8'));
    if (!isRecord(record)) {
      return null;
    }
    const { project, engine, where, bytes, layout } = record;
    if (
      typeof project !== 'string' ||
      typeof engine !== 'string' ||
      typeof where !== 'string' ||
      typeof bytes !== 'number'
    ) {
      return null;
    }
    return { project, engine, where, bytes, layout: typeof layout === 'string' ? layout : '' };
  } catch {
    return null;
  }
}

/**
 * Puts the cache kept for [param projectPath] into [param user] when the same engine build made it.
 * Taken under the swap's lock, so whole old or whole new. Any failure or a lock not had in time
 * leaves the run to build cold.
 */
export async function seedPipelineCache(
  user: string,
  projectPath: string,
  godotPath: string,
  home: string = cacheHome(),
  copy: CopyFile = cpSync,
): Promise<SeededFiles> {
  const seeded: Record<string, Stamp> = {};
  const kept = keptFor(projectPath, home);
  const lock = `${kept}.lock`;
  // A swap removes the kept folder for a moment, under the lock, so a lock file also means a cache.
  if (!existsSync(kept) && !existsSync(lock)) {
    return seeded;
  }
  try {
    await underLock(lock, () => {
      const record = keptRecord(kept);
      if (
        record === null ||
        record.engine !== engineBuild(godotPath) ||
        record.layout !== layoutOf(projectPath) ||
        !existsSync(join(kept, NAME))
      ) {
        return;
      }
      // Age is judged by this touch, so a cache a run still seeds from is never forgotten.
      utimesSync(join(kept, RECORD), new Date(), new Date());
      const shaders = join(user, record.where);
      cpSync(join(kept, NAME), shaders, { recursive: true });
      const into = join(dirname(shaders), PIPELINES);
      for (const file of pipelineFilesIn(join(kept, PIPELINES))) {
        // Renamed into place, so the engine never reads a half-copied file.
        mkdirSync(into, { recursive: true });
        const partial = join(into, `${file}.seeding`);
        try {
          copy(join(kept, PIPELINES, file), partial);
          renameSync(partial, join(into, file));
        } finally {
          rmSync(partial, { force: true });
        }
        const stamp = stampOf(join(into, file));
        if (stamp !== null) {
          seeded[file] = stamp;
        }
      }
    });
  } catch {
    // A partial copy is a cache with fewer pipelines, which the engine fills in.
  }
  return seeded;
}

type CopyFile = (from: string, to: string) => void;

type Stamp = readonly [number, number];

function stampOf(path: string): Stamp | null {
  try {
    const { size, mtimeMs } = statSync(path);
    return [size, mtimeMs];
  } catch {
    return null;
  }
}

/**
 * The pipeline files a seed put in a run's folder and how they stood, by name. The run's keep uses
 * them to tell a file the run's engine wrote from the seeded copy it left alone.
 */
export type SeededFiles = Readonly<Record<string, Stamp>>;

/**
 * Keeps the pipeline cache a run left in [param user] for the next run of [param projectPath]. It
 * replaces the kept one when another engine build made that, and otherwise adds to it as
 * [function settled] says. Caches nothing has seeded or kept for a month go at the same time.
 */
export async function keepPipelineCache(
  user: string,
  projectPath: string,
  godotPath: string,
  home: string = cacheHome(),
  seeded: SeededFiles = {},
  copy: CopyFile = cpSync,
): Promise<void> {
  const engine = engineBuild(godotPath);
  const where = cacheUnder(user);
  if (engine === null || where === null) {
    return;
  }
  const kept = keptFor(projectPath, home);
  const left = join(user, where);
  try {
    const vulkan = join(dirname(left), PIPELINES);
    const all = pipelineFilesIn(vulkan);
    // A seeded file the engine left alone says nothing about the pipelines this run built.
    const files = all.filter((file) => {
      const was = seeded[file];
      const now = stampOf(join(vulkan, file));
      return was === undefined || now === null || was[0] !== now[0] || was[1] !== now[1];
    });
    const shaders = listing(left);
    const bytes = bytesIn(shaders);
    if (bytes === 0 && all.length === 0) {
      return;
    }
    const made: Kept = {
      project: resolve(projectPath),
      engine,
      where: where.split(sep).join('/'),
      bytes,
      layout: layoutOf(projectPath),
    };
    // Decided before anything is copied or locked, since most runs are seeded and add nothing.
    const verdict = judge(kept, made, files, vulkan, shaders);
    if (!verdict.whole && verdict.add.length === 0 && !verdict.changed) {
      return;
    }
    // Built beside the kept one and swapped in whole, so a seeding run copies the old or the new,
    // never half of each.
    const building = `${kept}.${process.pid}.${Date.now()}`;
    mkdirSync(building, { recursive: true });
    gather(left, join(building, ADDED), verdict.add);
    for (const file of files) {
      mkdirSync(join(building, PIPELINES), { recursive: true });
      copy(join(vulkan, file), join(building, PIPELINES, file));
    }
    // The copy takes a while and runs go side by side, so the kept one is judged again under the
    // lock: a run that finished meanwhile may have added the same files or replaced the set.
    const swapped = await underLock(`${kept}.lock`, () => {
      const run = { files, all, left, vulkan, copy, shaders, complete: verdict.whole };
      if (!settled(kept, building, made, run)) {
        return false;
      }
      rmSync(kept, { recursive: true, force: true });
      try {
        renameSync(building, kept);
      } catch {
        return false;
      }
      return true;
    });
    if (swapped !== true) {
      rmSync(building, { recursive: true, force: true });
    }
    forgetUnused(home);
  } catch {
    // Not kept, so the next run builds its pipelines again.
  }
}

function sameFile(a: string, b: string): boolean {
  try {
    return statSync(a).size === statSync(b).size && readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

/** Where a keep gathers the shader files it adds, beside the kept set's own folder. */
const ADDED = 'added';

interface Verdict {
  /** The kept set is another engine build's, or under another folder name, or gone: replace it. */
  readonly whole: boolean;
  /** The shader files, by path, the kept set lacks or holds at another size. */
  readonly add: readonly string[];
  readonly changed: boolean;
}

/**
 * What a run adds to the set kept in [param kept]. Every shader file the kept set lacks counts, so
 * runs of different suites leave the union, and one the kept set holds at another size is the run's
 * copy, since its engine ended normally. A pipeline file counts when it differs from the kept one of
 * its name, since an engine that refuses a seeded file writes a smaller valid one.
 */
function judge(
  kept: string,
  made: Kept,
  files: readonly string[],
  vulkan: string,
  shaders: ReadonlyMap<string, number>,
): Verdict {
  const record = keptRecord(kept);
  if (
    record === null ||
    record.engine !== made.engine ||
    record.layout !== made.layout ||
    !existsSync(join(kept, NAME))
  ) {
    return { whole: true, add: [...shaders.keys()], changed: true };
  }
  const have = listing(join(kept, NAME));
  return {
    whole: false,
    add: [...shaders].filter(([path, size]) => have.get(path) !== size).map(([path]) => path),
    changed: files.some((file) => !sameFile(join(kept, PIPELINES, file), join(vulkan, file))),
  };
}

interface Run {
  readonly files: readonly string[];
  readonly all: readonly string[];
  readonly left: string;
  readonly vulkan: string;
  readonly copy: CopyFile;
  readonly shaders: ReadonlyMap<string, number>;
  /** The files gathered beside the building set are the whole shader cache. */
  readonly complete: boolean;
}

/**
 * Judges again with the lock held and makes [param building] what replaces [param kept]. Answers
 * false when the kept set needs no change. Only the shader files the kept set gained meanwhile are
 * copied here. A pipeline file the run's engine did not write stays as kept.
 */
function settled(kept: string, building: string, made: Kept, run: Run): boolean {
  const verdict = judge(kept, made, run.files, run.vulkan, run.shaders);
  if (!verdict.whole && verdict.add.length === 0 && !verdict.changed) {
    return false;
  }
  const added = join(building, ADDED);
  if (verdict.whole) {
    if (run.complete) {
      renameSync(added, join(building, NAME));
    } else {
      rmSync(added, { recursive: true, force: true });
      cpSync(run.left, join(building, NAME), { recursive: true });
    }
    for (const file of run.all.filter((name) => !run.files.includes(name))) {
      mkdirSync(join(building, PIPELINES), { recursive: true });
      run.copy(join(run.vulkan, file), join(building, PIPELINES, file));
    }
    writeFileSync(join(building, RECORD), JSON.stringify(made));
    return true;
  }
  const shaders = join(building, NAME);
  renameSync(join(kept, NAME), shaders);
  for (const path of verdict.add) {
    mkdirSync(dirname(join(shaders, path)), { recursive: true });
    if (existsSync(join(added, path))) {
      renameSync(join(added, path), join(shaders, path));
    } else {
      cpSync(join(run.left, path), join(shaders, path));
    }
  }
  rmSync(added, { recursive: true, force: true });
  for (const file of pipelineFilesIn(join(kept, PIPELINES))) {
    if (!run.files.includes(file)) {
      mkdirSync(join(building, PIPELINES), { recursive: true });
      renameSync(join(kept, PIPELINES, file), join(building, PIPELINES, file));
    }
  }
  const record = keptRecord(kept);
  writeFileSync(
    join(building, RECORD),
    JSON.stringify({ ...made, where: record?.where ?? made.where, bytes: bytesIn(listing(shaders)) }),
  );
  return true;
}

const LOCK_WAIT_MS = 10_000;

let ownStarted: Promise<number> | undefined;

const LOCK_LOOK_MS = 20;

/**
 * Runs [param swap] holding the lock file [param lock], or answers null when it could not be had in
 * time. A lock whose holder has gone is taken over.
 */
async function underLock<T>(lock: string, swap: () => T): Promise<T | null> {
  // Read once, since on Windows each read is a query of its own.
  ownStarted ??= ownStart();
  const holder = JSON.stringify({ pid: process.pid, started: await ownStarted });
  const starts = new Map<number, number | undefined>();
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!(await tryTake(lock, holder, starts))) {
    if (Date.now() > deadline) {
      return null;
    }
    await delay(LOCK_LOOK_MS);
  }
  try {
    return swap();
  } finally {
    rmSync(lock, { force: true });
  }
}

const BUILDING = /^[0-9a-f]{16}\.\d+\.\d+$/;

const BUILDING_ABANDONED_MS = 60 * 60 * 1000;

const UNUSED_MS = 30 * 24 * 60 * 60 * 1000;

function forgetUnused(home: string): void {
  for (const entry of readdirSync(keptHome(home), { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const folder = join(keptHome(home), entry.name);
    if (BUILDING.test(entry.name)) {
      if (Date.now() - statSync(folder).mtimeMs > BUILDING_ABANDONED_MS) {
        rmSync(folder, { recursive: true, force: true });
      }
      continue;
    }
    if (entry.name.includes('.')) {
      continue;
    }
    try {
      if (Date.now() - statSync(join(folder, RECORD)).mtimeMs > UNUSED_MS) {
        rmSync(folder, { recursive: true, force: true });
      }
    } catch {
      // No record is a swap in flight or not ours.
    }
  }
}
