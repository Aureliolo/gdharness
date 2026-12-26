import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { staleImports } from '../../src/import-freshness.js';
import { asArray, get, text } from '../support/json.js';
import { solidPng } from '../support/png.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

export async function testARunImportsWhatChangedFirst(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('import-first regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-import-first-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="ImportFirst"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    writeFileSync(join(project, 'picture.png'), solidPng(40, 160, 40));
    mkdirSync(join(project, 'ignored'));
    writeFileSync(join(project, 'ignored', '.gdignore'), '');
    writeFileSync(join(project, 'ignored', 'raw.png'), solidPng(1, 2, 3));
    mkdirSync(join(project, '.hidden'));
    writeFileSync(join(project, '.hidden', 'raw.png'), solidPng(1, 2, 3));
    writeFileSync(join(project, 'broken.png'), 'not an image');
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(project, 'test'));
    writeFileSync(
      join(project, 'test', 'picture_test.gd'),
      'extends GdUnitTestSuite\n\n\nfunc test_the_picture_loads() -> void:\n\tassert_object(load("res://picture.png")).is_not_null()\n',
    );
    await withStdioServer(async (_call, request) => {
      const answer = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        const response = await request(
          'tools/call',
          { name, arguments: { projectPath: project, ...args } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        assert.notEqual(get(response, 'result', 'isError'), true, `${name} refused: ${blocks.join('\n')}`);
        return JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
      };
      const behindByStatus = async (): Promise<{ path: string; reason: string }[]> =>
        asArray(get(await answer('project_import', { op: 'status' }), 'resources'))
          .filter((one) => get(one, 'status') === 'needs_reimport')
          .map((one) => ({ path: text(get(one, 'path')), reason: text(get(one, 'reason')) }))
          .toSorted((one, other) => one.path.localeCompare(other.path));

      const imported = await answer('project_import', { op: 'reimport' });
      assert.ok(asArray(get(imported, 'reimported')).includes('res://picture.png'), JSON.stringify(imported));
      assert.deepEqual(await behindByStatus(), [], 'status reads the imported project current');
      assert.deepEqual(await staleImports(project), [], 'and so does the check, or every run would import');
      const current = await answer('editor_run', { op: 'check' });
      assert.equal(get(current, 'booted'), true, JSON.stringify(current));
      assert.deepEqual(
        [get(current, 'importedFirst'), get(current, 'importTookMs')],
        [undefined, undefined],
        `nothing was behind, and so nothing was timed: ${JSON.stringify(current)}`,
      );

      writeFileSync(join(project, 'picture.png'), solidPng(160, 40, 40));
      writeFileSync(join(project, 'added.png'), solidPng(40, 40, 160));
      const flagged = await staleImports(project);
      assert.deepEqual(
        flagged,
        [
          { path: 'res://added.png', reason: 'it has not been imported' },
          { path: 'res://picture.png', reason: 'the source changed after it was imported' },
        ],
        JSON.stringify(flagged),
      );
      assert.deepEqual(
        await behindByStatus(),
        flagged,
        'the check and status name the same files, for the same reasons',
      );
      writeFileSync(join(project, 'addons', 'gdUnit4', 'probe_icon.png'), solidPng(40, 160, 40));
      writeFileSync(join(project, 'addons', 'gdUnit4', 'probe_extra.gd'), 'extends RefCounted\n');

      const checked = await answer('editor_run', { op: 'check' });
      assert.equal(get(checked, 'booted'), true, JSON.stringify(checked));
      assert.deepEqual(
        asArray(get(checked, 'importedFirst')).map(String).toSorted(),
        ['res://added.png', 'res://picture.png'],
        `the boot check imported both first: ${JSON.stringify(checked)}`,
      );
      assert.deepEqual(
        [
          get(checked, 'importedInAddons'),
          get(checked, 'uidsWrittenInAddons'),
          get(checked, 'uidsWrittenFirst'),
        ],
        [{ gdUnit4: 1 }, { gdUnit4: 1 }, undefined],
        `and counted the addon's picture and script by addon: ${JSON.stringify(checked)}`,
      );
      assert.ok(
        Number(get(checked, 'importTookMs')) > 0,
        `and says how long the import took: ${JSON.stringify(checked)}`,
      );
      assert.deepEqual(
        asArray(get(checked, 'notImportedFirst', 0, 'paths')),
        ['res://broken.png'],
        JSON.stringify(checked),
      );
      assert.match(
        text(get(checked, 'importNote')),
        /^The files under notImportedFirst are still on their previous import, so this run shows what they held before\./,
        JSON.stringify(checked),
      );
      assert.deepEqual(await behindByStatus(), [], 'and status reads them current after it');

      const same = readFileSync(join(project, 'picture.png'));
      writeFileSync(join(project, 'picture.png'), same);
      assert.deepEqual(await staleImports(project), [], 'a rewrite byte for byte is current');

      writeFileSync(join(project, 'broken.png'), solidPng(160, 40, 160));
      const mended = await answer('editor_run', { op: 'check' });
      assert.deepEqual(
        asArray(get(mended, 'importedFirst')).map(String),
        ['res://broken.png'],
        `a failed import whose source was mended is imported first: ${JSON.stringify(mended)}`,
      );
      assert.equal(get(mended, 'notImportedFirst'), undefined, JSON.stringify(mended));

      writeFileSync(join(project, 'lines.csv'), 'keys,en\nHELLO,Hello\n');
      const translated = await answer('project_test', { path: 'res://test' });
      assert.deepEqual(
        asArray(get(translated, 'importedFirst')).map(String),
        ['res://lines.csv'],
        `a new CSV is imported first: ${JSON.stringify(translated)}`,
      );

      writeFileSync(join(project, 'picture.png'), solidPng(160, 160, 40));
      writeFileSync(
        join(project, 'test', 'second_test.gd'),
        'extends GdUnitTestSuite\n\n\nfunc test_true() -> void:\n\tassert_bool(true).is_true()\n',
      );
      const tested = await answer('project_test', { path: 'res://test' });
      assert.equal(get(tested, 'passed'), true, JSON.stringify(tested));
      assert.deepEqual(
        asArray(get(tested, 'importedFirst')).map(String),
        ['res://picture.png'],
        `the test run imported the picture first: ${JSON.stringify(tested)}`,
      );
      assert.deepEqual(
        asArray(get(tested, 'uidsWrittenFirst')).map(String),
        ['res://test/second_test.gd'],
        `and named the sidecar the import wrote: ${JSON.stringify(tested)}`,
      );
      assert.equal(get(tested, 'uidsMissing'), undefined, JSON.stringify(tested));
      assert.deepEqual(await behindByStatus(), [], 'and status reads it current after the test run');

      const sidecar = join(project, 'picture.png.import');
      const sidecarShapes = [
        {
          reason: 'its import file changed after it was imported, as setting an option does',
          rewrite: (): void => {
            writeFileSync(
              sidecar,
              readFileSync(sidecar, 'utf8').replace('mipmaps/generate=false', 'mipmaps/generate=true'),
            );
          },
        },
        {
          reason:
            'its import file names no imported output, as one written before the engine imports from it does',
          rewrite: (): void => {
            writeFileSync(
              sidecar,
              readFileSync(sidecar, 'utf8')
                .replace(/^path=.*\r?\n/m, '')
                .replace(/\[deps\][\s\S]*?(?=\r?\n\[|$)/, ''),
            );
            for (const name of readdirSync(join(project, '.godot', 'editor'))) {
              if (name.startsWith('filesystem_cache')) {
                rmSync(join(project, '.godot', 'editor', name));
              }
            }
          },
        },
      ];
      for (const { reason, rewrite } of sidecarShapes) {
        const before = readFileSync(sidecar, 'utf8');
        rewrite();
        assert.notEqual(readFileSync(sidecar, 'utf8'), before, `the rewrite changed the sidecar: ${reason}`);
        const behindNow = await staleImports(project);
        assert.deepEqual(behindNow, [{ path: 'res://picture.png', reason }], JSON.stringify(behindNow));
        assert.deepEqual(await behindByStatus(), behindNow, 'status names it for the same reason');
        const ran = await answer('project_test', { path: 'res://test' });
        assert.equal(get(ran, 'passed'), true, `the suite loads the picture: ${JSON.stringify(ran)}`);
        assert.deepEqual(
          asArray(get(ran, 'importedFirst')).map(String),
          ['res://picture.png'],
          `the test run imported it first: ${JSON.stringify(ran)}`,
        );
        assert.match(
          readFileSync(sidecar, 'utf8'),
          /^path="res:\/\/\.godot\/imported\//m,
          'its sidecar names its output',
        );
        assert.deepEqual(await staleImports(project), [], `and it reads current after: ${reason}`);
      }

      writeFileSync(join(project, 'picture.png'), solidPng(40, 160, 160));
      writeFileSync(join(project, 'helper.gd'), 'extends Node\n');
      const reimported = await answer('project_import', { op: 'reimport' });
      assert.deepEqual(
        [asArray(get(reimported, 'reimported')).map(String), get(reimported, 'uidsWritten')],
        [['res://picture.png'], ['res://helper.gd']],
        `a reimport names the picture it imported and the sidecar it wrote: ${JSON.stringify(reimported)}`,
      );
      assert.ok(existsSync(join(project, 'helper.gd.uid')), 'and the sidecar is on disk');
    });
  } finally {
    sweep(project);
  }
}
