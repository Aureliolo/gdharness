import assert from 'node:assert/strict';
import {
  dealt,
  type EnginePlan,
  headlessInAWindow,
  inEngines,
  lanesOf,
  splitByWindow,
  windowedSaid,
} from '../../src/suite-engine-plans.js';
import { SPLIT_PAST_SECONDS, splitPastFor, unitsOf } from '../../src/suite-units.js';
import {
  big,
  edge,
  quick,
  shown,
  small,
  suite,
  timedUnit,
  times,
  units,
} from '../support/regression/dealt-suites.js';

export function testSuitesAreFoundAndDealtByWhatTheyCost(): void {
  const kept = suite('res://tests/kept_test.gd', ['test_k', 'test_l'], false, false, true);
  const keptTimes = {
    [kept.path]: { seconds: 20, cases: { test_k: 12, test_l: 8 }, rows: { test_k: [6, 6] } },
  };
  assert.deepEqual(
    [
      unitsOf([kept], keptTimes).map((unit) => [unit.cases, unit.row?.index, unit.cost]),
      unitsOf([{ ...kept, together: false }], keptTimes).map((unit) => [
        unit.cases,
        unit.row?.index,
        unit.cost,
      ]),
    ],
    [
      [[['test_k', 'test_l'], undefined, 20]],
      [
        [['test_k'], 0, 6],
        [['test_k'], 1, 6],
        [['test_l'], undefined, 8],
      ],
    ],
    'a suite keeping its cases together is one unit; the same suite saying nothing is dealt out',
  );

  assert.deepEqual(
    units.map((unit) => [unit.suite, unit.cases, unit.cost, unit.timed]),
    [
      [big.path, ['test_x'], 6, true],
      [big.path, ['test_y'], 5, true],
      [big.path, ['test_z'], 3, true],
      [edge.path, ['test_e', 'test_f'], 10, true],
      [shown.path, ['test_m', 'test_n'], 4, true],
      [small.path, ['test_s'], (12 + 10 + 4) / 3, false],
    ],
    'past the split, case by case with the time around them; at it, whole; a windowed one whole',
  );
  const four = [big, edge, shown, small];
  assert.equal(splitPastFor(four, times, 4), SPLIT_PAST_SECONDS, 'never under the floor, past 7.5 s a share');
  assert.ok(
    Math.abs(splitPastFor(four, times, 2) - (26 + 26 / 3) / 2) < 1e-9,
    "an engine's share of the run",
  );
  assert.ok(
    Math.abs(splitPastFor(four, times, 0) - (26 + 26 / 3)) < 1e-9,
    'and the whole run for one engine, or none said',
  );
  assert.deepEqual(
    unitsOf(four, times, splitPastFor(four, times, 2)).map((unit) => [unit.suite, unit.cases.length]),
    [
      [big.path, 3],
      [edge.path, 2],
      [shown.path, 2],
      [small.path, 1],
    ],
    'a suite within its share is kept whole, so what its cases share is built once',
  );
  const wide = suite('res://tests/wide_test.gd', ['test_p', 'test_q'], true);
  const wideTimes = { [wide.path]: { seconds: 14, cases: { test_p: 6, test_q: 6 } } };
  assert.deepEqual(
    unitsOf([wide], wideTimes, SPLIT_PAST_SECONDS, 3).map((unit) => [unit.cases, unit.windowed]),
    [
      [['test_p'], true],
      [['test_q'], true],
    ],
    'a windowed suite past the split is dealt case by case where several windowed engines run',
  );
  assert.deepEqual(
    unitsOf([wide], wideTimes, SPLIT_PAST_SECONDS, 1).map((unit) => unit.cases),
    [['test_p', 'test_q']],
    'and kept whole where one windowed engine runs at a time',
  );
  assert.deepEqual(
    dealt(unitsOf([wide], wideTimes, SPLIT_PAST_SECONDS, 3), new Map([[wide.path, wide.cases]]), 4, 3).map(
      (plan) => [plan.windowed, plan.suites.map((s) => s.cases)],
    ),
    [
      [true, [['test_p']]],
      [true, [['test_q']]],
    ],
    'its cases then run in windowed engines side by side',
  );
  const declared = new Map([big, edge, shown, small].map((s) => [s.path, s.cases]));
  const plans = dealt(units, declared, 4);
  assert.deepEqual(
    plans.map((plan) => [
      plan.lane,
      plan.windowed,
      plan.cost,
      plan.suites.map((s) => [s.path, s.cases]),
      plan.skipping,
    ]),
    [
      [0, true, 4, [[shown.path, ['test_m', 'test_n']]], []],
      [1, false, 10, [[edge.path, ['test_e', 'test_f']]], []],
      [
        2,
        false,
        26 / 3 + 3,
        [
          [big.path, ['test_z']],
          [small.path, ['test_s']],
        ],
        [`${big.path}:test_x`, `${big.path}:test_y`],
      ],
      [3, false, 11, [[big.path, ['test_x', 'test_y']]], [`${big.path}:test_z`]],
    ],
    'the windowed engine holding only the windowed suites, and each engine holding part of a split suite skipping the rest of it',
  );
  for (const plan of plans) {
    const held = plan.suites.flatMap((s) => s.cases.map((c) => `${s.path}:${c}`));
    assert.deepEqual(
      held.filter((entry) => plan.skipping.includes(entry)),
      [],
      'and never a case it holds',
    );
  }
  const quickly = suite('res://tests/t_test.gd', ['test_t']);
  const quickTimes = {
    [small.path]: { seconds: 1, cases: { test_s: 1 } },
    [quickly.path]: { seconds: 1, cases: { test_t: 1 } },
  };
  assert.deepEqual(
    dealt(unitsOf([small, quickly], quickTimes), declared, 4).map((plan) => plan.windowed),
    [false],
    'a few quick suites stay in one engine, with no window when none needs one',
  );
  const faces = [1, 2, 3].map((part) =>
    suite(`res://tests/faces_${String(part)}_test.gd`, [
      `test_part_${String(part)}`,
      `test_fits_${String(part)}`,
    ]),
  );
  const splitTimes = {
    [faces[0]?.path ?? '']: { seconds: 262, cases: { test_every_screen_fits: 260 } },
    ...Object.fromEntries(
      [1, 2, 3, 4, 5].map((index) => [
        `res://tests/q${String(index)}_test.gd`,
        { seconds: 0.5, cases: { test_q: 0.5 } },
      ]),
    ),
  };
  const facesDeclared = new Map(faces.map((s) => [s.path, s.cases]));
  const facesUnits = unitsOf(faces, splitTimes);
  const mean = (262 + 5 * 0.5) / 6;
  assert.deepEqual(
    facesUnits.filter((unit) => unit.suite !== faces[0]?.path).map((unit) => [unit.suite, unit.cost]),
    [faces[1], faces[2]].map((s) => [s?.path, mean]),
    'a suite with no time of its own costs the mean of the measured suites, whole',
  );
  assert.deepEqual(
    dealt(facesUnits, facesDeclared, 3)
      .flatMap((plan) => plan.suites.map((s) => s.path))
      .toSorted(),
    faces.map((s) => s.path).toSorted(),
    'and every suite is dealt once',
  );
  assert.equal(
    dealt(unitsOf(faces, splitTimes), facesDeclared, 2).length,
    2,
    'and no more engines than the run may have',
  );
  const firsts = Array.from({ length: 12 }, (_, index) =>
    suite(`res://tests/f${String(index)}_test.gd`, ['test_f']),
  );
  const firstsDeclared = new Map(firsts.map((s) => [s.path, s.cases]));
  assert.equal(
    dealt(unitsOf(firsts, {}), firstsDeclared, 4).length,
    4,
    'a first run takes every engine it may have',
  );
  const timedOnce = Object.fromEntries(firsts.map((s) => [s.path, { seconds: 0.1, cases: { test_f: 0.1 } }]));
  assert.equal(
    dealt(unitsOf(firsts, timedOnce), firstsDeclared, 4).length,
    1,
    'and once they are timed as quick, the next run of the same suites takes one',
  );
  assert.deepEqual(
    dealt(units, declared, 1).map((plan) => [plan.lane, plan.windowed, plan.cost]),
    [
      [0, true, 4],
      [0, false, 32 + 2 / 3],
    ],
    'one slot at most: the windowed engine, then a headless one running the rest',
  );
  const two = dealt(units, declared, 2);
  assert.deepEqual(
    [lanesOf(two), two.length],
    [2, 3],
    'the windowed engine takes a slot of the most, and a headless engine follows it there',
  );
  assert.deepEqual(
    [
      plans,
      dealt(units, declared, 1),
      dealt(
        units.filter((u) => u.windowed),
        declared,
        4,
      ),
      dealt(
        units.filter((u) => !u.windowed),
        declared,
        4,
      ),
    ].map(windowedSaid),
    [
      ', one of them windowed',
      ', one of them windowed and followed in its slot by a headless one',
      ', with a window',
      '',
    ],
    'the run line says which engine has the window, what follows it, and of a lone engine that it has one',
  );
}

