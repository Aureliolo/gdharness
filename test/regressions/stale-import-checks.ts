import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importedIntoTheProject, staleImports } from '../../src/import-freshness.js';
import { writeImported } from '../support/regression/imported-files.js';
import { delay } from '../support/regression/waiting.js';

export async function testStaleImportsNameEachReason(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-stale-reasons-'));
  try {
    writeImported(project, 'a_current.png', 'A');
    writeImported(project, 'b_no_output.png', 'B', { output: false });
    writeImported(project, 'c_other_source.png', 'C', { sourceFile: 'res://elsewhere.png' });
    writeImported(project, 'd_no_uid.png', 'D', { uid: false });
    writeImported(project, 'e_nothing_imported.png', 'E', { listed: false });
    writeImported(project, 'f_no_record.png', 'F', { record: false });
    writeImported(project, 'g_changed.png', 'G', { record: 'before' });
    writeImported(project, 'i_kept.png', 'I', { importer: 'keep', output: false, record: false });
    writeImported(project, 'j_skipped.png', 'J', { importer: 'skip', uid: false });
    writeImported(project, 'k_failed.png', 'K', { valid: false, uid: false, listed: false, output: false });
    writeImported(project, 'l_failed_then_changed.png', 'L', {
      valid: false,
      uid: false,
      listed: false,
      output: false,
      record: 'before',
    });
    writeFileSync(join(project, 'h_never.png'), 'H');
    writeFileSync(join(project, 'm_not_an_import.json'), '{}');
    mkdirSync(join(project, 'ignored'));
    writeFileSync(join(project, 'ignored', '.gdignore'), '');
    writeFileSync(join(project, 'ignored', 'raw.png'), 'R');
    mkdirSync(join(project, '.hidden'));
    writeFileSync(join(project, '.hidden', 'raw.png'), 'R');
    mkdirSync(join(project, 'addons', 'ours'), { recursive: true });
    writeFileSync(join(project, 'addons', 'ours', '.gdharness-version'), '1');
    writeFileSync(join(project, 'addons', 'ours', 'raw.png'), 'R');
    writeFileSync(join(project, 'orphan.png.import'), '[remap]\n');
    const changed = 'the source changed after it was imported';
    assert.deepEqual(await staleImports(project), [
      { path: 'res://b_no_output.png', reason: 'its imported output is not on disk' },
      { path: 'res://c_other_source.png', reason: 'its import file was written for res://elsewhere.png' },
      { path: 'res://d_no_uid.png', reason: 'its import file has no uid, which the import writes' },
      {
        path: 'res://e_nothing_imported.png',
        reason:
          'its import file names no imported output, as one written before the engine imports from it does',
      },
      { path: 'res://f_no_record.png', reason: 'its import recorded no hash of its source' },
      { path: 'res://g_changed.png', reason: changed },
      { path: 'res://h_never.png', reason: 'it has not been imported' },
      { path: 'res://l_failed_then_changed.png', reason: changed },
    ]);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }

  const edited = mkdtempSync(join(tmpdir(), 'gdharness-stale-sidecar-'));
  try {
    writeImported(edited, 'a.png', 'A');
    const sidecar = readFileSync(join(edited, 'a.png.import'), 'utf8');
    const cache = (md5: string): void => {
      mkdirSync(join(edited, '.godot', 'editor'), { recursive: true });
      writeFileSync(
        join(edited, '.godot', 'editor', 'filesystem_cache10'),
        `1\n::res://::0\na.png::Texture2D::uid://b1::0::0::0::0::x<>x<>x<>x<>x<>${md5}<>x::\n`,
      );
    };
    cache(createHash('md5').update(sidecar).digest('hex'));
    assert.deepEqual(await staleImports(edited), [], 'a sidecar as the editor imported it');
    cache('0'.repeat(32));
    assert.deepEqual(await staleImports(edited), [
      {
        path: 'res://a.png',
        reason: 'its import file changed after it was imported, as setting an option does',
      },
    ]);
  } finally {
    rmSync(edited, { recursive: true, force: true });
  }

  const wrote = mkdtempSync(join(tmpdir(), 'gdharness-imported-into-'));
  try {
    writeFileSync(
      join(wrote, 'words.csv.import'),
      '[remap]\n\nimporter="csv_translation"\n\n[deps]\n\nsource_file="res://words.csv"\n' +
        'dest_files=["res://words.en.translation", "res://words.de.translation", "res://.godot/imported/x.md5"]\n',
    );
    writeFileSync(join(wrote, 'plain.png.import'), '[deps]\n\ndest_files=["res://.godot/imported/p.ctex"]\n');
    assert.deepEqual(
      importedIntoTheProject(wrote, ['res://words.csv', 'res://plain.png', 'res://never.png']),
      { 'res://words.csv': ['res://words.en.translation', 'res://words.de.translation'] },
      'a source that wrote nothing there, or has no sidecar, is left out',
    );
  } finally {
    rmSync(wrote, { recursive: true, force: true });
  }
}

