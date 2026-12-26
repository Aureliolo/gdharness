import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveHeadless } from '../../src/launch.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { jsonOf } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS, windowedRunRefused } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import {
  accessibilityTreeSuite,
  accessibilityUpdatesSuite,
} from '../support/regression/test-command-projects.js';
import { sweep } from '../support/sweep.js';

export async function testProjectTestJudgesItsRunAsTheGateDoes(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('project_test judging regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-project-test-judged-'));
  try {
    writeTree(project, {
      // Compatibility renderer: Metal under Forward+ on a GitHub macOS runner prints "timeout waiting for
      // fence" in most windowed runs.
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Judged"\n\n[debug]\n\nfile_logging/enable_file_logging=false\n\n[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
      'tests/base_suite.gd':
        'class_name JudgedBaseSuite\nextends GdUnitTestSuite\n\n\nfunc test_shared() -> void:\n\tassert_bool(true).is_true()\n',
      'tests/derived_test.gd':
        'extends JudgedBaseSuite\n\n\nfunc test_own() -> void:\n\tassert_int(1).is_equal(1)\n',
      'tests/noisy_test.gd': [
        'extends GdUnitTestSuite',
        '',
        'const GDHARNESS_EXPECTED_ERRORS: Dictionary = {"test_meant": ["meant to say this"]}',
        'const GDHARNESS_EXPECTED_WARNINGS: Dictionary = {"test_meant": ["meant to warn"]}',
        '',
        '',
        'func test_meant() -> void:',
        '\tpush_error("meant to say this")',
        '\tpush_warning("meant to warn")',
        '\tassert_bool(true).is_true()',
        '',
        '',
        'func test_unmeant() -> void:',
        '\tpush_error("nobody declared this")',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
      'tests/warned_test.gd':
        'extends GdUnitTestSuite\n\n\nfunc test_warned() -> void:\n\tpush_warning("a warning nobody declared")\n\tassert_bool(true).is_true()\n',
      'tests/promised_test.gd': [
        'extends GdUnitTestSuite',
        '',
        'const GDHARNESS_EXPECTED_ERRORS: Dictionary = {"test_quiet": ["Could not parse broken.json"]}',
        'const GDHARNESS_EXPECTED_WARNINGS: Dictionary = {"test_quiet": ["the till is open"]}',
        '',
        '',
        'func test_quiet() -> void:',
        '\tassert_int(1).is_equal(1)',
        '',
      ].join('\n'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    await withStdioServer(
      async (call) => {
        const said = await call('project_test', { projectPath: project }, ENGINE_CALL_TIMEOUT_MS * 3);
        const answer = jsonOf(said, 'project_test');
        assert.equal(get(answer, 'passed'), false, said);
        assert.equal(get(answer, 'tests'), 7, `every suite under tests, where gdharness test looks: ${said}`);
        assert.equal(
          get(answer, 'notRun'),
          undefined,
          `the inherited case ran in the suite inheriting it: ${said}`,
        );
        assert.deepEqual(
          get(answer, 'undeclaredErrors'),
          [
            { suite: 'res://tests/noisy_test.gd', case: 'test_unmeant', text: 'nobody declared this' },
            {
              suite: 'res://tests/warned_test.gd',
              case: 'test_warned',
              text: 'a warning nobody declared',
              warning: true,
            },
          ],
          `the declared ones are the run going as written: ${said}`,
        );
        assert.deepEqual(
          get(answer, 'declaredNotPrinted'),
          [
            {
              suite: 'res://tests/promised_test.gd',
              case: 'test_quiet',
              text: 'Could not parse broken.json',
            },
            {
              suite: 'res://tests/promised_test.gd',
              case: 'test_quiet',
              text: 'the till is open',
              warning: true,
            },
          ],
          said,
        );
        assert.match(
          text(get(answer, 'verdict')),
          /one engine error no suite declared; one engine warning no suite declared; one declared error never printed; one declared warning never printed/,
        );
        assert.doesNotMatch(
          text(get(answer, 'verdict')),
          /^passed/,
          'not called passed beside what failed it',
        );
        assert.match(
          text(get(answer, 'note')),
          /list its text under "test_unmeant" in the suite's GDHARNESS_EXPECTED_ERRORS, once for each time it prints it, and a warning in its GDHARNESS_EXPECTED_WARNINGS\./,
          said,
        );
        assert.ok(
          text(get(answer, 'note')).includes(
            ' A suite declaring none yet does it as const GDHARNESS_EXPECTED_ERRORS: Dictionary = {"test_unmeant":["nobody declared this"]}, keyed by case function, or by before and after for the suite\'s own hooks.',
          ),
          said,
        );
        assert.deepEqual(
          asArray(get(answer, 'suites')).map((suite) => [
            get(suite, 'path'),
            get(suite, 'tests'),
            get(suite, 'undeclaredErrors'),
            get(suite, 'declaredNotPrinted'),
          ]),
          [
            ['res://tests/noisy_test.gd', 2, 1, undefined],
            ['res://tests/promised_test.gd', 1, undefined, 2],
            ['res://tests/warned_test.gd', 1, 1, undefined],
          ],
          said,
        );
        assert.equal(get(answer, 'suitesPassed'), 2, said);
        assert.equal(
          get(answer, 'engineErrors'),
          1,
          `the declared error is not counted, and the warnings are no errors: ${said}`,
        );

        const declaredAndUndeclaredErrorsOfOtherShapes = async (): Promise<void> => {
          writeTree(project, {
            'many/many_test.gd':
              'extends GdUnitTestSuite\n\n\nfunc test_says_a_lot() -> void:\n\tfor at: int in 21:\n\t\tpush_error("said %d" % at)\n\tassert_bool(true).is_true()\n',
          });
          const many = jsonOf(
            await call('project_test', { projectPath: project, path: 'many' }, ENGINE_CALL_TIMEOUT_MS * 3),
            'many',
          );
          assert.deepEqual(
            [asArray(get(many, 'undeclaredErrors')).length, get(many, 'undeclaredErrorsOmitted')],
            [20, 1],
            JSON.stringify(many),
          );
          assert.match(
            text(get(many, 'verdict')),
            /^21 engine errors no suite declared$/,
            JSON.stringify(many),
          );
          rmSync(join(project, 'many'), { recursive: true, force: true });

          writeTree(project, {
            'erred/erred_test.gd':
              'extends GdUnitTestSuite\n\n\nfunc test_null_call() -> void:\n\tvar kit: Object = null\n\tkit.call("add", 1, 2)\n\tassert_bool(true).is_true()\n',
          });
          const erred = jsonOf(
            await call('project_test', { projectPath: project, path: 'erred' }, ENGINE_CALL_TIMEOUT_MS * 3),
            'erred',
          );
          assert.deepEqual(
            asArray(get(erred, 'failed')).map((entry) => [get(entry, 'name'), get(entry, 'status')]),
            [['test_null_call', 'error']],
            JSON.stringify(erred),
          );
          assert.deepEqual(
            [get(erred, 'undeclaredErrors'), get(erred, 'errors')],
            [undefined, 1],
            `counted once, as the case's error: ${JSON.stringify(erred)}`,
          );
          assert.doesNotMatch(text(get(erred, 'verdict')), /no suite declared/, JSON.stringify(erred));
          rmSync(join(project, 'erred'), { recursive: true, force: true });

          const settings = readFileSync(join(project, 'project.godot'), 'utf8');
          writeTree(project, {
            'project.godot': `${settings}\n[gdunit4]\n\nreport/godot/push_error=true\n`,
            'pushed/pushed_test.gd': [
              'extends GdUnitTestSuite',
              '',
              'const GDHARNESS_EXPECTED_ERRORS: Dictionary = {',
              '\t"test_bare": ["pushed bare"],',
              '\t"test_taken": ["pushed and taken"],',
              '}',
              'const GDHARNESS_EXPECTED_WARNINGS: Dictionary = {"test_warned": ["warned and taken"]}',
              '',
              '',
              'func test_bare() -> void:',
              '\tpush_error("pushed bare")',
              '',
              '',
              'func test_taken() -> void:',
              '\tassert_error(func() -> void: push_error("pushed and taken")).is_push_error("pushed and taken")',
              '',
              '',
              'func test_warned() -> void:',
              '\tassert_error(func() -> void: push_warning("warned and taken")).is_push_warning(',
              '\t\t"warned and taken"',
              '\t)',
              '',
            ].join('\n'),
          });
          const pushedSaid = await call(
            'project_test',
            { projectPath: project, path: 'pushed' },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          const pushed = jsonOf(pushedSaid, 'pushed');
          assert.deepEqual(
            [
              get(pushed, 'tests'),
              get(pushed, 'errors'),
              asArray(get(pushed, 'failed')).map((one) => get(one, 'name')),
              get(pushed, 'undeclaredErrors'),
            ],
            [3, 1, ['test_bare'], undefined],
            `gdUnit4 fails the bare one and passes the two an assert_error took: ${pushedSaid}`,
          );
          assert.match(
            text(get(pushed, 'note')),
            /The project turns on gdUnit4's report\/godot\/push_error, so gdUnit4 fails a case on every error and warning the engine prints while it runs, declared or not, which failed this case: res:\/\/pushed\/pushed_test\.gd > test_bare\. A case that prints one on purpose does it inside assert_error\(\.\.\.\)\.is_push_error\(\.\.\.\) or is_push_warning\(\.\.\.\), which gdUnit4 passes, and declares it for gdharness all the same\./,
            pushedSaid,
          );
          writeFileSync(join(project, 'project.godot'), settings);
          rmSync(join(project, 'pushed'), { recursive: true, force: true });

          writeTree(project, {
            'near/near_test.gd': [
              'extends GdUnitTestSuite',
              '',
              'const GDHARNESS_EXPECTED_ERRORS: Dictionary = {',
              '\t"test_near": ["the amount was refused"],',
              '\t"test_silent": ["the amount was refused"],',
              '\t"test_far": ["never said at all"],',
              '}',
              '',
              '',
              'func test_near() -> void:',
              '\tpush_error("the amount was refused, got -1")',
              '\tassert_bool(true).is_true()',
              '',
              '',
              'func test_silent() -> void:',
              '\tassert_bool(true).is_true()',
              '',
              '',
              'func test_far() -> void:',
              '\tpush_error("the amount was refused, got -2")',
              '\tassert_bool(true).is_true()',
              '',
            ].join('\n'),
          });
          const near = jsonOf(
            await call('project_test', { projectPath: project, path: 'near' }, ENGINE_CALL_TIMEOUT_MS * 3),
            'near',
          );
          assert.deepEqual(
            Object.fromEntries(
              asArray(get(near, 'declaredNotPrinted')).map((missing) => [
                text(get(missing, 'case')),
                get(missing, 'printedInstead'),
              ]),
            ),
            { test_far: undefined, test_near: 'the amount was refused, got -1', test_silent: undefined },
            JSON.stringify(near),
          );
          rmSync(join(project, 'near'), { recursive: true, force: true });

          writeTree(project, {
            'deep/deep_test.gd': [
              'extends GdUnitTestSuite',
              '',
              '',
              'func deeper(n: int) -> int:',
              '\treturn deeper(n + 1) if n < 100000 else n',
              '',
              '',
              'func test_recurses() -> void:',
              '\tassert_int(deeper(0)).is_greater(0)',
              '',
            ].join('\n'),
          });
          const deep = jsonOf(
            await call('project_test', { projectPath: project, path: 'deep' }, ENGINE_CALL_TIMEOUT_MS * 3),
            'deep',
          );
          const undeclared = asArray(get(deep, 'undeclaredErrors'));
          assert.equal(
            undeclared.reduce((sum: number, error) => sum + asNumber(get(error, 'times') ?? 1), 0),
            get(deep, 'engineErrors'),
            `every error the run printed is judged: ${JSON.stringify(deep)}`,
          );
          assert.ok(
            undeclared.some(
              (error) =>
                get(error, 'suite') === undefined && text(get(error, 'text')).startsWith('Stack overflow'),
            ),
            `the overflows printed past the log file belong to no suite: ${JSON.stringify(deep)}`,
          );
          rmSync(join(project, 'deep'), { recursive: true, force: true });
        };
        const windowedSuites = async (): Promise<void> => {
          writeTree(project, {
            'win/stood.tscn': '[gd_scene format=3]\n\n[node name="Stood" type="Control"]\n',
            'win/shown_test.gd': [
              'extends GdUnitTestSuite',
              '',
              '',
              'func test_shown() -> void:',
              '\tvar runner: GdUnitSceneRunner = scene_runner("res://win/stood.tscn")',
              '\tassert_object(runner.scene()).is_not_null()',
              '\tassert_str(DisplayServer.get_name()).is_not_equal("headless")',
              '\tassert_str(AudioServer.get_driver_name()).is_equal("Dummy")',
              '',
            ].join('\n'),
            'win/quiet_test.gd':
              'extends GdUnitTestSuite\n\nconst GDHARNESS_NEEDS_WINDOW: bool = false\n\n\nfunc test_quiet() -> void:\n\tassert_str(DisplayServer.get_name()).is_equal("headless")\n',
          });
          const noDisplay = resolveHeadless(undefined, {
            platform: process.platform,
            variables: process.env,
          });
          const windowRefused = windowedRunRefused();
          if (windowRefused === null || noDisplay) {
            const shown = jsonOf(
              await call('project_test', { projectPath: project, path: 'win' }, ENGINE_CALL_TIMEOUT_MS * 3),
              'win',
            );
            const why =
              'A suite needs one when it declares GDHARNESS_NEEDS_WINDOW or GDHARNESS_ACCESSIBILITY as true. It needs one too when it calls scene_runner and declares nothing. One that uses the scene runner only to stand a scene up declares GDHARNESS_NEEDS_WINDOW false and runs headless.';
            if (noDisplay) {
              assert.deepEqual(
                [get(shown, 'passed'), get(shown, 'tests'), get(shown, 'windowed'), get(shown, 'windowNote')],
                [
                  false,
                  2,
                  false,
                  `res://win/shown_test.gd needs a window, as gdharness test reads it. This machine has no display, so the run was headless. Input events went nowhere. ${why} Run under xvfb-run to give it a display.`,
                ],
                JSON.stringify(shown),
              );
            } else {
              assert.deepEqual(
                [get(shown, 'passed'), get(shown, 'tests'), get(shown, 'windowed'), get(shown, 'windowNote')],
                [
                  true,
                  2,
                  true,
                  `res://win/shown_test.gd needs a window, as gdharness test reads it, so the run had one. The engine ran without --headless, at the size project.godot gives its viewport, with no sound.${process.platform === 'win32' ? ' Its window sat on a desktop of its own, so it neither showed nor took the keyboard.' : ''} ${why}`,
                ],
                JSON.stringify(shown),
              );
              assert.equal(
                get(shown, 'engines'),
                2,
                `the two kinds ran in two engines: ${JSON.stringify(shown)}`,
              );
              const theTreeIsBuiltForAnAccessibilitySuite = async (): Promise<void> => {
                writeTree(project, {
                  'tree/tree_test.gd': accessibilityTreeSuite('GDHARNESS_ACCESSIBILITY'),
                  'bare/bare_test.gd': accessibilityTreeSuite('GDHARNESS_NEEDS_WINDOW'),
                });
                const tree = jsonOf(
                  await call(
                    'project_test',
                    { projectPath: project, path: 'tree' },
                    ENGINE_CALL_TIMEOUT_MS * 3,
                  ),
                  'tree',
                );
                assert.deepEqual(
                  [get(tree, 'passed'), get(tree, 'tests'), get(tree, 'windowed')],
                  [true, 1, true],
                  JSON.stringify(tree),
                );
                assert.ok(
                  text(get(tree, 'windowNote')).includes(
                    ' The engine also ran with --accessibility always, since res://tree/tree_test.gd declares GDHARNESS_ACCESSIBILITY.',
                  ),
                  JSON.stringify(tree),
                );
                const bare = jsonOf(
                  await call(
                    'project_test',
                    { projectPath: project, path: 'bare' },
                    ENGINE_CALL_TIMEOUT_MS * 3,
                  ),
                  'bare',
                );
                assert.equal(get(bare, 'windowed'), true, JSON.stringify(bare));
                assert.doesNotMatch(text(get(bare, 'windowNote')), /--accessibility/, JSON.stringify(bare));
                if (process.platform === 'linux') {
                  assert.equal(
                    get(bare, 'passed'),
                    false,
                    `a window alone builds no tree: ${JSON.stringify(bare)}`,
                  );
                }
                rmSync(join(project, 'tree'), { recursive: true, force: true });
                rmSync(join(project, 'bare'), { recursive: true, force: true });
                if (process.platform === 'win32') {
                  writeTree(project, { 'updates/updates_test.gd': accessibilityUpdatesSuite() });
                  const updates = jsonOf(
                    await call(
                      'project_test',
                      { projectPath: project, path: 'updates' },
                      ENGINE_CALL_TIMEOUT_MS * 3,
                    ),
                    'updates',
                  );
                  assert.deepEqual(
                    [get(updates, 'passed'), get(updates, 'tests')],
                    [true, 1],
                    JSON.stringify(updates),
                  );
                  rmSync(join(project, 'updates'), { recursive: true, force: true });
                }
              };
              await theTreeIsBuiltForAnAccessibilitySuite();
            }
          } else {
            console.log(`project_test windowed case skipped: ${windowRefused}`);
          }
          const quiet = jsonOf(
            await call(
              'project_test',
              { projectPath: project, path: 'win/quiet_test.gd' },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
            'quiet',
          );
          assert.equal(get(quiet, 'engines'), undefined, 'a set of one kind is one engine, with no count');
          assert.deepEqual(
            [get(quiet, 'passed'), get(quiet, 'tests'), get(quiet, 'windowed'), get(quiet, 'windowNote')],
            [true, 1, undefined, undefined],
            JSON.stringify(quiet),
          );
          const ignoring = jsonOf(
            await call(
              'project_test',
              { projectPath: project, path: 'win', ignore: ['shown_test'] },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
            'ignoring',
          );
          assert.deepEqual(
            [get(ignoring, 'passed'), get(ignoring, 'tests'), get(ignoring, 'windowed')],
            [true, 1, undefined],
            JSON.stringify(ignoring),
          );
          const casesIgnored = jsonOf(
            await call(
              'project_test',
              { projectPath: project, path: 'win', ignore: ['shown_test:test_shown'] },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
            'casesIgnored',
          );
          assert.deepEqual(
            [
              get(casesIgnored, 'passed'),
              get(casesIgnored, 'tests'),
              get(casesIgnored, 'windowed'),
              get(casesIgnored, 'engines'),
            ],
            [true, 1, undefined, undefined],
            JSON.stringify(casesIgnored),
          );
          rmSync(join(project, 'win'), { recursive: true, force: true });
        };
        const eachOnItsOwn = async (): Promise<void> => {
          for (const [path, verdict] of [
            ['tests/noisy_test.gd', 'one engine error no suite declared'],
            ['tests/warned_test.gd', 'one engine warning no suite declared'],
            [
              'tests/promised_test.gd',
              'one declared error never printed; one declared warning never printed',
            ],
          ] as const) {
            const alone = await call(
              'project_test',
              { projectPath: project, path },
              ENGINE_CALL_TIMEOUT_MS * 3,
            );
            assert.deepEqual(
              [get(jsonOf(alone, path), 'passed'), get(jsonOf(alone, path), 'verdict')],
              [false, verdict],
              alone,
            );
            if (path === 'tests/warned_test.gd') {
              assert.match(
                text(get(jsonOf(alone, path), 'note')),
                /list its text under "test_warned" in the suite's GDHARNESS_EXPECTED_WARNINGS, once for each time it prints it\./,
                `a warning alone is told where warnings are declared: ${alone}`,
              );
              assert.ok(
                text(get(jsonOf(alone, path), 'note')).includes(
                  'does it as const GDHARNESS_EXPECTED_WARNINGS: Dictionary = {"test_warned":["a warning nobody declared"]},',
                ),
                `and how: ${alone}`,
              );
            }
          }
        };
        await declaredAndUndeclaredErrorsOfOtherShapes();
        await windowedSuites();
        await eachOnItsOwn();
      },
      { GODOT_PATH: godotPath },
    );
  } finally {
    sweep(project);
  }
}
