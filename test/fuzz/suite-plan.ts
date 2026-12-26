import assert from 'node:assert/strict';
// biome-ignore lint/performance/noNamespaceImport: fast-check 5 has no default export and the properties read as fc.x
import * as fc from 'fast-check';
import { ordered } from '../../src/suite-deal.js';
import { dealt } from '../../src/suite-engine-plans.js';
import type { RunOrder } from '../../src/suite-options.js';
import type { CasesBySuite, Unit } from '../../src/suite-units.js';

const PLAN_SUITES = [
  'res://a_test.gd',
  'res://a-b_test.gd',
  'res://a_b_test.gd',
  'res://ab_test.gd',
  'res://B_test.gd',
  'res://z_test.gd',
  'res://Z_test.gd',
  'res://ä_test.gd',
  'res://a/x_test.gd',
];

const planUnits = fc.uniqueArray(
  fc.record({
    suite: fc.constantFrom(...PLAN_SUITES),
    func: fc.constantFrom('test_a', 'test_b', 'test_c'),
    cost: fc.constantFrom(1, 2, 2, 5),
  }),
  { selector: (unit) => `${unit.suite}:${unit.func}`, maxLength: 12 },
);

function asUnit(unit: { suite: string; func: string; cost: number }): Unit {
  return {
    suite: unit.suite,
    cases: [unit.func],
    cost: unit.cost,
    timed: true,
    windowed: false,
    accessible: false,
    headless: false,
  };
}

function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function aPlanDependsOnItsUnitsAlone(): Promise<void> {
  await fc.assert(
    fc.property(
      planUnits,
      fc.array(fc.nat(), { maxLength: 12 }),
      fc.integer({ min: 1, max: 4 }),
      (drawn, keys, most) => {
        const units = drawn.map(asUnit);
        const declared: CasesBySuite = new Map(
          PLAN_SUITES.map((path) => [path, ['test_a', 'test_b', 'test_c']]),
        );
        const shuffled = units
          .map((unit, index) => ({ unit, key: keys[index] ?? 0, index }))
          .toSorted((a, b) => a.key - b.key || a.index - b.index)
          .map((entry) => entry.unit);
        assert.deepEqual(dealt(shuffled, declared, most), dealt(units, declared, most));

        const one = dealt(units, declared, 1);
        const totals = new Map<string, number>();
        for (const unit of units) {
          totals.set(unit.suite, (totals.get(unit.suite) ?? 0) + unit.cost);
        }
        assert.deepEqual(
          one.flatMap((plan) => plan.suites.map((suite) => suite.path)),
          [...totals.keys()].toSorted(
            (a, b) => (totals.get(a) ?? 0) - (totals.get(b) ?? 0) || byCodeUnit(a, b),
          ),
          'in one engine the suites come cheapest total first, ties by code unit',
        );
        const lanes = dealt(units, declared, most);
        const loads = lanes.map(() => 0);
        const expectedLanes = lanes.map((): string[] => []);
        const dealing = units.toSorted(
          (a, b) =>
            b.cost - a.cost || byCodeUnit(a.suite, b.suite) || byCodeUnit(a.cases[0] ?? '', b.cases[0] ?? ''),
        );
        for (const unit of dealing) {
          const lightest = loads.indexOf(Math.min(...loads));
          loads[lightest] = (loads[lightest] ?? 0) + unit.cost;
          expectedLanes[lightest]?.push(`${unit.suite}:${unit.cases[0] ?? ''}`);
        }
        assert.deepEqual(
          lanes.map((plan) =>
            plan.suites.flatMap((suite) => suite.cases.map((func) => `${suite.path}:${func}`)).toSorted(),
          ),
          expectedLanes.map((held) => held.toSorted()),
          'units go slowest first to the lane with least, equal costs by path then case in code-unit order',
        );
        assert.equal(
          one.reduce(
            (sum, plan) => sum + plan.suites.reduce((count, suite) => count + suite.cases.length, 0),
            0,
          ),
          units.length,
          'every unit is dealt once',
        );
      },
    ),
    { numRuns: 300 },
  );
}

const ORDER_SUITES = [
  'res://tests/a_test.gd',
  'res://tests/B_test.gd',
  'res://tests/ab_test.gd',
  'res://tests/a_b_test.gd',
  'res://tests/sub/c_test.gd',
  'res://tests/Z_test.gd',
  'res://other/d_test.gd',
];

const orderUnits = fc.array(
  fc.record({
    suite: fc.constantFrom(...ORDER_SUITES),
    func: fc.constantFrom('test_a', 'test_b', 'test_c'),
    cost: fc.constant(1),
  }),
  { maxLength: 14 },
);

const orderSeed = fc.oneof(
  fc.constantFrom(0, 1, 7, 2 ** 31, 2 ** 32 - 1, 2 ** 32, Number.MAX_SAFE_INTEGER),
  fc.nat(),
);

function keysOf(units: readonly Unit[]): string[] {
  return units.map((unit) => `${unit.suite}:${unit.cases.join(',')}`).toSorted(byCodeUnit);
}

export async function aSuiteOrderKeepsEveryUnitAndRepeats(): Promise<void> {
  const entriesOf = fc.array(
    fc.oneof(
      fc.constantFrom(...ORDER_SUITES),
      fc.constantFrom(...ORDER_SUITES).map((path) => `${path}:test_a`),
      fc.constantFrom('res://tests/', 'res://tests/sub', 'res://other/'),
    ),
    { maxLength: 6 },
  );
  await fc.assert(
    fc.property(orderUnits, orderSeed, entriesOf, fc.nat(), (listed, seed, selected, turn) => {
      const units = listed.map(asUnit);
      const turned = [
        ...units.slice(turn % (units.length + 1)),
        ...units.slice(0, turn % (units.length + 1)),
      ];
      const orders: RunOrder[] = ['reversed', 'named', seed];
      for (const order of orders) {
        const result = ordered(units, order, selected);
        assert.deepEqual(keysOf(result), keysOf(units), `${String(order)} keeps every unit once`);
        assert.deepEqual(ordered(units, order, selected), result, `${String(order)} repeats`);
        const suites = result.map((unit) => unit.suite);
        suitesFollowTheOrder(order, suites, selected);
        assert.deepEqual(
          ordered(turned, order, selected).map((unit) => unit.suite),
          suites,
          `${String(order)} does not depend on the listing`,
        );
      }
    }),
    { numRuns: 200 },
  );
}

function suitesFollowTheOrder(order: RunOrder, suites: readonly string[], selected: readonly string[]): void {
  const rank = (suite: string): number =>
    order === 'named'
      ? selected.findIndex((entry) => {
          const path = /^(.+\.gd):[^/]*$/.exec(entry)?.[1] ?? entry;
          return path === suite || suite.startsWith(path.endsWith('/') ? path : `${path}/`);
        })
      : 0;
  if (typeof order !== 'string') {
    return;
  }
  for (let at = 1; at < suites.length; at += 1) {
    const before = suites[at - 1] ?? '';
    const here = suites[at] ?? '';
    const holds: boolean =
      order === 'reversed'
        ? before >= here
        : rank(before) < rank(here) || (rank(before) === rank(here) && before <= here);
    assert.ok(holds, `${order}: ${before} then ${here}`);
  }
}
