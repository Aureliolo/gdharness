import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { watchedEngine } from '../../src/engine-launch.js';
import { ownStart } from '../../src/file-lock.js';
import { keepPipelineCache, seedPipelineCache } from '../../src/pipeline-cache.js';
import { spawnHidden } from '../../src/spawn.js';
import { get, text } from '../support/json.js';
import { jsonOf } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS, windowedRunRefused } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { type ToolCall, withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

/**
 * The pipeline cache one run leaves in its user:// is handed to the next run of the same project on
 * the same engine build, so a drawing suite does not rebuild it cold. A run that built fewer
 * files than the kept cache holds adds nothing to it.
 */
export async function testAPipelineCacheIsCarriedToTheNextRun(): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-pipelines-'));
  try {
    const home = join(scratch, 'home');
    const project = join(scratch, 'game');
    const godot = join(scratch, 'godot.exe');
    const other = join(scratch, 'other.exe');
    mkdirSync(project);
    writeFileSync(godot, 'engine');
    writeFileSync(other, 'another engine');
    const where = join('Godot', 'app_userdata', 'Game', 'shader_cache');
    const run = async (name: string, bytes: number | null): Promise<string> => {
      const user = join(scratch, name, 'user');
      mkdirSync(join(user, 'Godot', 'app_userdata', 'Game'), { recursive: true });
      await seedPipelineCache(user, project, godot, home);
      if (bytes !== null) {
        mkdirSync(join(user, where), { recursive: true });
        writeFileSync(join(user, where, 'pipelines.cache'), 'x'.repeat(bytes));
      }
      return user;
    };
    const cached = (user: string): string | null =>
      existsSync(join(user, where, 'pipelines.cache'))
        ? readFileSync(join(user, where, 'pipelines.cache'), 'utf8')
        : null;

    const first = await run('first', null);
    assert.equal(cached(first), null, 'the first run starts with no cache');
    mkdirSync(join(first, where), { recursive: true });
    writeFileSync(join(first, where, 'pipelines.cache'), 'x'.repeat(100));
    await keepPipelineCache(first, project, godot, home);

    const second = join(scratch, 'second', 'user');
    await seedPipelineCache(second, project, godot, home);
    assert.equal(
      cached(second)?.length,
      100,
      'the next run starts with what the first left, where it left it',
    );

    const headless = await run('headless', null);
    rmSync(join(headless, where), { recursive: true, force: true });
    await keepPipelineCache(headless, project, godot, home);
    const third = join(scratch, 'third', 'user');
    await seedPipelineCache(third, project, godot, home);
    assert.equal(cached(third)?.length, 100, 'a run with no cache leaves the kept cache');

    // The same file at another size is the run's copy, whichever is larger.
    const fewer = await run('fewer', 40);
    await keepPipelineCache(fewer, project, godot, home);
    const smaller = join(scratch, 'smaller', 'user');
    await seedPipelineCache(smaller, project, godot, home);
    assert.equal(cached(smaller)?.length, 40, 'a file at another size is the run copy');

    const more = await run('more', 200);
    await keepPipelineCache(more, project, godot, home);
    const fourth = join(scratch, 'fourth', 'user');
    await seedPipelineCache(fourth, project, godot, home);
    assert.equal(cached(fourth)?.length, 200, 'a run that built more replaces it');

    const elsewhere = join(scratch, 'elsewhere', 'user');
    await seedPipelineCache(elsewhere, project, other, home);
    assert.equal(cached(elsewhere), null, 'another engine build is handed nothing');

    // One copy per project: a smaller cache from another engine build replaces the kept one, since
    // the old build's is good for nothing once the project moves on.
    mkdirSync(join(elsewhere, where), { recursive: true });
    writeFileSync(join(elsewhere, where, 'pipelines.cache'), 'y'.repeat(10));
    await keepPipelineCache(elsewhere, project, other, home);
    const kept = join(home, 'pipeline-caches');
    assert.equal(readdirSync(kept).length, 1, `one kept cache: ${readdirSync(kept).join(', ')}`);
    const onOther = join(scratch, 'on-other', 'user');
    await seedPipelineCache(onOther, project, other, home);
    assert.equal(cached(onOther), 'y'.repeat(10), 'the other build is handed its own cache');

    // A cache unused for over 30 days goes at the next keep of any project.
    const unused = join(scratch, 'unused');
    mkdirSync(unused);
    const unusedRun = join(scratch, 'unused-run', 'user');
    mkdirSync(join(unusedRun, where), { recursive: true });
    writeFileSync(join(unusedRun, where, 'pipelines.cache'), 'z');
    await keepPipelineCache(unusedRun, unused, godot, home);
    assert.equal(readdirSync(kept).length, 2, readdirSync(kept).join(', '));
    rmSync(unused, { recursive: true });
    await keepPipelineCache(more, project, godot, home);
    assert.equal(readdirSync(kept).length, 2, 'a gone project folder does not forget its cache');
    for (const entry of readdirSync(kept)) {
      const record = join(kept, entry, 'kept.json');
      if (readFileSync(record, 'utf8').includes(basename(unused))) {
        const old = new Date(Date.now() - 31 * 86_400_000);
        utimesSync(record, old, old);
      }
    }
    await keepPipelineCache(more, project, other, home);
    assert.equal(readdirSync(kept).length, 1, `the unused cache is removed: ${readdirSync(kept).join(', ')}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * One project is one kept cache however its folder is spelled, and a copy a keep left unfinished
 * is swept once it is old, while one a keep is still building is left.
 */
export async function testAPipelineCacheIsKeptPerFolderAndLeftoversAreSwept(): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-pipelines-'));
  try {
    const home = join(scratch, 'home');
    const project = join(scratch, 'my game');
    const linked = join(scratch, 'linked');
    const godot = join(scratch, 'godot.exe');
    mkdirSync(project);
    symlinkSync(project, linked, 'junction');
    writeFileSync(godot, 'engine');
    const where = join('Godot', 'app_userdata', 'Game', 'shader_cache');
    const left = join(scratch, 'left', 'user');
    mkdirSync(join(left, where), { recursive: true });
    writeFileSync(join(left, where, 'pipelines.cache'), 'x'.repeat(50));
    await keepPipelineCache(left, project, godot, home);

    const spellings = [
      linked,
      `${project}${sep}`,
      join(project, '..', 'my game'),
      ...(process.platform === 'win32' ? [project.toUpperCase(), project.replaceAll('\\', '/')] : []),
    ];
    for (const spelled of spellings) {
      const user = join(scratch, 'seeded', 'user');
      rmSync(join(scratch, 'seeded'), { recursive: true, force: true });
      mkdirSync(user, { recursive: true });
      await seedPipelineCache(user, spelled, godot, home);
      assert.equal(
        existsSync(join(user, where, 'pipelines.cache'))
          ? readFileSync(join(user, where, 'pipelines.cache'), 'utf8').length
          : null,
        50,
        `a run given the project as ${spelled} is seeded`,
      );
    }

    const kept = join(home, 'pipeline-caches');
    const [key] = readdirSync(kept);
    assert.ok(key !== undefined);
    const stale = join(kept, `${key}.4242.1700000000000`);
    const building = join(kept, `${key}.4243.1700000000001`);
    for (const folder of [stale, building]) {
      mkdirSync(join(folder, 'shader_cache'), { recursive: true });
    }
    const longAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(stale, longAgo, longAgo);
    const more = join(scratch, 'more', 'user');
    mkdirSync(join(more, where), { recursive: true });
    writeFileSync(join(more, where, 'pipelines.cache'), 'x'.repeat(80));
    await keepPipelineCache(more, project, godot, home);
    assert.deepEqual(
      readdirSync(kept).toSorted(),
      [key, basename(building)].toSorted(),
      'the old unfinished copy is swept, the recent one and the kept cache stay',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A run's user folder with a shader cache and, for [param pipelines], the Vulkan driver's files. */
function pipelineRunIn(
  folder: string,
  shaderBytes: number,
  pipelines: Readonly<Record<string, Buffer>> | null,
  app = 'Game',
): string {
  const data = join(folder, 'user', 'Godot', 'app_userdata', app);
  mkdirSync(join(data, 'shader_cache'), { recursive: true });
  writeFileSync(join(data, 'shader_cache', 'a.bin'), 'x'.repeat(shaderBytes));
  if (pipelines !== null) {
    mkdirSync(join(data, 'vulkan'), { recursive: true });
    for (const [name, bytes] of Object.entries(pipelines)) {
      writeFileSync(join(data, 'vulkan', name), bytes);
    }
  }
  return join(folder, 'user');
}

function pipelineFilesOf(user: string, app = 'Game'): Record<string, Buffer> {
  const vulkan = join(user, 'Godot', 'app_userdata', app, 'vulkan');
  if (!existsSync(vulkan)) {
    return {};
  }
  return Object.fromEntries(readdirSync(vulkan).map((name) => [name, readFileSync(join(vulkan, name))]));
}

/**
 * The Vulkan driver's pipeline cache files are kept and seeded with the shader cache, byte for
 * byte, a torn one included since the engine judges it. The editor's file is left out, and another
 * engine build is handed none.
 */
export async function testAVulkanPipelineCacheFileIsKeptAndSeededByteForByte(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-vulkan-'));
  try {
    const home = join(scratch, 'home');
    const project = join(scratch, 'game');
    const godot = join(scratch, 'godot.exe');
    const other = join(scratch, 'other.exe');
    mkdirSync(project);
    writeFileSync(godot, 'engine');
    writeFileSync(other, 'another engine');
    const whole = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 31) % 256));
    const torn = whole.subarray(0, 1234);
    const run = pipelineRunIn(join(scratch, 'run'), 10, {
      'pipelines.forward_plus.NVIDIA GeForce RTX 4090.cache': whole,
      'pipelines.mobile.Other GPU.cache': torn,
      'pipelines.forward_plus.NVIDIA GeForce RTX 4090.editor.cache': Buffer.from('editor'),
      'notes.txt': Buffer.from('not a pipeline cache'),
    });
    await keepPipelineCache(run, project, godot, home);

    const next = join(scratch, 'next', 'user');
    await seedPipelineCache(next, project, godot, home);
    const seeded = pipelineFilesOf(next);
    assert.deepEqual(Object.keys(seeded).toSorted(), [
      'pipelines.forward_plus.NVIDIA GeForce RTX 4090.cache',
      'pipelines.mobile.Other GPU.cache',
    ]);
    assert.ok(seeded['pipelines.forward_plus.NVIDIA GeForce RTX 4090.cache']?.equals(whole), 'byte for byte');
    assert.ok(seeded['pipelines.mobile.Other GPU.cache']?.equals(torn), 'a torn file is copied as it is');
    assert.ok(
      existsSync(join(next, 'Godot', 'app_userdata', 'Game', 'shader_cache', 'a.bin')),
      'the shader cache comes with them',
    );

    const elsewhere = join(scratch, 'elsewhere', 'user');
    await seedPipelineCache(elsewhere, project, other, home);
    assert.deepEqual(pipelineFilesOf(elsewhere), {}, 'another engine build is handed no pipeline file');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function testARunWithNoVulkanFolderKeepsTheShaderCacheAlone(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-vulkan-'));
  try {
    const home = join(scratch, 'home');
    const project = join(scratch, 'game');
    const godot = join(scratch, 'godot.exe');
    mkdirSync(project);
    writeFileSync(godot, 'engine');
    await keepPipelineCache(pipelineRunIn(join(scratch, 'run'), 10, null), project, godot, home);
    const next = join(scratch, 'next', 'user');
    await seedPipelineCache(next, project, godot, home);
    const data = join(next, 'Godot', 'app_userdata', 'Game');
    assert.equal(readFileSync(join(data, 'shader_cache', 'a.bin'), 'utf8'), 'x'.repeat(10));
    assert.equal(existsSync(join(data, 'vulkan')), false, 'no vulkan folder is made');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A run whose engine kept no pipeline file leaves the kept one alone, whatever its shader files do.
 */
export async function testARunWithoutAPipelineFileLeavesTheKeptOne(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-vulkan-'));
  try {
    const home = join(scratch, 'home');
    const project = join(scratch, 'game');
    const godot = join(scratch, 'godot.exe');
    mkdirSync(project);
    writeFileSync(godot, 'engine');
    const file = 'pipelines.forward_plus.GPU.cache';
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 10, { [file]: Buffer.from('p'.repeat(100)) }),
      project,
      godot,
      home,
    );
    await keepPipelineCache(pipelineRunIn(join(scratch, 'headless'), 50, null), project, godot, home);
    const kept = join(scratch, 'kept', 'user');
    await seedPipelineCache(kept, project, godot, home);
    assert.equal(pipelineFilesOf(kept)[file]?.length, 100, 'a headless run leaves the kept file');

    await keepPipelineCache(pipelineRunIn(join(scratch, 'larger'), 500, null), project, godot, home);
    const grown = join(scratch, 'grown', 'user');
    await seedPipelineCache(grown, project, godot, home);
    assert.equal(pipelineFilesOf(grown)[file]?.length, 100, 'a larger shader cache leaves the kept file');
    assert.equal(
      readFileSync(join(grown, 'Godot', 'app_userdata', 'Game', 'shader_cache', 'a.bin'), 'utf8').length,
      500,
      'and is kept itself',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A grown shader cache is kept as it is, whatever the pipeline file weighs, and the pipeline file
 * it was seeded with stays beside it.
 */
export async function testAGrownShaderCacheIsKeptBesideAnUnchangedPipelineFile(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-vulkan-'));
  try {
    const home = join(scratch, 'home');
    const project = join(scratch, 'game');
    const godot = join(scratch, 'godot.exe');
    mkdirSync(project);
    writeFileSync(godot, 'engine');
    const file = 'pipelines.forward_plus.GPU.cache';
    const old = Buffer.from('p'.repeat(200));
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 100, { [file]: old }),
      project,
      godot,
      home,
    );
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'second'), 150, { [file]: old }),
      project,
      godot,
      home,
    );
    const next = join(scratch, 'next', 'user');
    await seedPipelineCache(next, project, godot, home);
    assert.equal(
      readFileSync(join(next, 'Godot', 'app_userdata', 'Game', 'shader_cache', 'a.bin'), 'utf8').length,
      150,
      'the grown shader cache is kept',
    );
    assert.ok(pipelineFilesOf(next)[file]?.equals(old), 'the pipeline file is kept with it');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A pipeline file that differs from the kept one of its name replaces it whatever its size, since an
 * engine that refuses a seeded file after a driver update writes a smaller valid one.
 */
export async function testASmallerDifferingPipelineFileReplacesTheKeptOne(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-vulkan-'));
  try {
    const home = join(scratch, 'home');
    const project = join(scratch, 'game');
    const godot = join(scratch, 'godot.exe');
    mkdirSync(project);
    writeFileSync(godot, 'engine');
    const file = 'pipelines.forward_plus.GPU.cache';
    const other = 'pipelines.mobile.GPU.cache';
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 100, {
        [file]: Buffer.from('OLD:'.padEnd(200, 'p')),
        [other]: Buffer.from('mobile'),
      }),
      project,
      godot,
      home,
    );
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'second'), 40, { [file]: Buffer.from('NEW:'.padEnd(150, 'p')) }),
      project,
      godot,
      home,
    );
    const next = join(scratch, 'next', 'user');
    await seedPipelineCache(next, project, godot, home);
    const seeded = pipelineFilesOf(next);
    assert.equal(seeded[file]?.toString('utf8', 0, 4), 'NEW:', 'the smaller differing file replaces');
    assert.equal(seeded[file].length, 150);
    assert.equal(seeded[other]?.toString(), 'mobile', 'a file the run has none of stays');
    assert.equal(
      readFileSync(join(next, 'Godot', 'app_userdata', 'Game', 'shader_cache', 'a.bin'), 'utf8').length,
      40,
      'the shader file at another size is the run copy',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Takes the lock a project's keep and seed share, as a live process would, and answers its release. */
async function holdTheKeptLock(home: string): Promise<() => void> {
  const kept = join(home, 'pipeline-caches');
  const key = readdirSync(kept).find((name) => /^[0-9a-f]{16}$/.test(name));
  assert.ok(key !== undefined, 'something is kept to take the lock of');
  const lock = join(kept, `${key}.lock`);
  writeFileSync(lock, JSON.stringify({ pid: process.pid, started: await ownStart() }));
  return () => {
    rmSync(lock, { force: true });
  };
}

/** Every file in the kept folder of the one project, as its path from there and its content. */
function keptFilesOf(home: string): Record<string, string> {
  const kept = join(home, 'pipeline-caches');
  const files: Record<string, string> = {};
  for (const entry of readdirSync(kept, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && /^[0-9a-f]{16}$/.test(relative(kept, entry.parentPath).split(sep)[0] ?? '')) {
      const path = join(entry.parentPath, entry.name);
      files[relative(kept, path)] = readFileSync(path, 'latin1');
    }
  }
  return files;
}

/**
 * A seed puts nothing into the run's user folder while another process holds the lock, the pipeline
 * files included, and puts the whole set there once it lets go.
 */
export async function testASeedWaitsForTheLockBeforeCopyingAnything(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-vulkan-'));
  try {
    const home = join(scratch, 'home');
    const project = join(scratch, 'game');
    const godot = join(scratch, 'godot.exe');
    mkdirSync(project);
    writeFileSync(godot, 'engine');
    const file = 'pipelines.forward_plus.GPU.cache';
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'run'), 10, { [file]: Buffer.from('pp') }),
      project,
      godot,
      home,
    );
    const release = await holdTheKeptLock(home);
    const user = join(scratch, 'next', 'user');
    const seeding = seedPipelineCache(user, project, godot, home);
    await delay(400);
    assert.equal(existsSync(user), false, 'nothing is copied while the lock is held');
    release();
    await seeding;
    assert.equal(
      readFileSync(join(user, 'Godot', 'app_userdata', 'Game', 'shader_cache', 'a.bin'), 'utf8').length,
      10,
    );
    assert.equal(pipelineFilesOf(user)[file]?.toString(), 'pp', 'the whole set arrives once it is let go');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A keep changes nothing under the kept folder while another process holds the lock, the pipeline
 * files included, and puts the new set there once it lets go.
 */
export async function testAKeepChangesNothingKeptWhileAnotherHoldsTheLock(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-vulkan-'));
  try {
    const home = join(scratch, 'home');
    const project = join(scratch, 'game');
    const godot = join(scratch, 'godot.exe');
    mkdirSync(project);
    writeFileSync(godot, 'engine');
    const file = 'pipelines.forward_plus.GPU.cache';
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 10, { [file]: Buffer.from('old') }),
      project,
      godot,
      home,
    );
    const before = keptFilesOf(home);
    const release = await holdTheKeptLock(home);
    const keeping = keepPipelineCache(
      pipelineRunIn(join(scratch, 'second'), 20, { [file]: Buffer.from('new!') }),
      project,
      godot,
      home,
    );
    await delay(400);
    assert.deepEqual(keptFilesOf(home), before, 'the kept set is untouched while the lock is held');
    release();
    await keeping;
    const next = join(scratch, 'next', 'user');
    await seedPipelineCache(next, project, godot, home);
    assert.equal(pipelineFilesOf(next)[file]?.toString(), 'new!', 'the new set is kept once it is let go');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A scratch project, engine and cache home for the pipeline cache tests that follow. */
function pipelineScratch(): { scratch: string; home: string; project: string; godot: string } {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-vulkan-'));
  const project = join(scratch, 'game');
  const godot = join(scratch, 'godot.exe');
  mkdirSync(project);
  writeFileSync(godot, 'engine');
  return { scratch, home: join(scratch, 'home'), project, godot };
}

const PIPELINE_FILE_NAME = 'pipelines.forward_plus.GPU.cache';

/** A keep that adds nothing returns before it copies anything or takes the lock. */
export async function testAKeepThatChangesNothingCopiesNothingAndTakesNoLock(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 100, { [PIPELINE_FILE_NAME]: Buffer.from('pp') }),
      project,
      godot,
      home,
    );
    const seeded = join(scratch, 'second', 'user');
    const stamps = await seedPipelineCache(seeded, project, godot, home);
    const before = readdirSync(join(home, 'pipeline-caches')).toSorted();
    const release = await holdTheKeptLock(home);
    const outcome = await Promise.race([
      keepPipelineCache(seeded, project, godot, home, stamps).then(() => 'returned'),
      delay(2500).then(() => 'waited for the lock'),
    ]);
    release();
    assert.equal(outcome, 'returned', 'a seeded run that added nothing needs no lock');
    assert.deepEqual(
      readdirSync(join(home, 'pipeline-caches')).toSorted(),
      before,
      'and builds no copy beside the kept one',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A seeded run whose engine left the pipeline file alone does not put the seeded copy back over a
 * newer kept file that another run wrote meanwhile.
 */
export async function testASeededRunThatLeftThePipelineFileAloneDoesNotPutBackTheOlderOne(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 100, { [PIPELINE_FILE_NAME]: Buffer.from('p'.repeat(1003)) }),
      project,
      godot,
      home,
    );
    const windowed = join(scratch, 'windowed', 'user');
    const headless = join(scratch, 'headless', 'user');
    const windowedStamps = await seedPipelineCache(windowed, project, godot, home);
    const headlessStamps = await seedPipelineCache(headless, project, godot, home);
    const written = join(windowed, 'Godot', 'app_userdata', 'Game', 'vulkan', PIPELINE_FILE_NAME);
    writeFileSync(written, 'w'.repeat(5003));
    await keepPipelineCache(windowed, project, godot, home, windowedStamps);
    await keepPipelineCache(headless, project, godot, home, headlessStamps);
    const next = join(scratch, 'next', 'user');
    await seedPipelineCache(next, project, godot, home);
    assert.equal(pipelineFilesOf(next)[PIPELINE_FILE_NAME]?.length, 5003, 'the newer file stays kept');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A seed puts a pipeline file into the run's folder only while it holds the lock. The copy is
 * watched through a stand-in the seed is given, which notes each copy made without the lock file.
 */
export async function testASeedCopiesPipelineFilesOnlyWhileHoldingTheLock(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 10, { [PIPELINE_FILE_NAME]: Buffer.from('pp') }),
      project,
      godot,
      home,
    );
    const kept = join(home, 'pipeline-caches');
    const [key] = readdirSync(kept);
    const lock = join(kept, `${key ?? ''}.lock`);
    const copies: string[] = [];
    const unlocked: string[] = [];
    await seedPipelineCache(join(scratch, 'next', 'user'), project, godot, home, (from, to) => {
      copies.push(to);
      if (!existsSync(lock)) {
        unlocked.push(to);
      }
      cpSync(from, to);
    });
    assert.ok(copies.length > 0, 'the seed copied a pipeline file through the stand-in');
    assert.deepEqual(unlocked, [], 'a pipeline file was copied without the lock');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A keep writes into the kept folder only while it holds the lock. Its copies into a building
 * folder of its own need none.
 */
export async function testAKeepWritesTheKeptFolderOnlyWhileHoldingTheLock(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 10, { [PIPELINE_FILE_NAME]: Buffer.from('old') }),
      project,
      godot,
      home,
    );
    const kept = join(home, 'pipeline-caches');
    const [key] = readdirSync(kept);
    const lock = join(kept, `${key ?? ''}.lock`);
    const inKept = join(kept, key ?? '') + sep;
    const copies: string[] = [];
    const unlocked: string[] = [];
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'second'), 20, { [PIPELINE_FILE_NAME]: Buffer.from('new!') }),
      project,
      godot,
      home,
      {},
      (from, to) => {
        copies.push(to);
        if (to.startsWith(inKept) && !existsSync(lock)) {
          unlocked.push(to);
        }
        cpSync(from, to);
      },
    );
    assert.ok(copies.length > 0, 'the keep copied a pipeline file through the stand-in');
    assert.deepEqual(unlocked, [], 'a pipeline file was copied into the kept folder without the lock');
    const next = join(scratch, 'next', 'user');
    await seedPipelineCache(next, project, godot, home);
    assert.equal(pipelineFilesOf(next)[PIPELINE_FILE_NAME]?.toString(), 'new!');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A project whose app name changed has its kept cache under a folder the engine no longer reads.
 * The seed leaves it, and the next keep replaces it with the run's cache, which is smaller.
 */
export async function testARenamedAppIsNotSeededIntoItsOldFolder(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    const named = (name: string): void => {
      writeFileSync(join(project, 'project.godot'), `[application]\nconfig/name="${name}"\n`);
    };
    named('Old');
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 100, { [PIPELINE_FILE_NAME]: Buffer.from('pp') }, 'Old'),
      project,
      godot,
      home,
    );
    const same = join(scratch, 'same', 'user');
    await seedPipelineCache(same, project, godot, home);
    assert.equal(
      pipelineFilesOf(same, 'Old')[PIPELINE_FILE_NAME]?.toString(),
      'pp',
      'seeded while named alike',
    );

    named('New');
    const renamed = join(scratch, 'renamed', 'user');
    await seedPipelineCache(renamed, project, godot, home);
    assert.equal(existsSync(join(renamed, 'Godot')), false, 'nothing is seeded into the old name folder');

    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'second'), 10, { [PIPELINE_FILE_NAME]: Buffer.from('qq') }, 'New'),
      project,
      godot,
      home,
    );
    const next = join(scratch, 'next', 'user');
    await seedPipelineCache(next, project, godot, home);
    assert.equal(
      pipelineFilesOf(next, 'New')[PIPELINE_FILE_NAME]?.toString(),
      'qq',
      'seeded under the new name',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A checkout of the same game at another path is seeded from what the first kept, even once the
 * first is gone. A cache unused for over 30 days is forgotten. Another name gets nothing.
 */
export async function testACheckoutAtAnotherPathIsSeededFromTheKeptCache(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    const named = (folder: string, name: string): void => {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'project.godot'), `[application]\nconfig/name="${name}"\n`);
    };
    named(project, 'Game');
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 100, { [PIPELINE_FILE_NAME]: Buffer.from('pp') }),
      project,
      godot,
      home,
    );
    rmSync(project, { recursive: true });

    const second = join(scratch, 'checkout');
    named(second, 'Game');
    const seeded = join(scratch, 'seeded', 'user');
    await seedPipelineCache(seeded, second, godot, home);
    assert.equal(
      pipelineFilesOf(seeded)[PIPELINE_FILE_NAME]?.toString(),
      'pp',
      'seeded from a cache whose project folder is gone',
    );

    const stranger = join(scratch, 'stranger');
    named(stranger, 'Other');
    const none = join(scratch, 'none', 'user');
    await seedPipelineCache(none, stranger, godot, home);
    assert.equal(existsSync(join(none, 'Godot')), false, 'another name is seeded with nothing');

    const kept = join(home, 'pipeline-caches');
    const [key] = readdirSync(kept);
    const record = join(kept, key ?? '', 'kept.json');
    const old = new Date(Date.now() - 31 * 86_400_000);
    utimesSync(record, old, old);
    await seedPipelineCache(join(scratch, 'touched', 'user'), second, godot, home);
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'again'), 100, { [PIPELINE_FILE_NAME]: Buffer.from('pp') }, 'Other'),
      stranger,
      godot,
      home,
    );
    assert.equal(readdirSync(kept).length, 2, 'a seed counts as use');

    utimesSync(record, old, old);
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'last'), 200, { [PIPELINE_FILE_NAME]: Buffer.from('pp') }, 'Other'),
      stranger,
      godot,
      home,
    );
    assert.equal(readdirSync(kept).length, 1, 'an unused cache is forgotten');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A checkout that carries its own copy of the same engine, at another path and time, is seeded from
 * the kept cache. Another build of the same size is not.
 */
export async function testACopyOfTheSameEngineIsSeededAndAnotherBuildIsNot(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    writeFileSync(join(project, 'project.godot'), '[application]\nconfig/name="Game"\n');
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 100, { [PIPELINE_FILE_NAME]: Buffer.from('pp') }),
      project,
      godot,
      home,
    );
    const copy = join(scratch, 'checkout', 'godot.exe');
    mkdirSync(join(scratch, 'checkout'));
    writeFileSync(copy, readFileSync(godot));
    const later = new Date(Date.now() + 86_400_000);
    utimesSync(copy, later, later);
    const seeded = join(scratch, 'seeded', 'user');
    await seedPipelineCache(seeded, project, copy, home);
    assert.equal(
      pipelineFilesOf(seeded)[PIPELINE_FILE_NAME]?.toString(),
      'pp',
      'a copy of the same engine is seeded',
    );

    const other = join(scratch, 'other', 'godot.exe');
    mkdirSync(join(scratch, 'other'));
    writeFileSync(other, 'enGine');
    const none = join(scratch, 'none', 'user');
    await seedPipelineCache(none, project, other, home);
    assert.equal(existsSync(join(none, 'Godot')), false, 'another build of the same size gets nothing');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A set an older release kept under the same game, with a record it reads, is neither seeded from
 * nor replaced, so runs of two releases at once never cool each other.
 */
export async function testASetAnotherReleaseKeptIsLeftAlone(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    writeFileSync(join(project, 'project.godot'), '[application]\nconfig/name="Game"\n');
    const identity = JSON.stringify(['Game', undefined, undefined, '']);
    const older = join(
      home,
      'pipeline-caches',
      createHash('sha256').update(`layout:${identity}`).digest('hex').slice(0, 16),
    );
    mkdirSync(join(older, 'shader_cache'), { recursive: true });
    writeFileSync(join(older, 'shader_cache', 'older.bin'), 'older');
    const record = JSON.stringify({
      project,
      engine: `${godot}|6|1`,
      where: 'Godot/app_userdata/Game/shader_cache',
      bytes: 1_000_000,
      layout: identity,
    });
    writeFileSync(join(older, 'kept.json'), record);

    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 100, { [PIPELINE_FILE_NAME]: Buffer.from('pp') }, 'Game'),
      project,
      godot,
      home,
    );
    const seeded = join(scratch, 'seeded', 'user');
    await seedPipelineCache(seeded, project, godot, home);
    assert.equal(
      pipelineFilesOf(seeded, 'Game')[PIPELINE_FILE_NAME]?.toString(),
      'pp',
      'this release seeds from what it kept',
    );
    assert.equal(readFileSync(join(older, 'kept.json'), 'utf8'), record, "the older release's record stays");
    assert.equal(
      readFileSync(join(older, 'shader_cache', 'older.bin'), 'utf8'),
      'older',
      "the older release's cache stays",
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A name changed in `override.cfg`, which the engine reads over the project file, moves the user
 * folder as much as one in the project file, so the seed leaves the old folder alone.
 */
export async function testAnOverrideFileThatRenamesTheAppIsNotSeededIntoTheOldFolder(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    writeFileSync(join(project, 'project.godot'), '[application]\nconfig/name="Game"\n');
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 100, { [PIPELINE_FILE_NAME]: Buffer.from('pp') }),
      project,
      godot,
      home,
    );
    const same = join(scratch, 'same', 'user');
    await seedPipelineCache(same, project, godot, home);
    assert.equal(pipelineFilesOf(same)[PIPELINE_FILE_NAME]?.toString(), 'pp', 'seeded with no override');

    writeFileSync(join(project, 'override.cfg'), '[application]\nconfig/name="Other"\n');
    const renamed = join(scratch, 'renamed', 'user');
    await seedPipelineCache(renamed, project, godot, home);
    assert.equal(existsSync(join(renamed, 'Godot')), false, 'nothing is seeded into the old name folder');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A server killed mid-run never keeps, and leaves nothing of the seed in the temporary folder the
 * run's folder sits in, where the sweep of abandoned runs would not look.
 */
export async function testASeedLeavesNothingBesideTheRunsFolder(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 100, { [PIPELINE_FILE_NAME]: Buffer.from('pp') }),
      project,
      godot,
      home,
    );
    const temporary = join(scratch, 'temporary');
    const run = join(temporary, 'gdharness-tests-99999999-abcdef');
    const stamps = await seedPipelineCache(run, project, godot, home);
    assert.ok(Object.keys(stamps).length > 0, 'the seed put a pipeline file in');
    assert.deepEqual(readdirSync(temporary), ['gdharness-tests-99999999-abcdef']);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A seed that starts while a swap has the kept folder out of place waits for the lock and gets the
 * new set, and one with nothing ever kept returns at once without taking it.
 */
export async function testASeedThatMeetsASwapWaitsForTheNewSet(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    const started = Date.now();
    await seedPipelineCache(join(scratch, 'none', 'user'), project, godot, home);
    assert.ok(Date.now() - started < 2000, 'nothing kept, so nothing waited for');
    assert.equal(existsSync(join(home, 'pipeline-caches')), false, 'and nothing was made');

    await keepPipelineCache(
      pipelineRunIn(join(scratch, 'first'), 10, { [PIPELINE_FILE_NAME]: Buffer.from('pp') }),
      project,
      godot,
      home,
    );
    const kept = join(home, 'pipeline-caches');
    const [key] = readdirSync(kept);
    const release = await holdTheKeptLock(home);
    const aside = join(scratch, 'aside');
    renameSync(join(kept, key ?? ''), aside);
    const user = join(scratch, 'next', 'user');
    const seeding = seedPipelineCache(user, project, godot, home);
    await delay(300);
    renameSync(aside, join(kept, key ?? ''));
    release();
    await seeding;
    assert.equal(pipelineFilesOf(user)[PIPELINE_FILE_NAME]?.toString(), 'pp', 'the seed got the set');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A test run's engine starts with the pipeline cache the last run's engine left in its user://. A
 * stand-in shell writes a cache into the user folder its environment names, and the next run's
 * stand-in says whether it found one there before it started.
 */
export async function testATestRunsEngineStartsWithTheLastRunsPipelineCache(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-pipeline-run-'));
  const before = process.env['XDG_CACHE_HOME'];
  process.env['XDG_CACHE_HOME'] = join(scratch, 'cache');
  try {
    const project = join(scratch, 'game');
    mkdirSync(project);
    const lock = join(scratch, '0.held');
    writeFileSync(lock, '');
    const windows = process.platform === 'win32';
    const shell = windows
      ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe')
      : '/bin/sh';
    const cache = windows
      ? '%APPDATA%\\Godot\\app_userdata\\Game\\shader_cache'
      : '$XDG_DATA_HOME/godot/app_userdata/Game/shader_cache';
    const script = (line: string): string[] => (windows ? ['/d', '/c', line] : ['-c', line]);
    const engine = async (name: string, line: string): Promise<string> => {
      const directory = join(scratch, name);
      mkdirSync(join(directory, 'user'), { recursive: true });
      const log = join(directory, 'engine.log');
      await watchedEngine(
        { godotPath: shell, projectPath: project, deadlineSeconds: 60, running: new Set(), cores: null },
        lock,
        script(line),
        directory,
        log,
        30,
      );
      return readFileSync(log, 'utf8').trim();
    };
    const found = windows
      ? `if exist ${cache}\\pipelines.cache (echo seeded) else (echo cold)`
      : `if [ -f ${cache}/pipelines.cache ]; then echo seeded; else echo cold; fi`;
    const write = windows
      ? `mkdir ${cache} & echo built> ${cache}\\pipelines.cache`
      : `mkdir -p ${cache} && echo built > ${cache}/pipelines.cache`;
    const then = windows ? ' & ' : '; ';
    assert.equal(await engine('first', `${found}${then}${write}`), 'cold');
    assert.equal(
      await engine('second', found),
      'seeded',
      'the next run starts with the cache the first left',
    );
  } finally {
    if (before === undefined) {
      delete process.env['XDG_CACHE_HOME'];
    } else {
      process.env['XDG_CACHE_HOME'] = before;
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

interface CacheRig {
  readonly root: string;
  readonly project: string;
  readonly home: string;
  readonly env: Record<string, string>;
  readonly godot: string;
}

/** The engine and gdUnit4 a cache case needs, or null where they are missing and the case skips. */
function cacheEngine(what: string): { godot: string; gdunit: string } | null {
  const godot = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (godot && gdunit && existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    return { godot, gdunit };
  }
  if (process.env['GDHARNESS_REQUIRE_GODOT']) {
    throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
  }
  console.log(`${what} skipped (Godot or gdUnit4 not found)`);
  return null;
}

/**
 * Where a probe suite leaves its stand-in cache: under the folder the run was told its user data
 * lives in. macOS ignores the environment for saves, so the suite names that folder itself.
 */
const CACHE_PROBE_FOLDER = [
  '\tvar folder: String = OS.get_environment("APPDATA") + "/Godot/app_userdata/CacheProbe/shader_cache"',
  '\tvar marker: String = folder + "/marker.bin"',
];

const CACHE_PROBE_WRITE = [
  '\tDirAccess.make_dir_recursive_absolute(folder)',
  '\tvar file: FileAccess = FileAccess.open(marker, FileAccess.WRITE)',
  '\tfile.store_string("built")',
  '\tfile.close()',
];

/**
 * A suite that stands in for the shader cache a drawing engine leaves in its user data, which a
 * headless one never builds: it fails unless the folder is as [param expects] says, then does [param then].
 * Its window is asked for only where this machine allows windows, so the same case draws on CI.
 */
function cacheProbeSuite(
  expects: 'empty' | 'kept' | 'either',
  then: 'write' | 'leave' | 'linger' | 'fail',
): string {
  const window = windowedRunRefused() === null;
  return [
    'extends GdUnitTestSuite',
    '',
    `const GDHARNESS_NEEDS_WINDOW: bool = ${window ? 'true' : 'false'}`,
    '',
    '',
    'func test_cache() -> void:',
    ...CACHE_PROBE_FOLDER,
    ...(expects === 'either'
      ? []
      : [
          '\tvar seen: bool = FileAccess.file_exists(marker)',
          `\tassert_bool(seen).is_equal(${expects === 'kept' ? 'true' : 'false'})`,
        ]),
    ...(then === 'leave' ? [] : CACHE_PROBE_WRITE),
    ...(then === 'linger' ? ['\tOS.delay_msec(120000)'] : []),
    ...(then === 'fail' ? ['\tassert_bool(false).is_true()'] : []),
    ...(then === 'leave' ? ['\tassert_bool(true).is_true()'] : []),
    '',
  ].join('\n');
}

/** A project with one probe suite per entry of [param suites], under `<name>/<name>_test.gd`, and a cache home of its own. */
function cacheRig(
  gdunit: string,
  godot: string,
  suites: Readonly<Record<string, string>>,
  autoloads = '',
): CacheRig {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-project-test-cache-'));
  const project = join(root, 'game');
  mkdirSync(project);
  writeFileSync(
    join(project, 'project.godot'),
    `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="CacheProbe"\n\n${autoloads}[debug]\n\nfile_logging/enable_file_logging=false\n\n[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n`,
  );
  cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
  for (const [name, source] of Object.entries(suites)) {
    mkdirSync(join(project, name), { recursive: true });
    writeFileSync(join(project, name, `${name}_test.gd`), source);
  }
  const home = join(root, 'cache');
  return { root, project, home, env: { XDG_CACHE_HOME: home }, godot };
}

function keptCache(rig: CacheRig): { engine: unknown; bytes: unknown; marker: string | null } | null {
  const kept = join(rig.home, 'gdharness', 'pipeline-caches');
  const folders = existsSync(kept) ? readdirSync(kept).filter((name) => /^[0-9a-f]{16}$/.test(name)) : [];
  const folder = folders[0];
  if (folder === undefined) {
    return null;
  }
  const record: unknown = JSON.parse(readFileSync(join(kept, folder, 'kept.json'), 'utf8'));
  const marker = join(kept, folder, 'shader_cache', 'marker.bin');
  return {
    engine: get(record, 'engine'),
    bytes: get(record, 'bytes'),
    marker: existsSync(marker) ? readFileSync(marker, 'utf8') : null,
  };
}

/** One project_test call on [param path] of [param rig]'s project, parsed. */
async function cacheRun(
  call: ToolCall,
  rig: CacheRig,
  path: string,
  extra: Record<string, unknown> = {},
): Promise<unknown> {
  const said = await call(
    'project_test',
    { projectPath: rig.project, path, ...extra },
    ENGINE_CALL_TIMEOUT_MS * 3,
  );
  // A refusal puts a sentence before the JSON.
  return jsonOf(said.slice(Math.max(0, said.indexOf('{\n'))), path);
}

/**
 * Two project_test runs in a row: the first keeps the shader cache it leaves under the project's
 * kept folder, and the second starts with it in its user folder. The suites stand in for the cache,
 * the first failing if one is already there and the second if none is.
 */
export async function testProjectTestKeepsTheCacheAndSeedsTheNextRun(): Promise<void> {
  const engine = cacheEngine('project_test cache regression');
  if (engine === null) {
    return;
  }
  const rig = cacheRig(engine.gdunit, engine.godot, {
    cold: cacheProbeSuite('empty', 'write'),
    warm: cacheProbeSuite('kept', 'write'),
  });
  try {
    await withStdioServer(async (call) => {
      const first = await cacheRun(call, rig, 'cold');
      assert.equal(get(first, 'passed'), true, `the first run starts cold: ${JSON.stringify(first)}`);
      assert.equal(
        keptCache(rig)?.marker,
        'built',
        'the first run keeps what it left, whole, under the project',
      );
      const second = await cacheRun(call, rig, 'warm');
      assert.equal(
        get(second, 'passed'),
        true,
        `the second run's user folder held the kept cache before its engine started: ${JSON.stringify(second)}`,
      );
    }, rig.env);
  } finally {
    sweep(rig.root);
  }
}

