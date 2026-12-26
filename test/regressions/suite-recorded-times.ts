import assert from 'node:assert/strict';
import type { DeclaredSuite } from '../../src/project-scripts.js';
import { timesAfter } from '../../src/suite-times.js';
import { SPLIT_PAST_SECONDS, unitsOf } from '../../src/suite-units.js';
import { caseLine, readRun } from '../support/regression/console-reports.js';
import {
  big,
  edge,
  oneCase,
  rowRun,
  rowTimes,
  small,
  suite,
  times,
} from '../support/regression/dealt-suites.js';

export function testEachSuiteKeepsTheTimesItsEnginesPrinted(): void {
  const after = timesAfter(
    times,
    [big, small],
    [
      {
        printed: readRun(
          [
            `Run Test Suite: ${big.path}`,
            caseLine(big.path, 'test_x', 'PASSED', '3s 0ms'),
            `Statistics: 1 test cases | PASSED 4s 0ms`,
          ].join('\n'),
        ),
      },
      {
        printed: readRun(
          [
            `Run Test Suite: ${big.path}`,
            caseLine(big.path, 'test_y', 'PASSED', '1s 0ms'),
            caseLine(big.path, 'test_gone', 'PASSED', '1s 0ms'),
            `Statistics: 2 test cases | PASSED 2s 500ms`,
            `Run Test Suite: ${small.path}`,
            caseLine(small.path, 'test_s:0 (1)', 'PASSED', '200ms'),
            caseLine(small.path, 'test_s:1 (2)', 'PASSED', '300ms'),
            `Statistics: 2 test cases | PASSED 600ms`,
          ].join('\n'),
        ),
      },
    ],
    (path) => [big, small, edge].find((one) => one.path === path) ?? null,
  );
  assert.deepEqual(
    after[big.path],
    { seconds: 7, cases: { test_x: 3, test_y: 1, test_z: 2 } },
    'cases from each engine, an untimed one kept, one no longer declared dropped, and the most time around them',
  );
  assert.deepEqual(
    after[small.path],
    { seconds: 0.6, cases: { test_s: 0.5 }, rows: { test_s: [0.2, 0.3] } },
    'the rows of a case together, and each on its own',
  );
  assert.deepEqual(after[edge.path], times[edge.path], 'a suite that did not run keeps its times');
  const afterNeighbour = timesAfter(
    {},
    [big, small],
    [
      {
        printed: readRun(
          [
            `Run Test Suite: ${big.path}`,
            caseLine(big.path, 'test_x', 'PASSED', '6min 40s 0ms'),
            `Statistics: 1 test cases | PASSED 6min 40s 0ms`,
            `Run Test Suite: ${small.path}`,
            caseLine(small.path, 'test_s', 'PASSED', '3s 0ms'),
            `Statistics: 1 test cases | PASSED 3s 0ms`,
          ].join('\n'),
        ),
      },
    ],
    (path) => [big, small].find((one) => one.path === path) ?? null,
  );
  assert.equal(afterNeighbour[small.path]?.seconds, 3, 'a 3 s suite after a 400 s neighbour records 3 s');
  assert.equal(afterNeighbour[big.path]?.seconds, 400, 'and the neighbour its own 400 s');
  assert.deepEqual(
    Object.keys(after).toSorted(),
    [big.path, edge.path, small.path],
    'and a suite the project no longer has is dropped',
  );
  assert.deepEqual(
    timesAfter(times, [], [], (path) => (path === edge.path ? suite(edge.path, ['test_e']) : null)),
    { [edge.path]: { seconds: SPLIT_PAST_SECONDS - 5, cases: { test_e: 5 } } },
    'a case no longer declared is dropped from a suite that did not run',
  );
}

