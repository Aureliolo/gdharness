import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  cpSync,
  type Dirent,
  existsSync,
  linkSync,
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
import { copyFile, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cacheHome } from './cache-home.js';
import { ownStart } from './file-lock.js';
import { realAsFarAsItExists } from './paths.js';
import { isRecord } from './records.js';
import { parseProjectGodot } from './resources.js';
import { tryTake } from './write-turns.js';

const NAME = 'shader_cache';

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

const DEPTH = 4;

const SHADER_CEILING = 4 * 1024 ** 3;

const RECORD = 'kept.json';

const RECORD_FORMAT = 2;

function keptHome(home: string): string {
  return join(home, 'pipeline-caches');
}

function keptFor(projectPath: string, home: string): string {
  const identity = layoutOf(projectPath);
  const key = createHash('sha256')
    .update(
      `${RECORD_FORMAT}|${identity === '' ? `path:${realAsFarAsItExists(resolve(projectPath))}` : `layout:${identity}`}`,
    )
    .digest('hex')
    .slice(0, 16);
  return join(keptHome(home), key);
}

const BUILDS = 'engine-builds.json';

function buildsIn(home: string): Record<string, string> {
  try {
    const read: unknown = JSON.parse(readFileSync(join(home, BUILDS), 'utf8'));
    return Object.fromEntries(
      Object.entries(isRecord(read) ? read : {}).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
  } catch {
    return {};
  }
}

const KEPT_BUILDS = 20;

function keepBuild(home: string, state: string, build: string): void {
  const file = join(home, BUILDS);
  const partial = `${file}.${String(process.pid)}`;
  try {
    mkdirSync(home, { recursive: true });
    const others = Object.entries(buildsIn(home)).filter(([known]) => known !== state);
    const kept = [...others, [state, build] as const].slice(-KEPT_BUILDS);
    writeFileSync(partial, JSON.stringify(Object.fromEntries(kept)));
    renameSync(partial, file);
  } catch {
    rmSync(partial, { force: true });
  }
}

const builds = new Map<string, string>();

const HASH_CHUNK = 4 * 1024 * 1024;

function engineBuild(godotPath: string, home: string): string | null {
  try {
    const engine = statSync(godotPath);
    const state = [resolve(godotPath), engine.size, engine.mtimeMs, engine.ctimeMs].join('|');
    const known = builds.get(state) ?? buildsIn(home)[state];
    if (known !== undefined) {
      builds.set(state, known);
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
    keepBuild(home, state, build);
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

export async function seedPipelineCache(
  user: string,
  projectPath: string,
  godotPath: string,
  home: string = cacheHome(),
  copy: SeedCopy = copyFile,
  link: LinkFile = linkSync,
): Promise<SeededFiles> {
  const seeded: Record<string, Stamp> = {};
  const kept = keptFor(projectPath, home);
  const lock = `${kept}.lock`;
  if (!existsSync(kept) && !existsSync(lock)) {
    return seeded;
  }
  let taken: { readonly from: string; readonly where: string } | null = null;
  try {
    taken = await underLock(lock, () => {
      const record = keptRecord(kept);
      if (
        record === null ||
        record.engine !== engineBuild(godotPath, home) ||
        record.layout !== layoutOf(projectPath) ||
        !existsSync(join(kept, NAME))
      ) {
        return null;
      }
      utimesSync(join(kept, RECORD), new Date(), new Date());
      snapshots += 1;
      const from = `${kept}.${String(process.pid)}.${String(Date.now())}${String(snapshots)}`;
      try {
        linkedTree(join(kept, NAME), join(from, NAME));
        linkedTree(join(kept, PIPELINES), join(from, PIPELINES));
      } catch (error) {
        rmSync(from, { recursive: true, force: true });
        throw error;
      }
      return { from, where: record.where };
    });
    if (taken !== null) {
      const shaders = join(user, taken.where);
      await seededTree(join(taken.from, NAME), shaders, link);
      const into = join(dirname(shaders), PIPELINES);
      for (const file of pipelineFilesIn(join(taken.from, PIPELINES))) {
        mkdirSync(into, { recursive: true });
        const partial = join(into, `${file}.seeding`);
        try {
          await copy(join(taken.from, PIPELINES, file), partial);
          renamed(partial, join(into, file));
        } finally {
          rmSync(partial, { force: true });
        }
        const stamp = stampOf(join(into, file));
        if (stamp !== null) {
          seeded[file] = stamp;
        }
      }
    }
  } catch {
    // A partial copy is a cache with fewer pipelines, which the engine fills in.
  } finally {
    if (taken !== null) {
      await rm(taken.from, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return seeded;
}

let snapshots = 0;

function linkedTree(from: string, to: string): void {
  if (!existsSync(from)) {
    return;
  }
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) {
      linkedTree(source, target);
    } else if (entry.isFile()) {
      linked(source, target);
    }
  }
}

function linked(source: string, target: string): void {
  try {
    linkSync(source, target);
  } catch {
    copyFileSync(source, target);
  }
}

// Godot writes a shader file in place only after failing to load it, so a link is safe to hand a run.
async function seededTree(from: string, to: string, link: LinkFile): Promise<void> {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) {
      await seededTree(source, target, link);
    } else if (entry.isFile()) {
      // Removed first: a copy onto a file already linked would write into the kept one.
      rmSync(target, { force: true });
      try {
        link(source, target);
      } catch {
        await copyFile(source, target);
      }
    }
  }
}

type LinkFile = (from: string, to: string) => void;

type SeedCopy = (from: string, to: string) => Promise<void>;

type CopyFile = (from: string, to: string) => void;

type RenameFile = (from: string, to: string) => void;

const HELD_BY_A_SCANNER = new Set(['EPERM', 'EACCES', 'EBUSY']);

const RENAME_WAIT_MS = 300;

const RENAME_LOOK_MS = 20;

function renamed(from: string, to: string, rename: RenameFile = renameSync): void {
  const deadline = Date.now() + RENAME_WAIT_MS;
  for (;;) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const code = isRecord(error) ? error['code'] : undefined;
      if (typeof code !== 'string' || !HELD_BY_A_SCANNER.has(code) || Date.now() > deadline) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_LOOK_MS);
    }
  }
}

