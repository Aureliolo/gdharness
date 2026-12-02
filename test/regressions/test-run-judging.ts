import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { exitOf } from '../../src/alive.js';
import { resolveHeadless } from '../../src/launch.js';
import { processTree } from '../../src/process-children.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { MetProcesses } from '../support/met.js';
import { jsonOf } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS, windowedRunRefused } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import {
  accessibilityTreeSuite,
  accessibilityUpdatesSuite,
} from '../support/regression/test-command-projects.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

/**
 * project_test judges the engine errors a run printed as `gdharness test` does, looks where it
 * looks, and counts a case a suite inherits as run.
 */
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
      // File logging off, which the engine's own log file would otherwise follow. The Compatibility
      // renderer, because Metal under Forward+ on a GitHub macOS runner prints "timeout waiting for
      // fence" in most windowed runs, which fails the windowed suites here (docs/test-runs.md).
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
        // The declaration itself, since a caller of the tool never sees the documentation giving it.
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

        /** Past the most an answer names, a script error, gdUnit4's own setting, declarations never matched and overflows. */
        const declaredAndUndeclaredErrorsOfOtherShapes = async (): Promise<void> => {
          // One past the most an answer names, each its own text.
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

          // A script error the case erred on is that case's failure, and nothing a suite declares.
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

          // gdUnit4's own setting fails a case on what it prints, declared or not, unless an
          // assert_error took it.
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

          // A declared text matches the whole error, so the start of one is never printed. Only the
          // case that declared it can have printed it instead: test_silent declares the same text
          // beside test_near printing the longer error, and test_far prints one that does not hold it.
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

          // Godot writes an error raised while it prints another straight to stderr, past the log
          // file the run is read from. gdUnit4's loggers raise two as the engine exits after a stack
          // overflow, and they were counted under engineErrors and judged nowhere.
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
        /** A suite standing a scene up through the scene runner is given a window, and one declaring false runs headless alone. */
        const windowedSuites = async (): Promise<void> => {
          // A suite standing a scene up through the scene runner and declaring nothing is given a
          // window, as gdharness test gives it one, and one declaring false beside it runs in a second
          // engine without it, and asserts the display server there is the headless one.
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
              // Headless, where the case asserting a window fails, and the answer says why.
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
                // A suite asking for the accessibility tree gets a window with the tree on, and its case
                // sees the element the tree made for a Control. A window alone starts the engine without
                // the flag. Only Linux shows that the flag is what builds the tree, since a GitHub
                // Windows runner built it for a window alone.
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
                  // Its controls are sent their updates too, since the run asks for the tree.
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
          // Alone, the suite declaring false runs headless, and the answer speaks of no window.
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
          // Left out by ignore, the suite needing a window gives the run none.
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
          // The same when only the cases of that suite are left out: one headless engine, no window,
          // and the suite saying it runs headless sees the headless display server.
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
        /** Each undeclared error and warning fails a run on its own. */
        const eachOnItsOwn = async (): Promise<void> => {
          // Each on its own, since either fails the run and the run above holds both.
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

/** SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX and SEM_NOOPENFILEERRORBOX. */
const FAIL_CRITICAL = 0x1;

const NO_FAULT_BOX = 0x2;

const NO_OPEN_FILE_BOX = 0x8000;

/**
 * Reads any process's Windows error mode from outside it, as GetErrorMode would answer inside it.
 * The kernel keeps SEM_FAILCRITICALERRORS inverted in what it answers for the process, which
 * GetErrorMode undoes; [method own] reads this process both ways so a reading that got it wrong
 * shows.
 */
async function errorModes(): Promise<{
  of: (pid: number) => number | null;
  own: () => number;
  set: (mode: number) => void;
  close: () => void;
}> {
  const { dlopen, FFIType, ptr } = await import('bun:ffi');
  const kernel32 = dlopen('kernel32.dll', {
    GetErrorMode: { args: [], returns: FFIType.u32 },
    SetErrorMode: { args: [FFIType.u32], returns: FFIType.u32 },
    OpenProcess: { args: [FFIType.u32, FFIType.bool, FFIType.u32], returns: FFIType.ptr },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.bool },
  });
  const ntdll = dlopen('ntdll.dll', {
    NtQueryInformationProcess: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
  });
  const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const PROCESS_DEFAULT_HARD_ERROR_MODE = 12;
  return {
    of: (pid) => {
      const handle = kernel32.symbols.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
      if (handle === null) {
        return null;
      }
      try {
        const read = new Uint32Array(1);
        const status = ntdll.symbols.NtQueryInformationProcess(
          handle,
          PROCESS_DEFAULT_HARD_ERROR_MODE,
          ptr(read),
          4,
          null,
        );
        return status === 0 ? (read[0] ?? 0) ^ FAIL_CRITICAL : null;
      } finally {
        kernel32.symbols.CloseHandle(handle);
      }
    },
    own: () => kernel32.symbols.GetErrorMode(),
    set: (mode) => {
      kernel32.symbols.SetErrorMode(mode);
    },
    close: () => {
      kernel32.close();
      ntdll.close();
    },
  };
}

/**
 * Every engine gdharness starts on Windows can have its crash reported, under Bun and under Node.
 *
 * Node and Bun both set SEM_NOGPFAULTERRORBOX in themselves as they start, and every process
 * inherits its parent's error mode, so each engine they started had it too. With that bit set
 * Windows Error Reporting never runs when the process crashes: an engine that died of an access
 * violation left no dump on a machine set to write one, and no Application Error event. The other
 * two bits must stay, or a missing drive or file opens a box nobody will answer. Read from outside
 * the engine, since what an engine starts to report it would be a Node or a Bun setting it again.
 */
export async function testAnEngineGdharnessStartsCanHaveItsCrashReported(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('error mode regression skipped (the error mode is Windows only)');
    return;
  }
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('error mode regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const modes = await errorModes();
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-error-mode-'));
  const project = join(scratch, 'project');
  const runtime = join(scratch, 'runtime');
  const started = new MetProcesses();
  const children: ChildProcess[] = [];
  const before = modes.own();
  try {
    // As a Claude Code session hands it to the server, which the server then has to undo.
    modes.set(before | NO_FAULT_BOX | FAIL_CRITICAL | NO_OPEN_FILE_BOX);
    assert.equal(modes.of(process.pid), modes.own(), 'the reading from outside agrees with GetErrorMode');
    assert.equal(
      (modes.of(process.pid) ?? 0) & NO_FAULT_BOX,
      NO_FAULT_BOX,
      'and sees the bit where it is set',
    );
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="ErrorMode"\n',
      'wait.gd': [
        'extends SceneTree',
        '',
        '',
        'func _initialize() -> void:',
        '\tvar at := OS.get_environment("GDHARNESS_ERROR_MODE_READY")',
        '\tvar ready := FileAccess.open(at + ".part", FileAccess.WRITE)',
        '\tready.store_string(str(OS.get_process_id()))',
        '\tready.close()',
        '\tvar _moved := DirAccess.rename_absolute(at + ".part", at)',
        '\tcreate_timer(60.0).timeout.connect(quit)',
        '',
      ].join('\n'),
      'tests/read_test.gd': [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_waits_to_be_read() -> void:',
        '\tvar at := OS.get_environment("GDHARNESS_ERROR_MODE_READY")',
        '\tvar ready := FileAccess.open(at + ".part", FileAccess.WRITE)',
        '\tready.store_string(str(OS.get_process_id()))',
        '\tready.close()',
        '\tvar _moved := DirAccess.rename_absolute(at + ".part", at)',
        '\tvar read := OS.get_environment("GDHARNESS_ERROR_MODE_READ")',
        '\tvar until := Time.get_ticks_msec() + 60000',
        '\twhile not FileAccess.file_exists(read) and Time.get_ticks_msec() < until:',
        '\t\tawait get_tree().create_timer(0.1).timeout',
        '\tassert_bool(FileAccess.file_exists(read)).is_true()',
        '',
      ].join('\n'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(runtime, 'runs'), { recursive: true });
    // Both scripts rename the file into place: the wait is for the file, which exists before its pid.
    const readyPid = async (ready: string, what: string): Promise<number> => {
      for (let waited = 0; waited < 4 * ENGINE_CALL_TIMEOUT_MS && !existsSync(ready); waited += 100) {
        await delay(100);
      }
      const pid = existsSync(ready) ? Number(readFileSync(ready, 'utf8').trim()) : 0;
      assert.ok(pid > 0, `${what}: the engine started and said its pid`);
      await started.meet(pid);
      return pid;
    };
    const assertReportable = (pid: number, what: string): void => {
      const mode = modes.of(pid);
      assert.ok(mode !== null, `${what}: the platform answers for pid ${String(pid)}`);
      assert.equal(mode & NO_FAULT_BOX, 0, `${what}: a crash is reported (mode 0x${mode.toString(16)})`);
      assert.equal(
        mode & (FAIL_CRITICAL | NO_OPEN_FILE_BOX),
        FAIL_CRITICAL | NO_OPEN_FILE_BOX,
        `${what}: and no box can open (mode 0x${mode.toString(16)})`,
      );
    };
    // Every Windows start goes through the desktop helper, which sets the error mode itself, so a kept
    // run under either runtime is the helper's child.
    const assertStartedBy = async (pid: number, parent: RegExp, what: string): Promise<void> => {
      const tree = await processTree();
      const parentPid = tree?.get(pid)?.parent;
      const command = parentPid === undefined ? undefined : tree?.get(parentPid)?.command;
      assert.match(
        command ?? '',
        parent,
        `${what}: started by ${String(parentPid)} ${command ?? '(not listed)'}`,
      );
    };

    const fixture: CrashReportFixture = {
      scratch,
      project,
      runtime,
      godotPath,
      started,
      children,
      readyPid,
      assertReportable,
      assertStartedBy,
    };
    for (const [runtimeName, interpreter] of [
      ['Bun', process.execPath],
      ['Node', 'node'],
    ] as const) {
      await checksAnEngineLaunchedWithAndWithoutAKeeper(fixture, runtimeName, interpreter);
      await checksTheEngineOfATestRun(fixture, runtimeName, interpreter);
    }
  } finally {
    modes.set(before);
    modes.close();
    await started.end();
    for (const child of children) {
      child.kill();
    }
    sweep(scratch);
  }
}

/** What the crash-report checks share: the project, the engine and how to read and check a started one. */
interface CrashReportFixture {
  scratch: string;
  project: string;
  runtime: string;
  godotPath: string;
  started: MetProcesses;
  children: ChildProcess[];
  readyPid: (ready: string, what: string) => Promise<number>;
  assertReportable: (pid: number, what: string) => void;
  assertStartedBy: (pid: number, parent: RegExp, what: string) => Promise<void>;
}

/** An engine launched with its keeper holding the run, and one launched with nothing holding it. */
async function checksAnEngineLaunchedWithAndWithoutAKeeper(
  fixture: CrashReportFixture,
  runtimeName: string,
  interpreter: string,
): Promise<void> {
  const { scratch, project, runtime, godotPath, started, readyPid, assertReportable, assertStartedBy } =
    fixture;
  const launchOne = async (kept: boolean): Promise<void> => {
    const what = `${runtimeName}, ${kept ? 'a run its keeper holds' : 'a launch nothing holds'}`;
    const ready = join(scratch, `ready-${runtimeName}-${String(kept)}`);
    const answer = join(scratch, `launched-${runtimeName}-${String(kept)}.json`);
    const launcher = join(scratch, `launch-${runtimeName}-${String(kept)}.mjs`);
    const spec = {
      command: godotPath,
      args: ['--headless', '--path', project, '-s', 'res://wait.gd'],
      env: { ...process.env, GDHARNESS_ERROR_MODE_READY: ready },
      ...(kept
        ? {
            run: {
              transcript: join(runtime, 'runs', `${runtimeName}.log`),
              startedAt: Date.now(),
              projectPath: project,
              debugged: false,
            },
          }
        : {}),
    };
    writeFileSync(
      launcher,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
        `const launched = await launchOutsideTheTree(${JSON.stringify(spec)}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
        `writeFileSync(${JSON.stringify(answer)}, JSON.stringify(launched));`,
      ].join('\n'),
    );
    const ran = spawnSyncHidden(interpreter, [launcher], {
      encoding: 'utf8',
      timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
    });
    const said: unknown = existsSync(answer) ? JSON.parse(readFileSync(answer, 'utf8')) : null;
    const pid = get(said, 'pid');
    assert.ok(
      typeof pid === 'number',
      `${what}: launched ${JSON.stringify(said)} ${ran.stdout} ${ran.stderr}`,
    );
    await started.meet(pid);
    assert.equal(await readyPid(ready, what), pid, `${what}: the engine is the process launched`);
    assertReportable(pid, what);
    if (kept) {
      await assertStartedBy(pid, /gdharness-desktop-[0-9a-f]{16}\.exe/i, what);
    }
  };
  for (const kept of [true, false]) {
    await launchOne(kept);
  }
}

/** A gdharness test run starts its engine on the hidden desktop, where a crash is still reported. */
async function checksTheEngineOfATestRun(
  fixture: CrashReportFixture,
  runtimeName: string,
  interpreter: string,
): Promise<void> {
  const { scratch, project, godotPath, children, readyPid, assertReportable, assertStartedBy } = fixture;
  const what = `${runtimeName}, gdharness test`;
  const ready = join(scratch, `ready-test-${runtimeName}`);
  const read = join(scratch, `read-test-${runtimeName}`);
  let printed = '';
  const run = spawnHidden(
    interpreter,
    [
      'build/cli.js',
      'test',
      project,
      '--slots',
      join(scratch, 'slots'),
      '--silence',
      '120',
      ...(runtimeName === 'Bun' ? ['--import'] : []),
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GODOT_PATH: godotPath,
        GDHARNESS_ERROR_MODE_READY: ready,
        GDHARNESS_ERROR_MODE_READ: read,
      },
    },
  );
  children.push(run);
  run.stdout.on('data', (chunk: Buffer) => {
    printed += chunk.toString();
  });
  run.stderr.on('data', (chunk: Buffer) => {
    printed += chunk.toString();
  });
  const exited = exitOf(run);
  const pid = await readyPid(ready, what);
  assertReportable(pid, what);
  // Every engine of a test run is on the hidden desktop, so it goes through the helper under
  // either runtime, which is what makes its error mode the helper's to set.
  await assertStartedBy(pid, /gdharness-desktop-[0-9a-f]{16}\.exe/i, what);
  writeFileSync(read, '');
  const { code } = await exited;
  assert.equal(code, 0, `${what}: the suite was let go and passed: ${printed}`);
}

/**
 * A run whose every case raises the same errors over and over answers a size a client can take.
 *
 * Issue #1142: nineteen suites on a project whose core had stopped compiling answered 18 MB on one
 * line, one case carrying 2,062 near-identical reports, and Claude Code closed the connection on it.
 * Failing assertions rather than the issue's runtime errors, because gdUnit4 ends a case at the
 * first runtime error in its own body and goes on past a failed assertion: the loop makes 2,000
 * identical reports, and the hundred and twenty cases beside it, each failing on twenty long lines
 * of its own, are more than the budget for `failed` holds once folded.
 */
export async function testARunawayTestRunAnswersASizeTheClientTakes(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('runaway test run regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-test-runaway-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Runaway"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'runaway'));
    writeFileSync(
      join(projectDir, 'runaway', 'loop_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_loop() -> void:',
        '\tfor _pass: int in 2000:',
        '\t\tassert_int(1).is_equal(2)',
        '',
      ].join('\n'),
    );
    const cases = Array.from({ length: 120 }, (_, index) =>
      [
        '',
        '',
        `func test_many_${index}() -> void:`,
        ...Array.from(
          { length: 20 },
          (_unused, line) => `\tassert_str("${`case ${index} line ${line} `.repeat(30)}").is_equal("other")`,
        ),
      ].join('\n'),
    );
    writeFileSync(
      join(projectDir, 'runaway', 'many_test.gd'),
      `extends GdUnitTestSuite\n${cases.join('\n')}\n`,
    );
    await withStdioServer(async (_call, request) => {
      const response = await request(
        'tools/call',
        { name: 'project_test', arguments: { projectPath: projectDir, path: 'res://runaway' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const sent = JSON.stringify(response).length;
      const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
      const answer: unknown = JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}');
      const failed = asArray(get(answer, 'failed'));
      const said = `${sent} characters: ${JSON.stringify(answer).slice(0, 2_000)}`;
      assert.equal(get(answer, 'answerTooLarge'), undefined, `the run bounds its own answer: ${said}`);
      assert.equal(failed.length, 121, `every failing case is named: ${said}`);

      const loop = failed.find((entry) => get(entry, 'name') === 'test_loop');
      const listed = get(loop, 'reports');
      const reports = Array.isArray(listed) ? listed : [];
      assert.deepEqual(
        [reports.length, get(reports[0], 'times'), get(loop, 'reportCount')],
        [1, 2000, 2000],
        `the loop's one error is answered once, with how many times: ${JSON.stringify(loop).slice(0, 2_000)}`,
      );

      const briefed = asNumber(get(answer, 'failedWithoutDetail'), said);
      assert.ok(briefed > 0 && briefed < 121, said);
      const withoutDetail = failed.filter(
        (entry) => get(entry, 'detail') === null && get(entry, 'reports') === undefined,
      );
      assert.equal(withoutDetail.length, briefed, `the cases past the budget are named alone: ${said}`);
      assert.match(
        text(get(answer, 'note')),
        new RegExp(`${briefed} of the 121 failing cases, those with the largest reports, are named`),
        said,
      );
      assert.ok(sent < 2_000_000, `the answer is well inside what the client takes: ${sent} characters`);
    });
  } finally {
    sweep(projectDir);
  }
}

