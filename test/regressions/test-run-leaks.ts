import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selfTypedExports, selfTypedSentence } from '../../src/engine-leaks.js';
import { asArray, get, text } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

export async function testATestRunsFlagsAreJudgedFirst(): Promise<void> {
  const projectPath = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-run-flags-'));
  const movies = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-run-movie-'));
  try {
    writeFileSync(join(projectPath, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(projectPath, 'test'));
    await withStdioServer(
      async (call) => {
        const offList = await call('project_test', { projectPath, engineArgs: ['--script', 'res://x.gd'] });
        assert.match(offList, /--script is not one of the engine flags engineArgs takes/, offList);
        const movie = await call('project_test', {
          projectPath,
          engineArgs: ['--write-movie', join(movies, 'suite.avi')],
        });
        assert.match(movie, /--write-movie needs a run that draws, and this one is headless/, movie);
        const quiet = await call('project_test', { projectPath, engineArgs: ['--quiet'] });
        assert.match(quiet, /--quiet stops the engine printing the lines this run is judged by/, quiet);
        const verbose = await call('project_test', { projectPath, engineArgs: ['--verbose'] });
        assert.match(verbose, /gdUnit4 is not installed in this project/, verbose);
      },
      { GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot') },
    );
  } finally {
    sweep(projectPath);
    sweep(movies);
  }
}

export async function testATestRunNamesItsLeaksAndItsUnusedIgnores(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test run flags regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-test-flags-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="TestFlags"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'leaky'));
    writeFileSync(
      join(projectDir, 'leaky', 'leaky_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_keeps_one() -> void:',
        '\tvar kept: Object = Object.new()',
        '\tassert_object(kept).is_not_null()',
        '',
        '',
        'func test_other() -> void:',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
    );
    mkdirSync(join(projectDir, 'rows'));
    writeFileSync(
      join(projectDir, 'rows', 'rows_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_rows(value: int, test_parameters := [[1], [2], [3]]) -> void:',
        '\tassert_int(value).is_less(3)',
        '',
      ].join('\n'),
    );
    await withStdioServer(async (_call, request) => {
      const run = async (asked: Record<string, unknown>): Promise<unknown> => {
        const response = await request(
          'tools/call',
          { name: 'project_test', arguments: { projectPath: projectDir, path: 'res://leaky', ...asked } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        return JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
      };
      const printed = (answer: unknown): string =>
        asArray(get(answer, 'engineEntries'))
          .map((entry) => text(get(entry, 'text')))
          .join('\n');

      const plain = await run({});
      assert.equal(get(plain, 'tests'), 2, JSON.stringify(plain));
      assert.match(
        printed(plain),
        /ObjectDB instances? (?:was|were) leaked/,
        `the leak is reported: ${JSON.stringify(plain)}`,
      );
      assert.doesNotMatch(printed(plain), /Leaked instance:/, 'and not named without verbose');

      const verbose = await run({ engineArgs: ['--verbose'] });
      assert.equal(get(verbose, 'tests'), 2, JSON.stringify(verbose));
      assert.match(
        printed(verbose),
        /Leaked instance: Object/,
        `verbose names the instance: ${printed(verbose)}`,
      );
      assert.match(
        text(get(verbose, 'note')),
        /What the engine still held as it exited fails the run, as gdharness test judges it\. The engine named them: objects left alive: [^;.]*\b1 Object\b/,
        `and the note counts it by class: ${JSON.stringify(verbose)}`,
      );
      assert.doesNotMatch(
        text(get(plain, 'note')),
        /The engine named them/,
        'which a quiet engine never does',
      );

      const refused = await run({ engineArgs: ['--script', 'res://leaky/leaky_test.gd'] });
      assert.equal(get(refused, 'tests'), undefined, 'a flag off the list starts nothing');

      const bare = await run({ ignore: ['test_other'] });
      assert.equal(get(bare, 'tests'), 2, `a bare test name leaves nothing out: ${JSON.stringify(bare)}`);
      const notApplied = asArray(get(bare, 'ignoreNotApplied'));
      assert.equal(notApplied.length, 1, JSON.stringify(bare));
      assert.equal(get(notApplied[0], 'entry'), 'test_other');
      const form = text(get(notApplied[0], 'ran'));
      assert.match(form, /:test_other$/, form);
      assert.match(
        text(get(bare, 'note')),
        /gdUnit4 leaves a case out only as suite_name:test_name/,
        JSON.stringify(bare),
      );

      const formed = await run({ ignore: [form] });
      assert.equal(
        get(formed, 'tests'),
        1,
        `the form given back leaves the case out: ${JSON.stringify(formed)}`,
      );
      assert.equal(get(formed, 'ignoreNotApplied'), undefined, JSON.stringify(formed));
      assert.deepEqual(get(formed, 'ignored'), [form], `and the answer names it: ${JSON.stringify(formed)}`);
      assert.equal(get(bare, 'ignored'), undefined, 'a list that left nothing out names nothing');
      assert.equal(get(bare, 'ignoreUnmatched'), undefined, 'and a bare case name is answered once');

      const misspelt = form.replace(/test_other$/, 'test_othr');
      const typo = await run({ ignore: [misspelt] });
      assert.equal(get(typo, 'tests'), 2, JSON.stringify(typo));
      assert.deepEqual(get(typo, 'ignoreUnmatched'), [misspelt], JSON.stringify(typo));
      assert.match(
        text(get(typo, 'note')),
        new RegExp(`${misspelt} names no suite, case or row under the paths run, so it left nothing out\\.`),
        JSON.stringify(typo),
      );

      const rows = await run({ path: 'res://rows' });
      const failedRow = text(get(asArray(get(rows, 'failed'))[0], 'name'));
      assert.match(failedRow, /^test_rows:2\b/, JSON.stringify(rows));
      const oneRow = await run({ path: 'res://rows', ignore: [`rows_test:${failedRow}`] });
      assert.deepEqual(
        [get(oneRow, 'passed'), get(oneRow, 'tests'), get(oneRow, 'ignored'), get(oneRow, 'ignoreUnmatched')],
        [true, 2, ['rows_test:test_rows:2'], undefined],
        `the row alone is left out and named: ${JSON.stringify(oneRow)}`,
      );
      const noRow = await run({ path: 'res://rows', ignore: ['rows_test:test_rows:5'] });
      assert.deepEqual(
        [get(noRow, 'tests'), get(noRow, 'ignored'), get(noRow, 'ignoreUnmatched')],
        [3, undefined, ['rows_test:test_rows:5']],
        `a row the case does not have leaves nothing out and says so: ${JSON.stringify(noRow)}`,
      );

      assert.deepEqual(
        [get(plain, 'passed'), text(get(plain, 'verdict'))],
        [false, 'the engine exited holding what it should have freed'],
        JSON.stringify(plain),
      );
      assert.ok(
        asArray(get(plain, 'leakedAtExit')).some((line) =>
          /ObjectDB instances? (?:was|were) leaked/.test(text(line)),
        ),
        `the lines are named: ${JSON.stringify(plain)}`,
      );
      assert.match(
        text(get(plain, 'note')),
        /What the engine still held as it exited fails the run, as gdharness test judges it\. engineArgs \["--verbose"\] has the engine name what it held\./,
      );
      assert.doesNotMatch(
        text(get(plain, 'note')),
        /Godot never frees/,
        'with no such script, none is named',
      );
      const kept = await run({ ignore: [form.replace(/test_other$/, 'test_keeps_one')] });
      assert.deepEqual(
        [get(kept, 'tests'), get(kept, 'passed'), get(kept, 'leakedAtExit')],
        [1, true, undefined],
        `without the case keeping an object the run passes: ${JSON.stringify(kept)}`,
      );

      mkdirSync(join(projectDir, 'cycled'));
      writeFileSync(
        join(projectDir, 'cycled', 'cycled.gd'),
        'class_name Cycled\nextends Resource\n\n@export var parts: Array[Cycled] = []\n',
      );
      writeFileSync(
        join(projectDir, 'cycled', 'cycled_test.gd'),
        'extends GdUnitTestSuite\n\n\nfunc test_makes_one() -> void:\n\tassert_int(Cycled.new().parts.size()).is_equal(0)\n',
      );
      const cycled = await run({ path: 'res://cycled' });
      assert.deepEqual([get(cycled, 'tests'), get(cycled, 'passed')], [1, false], JSON.stringify(cycled));
      assert.match(
        text(get(cycled, 'note')),
        /Godot never frees a script exporting an array or dictionary typed with its own class once a run has loaded it, and reports it as leaked at exit: res:\/\/cycled\/cycled\.gd \(Cycled\.parts\) does, so a run loading it ends with this report whatever else it frees\. Typed with a class it extends instead, as Array\[Resource\], it is freed\./,
        JSON.stringify(cycled),
      );
    });
  } finally {
    sweep(projectDir);
  }
}

export function testAnExportAnnotationHoldingACallIsFound(): void {
  const found = selfTypedExports([
    [
      'res://custom.gd',
      'class_name Item\nextends Resource\n@export_custom(PROPERTY_HINT_NONE, str(1)) var parts: Array[Item]\n',
    ],
    [
      'res://deep.gd',
      'class_name Item\nextends Resource\n@export_custom(PROPERTY_HINT_NONE, str(abs(1))) @export_range(0, 1) var parts: Array[Item]\n',
    ],
    [
      'res://string.gd',
      'class_name Item\nextends Resource\n@export_custom(PROPERTY_HINT_NONE, ")") var parts: Array[Item]\n',
    ],
    ['res://empty.gd', ''],
    [
      'res://quiet.gd',
      'class_name Item\nextends Resource\n@export_custom(PROPERTY_HINT_NONE, str(1)) var parts: Array[Resource]\n',
    ],
  ]);
  assert.deepEqual(
    found.map((one) => `${one.script}:${one.property}`),
    ['res://custom.gd:parts', 'res://deep.gd:parts', 'res://string.gd:parts'],
  );
}

export function testTheScriptsGodotNeverFreesAreFound(): void {
  const found = selfTypedExports([
    ['res://item.gd', 'class_name Item\nextends Resource\n\n@export var parts: Array[Item] = []\n'],
    ['res://node.gd', 'class_name Kin\nextends Node\n\n@export\nvar kids: Array[Kin] = []\n'],
    [
      'res://stash.gd',
      'class_name Stash\nextends Resource\n\n@export_storage var held: Dictionary[String, Stash] = {}\n',
    ],
    [
      'res://quiet.gd',
      [
        'class_name Quiet',
        'extends Resource',
        '',
        '@export_group("Parts")',
        'var grouped: Array[Quiet] = []',
        'var local: Array[Quiet] = []',
        '@export var others: Array[Resource] = []',
        '@export var longer: Array[QuietPart] = []',
        '# @export var commented: Array[Quiet] = []',
        '@export var named: String = "@export var quoted: Array[Quiet]"',
        '',
      ].join('\n'),
    ],
    ['res://nameless.gd', 'extends Resource\n\n@export var parts: Array[Resource] = []\n'],
  ]);
  assert.deepEqual(
    found,
    [
      { script: 'res://item.gd', className: 'Item', property: 'parts' },
      { script: 'res://node.gd', className: 'Kin', property: 'kids' },
      { script: 'res://stash.gd', className: 'Stash', property: 'held' },
    ],
    'each exported variable typed with its own class, and nothing else',
  );
  assert.equal(selfTypedSentence([]), undefined, 'none is said as nothing');
  assert.match(
    selfTypedSentence(found) ?? '',
    /: res:\/\/item\.gd \(Item\.parts\), res:\/\/node\.gd \(Kin\.kids\) and res:\/\/stash\.gd \(Stash\.held\) do, so a run loading one ends with this report whatever else it frees\. Typed with a class it extends instead, as Array\[Resource\], each is freed\.$/,
    'several are listed and the sentence follows them',
  );
}