type Stamp = readonly [number, number];

function stampOf(path: string): Stamp | null {
  try {
    const { size, mtimeMs } = statSync(path);
    return [size, mtimeMs];
  } catch {
    return null;
  }
}

export type SeededFiles = Readonly<Record<string, Stamp>>;

interface Listed {
  readonly left: string;
  readonly shaders: ReadonlyMap<string, number>;
  readonly pipelines: readonly string[];
}

export async function keepPipelineCache(
  user: string,
  projectPath: string,
  godotPath: string,
  home: string = cacheHome(),
  seeded: SeededFiles = {},
  copy: CopyFile = cpSync,
  rename: RenameFile = renameSync,
  ceiling: number = SHADER_CEILING,
): Promise<Listed | null> {
  const engine = engineBuild(godotPath, home);
  const where = cacheUnder(user);
  if (engine === null || where === null) {
    return null;
  }
  const kept = keptFor(projectPath, home);
  const left = join(user, where);
  try {
    const vulkan = join(dirname(left), PIPELINES);
    const all = pipelineFilesIn(vulkan);
    const files = all.filter((file) => {
      const was = seeded[file];
      const now = stampOf(join(vulkan, file));
      return was === undefined || now === null || was[0] !== now[0] || was[1] !== now[1];
    });
    const shaders = listing(left);
    const bytes = bytesIn(shaders);
    if (bytes === 0 && all.length === 0) {
      return null;
    }
    const listed = { left, shaders, pipelines: all.map((file) => join(vulkan, file)) };
    const made: Kept = {
      project: resolve(projectPath),
      engine,
      where: where.split(sep).join('/'),
      bytes,
      layout: layoutOf(projectPath),
    };
    const verdict = firstLook(kept, made, files, vulkan, shaders, ceiling);
    if (!verdict.whole && verdict.add.length === 0 && !verdict.changed) {
      return listed;
    }
    const building = `${kept}.${process.pid}.${Date.now()}`;
    mkdirSync(building, { recursive: true });
    gather(left, join(building, ADDED), verdict.add);
    for (const file of files) {
      mkdirSync(join(building, PIPELINES), { recursive: true });
      copy(join(vulkan, file), join(building, PIPELINES, file));
    }
    const held = await underLock(`${kept}.lock`, () => {
      const run = { files, all, left, vulkan, copy, shaders, ceiling, complete: verdict.whole };
      return !settled(kept, building, made, run) || swapped(building, kept, rename);
    });
    rmSync(building, { recursive: true, force: true });
    forgetUnused(home);
    return held === true ? listed : null;
  } catch {
    // Not kept, so the next run builds its pipelines again.
    return null;
  }
}

// Windows refuses to rename a folder while a run reads a file linked into it.
function swapped(building: string, kept: string, rename: RenameFile): boolean {
  const old = `${building}0`;
  const had = existsSync(kept);
  try {
    if (had) {
      renamed(kept, old, rename);
    }
  } catch {
    return false;
  }
  try {
    renamed(building, kept, rename);
  } catch {
    if (had) {
      renamed(old, kept, rename);
    }
    return false;
  }
  try {
    rmSync(old, { recursive: true, force: true });
  } catch {
    // Left for a later keep to sweep.
  }
  return true;
}

const CLAIM = '.gdharness-seed';

export async function claimPipelineCache(user: string): Promise<string | undefined> {
  const claim = randomUUID();
  const file = join(user, CLAIM);
  try {
    mkdirSync(user, { recursive: true });
    const written = await underLock(`${file}.lock`, () => {
      writeFileSync(file, claim);
      return true;
    });
    return written === true ? claim : undefined;
  } catch {
    return undefined;
  }
}