/**
 * A run whose cases all passed beside a stack overflow is not called passed.
 *
 * gdUnit4 fails a case on a script error through a logger written in GDScript, and a stack
 * overflow is raised at the deepest call the engine allows, where that logger cannot be called. So
 * a case whose assertion accepted what the overflowed call returned passed, gdUnit4 exited 0, and
 * the answer said passed beside two thousand engine errors. Three runs:
 * - the overflow
 * - a suite whose only errors are its own (an expected runtime error and a deliberate push_error),
 *   which must still pass
 * - the overflow again with the project's gdUnit4 setting for script errors turned off.
 */
export async function testAStackOverflowIsNotAPass(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('stack overflow regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-overflow-'));
  const settings =
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="OverflowRun"\n';
  try {
    writeFileSync(join(projectDir, 'project.godot'), settings);
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'overflow'));
    writeFileSync(
      join(projectDir, 'overflow', 'overflow_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func ping(n: int) -> int:',
        '\treturn pong(n + 1)',
        '',
        '',
        'func pong(n: int) -> int:',
        '\treturn ping(n + 1)',
        '',
        '',
        'func test_runs_away() -> void:',
        '\tvar got: Variant = ping(0)',
        '\tassert_bool(got == null or got is int).is_true()',
        '',
      ].join('\n'),
    );
    mkdirSync(join(projectDir, 'asked'));
    writeFileSync(
      join(projectDir, 'asked', 'asked_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        // Declared as a gate requires, so the run passes on what is under test here: neither error
        // is an uncaught one.
        'const GDHARNESS_EXPECTED_ERRORS: Dictionary = {',
        '\t"test_expects_a_runtime_error": ["Out of bounds get index \'3\' (on base: \'Array\')"],',
        '\t"test_pushes_an_error": ["an error this case means to print"],',
        '}',
        '',
        '',
        'func test_expects_a_runtime_error() -> void:',
        '\tawait assert_error(func() -> void:',
        '\t\tvar items: Array = []',
        '\t\tprint(items[3])',
        '\t).is_runtime_error(any_string())',
        '',
        '',
        'func test_pushes_an_error() -> void:',
        '\tpush_error("an error this case means to print")',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
    );
    await withStdioServer(async (_call, request) => {
      const run = async (path: string): Promise<unknown> => {
        const response = await request(
          'tools/call',
          { name: 'project_test', arguments: { projectPath: projectDir, path } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        return JSON.parse(blocks.find((block) => block.trimStart().startsWith('{')) ?? '{}') as unknown;
      };

      const overflow = await run('res://overflow');
      const shown = JSON.stringify(overflow).slice(0, 4000);
      assert.equal(get(overflow, 'tests'), 1, shown);
      assert.equal(get(overflow, 'failures'), 0, `gdUnit4 failed nothing: ${shown}`);
      assert.equal(get(overflow, 'exitCode'), 0, `and exited 0: ${shown}`);
      assert.equal(get(overflow, 'passed'), false, `a stack overflow is not a pass: ${shown}`);
      assert.match(
        String(get(overflow, 'verdict')),
        /^(one script error|\d+ script errors) that failed no case; \d+ engine errors no suite declared$/,
        shown,
      );
      // The engine's underflow after each frame, which no suite declared: once, counted, and not
      // the overflow a second time, which uncaughtScriptErrors already names.
      assert.deepEqual(
        asArray(get(overflow, 'undeclaredErrors')).map((entry) => [
          get(entry, 'text'),
          Number(get(entry, 'times')) > 100,
        ]),
        [['Stack underflow! (Engine Bug)', true]],
        shown,
      );
      const uncaught = asArray(get(overflow, 'uncaughtScriptErrors'));
      assert.ok(uncaught.length > 0, shown);
      for (const entry of uncaught) {
        assert.equal(
          get(entry, 'text'),
          'Stack overflow. Check for infinite recursion in your script.',
          shown,
        );
      }
      assert.match(String(get(overflow, 'note')), /no case failed on, the first "Stack overflow\./, shown);

      // One entry per distinct message, each counted, and the count of errors is still of every one.
      const entries = asArray(get(overflow, 'engineEntries'));
      const underflows = entries.filter((entry) => get(entry, 'text') === 'Stack underflow! (Engine Bug)');
      assert.equal(underflows.length, 1, `the underflows fold into one entry: ${shown}`);
      assert.ok(Number(get(underflows[0], 'times')) > 100, `counted: ${shown}`);
      assert.ok(entries.length < 10, `a handful of distinct entries rather than hundreds: ${shown}`);
      assert.equal(get(overflow, 'engineEntriesOmitted'), undefined, shown);
      const printedErrors = entries
        .filter((entry) => get(entry, 'severity') === 'error')
        .reduce((sum: number, entry) => sum + Number(get(entry, 'times') ?? 1), 0);
      assert.equal(get(overflow, 'engineErrors'), printedErrors, `every error is counted once: ${shown}`);

      // Two functions calling each other give a backtrace of one two-frame cycle a thousand frames
      // deep, and the answer once carried it whole, twice: once here and once under engineEntries.
      const cycled = uncaught.find((entry) =>
        asArray(get(entry, 'detail')).some((line) => /these 2 frames, \d+ times over:$/.test(String(line))),
      );
      assert.ok(cycled !== undefined, `the cycle is written once with how many times: ${shown}`);
      for (const entry of uncaught) {
        const twin = entries.find((one) => get(one, 'index') === get(entry, 'index'));
        assert.deepEqual(
          [get(twin, 'detailUnder'), get(twin, 'detail')],
          ['uncaughtScriptErrors', undefined],
          `an uncaught error is named under engineEntries without its detail again: ${shown}`,
        );
      }
      assert.ok(
        JSON.stringify(overflow).length < 20_000,
        `small enough to be read inline: ${JSON.stringify(overflow).length}`,
      );

      const asked = await run('res://asked');
      const askedShown = JSON.stringify(asked).slice(0, 4000);
      assert.equal(get(asked, 'tests'), 2, askedShown);
      assert.equal(get(asked, 'passed'), true, `errors a test asked for are not uncaught: ${askedShown}`);
      assert.equal(get(asked, 'verdict'), 'passed', askedShown);
      assert.equal(get(asked, 'uncaughtScriptErrors'), undefined, askedShown);
      assert.equal(get(asked, 'engineErrors'), 0, `both were declared: ${askedShown}`);
      assert.ok(
        asArray(get(asked, 'engineEntries')).filter((entry) => get(entry, 'severity') === 'error').length >=
          2,
        `and the engine printed both of them: ${askedShown}`,
      );

      writeFileSync(
        join(projectDir, 'project.godot'),
        `${settings}\n[gdunit4]\n\nreport/godot/script_error=false\n`,
      );
      const allowed = await run('res://overflow');
      const allowedShown = JSON.stringify(allowed).slice(0, 4000);
      // gdUnit4's setting is a run-wide allow, which a gate has none of: it decides what gdUnit4
      // fails a case on, and the errors still fail the run undeclared, as gdharness test fails it.
      assert.equal(get(allowed, 'uncaughtScriptErrors'), undefined, allowedShown);
      assert.deepEqual(
        [
          get(allowed, 'passed'),
          asArray(get(allowed, 'undeclaredErrors')).some(
            (entry) => get(entry, 'text') === 'Stack overflow. Check for infinite recursion in your script.',
          ),
        ],
        [false, true],
        `the overflow is an engine error no suite declared: ${allowedShown}`,
      );
    });
  } finally {
    sweep(projectDir);
  }
}