/**
 * A headless run builds no cache, so it keeps none where nothing is kept, and leaves the kept one
 * as it was where one is: the seeded copy it ends with is the kept one's size.
 */
export async function testProjectTestHeadlessLeavesTheKeptCacheAlone(): Promise<void> {
  const engine = cacheEngine('project_test headless cache regression');
  if (engine === null) {
    return;
  }
  const rig = cacheRig(engine.gdunit, engine.godot, {
    quiet: cacheProbeSuite('either', 'leave').replace('= true', '= false'),
    cold: cacheProbeSuite('empty', 'write'),
  });
  try {
    await withStdioServer(async (call) => {
      const bare = await cacheRun(call, rig, 'quiet');
      assert.equal(get(bare, 'passed'), true, JSON.stringify(bare));
      assert.equal(keptCache(rig), null, 'a run that built no cache keeps none');
      const first = await cacheRun(call, rig, 'cold');
      assert.equal(get(first, 'passed'), true, JSON.stringify(first));
      const before = keptCache(rig);
      assert.equal(before?.marker, 'built', 'a cache is kept to be left alone');
      const again = await cacheRun(call, rig, 'quiet');
      assert.equal(get(again, 'passed'), true, JSON.stringify(again));
      assert.deepEqual(keptCache(rig), before, 'the kept cache is as it was after a headless run');
    }, rig.env);
  } finally {
    sweep(rig.root);
  }
}