export async function returnPipelineCache(
  user: string,
  projectPath: string,
  godotPath: string,
  claim: string | undefined,
  seeded: SeededFiles = {},
  home: string = cacheHome(),
  ceiling: number = SHADER_CEILING,
): Promise<void> {
  const listed = await keepPipelineCache(
    user,
    projectPath,
    godotPath,
    home,
    seeded,
    cpSync,
    renameSync,
    ceiling,
  );
  if (listed === null || claim === undefined) {
    return;
  }
  const file = join(user, CLAIM);
  await underLock(`${file}.lock`, () => {
    if (readFileSync(file, 'utf8') !== claim) {
      return;
    }
    for (const [path, size] of listed.shaders) {
      if (stampOf(join(listed.left, path))?.[0] === size) {
        rmSync(join(listed.left, path), { force: true });
      }
    }
    for (const path of listed.pipelines) {
      rmSync(path, { force: true });
    }
  });
}

function sameFile(a: string, b: string): boolean {
  try {
    return statSync(a).size === statSync(b).size && readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

const ADDED = 'added';

interface Verdict {
  readonly whole: boolean;
  readonly add: readonly string[];
  readonly changed: boolean;
}

function firstLook(...asked: Parameters<typeof judge>): Verdict {
  try {
    return judge(...asked);
  } catch {
    return { whole: true, add: [...asked[4].keys()], changed: true };
  }
}

function judge(
  kept: string,
  made: Kept,
  files: readonly string[],
  vulkan: string,
  shaders: ReadonlyMap<string, number>,
  ceiling: number,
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
    changed:
      bytesIn(have) > ceiling ||
      files.some((file) => !sameFile(join(kept, PIPELINES, file), join(vulkan, file))),
  };
}

interface Run {
  readonly files: readonly string[];
  readonly all: readonly string[];
  readonly left: string;
  readonly vulkan: string;
  readonly copy: CopyFile;
  readonly shaders: ReadonlyMap<string, number>;
  readonly ceiling: number;
  readonly complete: boolean;
}

function settled(kept: string, building: string, made: Kept, run: Run): boolean {
  const verdict = judge(kept, made, run.files, run.vulkan, run.shaders, run.ceiling);
  if (!verdict.whole && verdict.add.length === 0 && !verdict.changed) {
    return false;
  }
  const added = join(building, ADDED);
  if (verdict.whole) {
    if (run.complete) {
      renamed(added, join(building, NAME));
    } else {
      rmSync(added, { recursive: true, force: true });
      cpSync(run.left, join(building, NAME), { recursive: true });
    }
    for (const file of run.all.filter((name) => !run.files.includes(name))) {
      mkdirSync(join(building, PIPELINES), { recursive: true });
      run.copy(join(run.vulkan, file), join(building, PIPELINES, file));
    }
    const bytes = trimmed(join(building, NAME), run.ceiling);
    writeFileSync(join(building, RECORD), JSON.stringify({ ...made, bytes }));
    return true;
  }
  const shaders = join(building, NAME);
  linkedTree(join(kept, NAME), shaders);
  for (const path of verdict.add) {
    mkdirSync(dirname(join(shaders, path)), { recursive: true });
    if (existsSync(join(added, path))) {
      renamed(join(added, path), join(shaders, path));
    } else {
      rmSync(join(shaders, path), { force: true });
      cpSync(join(run.left, path), join(shaders, path));
    }
  }
  rmSync(added, { recursive: true, force: true });
  for (const file of pipelineFilesIn(join(kept, PIPELINES))) {
    if (!run.files.includes(file)) {
      mkdirSync(join(building, PIPELINES), { recursive: true });
      linked(join(kept, PIPELINES, file), join(building, PIPELINES, file));
    }
  }
  const record = keptRecord(kept);
  writeFileSync(
    join(building, RECORD),
    JSON.stringify({ ...made, where: record?.where ?? made.where, bytes: trimmed(shaders, run.ceiling) }),
  );
  return true;
}

function trimmed(folder: string, ceiling: number): number {
  const sizes = listing(folder);
  let total = bytesIn(sizes);
  if (total > ceiling) {
    const oldest = [...sizes]
      .map(([path, size]) => ({ path: join(folder, path), size }))
      .map((file) => ({ ...file, written: statSync(file.path).mtimeMs }))
      .toSorted((a, b) => a.written - b.written);
    for (const { path, size } of oldest) {
      if (total <= ceiling) {
        break;
      }
      rmSync(path, { force: true });
      total -= size;
    }
  }
  return total;
}

const LOCK_WAIT_MS = 10_000;

const LOCK_LOOK_MS = 20;

async function underLock<T>(lock: string, swap: () => T): Promise<T | null> {
  const holder = JSON.stringify({ pid: process.pid, started: ownStart() });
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
