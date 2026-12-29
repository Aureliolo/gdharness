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
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { ownStart } from '../../src/file-lock.js';
import {
  claimPipelineCache,
  keepPipelineCache,
  returnPipelineCache,
  seedPipelineCache,
} from '../../src/pipeline-cache.js';
import { spawnHidden } from '../../src/spawn.js';
import { tryTake } from '../../src/write-turns.js';
import {
  PIPELINE_FILE_NAME,
  pipelineFilesOf,
  pipelineRunIn,
  pipelineScratch,
  shaderRunIn,
  shadersSeededFor,
} from '../support/regression/kept-caches.js';
import { delay } from '../support/regression/waiting.js';

export async function testAKeepSurvivesTheSwapRenameBeingRefusedForAMoment(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-refused-'));
  try {
    const home = join(scratch, 'home');
    const project = join(scratch, 'game');
    const godot = join(scratch, 'godot.exe');
    mkdirSync(project);
    writeFileSync(godot, 'engine');
    const whole = Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256));
    const run = pipelineRunIn(join(scratch, 'run'), 10, { 'pipelines.forward_plus.GPU.cache': whole });
    let refused = 0;
    const rename = (from: string, to: string): void => {
      if (refused === 0 && basename(from).includes('.')) {
        refused += 1;
        throw Object.assign(new Error('held by a scanner'), { code: 'EPERM' });
      }
      renameSync(from, to);
    };
    await keepPipelineCache(run, project, godot, home, {}, cpSync, rename);
    assert.equal(refused, 1, 'the swap rename was refused once');
    const next = join(scratch, 'next', 'user');
    await seedPipelineCache(next, project, godot, home);
    assert.ok(
      pipelineFilesOf(next)['pipelines.forward_plus.GPU.cache']?.equals(whole),
      'the next seed still gets the kept cache',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function holdTheKeptLock(home: string): () => void {
  const kept = join(home, 'pipeline-caches');
  const key = readdirSync(kept).find((name) => /^[0-9a-f]{16}$/.test(name));
  assert.ok(key !== undefined, 'something is kept to take the lock of');
  const lock = join(kept, `${key}.lock`);
  writeFileSync(lock, JSON.stringify({ pid: process.pid, started: ownStart() }));
  return () => {
    rmSync(lock, { force: true });
  };
}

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
    const release = holdTheKeptLock(home);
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
    const release = holdTheKeptLock(home);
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
    const release = holdTheKeptLock(home);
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

export async function testSeedsOfOneKeptCacheCopyAtOnce(): Promise<void> {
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
    let letGo = (): void => undefined;
    const held = new Promise<void>((done) => {
      letGo = done;
    });
    const state = { copying: false };
    const slow = join(scratch, 'slow', 'user');
    const slowSeed = seedPipelineCache(slow, project, godot, home, async (from, to) => {
      state.copying = true;
      await held;
      await copyFile(from, to);
    });
    for (let waited = 0; !state.copying && waited < 5000; waited += 20) {
      await delay(20);
    }
    assert.ok(state.copying, 'the first seed reached its copy');
    const quick = join(scratch, 'quick', 'user');
    const quickStamps = await seedPipelineCache(quick, project, godot, home);
    assert.equal(
      pipelineFilesOf(quick)[PIPELINE_FILE_NAME]?.toString(),
      'pp',
      'the second seed got the set while the first was still copying',
    );
    assert.ok(Object.keys(quickStamps).length > 0);
    assert.equal(existsSync(lock), false, 'no seed holds the lock while it copies');
    letGo();
    await slowSeed;
    assert.equal(
      pipelineFilesOf(slow)[PIPELINE_FILE_NAME]?.toString(),
      'pp',
      'the first seed got the set too',
    );
    assert.deepEqual(readdirSync(kept), [key], 'the seeds left nothing beside the kept cache');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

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
    const release = holdTheKeptLock(home);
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
      await delay(15);
    }
    assert.equal(await ended, 0, 'the keeper kept every round');
    assert.ok(copies > 0, 'some seed met a kept cache');
    assert.deepEqual(partial, [], `${String(partial.length)} of ${String(copies)} seeds were partial`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function testAKeepThatMeetsAnothersSwapStillKeepsItsFiles(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    await keepPipelineCache(shaderRunIn(join(scratch, 'one'), { 'a.bin': 'aaaa' }), project, godot, home);
    const [key] = readdirSync(join(home, 'pipeline-caches'));
    const shaders = join(home, 'pipeline-caches', key ?? '', 'shader_cache');
    const release = holdTheKeptLock(home);
    renameSync(shaders, join(scratch, 'moved'));
    writeFileSync(shaders, 'not a folder');
    const keeping = keepPipelineCache(
      shaderRunIn(join(scratch, 'two'), { 'a.bin': 'aaaa', 'b.bin': 'bb' }),
      project,
      godot,
      home,
    );
    rmSync(shaders);
    renameSync(join(scratch, 'moved'), shaders);
    release();
    await keeping;
    assert.deepEqual(await shadersSeededFor(scratch, 'next', project, godot, home), {
      'a.bin': 'aaaa',
      'b.bin': 'bb',
    });
    assert.deepEqual(readdirSync(join(home, 'pipeline-caches')), [key], 'nothing is left building or locked');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function testAProcessAsksItsOwnStartOnceAndKeepsItsOwnLock(): Promise<void> {
  assert.equal(ownStart(), ownStart(), 'one ask for this process start, shared by every lock');
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-own-lock-'));
  try {
    const lock = join(scratch, 'held.lock');
    const holder = JSON.stringify({ pid: process.pid, started: ownStart() });
    writeFileSync(lock, holder);
    const aWhileAgo = new Date(Date.now() - 5000);
    utimesSync(lock, aWhileAgo, aWhileAgo);
    const starts = new Map<number, number | undefined>();
    assert.equal(await tryTake(lock, holder, starts), false, 'a lock this process holds stays held');
    assert.equal(starts.get(process.pid), ownStart(), 'its own start comes from the one ask');
    assert.equal(readFileSync(lock, 'utf8'), holder);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const SAVES_SHADERS = join('Godot', 'app_userdata', 'Game', 'shader_cache');

async function savedRun(
  scratch: string,
  home: string,
  project: string,
  godot: string,
): Promise<{ user: string; claim: string | undefined }> {
  const user = pipelineRunIn(join(scratch, 'saves'), 10, { [PIPELINE_FILE_NAME]: Buffer.from('pp') });
  const claim = await claimPipelineCache(user);
  await keepPipelineCache(user, project, godot, home);
  return { user, claim };
}

export async function testASavedRunsFolderGivesTheCacheBackAndTheNextStartIsSeeded(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    const user = join(scratch, 'saves', 'user');
    const claim = await claimPipelineCache(user);
    pipelineRunIn(join(scratch, 'saves'), 10, { [PIPELINE_FILE_NAME]: Buffer.from('pp') });
    const save = join(user, 'Godot', 'app_userdata', 'Game', 'save.dat');
    const editors = join(user, 'Godot', 'app_userdata', 'Game', 'vulkan', 'pipelines.gpu.editor.cache');
    writeFileSync(save, 'progress');
    writeFileSync(editors, 'editor');
    await returnPipelineCache(user, project, godot, claim, {}, home);
    assert.deepEqual(readdirSync(join(user, SAVES_SHADERS)), [], 'no shader file is left');
    assert.deepEqual(Object.keys(pipelineFilesOf(user)), [basename(editors)], 'nor a pipeline file');
    assert.equal(readFileSync(save, 'utf8'), 'progress', 'the save stays');
    await claimPipelineCache(user);
    await seedPipelineCache(user, project, godot, home);
    assert.equal(readFileSync(join(user, SAVES_SHADERS, 'a.bin'), 'utf8'), 'x'.repeat(10));
    assert.equal(pipelineFilesOf(user)[PIPELINE_FILE_NAME]?.toString(), 'pp');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function testALaterStartInTheSameSavesFolderKeepsItsCache(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    const { user, claim } = await savedRun(scratch, home, project, godot);
    const release = holdTheKeptLock(home);
    const returning = returnPipelineCache(user, project, godot, claim, {}, home);
    await claimPipelineCache(user);
    release();
    await returning;
    assert.ok(existsSync(join(user, SAVES_SHADERS, 'a.bin')), 'the later start keeps its shaders');
    assert.equal(pipelineFilesOf(user)[PIPELINE_FILE_NAME]?.toString(), 'pp');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function testAKeepThatCouldNotTakeTheLockLeavesTheSavesFolderItsCache(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    const { user, claim } = await savedRun(scratch, home, project, godot);
    writeFileSync(join(user, SAVES_SHADERS, 'b.bin'), 'new');
    const release = holdTheKeptLock(home);
    const returning = returnPipelineCache(user, project, godot, claim, {}, home);
    // Past the keep's own wait for the lock, so only a later step could still take it.
    await delay(11_000);
    release();
    await returning;
    assert.deepEqual(readdirSync(join(user, SAVES_SHADERS)).toSorted(), ['a.bin', 'b.bin']);
    assert.equal(pipelineFilesOf(user)[PIPELINE_FILE_NAME]?.toString(), 'pp');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function testARunAtTheCeilingLeavesNoShaderTheKeptSetDropped(): Promise<void> {
  const { scratch, home, project, godot } = pipelineScratch();
  try {
    await keepPipelineCache(
      shaderRunIn(join(scratch, 'first'), { 'old.bin': 'aaaa', 'newer.bin': 'bbbb' }),
      project,
      godot,
      home,
    );
    const [key] = readdirSync(join(home, 'pipeline-caches'));
    const kept = join(home, 'pipeline-caches', key ?? '', 'shader_cache');
    for (const [name, days] of [
      ['old.bin', 2],
      ['newer.bin', 1],
    ] as const) {
      const then = new Date(Date.now() - days * 86_400_000);
      utimesSync(join(kept, name), then, then);
    }
    const user = join(scratch, 'saves', 'user');
    const claim = await claimPipelineCache(user);
    await seedPipelineCache(user, project, godot, home);
    shaderRunIn(join(scratch, 'saves'), { 'new.bin': 'cccc' });
    await returnPipelineCache(user, project, godot, claim, {}, home, 8);
    assert.deepEqual(readdirSync(join(user, SAVES_SHADERS)), [], 'no shader file is left');
    assert.deepEqual(
      readdirSync(kept).toSorted(),
      ['new.bin', 'newer.bin'],
      'the kept set holds the new one',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
