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
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { importedIntoTheProject, staleImports } from '../../src/import-freshness.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { solidPng } from '../support/png.js';
import { writeImported } from '../support/regression/imported-files.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * A run imports what changed on disk since its last import before it starts, and names it.
 *
 * Issue #1166, from game-b: a picture redrawn by a script, then `project_test` and `editor_run
 * start`, and both ran on the old import while project_import status called it needs_reimport.
 * The check that decides whether to import reads files, so it is held to agree with status both
 * ways: nothing on a project just imported, which would otherwise cost every run an import pass,
 * and the same files and reasons once a picture is overwritten and another added. A rewrite byte
 * for byte is current, as the editor judges it. Then a boot check and a test run each import first,
 * and status reads every file current after.
 */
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
    // Walked past by both: never imported, and never counted as behind.
    mkdirSync(join(project, 'ignored'));
    writeFileSync(join(project, 'ignored', '.gdignore'), '');
    writeFileSync(join(project, 'ignored', 'raw.png'), solidPng(1, 2, 3));
    mkdirSync(join(project, '.hidden'));
    writeFileSync(join(project, '.hidden', 'raw.png'), solidPng(1, 2, 3));
    // An import that fails: behind only once its source changes, since importing the same bytes
    // again fails again.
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
      assert.deepEqual(staleImports(project), [], 'and so does the check, or every run would import');
      const current = await answer('editor_run', { op: 'check' });
      assert.equal(get(current, 'booted'), true, JSON.stringify(current));
      assert.deepEqual(
        [get(current, 'importedFirst'), get(current, 'importTookMs')],
        [undefined, undefined],
        `nothing was behind, and so nothing was timed: ${JSON.stringify(current)}`,
      );

      writeFileSync(join(project, 'picture.png'), solidPng(160, 40, 40));
      writeFileSync(join(project, 'added.png'), solidPng(40, 40, 160));
      const flagged = staleImports(project);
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
      // An addon's own files are counted rather than named: a first run after gdUnit4 was copied in
      // named every one of its two hundred scripts.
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
      // An engine's import pass takes seconds, and a reading of none would say the time was not taken.
      assert.ok(
        Number(get(checked, 'importTookMs')) > 0,
        `and says how long the import took: ${JSON.stringify(checked)}`,
      );
      // The import retries the failed one too, as project_import reimport does, and says it stayed.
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
      assert.deepEqual(staleImports(project), [], 'a rewrite byte for byte is current');

      // The failed one mended, alone, which is the change that lets its import succeed.
      writeFileSync(join(project, 'broken.png'), solidPng(160, 40, 160));
      const mended = await answer('editor_run', { op: 'check' });
      assert.deepEqual(
        asArray(get(mended, 'importedFirst')).map(String),
        ['res://broken.png'],
        `a failed import whose source was mended is imported first: ${JSON.stringify(mended)}`,
      );
      assert.equal(get(mended, 'notImportedFirst'), undefined, JSON.stringify(mended));

      // Translations, which the engine imports from a CSV as it does a picture, and alone: anything
      // else changed would start the import pass that takes the CSV in with it.
      writeFileSync(join(project, 'lines.csv'), 'keys,en\nHELLO,Hello\n');
      const translated = await answer('project_test', { path: 'res://test' });
      assert.deepEqual(
        asArray(get(translated, 'importedFirst')).map(String),
        ['res://lines.csv'],
        `a new CSV is imported first: ${JSON.stringify(translated)}`,
      );

      writeFileSync(join(project, 'picture.png'), solidPng(160, 160, 40));
      // A suite with no .uid yet, which the import gives it, as the editor's scan would.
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

      // Issue #1361: the sidecar changed and the source did not, first as setting an option does,
      // then as a tool writes one for the engine to import from, with no output named, in a
      // checkout without the editor's cache, where the record of the last import still matches.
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
        const behindNow = staleImports(project);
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
        assert.deepEqual(staleImports(project), [], `and it reads current after: ${reason}`);
      }

      // Asked for directly, the reimport writes the same sidecars, and names them as the run does.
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

/**
 * Each reason a source's import is behind it, read off the files with no engine: the output gone, a
 * sidecar written for another file or without a uid or an output, no hash of the source, a source
 * that changed, a sidecar changed since the editor read it, and a file never imported. What is
 * current, kept, skipped or a failed import on unchanged bytes is not behind. Names starting with a
 * dot, folders holding `.gdignore` and addons gdharness installed are not walked.
 */
export function testStaleImportsNameEachReason(): void {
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
    assert.deepEqual(staleImports(project), [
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

  // A sidecar changed after the editor read it, by the hash the editor's cache keeps of it.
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
    assert.deepEqual(staleImports(edited), [], 'a sidecar as the editor imported it');
    cache('0'.repeat(32));
    assert.deepEqual(staleImports(edited), [
      {
        path: 'res://a.png',
        reason: 'its import file changed after it was imported, as setting an option does',
      },
    ]);
  } finally {
    rmSync(edited, { recursive: true, force: true });
  }

  // What an import wrote into the project itself, apart from what it kept under .godot.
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

/**
 * A source rewritten at the same size, with its modification time put back, is read again: the
 * hash kept for a file is kept by the change time too, which only a write moves. On a volume that
 * stamps whole seconds a second write inside the step leaves the modification time as it was.
 */
export async function testASourceRewrittenInTheSameClockStepIsSeen(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-stale-clock-'));
  try {
    writeImported(project, 'a.bmp', 'AAAA');
    const file = join(project, 'a.bmp');
    const tick = new Date('2026-11-09T10:00:00Z');
    utimesSync(file, tick, tick);
    assert.deepEqual(staleImports(project), [], 'as imported');
    await delay(60);
    writeFileSync(file, 'BBBB');
    utimesSync(file, tick, tick);
    assert.equal(
      statSync(file).mtimeMs,
      tick.getTime(),
      'the fixture leaves the modification time as it was',
    );
    assert.deepEqual(
      staleImports(project),
      [{ path: 'res://a.bmp', reason: 'the source changed after it was imported' }],
      'the same size and the same time, other bytes',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * The walk finds what the engine's walk finds: a source whose sidecar the file system opens under
 * another spelling has one, and a folder behind a link is walked, a link back up the tree once.
 */
export function testStaleImportsWalkLinksAndSpellingsAsTheFileSystemDoes(): void {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-stale-walk-'));
  try {
    const project = join(root, 'project');
    writeImported(project, 'Hero.png', 'PNG', { sidecarName: 'hero.png.import' });
    const opensAsOne = existsSync(join(project, 'Hero.png.import'));
    assert.deepEqual(
      staleImports(project),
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
    const stale = staleImports(project).filter((one) => one.path !== 'res://Hero.png');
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

/**
 * A project other than the server's own runs the engine its own harness config names, and the
 * answer names that engine.
 *
 * Issue #1425: a server configured for one checkout of a game ran `project_test` on a second
 * checkout pinned to an older engine, and its suites ran on the server's newer engine with nothing
 * naming it. Here the second project's config names a link to the same Godot under another name,
 * and its suite asserts the executable it runs in. A third names an empty file, which is no engine,
 * so a call on it is refused naming the config and the file, where one run on the server's engine
 * would succeed. The server's own project names that empty file too, and is still run on the
 * server's engine.
 */
export async function testAnotherCheckoutRunsTheEngineItsConfigNames(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('per-checkout engine regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-checkout-engine-'));
  try {
    const project = (name: string, engine: string): string => {
      const path = join(root, name);
      mkdirSync(join(path, 'engine'), { recursive: true });
      writeFileSync(
        join(path, 'project.godot'),
        `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="${name}"\n`,
      );
      writeFileSync(
        join(path, '.mcp.json'),
        JSON.stringify({
          mcpServers: { gdharness: { command: 'npx', env: { GODOT_PATH: `engine/${engine}` } } },
        }),
      );
      return path;
    };
    const empty = `empty${extname(godotPath)}`;
    const own = project('own', empty);
    writeFileSync(join(own, 'engine', empty), '');
    const unstartable = project('unstartable', empty);
    writeFileSync(join(unstartable, 'engine', empty), '');
    const pinnedName = `pinned-${basename(godotPath)}`;
    const pinned = project('pinned', pinnedName);
    const pinnedEngine = join(pinned, 'engine', pinnedName);
    try {
      linkSync(godotPath, pinnedEngine);
    } catch {
      cpSync(godotPath, pinnedEngine);
    }
    cpSync(gdunit, join(pinned, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(pinned, 'test'));
    writeFileSync(
      join(pinned, 'test', 'engine_test.gd'),
      `extends GdUnitTestSuite\n\n\nfunc test_the_pinned_engine_runs() -> void:\n\tassert_str(OS.get_executable_path().get_file()).is_equal("${pinnedName}")\n`,
    );

    await withStdioServer(
      async (_call, request) => {
        const answer = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
          const response = await request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
          const blocks = asArray(get(response, 'result', 'content')).map((block) =>
            String(get(block, 'text')),
          );
          assert.notEqual(get(response, 'result', 'isError'), true, `${name} refused: ${blocks.join('\n')}`);
          return JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
        };

        const ownInfo = await answer('project_info', { projectPath: own, include: ['classes'] });
        assert.equal(
          get(ownInfo, 'classes', 'error'),
          undefined,
          `the own project ran: ${JSON.stringify(ownInfo)}`,
        );
        assert.equal(
          get(ownInfo, 'engineNote'),
          undefined,
          `on the server's engine: ${JSON.stringify(ownInfo)}`,
        );

        const refused = await request(
          'tools/call',
          { name: 'project_info', arguments: { projectPath: unstartable, include: ['classes'] } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const refusedText = asArray(get(refused, 'result', 'content'))
          .map((block) => String(get(block, 'text')))
          .join('\n');
        assert.equal(
          get(refused, 'result', 'isError'),
          true,
          `a record that is no engine is refused: ${refusedText}`,
        );
        assert.ok(
          refusedText.includes(
            `The harness config of ${unstartable} names ${join(unstartable, 'engine', empty)} under GODOT_PATH, which `,
          ),
          refusedText,
        );

        const tested = await answer('project_test', { projectPath: pinned, path: 'res://test' });
        assert.equal(
          get(tested, 'passed'),
          true,
          `the suite ran in the pinned engine: ${JSON.stringify(tested)}`,
        );
        assert.match(
          text(get(tested, 'engineNote')),
          /^This ran Godot 4\.\S+ at .+, which the harness config of .+ names, rather than this server's engine at .+\.$/,
          JSON.stringify(tested),
        );
        assert.ok(text(get(tested, 'engineNote')).includes(pinnedEngine), JSON.stringify(tested));
      },
      { GDHARNESS_PROJECT: own, GDHARNESS_BRIDGE_PORT: String(await reservePort()) },
    );
  } finally {
    sweep(root);
  }
}

