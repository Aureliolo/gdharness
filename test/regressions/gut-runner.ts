import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testRunnerOf } from '../../src/setup.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

export function testAProjectWithBothTestAddonsRunsGdUnit4UnlessAskedForGut(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gut-choice-'));
  try {
    writeTree(project, { 'addons/gut/plugin.cfg': '[plugin]\n' });
    assert.equal(testRunnerOf(project, undefined), 'gut', 'GUT alone is found by itself');
    writeTree(project, { 'addons/gdUnit4/plugin.cfg': '[plugin]\n' });
    assert.equal(testRunnerOf(project, undefined), 'gdunit4', 'gdUnit4 stays the default beside GUT');
    assert.equal(testRunnerOf(project, 'gut'), 'gut');
  } finally {
    sweep(project);
  }
}

export async function testProjectTestRunsGutSuitesAndJudgesThem(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gut = process.env['GUT_PATH'];
  if (!godotPath || !gut || !existsSync(join(gut, 'gut_loader.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GUT_PATH names nothing usable.');
    }
    console.log('GUT run regression skipped (Godot or GUT not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gut-run-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Gut run"\n',
      '.gutconfig.json': '{"dirs": ["res://elsewhere"], "unit_test_name": "no_such_case"}',
      'test/unit/test_sums.gd': [
        'extends GutTest',
        '',
        'func test_adds() -> void:',
        '\tassert_eq(1 + 1, 2)',
        '',
        'func test_is_wrong() -> void:',
        '\tassert_eq(1 + 1, 3, "sums are off")',
        '',
        'class TestInner:',
        '\textends GutTest',
        '',
        '\tfunc test_within() -> void:',
        '\t\tassert_true(true)',
        '',
      ].join('\n'),
      'hang/test_hang.gd': [
        'extends GutTest',
        '',
        'func test_never_ends() -> void:',
        '\tFileAccess.open("res://engine.pid", FileAccess.WRITE).store_string(str(OS.get_process_id()))',
        '\twhile true:',
        '\t\tpass',
        '',
      ].join('\n'),
      'broken/test_broken.gd': 'extends GutTest\n\nfunc test_never() -> void:\n\tnot_there()\n',
    });
    cpSync(gut, join(project, 'addons', 'gut'), { recursive: true });
    await withStdioServer(
      async (_call, request) => {
        const run = async (given: Record<string, unknown>): Promise<unknown> => {
          const response = await request(
            'tools/call',
            { name: 'project_test', arguments: { projectPath: project, ...given } },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          const blocks = asArray(get(response, 'result', 'content')).map((one) => String(get(one, 'text')));
          const answer = blocks.find((one) => one.trimStart().startsWith('{'));
          return answer === undefined ? blocks.join('\n') : (JSON.parse(answer) as unknown);
        };

        const whole = await run({ path: 'res://test' });
        assert.deepEqual(
          [get(whole, 'verdict'), get(whole, 'tests'), get(whole, 'testsNotRun')],
          ['one case failed', 3, undefined],
          JSON.stringify(whole),
        );
        const failed = asArray(get(whole, 'failed'));
        assert.equal(failed.length, 1, JSON.stringify(failed));
        assert.match(JSON.stringify(failed), /test_is_wrong/);
        assert.match(JSON.stringify(failed), /sums are off/);

        const one = await run({ path: 'res://test/unit/test_sums.gd:test_adds' });
        assert.deepEqual(
          [get(one, 'passed'), get(one, 'verdict'), get(one, 'tests')],
          [true, 'passed', 1],
          JSON.stringify(one),
        );

        const broken = await run({ path: 'res://broken' });
        assert.notEqual(get(broken, 'passed'), true, JSON.stringify(broken));
        assert.match(JSON.stringify(broken), /not_there/);
        assert.doesNotMatch(JSON.stringify(broken), /gdUnit4/);
      },
      { GODOT_PATH: godotPath },
    );

    const command = (...given: string[]) =>
      spawnSyncHidden(process.execPath, [join(process.cwd(), 'build', 'cli.js'), 'test', project, ...given], {
        encoding: 'utf8',
        timeout: ENGINE_CALL_TIMEOUT_MS * 3,
        env: { ...process.env, GODOT_PATH: godotPath },
      });
    const failing = command();
    assert.equal(failing.status, 1, `${failing.stdout}${failing.stderr}`);
    assert.match(failing.stdout, /FAILED res:\/\/test\/unit\/test_sums\.gd:7 test_is_wrong/);
    const passing = command('test/unit/test_sums.gd:test_adds');
    assert.equal(passing.status, 0, `${passing.stdout}${passing.stderr}`);
    const split = command('--engines', '2');
    assert.equal(split.status, 2, `${split.stdout}${split.stderr}`);
    assert.match(split.stderr, /--engines applies to gdUnit4 suites only/);
    const hung = command('hang/test_hang.gd', '--deadline', '20');
    assert.equal(hung.status, 1, `${hung.stdout}${hung.stderr}`);
    assert.match(
      hung.stdout,
      /GUT: hung: killed after 20000 ms.*while running res:\/\/hang\/test_hang\.gd:test_never_ends/,
    );
    const engine = Number(readFileSync(join(project, 'engine.pid'), 'utf8'));
    assert.throws(() => process.kill(engine, 0), 'the hung engine is gone');
  } finally {
    sweep(project);
  }
}
