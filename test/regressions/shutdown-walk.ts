import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WALK_BEGAN, WALK_ENDED } from '../../src/engine-leaks.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

export function testTheShutdownWalkIsHeldAndARealLeakStillFails(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('shutdown walk regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-walk-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-walk-slots-'));
  const runner = resolve('build', 'godot', 'tests', 'listed.gd').replaceAll('\\', '/');
  const cycle = (keeps: string): string =>
    [
      'extends GdUnitTestSuite',
      '',
      '',
      'func test_keeps_a_cycle() -> void:',
      '\tvar kept: RefCounted = RefCounted.new()',
      '\tkept.set_meta("me", kept)',
      '\tvar other: RefCounted = RefCounted.new()',
      '\tother.set_meta("me", other)',
      keeps,
      '\tassert_object(kept).is_not_null()',
      '',
    ].join('\n');
  const held = /^4\.[0-7]\./.test(
    spawnSyncHidden(godotPath, ['--version'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
    }).stdout.trim(),
  );
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Walk"\n',
      'core/base.gd': 'class_name WalkBase\nextends RefCounted\n\nvar parts: Array = []\n',
      'core/part.gd': 'class_name WalkPart\nextends WalkBase\n\nfunc named() -> String:\n\treturn "part"\n',
      'clean/clean_test.gd':
        'extends GdUnitTestSuite\n\n\nfunc test_frees_what_it_makes() -> void:\n\tassert_str(WalkPart.new().named()).is_equal("part")\n',
      'cycle/cycle_test.gd': cycle(''),
      'script/script_test.gd': cycle('\tkept.set_meta("script", load("res://core/part.gd"))'),
      'gate.gd': [
        'extends SceneTree',
        '',
        '',
        'func _initialize() -> void:',
        `\tvar walk: Variant = load(${JSON.stringify(runner)}).get("GdhShutdownWalk")`,
        '\tfor version: Dictionary in [',
        '\t\t{"major": 4, "minor": 6}, {"major": 4, "minor": 7}, {"major": 4, "minor": 8},',
        '\t\t{"major": 4, "minor": 9}, {"major": 5, "minor": 0}, {"major": 3, "minor": 7},',
        '\t]:',
        '\t\tprint("walk guarded %d.%d: %s" % [version["major"], version["minor"], walk.guarded(version)])',
        '\tquit()',
        '',
      ].join('\n'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const env = { ...process.env, GODOT_PATH: godotPath };
    const test = (...args: string[]): { said: string; status: number | null } => {
      const ran = spawnSyncHidden(
        process.execPath,
        ['build/cli.js', 'test', project, '--slots', slots, ...args],
        { encoding: 'utf8', env, timeout: 4 * ENGINE_CALL_TIMEOUT_MS },
      );
      return { said: `${ran.stdout}${ran.stderr}`, status: ran.status };
    };
    const printedBy = (said: string): string => {
      const log = /^everything it printed: (.+)$/m.exec(said)?.[1];
      assert.ok(log !== undefined, `the run names its engine's log: ${said}`);
      return readFileSync(log.trim(), 'utf8');
    };

    const clean = test('--import', 'clean');
    assert.equal(clean.status, 0, clean.said);
    assert.match(clean.said, /^Passed: 1 case in 1 suite across 1 engine, /m, clean.said);

    for (const [suite, holding] of [
      ['cycle', /ObjectDB instances? (?:was|were) leaked at exit/],
      ['script', /resources? still in use at exit/],
    ] as const) {
      const leaked = test(suite);
      assert.equal(leaked.status, 1, leaked.said);
      assert.match(leaked.said, /the engine exited holding what it should have freed: /, leaked.said);
      assert.match(leaked.said, holding, leaked.said);
      assert.doesNotMatch(leaked.said, /not counted against the run/, leaked.said);
      const printed = printedBy(leaked.said);
      const began = printed.indexOf(WALK_BEGAN);
      const ended = printed.indexOf(WALK_ENDED);
      if (held) {
        assert.ok(began >= 0 && ended > began, `${suite}: the walk went whole: ${printed}`);
      } else {
        assert.ok(began < 0 && ended < 0, `${suite}: no walk is marked: ${printed}`);
      }
    }
    assert.doesNotMatch(test('cycle').said, /resources? still in use at exit/);
    const named = test('--verbose', 'script');
    assert.equal(named.status, 1, named.said);
    assert.match(
      named.said,
      /The engine named them: objects left alive: [^;\n]*\b2 RefCounted\b[^;\n]*; resources still in use: [^\n]*res:\/\/core\/part\.gd/,
      named.said,
    );
    assert.doesNotMatch(test('script').said, /The engine named them/, 'an engine not verbose names nothing');

    const gate = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://gate.gd'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
    });
    const gated = `${gate.stdout}${gate.stderr}`;
    assert.deepEqual(
      [...gated.matchAll(/^walk guarded (\d+\.\d+): (\w+)$/gm)].map((match) => `${match[1]} ${match[2]}`),
      ['4.6 true', '4.7 true', '4.8 false', '4.9 false', '5.0 false', '3.7 false'],
      gated,
    );
  } finally {
    sweep(project, slots);
  }
}