export function testARowDealtCaseIsTimedByTheRowsItsEnginesRan(): void {
  const declaredNow = (path: string): DeclaredSuite | null => (path === oneCase.path ? oneCase : null);
  assert.deepEqual(
    timesAfter(
      rowTimes,
      [oneCase],
      [
        { printed: rowRun(oneCase.path, [[0, '1s 0ms']]) },
        {
          printed: rowRun(oneCase.path, [
            [1, '2s 0ms'],
            [2, '1s 0ms'],
            [3, '1s 0ms'],
          ]),
        },
      ],
      declaredNow,
    )[oneCase.path],
    { seconds: 7, cases: { test_only: 5 }, rows: { test_only: [1, 2, 1, 1] } },
    'a row grown since is timed, and the case is its rows added up',
  );
  assert.deepEqual(
    timesAfter(rowTimes, [oneCase], [{ printed: rowRun(oneCase.path, [[0, '1s 0ms']]) }], declaredNow)[
      oneCase.path
    ],
    { seconds: 3, cases: { test_only: 1 }, rows: { test_only: [1] } },
    'every engine holding it having finished, a case with fewer rows is timed as it is now',
  );
  const plainRun = readRun(
    [
      `Run Test Suite: ${oneCase.path}`,
      caseLine(oneCase.path, 'test_only', 'PASSED', '12s 0ms'),
      'Statistics: 1 test cases | PASSED 12s 500ms',
    ].join('\n'),
  );
  const noLongerRows = timesAfter(rowTimes, [oneCase], [{ printed: plainRun }], declaredNow);
  assert.deepEqual(
    noLongerRows[oneCase.path],
    { seconds: 12.5, cases: { test_only: 12 } },
    'a case that ran with no row is not parameterised now, and keeps no rows',
  );
  assert.deepEqual(
    unitsOf([oneCase], noLongerRows).map((planned) => planned.row),
    [undefined],
    'so it is dealt whole, to one engine',
  );
  assert.deepEqual(
    timesAfter({}, [oneCase], [{ printed: plainRun }], declaredNow)[oneCase.path],
    { seconds: 12.5, cases: { test_only: 12 } },
    'with no times before it is timed whole',
  );
  assert.deepEqual(
    timesAfter(noLongerRows, [oneCase], [{ printed: rowRun(oneCase.path, [[0, '1s 0ms']]) }], declaredNow)[
      oneCase.path
    ],
    { seconds: 3, cases: { test_only: 1 }, rows: { test_only: [1] } },
    'and a case that gained rows is timed by them',
  );
  assert.deepEqual(
    timesAfter(rowTimes, [], [], () => null),
    {},
    'a suite renamed away is forgotten, with its rows',
  );
  assert.deepEqual(
    timesAfter(
      rowTimes,
      [oneCase],
      [
        { printed: rowRun(oneCase.path, [[0, '1s 0ms']]) },
        { printed: rowRun(oneCase.path, [[1, '2s 0ms']], false) },
      ],
      declaredNow,
      new Set([`${oneCase.path}:test_only`]),
    )[oneCase.path],
    { seconds: 11, cases: { test_only: 9 }, rows: { test_only: [1, 4, 4] } },
    'and an engine holding some of its rows that never closed its suite leaves the rows it did not reach their old times',
  );
  assert.deepEqual(
    timesAfter(
      rowTimes,
      [oneCase],
      [
        {
          printed: rowRun(oneCase.path, [[0, '1s 0ms']], true, [1]),
          plan: {
            suites: [{ path: oneCase.path, cases: ['test_only'], rows: { test_only: { only: [0] } } }],
          },
        },
        {
          printed: rowRun(oneCase.path, [], false),
          plan: {
            suites: [{ path: oneCase.path, cases: ['test_only'], rows: { test_only: { besides: [0] } } }],
          },
        },
      ],
      declaredNow,
      new Set([`${oneCase.path}:test_only`]),
    )[oneCase.path],
    { seconds: 7, cases: { test_only: 5 }, rows: { test_only: [1, 4] } },
    'unless an engine that closed it found how many rows the case has now, which drops the rows it lost',
  );
}
