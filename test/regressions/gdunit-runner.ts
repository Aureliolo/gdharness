import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { answerJson } from '../../src/answer-json.js';
import { declaredClasses, withAddonClassesCounted } from '../../src/class-cache.js';
import { scriptsFingerprint } from '../../src/class-fingerprint.js';
import { updateClassNote } from '../../src/class-note.js';
import type { CutTestRun } from '../../src/cut-test-run.js';
import { cutTestRunNote, keepCutTestRun, takeCutTestRun } from '../../src/cut-test-run.js';
import type { LogEntry } from '../../src/game-log.js';
import type { ScriptError } from '../../src/junit.js';
import { SAVES_NOT_MOVED_NOTE, savesStayPut } from '../../src/launch.js';
import type { CheckScript } from '../../src/script-origins.js';
import { originsOf, withoutListed } from '../../src/script-origins.js';
import { scriptsToDiagnose } from '../../src/server/script-diagnostics.js';
import { finishedBeforeTheEnd } from '../../src/server/test-endings.js';
import {
  aboveTheRunner,
  testPathsIn,
  withoutUidUnder,
  withPreviousCut,
  withUidsMissing,
} from '../../src/server/test-run.js';
import { foldedScriptErrors, scriptErrorsNote } from '../../src/server/test-script-errors.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { contentOf, isRecord } from '../support/json-rpc.js';
import { jsonOf } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { userDataLeftBy } from '../support/regression/test-command-projects.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

async function withTheLoadCheckSkipped(projectDir: string, paths: readonly string[]): Promise<void> {
  const listed = scriptsToDiagnose(projectDir, [...paths]);
  assert.ok(listed.ok && listed.value !== null, 'the scripts under the paths are listed');
  const scripts = await scriptsFingerprint(projectDir);
  await updateClassNote(projectDir, (note) => ({
    ...note,
    rebuiltWith: note?.rebuiltWith ?? [],
    loadedFrom: { scripts, checked: listed.value ?? [] },
  }));
}