/**
 * project_import uid answers the uid a resource holds and the file it was read from.
 *
 * One of each place the engine keeps one: a script's `.uid` sidecar, an imported image's `.import`
 * file, which the import pass writes, and a scene's own header. Each answer is compared with the
 * text of that file, so a uid read from somewhere else or made up fails.
 */
export async function testTheUidOfAResourceIsWhatItsFileHolds(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('uid regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-uid-'));
  const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Uid"\n',
    );
    writeFileSync(join(project, 'tool.gd'), 'extends Node\n');
    writeFileSync(join(project, 'tool.gd.uid'), 'uid://btoolsidecar\n');
    writeFileSync(join(project, 'icon.png'), solidPng(40, 160, 40));
    writeFileSync(
      join(project, 'level.tscn'),
      '[gd_scene format=3 uid="uid://blevelheader"]\n\n[node name="Level" type="Node"]\n',
    );
    await server.initialize('regression-test');
    const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
      parseTextContent(
        await server.request(
          'tools/call',
          { name, arguments: { projectPath: project, ...args } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
    const imported = await call('project_import', { op: 'reimport' });
    assert.deepEqual(asArray(get(imported, 'reimported')), ['res://icon.png'], JSON.stringify(imported));

    const script = await call('project_import', { op: 'uid', resourcePath: 'res://tool.gd' });
    assert.equal(get(script, 'uid'), 'uid://btoolsidecar', JSON.stringify(script));
    assert.equal(get(script, 'from'), 'res://tool.gd.uid', JSON.stringify(script));

    const sidecar = readFileSync(join(project, 'icon.png.import'), 'utf8');
    const fromImport = /^uid="(uid:\/\/[^"]+)"/m.exec(sidecar)?.[1];
    assert.ok(fromImport !== undefined, `the import should have written a uid: ${sidecar}`);
    const image = await call('project_import', { op: 'uid', resourcePath: 'icon.png' });
    assert.equal(get(image, 'uid'), fromImport, JSON.stringify(image));
    assert.equal(get(image, 'from'), 'res://icon.png.import', JSON.stringify(image));

    const scene = await call('project_import', { op: 'uid', resourcePath: 'res://level.tscn' });
    assert.equal(get(scene, 'uid'), 'uid://blevelheader', JSON.stringify(scene));
  } finally {
    await server.stop();
    sweep(project);
  }
}

