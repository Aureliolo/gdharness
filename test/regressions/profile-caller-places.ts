import assert from 'node:assert/strict';
import { enclosingFunction } from '../../src/gdscript-functions.js';
import { callersOf } from '../../src/profile-callers.js';
import { profiledFunctions } from '../../src/profile-rows.js';
import { propertyOf, UNNAMED_PREFIX } from '../../src/profile-signatures.js';
import type { ProfileTotals } from '../../src/profile-totals.js';
import { get } from '../support/json.js';
import { answer, totals } from '../support/regression/profile-readings.js';

export const teams = [
  'class_name Lineup',
  'extends Node',
  '',
  'var by_strength := func(a, b): return a < b',
  'var named := "_sorted_by"',
  '',
  '',
  'func _sorted_by(people: Array, key: Callable) -> Array:',
  '\tpeople.sort_custom(func(a, b): return key.call(a) > key.call(b))',
  '\treturn people',
  '',
  '',
  'func _joins_up(people: Array) -> Array:',
  '\tvar ranked := _sorted_by(people, _strength)',
  '\tfor one in ranked:',
  '\t\tvar note := """',
  'func fake():',
  '"""',
  '\t\tvar pick := func pick_one(x):',
  '',
  '\t\t\treturn _sorted_by([x], _strength)',
  '\t\tpick.call(one)',
  '\treturn ranked',
  '',
  '',
  'static func _teams_among(c: Lineup) -> Array: return c._sorted_by([], c._strength)',
  '',
  '',
  'func _strength(_one: Variant) -> int:',
  '\tvar later := _sorted_by  # _sorted_by( in a comment',
  '\treturn 0 if later else 1',
  '',
  '',
  'class Inner:',
  '\tfunc sort(xs: Array) -> void:',
  '\t\txs.sort_custom(func(a, b): return a < b)',
  '',
  '\tvar inner_lambda := func(): pass',
  '',
].join('\n');
assert.deepEqual(
  [9, 14, 21, 26, 36, 4, 38, 99].map((line) => enclosingFunction(teams, line)),
  ['_sorted_by', '_joins_up', '_joins_up', '_teams_among', 'sort', null, null, null],
  'each line in the named function written around it, and none for a line at a class level',
);

