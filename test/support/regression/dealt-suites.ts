import { SPLIT_PAST_SECONDS, type Unit, unitsOf } from '../../../src/suite-units.js';
import { caseLine, readRun } from './console-reports.js';

export const suite = (
  path: string,
  names: string[],
  windowed = false,
  headless = false,
  together = false,
) => ({
  path,
  cases: names,
  windowed,
  headless,
  together,
  accessible: false,
});

export const big = suite('res://tests/big_test.gd', ['test_x', 'test_y', 'test_z']);
export const edge = suite('res://tests/edge_test.gd', ['test_e', 'test_f']);
export const shown = suite('res://tests/shown_test.gd', ['test_m', 'test_n'], true);
export const small = suite('res://tests/small_test.gd', ['test_s']);
export const times = {
  [big.path]: { seconds: 12, cases: { test_x: 5, test_y: 4, test_z: 2 } },
  [edge.path]: { seconds: SPLIT_PAST_SECONDS, cases: { test_e: 5, test_f: 5 } },
  [shown.path]: { seconds: 4, cases: { test_m: 2, test_n: 2 } },
};
export const units = unitsOf([big, edge, shown, small], times);

export const timedUnit = (name: string, cost: number, isWindowed = false, isHeadless = false): Unit => ({
  suite: `res://tests/${name}_test.gd`,
  cases: [`test_${name}`],
  cost,
  timed: true,
  windowed: isWindowed,
  accessible: false,
  headless: isHeadless,
});

export const quick = [
  timedUnit('scene', 18, true),
  ...[227, 200, 180, 150, 120, 100, 60, 40, 23].map((cost, index) => timedUnit(`h${String(index)}`, cost)),
];

export const matrix = suite('res://tests/matrix_test.gd', ['test_face', 'test_plain']);
export const oneCase = suite('res://tests/lone_test.gd', ['test_only']);
export const rowTimes = {
  [matrix.path]: {
    seconds: 26,
    cases: { test_face: 24, test_plain: 1 },
    rows: { test_face: [6, 6, 6, 6] },
  },
  [oneCase.path]: { seconds: 12, cases: { test_only: 12 }, rows: { test_only: [4, 4, 4] } },
  [small.path]: { seconds: 2, cases: { test_s: 2 }, rows: { test_s: [1, 1] } },
};

export const rowRun = (
  path: string,
  rows: Array<[number, string]>,
  closed = true,
  leftOut: number[] = [],
): ReturnType<typeof readRun> =>
  readRun(
    [
      ...leftOut.map((row) => `gdharness left out ${path} > test_only:${String(row)}`),
      `Run Test Suite: ${path}`,
      ...rows.map(([row, time]) =>
        caseLine(path, `test_only:${String(row)} (${String(row)})`, 'PASSED', time),
      ),
      ...(closed ? [`Statistics: ${String(rows.length)} test cases | PASSED 3s 0ms`] : []),
    ].join('\n'),
  );
