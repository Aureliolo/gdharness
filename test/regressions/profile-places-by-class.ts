import assert from 'node:assert/strict';
import { callersOf } from '../../src/profile-callers.js';
import { totals } from '../support/regression/profile-readings.js';

export function checksPlacesByClass(): void {
  const lifting = [
    'class_name Lifts',
    'extends RefCounted',
    '',
    '',
    'func placed(items: Array) -> int:',
    '\tvar lift: int = 0',
    '\tfor one in items:',
    '\t\tlift += one',
    '\treturn lift',
    '',
    '',
    'func handed() -> void:',
    '\tdone.connect(lift)',
    '',
    '',
    'func scoped(flag: bool) -> void:',
    '\tif flag:',
    '\t\tvar lift := 1',
    '\t\tprint(lift)',
    '\tlift()',
    '',
    '',
    'func looped() -> void:',
    '\tfor lift in range(3):',
    '\t\tprint(lift)',
    '',
    '',
    'func matched(x: Array) -> void:',
    '\tmatch x:',
    '\t\t[var lift, ..]:',
    '\t\t\tprint(lift)',
    '',
    '',
    'func lambdas() -> void:',
    '\tvar f := func(lift: int) -> int: return lift',
    '\tvar g := func(lift: int) -> int:',
    '\t\treturn lift',
    '\tf.call(g.call(1))',
    '',
    '',
    'func one_line(lift: int) -> int: return lift',
    '',
  ].join('\n');
  const oven = [
    'extends Node',
    '',
    '',
    'func _bare(lift: int) -> void:',
    '\tvar made := Node.new()',
    '\tmade.bare_lift = lift',
    '',
  ].join('\n');
  const holding = [
    'class_name Holder',
    'extends Node',
    '',
    'var lift: int = 0',
    '',
    '',
    'func use() -> void:',
    '\tlift = 3',
    '',
  ].join('\n');
  const stowed = [
    'class_name Stowed',
    'extends Placed',
    '',
    '',
    'func go(kit: Variant) -> void:',
    '\tShelved.lift(kit)',
    '\tPlaced.lift(kit)',
    '\tself.lift(kit)',
    '\tlift(kit)',
    '',
  ].join('\n');
  const declaring = (name: string): string =>
    `class_name ${name}\n\n\nstatic func lift(x: Variant) -> void:\n\tprint(x)\n`;
  const project = [
    ['res://core/lifts.gd', lifting],
    ['res://tests/oven_test.gd', oven],
    ['res://core/holder.gd', holding],
    ['res://core/stowed.gd', stowed],
    ['res://core/shelved.gd', declaring('Shelved')],
    ['res://core/placed.gd', declaring('Placed')],
  ] as const;
  const placedAt = (name: string): unknown[] =>
    callersOf(totals({}), name, project).sites.map((one) => [one.script, one.line, one.called]);
  assert.deepEqual(
    placedAt('Placed.lift'),
    [
      ['res://core/stowed.gd', 7, true],
      ['res://core/stowed.gd', 8, true],
      ['res://core/stowed.gd', 9, true],
    ],
    'the calls in a class extending Placed, and none of the locals, the call through Shelved or the bare uses in Lifts, which extends RefCounted',
  );
  assert.deepEqual(
    placedAt('lift'),
    [
      ['res://core/lifts.gd', 13, false],
      ['res://core/lifts.gd', 20, true],
      ['res://core/stowed.gd', 6, true],
      ['res://core/stowed.gd', 7, true],
      ['res://core/stowed.gd', 8, true],
      ['res://core/stowed.gd', 9, true],
    ],
    'and with no class asked about, the call through another class is listed as the note says',
  );
  const paying = [
    'class_name Prize',
    'extends RefCounted',
    '',
    'var kept: Outcome = null',
    'var placed: Placed = null',
    '',
    '',
    'func pay(state: Variant, given: Outcome) -> void:',
    '\tvar made: Outcome = state.scratch',
    '\tmade.lift(1)',
    '\tvar built := Outcome.new()',
    '\tbuilt.lift(2)',
    '\tvar cast = state.other as Outcome',
    '\tcast.lift(3)',
    '\tgiven.lift(4)',
    '\tkept.lift(5)',
    '\tplaced.lift(6)',
    '\tstate.made.lift(7)',
    '\tvar loose = state.thing',
    '\tloose.lift(8)',
    '\tfor each: Outcome in []:',
    '\t\teach.lift(9)',
    '',
  ].join('\n');
  const paid = [
    ['res://core/prize.gd', paying],
    ['res://core/outcome.gd', declaring('Outcome')],
    ['res://core/placed.gd', declaring('Placed')],
  ] as const;
  const paidAt = (name: string): unknown[] =>
    callersOf(totals({}), name, paid)
      .sites.filter((one) => one.script === 'res://core/prize.gd')
      .map((one) => one.line);
  assert.deepEqual(
    paidAt('Placed.lift'),
    [10, 12, 14, 15, 17, 18, 20, 22],
    'the class variable declared as Outcome is left out, and the locals, Placed and dotted ones kept',
  );
  assert.deepEqual(
    paidAt('lift'),
    [10, 12, 14, 15, 16, 17, 18, 20, 22],
    'and asked by bare name, every one is listed',
  );
  const harbour = [
    'class_name Harbour',
    'extends Node',
    '',
    '',
    'func _moor(x: int) -> void:',
    '\tprint(x)',
    '',
    '',
    'func dock() -> void:',
    '\t_moor(1)',
    '',
  ].join('\n');
  const quay = [
    'class_name Quay',
    'extends Harbour',
    '',
    '',
    'func tie() -> void:',
    '\t_moor(2)',
    '\tself._moor(3)',
    '\tsuper._moor(4)',
    '',
  ].join('\n');
  const pier = ['extends "res://port/harbour.gd"', '', '', 'func tie() -> void:', '\t_moor(5)', ''].join(
    '\n',
  );
  const inn = [
    'class_name Inn',
    'extends Node',
    '',
    '',
    'func _moor(x: int) -> void:',
    '\tprint(x)',
    '',
    '',
    'func rest() -> void:',
    '\t_moor(6)',
    '\tself._moor(7)',
    '\tvar later := _moor',
    '\tlater.call(8)',
    '',
    '',
    'class Cellar:',
    '\textends Harbour',
    '',
    '\tfunc fill() -> void:',
    '\t\t_moor(9)',
    '',
    '',
    'class Vault extends Harbour:',
    '\tfunc fill() -> void:',
    '\t\t_moor(10)',
    '',
    '',
    'class Loft:',
    '\tfunc _moor(x: int) -> void:',
    '\t\tprint(x)',
    '',
    '\tfunc sweep() -> void:',
    '\t\t_moor(11)',
    '',
  ].join('\n');
  const berth = [
    'class_name Berth',
    'extends Quay',
    '',
    '',
    'func _moor(x: int) -> void:',
    '\tsuper._moor(x)',
    '',
    '',
    'func land() -> void:',
    '\t_moor(12)',
    '',
  ].join('\n');
  const drift = ['extends "res://gone/wreck.gd"', '', '', 'func go() -> void:', '\t_moor(13)', ''].join('\n');
  const skiff = [
    'class_name Skiff',
    'extends "res://gone/hull.gd"',
    '',
    '',
    'func row() -> void:',
    '\tsuper._moor(14)',
    '',
  ].join('\n');
  const raft = [
    'class_name Raft',
    'extends "res://gone/hull.gd"',
    '',
    '',
    'func _moor(x: int) -> void:',
    '\tprint(x)',
    '',
  ].join('\n');
  const port = [
    ['res://port/harbour.gd', harbour],
    ['res://port/quay.gd', quay],
    ['res://port/pier.gd', pier],
    ['res://port/inn.gd', inn],
    ['res://port/berth.gd', berth],
    ['res://port/drift.gd', drift],
    ['res://port/skiff.gd', skiff],
    ['res://port/raft.gd', raft],
  ] as const;
  const mooredAt = (name: string): unknown[] =>
    callersOf(totals({}), name, port).sites.map((one) => [one.script, one.line, one.called]);
  assert.deepEqual(
    mooredAt('Harbour._moor'),
    [
      ['res://port/berth.gd', 6, true],
      ['res://port/drift.gd', 5, true],
      ['res://port/harbour.gd', 10, true],
      ['res://port/inn.gd', 20, true],
      ['res://port/inn.gd', 25, true],
      ['res://port/pier.gd', 5, true],
      ['res://port/quay.gd', 6, true],
      ['res://port/quay.gd', 7, true],
      ['res://port/quay.gd', 8, true],
      ['res://port/skiff.gd', 6, true],
    ],
    'Harbour, its subclasses by name, by path and inside Inn either way, Berth super call and the missing chains, but not Inn, Loft or a bare call in Berth, which runs its own',
  );
  assert.deepEqual(
    mooredAt('Quay._moor'),
    mooredAt('Harbour._moor'),
    'a class that only inherits the function is asked about as the class it inherits it from, its own super call included',
  );
  assert.deepEqual(
    callersOf(totals({}), 'Raft._moor', port)
      .sites.filter((one) => one.script === 'res://port/inn.gd')
      .map((one) => one.line),
    [10, 11, 12, 20, 25, 33],
    'asked about a class whose chain passes through a missing script, a class may sit above it, so no use on self is left out',
  );
  assert.deepEqual(
    mooredAt('Berth._moor'),
    [
      ['res://port/berth.gd', 10, true],
      ['res://port/drift.gd', 5, true],
      ['res://port/harbour.gd', 10, true],
      ['res://port/quay.gd', 6, true],
      ['res://port/quay.gd', 7, true],
      ['res://port/skiff.gd', 6, true],
    ],
    'asked about the override, the calls above it that may run on a Berth, but no super call, which runs Harbour',
  );
  assert.deepEqual(
    mooredAt('Inn.Loft._moor'),
    [
      ['res://port/drift.gd', 5, true],
      ['res://port/inn.gd', 33, true],
      ['res://port/skiff.gd', 6, true],
    ],
    'an inner class asked about by name is that class, not the script around it',
  );
  assert.deepEqual(
    mooredAt('Inn._moor'),
    [
      ['res://port/drift.gd', 5, true],
      ['res://port/inn.gd', 10, true],
      ['res://port/inn.gd', 11, true],
      ['res://port/inn.gd', 12, false],
      ['res://port/skiff.gd', 6, true],
    ],
    'asked about Inn, its own bare call, self call and Callable are listed, and no Harbour line',
  );
  assert.equal(mooredAt('_moor').length, 15, 'and with no class asked about, every use is listed');
  const maker = [
    'class_name Maker',
    'extends RefCounted',
    '',
    '',
    'static func make() -> int:',
    '\treturn 1',
    '',
    '',
    'func build() -> int:',
    '\treturn make()',
    '',
    '',
    'func tick() -> void:',
    '\tpass',
    '',
    '',
    'func again() -> int:',
    '\treturn self.make()',
    '',
  ].join('\n');
  const fancy = [
    'class_name Fancy',
    'extends Maker',
    '',
    '',
    'static func make() -> int:',
    '\treturn 2',
    '',
    '',
    'func tick() -> void:',
    '\tpass',
    '',
  ].join('\n');
  const works = [
    ['res://works/maker.gd', maker],
    ['res://works/fancy.gd', fancy],
  ] as const;
  const madeAt = (name: string): unknown[] =>
    callersOf(totals({}), name, works).sites.map((one) => [one.script, one.line]);
  assert.deepEqual(
    madeAt('Fancy.make'),
    [['res://works/maker.gd', 18]],
    "Fancy's static function is reached through self on a Fancy, never by Maker's bare call",
  );
  assert.deepEqual(
    madeAt('Maker.make'),
    [
      ['res://works/maker.gd', 10],
      ['res://works/maker.gd', 18],
    ],
    "Maker's is reached by its own bare call and through self",
  );
}
