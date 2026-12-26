import assert from 'node:assert/strict';
import { withAddonClassesCounted } from '../../../src/addon-counts.js';
import type { LogEntry } from '../../../src/game-log.js';
import type { ScriptError } from '../../../src/gdunit-console.js';
import { type CheckScript, originsOf, withoutListed } from '../../../src/script-origins.js';
import { aboveTheRunner } from '../../../src/server/test-engine.js';
import { foldedScriptErrors, scriptErrorsNote } from '../../../src/server/test-script-errors.js';

const fault = (line: number, message: string): { path: string; line: number; message: string } => ({
  path: 'res://test/a_test.gd',
  line,
  message,
});

const dependedOn = (path: string): { path: string; line: null; message: string } => ({
  path,
  line: null,
  message: 'Compile Error: Failed to compile depended scripts.',
});

const unresolved = (path: string, line: number, name: string): ScriptError => ({
  path,
  line,
  message: `Parse Error: Could not resolve class "${name}", because of a parser error.`,
});

export function checkRunnerFramesAndAddonCounts(): void {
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
}

export function checkScriptErrorNotes(): void {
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
}

export async function checkScriptOrigins(): Promise<void> {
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
}

export function checkListedErrorsLeftOut(): void {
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
}