export async function testASourceRewrittenInTheSameClockStepIsSeen(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-stale-clock-'));
  try {
    writeImported(project, 'a.bmp', 'AAAA');
    const file = join(project, 'a.bmp');
    const tick = new Date('2026-11-09T10:00:00Z');
    utimesSync(file, tick, tick);
    assert.deepEqual(await staleImports(project), [], 'as imported');
    await delay(60);
    writeFileSync(file, 'BBBB');
    utimesSync(file, tick, tick);
    assert.equal(
      statSync(file).mtimeMs,
      tick.getTime(),
      'the fixture leaves the modification time as it was',
    );
    assert.deepEqual(
      await staleImports(project),
      [{ path: 'res://a.bmp', reason: 'the source changed after it was imported' }],
      'the same size and the same time, other bytes',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testStaleImportsWalkLinksAndSpellingsAsTheFileSystemDoes(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-stale-walk-'));
  try {
    const project = join(root, 'project');
    writeImported(project, 'Hero.png', 'PNG', { sidecarName: 'hero.png.import' });
    const opensAsOne = existsSync(join(project, 'Hero.png.import'));
    assert.deepEqual(
      await staleImports(project),
      opensAsOne ? [] : [{ path: 'res://Hero.png', reason: 'it has not been imported' }],
      `a sidecar spelled in another case, which this file system ${opensAsOne ? 'opens as one file' : 'keeps apart'}`,
    );

    const outside = join(root, 'shared-art');
    mkdirSync(outside);
    writeFileSync(join(outside, 'new.png'), 'PNG2');
    writeFileSync(join(outside, 'kept.png'), 'PNG3');
    writeFileSync(
      join(outside, 'kept.png.import'),
      '[remap]\n\nimporter="keep"\n\n[deps]\n\nsource_file="res://art/kept.png"\n',
    );
    mkdirSync(join(project, 'plain'));
    writeFileSync(join(project, 'plain', 'new.png'), 'PNG2');
    symlinkSync(outside, join(project, 'art'), 'junction');
    symlinkSync(project, join(project, 'plain', 'back'), 'junction');
    const stale = (await staleImports(project)).filter((one) => one.path !== 'res://Hero.png');
    assert.deepEqual(
      stale,
      [
        { path: 'res://art/new.png', reason: 'it has not been imported' },
        { path: 'res://plain/new.png', reason: 'it has not been imported' },
      ],
      'a folder behind a link is walked as a folder, and a link back up the tree is entered once',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function testTheImportCheckAsksAboutManyAssetsAtOnce(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-stale-at-once-'));
  try {
    const names = ['a.bmp', 'b.bmp', 'c.bmp'];
    for (const name of names) {
      writeImported(project, name, name);
    }
    let waiting = 0;
    let most = 0;
    const counted = async <T>(answer: () => Promise<T>): Promise<T> => {
      most = Math.max(most, ++waiting);
      try {
        return await answer();
      } finally {
        waiting -= 1;
      }
    };
    const check = async (): ReturnType<typeof staleImports> =>
      await staleImports(project, {
        stat: (file) => counted(() => stat(file)),
        read: (file) => counted(() => readFile(file)),
      });
    assert.deepEqual(await check(), [], 'as imported');
    assert.ok(
      most >= names.length,
      `every asset was asked about before one answered, and ${String(most)} were`,
    );
    writeFileSync(join(project, 'b.bmp'), 'other bytes');
    assert.deepEqual(await check(), [
      { path: 'res://b.bmp', reason: 'the source changed after it was imported' },
    ]);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
