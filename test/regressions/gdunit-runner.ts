import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { declaredClasses } from '../../src/class-declarations.js';
import { SAVES_NOT_MOVED_NOTE, savesStayPut } from '../../src/launch.js';
import { asArray, get, text } from '../support/json.js';
import { suitesThatDoNotLoad } from '../support/regression/gdunit-load-failures.js';
import {
  aPassingSuitesPrintedLines,
  nothingRanAndStoppedEarly,
  pathsAndNamedSets,
} from '../support/regression/gdunit-run-answers.js';
import {
  checkListedErrorsLeftOut,
  checkRunnerFramesAndAddonCounts,
  checkScriptErrorNotes,
  checkScriptOrigins,
} from '../support/regression/gdunit-script-errors.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { userDataLeftBy } from '../support/regression/test-command-projects.js';
import { checkTestPathsGiven } from '../support/regression/test-path-checks.js';
import { sweep } from '../support/sweep.js';

export async function testGdUnitRunner(): Promise<void> {
  checkRunnerFramesAndAddonCounts();
  checkScriptErrorNotes();
  await checkScriptOrigins();
  checkListedErrorsLeftOut();
  checkTestPathsGiven();

  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('gdUnit4 runner regression skipped (Godot or gdUnit4 not found)');
    return;
  }

  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-gdunit-'));
  const began = Date.now();
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="GdUnitRegression"\n',
    );
    mkdirSync(join(projectDir, 'test'));
    writeFileSync(
      join(projectDir, 'test', 'sums_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_two_and_two() -> void:',
        '\tassert_int(2 + 2).is_equal(4)',
        '',
        '',
        'func test_two_and_two_is_not_five() -> void:',
        '\tassert_int(2 + 2).is_equal(5)',
        '',
        '',
        'func test_skipped_for_now(_do_skip: bool = true, _skip_reason: String = "not today") -> void:',
        '\tassert_bool(true).is_true()',
        '',
        '',
        'func test_the_game_said_something() -> void:',
        '\tpush_error("the game minded about something")',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(projectDir, 'test', 'quiet_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_nothing_went_wrong() -> void:',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(projectDir, 'test', 'summary_lies_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_the_summary_says_passed() -> void:',
        '\tassert_int(2 + 2).is_equal(5)',
        '',
        '',
        'func test_and_says_it_again() -> void:',
        '\tassert_int(2 + 2).is_equal(6)',
        '',
      ].join('\n'),
    );
    mkdirSync(join(projectDir, 'scripts'));
    writeFileSync(
      join(projectDir, 'scripts', 'shop_ledger.gd'),
      'class_name ShopLedger\nextends RefCounted\n',
    );

    await withStdioServer(
      async (call) => {
        const missing = await call('project_test', { projectPath: projectDir }, ENGINE_CALL_TIMEOUT_MS);
        assert.match(missing, /gdUnit4 is not installed/, missing);

        cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });

        const elsewhere = join(projectDir, '.godot', 'gdharness-reports', 'report_999');
        mkdirSync(elsewhere, { recursive: true });
        writeFileSync(
          join(elsewhere, 'results.xml'),
          '<testsuites tests="99" failures="99" errors="0" skipped="0">\n<testsuite name="not_ours" tests="99" failures="99" errors="0" skipped="0"/>\n</testsuites>\n',
        );

        const run: unknown = JSON.parse(
          await call('project_test', { projectPath: projectDir }, ENGINE_CALL_TIMEOUT_MS * 3),
        );
        assert.equal(get(run, 'passed'), false, JSON.stringify(run, null, 2));
        assert.equal(
          get(run, 'verdict'),
          'failures; one engine error no suite declared; one case skipped with do_skip, so it never ran',
        );
        assert.deepEqual(
          {
            tests: get(run, 'tests'),
            failures: get(run, 'failures'),
            errors: get(run, 'errors'),
            skipped: get(run, 'skipped'),
          },
          { tests: 7, failures: 3, errors: 0, skipped: 1 },
        );
        const inGdUnit = [...declaredClasses(projectDir).values()].filter((path) =>
          path.startsWith('res://addons/gdUnit4/'),
        ).length;
        assert.ok(inGdUnit > 0, 'gdUnit4 declares classes of its own');
        assert.deepEqual(
          {
            added: get(run, 'classes', 'added'),
            addedInAddons: get(run, 'classes', 'addedInAddons'),
          },
          { added: ['ShopLedger'], addedInAddons: { gdUnit4: inGdUnit } },
        );
        assert.ok(
          existsSync(join(elsewhere, 'results.xml')),
          "and should leave the other run's report where it found it",
        );
        assert.equal(
          get(run, 'savesNote'),
          savesStayPut() ? SAVES_NOT_MOVED_NOTE : undefined,
          `${process.platform}: the answer says whether its saves were moved: ${text(get(run, 'savesNote'))}`,
        );

        const failed = asArray(get(run, 'failed')).find(
          (entry) => get(entry, 'name') === 'test_two_and_two_is_not_five',
        );
        assert.ok(failed !== undefined, JSON.stringify(get(run, 'failed'), null, 2));
        assert.equal(get(failed, 'path'), 'res://test/sums_test.gd');
        assert.match(text(get(failed, 'message')), /sums_test\.gd:9/);
        assert.match(text(get(failed, 'detail')), /Expecting:\s+5\s+but was\s+4/);
        assert.ok(
          asArray(get(run, 'failed')).some(
            (entry) => get(entry, 'path') === 'res://test/summary_lies_test.gd',
          ),
          JSON.stringify(get(run, 'failed'), null, 2),
        );
        const named = asArray(get(run, 'suites'))
          .map((suite) => text(get(suite, 'name')))
          .toSorted();
        assert.deepEqual(named, ['summary_lies_test', 'sums_test'], JSON.stringify(named));
        assert.equal(get(run, 'suitesPassed'), 1);
        const said = asArray(get(run, 'engineEntries')).find((entry) =>
          text(get(entry, 'text')).includes('the game minded about something'),
        );
        assert.ok(said !== undefined, JSON.stringify(get(run, 'engineEntries')));
        const frames = asArray(get(said, 'detail')).map(text);
        assert.ok(
          frames.some((line) => line.includes('test_the_game_said_something')),
          frames.join('\n'),
        );
        assert.equal(
          frames.filter((line) => line.includes('addons/gdUnit4/src')).length,
          0,
          frames.join('\n'),
        );
        assert.match(frames.at(-1) ?? '', /^\[and \d+ frames inside addons\/gdUnit4\/\]$/);
        assert.deepEqual(
          readdirSync(join(projectDir, '.godot', 'gdharness-reports')),
          ['report_999'],
          'the report this run wrote is cleaned up, and nothing else is',
        );
        rmSync(elsewhere, { recursive: true, force: true });

        const only: unknown = JSON.parse(
          await call(
            'project_test',
            {
              projectPath: projectDir,
              ignore: [
                'sums_test:test_two_and_two_is_not_five',
                'sums_test:test_the_game_said_something',
                'summary_lies_test:test_the_summary_says_passed',
                'summary_lies_test:test_and_says_it_again',
                'sums_test:test_skipped_for_now',
              ],
            },
            ENGINE_CALL_TIMEOUT_MS * 3,
          ),
        );
        assert.equal(get(only, 'passed'), true, JSON.stringify(only, null, 2));
        assert.equal(get(only, 'tests'), 2);
        assert.equal(
          existsSync(join(projectDir, '.godot', 'gdharness-reports')),
          false,
          `the reports directory goes with the last report in it: ${readdirSync(join(projectDir, '.godot')).join(', ')}`,
        );
        assert.deepEqual(
          await userDataLeftBy('GdUnitRegression', began),
          [],
          'and so does the user data directory each run was given',
        );

        const fixture = { call, projectDir };
        await nothingRanAndStoppedEarly(fixture);
        await pathsAndNamedSets(fixture, run);
        await aPassingSuitesPrintedLines(fixture);
        await suitesThatDoNotLoad(fixture);
      },
      { GODOT_PATH: godotPath },
    );
  } finally {
    sweep(projectDir);
  }
}