export function checksPlacesThatNameAFunction(): void {
  const other = [
    'class_name Other',
    '',
    'func _sorted_by(x: Array) -> Array:',
    '\treturn x',
    '',
    '',
    'func send_out(c: Lineup) -> void:',
    '\tc._sorted_by([], c._strength)',
    '',
    '',
    'func _joins_up() -> void:',
    '\t_sorted_by([])',
    '',
  ].join('\n');
  const teamTotals = totals({
    'res://lineup.gd::9::Lineup._sorted_by': { calls: 716, selfSeconds: 0.9, totalSeconds: 1.8 },
    'res://lineup.gd::9::Lineup.<anonymous lambda>(lambda)': {
      calls: 16000,
      selfSeconds: 0.4,
      totalSeconds: 0.4,
    },
    'res://lineup.gd::14::Lineup._joins_up': { calls: 581, selfSeconds: 0.1, totalSeconds: 1.5 },
    'res://lineup.gd::26::Lineup._teams_among': { calls: 10, selfSeconds: 0.05, totalSeconds: 2 },
    'res://lineup.gd::21::Lineup.pick_one(lambda)': { calls: 581, selfSeconds: 0.02, totalSeconds: 0.5 },
    'res://other.gd::4::Other._sorted_by': { calls: 5, selfSeconds: 0.01, totalSeconds: 0.01 },
  });
  const sourceOf = (script: string): string | null => (script === 'res://lineup.gd' ? teams : null);
  assert.deepEqual(
    profiledFunctions(teamTotals, 10, sourceOf).functions.map((one) => [one.function, one.within]),
    [
      ['Lineup._sorted_by', undefined],
      ['Lineup.<anonymous lambda>(lambda)', '_sorted_by'],
      ['Lineup._joins_up', undefined],
      ['Lineup._teams_among', undefined],
      ['Lineup.pick_one(lambda)', '_joins_up'],
      ['Other._sorted_by', undefined],
    ],
    'the lambda placed in the function it is written in, and nothing added to a named function',
  );
  assert.equal(
    profiledFunctions(teamTotals, 10).functions[1]?.within,
    undefined,
    'and a lambda whose script cannot be read is left as the engine named it',
  );
  const scripts = [
    ['res://lineup.gd', teams],
    ['res://other.gd', other],
  ] as const;
  const found = callersOf(teamTotals, '_sorted_by', scripts);
  assert.deepEqual(
    found.sites.map((one) => [
      one.script,
      one.line,
      one.within,
      one.called,
      one.withinCalls,
      one.withinTotalMs,
    ]),
    [
      ['res://lineup.gd', 26, '_teams_among', true, 10, 2000],
      ['res://lineup.gd', 14, '_joins_up', true, 581, 1500],
      ['res://lineup.gd', 21, '_joins_up', true, 581, 1500],
      ['res://lineup.gd', 30, '_strength', false, undefined, undefined],
      ['res://other.gd', 8, 'send_out', true, undefined, undefined],
      ['res://other.gd', 12, '_joins_up', true, undefined, undefined],
    ],
    'every place in code naming it, by the time of the function each is in; not its declarations, the string or the comment',
  );
  assert.deepEqual(
    [found.target.map((one) => one.function), found.omitted],
    [['Lineup._sorted_by', 'Other._sorted_by'], 0],
    "the rows of every function by that name, since a bare name does not say which class's",
  );
  assert.deepEqual(
    callersOf(teamTotals, 'Lineup._sorted_by', scripts).target.map((one) => one.function),
    ['Lineup._sorted_by'],
    "and Class.name picks out the one class's",
  );
  const manyCalls = [
    'func many() -> void:',
    ...Array.from({ length: 41 }, () => '\t_sorted_by([], _strength)'),
  ].join('\n');
  const capped = callersOf(teamTotals, '_sorted_by', [['res://many.gd', manyCalls]]);
  assert.deepEqual(
    [capped.sites.length, capped.omitted, capped.sites.at(-1)?.line],
    [40, 1, 41],
    'forty places and the count of the rest',
  );

  const withCallers = (name: string, from: readonly (readonly [string, string])[]): string =>
    String(get(answer({ totals: teamTotals, callersOf: { name, scripts: () => from } }), 'callers', 'note'));
  assert.match(withCallers('_sorted_by', scripts), /^Found by name in the project's scripts/);
  assert.match(withCallers('_sorted_by', []), /^No script in the project names _sorted_by in code/);
  assert.match(
    withCallers('_strength', scripts),
    /The profile counts no call of _strength, so none of these places ran it while the profiler was on: withinCalls says the function a place is in ran, not that the line did\.$/,
  );
  const noted = (shaped: Partial<ProfileTotals>): string =>
    String(
      get(
        answer({
          totals: { ...teamTotals, ...shaped },
          callersOf: { name: '_strength', scripts: () => scripts },
        }),
        'callers',
        'note',
      ),
    );
  assert.match(
    noted({ complete: false, frameFunctions: 64, cappedFrames: 2 }),
    /The profile counts no call of _strength: either none of these places ran it while the profiler was on: withinCalls says the function a place is in ran, not that the line did, or its calls took too little time to be among the 64 functions a frame carried\.$/,
  );
  assert.match(
    noted({ frameFunctions: 64, totalCapped: true }),
    /, or its calls took too little time to be among the 64 functions the engine's totals carried\.$/,
  );
  assert.match(
    noted({ frameFunctions: 64, totalCapped: false, cappedFrames: 2 }),
    /, so none of these places ran it/,
    "the engine's totals stand in for the frames once they arrive, so only their cap counts",
  );
  const withUnnamed = (count: number): string =>
    noted({
      functions: {
        ...teamTotals.functions,
        ...Object.fromEntries(
          Array.from({ length: count }, (_, index) => [
            `${UNNAMED_PREFIX}${index + 1}`,
            { calls: 3, selfSeconds: 0.001, totalSeconds: 0.001 },
          ]),
        ),
      },
    });
  assert.match(withUnnamed(1), /, or it is the function whose name never arrived\.$/);
  assert.match(withUnnamed(3), /, or it is one of the 3 functions whose name never arrived\.$/);
  assert.match(
    noted({
      complete: false,
      frameFunctions: 64,
      cappedFrames: 1,
      functions: {
        ...teamTotals.functions,
        [`${UNNAMED_PREFIX}9`]: { calls: 1, selfSeconds: 0, totalSeconds: 0 },
      },
    }),
    /the line did, or its calls took too little time to be among the 64 functions a frame carried, or it is the function whose name never arrived\.$/,
  );

  assert.deepEqual(
    [
      '@tempo_getter',
      'Metronome.@tempo_setter',
      'Span.@drains_and_floods_getter',
      'tempo',
      'Clock.@tempo',
      'getter',
    ].map(propertyOf),
    ['tempo', 'tempo', 'drains_and_floods', null, null, null],
  );
}