/** A run on the same engine at another path starts with the kept cache. */
export async function testProjectTestOnTheEngineAtAnotherPathStartsWithTheKeptCache(): Promise<void> {
  const engine = cacheEngine('project_test cache engine regression');
  if (engine === null) {
    return;
  }
  const rig = cacheRig(engine.gdunit, engine.godot, {
    first: cacheProbeSuite('empty', 'write'),
    copied: cacheProbeSuite('kept', 'write'),
  });
  const checkout = join(rig.root, 'checkout');
  mkdirSync(checkout);
  const copy = join(checkout, basename(engine.godot));
  // A copied macOS engine is killed at start, while a link runs.
  try {
    linkSync(engine.godot, copy);
  } catch {
    cpSync(engine.godot, copy);
  }
  try {
    await withStdioServer(async (call) => {
      const first = await cacheRun(call, rig, 'first');
      assert.equal(get(first, 'passed'), true, JSON.stringify(first));
      assert.equal(keptCache(rig)?.marker, 'built', 'the first engine keeps its cache');
    }, rig.env);
    await withStdioServer(
      async (elsewhere) => {
        const copied = await cacheRun(elsewhere, rig, 'copied');
        assert.equal(
          get(copied, 'passed'),
          true,
          `the copy's run held the kept cache before its engine started: ${JSON.stringify(copied)}`,
        );
      },
      { ...rig.env, GODOT_PATH: copy },
    );
  } finally {
    sweep(rig.root);
  }
}

