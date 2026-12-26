import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { keepPipelineCache, seedPipelineCache } from '../../src/pipeline-cache.js';
import { get } from '../support/json.js';
import {
  PIPELINE_FILE_NAME,
  pipelineFilesOf,
  pipelineRunIn,
  pipelineScratch,
} from '../support/regression/kept-caches.js';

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

export async function testAnEnginesHashIsKeptUntilTheEngineChanges(): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-engine-hash-'));
  try {
    const home = join(scratch, 'home');
    const project = join(scratch, 'game');
    const godot = join(scratch, 'godot.exe');
    const builds = join(home, 'engine-builds.json');
    mkdirSync(project);
    mkdirSync(home);
    writeFileSync(godot, 'engine');
    const stateOf = (): string => {
      const { size, mtimeMs, ctimeMs } = statSync(godot);
      return [resolve(godot), size, mtimeMs, ctimeMs].join('|');
    };
    const hashOf = (bytes: string): string =>
      `${String(bytes.length)}|${createHash('sha256').update(bytes).digest('hex')}`;
    const engineRecorded = async (name: string): Promise<string> => {
      const user = join(scratch, name);
      const shaders = join(user, 'Godot', 'app_userdata', 'Game', 'shader_cache');
      mkdirSync(shaders, { recursive: true });
      writeFileSync(join(shaders, 'pipelines.cache'), name);
      await keepPipelineCache(user, project, godot, home);
      const folder = readdirSync(join(home, 'pipeline-caches')).find((entry) => !entry.includes('.')) ?? '';
      const record: unknown = JSON.parse(
        readFileSync(join(home, 'pipeline-caches', folder, 'kept.json'), 'utf8'),
      );
      return String(get(record, 'engine'));
    };
    writeFileSync(builds, JSON.stringify({ [stateOf()]: 'kept earlier' }));
    assert.equal(await engineRecorded('first'), 'kept earlier', 'the hash an earlier process kept is used');
    writeFileSync(godot, 'a newer engine');
    assert.equal(await engineRecorded('second'), hashOf('a newer engine'), 'a changed engine is hashed');
    const kept: unknown = JSON.parse(readFileSync(builds, 'utf8'));
    assert.equal(get(kept, stateOf()), hashOf('a newer engine'), 'and its hash is kept');
    writeFileSync(builds, 'not json');
    writeFileSync(godot, 'the newest engine of all');
    assert.equal(
      await engineRecorded('third'),
      hashOf('the newest engine of all'),
      'a broken file is no answer',
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
