import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeWorkflow } from '../../src/cli/ci.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { withHome } from '../support/cli-home.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { sweep } from '../support/sweep.js';

const GODOT = '4.8.stable.official.000000000';

function written(root: string): string {
  return readFileSync(join(root, '.github', 'workflows', 'gdharness.yml'), 'utf8');
}

export function testCiWritesAtTheRepositoryRootAndKeepsAFileThere(): void {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-ci-'));
  try {
    const project = join(root, 'game');
    mkdirSync(join(root, '.git'));
    mkdirSync(project);
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeWorkflow(project, GODOT, false);
    const first = written(root);
    assert.match(first, /PROJECT: 'game'/);
    assert.match(first, /download\/4\.8-stable\n/);
    assert.match(first, /run: gdharness check "\$PROJECT"/);
    assert.ok(!first.includes('gdharness test'), 'no suite, no test step');
    writeFileSync(join(root, '.github', 'workflows', 'gdharness.yml'), 'mine\n');
    assert.throws(() => writeWorkflow(project, GODOT, false), /--overwrite replaces it/);
    assert.equal(written(root), 'mine\n');
    writeWorkflow(project, GODOT, true);
    assert.equal(written(root), first);
  } finally {
    sweep(root);
  }
}

export function testCiRunsGutSuites(): void {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-ci-gut-'));
  try {
    writeFileSync(join(root, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(root, 'addons', 'gut'), { recursive: true });
    writeFileSync(join(root, 'addons', 'gut', 'plugin.cfg'), '');
    mkdirSync(join(root, 'tests'));
    writeFileSync(join(root, 'tests', 'test_a.gd'), 'extends GutTest\n\nfunc test_a() -> void:\n\tpass\n');
    writeWorkflow(root, GODOT, false);
    assert.match(written(root), /run: gdharness test "\$PROJECT"\n/);
    mkdirSync(join(root, 'addons', 'gdUnit4'), { recursive: true });
    writeFileSync(join(root, 'addons', 'gdUnit4', 'plugin.cfg'), '');
    writeWorkflow(root, GODOT, true);
    assert.match(written(root), /run: gdharness test "\$PROJECT" --gut\n/);
  } finally {
    sweep(root);
  }
}

export function testCiRunsTheSuitesAProjectHas(): void {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-ci-suites-'));
  try {
    writeFileSync(join(root, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(root, 'addons', 'gdUnit4', 'src', 'core', 'runners'), { recursive: true });
    writeFileSync(join(root, 'addons', 'gdUnit4', 'plugin.cfg'), '');
    writeFileSync(join(root, 'addons', 'gdUnit4', 'src', 'core', 'runners', 'GdUnitTestCIRunner.gd'), '');
    mkdirSync(join(root, 'tests'));
    writeFileSync(
      join(root, 'tests', 'a_test.gd'),
      'extends GdUnitTestSuite\n\nfunc test_a() -> void:\n\tpass\n',
    );
    writeWorkflow(root, GODOT, false);
    assert.match(written(root), /run: gdharness test "\$PROJECT"/);
  } finally {
    sweep(root);
  }
}

export function testCheckFailsOnAScriptThatDoesNotCompile(): void {
  if (!resolveGodotPath()) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('gdharness check regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-check-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    writeFileSync(join(project, 'broken.gd'), 'extends Node\n\nfunc f() -> void:\n\tmissing()\n');
    const ran = spawnSyncHidden(
      process.execPath,
      [join(process.cwd(), 'build', 'cli.js'), 'check', project],
      {
        encoding: 'utf8',
        timeout: 60000,
        env: withHome(process.env, join(project, '.home')),
      },
    );
    assert.equal(ran.status, 1, ran.stderr);
    assert.match(ran.stderr, /res:\/\/broken\.gd does not compile:\n {2}line 4: /);
    assert.match(ran.stdout, /1 scripts checked, 1 with errors/);
  } finally {
    sweep(project);
  }
}