/**
 * A run the limit cuts off, one stopped for an autoload that did not compile and one that fails each
 * keep what the engine left, as a suite run does.
 */
export async function testProjectTestKeepsTheCacheOfARunThatEndedBadly(): Promise<void> {
  const engine = cacheEngine('project_test cache ending regression');
  if (engine === null) {
    return;
  }
  const rig = cacheRig(
    engine.gdunit,
    engine.godot,
    {
      slow: cacheProbeSuite('either', 'linger'),
      failing: cacheProbeSuite('either', 'fail'),
      steady: cacheProbeSuite('either', 'leave'),
    },
    '[autoload]\n\nSeed="*res://boot/seed.gd"\nGuard="*res://boot/guard.gd"\n\n',
  );
  mkdirSync(join(rig.project, 'boot'));
  writeFileSync(
    join(rig.project, 'boot', 'seed.gd'),
    ['extends Node', '', '', 'func _init() -> void:', ...CACHE_PROBE_FOLDER, ...CACHE_PROBE_WRITE, ''].join(
      '\n',
    ),
  );
  writeFileSync(
    join(rig.project, 'boot', 'guard.gd'),
    'extends Node\n\n\nfunc greet() -> String:\n\treturn elsewhere\n',
  );
  const forgetKept = (): void => {
    rmSync(join(rig.home, 'gdharness'), { recursive: true, force: true });
  };
  try {
    await withStdioServer(async (call) => {
      const stopped = await cacheRun(call, rig, 'steady');
      assert.match(
        text(get(stopped, 'verdict')),
        /the autoload Guard .* did not compile/,
        `the run was stopped for the autoload: ${JSON.stringify(stopped)}`,
      );
      assert.equal(keptCache(rig)?.marker, 'built', 'a run stopped for an autoload keeps its cache');

      writeFileSync(
        join(rig.project, 'project.godot'),
        readFileSync(join(rig.project, 'project.godot'), 'utf8').replace(/\[autoload\][\s\S]*?\n\n/, ''),
      );
      forgetKept();
      const failed = await cacheRun(call, rig, 'failing');
      assert.equal(get(failed, 'passed'), false, JSON.stringify(failed));
      assert.equal(keptCache(rig)?.marker, 'built', 'a run that failed keeps its cache');

      forgetKept();
      const cut = await cacheRun(call, rig, 'slow', { timeoutMs: 20_000 });
      assert.equal(get(cut, 'timedOut'), true, `the limit cut the run off: ${JSON.stringify(cut)}`);
      assert.equal(keptCache(rig)?.marker, 'built', 'a run the limit cut off keeps its cache');
    }, rig.env);
  } finally {
    sweep(rig.root);
  }
}

