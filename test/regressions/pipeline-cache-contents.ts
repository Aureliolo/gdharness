import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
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
import { basename, join, sep } from 'node:path';
import { keepPipelineCache, seedPipelineCache } from '../../src/pipeline-cache.js';
import { get } from '../support/json.js';
import {
  PIPELINE_FILE_NAME,
  pipelineFilesOf,
  pipelineRunIn,
  pipelineScratch,
  shaderRunIn,
  shadersSeededFor,
} from '../support/regression/kept-caches.js';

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

    mkdirSync(join(elsewhere, where), { recursive: true });
    writeFileSync(join(elsewhere, where, 'pipelines.cache'), 'y'.repeat(10));
    await keepPipelineCache(elsewhere, project, other, home);
    const kept = join(home, 'pipeline-caches');
    assert.equal(readdirSync(kept).length, 1, `one kept cache: ${readdirSync(kept).join(', ')}`);
    const onOther = join(scratch, 'on-other', 'user');
    await seedPipelineCache(onOther, project, other, home);
    assert.equal(cached(onOther), 'y'.repeat(10), 'the other build is handed its own cache');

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

export async function testAKeptSetOverItsCeilingLosesTheFilesWrittenLongestAgo(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    const keep = (
      name: string,
      files: Readonly<Record<string, string>>,
      ceiling?: number,
    ): Promise<unknown> =>
      keepPipelineCache(
        shaderRunIn(join(scratch, name), files),
        project,
        godot,
        home,
        {},
        cpSync,
        renameSync,
        ceiling,
      );
    await keep('one', { 'old.bin': 'aaaa', 'newer.bin': 'bbbb' });
    const [key] = readdirSync(join(home, 'pipeline-caches'));
    const shaders = join(home, 'pipeline-caches', key ?? '', 'shader_cache');
    const age = (name: string, days: number): void => {
      const then = new Date(Date.now() - days * 86_400_000);
      utimesSync(join(shaders, name), then, then);
    };
    age('old.bin', 2);
    age('newer.bin', 1);
    await keep('two', { 'newer.bin': 'bbbb' }, 6);
    assert.deepEqual(readdirSync(shaders), ['newer.bin'], 'a keep that adds nothing still shrinks the set');
    age('newer.bin', 1);
    await keep('three', { 'newest.bin': 'cccc' }, 6);
    assert.deepEqual(readdirSync(shaders), ['newest.bin'], 'the newest stays');
    const record: unknown = JSON.parse(readFileSync(join(shaders, '..', 'kept.json'), 'utf8'));
    assert.equal(get(record, 'bytes'), 4);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function keptFile(home: string, name: string): string {
  const [key] = readdirSync(join(home, 'pipeline-caches'));
  return join(home, 'pipeline-caches', key ?? '', 'shader_cache', name);
}

const SEEDED = join('Godot', 'app_userdata', 'Game', 'shader_cache', 'a.bin');

export async function testASeededShaderFileIsTheKeptOneAndRemovingItLeavesIt(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    await keepPipelineCache(shaderRunIn(join(scratch, 'one'), { 'a.bin': 'aaaa' }), project, godot, home);
    const first = join(scratch, 'first', 'user');
    const second = join(scratch, 'second', 'user');
    await seedPipelineCache(first, project, godot, home);
    await seedPipelineCache(second, project, godot, home);
    const kept = statSync(keptFile(home, 'a.bin'), { bigint: true });
    assert.equal(statSync(join(first, SEEDED), { bigint: true }).ino, kept.ino);
    assert.equal(statSync(join(second, SEEDED), { bigint: true }).ino, kept.ino);
    rmSync(first, { recursive: true, force: true });
    assert.equal(readFileSync(keptFile(home, 'a.bin'), 'utf8'), 'aaaa');
    assert.equal(readFileSync(join(second, SEEDED), 'utf8'), 'aaaa');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function testAShaderFileThatCannotBeLinkedIsCopied(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    await keepPipelineCache(shaderRunIn(join(scratch, 'one'), { 'a.bin': 'aaaa' }), project, godot, home);
    const user = join(scratch, 'next', 'user');
    await seedPipelineCache(user, project, godot, home, undefined, () => {
      throw Object.assign(new Error('another drive'), { code: 'EXDEV' });
    });
    assert.equal(readFileSync(join(user, SEEDED), 'utf8'), 'aaaa');
    assert.notEqual(
      statSync(join(user, SEEDED), { bigint: true }).ino,
      statSync(keptFile(home, 'a.bin'), { bigint: true }).ino,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function testASwapRefusedPastItsWaitLeavesTheKeptCacheAsItWas(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    await keepPipelineCache(shaderRunIn(join(scratch, 'one'), { 'a.bin': 'aaaa' }), project, godot, home);
    const [key] = readdirSync(join(home, 'pipeline-caches'));
    for (const refused of ['the kept folder', 'the new one'] as const) {
      let old = '';
      const kept = await keepPipelineCache(
        shaderRunIn(join(scratch, 'two'), { 'a.bin': 'NEW', 'b.bin': 'bb' }),
        project,
        godot,
        home,
        {},
        cpSync,
        (from, to) => {
          const aside = basename(from) === key;
          old = aside ? to : old;
          const building = basename(to) === key && from !== old;
          if (refused === 'the kept folder' ? aside : building) {
            throw Object.assign(new Error('held'), { code: 'EPERM' });
          }
          renameSync(from, to);
        },
      );
      assert.equal(kept, null, refused);
      assert.deepEqual(
        await shadersSeededFor(scratch, refused, project, godot, home),
        { 'a.bin': 'aaaa' },
        refused,
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
