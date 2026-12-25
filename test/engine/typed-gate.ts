import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { runFixture } from '../support/engine/fixtures.js';
import { everyWarning, fixtureScripts, shippedScripts } from '../support/engine/project.js';
import { runScript } from '../support/engine/scripts.js';
import { get } from '../support/json.js';
import { sweep } from '../support/sweep.js';

export function testTypedGate(godotPath: string, projectDir: string): void {
  const shipped = shippedScripts();
  const fixtures = fixtureScripts();
  assert.ok(shipped.length >= 102, `the package ships GDScript: ${shipped.length} files`);
  assert.ok(fixtures.length >= 37, `the fixtures are GDScript: ${fixtures.length} files`);
  const fixturesDir = join(projectDir, 'fixtures');
  cpSync(join('test', 'support', 'gd'), fixturesDir, { recursive: true });
  try {
    assert.equal(
      get(runFixture(godotPath, projectDir, 'typed'), 'checked'),
      shipped.length + fixtures.length,
      `every shipped script and fixture should be parsed: ${[...shipped, ...fixtures].join(', ')}`,
    );
  } finally {
    sweep(fixturesDir);
  }

  const probeDir = join(projectDir, 'addons', 'probe');
  mkdirSync(probeDir, { recursive: true });
  writeFileSync(join(probeDir, 'untyped.gd'), 'extends Node\n\nvar loose = 1\n');
  const refused = runScript(godotPath, projectDir, join(projectDir, 'typed.gd'));
  sweep(probeDir);

  assert.notEqual(refused.status, 0, 'an untyped declaration in an addon should fail the gate');
  assert.match(
    refused.stderr,
    /res:\/\/addons\/probe\/untyped\.gd/,
    `the refused script should be named:\n${refused.stderr.trim()}`,
  );
  assert.match(
    refused.stderr,
    /has no static type/,
    `the reason should be the missing type:\n${refused.stderr.trim()}`,
  );
  testTypedRunner(godotPath);
}

function testTypedRunner(godotPath: string): void {
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GDUNIT4_PATH names no gdUnit4.');
    }
    console.log('typed runner check skipped (GDUNIT4_PATH names no gdUnit4)');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'gdharness-typed-runner-'));
  try {
    cpSync(gdunit, join(dir, 'addons', 'gdUnit4'), { recursive: true });
    writeFileSync(
      join(dir, 'project.godot'),
      [
        '; Engine configuration file.',
        'config_version=5',
        '',
        '[application]',
        'config/name="GdharnessTypedRunner"',
        '',
        '[debug]',
        ...everyWarning(godotPath).map((warning) => `gdscript/warnings/${warning}=2`),
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'load_runner.gd'),
      [
        'extends SceneTree',
        '',
        '',
        'func _init() -> void:',
        '\tvar runner: Script = load(OS.get_cmdline_user_args()[0])',
        '\tvar loaded: bool = runner != null and runner.can_instantiate()',
        '\tprint(JSON.stringify({"ok": loaded}))',
        '\tquit(0 if loaded else 1)',
        '',
      ].join('\n'),
    );
    const imported = spawnSyncHidden(godotPath, ['--headless', '--path', dir, '--import'], {
      encoding: 'utf8',
      timeout: 180000,
    });
    assert.equal(imported.status, 0, `${imported.stdout}${imported.stderr}`);
    const runner = resolve(join('src', 'godot', 'tests', 'listed.gd'));
    const loaded = runScript(godotPath, dir, join(dir, 'load_runner.gd'), ['--', runner]);
    assert.equal(
      loaded.status,
      0,
      `the shipped runner should compile with every warning an error:\n${loaded.stdout}${loaded.stderr}`,
    );
    assert.match(loaded.stdout, /"ok":true/, loaded.stdout);
  } finally {
    sweep(dir);
  }
}