/**
 * project_import reimport reimports, without an editor, through the engine's own import pass.
 *
 * It answered "requested" and did nothing, and set_options said reimport_triggered over a sidecar
 * it had only written. The pass reimports only what it judges stale, and it never tries a failed
 * import again, so each case here is one the pass would skip on its own: a failed import whose
 * source has since been fixed, and a current resource reimported with force, once with the editor's
 * filesystem cache and once without it, since the two reach the reimport by different checks.
 * The output's time is read before and after, because an answer built from a status read alone
 * would pass on a resource nothing touched.
 */
export async function testAReimportReimportsThroughTheEngine(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('reimport regression skipped (Godot not found)');
    return;
  }

  const project = mkdtempSync(join(tmpdir(), 'gdharness-reimport-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Reimport"\n',
    );
    writeFileSync(join(project, 'good.png'), solidPng(40, 160, 40));
    writeFileSync(join(project, 'broken.png'), 'not an image yet');

    const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
    try {
      await server.initialize('regression-test');
      const call = async (args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request(
            'tools/call',
            { name: 'project_import', arguments: { projectPath: project, ...args } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
      const outputOf = (resource: string): string => {
        const sidecar = readFileSync(join(project, `${resource}.import`), 'utf8');
        const path = /^path="res:\/\/([^"]+)"/m.exec(sidecar)?.[1];
        assert.ok(path !== undefined, `${resource} should name its output: ${sidecar}`);
        return join(project, path);
      };

      // Nothing imported yet: the pass imports what it has never seen, and says what failed.
      const first = await call({ op: 'reimport' });
      assert.equal(get(first, 'via'), 'engine', JSON.stringify(first));
      assert.deepEqual(asArray(get(first, 'reimported')), ['res://good.png'], JSON.stringify(first));
      assert.equal(
        get(first, 'notReimported', 0, 'status'),
        'failed',
        `the image that is not one should be reported failed: ${JSON.stringify(first)}`,
      );

      // Fixed, which the editor never retries on its own.
      writeFileSync(join(project, 'broken.png'), solidPng(160, 40, 40));
      const fixed = await call({ op: 'reimport' });
      assert.deepEqual(
        asArray(get(fixed, 'reimported')),
        ['res://broken.png'],
        `a failed import whose source was fixed should be reimported: ${JSON.stringify(fixed)}`,
      );
      assert.deepEqual(asArray(get(fixed, 'notReimported')), [], JSON.stringify(fixed));
      // Said empty rather than left out, so a project with none reads as looked at.
      assert.deepEqual(get(fixed, 'missingSource'), [], JSON.stringify(fixed));

      const nothing = await call({ op: 'reimport' });
      assert.deepEqual(asArray(get(nothing, 'reimported')), [], JSON.stringify(nothing));
      assert.match(String(get(nothing, 'note')), /Nothing needed reimporting/, JSON.stringify(nothing));
      assert.deepEqual(get(nothing, 'missingSource'), [], JSON.stringify(nothing));

      // A sidecar whose source is gone is named when nothing needs reimporting too, which was the
      // one answer that left it off.
      writeFileSync(join(project, 'gone.png.import'), '[remap]\n\nimporter="texture"\n');
      try {
        const orphaned = await call({ op: 'reimport' });
        assert.match(String(get(orphaned, 'note')), /Nothing needed reimporting/, JSON.stringify(orphaned));
        assert.deepEqual(
          get(orphaned, 'missingSource'),
          ['res://gone.png'],
          `a sourceless sidecar is named on a reimport with nothing to do: ${JSON.stringify(orphaned)}`,
        );
      } finally {
        rmSync(join(project, 'gone.png.import'), { force: true });
      }

      // Current, with and then without the cache.
      await assertAForcedReimportOfACurrentResourceRewritesItsOutput(project, call, outputOf('good.png'));

      // Two new files and one asked for: the engine's pass imports both, so the answer names the
      // other, which the next reimport of it answered as current with nothing to show what had.
      writeFileSync(join(project, 'hero.png'), solidPng(40, 40, 160));
      writeFileSync(join(project, 'villain.png'), solidPng(160, 160, 40));
      const one = await call({ op: 'reimport', resourcePath: 'hero.png' });
      assert.deepEqual(asArray(get(one, 'reimported')), ['res://hero.png'], JSON.stringify(one));
      assert.deepEqual(get(one, 'alsoImported'), ['res://villain.png'], JSON.stringify(one));
      const villain = await call({ op: 'status', resourcePath: 'villain.png' });
      assert.equal(get(villain, 'resources', 0, 'status'), 'up_to_date', JSON.stringify(villain));
      // With nothing else behind, nothing is named beside it.
      writeFileSync(join(project, 'lone.png'), solidPng(90, 90, 90));
      const alone = await call({ op: 'reimport', resourcePath: 'lone.png' });
      assert.deepEqual(asArray(get(alone, 'reimported')), ['res://lone.png'], JSON.stringify(alone));
      assert.equal(get(alone, 'alsoImported'), undefined, JSON.stringify(alone));
      // A texture's import goes under .godot, so nothing is named as written into the project.
      assert.equal(get(one, 'wroteInProject'), undefined, JSON.stringify(one));

      // A translation's import writes one file per language beside its CSV (probe 186), which
      // version control sees and the translations setting has to name.
      writeFileSync(join(project, 'strings.csv'), 'keys,en,de\nGREETING,Hello,Hallo\n');
      const translated = await call({ op: 'reimport', resourcePath: 'strings.csv' });
      assert.deepEqual(
        asArray(get(translated, 'reimported')),
        ['res://strings.csv'],
        JSON.stringify(translated),
      );
      assert.deepEqual(
        get(translated, 'wroteInProject'),
        { 'res://strings.csv': ['res://strings.en.translation', 'res://strings.de.translation'] },
        `the translations the import wrote are named: ${JSON.stringify(translated)}`,
      );
      for (const made of ['strings.en.translation', 'strings.de.translation']) {
        assert.ok(existsSync(join(project, made)), `and ${made} is there`);
      }

      // An option, applied by the reimport that follows it.
      const set = await call({
        op: 'set_options',
        resourcePath: 'good.png',
        options: { 'compress/mode': 1 },
      });
      assert.deepEqual(asArray(get(set, 'updated_options')), ['compress/mode'], JSON.stringify(set));
      assert.deepEqual(asArray(get(set, 'reimport', 'reimported')), ['res://good.png'], JSON.stringify(set));
      const kept = readFileSync(join(project, 'good.png.import'), 'utf8');
      assert.match(kept, /^compress\/mode=1$/m, `the import should keep the option it was given:\n${kept}`);
      const current = await call({ op: 'status', resourcePath: 'good.png' });
      assert.equal(get(current, 'resources', 0, 'status'), 'up_to_date', JSON.stringify(current));
      // The same value again changes nothing, and was answered as updated and reimported.
      const again = await call({
        op: 'set_options',
        resourcePath: 'good.png',
        options: { 'compress/mode': 1 },
      });
      assert.deepEqual(
        [get(again, 'updated_options'), get(again, 'unchanged_options'), get(again, 'reimport')],
        [[], ['compress/mode'], undefined],
        JSON.stringify(again),
      );
      assert.equal(
        get(again, 'note'),
        'Not reimported: every option given already held that value, so the import file was not written.',
      );
      assert.equal(readFileSync(join(project, 'good.png.import'), 'utf8'), kept);

      // A name the importer has no option for is said to be one, after the reimport that left it
      // out: a probe gave a texture `filter`, was told it was updated, and the texture filtered as
      // before. The option beside it that is real is said to have been applied, which it was.
      const unknownOption = await server.request(
        'tools/call',
        {
          name: 'project_import',
          arguments: {
            projectPath: project,
            op: 'set_options',
            resourcePath: 'good.png',
            options: { filter: 0, 'compress/mode': 0 },
          },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const refusedText = textOf(unknownOption) ?? '';
      assert.equal(get(unknownOption, 'result', 'isError'), true, refusedText);
      assert.match(
        refusedText,
        /^filter is not an option of this resource's importer: the reimport left it out of the import file, so it changed nothing\. compress\/mode was applied\. Its options are: [^.]*compress\/mode[^.]*\./,
        refusedText,
      );
      const after = readFileSync(join(project, 'good.png.import'), 'utf8');
      assert.match(after, /^compress\/mode=0$/m, `the real option was applied:\n${after}`);
      assert.doesNotMatch(after, /^filter=/m, `and the import file holds no filter:\n${after}`);
      // With no reimport there is nothing to judge it by, and a probe's misspelt option was
      // answered as written like the real one beside it.
      const unjudged = await call({
        op: 'set_options',
        resourcePath: 'good.png',
        options: { filter: 0, 'compress/mode': 1 },
        reimport: false,
      });
      assert.equal(
        get(unjudged, 'note'),
        'Not reimported: the editor imports it with these options on its next scan, or project_import reimport does now. filter was not in the import file before, so only that reimport can tell whether the importer has it: one it lacks is dropped from the file then, and the reimport through set_options says which.',
        JSON.stringify(unjudged),
      );
      assert.deepEqual(
        get(unjudged, 'changed', 'compress/mode'),
        { was: 0, now: 1 },
        JSON.stringify(unjudged),
      );

      // importer is no option: written under params, it changed nothing and was called updated.
      // The importer argument switches it, as the Import dock's Import As does.
      const said = async (args: Record<string, unknown>): Promise<string> =>
        textOf(
          await server.request(
            'tools/call',
            { name: 'project_import', arguments: { projectPath: project, ...args } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        ) ?? '';
      const sidecar = (): string => readFileSync(join(project, 'good.png.import'), 'utf8');
      const misplaced = await said({
        op: 'set_options',
        resourcePath: 'good.png',
        options: { importer: 'image' },
      });
      assert.match(
        misplaced,
        /importer is not an import option, and the import file's params hold only those\. importer switches the importer the file is imported with/,
        misplaced,
      );
      assert.doesNotMatch(sidecar(), /^importer="image"$/m, sidecar());
      const lacked = await said({ op: 'set_options', resourcePath: 'good.png', importer: 'nonsense' });
      assert.match(
        lacked,
        /^The engine has no importer nonsense for res:\/\/good\.png, so it imported the file with texture instead\. The import file was put back as it was, on texture, and imported again\./,
        lacked,
      );
      assert.match(sidecar(), /^importer="texture"$/m, sidecar());
      assert.match(
        sidecar(),
        /^compress\/mode=1$/m,
        `the options cleared for the switch came back:\n${sidecar()}`,
      );
      const switched = await call({ op: 'set_options', resourcePath: 'good.png', importer: 'image' });
      assert.deepEqual(get(switched, 'importer'), { was: 'texture', now: 'image' }, JSON.stringify(switched));
      assert.match(sidecar(), /^importer="image"\ntype="Image"$/m, sidecar());
      assert.doesNotMatch(
        sidecar(),
        /^compress\/mode=/m,
        `the texture's options went with it:\n${sidecar()}`,
      );
      // From another importer than the default, the refusal names both: the one the engine fell
      // back to and the one the file is back on.
      const fellBack = await said({ op: 'set_options', resourcePath: 'good.png', importer: 'nonsense' });
      assert.match(
        fellBack,
        /^The engine has no importer nonsense for res:\/\/good\.png, so it imported the file with texture instead\. The import file was put back as it was, on image, and imported again\./,
        fellBack,
      );
      assert.match(sidecar(), /^importer="image"$/m, sidecar());
      assert.equal(
        get(await call({ op: 'options', resourcePath: 'good.png' }), 'remap', 'importer'),
        'image',
      );
      writeFileSync(
        join(project, 'loads.gd'),
        'extends SceneTree\n\nfunc _init() -> void:\n\tprint(load("res://good.png").get_class())\n\tquit()\n',
      );
      const loaded = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://loads.gd'], {
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.match(loaded.stdout, /^Image$/m, `${loaded.stdout}\n${loaded.stderr}`);
      // The switch cleared the options, so the file held none to have been anything.
      const back = await call({
        op: 'set_options',
        resourcePath: 'good.png',
        importer: 'texture',
        options: { 'compress/mode': 1 },
      });
      assert.deepEqual(get(back, 'changed'), { 'compress/mode': { now: 1 } }, JSON.stringify(back));

      // A font's fallbacks hold fonts. Written as the path given, the import could not convert it,
      // printed an error and made a font with none, while the answer called the option updated.
      writeFileSync(join(project, 'glyphs.png'), solidPng(200, 200, 200));
      writeFileSync(join(project, 'plain.tres'), '[gd_resource type="SystemFont" format=3]\n\n[resource]\n');
      await call({ op: 'reimport', resourcePath: 'glyphs.png' });
      const glyphs = (): string => readFileSync(join(project, 'glyphs.png.import'), 'utf8');
      const unloaded = await said({
        op: 'set_options',
        resourcePath: 'glyphs.png',
        importer: 'font_data_image',
        options: { fallbacks: ['res://gone.tres'] },
      });
      assert.match(
        unloaded,
        /fallbacks names res:\/\/gone\.tres, which does not load as a resource/,
        unloaded,
      );
      for (const fallback of ['res://plain.tres', { _type: 'Resource', path: 'res://plain.tres' }]) {
        await call({
          op: 'set_options',
          resourcePath: 'glyphs.png',
          importer: 'font_data_image',
          options: { fallbacks: [fallback] },
        });
        assert.match(glyphs(), /^fallbacks=\[Resource\("res:\/\/plain\.tres"\)\]$/m, glyphs());
        await call({ op: 'set_options', resourcePath: 'glyphs.png', options: { fallbacks: [] } });
      }
      await call({
        op: 'set_options',
        resourcePath: 'glyphs.png',
        options: { fallbacks: ['res://plain.tres'] },
      });
      writeFileSync(
        join(project, 'falls.gd'),
        'extends SceneTree\n\nfunc _init() -> void:\n\tvar font: Font = load("res://glyphs.png")\n' +
          '\tprint(font.fallbacks[0].get_class())\n\tquit()\n',
      );
      const fell = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://falls.gd'], {
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.match(fell.stdout, /^SystemFont$/m, `${fell.stdout}\n${fell.stderr}`);

      // A scene is loaded as it is and never imported. Asked for by name, it ran a pass and came
      // back as not reimported, which reads as its import failing.
      writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
      const scene = await server.request(
        'tools/call',
        {
          name: 'project_import',
          arguments: { projectPath: project, op: 'reimport', resourcePath: 'main.tscn' },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      assert.match(
        textOf(scene) ?? '',
        /res:\/\/main\.tscn is not something the engine imports: the engine loads \.tscn files as they are/,
        String(textOf(scene)),
      );
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
  }
}

/** A current resource reimported with force rewrites its output, with the filesystem cache there and then removed. */
async function assertAForcedReimportOfACurrentResourceRewritesItsOutput(
  project: string,
  call: (args: Record<string, unknown>) => Promise<unknown>,
  goodOutput: string,
): Promise<void> {
  for (const cached of [true, false]) {
    if (!cached) {
      const editorDir = join(project, '.godot', 'editor');
      const caches = readdirSync(editorDir).filter((name) => name.startsWith('filesystem_cache'));
      assert.ok(
        caches.length > 0,
        `the pass should have written the cache: ${readdirSync(editorDir).join(', ')}`,
      );
      for (const cache of caches) {
        rmSync(join(editorDir, cache));
      }
    }
    const past = new Date(Date.now() - 60_000);
    utimesSync(goodOutput, past, past);
    const forced = await call({ op: 'reimport', resourcePath: 'good.png', force: true });
    assert.deepEqual(
      asArray(get(forced, 'reimported')),
      ['res://good.png'],
      `a current resource reimported with force (cache ${cached}): ${JSON.stringify(forced)}`,
    );
    assert.equal(
      get(forced, 'missingSource'),
      undefined,
      `one resourcePath walks nothing else, so it says nothing of the rest: ${JSON.stringify(forced)}`,
    );
    assert.ok(
      statSync(goodOutput).mtimeMs > past.getTime() + 1000,
      `the import should have rewritten ${goodOutput} (cache ${cached})`,
    );
  }
}
