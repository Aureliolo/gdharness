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
import type { CutTestRun } from '../../src/cut-test-run.js';
import { cutTestRunNote, keepCutTestRun, takeCutTestRun } from '../../src/cut-test-run.js';
import type { LogEntry } from '../../src/game-log.js';
import type { ScriptError } from '../../src/junit.js';
import { SAVES_NOT_MOVED_NOTE, savesStayPut } from '../../src/launch.js';
import type { CheckScript } from '../../src/script-origins.js';
import { originsOf, withoutListed } from '../../src/script-origins.js';
import { scriptsToDiagnose } from '../../src/server/script-diagnostics.js';
import { finishedBeforeTheEnd, foldedScriptErrors, scriptErrorsNote } from '../../src/server/test-answer.js';
import {
  aboveTheRunner,
  testPathsIn,
  withoutUidUnder,
  withPreviousCut,
  withUidsMissing,
} from '../../src/server/test-run.js';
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

/**
 * project_test against a real gdUnit4: a suite with a pass, a failure and a skip, read back as
 * cases rather than a console. The failing case has to be named with what the assertion said,
 * a project without the runner has to be refused, and nothing of the run may be left behind.
 */
export async function testGdUnitRunner(): Promise<void> {
  // The trimmed backtrace's last line, rendered for one frame and for several, since a real run
  // below leaves the runner's usual twenty and never one.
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

  // The rebuild's answer as a test run gives it, on the branches a first run does not reach: a
  // changed list, addons with nothing but their own classes, and a rebuild naming no addon at all.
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

  // The sentence for a run stopped at discovery, on the branches the real run below does not
  // reach: one script with one error, and one script holding two.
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

  // The shape game-b's tier met: one unused parameter, with warnings treated as errors, and four
  // scripts that failed only for depending on it, sorted by path so the cause fell third.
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
  // The answer beside that sentence: each error of a script's own in full, and the scripts that
  // failed only through a dependency by path, once each. game-b's tier answered nineteen copies
  // of the depended line, about ten kilobytes, under a first line that had counted them.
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

  // #908: a parse error in a class_name script reaches the run as every script using the class
  // failing to resolve it, and gdUnit4 never names the script declaring it. The engine's check of
  // each declaring script is handed in, so the chain, a cycle and a check that found nothing are
  // all walked without starting one.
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

  // #912: the errors a script has only because a class did not resolve. The engine reads the class
  // as Variant, so each member used on it is not present on the inferred type, at that line and at
  // any line using a variable typed with it, and that variable's type fails to parse the class.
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
  // Each check is an engine start, so a run that failed on many broken classes at once is not
  // made to wait on one for each of them.
  checked.length = 0;
  const many = Array.from({ length: 9 }, (_, at) => `Broken${at}`);
  await originsOf(
    many.map((name, at) => unresolved(`res://core/user${at}.gd`, 2, name)),
    new Map(many.map((name, at) => [name, `res://core/broken${at}.gd`])),
    engineSays({}),
  );
  assert.equal(checked.length, 8);

  // #900: the entries beside a run stopped at discovery hold what scriptErrors does not. Each
  // listed error was printed twice more, once by the engine with a backtrace and once in gdUnit4's
  // list, and each dependent added a load failure: nineteen of them ran an answer past 15 kB.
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

  // The paths a run is given, which the engine half below runs: one or a list, each held inside
  // the project, overlaps dropped, and anything that is not a path refused by where it sits.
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
    // A suite whose failures are only failures, with no error beside them, because that is the
    // shape gdUnit4 summarises as passed while reporting them. Measured on 4.7.2 with gdUnit4
    // v6.2.1, in a project built for the purpose:
    //
    //   Statistics: 7 test cases | 0 errors | 3 failures | 0 flaky | 0 skipped | 0 orphans | PASSED
    //
    // The counts on that line are right and the word at the end is not, so a verdict read off it
    // is wrong in the direction that matters. Nothing here reads it: the verdict comes from the
    // statuses in the JUnit report and the exit code, which was 100. This suite is here so that a
    // future reader of that console line is caught by a test rather than by a green tier.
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

        // A report from another run of this project, which is what a second project_test is.
        // Numbered above anything this run will write, because the reading takes the highest it
        // finds: while the directory was one path per project, this was read as this run's own
        // answer and then deleted along with the rest. The counts below are the other half of
        // the check, since reading this one instead would make them 99.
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
        // The first run after gdUnit4 was copied in, so the rebuild before it added every class
        // gdUnit4 declares, its runner among them, which is what made the runner resolvable:
        // counted, against what is on disk, while the project's own is named.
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
        // Whether the run's saves were moved is said on the platform where they were not, and
        // left unsaid where they were: both halves from the same function the engine probe holds
        // its expectation against, so the three cannot disagree.
        assert.equal(
          get(run, 'savesNote'),
          savesStayPut() ? SAVES_NOT_MOVED_NOTE : undefined,
          `${process.platform}: the answer says whether its saves were moved: ${text(get(run, 'savesNote'))}`,
        );

        // By name rather than by position: two suites fail here, and which of them gdUnit4 runs
        // first is not something this fixture is about.
        const failed = asArray(get(run, 'failed')).find(
          (entry) => get(entry, 'name') === 'test_two_and_two_is_not_five',
        );
        assert.ok(failed !== undefined, JSON.stringify(get(run, 'failed'), null, 2));
        assert.equal(get(failed, 'path'), 'res://test/sums_test.gd');
        assert.match(text(get(failed, 'message')), /sums_test\.gd:9/);
        assert.match(text(get(failed, 'detail')), /Expecting:\s+5\s+but was\s+4/);
        // The suite whose own summary line calls itself passed is reported failed, because the
        // verdict is read from the statuses rather than from that word.
        assert.ok(
          asArray(get(run, 'failed')).some(
            (entry) => get(entry, 'path') === 'res://test/summary_lies_test.gd',
          ),
          JSON.stringify(get(run, 'failed'), null, 2),
        );
        // The suite that passed everything is counted, not listed: a tier of them is otherwise
        // most of the answer.
        const named = asArray(get(run, 'suites'))
          .map((suite) => text(get(suite, 'name')))
          .toSorted();
        assert.deepEqual(named, ['summary_lies_test', 'sums_test'], JSON.stringify(named));
        assert.equal(get(run, 'suitesPassed'), 1);
        // And an engine message keeps the frames above gdUnit4 and says how many it left inside.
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
        // This run's report is cleaned up and the other run's is still there. Asserted as the
        // whole listing, because the way this read before was that the shared directory had gone
        // altogether, which was true only because a run took every other run's reports with it.
        assert.deepEqual(
          readdirSync(join(projectDir, '.godot', 'gdharness-reports')),
          ['report_999'],
          'the report this run wrote is cleaned up, and nothing else is',
        );
        // With the other run's report gone, the next run takes the shared directory down with its
        // own: a project that has been tested is left as it was found, and an empty directory of
        // ours in somebody's .godot is a leftover however small.
        rmSync(elsewhere, { recursive: true, force: true });

        const only: unknown = JSON.parse(
          await call(
            'project_test',
            {
              projectPath: projectDir,
              ignore: [
                'sums_test:test_two_and_two_is_not_five',
                // Its error is declared nowhere, which fails a run as the gate fails it.
                'sums_test:test_the_game_said_something',
                'summary_lies_test:test_the_summary_says_passed',
                'summary_lies_test:test_and_says_it_again',
                // A case skipped with do_skip fails a run that does not ignore it.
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

        /** Nothing ran, two ways, and a run that stopped early. */
        const nothingRanAndStoppedEarly = async (): Promise<void> => {
          // Nothing ran, two ways: every suite ignored, and a suite with no cases in it. Measured with the
          // pinned gdUnit4 on 4.7.2, an ignored run writes no report, so it reaches the no-report answer.
          // One with a report of no cases is refused as passed by the same rule should a runner write it.
          // A suite with no cases named on its own is refused before an engine starts.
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
          // A before() that failed: gdUnit4 counts it on the suite and on no case, so it was answered as
          // no failure and a passed suite beside exit 100. And a runtime error inside a case, which
          // gdUnit4 does report as that case's error, held so it stays so.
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
          // #800: a case failing two assertions, in a suite with no hooks. gdUnit4 counts each failed
          // assertion on the suite, and the second was answered as a failed before().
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
          // #1000: a case that fails an assertion and then hits a runtime error. gdUnit4 writes the
          // error ahead of the failure, and the answer was the error alone with no failure counted.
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
          // The same failing suite, run again and again. Reported downstream on 1.1.22 as a hook count
          // that changed between runs of one suite, which would be an earlier run's report being read
          // as well as #800's arithmetic. The answer has to be this run's alone, and the same each time.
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
          // Orphans left early in a run that prints a great deal after: counted off what was printed,
          // they were lost with everything before the newest two hundred lines.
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
          // Three hundred lines printed and printed not asked for: none of them comes back.
          assert.equal(get(long, 'printed'), undefined, 'a run says nothing of what it printed unless asked');
          assert.deepEqual(
            asArray(get(long, 'warnings') ?? []).map((warning) => get(warning, 'path')),
            ['res://test/long/a_leaves_test.gd'],
            JSON.stringify(long, null, 2),
          );
          // gdUnit4's orphans are the nodes outside the tree, and the warning once called them the
          // ones still in it. The case that left them is named however much was printed after it.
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
        /** The first failing case ends a suite unless told otherwise, a path with nothing at it, and a named set of suites. */
        const pathsAndNamedSets = async (): Promise<void> => {
          // Nothing stopped early in the runs above, and the answer says so by leaving the field
          // out. Asserted here so the presence of it below means something.
          assert.equal(get(run, 'notRun'), undefined, JSON.stringify(run, null, 2));

          // gdUnit4 stops a suite at its first failing case unless it is told not to, and gdharness
          // asks it not to unless `failFast` says otherwise. The counts are then of what ran, which
          // an answer that reported the suite's own `tests` attribute contradicted: the totals said
          // two ran while the suite beside them said nine tests and one failure, which reads as
          // eight passes that never happened.
          const stopped: unknown = JSON.parse(
            await call(
              'project_test',
              { projectPath: projectDir, failFast: true },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
          );
          assert.equal(get(stopped, 'passed'), false, JSON.stringify(stopped, null, 2));
          // Read before it is a number, so a run that omitted the field fails saying that rather
          // than failing inside asNumber about a type.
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
          // The cases a failure stopped are counted under notRun, and not named as cases gdUnit4
          // left out of a suite that passed.
          assert.equal(get(stopped, 'testsNotRun'), undefined, JSON.stringify(stopped, null, 2));
          // Every suite's own numbers count what ran, so the totals and the suites agree.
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

          // A path with nothing at it. gdUnit4 finds nothing, exits 0 and says why, so a verdict
          // read off the exit code called this a pass: the one word a skimming reader must never
          // be handed for a tier that never ran. Met in a project whose suites live in `tests`
          // while the default here is `test`, which is one letter and a whole false green.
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

          // #875: a named set of suites in one run. Two of the three, as a list: both counted, each
          // failure on its own suite, and the third not run.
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
          // A suite named twice, and inside a directory also named, runs once: the whole directory's
          // count, as the first run here had it.
          const overlapping: unknown = JSON.parse(
            await call(
              'project_test',
              { projectPath: projectDir, path: ['test/sums_test.gd', 'test', 'res://test/sums_test.gd'] },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
          );
          assert.equal(get(overlapping, 'tests'), get(run, 'tests'), JSON.stringify(overlapping, null, 2));
          // #898: entries not there among one that is. The one that is runs, the others are named,
          // and a run of fewer paths than were asked for is not a pass even when all of it passed.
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
          // Every entry not there: nothing to run, refused before anything runs, and each named.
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
        /** A passing suite's numbers, which come back through printed. */
        const aPassingSuitesPrintedLines = async (): Promise<void> => {
          // A probe measuring something has no need to fail an assertion for its numbers.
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
        /** Directories where suites do not load, and scripts with errors of their own. */
        const suitesThatDoNotLoad = async (): Promise<void> => {
          // A directory where two suites do not load and one does. gdUnit4 stops at discovery and
          // runs none of them, the good one included, which "script errors" alone did not say.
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
          // The entries beside them hold what the run printed apart from those errors, which the
          // engine printed once with gdUnit4's frames under each and gdUnit4 listed again.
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
          // A run stopped before any suite still rebuilt the class list first, and what the rebuild
          // found is what a caller reads when a class did not resolve. gdUnit4's classes are listed.
          assert.ok(
            Number(get(brokenAnswer, 'classes', 'classes')) > 0,
            `classes holds the rebuild: ${broken}`,
          );

          // #900: a script with an error of its own and a suite that fails only for depending on it.
          // The engine says the same line for each such script, and the answer gives them by path.
          // game-b's shape: the script parses and fails to compile, on an unused parameter with
          // that warning raised to an error. One that does not parse is a different line, "Could not
          // resolve class", which the engine gives each suite as an error of its own.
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

          // #908: game-b's shape, a colon missing from a static function in a class_name script.
          // Every script using the class fails to resolve it and the engine prints nothing naming
          // the script itself, so its path and line come from the engine's check of it. The engine
          // places the error on the line after the missing colon, the first it could not parse.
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
          // #912: with unsafe access raised to an error, as game-b's project has it, the class read
          // as Variant gives this script errors that come only from the fault.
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
          // #911: one number for one run, in the head and in the verdict beside it.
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
          // What the answer carries beside them: what the run printed, without the errors listed
          // above it a second and third time.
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

/**
 * Suites named in another case are one suite where the file system ignores case, and two where it
 * does not. A null entry is called null, not an object.
 */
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

/**
 * #915: a test run says how far it has got, and keeps what it finished when it is cut off.
 *
 * game-b's tier of 110 suites ran past thirty minutes, Claude Code ended the call for sending
 * nothing in that time, and every finished suite went with it. A client asking for progress is
 * told as each suite finishes and at least once a heartbeat through a long one, a client that
 * did not ask is told nothing, a run its own timeout ends answers with what it finished, and a run
 * its client cancels leaves that in the project for the next run there to hand back once.
 */
export async function testATestRunSaysHowFarItHasGot(): Promise<void> {
  // The sentences, for each count, without an engine.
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
  // A passing run answers in JSON alone, so the sentence goes ahead of it rather than onto it.
  const alone = withPreviousCut({ content: [{ type: 'text', text: '{"passed": true}' }] }, cut);
  assert.deepEqual(
    alone.content.map((part) => part.text),
    [cutTestRunNote(cut), answerJson({ passed: true, previousRunCut: cut })],
  );
  // The scripts a run covered that have no .uid sidecar yet, which a gate tracking them fails on:
  // a suite named, anything in a directory named, and nothing outside them or merely sharing a prefix.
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
    // b's two seconds are what give the progress ticker, once a second, a finished suite to report
    // before the run ends. a's guard nothing, so it is over at once.
    suite('a', 0.1, true);
    suite('b', 2, false);
    suite('c', 120, true);
    const a = 'res://test/a_test.gd';
    const b = 'res://test/b_test.gd';
    const c = 'res://test/c_test.gd';
    await server.initialize('regression-test');

    // Asked for: told as each suite finishes, with a number that only goes up.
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
    assert.ok(told.length >= 1, JSON.stringify(server.notifications));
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
    // Its own timeout: the answer says what had finished and what was running. Asked with no
    // progress token, over a run that finishes a suite and runs past a heartbeat, so it is told
    // nothing where it would have been told twice.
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

/** What the test run progress case hands the stretch after the first two runs. */
interface TestRunProgressFixture {
  server: ServerProcess;
  projectDir: string;
  answerOf: (response: JsonRpcMessage) => { note: string; json: unknown };
  progressFor: (token: string) => { progress: number; message: string }[];
  a: string;
  b: string;
  c: string;
}

/** A run cut off by its client is told through the long suite, its finish is kept, and the next run carries it and the missing sidecar. */
async function aRunCutOffByItsClientKeepsWhatItFinished(fixture: TestRunProgressFixture): Promise<void> {
  const { server, projectDir, answerOf, progressFor, a, b, c } = fixture;
  // Cut off by its client: told through the long suite, and what it finished kept for the next run.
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
      // A cancelled call is not answered. The next call is where its leftovers come back.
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
  // A suite written since the last import, so it has no .uid sidecar, which a gate that tracks them
  // fails on later. The runs above imported gdUnit4's icons first and gave every suite one then.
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
  // Nothing was behind, so nothing was imported: the run names it, and stops once the sidecar is
  // there.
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
