import assert from 'node:assert/strict';
import { foldedRepeats, forAnswer, GameLog } from '../../src/game-log.js';
import { exportAnswer } from '../../src/server/export.js';
import { asArray, get } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';

export function testEngineEntriesFoldAndScriptErrorsAreKnown(): void {
  const log = new GameLog();
  log.append(
    'transcript',
    [
      'SCRIPT ERROR: Stack overflow. Check for infinite recursion in your script.',
      '   at: depth (res://tests/overflow_test.gd:5)',
      ...Array.from({ length: 4 }, () =>
        [
          'ERROR: Stack underflow! (Engine Bug)',
          '   at: exit_function (modules/gdscript/gdscript.h:529)',
        ].join('\n'),
      ),
      'ERROR: Stack underflow! (Engine Bug)',
      '   at: exit_function (modules/gdscript/gdscript.h:530)',
      'ERROR: an error the case means to print',
      '   at: push_error (core/variant/variant_utility.cpp:1023)',
      'USER ERROR: an error from an older engine',
      'WARNING: a warning',
      'SCRIPT ERROR: Stack overflow. Check for infinite recursion in your script.',
      '   at: depth (res://tests/overflow_test.gd:5)',
      '',
    ].join('\n'),
  );
  log.finish();

  const byScript = log.all.filter((entry) => log.raisedByScript(entry)).map((entry) => entry.index);
  assert.deepEqual(byScript, [0, 9], 'the two SCRIPT ERROR entries and nothing else');

  const folded = foldedRepeats(log.all);
  assert.deepEqual(
    folded.map((entry) => [entry.index, entry.text, entry.times]),
    [
      [0, 'Stack overflow. Check for infinite recursion in your script.', 2],
      [1, 'Stack underflow! (Engine Bug)', 4],
      [5, 'Stack underflow! (Engine Bug)', undefined],
      [6, 'an error the case means to print', undefined],
      [7, 'an error from an older engine', undefined],
      [8, 'a warning', undefined],
    ],
    `one entry per distinct one, at its first index, counted when repeated: ${JSON.stringify(folded)}`,
  );
  assert.deepEqual(folded[1]?.detail, ['at: exit_function (modules/gdscript/gdscript.h:529)']);
  assert.equal('detail' in (folded[5] ?? {}), false, 'an entry with no detail carries none');
  assert.equal(log.count('error'), 9, 'the count is of every entry, folded or not');

  const deep = new GameLog();
  deep.append(
    'transcript',
    [
      'SCRIPT ERROR: Stack overflow. Check for infinite recursion in your script.',
      '   at: depth (res://overflow_test.gd:4)',
      '   GDScript backtrace (most recent call first):',
      ...Array.from({ length: 1014 }, (_, frame) => `       [${frame}] depth (res://overflow_test.gd:5)`),
      '       [1014] test_runs_away (res://overflow_test.gd:9)',
      '       [1015] test_runs_away (res://overflow_test.gd:9)',
      '       [1016] depth (res://overflow_test.gd:5)',
      '',
    ].join('\n'),
  );
  deep.finish();
  assert.deepEqual(forAnswer(deep.all)[0]?.detail, [
    'at: depth (res://overflow_test.gd:4)',
    'GDScript backtrace (most recent call first):',
    '[0-1013] depth (res://overflow_test.gd:5)',
    '[1014-1015] test_runs_away (res://overflow_test.gd:9)',
    '[1016] depth (res://overflow_test.gd:5)',
  ]);

  const cycle = [
    'step_one',
    'step_two',
    'step_three',
    'step_four',
    'step_five',
    'step_six',
    'step_seven',
    'step_eight',
  ];
  const mutual = new GameLog();
  mutual.append(
    'transcript',
    [
      'SCRIPT ERROR: Stack overflow. Check for infinite recursion in your script.',
      '   GDScript backtrace (most recent call first):',
      '       [0] deepest (res://core/a.gd:1)',
      ...Array.from(
        { length: 8 * 125 + 3 },
        (_, at) => `       [${at + 1}] ${cycle[at % 8] ?? ''} (res://core/x.gd:${at % 8})`,
      ),
      '       [1004] test_steps (res://tests/steps_test.gd:30)',
      '',
    ].join('\n'),
  );
  mutual.finish();
  assert.deepEqual(forAnswer(mutual.all)[0]?.detail, [
    'GDScript backtrace (most recent call first):',
    '[0] deepest (res://core/a.gd:1)',
    '[1-1000] these 8 frames, 125 times over:',
    ...cycle.map((name, at) => `  ${name} (res://core/x.gd:${at})`),
    '[1001] step_one (res://core/x.gd:0)',
    '[1002] step_two (res://core/x.gd:1)',
    '[1003] step_three (res://core/x.gd:2)',
    '[1004] test_steps (res://tests/steps_test.gd:30)',
  ]);
  const doubled = new GameLog();
  doubled.append(
    'transcript',
    [
      'SCRIPT ERROR: Stack overflow. Check for infinite recursion in your script.',
      ...Array.from(
        { length: 30 },
        (_, at) => `   [${at}] ${['x (a:1)', 'x (a:1)', 'y (a:2)'][at % 3] ?? ''}`,
      ),
      '',
    ].join('\n'),
  );
  doubled.finish();
  assert.deepEqual(forAnswer(doubled.all)[0]?.detail, [
    '[0-29] these 3 frames, 10 times over:',
    '  x (a:1)',
    '  x (a:1)',
    '  y (a:2)',
  ]);

  const piped = new GameLog();
  piped.append('stderr', 'ERROR: Stack underflow! (Engine Bug)\n');
  piped.append('stdout', '  res://tests/overflow_test.gd > test_runs_away PASSED 87ms\n');
  piped.append('stderr', '   at: exit_function (modules/gdscript/gdscript.h:529)\n');
  piped.finish();
  assert.deepEqual(
    piped.all.map((entry) => [entry.source, entry.severity, entry.text, entry.detail]),
    [
      [
        'stderr',
        'error',
        'Stack underflow! (Engine Bug)',
        ['at: exit_function (modules/gdscript/gdscript.h:529)'],
      ],
      ['stdout', 'info', '  res://tests/overflow_test.gd > test_runs_away PASSED 87ms', []],
    ],
    JSON.stringify(piped.all),
  );

  const multiline = new GameLog();
  for (const said of [
    'ERROR: Cannot export project with preset "Penguin" due to configuration errors:',
    'No export template found at the expected path:',
    'C:/templates/4.7.2.stable/linux_debug.x86_64',
    '',
    '   at: _fs_changed (editor/editor_node.cpp:1401)',
    'a print after it',
    'ERROR: Project export for preset "Penguin" failed.',
    'a print after a message that announced nothing more',
  ]) {
    multiline.append('stderr', `${said}\n`);
  }
  multiline.append('stdout', 'WARNING: printed by the game:\n');
  multiline.append('stdout', 'the game goes on\n');
  multiline.finish();
  assert.deepEqual(
    multiline.all.map((entry) => [entry.source, entry.severity, entry.text, entry.detail]),
    [
      [
        'stderr',
        'error',
        'Cannot export project with preset "Penguin" due to configuration errors:',
        [
          'No export template found at the expected path:',
          'C:/templates/4.7.2.stable/linux_debug.x86_64',
          'at: _fs_changed (editor/editor_node.cpp:1401)',
        ],
      ],
      ['stderr', 'info', 'a print after it', []],
      ['stderr', 'error', 'Project export for preset "Penguin" failed.', []],
      ['stderr', 'info', 'a print after a message that announced nothing more', []],
      ['stdout', 'warning', 'printed by the game:', []],
      ['stdout', 'info', 'the game goes on', []],
    ],
    JSON.stringify(multiline.all),
  );

  const busy = new GameLog();
  busy.append(
    'transcript',
    [
      'WARNING: the first thing printed',
      'WARNING: the second thing printed',
      ...Array.from({ length: 300 }, () => 'WARNING: a per-frame warning'),
      'WARNING: the last thing printed',
      '',
    ].join('\n'),
  );
  busy.finish();
  const newest = busy.selectFolded({ severity: 'warning', sinceLastCall: false, limit: 3 });
  assert.deepEqual(
    newest.entries.map((entry) => [entry.text, entry.times]),
    [
      ['the second thing printed', undefined],
      ['a per-frame warning', 300],
      ['the last thing printed', undefined],
    ],
    JSON.stringify(newest),
  );
  assert.equal(newest.omitted, 1, 'one distinct entry left out, not three hundred');
  const exported = parseTextContent({
    result: exportAnswer(
      { log: busy, exitCode: 0, exitSignal: null, failure: null },
      { preset: 'Linux', outputPath: 'builds/game.x86_64', debug: false },
      null,
      5,
    ),
  });
  assert.deepEqual(
    asArray(get(exported, 'entries')).map((entry) => [get(entry, 'text'), get(entry, 'times')]),
    [
      ['the first thing printed', undefined],
      ['the second thing printed', undefined],
      ['a per-frame warning', 300],
      ['the last thing printed', undefined],
    ],
    `an export's answer folds them too: ${JSON.stringify(exported)}`,
  );
  assert.equal(get(exported, 'warnings'), 303, 'and counts every one');
}
