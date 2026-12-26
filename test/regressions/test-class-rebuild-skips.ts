import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, get } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

export async function testASecondTestRunOverUnchangedScriptsSkipsTheClassRebuild(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('class rebuild skip regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-class-skip-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="ClassSkip"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'suites'));
    const suite = (name: string): string =>
      `extends GdUnitTestSuite\n\n\nfunc test_uses_the_class() -> void:\n\tassert_int(${name}.new().value()).is_equal(7)\n`;
    const declare = (name: string): string =>
      `class_name ${name}\nextends RefCounted\n\n\nfunc value() -> int:\n\treturn 7\n`;
    const suitePath = join(projectDir, 'suites', 'uses_test.gd');
    const helperPath = join(projectDir, 'helper.gd');
    writeFileSync(helperPath, declare('SkipHelper'));
    writeFileSync(suitePath, suite('SkipHelper'));
    await withStdioServer(async (_call, request) => {
      const run = async (): Promise<unknown> => {
        const response = await request(
          'tools/call',
          { name: 'project_test', arguments: { projectPath: projectDir, path: 'res://suites' } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        return JSON.parse(blocks.find((block) => block.trimStart().startsWith('{')) ?? '{}') as unknown;
      };
      const skipped = (answer: unknown): unknown => get(answer, 'classes', 'rebuildSkipped');
      const first = await run();
      assert.equal(get(first, 'passed'), true, JSON.stringify(first));
      assert.equal(skipped(first), undefined, `the first run rebuilds: ${JSON.stringify(first)}`);
      const second = await run();
      assert.equal(get(second, 'passed'), true, JSON.stringify(second));
      assert.equal(skipped(second), true, `nothing changed, so no rebuild: ${JSON.stringify(second)}`);
      writeFileSync(helperPath, declare('SkipRenamed'));
      writeFileSync(suitePath, suite('SkipRenamed'));
      const renamed = await run();
      assert.equal(get(renamed, 'passed'), true, JSON.stringify(renamed));
      assert.equal(skipped(renamed), undefined, `a changed script rebuilds: ${JSON.stringify(renamed)}`);
      writeFileSync(join(projectDir, 'another.gd'), declare('SkipAnother'));
      writeFileSync(suitePath, suite('SkipAnother'));
      const added = await run();
      assert.equal(get(added, 'passed'), true, JSON.stringify(added));
      assert.equal(skipped(added), undefined, `a new script rebuilds: ${JSON.stringify(added)}`);
    });
  } finally {
    sweep(projectDir);
  }
}