export async function testGdUnitRunner(): Promise<void> {
  const pushed = (detail: string[]): LogEntry => ({
    index: 0,
    severity: 'error',
    source: 'stderr',
    text: 'minded',
    detail,
  });
  assert.deepEqual(
    aboveTheRunner(pushed(['[0] test (res://test/a_test.gd:4)', '[1] run (res://addons/gdUnit4/src/x.gd:9)']))
      .detail,
    ['[0] test (res://test/a_test.gd:4)', '[and one frame inside addons/gdUnit4/]'],
  );
  assert.deepEqual(
    aboveTheRunner(
      pushed([
        '[0] test (res://test/a_test.gd:4)',
        '[1] run (res://addons/gdUnit4/src/x.gd:9)',
        '[2] stage (res://addons/gdUnit4/src/y.gd:2)',
      ]),
    ).detail,
    ['[0] test (res://test/a_test.gd:4)', '[and 2 frames inside addons/gdUnit4/]'],
  );
  assert.deepEqual(
    aboveTheRunner(pushed(['[0] test (res://test/a_test.gd:4)'])).detail,
    ['[0] test (res://test/a_test.gd:4)'],
    'a backtrace with no runner in it is left whole',
  );

  const listed = new Map([
    ['Ledger', 'res://scripts/ledger.gd'],
    ['GdUnitRunner', 'res://addons/gdUnit4/src/runner.gd'],
    ['HarnessNote', 'res://addons/gdharness_editor/note.gd'],
    ['GdUnitMock', 'res://addons/gdUnit4/src/mock.gd'],
  ]);
  assert.deepEqual(
    withAddonClassesCounted(
      {
        added: ['GdUnitRunner', 'GdUnitMock', 'HarnessNote'],
        changed: ['Ledger', 'GdUnitMock'],
        removed: ['Gone'],
      },
      listed,
    ),
    {
      added: [],
      addedInAddons: { gdUnit4: 2, gdharness_editor: 1 },
      changed: ['Ledger'],
      changedInAddons: { gdUnit4: 1 },
      removed: ['Gone'],
    },
  );
  const ownOnly = { added: ['Ledger'], changed: [], classes: 4 };
  assert.deepEqual(
    withAddonClassesCounted(ownOnly, listed),
    ownOnly,
    'a rebuild naming no addon is left as it was',
  );

  const fault = (line: number, message: string): { path: string; line: number; message: string } => ({
    path: 'res://test/a_test.gd',
    line,
    message,
  });
  assert.equal(
    scriptErrorsNote([fault(5, 'Parse Error: one.')]),
    'No tests ran: gdUnit4 could not load one script while looking for suites, and it runs no suite at all when one fails to load. res://test/a_test.gd:5 Parse Error: one.',
  );
  assert.match(
    scriptErrorsNote([fault(5, 'Parse Error: one'), fault(9, 'Parse Error: two')]),
    /could not load one script .* res:\/\/test\/a_test\.gd:5 Parse Error: one\. One more error in that script is under scriptErrors\.$/,
  );
  assert.match(
    scriptErrorsNote([
      fault(5, 'Parse Error: one.'),
      { path: 'res://test/b_test.gd', line: 2, message: 'Parse Error: two' },
      fault(9, 'Parse Error: three'),
      fault(12, 'Parse Error: four'),
    ]),
    /could not load 2 scripts .* res:\/\/test\/a_test\.gd:5 Parse Error: one\. res:\/\/test\/b_test\.gd:2 Parse Error: two\. 2 more errors in those scripts are under scriptErrors\.$/,
    'each script ends its own sentence, whether or not gdUnit4 gave it a period',
  );

  const dependedOn = (path: string): { path: string; line: null; message: string } => ({
    path,
    line: null,
    message: 'Compile Error: Failed to compile depended scripts.',
  });
  assert.equal(
    scriptErrorsNote([
      dependedOn('res://core/league.gd'),
      dependedOn('res://core/planner.gd'),
      {
        path: 'res://core/prize.gd',
        line: 90,
        message:
          'Parse Error: The parameter "last" is never used in the function "from()". (Warning treated as error.)',
      },
      dependedOn('res://core/run.gd'),
      dependedOn('res://tests/run_test.gd'),
    ]),
    'No tests ran: gdUnit4 could not load 5 scripts while looking for suites, and it runs no suite at all when one fails to load. res://core/prize.gd:90 Parse Error: The parameter "last" is never used in the function "from()". (Warning treated as error.) 4 more failed only because a script they depend on did: res://core/league.gd, res://core/planner.gd, res://core/run.gd, res://tests/run_test.gd.',
    'the script with an error of its own comes first, and a line the engine printed as 0 is not given',
  );
  assert.match(
    scriptErrorsNote([dependedOn('res://core/run.gd'), { ...fault(3, 'Parse Error: one.') }]),
    /a_test\.gd:3 Parse Error: one\. One more failed only because a script it depends on did: res:\/\/core\/run\.gd\.$/,
  );
  assert.match(
    scriptErrorsNote([dependedOn('res://core/run.gd')]),
    /could not load one script .*\. res:\/\/core\/run\.gd depends on a script that did not compile, and gdUnit4 named none with an error of its own: script_diagnostics on one of them finds it\.$/,
    'with no cause among them, the sentence says where to look rather than naming nothing',
  );
  const prize = {
    path: 'res://core/prize.gd',
    line: 90,
    message:
      'Parse Error: The parameter "last" is never used in the function "from()". (Warning treated as error.)',
  };
  assert.deepEqual(
    foldedScriptErrors([
      dependedOn('res://core/league.gd'),
      prize,
      dependedOn('res://core/run.gd'),
      dependedOn('res://core/league.gd'),
      { ...prize, line: 95 },
    ]),
    {
      scriptErrors: [prize, { ...prize, line: 95 }],
      failedThroughDependency: ['res://core/league.gd', 'res://core/run.gd'],
      followFromUnresolved: [],
    },
  );
  assert.deepEqual(
    foldedScriptErrors([
      dependedOn('res://core/run.gd'),
      fault(3, 'Parse Error: one.'),
      dependedOn('res://test/a_test.gd'),
    ]),
    {
      scriptErrors: [fault(3, 'Parse Error: one.')],
      failedThroughDependency: ['res://core/run.gd'],
      followFromUnresolved: [],
    },
    'a script with an error of its own is not also listed as failing through a dependency',
  );

  const unresolved = (path: string, line: number, name: string): ScriptError => ({
    path,
    line,
    message: `Parse Error: Could not resolve class "${name}", because of a parser error.`,
  });
  const declared = new Map([
    ['Pattern', 'res://core/pattern.gd'],
    ['Base', 'res://core/base.gd'],
    ['Listed', 'res://core/listed.gd'],
    ['Quiet', 'res://core/quiet.gd'],
  ]);
  const checked: string[] = [];
  const engineSays =
    (says: Record<string, ScriptError[]>, failure: string | null = null): CheckScript =>
    (path) => {
      checked.push(path);
      return Promise.resolve({ errors: says[path] ?? [], failure });
    };
  const chain = await originsOf(
    [
      unresolved('res://core/armed.gd', 94, 'Pattern'),
      unresolved('res://core/hearing.gd', 298, 'Pattern'),
      dependedOn('res://test/armed_test.gd'),
    ],
    declared,
    engineSays({
      'res://core/pattern.gd': [unresolved('res://core/pattern.gd', 3, 'Base')],
      'res://core/base.gd': [
        { path: 'res://core/other.gd', line: 1, message: 'Parse Error: elsewhere.' },
        {
          path: 'res://core/base.gd',
          line: 7,
          message: 'Parse Error: Expected ":" after function declaration.',
        },
      ],
    }),
  );
  assert.deepEqual(
    chain,
    {
      origins: [
        { ...unresolved('res://core/pattern.gd', 3, 'Base'), declares: 'Pattern' },
        {
          path: 'res://core/base.gd',
          line: 7,
          message: 'Parse Error: Expected ":" after function declaration.',
          declares: 'Base',
        },
      ],
      unconfirmed: [],
    },
    'followed to the script the declaring one could not resolve either, each checked once, and an error the check printed for another script left out',
  );
  assert.deepEqual(checked, ['res://core/pattern.gd', 'res://core/base.gd']);
  const chainNote = scriptErrorsNote(
    [
      unresolved('res://core/armed.gd', 94, 'Pattern'),
      unresolved('res://core/hearing.gd', 298, 'Pattern'),
      dependedOn('res://test/armed_test.gd'),
    ],
    chain,
  );
  assert.equal(
    chainNote,
    'No tests ran: 5 scripts did not compile, and gdUnit4 runs no suite at all when one fails to load. It could not load 3 of them while looking for suites, and the 2 it did not name come first. res://core/base.gd:7 Parse Error: Expected ":" after function declaration. gdUnit4 did not name this script, which declares Base. The engine\'s own check of it found the error. res://core/pattern.gd:3 Parse Error: Could not resolve class "Base", because of a parser error. gdUnit4 did not name this script, which declares Pattern. The engine\'s own check of it found the error. res://core/armed.gd:94, res://core/hearing.gd:298 could not resolve Pattern because of it. One more failed only because a script it depends on did: res://test/armed_test.gd.',
    'the script to open is named first with its line, and those that failed on its class after it',
  );

  checked.length = 0;
  assert.deepEqual(
    await originsOf(
      [
        unresolved('res://core/listed.gd', 4, 'Missing'),
        unresolved('res://core/a.gd', 2, 'Listed'),
        unresolved('res://core/b.gd', 2, 'Quiet'),
        unresolved('res://core/c.gd', 2, 'Quiet'),
      ],
      declared,
      engineSays({}),
    ),
    {
      origins: [],
      unconfirmed: [
        { path: 'res://core/quiet.gd', declares: 'Quiet', why: "the engine's check of it found no error" },
      ],
    },
    'a class no script declares is left unnamed, a declaring script gdUnit4 listed is not checked again, and a class two scripts failed on is checked once',
  );
  assert.deepEqual(checked, ['res://core/quiet.gd']);
  assert.deepEqual(
    (
      await originsOf(
        [unresolved('res://core/b.gd', 2, 'Quiet')],
        declared,
        engineSays({}, 'it ran past its minute'),
      )
    ).unconfirmed,
    [
      {
        path: 'res://core/quiet.gd',
        declares: 'Quiet',
        why: "the engine's check of it did not finish (it ran past its minute)",
      },
    ],
  );
  assert.equal(
    scriptErrorsNote([unresolved('res://core/b.gd', 2, 'Quiet')], {
      origins: [],
      unconfirmed: [
        {
          path: 'res://core/quiet.gd',
          declares: 'Quiet',
          why: "the engine's check of it did not finish (it ran past its minute)",
        },
      ],
    }),
    "No tests ran: gdUnit4 could not load one script while looking for suites, and it runs no suite at all when one fails to load. res://core/quiet.gd declares Quiet, which gdUnit4 did not name, and the engine's check of it did not finish (it ran past its minute). res://core/b.gd:2 could not resolve Quiet because of it.",
    'a declaring script the check found nothing in is named as the place to look, without an error put to it',
  );

  const variant = (path: string, line: number, member: string): ScriptError => ({
    path,
    line,
    message: `Parse Error: The method "${member}()" is not present on the inferred type "Variant" (but may be present on a subtype). (Warning treated as error.)`,
  });
  const reparsed = (path: string, line: number, name: string): ScriptError => ({
    path,
    line,
    message: `Parse Error: Could not parse global class "${name}" from "res://core/${name.toLowerCase()}.gd".`,
  });
  const hearingErrors = [
    unresolved('res://core/hearing.gd', 6, 'Pattern'),
    variant('res://core/hearing.gd', 6, 'held'),
    reparsed('res://core/hearing.gd', 10, 'Pattern'),
    unresolved('res://core/hearing.gd', 10, 'Pattern'),
    variant('res://core/hearing.gd', 11, 'held'),
    reparsed('res://core/hearing.gd', 12, 'Other'),
    variant('res://core/sound.gd', 4, 'rang'),
    dependedOn('res://test/hearing_test.gd'),
  ];
  assert.deepEqual(
    foldedScriptErrors(hearingErrors),
    {
      scriptErrors: [
        unresolved('res://core/hearing.gd', 6, 'Pattern'),
        unresolved('res://core/hearing.gd', 10, 'Pattern'),
        reparsed('res://core/hearing.gd', 12, 'Other'),
        variant('res://core/sound.gd', 4, 'rang'),
      ],
      failedThroughDependency: ['res://test/hearing_test.gd'],
      followFromUnresolved: [
        variant('res://core/hearing.gd', 6, 'held'),
        reparsed('res://core/hearing.gd', 10, 'Pattern'),
        variant('res://core/hearing.gd', 11, 'held'),
      ],
    },
    'kept apart only in a script that could not resolve a class, and a class it resolved failing to parse is its own error',
  );
  assert.equal(
    scriptErrorsNote(hearingErrors),
    'No tests ran: gdUnit4 could not load 3 scripts while looking for suites, and it runs no suite at all when one fails to load. res://core/hearing.gd:6 Parse Error: Could not resolve class "Pattern", because of a parser error. res://core/sound.gd:4 Parse Error: The method "rang()" is not present on the inferred type "Variant" (but may be present on a subtype). (Warning treated as error.) One more failed only because a script it depends on did: res://test/hearing_test.gd. 2 more errors in those scripts are under scriptErrors. 3 more errors come only from a class that did not resolve, which the engine reads as Variant, and are under followFromUnresolved.',
  );
  assert.match(
    scriptErrorsNote([
      unresolved('res://core/hearing.gd', 6, 'Pattern'),
      variant('res://core/hearing.gd', 6, 'held'),
    ]),
    /\. One more error comes only from a class that did not resolve, which the engine reads as Variant, and is under followFromUnresolved\.$/,
  );
  checked.length = 0;
  const looped = await originsOf(
    [unresolved('res://core/a.gd', 2, 'Pattern')],
    declared,
    engineSays({
      'res://core/pattern.gd': [unresolved('res://core/pattern.gd', 3, 'Base')],
      'res://core/base.gd': [unresolved('res://core/base.gd', 3, 'Pattern')],
    }),
  );
  assert.deepEqual(
    looped.origins.map((origin) => origin.path),
    ['res://core/pattern.gd', 'res://core/base.gd'],
    'two classes failing on each other end the walk',
  );
  assert.deepEqual(checked, ['res://core/pattern.gd', 'res://core/base.gd']);
  checked.length = 0;
  const many = Array.from({ length: 9 }, (_, at) => `Broken${at}`);
  await originsOf(
    many.map((name, at) => unresolved(`res://core/user${at}.gd`, 2, name)),
    new Map(many.map((name, at) => [name, `res://core/broken${at}.gd`])),
    engineSays({}),
  );
  assert.equal(checked.length, 8);

  const logged = (
    line: string,
    detail: string[] = [],
    severity: LogEntry['severity'] = 'error',
  ): LogEntry => ({
    index: 0,
    severity,
    source: severity === 'info' ? 'stdout' : 'stderr',
    text: line,
    detail,
  });
  const stoppedRun = [
    logged('Godot Engine v4.7.2.stable.official', [], 'info'),
    logged('Parse Error: Could not resolve class "Pattern", because of a parser error.', [
      'at: GDScript::reload (res://core/hearing.gd:6)',
    ]),
    logged('Parse Error: Could not resolve class "Pattern", because of a parser error.', [
      'at: GDScript::reload (res://core/hearing.gd:7)',
    ]),
    logged('Compile Error: Failed to compile depended scripts.', [
      'at: GDScript::reload (res://test/armed_test.gd:0)',
    ]),
    logged('Failed to load script "res://test/armed_test.gd" with error "Compilation failed".', [
      'at: load (modules/gdscript/gdscript_resource_format.cpp:46)',
    ]),
    logged('Failed to load script "res://core/elsewhere.gd" with error "Compilation failed".'),
    logged('Script errors were detected during test discovery!', [], 'info'),
    logged('  Parse Error: Could not resolve class "Pattern", because of a parser error.', [], 'info'),
    logged('\tat res://core/hearing.gd:6', [], 'info'),
    logged('  Compile Error: Failed to compile depended scripts.', [], 'info'),
    logged('\tat res://test/armed_test.gd:0', [], 'info'),
    logged('Abnormal exit with 105', [], 'info'),
  ];
  assert.deepEqual(
    withoutListed(stoppedRun, [
      unresolved('res://core/pattern.gd', 10, 'Base'),
      unresolved('res://core/hearing.gd', 6, 'Pattern'),
      dependedOn('res://test/armed_test.gd'),
    ]).map((entry) => entry.text),
    [
      'Godot Engine v4.7.2.stable.official',
      'Parse Error: Could not resolve class "Pattern", because of a parser error.',
      'Failed to load script "res://core/elsewhere.gd" with error "Compilation failed".',
      'Abnormal exit with 105',
    ],
    'what is listed goes, and an error at a line the list does not hold stays, as does a load failure of a script it does not name',
  );
  assert.equal(
    withoutListed(stoppedRun, [unresolved('res://core/hearing.gd', 6, 'Pattern')])[1]?.detail[0],
    'at: GDScript::reload (res://core/hearing.gd:7)',
  );
  assert.deepEqual(
    withoutListed(stoppedRun, []),
    stoppedRun,
    'a run with no script errors keeps every entry',
  );

  const inProject = mkdtempSync(join(tmpdir(), 'gdharness-test-paths-'));
  try {
    assert.deepEqual(
      testPathsIn(inProject, undefined),
      { ok: true, value: ['res://tests', 'res://test'] },
      'both, when neither is there, so the refusal names each',
    );
    mkdirSync(join(inProject, 'tests'));
    assert.deepEqual(
      testPathsIn(inProject, undefined),
      { ok: true, value: ['res://tests'] },
      'where gdharness test looks, and only what is there',
    );
    mkdirSync(join(inProject, 'test'));
    assert.deepEqual(testPathsIn(inProject, ''), { ok: true, value: ['res://tests', 'res://test'] });
    assert.deepEqual(testPathsIn(inProject, 'tests/'), { ok: true, value: ['res://tests'] });
    assert.deepEqual(
      testPathsIn(inProject, ['tests/a_test.gd', 'res://tests/b_test.gd', 'tests/a_test.gd', 'other']),
      { ok: true, value: ['res://tests/a_test.gd', 'res://tests/b_test.gd', 'res://other'] },
    );
    assert.deepEqual(
      testPathsIn(inProject, ['tests/deep/a_test.gd', 'tests_more/b_test.gd', 'tests']),
      { ok: true, value: ['res://tests_more/b_test.gd', 'res://tests'] },
      'a suite inside a listed directory goes, and a directory whose name only starts the same stays',
    );
    for (const [given, reason] of [
      [[], /^path is an empty list/],
      [['tests/a_test.gd', 5], /^path\[1\] is 5, not a suite file/],
      [['tests/a_test.gd', ' '], /^path\[1\] is empty, not a suite file/],
      [['tests/a_test.gd', '../elsewhere/b_test.gd'], /outside the project/],
    ] as const) {
      const refused = testPathsIn(inProject, given);
      assert.ok(!refused.ok, `${JSON.stringify(given)} is refused`);
      assert.match(refused.reason, reason);
    }
  } finally {
    rmSync(inProject, { recursive: true, force: true });
  }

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

        const nothingRanAndStoppedEarly = async (): Promise<void> => {
          writeFileSync(join(projectDir, 'test', 'hollow_test.gd'), 'extends GdUnitTestSuite\n');
          const ignored = await call(
            'project_test',
            {
              projectPath: projectDir,
              ignore: ['sums_test', 'summary_lies_test', 'quiet_test', 'hollow_test'],
            },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          const ignoredAnswer: unknown = JSON.parse(ignored.slice(ignored.indexOf('{')));
          assert.match(ignored, /^No tests ran: no test cases found at /, ignored);
          assert.equal(get(ignoredAnswer, 'passed'), false, `every suite ignored did not pass: ${ignored}`);
          assert.equal(get(ignoredAnswer, 'tests'), 0, ignored);
          const hollow = await call(
            'project_test',
            { projectPath: projectDir, path: 'test/hollow_test.gd' },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          assert.match(hollow, /^res:\/\/test\/hollow_test\.gd declares no case: /, hollow);
          rmSync(join(projectDir, 'test', 'hollow_test.gd'));

          writeFileSync(
            join(projectDir, 'test', 'hooked_test.gd'),
            'extends GdUnitTestSuite\n\n\nfunc before() -> void:\n\tassert_bool(false).is_true()\n\n\nfunc test_after_a_failed_hook() -> void:\n\tassert_int(1).is_equal(1)\n',
          );
          writeFileSync(
            join(projectDir, 'test', 'crashing_test.gd'),
            'extends GdUnitTestSuite\n\n\nfunc test_crashes() -> void:\n\tvar nothing: Node = null\n\tprint(nothing.get_name())\n\tassert_int(1).is_equal(1)\n',
          );
          const asked = async (suite: string): Promise<unknown> => {
            const answer = JSON.parse(
              await call(
                'project_test',
                { projectPath: projectDir, path: `test/${suite}.gd` },
                ENGINE_CALL_TIMEOUT_MS * 3,
              ),
            ) as unknown;
            rmSync(join(projectDir, 'test', `${suite}.gd`));
            return answer;
          };
          const hooked = await asked('hooked_test');
          assert.deepEqual(
            [get(hooked, 'passed'), get(hooked, 'suitesPassed'), get(hooked, 'suites', 0, 'hookFailures')],
            [false, 0, 1],
            JSON.stringify(hooked, null, 2),
          );
          assert.deepEqual(
            get(hooked, 'hookFailures'),
            [
              {
                suite: 'hooked_test',
                hook: 'before',
                path: 'res://test/hooked_test.gd',
                line: 5,
                message: "Expecting: 'true' but is 'false'",
              },
            ],
            JSON.stringify(hooked, null, 2),
          );
          writeFileSync(
            join(projectDir, 'test', 'twice_test.gd'),
            'extends GdUnitTestSuite\n\n\nfunc test_two_assertions_fail() -> void:\n\tassert_bool(false).is_true()\n\tassert_bool(false).is_true()\n',
          );
          const twice = await asked('twice_test');
          assert.deepEqual(
            [get(twice, 'failures'), get(twice, 'suites', 0, 'hookFailures'), get(twice, 'hookFailures')],
            [1, undefined, undefined],
            `a case failing twice is one failure and no hook: ${JSON.stringify(twice, null, 2)}`,
          );
          assert.deepEqual(
            asArray(get(twice, 'failed', 0, 'reports') ?? []).map((report) => get(report, 'message')),
            ['FAILED: res://test/twice_test.gd:5', 'FAILED: res://test/twice_test.gd:6'],
            `and both its failed assertions are named: ${JSON.stringify(get(twice, 'failed'), null, 2)}`,
          );
          writeFileSync(
            join(projectDir, 'test', 'then_errors_test.gd'),
            'extends GdUnitTestSuite\n\n\nfunc test_fails_then_errors() -> void:\n\tassert_int(1).is_equal(2)\n\tvar empty: Dictionary[String, int] = {}\n\tprint(empty["missing"])\n',
          );
          const thenErrors = await asked('then_errors_test');
          assert.deepEqual(
            [
              get(thenErrors, 'failures'),
              get(thenErrors, 'errors'),
              get(thenErrors, 'failed', 0, 'status'),
              get(thenErrors, 'failed', 0, 'message'),
              asArray(get(thenErrors, 'failed', 0, 'reports') ?? []).map((report) => [
                get(report, 'kind'),
                get(report, 'message'),
              ]),
            ],
            [
              1,
              1,
              'error',
              'FAILED: res://test/then_errors_test.gd:5',
              [
                ['failure', 'FAILED: res://test/then_errors_test.gd:5'],
                ['error', 'ERROR: res://test/then_errors_test.gd:7'],
              ],
            ],
            `the failed assertion is named and counted beside the error after it: ${JSON.stringify(thenErrors, null, 2)}`,
          );
          writeFileSync(
            join(projectDir, 'test', 'thrice_test.gd'),
            'extends GdUnitTestSuite\n\n\nfunc test_three_assertions_fail() -> void:\n\tassert_bool(false).is_true()\n\tassert_bool(false).is_true()\n\tassert_bool(false).is_true()\n',
          );
          const runs: unknown[] = [];
          for (let attempt = 0; attempt < 4; attempt += 1) {
            const answer = JSON.parse(
              await call(
                'project_test',
                { projectPath: projectDir, path: 'test/thrice_test.gd' },
                ENGINE_CALL_TIMEOUT_MS * 3,
              ),
            ) as unknown;
            runs.push([
              get(answer, 'failures'),
              get(answer, 'suites', 0, 'hookFailures'),
              get(answer, 'hookFailures'),
            ]);
          }
          rmSync(join(projectDir, 'test', 'thrice_test.gd'));
          assert.deepEqual(
            runs,
            Array.from({ length: 4 }, () => [1, undefined, undefined]),
            `one case failing three times is one failure and no hook, on every run: ${JSON.stringify(runs)}`,
          );
          mkdirSync(join(projectDir, 'test', 'long'));
          writeFileSync(
            join(projectDir, 'test', 'long', 'a_leaves_test.gd'),
            'extends GdUnitTestSuite\n\n\nfunc test_leaves_a_node() -> void:\n\tvar kept: Node = Node.new()\n\tvar beside: Node = Node.new()\n\tassert_object(kept).is_not_null()\n\tassert_object(beside).is_not_null()\n',
          );
          writeFileSync(
            join(projectDir, 'test', 'long', 'z_talks_test.gd'),
            'extends GdUnitTestSuite\n\n\nfunc test_talks() -> void:\n\tfor index: int in range(300):\n\t\tprint("line ", index)\n\tassert_int(1).is_equal(1)\n',
          );
          const long = JSON.parse(
            await call(
              'project_test',
              { projectPath: projectDir, path: 'test/long' },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
          ) as unknown;
          rmSync(join(projectDir, 'test', 'long'), { recursive: true, force: true });
          assert.equal(get(long, 'printed'), undefined, 'a run says nothing of what it printed unless asked');
          assert.deepEqual(
            asArray(get(long, 'warnings') ?? []).map((warning) => get(warning, 'path')),
            ['res://test/long/a_leaves_test.gd'],
            JSON.stringify(long, null, 2),
          );
          assert.match(
            text(get(long, 'warnings', 0, 'message')),
            /^res:\/\/test\/long\/a_leaves_test\.gd > test_leaves_a_node left 2 nodes neither freed nor in the tree, which gdUnit4 counts as orphans: Node, Node\. Free each one, or make it with auto_free\(\)/,
            JSON.stringify(long, null, 2),
          );

          const crashed = await asked('crashing_test');
          assert.deepEqual(
            [get(crashed, 'passed'), get(crashed, 'errors'), get(crashed, 'failed', 0, 'status')],
            [false, 1, 'error'],
            JSON.stringify(crashed, null, 2),
          );
        };
        const pathsAndNamedSets = async (): Promise<void> => {
          assert.equal(get(run, 'notRun'), undefined, JSON.stringify(run, null, 2));

          const stopped: unknown = JSON.parse(
            await call(
              'project_test',
              { projectPath: projectDir, failFast: true },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
          );
          assert.equal(get(stopped, 'passed'), false, JSON.stringify(stopped, null, 2));
          const left = get(stopped, 'notRun');
          assert.ok(
            typeof left === 'number' && left > 0,
            `a run that stopped early says how many cases it left: ${JSON.stringify(stopped, null, 2)}`,
          );
          const leftOver = left;
          assert.ok(
            asNumber(get(stopped, 'tests')) < asNumber(get(run, 'tests')),
            `and runs fewer than the whole set: ${JSON.stringify(stopped, null, 2)}`,
          );
          assert.match(text(get(stopped, 'note')), /never ran/, text(get(stopped, 'note')));
          assert.equal(get(stopped, 'testsNotRun'), undefined, JSON.stringify(stopped, null, 2));
          for (const suite of asArray(get(stopped, 'suites'))) {
            const ran = asNumber(get(suite, 'tests'));
            const missed = get(suite, 'notRun') === undefined ? 0 : asNumber(get(suite, 'notRun'));
            assert.ok(
              ran >= asNumber(get(suite, 'failures')) + asNumber(get(suite, 'errors')),
              `a suite never reports more failures than cases it ran: ${JSON.stringify(suite)}`,
            );
            assert.ok(missed >= 0, JSON.stringify(suite));
          }
          assert.equal(
            asArray(get(stopped, 'suites')).reduce<number>(
              (sum, suite) => sum + (get(suite, 'notRun') === undefined ? 0 : asNumber(get(suite, 'notRun'))),
              0,
            ),
            leftOver,
            'the total left behind is the sum of what each suite left',
          );

          const nowhere = await call(
            'project_test',
            { projectPath: projectDir, path: 'res://tests' },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          const note = nowhere.slice(0, nowhere.indexOf('{'));
          assert.doesNotMatch(note, /passed/, note);
          assert.match(note, /No tests ran/, note);
          assert.match(note, /res:\/\/test\b/, note);
          const empty: unknown = JSON.parse(nowhere.slice(nowhere.indexOf('{')));
          assert.equal(get(empty, 'passed'), false, nowhere);
          assert.equal(get(empty, 'verdict'), 'nothing at res://tests', nowhere);
          assert.equal(get(empty, 'tests'), 0, nowhere);

          const set: unknown = JSON.parse(
            await call(
              'project_test',
              { projectPath: projectDir, path: ['test/quiet_test.gd', 'res://test/summary_lies_test.gd'] },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
          );
          assert.deepEqual(
            {
              tests: get(set, 'tests'),
              failures: get(set, 'failures'),
              suitesPassed: get(set, 'suitesPassed'),
              failedIn: [...new Set(asArray(get(set, 'failed')).map((entry) => get(entry, 'path')))],
            },
            { tests: 3, failures: 2, suitesPassed: 1, failedIn: ['res://test/summary_lies_test.gd'] },
            JSON.stringify(set, null, 2),
          );
          const overlapping: unknown = JSON.parse(
            await call(
              'project_test',
              { projectPath: projectDir, path: ['test/sums_test.gd', 'test', 'res://test/sums_test.gd'] },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
          );
          assert.equal(get(overlapping, 'tests'), get(run, 'tests'), JSON.stringify(overlapping, null, 2));
          const partly: unknown = JSON.parse(
            await call(
              'project_test',
              { projectPath: projectDir, path: ['test/quiet_test.gd', 'test/gone_test.gd', 'gone'] },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
          );
          assert.deepEqual(
            {
              passed: get(partly, 'passed'),
              verdict: get(partly, 'verdict'),
              tests: get(partly, 'tests'),
              suitesPassed: get(partly, 'suitesPassed'),
              missing: get(partly, 'missing'),
            },
            {
              passed: false,
              verdict: 'nothing at res://test/gone_test.gd and res://gone',
              tests: 1,
              suitesPassed: 1,
              missing: ['res://test/gone_test.gd', 'res://gone'],
            },
            JSON.stringify(partly, null, 2),
          );
          assert.match(
            text(get(partly, 'note')),
            /^Nothing at res:\/\/test\/gone_test\.gd and res:\/\/gone, so they were left out and only res:\/\/test\/quiet_test\.gd ran/,
            JSON.stringify(partly, null, 2),
          );
          const none = await call(
            'project_test',
            { projectPath: projectDir, path: ['test/gone_test.gd', 'gone'] },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          assert.match(
            none,
            /^No tests ran: nothing at res:\/\/test\/gone_test\.gd and res:\/\/gone\./,
            none,
          );
          const noneAnswer: unknown = JSON.parse(none.slice(none.indexOf('{')));
          assert.deepEqual(
            [get(noneAnswer, 'passed'), get(noneAnswer, 'tests'), get(noneAnswer, 'classes')],
            [false, 0, undefined],
            `refused before the class list was rebuilt for a run: ${none}`,
          );
        };
        const aPassingSuitesPrintedLines = async (): Promise<void> => {
          mkdirSync(join(projectDir, 'probe'));
          writeFileSync(
            join(projectDir, 'probe', 'probe_test.gd'),
            [
              'extends GdUnitTestSuite',
              '',
              '',
              'func test_measures() -> void:',
              '\tprint("PROBE rounds=%d" % (6 * 7))',
              '\tprint("an ordinary line")',
              '\tassert_int(1).is_equal(1)',
              '',
            ].join('\n'),
          );
          const probed: unknown = JSON.parse(
            await call(
              'project_test',
              { projectPath: projectDir, path: 'res://probe', printed: 'probe rounds' },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
          );
          assert.equal(get(probed, 'passed'), true, JSON.stringify(probed));
          assert.deepEqual(
            get(probed, 'printed'),
            ['PROBE rounds=42'],
            'a passing run answers with the lines holding the marker, case aside, and no others',
          );
        };
        const suitesThatDoNotLoad = async (): Promise<void> => {
          mkdirSync(join(projectDir, 'broken', 'deeper'), { recursive: true });
          writeFileSync(
            join(projectDir, 'broken', 'good_test.gd'),
            [
              'extends GdUnitTestSuite',
              '',
              '',
              'func test_fine() -> void:',
              '\tassert_int(1).is_equal(1)',
              '',
            ].join('\n'),
          );
          writeFileSync(
            join(projectDir, 'broken', 'parse_test.gd'),
            [
              'extends GdUnitTestSuite',
              '',
              '',
              'func test_does_not_parse() -> void:',
              '\tassert_int(undefined_thing).is_equal(1)',
              '',
            ].join('\n'),
          );
          writeFileSync(
            join(projectDir, 'broken', 'deeper', 'missing_base_test.gd'),
            ['extends NoSuchBaseClass', '', '', 'func test_never() -> void:', '\tpass', ''].join('\n'),
          );
          await withTheLoadCheckSkipped(projectDir, ['res://broken']);
          const broken = await call(
            'project_test',
            { projectPath: projectDir, path: 'res://broken' },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          const brokenNote = broken.slice(0, broken.indexOf('{'));
          assert.match(
            brokenNote,
            /^No tests ran: gdUnit4 could not load 2 scripts while looking for suites/,
            broken,
          );
          assert.match(
            brokenNote,
            /res:\/\/broken\/parse_test\.gd:5 Parse Error: Identifier "undefined_thing"/,
            broken,
          );
          const brokenAnswer: unknown = JSON.parse(broken.slice(broken.indexOf('{')));
          assert.equal(get(brokenAnswer, 'verdict'), 'script errors in 2 scripts, so no suite ran', broken);
          assert.deepEqual(
            asArray(get(brokenAnswer, 'scriptErrors')).map(
              (error) => `${text(get(error, 'path'))}:${Number(get(error, 'line'))}`,
            ),
            ['res://broken/deeper/missing_base_test.gd:1', 'res://broken/parse_test.gd:5'],
          );
          const brokenEntries = asArray(get(brokenAnswer, 'entries')).map((entry) =>
            text(get(entry, 'text')),
          );
          assert.ok(
            brokenEntries.some((line) => line.startsWith('Scanning for test suites in: res://broken')),
            broken,
          );
          assert.deepEqual(
            brokenEntries.filter((line) =>
              /undefined_thing|NoSuchBaseClass|Failed to load script|Script errors were detected|^\s*at res:\/\//.test(
                line,
              ),
            ),
            [],
            broken,
          );
          assert.equal(
            get(brokenAnswer, 'failedThroughDependency'),
            undefined,
            'and none failed only through another',
          );
          assert.ok(
            Number(get(brokenAnswer, 'classes', 'classes')) > 0,
            `classes holds the rebuild: ${broken}`,
          );

          const settingsBefore = readFileSync(join(projectDir, 'project.godot'), 'utf8');
          writeFileSync(
            join(projectDir, 'project.godot'),
            `${settingsBefore}\n[debug]\n\ngdscript/warnings/unused_parameter=2\n`,
          );
          mkdirSync(join(projectDir, 'leaning'));
          writeFileSync(
            join(projectDir, 'leaning', 'core.gd'),
            [
              'class_name LeaningCore',
              'extends RefCounted',
              '',
              '',
              'func weight(last: int) -> int:',
              '\treturn 1',
              '',
            ].join('\n'),
          );
          writeFileSync(
            join(projectDir, 'leaning', 'leans_test.gd'),
            [
              'extends GdUnitTestSuite',
              '',
              '',
              'func test_leans() -> void:',
              '\tassert_object(LeaningCore.new()).is_not_null()',
              '',
            ].join('\n'),
          );
          await withTheLoadCheckSkipped(projectDir, ['res://leaning']);
          const leaning = await call(
            'project_test',
            { projectPath: projectDir, path: 'res://leaning' },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          const leaningAnswer: unknown = JSON.parse(leaning.slice(leaning.indexOf('{')));
          assert.deepEqual(
            {
              ownErrorsIn: [
                ...new Set(
                  asArray(get(leaningAnswer, 'scriptErrors')).map((error) => text(get(error, 'path'))),
                ),
              ],
              dependedLines: asArray(get(leaningAnswer, 'scriptErrors')).filter((error) =>
                text(get(error, 'message')).includes('Failed to compile depended scripts'),
              ).length,
              failedThroughDependency: get(leaningAnswer, 'failedThroughDependency'),
            },
            {
              ownErrorsIn: ['res://leaning/core.gd'],
              dependedLines: 0,
              failedThroughDependency: ['res://leaning/leans_test.gd'],
            },
            leaning,
          );
          rmSync(join(projectDir, 'leaning'), { recursive: true, force: true });
          writeFileSync(join(projectDir, 'project.godot'), settingsBefore);

          mkdirSync(join(projectDir, 'pattern'));
          writeFileSync(
            join(projectDir, 'pattern', 'pattern.gd'),
            [
              'class_name RegressionPattern',
              'extends RefCounted',
              '',
              '',
              'static func plain(beats: int) -> int:',
              '\treturn beats',
              '',
              '',
              'static func doubled(beats: int) -> int',
              '\treturn beats * 2',
              '',
            ].join('\n'),
          );
          writeFileSync(
            join(projectDir, 'pattern', 'hearing.gd'),
            [
              'class_name RegressionHearing',
              'extends RefCounted',
              '',
              '',
              'func beats() -> int:',
              '\treturn RegressionPattern.plain(2)',
              '',
              '',
              'func twice() -> int:',
              '\tvar pattern: RegressionPattern = RegressionPattern.new()',
              '\treturn pattern.held() * 2',
              '',
            ].join('\n'),
          );
          writeFileSync(
            join(projectDir, 'project.godot'),
            `${settingsBefore}\n[debug]\n\ngdscript/warnings/unsafe_method_access=2\n`,
          );
          writeFileSync(
            join(projectDir, 'pattern', 'hearing_test.gd'),
            [
              'extends GdUnitTestSuite',
              '',
              '',
              'func test_beats() -> void:',
              '\tassert_int(RegressionHearing.new().beats()).is_equal(2)',
              '',
            ].join('\n'),
          );
          await withTheLoadCheckSkipped(projectDir, ['res://pattern/hearing_test.gd']);
          const pattern = await call(
            'project_test',
            { projectPath: projectDir, path: 'res://pattern/hearing_test.gd' },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          const patternNote = pattern.slice(0, pattern.indexOf('{'));
          const patternAnswer: unknown = JSON.parse(pattern.slice(pattern.indexOf('{')));
          assert.deepEqual(
            asArray(get(patternAnswer, 'scriptErrors'))[0],
            {
              path: 'res://pattern/pattern.gd',
              line: 10,
              message: 'Parse Error: Unexpected "Indent" in class body.',
              declares: 'RegressionPattern',
            },
            pattern,
          );
          assert.match(
            patternNote,
            /^No tests ran: 3 scripts did not compile, and gdUnit4 runs no suite at all when one fails to load\. It could not load 2 of them while looking for suites, and the one it did not name comes first\. res:\/\/pattern\/pattern\.gd:10 Parse Error: Unexpected "Indent" in class body\. gdUnit4 did not name this script, which declares RegressionPattern\. The engine's own check of it found the error\. res:\/\/pattern\/hearing\.gd:6 could not resolve RegressionPattern because of it\. One more failed only because a script it depends on did: res:\/\/pattern\/hearing_test\.gd\. [\s\S]* more errors come only from a class that did not resolve, which the engine reads as Variant, and are under followFromUnresolved\.$/,
            pattern,
          );
          assert.equal(get(patternAnswer, 'verdict'), 'script errors in 3 scripts, so no suite ran', pattern);
          const followed = asArray(get(patternAnswer, 'followFromUnresolved'));
          assert.ok(followed.length >= 2, pattern);
          for (const error of followed) {
            assert.equal(get(error, 'path'), 'res://pattern/hearing.gd', pattern);
            assert.match(
              text(get(error, 'message')),
              /inferred type "Variant"|Could not parse global class "RegressionPattern"/,
              pattern,
            );
          }
          assert.ok(
            followed.some((error) => Number(get(error, 'line')) === 11),
            `a line using a variable typed with the class, not only the line that failed to resolve it: ${pattern}`,
          );
          assert.deepEqual(
            asArray(get(patternAnswer, 'scriptErrors'))
              .map((error) => text(get(error, 'message')))
              .filter((message) => /inferred type "Variant"|Could not parse global class/.test(message)),
            [],
            pattern,
          );
          const patternEntries = asArray(get(patternAnswer, 'entries')).map((entry) =>
            text(get(entry, 'text')),
          );
          assert.ok(
            patternEntries.some((line) => line.startsWith('Godot Engine v')),
            pattern,
          );
          assert.deepEqual(
            patternEntries.filter((line) =>
              /Failed to compile depended scripts|Could not resolve class|Failed to load script|Script errors were detected|^\s*at res:\/\//.test(
                line,
              ),
            ),
            [],
            pattern,
          );
          rmSync(join(projectDir, 'pattern'), { recursive: true, force: true });
          writeFileSync(join(projectDir, 'project.godot'), settingsBefore);
        };
        await nothingRanAndStoppedEarly();
        await pathsAndNamedSets();
        await aPassingSuitesPrintedLines();
        await suitesThatDoNotLoad();
      },
      { GODOT_PATH: godotPath },
    );
  } finally {
    sweep(projectDir);
  }
}

export function testTestPathsMatchTheFileSystemsCase(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-test-paths-case-'));
  const ignoresCase = process.platform === 'win32' || process.platform === 'darwin';
  try {
    mkdirSync(join(project, 'tests'));
    writeFileSync(join(project, 'tests', 'a_test.gd'), 'extends Node\n');
    writeFileSync(join(project, 'tests', 'a_tests.gd'), 'extends Node\n');
    assert.deepEqual(
      testPathsIn(project, ['tests/a_test.gd', 'tests/A_TEST.gd']),
      {
        ok: true,
        value: ignoresCase ? ['res://tests/a_test.gd'] : ['res://tests/a_test.gd', 'res://tests/A_TEST.gd'],
      },
      'one suite spelt in two cases, keeping the first spelling where case does not count',
    );
    assert.deepEqual(
      testPathsIn(project, ['tests/a_test.gd', 'tests/a_tests.gd']),
      { ok: true, value: ['res://tests/a_test.gd', 'res://tests/a_tests.gd'] },
      'two different suites both stay',
    );
    assert.deepEqual(
      testPathsIn(project, ['tests/a_test.gd', 'TESTS']),
      {
        ok: true,
        value: ignoresCase ? ['res://TESTS'] : ['res://tests/a_test.gd', 'res://TESTS'],
      },
      'a suite inside a folder spelt in another case is dropped where case does not count',
    );
    const refused = testPathsIn(project, ['tests/a_test.gd', null]);
    assert.ok(!refused.ok);
    assert.equal(refused.reason, 'path[1] is null, not a suite file or a directory in the project.');
    const scripts = scriptsToDiagnose(project, ['tests/a_test.gd', null]);
    assert.ok(!scripts.ok);
    assert.equal(scripts.reason, 'scriptPath[1] is null, not a script or a folder in the project.');
  } finally {
    sweep(project);
  }
}

export async function testATestRunSaysHowFarItHasGot(): Promise<void> {
  assert.equal(finishedBeforeTheEnd(0, 0, null), '');
  assert.equal(
    finishedBeforeTheEnd(0, 0, 'res://test/c_test.gd'),
    ' Before it ended, no suite had finished and res://test/c_test.gd was running.',
  );
  assert.equal(
    finishedBeforeTheEnd(1, 1, 'res://test/c_test.gd'),
    ' Before it ended, one suite finished, with failures, and res://test/c_test.gd was running. It is under suitesFinished, with the failing cases under suitesFailing, so a run of the rest need not repeat it.',
  );
  assert.equal(
    finishedBeforeTheEnd(3, 2, null),
    ' Before it ended, 3 suites finished, 2 of them with failures. They are under suitesFinished, with the failing cases under suitesFailing, so a run of the rest need not repeat them.',
  );
  const cut: CutTestRun = {
    cutAt: '2026-10-07T01:00:00.000Z',
    paths: ['res://test'],
    suitesFinished: ['res://test/a_test.gd', 'res://test/b_test.gd'],
    suitesFailing: [{ path: 'res://test/b_test.gd', errors: 0, failures: 1, failed: ['test_fails'] }],
    suiteRunning: 'res://test/c_test.gd',
  };
  assert.equal(
    cutTestRunNote(cut),
    'The test run before this one in this project, of res://test, was cut off by its client at 2026-10-07T01:00:00.000Z after 2 suites had finished, 1 of them with failures, while res://test/c_test.gd was running. What it finished is under previousRunCut.',
  );
  assert.equal(
    cutTestRunNote({ cutAt: cut.cutAt, paths: ['res://a_test.gd', 'res://b_test.gd'] }),
    'The test run before this one in this project, of res://a_test.gd, res://b_test.gd, was cut off by its client at 2026-10-07T01:00:00.000Z before any suite had finished. What it finished is under previousRunCut.',
  );
  const carried = withPreviousCut(
    {
      content: [
        { type: 'text', text: 'All 3 tests passed.' },
        { type: 'text', text: '{"passed": true}' },
      ],
    },
    cut,
  );
  assert.equal(carried.content[0]?.text, `All 3 tests passed. ${cutTestRunNote(cut)}`);
  assert.deepEqual(JSON.parse(carried.content[1]?.text ?? ''), { passed: true, previousRunCut: cut });
  const alone = withPreviousCut({ content: [{ type: 'text', text: '{"passed": true}' }] }, cut);
  assert.deepEqual(
    alone.content.map((part) => part.text),
    [cutTestRunNote(cut), answerJson({ passed: true, previousRunCut: cut })],
  );
  assert.deepEqual(
    withoutUidUnder(
      [
        'test/new_test.gd',
        'test/deep/helper.gd',
        'tests/other_test.gd',
        'core/game.gd',
        'suites/one_test.gd',
      ],
      ['res://test', 'res://suites/one_test.gd'],
    ),
    ['res://test/new_test.gd', 'res://test/deep/helper.gd', 'res://suites/one_test.gd'],
  );
  const flagged = withUidsMissing({ content: [{ type: 'text', text: '{"passed": true}' }] }, [
    'res://test/a_test.gd',
  ]);
  assert.deepEqual(JSON.parse(flagged.content[0]?.text ?? ''), {
    passed: true,
    uidsMissing: ['res://test/a_test.gd'],
    uidsNote:
      'This script has no .uid sidecar yet: the engine writes one when it imports the project, and this run had nothing to import, so a check that tracks the sidecars fails on it. project_import refresh_uids writes them.',
  });
  assert.match(
    String(
      get(
        JSON.parse(
          withUidsMissing({ content: [{ type: 'text', text: '{}' }] }, ['res://a.gd', 'res://b.gd'])
            .content[0]?.text ?? '',
        ),
        'uidsNote',
      ),
    ),
    /^These scripts have no \.uid sidecar yet: .* fails on them\./,
  );

  const kept = mkdtempSync(join(tmpdir(), 'gdharness-cut-run-'));
  try {
    assert.equal(takeCutTestRun(kept), null, 'nothing kept in a project no run was cut in');
    keepCutTestRun(kept, cut);
    assert.deepEqual(takeCutTestRun(kept), cut);
    assert.equal(takeCutTestRun(kept), null, 'handed back once');
    mkdirSync(join(kept, '.godot', 'gdharness-reports'), { recursive: true });
    writeFileSync(join(kept, '.godot', 'gdharness-reports', 'cut-run.json'), '{"cutAt": 5, "paths": "x"}');
    assert.equal(takeCutTestRun(kept), null, 'a record of the wrong shape is not handed back');
    assert.equal(existsSync(join(kept, '.godot', 'gdharness-reports', 'cut-run.json')), false, 'and goes');
  } finally {
    rmSync(kept, { recursive: true, force: true });
  }

  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test run progress regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-test-progress-'));
  const server = new ServerProcess({ env: { GODOT_PATH: godotPath, GDHARNESS_HEARTBEAT_MS: '2000' } });
  const answerOf = (response: JsonRpcMessage): { note: string; json: unknown } => {
    const content = contentOf(response) ?? [];
    const json = content.findLast((part) => part.text?.startsWith('{') === true)?.text;
    return {
      note: content[0]?.text ?? '',
      json:
        json === undefined
          ? assert.fail(`no JSON in ${JSON.stringify(content)}`)
          : jsonOf(json, 'project_test'),
    };
  };
  const progressFor = (token: string): { progress: number; message: string }[] =>
    server.notifications
      .filter((message) => message.method === 'notifications/progress')
      .map((message) => (isRecord(message.params) ? message.params : {}))
      .filter((params) => params['progressToken'] === token)
      .map((params) => ({ progress: Number(params['progress']), message: text(params['message']) }));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="TestProgress"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'test'));
    const suite = (name: string, seconds: number, passes: boolean): void => {
      writeFileSync(
        join(projectDir, 'test', `${name}_test.gd`),
        [
          'extends GdUnitTestSuite',
          '',
          '',
          `func test_${passes ? 'holds' : 'fails'}() -> void:`,
          `\tawait get_tree().create_timer(${seconds.toFixed(1)}).timeout`,
          `\tassert_int(1).is_equal(${passes ? 1 : 2})`,
          '',
        ].join('\n'),
      );
    };
    suite('a', 0.1, true);
    suite('b', 2, false);
    suite('c', 120, true);
    const a = 'res://test/a_test.gd';
    const b = 'res://test/b_test.gd';
    const c = 'res://test/c_test.gd';
    await server.initialize('regression-test');

    const asked = await server.request(
      'tools/call',
      {
        name: 'project_test',
        arguments: { projectPath: projectDir, path: [a, b] },
        _meta: { progressToken: 'two' },
      },
      ENGINE_CALL_TIMEOUT_MS * 3,
    );
    assert.equal(get(answerOf(asked).json, 'verdict'), 'failures', JSON.stringify(asked));
    const told = progressFor('two');
    assert.ok(told.length > 0, JSON.stringify(server.notifications));
    for (const [at, each] of told.entries()) {
      assert.ok(
        at === 0 || each.progress > (told[at - 1]?.progress ?? 0),
        `progress only goes up: ${JSON.stringify(told)}`,
      );
    }
    assert.ok(
      told.some((each) => /^(One suite has|2 suites have) finished/.test(each.message)),
      `a finished suite is counted: ${JSON.stringify(told)}`,
    );
    const before = server.notifications.length;
    const timed = answerOf(
      await server.request(
        'tools/call',
        { name: 'project_test', arguments: { projectPath: projectDir, path: [a, c], timeoutMs: 15_000 } },
        ENGINE_CALL_TIMEOUT_MS * 3,
      ),
    );
    assert.deepEqual(
      { finished: get(timed.json, 'suitesFinished'), running: get(timed.json, 'suiteRunning') },
      { finished: [a], running: c },
      timed.note,
    );
    assert.match(
      timed.note,
      /Before it ended, one suite finished, and res:\/\/test\/c_test\.gd was running\. It is under suitesFinished/,
    );
    assert.equal(
      server.notifications.slice(before).filter((message) => message.method === 'notifications/progress')
        .length,
      0,
      'a call with no progress token is sent no progress',
    );

    await aRunCutOffByItsClientKeepsWhatItFinished({ server, projectDir, answerOf, progressFor, a, b, c });
  } finally {
    await server.stop();
    sweep(projectDir);
  }
}

interface TestRunProgressFixture {
  server: ServerProcess;
  projectDir: string;
  answerOf: (response: JsonRpcMessage) => { note: string; json: unknown };
  progressFor: (token: string) => { progress: number; message: string }[];
  a: string;
  b: string;
  c: string;
}

async function aRunCutOffByItsClientKeepsWhatItFinished(fixture: TestRunProgressFixture): Promise<void> {
  const { server, projectDir, answerOf, progressFor, a, b, c } = fixture;
  const id = server.nextRequestId;
  void server
    .request(
      'tools/call',
      {
        name: 'project_test',
        arguments: { projectPath: projectDir, path: [a, b, c] },
        _meta: { progressToken: 'cut' },
      },
      ENGINE_CALL_TIMEOUT_MS * 4,
    )
    .catch(() => {
      // Cancelled, not answered
    });
  const inTheLongOne = (each: { message: string }): boolean =>
    each.message.startsWith('2 suites have finished, 1 with failures, running res://test/c_test.gd');
  for (let waited = 0; waited < 90_000 && progressFor('cut').filter(inTheLongOne).length < 2; waited += 500) {
    await delay(500);
  }
  assert.ok(
    progressFor('cut').filter(inTheLongOne).length >= 2,
    `told again through a suite that takes long, with nothing finishing: ${JSON.stringify(progressFor('cut'))}`,
  );
  server.notify('notifications/cancelled', { requestId: id, reason: 'the caller stopped waiting' });
  const keptAt = join(projectDir, '.godot', 'gdharness-reports', 'cut-run.json');
  for (let waited = 0; waited < 20_000 && !existsSync(keptAt); waited += 250) {
    await delay(250);
  }
  assert.ok(existsSync(keptAt), 'a cancelled run keeps what it finished in the project');
  const next = answerOf(
    await server.request(
      'tools/call',
      { name: 'project_test', arguments: { projectPath: projectDir, path: a } },
      ENGINE_CALL_TIMEOUT_MS * 3,
    ),
  );
  const previous = get(next.json, 'previousRunCut');
  assert.deepEqual(
    {
      paths: get(previous, 'paths'),
      finished: get(previous, 'suitesFinished'),
      failing: get(previous, 'suitesFailing'),
      running: get(previous, 'suiteRunning'),
    },
    {
      paths: [a, b, c],
      finished: [a, b],
      failing: [{ path: b, errors: 0, failures: 1, failed: ['test_fails'] }],
      running: c,
    },
    next.note,
  );
  assert.match(
    next.note,
    /The test run before this one in this project, of res:\/\/test\/a_test\.gd, res:\/\/test\/b_test\.gd, res:\/\/test\/c_test\.gd, was cut off by its client at \S+ after 2 suites had finished, 1 of them with failures, while res:\/\/test\/c_test\.gd was running\. What it finished is under previousRunCut\.$/,
  );
  rmSync(join(projectDir, 'test', 'a_test.gd.uid'), { force: true });
  const after = answerOf(
    await server.request(
      'tools/call',
      { name: 'project_test', arguments: { projectPath: projectDir, path: a } },
      ENGINE_CALL_TIMEOUT_MS * 3,
    ),
  );
  assert.equal(get(after.json, 'verdict'), 'passed', after.note);
  assert.equal(get(after.json, 'previousRunCut'), undefined, 'handed back once');
  assert.equal(get(after.json, 'importedFirst'), undefined, after.note);
  assert.deepEqual(get(after.json, 'uidsMissing'), [a], after.note);
  writeFileSync(join(projectDir, 'test', 'a_test.gd.uid'), 'uid://b1gdharnesstest\n');
  const minted = answerOf(
    await server.request(
      'tools/call',
      { name: 'project_test', arguments: { projectPath: projectDir, path: a } },
      ENGINE_CALL_TIMEOUT_MS * 3,
    ),
  );
  assert.equal(get(minted.json, 'verdict'), 'passed', minted.note);
  assert.equal(get(minted.json, 'uidsMissing'), undefined, `and with the sidecar, nothing: ${minted.note}`);
}