export function testAWindowedSuiteHasItsEngineAndTheOthersRunHeadless(): void {
  const shared = dealt(quick, new Map(quick.map((u) => [u.suite, u.cases])), 4);
  assert.equal(lanesOf(shared), 4, 'every slot asked for is used');
  const carried = [0, 1, 2, 3].map((lane) =>
    shared.filter((plan) => plan.lane === lane).reduce((sum, plan) => sum + plan.cost, 0),
  );
  assert.ok(Math.max(...carried) < 300, `no slot carries much more than a quarter: ${carried.join(', ')}`);
  assert.deepEqual(
    shared.map((plan) => [plan.lane, plan.windowed]),
    [
      [0, true],
      [0, false],
      [1, false],
      [2, false],
      [3, false],
    ],
    'one windowed engine, and a headless one after it in its slot',
  );
  assert.deepEqual(
    shared[0]?.suites.map((s) => s.path),
    ['res://tests/scene_test.gd'],
    'the windowed unit alone in the windowed engine',
  );
  const slow = [
    timedUnit('menu', 60, true),
    ...[10, 10, 10, 10, 10, 10].map((cost, index) => timedUnit(`s${String(index)}`, cost)),
  ];
  assert.deepEqual(
    dealt(slow, new Map(slow.map((u) => [u.suite, u.cases])), 4).map((plan) => [plan.windowed, plan.cost]),
    [
      [true, 60],
      [false, 60],
    ],
    'two engines as busy as the windowed suite, rather than four with three of them waiting on it',
  );
  const said = [
    timedUnit('scene', 18, true),
    ...[227, 200, 180, 150, 120, 100, 60, 40, 23].map((cost, index) =>
      timedUnit(`h${String(index)}`, cost, false, true),
    ),
  ];
  const shape = (dealtPlans: readonly EnginePlan[]): unknown[] =>
    dealtPlans.map((plan) => [plan.lane, plan.windowed, plan.suites.map((s) => s.path)]);
  assert.deepEqual(
    shape(dealt(said, new Map(said.map((u) => [u.suite, u.cases])), 4)),
    shape(shared),
    'the declared ones dealt as those declaring nothing',
  );
  assert.deepEqual(
    unitsOf(
      [
        suite(big.path, big.cases, false, true),
        suite(small.path, small.cases, false, true),
        suite(edge.path, edge.cases),
      ],
      times,
    ).map((u) => [u.suite, u.cases.length, u.headless]),
    [
      [big.path, 1, true],
      [big.path, 1, true],
      [big.path, 1, true],
      [small.path, 1, true],
      [edge.path, 2, false],
    ],
    'saying it runs headless holds for a suite whole and for each case of one split',
  );
  const lone = [timedUnit('menu', 1, true), timedUnit('stood', 1, false, true), timedUnit('plain', 1)];
  const loneDeclared = new Map(lone.map((u) => [u.suite, u.cases]));
  for (const most of [4, 1]) {
    const apart = dealt(lone, loneDeclared, most);
    assert.deepEqual(
      apart.map((plan) => [plan.lane, plan.windowed, plan.suites.map((s) => s.path)]),
      [
        [0, true, ['res://tests/menu_test.gd']],
        [0, false, ['res://tests/plain_test.gd', 'res://tests/stood_test.gd']],
      ],
      `with room for ${String(most)}, the windowed engine alone and a headless one after it in its slot`,
    );
    assert.deepEqual(headlessInAWindow(apart, lone), [], 'and none of them is said to run with a window');
  }

  const orderedPlans = inEngines(
    [lone[1], lone[0], lone[2]].filter((one) => one !== undefined),
    loneDeclared,
  );
  assert.deepEqual(
    orderedPlans.map((plan) => [plan.lane, plan.windowed, plan.suites.map((s) => s.path)]),
    [
      [0, true, ['res://tests/menu_test.gd']],
      [0, false, ['res://tests/stood_test.gd', 'res://tests/plain_test.gd']],
    ],
    'the windowed suite alone in a windowed engine, the others headless after it in the order given',
  );
  assert.deepEqual(
    headlessInAWindow(orderedPlans, lone),
    [],
    'so a suite saying it runs headless is not given a window',
  );
  assert.deepEqual(
    inEngines(lone.slice(1), loneDeclared).map((plan) => plan.windowed),
    [false],
    'a set with no windowed suite is one headless engine',
  );
  assert.deepEqual(
    inEngines(
      [lone[0]].filter((one) => one !== undefined),
      loneDeclared,
    ).map((plan) => plan.windowed),
    [true],
    'and one with only windowed suites is one windowed engine',
  );
  const kinds = splitByWindow([
    { path: 'a', windowed: true },
    { path: 'b', windowed: false },
    { path: 'c', windowed: true },
    { path: 'd', windowed: false },
  ]);
  assert.deepEqual(
    [kinds.windowed.map((one) => one.path), kinds.headless.map((one) => one.path)],
    [
      ['a', 'c'],
      ['b', 'd'],
    ],
    'a set splits by what needs a window, each kind in the order given',
  );
}
