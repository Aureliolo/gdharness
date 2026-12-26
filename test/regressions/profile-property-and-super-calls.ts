import assert from 'node:assert/strict';
import { callSitesOf } from '../../src/gdscript-calls.js';
import { callersOf } from '../../src/profile-callers.js';
import { profiledFunctions } from '../../src/profile-rows.js';
import type { ProfileTotals } from '../../src/profile-totals.js';
import { get } from '../support/json.js';
import { answer, totals } from '../support/regression/profile-readings.js';

export function checksPropertiesAndSuperCalls(): void {
  const clock = [
    'class_name Metronome',
    '',
    'var tempo: int = 1:',
    '\tget:',
    '\t\treturn tempo',
    '\tset(value):',
    '\t\ttempo = value',
    '',
    '',
    'func beat() -> int:',
    '\ttempo += 1',
    '\treturn tempo',
    '',
  ].join('\n');
  const stage = [
    'func open(clock: Metronome) -> void:',
    '\tclock.tempo = 3',
    '\tprint(clock.tempo == 3)',
    '',
  ].join('\n');
  const clocked = totals({
    'res://addons/gdharness_runtime/runtime_autoload.gd::310::_profiler_probe': {
      calls: 10_000,
      selfSeconds: 0.02,
      totalSeconds: 0.02,
    },
    'res://clock.gd::5::Metronome.@tempo_getter': { calls: 40, selfSeconds: 0.001, totalSeconds: 0.001 },
    'res://clock.gd::7::Metronome.@tempo_setter': { calls: 40_000, selfSeconds: 0.1, totalSeconds: 0.1 },
    'res://clock.gd::11::Metronome.beat': { calls: 40, selfSeconds: 0.2, totalSeconds: 0.3 },
  });
  assert.deepEqual(
    profiledFunctions(clocked, 10).functions.map((one) => [one.function, one.property, one.overheadMs]),
    [
      ['Metronome.beat', undefined, undefined],
      ['Metronome.@tempo_setter', 'tempo', 80],
      ['Metronome.@tempo_getter', 'tempo', undefined],
    ],
    'each block carries its property, and the setter is mostly the profiler',
  );
  const scriptsOfTheClock: [string, string][] = [
    ['res://clock.gd', clock],
    ['res://stage.gd', stage],
  ];
  for (const asked of ['Metronome.@tempo_getter', 'Metronome.tempo', '@tempo_setter', 'tempo']) {
    const ofTheClock = callersOf(clocked, asked, scriptsOfTheClock);
    assert.deepEqual(
      [
        ofTheClock.property,
        ofTheClock.target.map((one) => [one.function, one.overheadMs]),
        ofTheClock.sites.map((one) => [
          one.script,
          one.line,
          one.within,
          one.access,
          one.called,
          one.withinCalls,
        ]),
      ],
      [
        true,
        [
          ['Metronome.@tempo_setter', 80],
          ['Metronome.@tempo_getter', undefined],
        ],
        [
          ['res://clock.gd', 11, 'beat', 'write', undefined, 40],
          ['res://clock.gd', 12, 'beat', 'read', undefined, 40],
          ['res://stage.gd', 2, 'open', 'write', undefined, undefined],
          ['res://stage.gd', 3, 'open', 'read', undefined, undefined],
        ],
      ],
      `asked as ${asked}`,
    );
  }
  assert.deepEqual(
    callersOf(clocked, 'Other.tempo', scriptsOfTheClock).target,
    [],
    "another class's property of that name is not this one",
  );
  const assigned = [
    'var level: int = 0:',
    '\tset(value):',
    '\t\tlevel = value',
    '\t\ttwin.level = value',
    'var twin: Node',
    '',
    '',
    'func shift() -> void:',
    ...['=', '+=', '-=', '*=', '/=', '%=', '**=', '<<=', '>>=', '&=', '|=', '^='].map(
      (op) => `\tlevel ${op} 2`,
    ),
    '\tprint(level == 2, level != 2, level <= 2, level >= 2)',
    '',
  ].join('\n');
  assert.deepEqual(
    callSitesOf(assigned, 'level', true).map((one) => [one.line, one.access]),
    [
      [4, 'write'],
      ...Array.from({ length: 12 }, (_, index) => [index + 9, 'write']),
      [21, 'read'],
      [21, 'read'],
      [21, 'read'],
      [21, 'read'],
    ],
  );
  assert.deepEqual(
    callSitesOf('func a() -> void:\n\tb()\n\tvar c := b\n\n\nfunc b() -> void:\n\tpass\n', 'b').map((one) => [
      one.line,
      one.called,
      one.access,
    ]),
    [
      [2, true, undefined],
      [3, false, undefined],
    ],
  );
  const noteFor = (name: string): string =>
    String(
      get(
        answer({ totals: clocked, callersOf: { name, scripts: () => scriptsOfTheClock } }),
        'callers',
        'note',
      ),
    );
  assert.match(
    noteFor('Metronome.tempo'),
    / It is a property, so each place says whether it writes it \(access write\), which runs its set block, or reads it \(access read\), which runs its get block: .* so those lines are not listed\.$/,
  );
  assert.doesNotMatch(noteFor('beat'), /It is a property/, 'a function is not said to be one');

  const overrides = [
    'class_name Run',
    'extends Stowed',
    '',
    '',
    'func _begin_match(a: int) -> int:',
    '\tvar got := super(a)',
    '\treturn got',
    '',
    '',
    'func _begin_other() -> void:',
    '\tsuper._begin_match(1)',
    '',
    '',
    'func one_line() -> int: return super.one_line() + 1',
    '',
    '',
    'func only_said() -> void:',
    '\tprint("super(a) in a string")  # super(a) in a comment',
    '',
    '',
    'func in_a_lambda() -> void:',
    '\tvar later := func(): return super.in_a_lambda()',
    '\tlater.call()',
    '',
    '',
    'func in_a_long_lambda() -> void:',
    '\tvar later := func():',
    '\t\tsuper.in_a_long_lambda()',
    '\tlater.call()',
    '',
    '',
    'func _supervise() -> void:',
    '\tsupervisor.super_x(my_super(1))',
    '',
  ].join('\n');
  const overrideRows = (lines: readonly (readonly [number, string])[]): ProfileTotals =>
    totals(
      Object.fromEntries(
        lines.map(([line, name], at) => [
          `res://overrides.gd::${line}::Run.${name}`,
          { calls: 1, selfSeconds: 0.1 * (lines.length - at), totalSeconds: 1 },
        ]),
      ),
    );
  const overridden = overrideRows([
    [6, '_begin_match'],
    [11, '_begin_other'],
    [14, 'one_line'],
    [18, 'only_said'],
    [22, 'in_a_lambda'],
    [22, '<anonymous lambda>(lambda)'],
    [27, 'in_a_long_lambda'],
    [28, '<anonymous lambda>(lambda)'],
    [33, '_supervise'],
  ]);
  const overrideSource = (script: string): string | null =>
    script === 'res://overrides.gd' ? overrides : null;
  assert.deepEqual(
    profiledFunctions(overridden, 20, overrideSource).functions.map((one) => [
      one.line,
      one.function,
      one.selfIncludesSuper,
    ]),
    [
      [6, 'Run._begin_match', true],
      [11, 'Run._begin_other', true],
      [14, 'Run.one_line', true],
      [18, 'Run.only_said', undefined],
      [22, 'Run.in_a_lambda', undefined],
      [22, 'Run.<anonymous lambda>(lambda)', true],
      [27, 'Run.in_a_long_lambda', undefined],
      [28, 'Run.<anonymous lambda>(lambda)', true],
      [33, 'Run._supervise', undefined],
    ],
    'super( and super.name( in the body, on its header line or in a lambda; not in a comment, a string, a lambda written in the function, or a longer name holding super',
  );
  assert.match(
    String(answer({ totals: overridden, sourceOf: overrideSource })['note']),
    /^5 functions call through super, marked selfIncludesSuper: the engine takes a call to another script function or an engine method out of the caller's self time, but not a super call, so their selfMs holds the overridden function's time, which that function's own row counts again\. Self time therefore cannot be added along an override chain, and scriptMs counts the time under a super call once more for each level above it\.$/,
  );
  assert.match(
    String(answer({ totals: overrideRows([[6, '_begin_match']]), sourceOf: overrideSource })['note']),
    /^One function calls through super, marked selfIncludesSuper: .* so its selfMs holds/,
  );
  assert.equal(
    answer({ totals: overridden })['note'],
    undefined,
    'nothing is said of a source that cannot be read',
  );
  assert.deepEqual(
    callersOf(overridden, '_begin_match', [['res://overrides.gd', overrides]]).sites.map((one) => [
      one.line,
      one.within,
      one.withinSelfIncludesSuper,
    ]),
    [[11, '_begin_other', true]],
    'and a place in such a function says so beside its numbers',
  );
}
