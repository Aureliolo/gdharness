import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { displayFlags } from '../../src/suite-engine.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { readRunResult } from '../support/regression/run-results.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

export function testAWindowedEngineIsStartedWithTheRunsEngineFlags(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-display-flags-'));
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n' });
    const windowed = { windowed: true };
    assert.deepEqual(
      displayFlags({ projectPath: project, engineArgs: [] }, windowed, 'win32'),
      ['--screen', '0', '--disable-vsync', '--max-fps', '60'],
      'capped at 60 when nothing else caps it',
    );
    assert.deepEqual(
      displayFlags({ projectPath: project, engineArgs: ['--max-fps', '120'] }, windowed, 'win32'),
      ['--screen', '0', '--disable-vsync'],
      'the cap the run was given is the engine flags, not a second one',
    );
    assert.deepEqual(displayFlags({ projectPath: project, engineArgs: [] }, windowed, 'linux'), []);
    assert.deepEqual(displayFlags({ projectPath: project, engineArgs: [] }, { windowed: false }, 'win32'), [
      '--headless',
    ]);
  } finally {
    sweep(project);
  }
}

export function testATestRunHoldsItsFramesToAFixedStepWhenGivenFixedFps(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test fixed-fps regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-fixed-fps-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-fixed-fps-slots-'));
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="FixedFps"\n\n' +
        '[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
      'tests/step_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_step_is_a_sixtieth() -> void:\n' +
        '\tawait get_tree().process_frame\n\tawait get_tree().process_frame\n' +
        '\tassert_float(get_process_delta_time()).is_equal_approx(1.0 / 60.0, 0.00001)\n',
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
    const free = test('--import');
    assert.equal(free.status, 1, `the clock's own step is not a sixtieth: ${free.said}`);
    const fixed = test('--engine-arg', '--fixed-fps', '--engine-arg', '60');
    assert.equal(fixed.status, 0, fixed.said);
    assert.match(
      fixed.said,
      /^--fixed-fps stops a headless engine holding its frames to the clock.*gdUnit4 case timeouts/m,
      fixed.said,
    );
    assert.doesNotMatch(free.said, /--fixed-fps stops/, 'no note without the flag');
    assert.deepEqual(leftInSlots(slots), [], 'every slot given back');
  } finally {
    sweep(project, slots);
  }
}

export function testATestRunStartsEveryEngineWithTheEngineArgsItIsGiven(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test engine args regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-engine-args-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-engine-args-slots-'));
  try {
    const suite =
      'extends GdUnitTestSuite\n\nfunc test_two_frames() -> void:\n' +
      '\tvar ticker: Node = auto_free(preload("res://core/ticker.gd").new())\n' +
      '\tadd_child(ticker)\n\tawait get_tree().process_frame\n\tawait get_tree().process_frame\n' +
      '\tassert_bool(ticker.get("acted")).is_false()\n';
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="EngineArgs"\n\n' +
        '[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
      'core/ticker.gd':
        'extends Node\n\nvar acted := false\nvar _elapsed := 0.0\n\n\nfunc _process(delta: float) -> void:\n' +
        '\t_elapsed += delta\n\tif _elapsed >= 0.25:\n\t\tacted = true\n',
      'tests/a_test.gd': suite,
      'tests/b_test.gd': suite,
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const env = { ...process.env, GODOT_PATH: godotPath };
    const resultFile = join(project, 'result.json');
    const test = (...args: string[]): { said: string; status: number | null } => {
      const ran = spawnSyncHidden(
        process.execPath,
        ['build/cli.js', 'test', project, '--slots', slots, '--result', resultFile, ...args],
        { encoding: 'utf8', env, timeout: 4 * ENGINE_CALL_TIMEOUT_MS },
      );
      return { said: `${ran.stdout}${ran.stderr}`, status: ran.status };
    };
    const faster = [
      '--engine-arg',
      '--fixed-fps',
      '--engine-arg',
      '60',
      '--engine-arg',
      '--time-scale',
      '--engine-arg',
      '20',
    ];
    const verdicts = (): string[] =>
      readRunResult(resultFile)
        .suites.map((one) => `${one.path} ${one.verdict}`)
        .toSorted();
    const plain = test('--import');
    assert.equal(plain.status, 0, plain.said);
    assert.deepEqual(
      verdicts(),
      ['res://tests/a_test.gd PASSED', 'res://tests/b_test.gd PASSED'],
      plain.said,
    );

    const changed = test('--changed-only', ...faster);
    assert.equal(changed.status, 1, changed.said);
    assert.deepEqual(
      verdicts(),
      ['res://tests/a_test.gd FAILED', 'res://tests/b_test.gd FAILED'],
      changed.said,
    );
    const unchanged = test('--changed-only');
    assert.equal(unchanged.status, 0, unchanged.said);
    assert.match(
      unchanged.said,
      /passed on everything (?:its|their) engines? loaded as it stands now/,
      `a failure under other engine args keeps the plain run's pass: ${unchanged.said}`,
    );
    const flagged = test('--changed-only', ...faster);
    assert.equal(flagged.status, 1, flagged.said);
    assert.deepEqual(
      verdicts(),
      ['res://tests/a_test.gd FAILED', 'res://tests/b_test.gd FAILED'],
      flagged.said,
    );
    assert.deepEqual(leftInSlots(slots), [], 'every slot given back');
  } finally {
    sweep(project, slots);
  }
}