/**
 * A seed taken while another process swaps a larger cache in is the old cache whole or the new one
 * whole. A keeper process keeps rounds of growing caches, each file naming its round, while this
 * one seeds fresh folders and checks every copy that holds anything.
 */
export async function testASeedNeverTakesPartOfACacheBeingSwapped(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-seed-race-'));
  try {
    const home = join(scratch, 'home');
    const project = join(scratch, 'game');
    const godot = join(scratch, 'godot.exe');
    mkdirSync(project);
    writeFileSync(godot, 'engine');
    const keeper = spawnHidden(
      process.execPath,
      [resolve(import.meta.dir, '..', 'support', 'keep-rounds.ts'), scratch, project, godot, home, '30'],
      { stdio: 'ignore' },
    );
    const state = { kept: false };
    const ended = new Promise<number | null>((done) => {
      keeper.once('exit', (code) => {
        state.kept = true;
        done(code);
      });
    });
    const partial: string[] = [];
    let copies = 0;
    for (let turn = 0; !state.kept && turn < 100_000; turn++) {
      const user = join(scratch, 'seeded', String(turn));
      await seedPipelineCache(user, project, godot, home);
      const cache = join(user, 'Godot', 'app_userdata', 'Game', 'shader_cache');
      if (existsSync(cache)) {
        copies += 1;
        const names = readdirSync(cache);
        const rounds = new Set(names.map((name) => readFileSync(join(cache, name), 'utf8').split(':')[0]));
        const round = Number([...rounds][0]);
        if (rounds.size !== 1 || names.length !== 100 + round) {
          partial.push(`${String(names.length)} files from rounds ${[...rounds].join(',')}`);
        }
        const pipelines = join(
          user,
          'Godot',
          'app_userdata',
          'Game',
          'vulkan',
          'pipelines.forward.gpu.cache',
        );
        const pipelineRound = existsSync(pipelines) ? readFileSync(pipelines, 'utf8').split(':')[0] : null;
        if (pipelineRound !== String(round)) {
          partial.push(`pipeline file from round ${String(pipelineRound)} beside shaders of round ${round}`);
        }
      }
      rmSync(user, { recursive: true, force: true });
      // So the keeper's swap is not starved of the lock by a seed that retakes it at once.
      await delay(15);
    }
    assert.equal(await ended, 0, 'the keeper kept every round');
    assert.ok(copies > 0, 'some seed met a kept cache');
    assert.deepEqual(partial, [], `${String(partial.length)} of ${String(copies)} seeds were partial`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function testProjectTestRunsAtOnceEachSeedFromTheKeptCache(): Promise<void> {
  const engine = cacheEngine('project_test cache concurrent regression');
  if (engine === null) {
    return;
  }
  const rig = cacheRig(engine.gdunit, engine.godot, {
    cold: cacheProbeSuite('empty', 'write'),
    left: cacheProbeSuite('kept', 'write'),
    right: cacheProbeSuite('kept', 'write'),
  });
  try {
    await withStdioServer(async (call) => {
      const first = await cacheRun(call, rig, 'cold');
      assert.equal(get(first, 'passed'), true, JSON.stringify(first));
      const [left, right] = await Promise.all([cacheRun(call, rig, 'left'), cacheRun(call, rig, 'right')]);
      assert.deepEqual(
        [get(left, 'passed'), get(right, 'passed')],
        [true, true],
        `both started with the kept cache: ${JSON.stringify(left)} ${JSON.stringify(right)}`,
      );
      assert.equal(keptCache(rig)?.marker, 'built', 'and it is still whole');
    }, rig.env);
  } finally {
    sweep(rig.root);
  }
}

/** A shader file of the run's cache under the Game user folder, with its own bytes. */
function shaderRunIn(folder: string, files: Readonly<Record<string, string>>): string {
  const cache = join(folder, 'user', 'Godot', 'app_userdata', 'Game', 'shader_cache');
  for (const [name, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(cache, name)), { recursive: true });
    writeFileSync(join(cache, name), bytes);
  }
  return join(folder, 'user');
}

async function shadersSeededFor(
  scratch: string,
  name: string,
  project: string,
  godot: string,
  home: string,
): Promise<Record<string, string>> {
  const user = join(scratch, name, 'user');
  await seedPipelineCache(user, project, godot, home);
  const cache = join(user, 'Godot', 'app_userdata', 'Game', 'shader_cache');
  return Object.fromEntries(
    readdirSync(cache, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => [
        relative(cache, join(entry.parentPath, entry.name)).split(sep).join('/'),
        readFileSync(join(entry.parentPath, entry.name), 'utf8'),
      ]),
  );
}

/** Runs of different suites leave the union of their shader files, the smaller run's included. */
export async function testTheKeptShaderCacheIsTheUnionOfEveryRunsFiles(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    await keepPipelineCache(
      shaderRunIn(join(scratch, 'one'), { 'a/one.bin': 'aaaa', 'b.bin': 'bb' }),
      project,
      godot,
      home,
    );
    await keepPipelineCache(shaderRunIn(join(scratch, 'two'), { 'c/two.bin': 'c' }), project, godot, home);
    assert.deepEqual(await shadersSeededFor(scratch, 'next', project, godot, home), {
      'a/one.bin': 'aaaa',
      'b.bin': 'bb',
      'c/two.bin': 'c',
    });
    const [key] = readdirSync(join(home, 'pipeline-caches'));
    const record: unknown = JSON.parse(
      readFileSync(join(home, 'pipeline-caches', key ?? '', 'kept.json'), 'utf8'),
    );
    assert.equal(get(record, 'bytes'), 7, 'the record weighs the union');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A run whose files the kept set holds already changes neither the record nor the files. */
export async function testARunWithNothingNewLeavesTheKeptShaderCacheUntouched(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    await keepPipelineCache(
      shaderRunIn(join(scratch, 'one'), { 'a.bin': 'aaaa', 'b.bin': 'bb' }),
      project,
      godot,
      home,
    );
    const [key] = readdirSync(join(home, 'pipeline-caches'));
    const folder = join(home, 'pipeline-caches', key ?? '');
    const old = new Date(Date.now() - 86_400_000);
    utimesSync(join(folder, 'kept.json'), old, old);
    utimesSync(join(folder, 'shader_cache', 'a.bin'), old, old);
    const before = readFileSync(join(folder, 'kept.json'), 'utf8');
    // Whatever the bytes, a file at the kept size is the kept copy.
    await keepPipelineCache(shaderRunIn(join(scratch, 'two'), { 'a.bin': 'zzzz' }), project, godot, home);
    assert.equal(readFileSync(join(folder, 'kept.json'), 'utf8'), before);
    assert.equal(
      Math.round(statSync(join(folder, 'kept.json')).mtimeMs),
      Math.round(old.getTime()),
      'record untouched',
    );
    assert.equal(
      Math.round(statSync(join(folder, 'shader_cache', 'a.bin')).mtimeMs),
      Math.round(old.getTime()),
    );
    assert.deepEqual(await shadersSeededFor(scratch, 'next', project, godot, home), {
      'a.bin': 'aaaa',
      'b.bin': 'bb',
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A file both hold at different sizes is the run's copy, and the kept files beside it stay. */
export async function testAShaderFileAtAnotherSizeIsTheRunsCopy(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    await keepPipelineCache(
      shaderRunIn(join(scratch, 'one'), { 'a.bin': 'aaaa', 'b.bin': 'bb' }),
      project,
      godot,
      home,
    );
    await keepPipelineCache(shaderRunIn(join(scratch, 'two'), { 'a.bin': 'NEW' }), project, godot, home);
    assert.deepEqual(await shadersSeededFor(scratch, 'next', project, godot, home), {
      'a.bin': 'NEW',
      'b.bin': 'bb',
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
