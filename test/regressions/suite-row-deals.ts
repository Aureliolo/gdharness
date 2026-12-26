import assert from 'node:assert/strict';
import { dealt, type EnginePlan, inEngines } from '../../src/suite-engine-plans.js';
import { judgeEngine } from '../../src/suite-judge.js';
import { type HandedSuite, type RowShare, rowsAcross } from '../../src/suite-rows.js';
import { unitsOf } from '../../src/suite-units.js';
import { readRun } from '../support/regression/console-reports.js';
import { matrix, oneCase, rowRun, rowTimes, small } from '../support/regression/dealt-suites.js';

export function testAParameterisedCaseIsSharedOutByItsRows(): void {
  const rowUnits = unitsOf([matrix, oneCase, small], rowTimes);
  assert.deepEqual(
    rowUnits.map((rowUnit) => [rowUnit.suite, rowUnit.cases, rowUnit.row ?? null, rowUnit.cost]),
    [
      [matrix.path, ['test_face'], { index: 0, rest: false }, 7],
      [matrix.path, ['test_face'], { index: 1, rest: false }, 7],
      [matrix.path, ['test_face'], { index: 2, rest: false }, 7],
      [matrix.path, ['test_face'], { index: 3, rest: true }, 7],
      [matrix.path, ['test_plain'], null, 2],
      [oneCase.path, ['test_only'], { index: 0, rest: false }, 4],
      [oneCase.path, ['test_only'], { index: 1, rest: false }, 4],
      [oneCase.path, ['test_only'], { index: 2, rest: true }, 4],
      [small.path, ['test_s'], null, 2],
    ],
    'a row a unit past the split, the last also taking any rows grown since, and a case under it whole',
  );
  const rowDeclared = new Map([matrix, oneCase, small].map((s) => [s.path, s.cases]));
  const rowPlans = dealt(rowUnits, rowDeclared, 4);
  type Shares = [readonly string[], Readonly<Record<string, RowShare>> | null];
  const sharesOf = (dealtPlans: readonly EnginePlan[], path: string): Shares[] =>
    dealtPlans.flatMap((plan) =>
      plan.suites.filter((s) => s.path === path).map((s): Shares => [s.cases, s.rows ?? null]),
    );
  assert.deepEqual(
    sharesOf(rowPlans, matrix.path),
    [
      [['test_face'], { test_face: { only: [0] } }],
      [['test_face'], { test_face: { only: [1] } }],
      [['test_face'], { test_face: { only: [2] } }],
      [['test_face', 'test_plain'], { test_face: { besides: [0, 1, 2] } }],
    ],
    'each engine runs the rows it holds, and the one holding the last row every row the others do not',
  );
  for (const plan of rowPlans) {
    assert.ok(
      !plan.skipping.some((entry) => entry.replace(/^res:\/\//, '').split(':').length > 2),
      `no row reaches gdUnit4's own skipping, which reads it as the whole case: ${plan.skipping.join(', ')}`,
    );
  }
  assert.deepEqual(
    sharesOf(rowPlans, oneCase.path).map(([, rows]) => rows),
    [{ test_only: { only: [0] } }, { test_only: { only: [1] } }, { test_only: { besides: [0, 1] } }],
    'and a suite of one case is dealt by its rows too',
  );
  assert.deepEqual(
    sharesOf(dealt(rowUnits, rowDeclared, 1), matrix.path),
    [[['test_face', 'test_plain'], null]],
    'every row in one engine is the case whole there',
  );
  assert.deepEqual(
    sharesOf(inEngines(rowUnits, rowDeclared), oneCase.path),
    [[['test_only'], null]],
    'as in an ordered run',
  );
}

export function testARowDealtOutIsRunOnceAcrossTheEngines(): void {
  const holding = (rows: RowShare): HandedSuite[] => [
    { path: oneCase.path, cases: ['test_only'], rows: { test_only: rows } },
  ];
  const gone = readRun(
    [0, 1].map((row) => `gdharness left out ${oneCase.path} > test_only:${String(row)}`).join('\n'),
  );
  const noEnd = { code: 0, signal: null, ended: null };
  const expected = { errors: {}, warnings: {} };
  const empty = judgeEngine(gone, { suites: holding({ only: [6] }), expected }, noEnd);
  assert.deepEqual(empty.faults, [], 'an engine whose rows the case no longer has has nothing to run');
  assert.deepEqual(
    judgeEngine(gone, { suites: [{ path: oneCase.path, cases: ['test_only'] }], expected }, noEnd).faults,
    ['the run wrote no JUnit report', `${oneCase.path} never started`],
    'while one handed the case whole that runs nothing still fails',
  );
  const across = (...engines: Array<[RowShare, Array<[number, string]>]>): string[] =>
    rowsAcross(
      engines.map(([share, rows]) => ({ handed: holding(share), printed: rowRun(oneCase.path, rows) })),
    ).map((fault) => fault.fault);
  assert.deepEqual(
    across(
      [{ only: [0] }, [[0, '1s 0ms']]],
      [
        { besides: [0] },
        [
          [1, '1s 0ms'],
          [2, '1s 0ms'],
        ],
      ],
    ),
    [],
    'every row once',
  );
  assert.deepEqual(
    across(
      [{ only: [3] }, []],
      [
        { besides: [3] },
        [
          [0, '1s 0ms'],
          [1, '1s 0ms'],
        ],
      ],
    ),
    [],
    'a case with fewer rows than last time, its missing row dealt to an engine that then ran none',
  );
  assert.deepEqual(
    across(
      [
        { only: [0, 1] },
        [
          [0, '1s 0ms'],
          [1, '1s 0ms'],
        ],
      ],
      [
        { besides: [0] },
        [
          [1, '1s 0ms'],
          [2, '1s 0ms'],
        ],
      ],
    ),
    [`${oneCase.path} > test_only ran row 1 in more than one engine`],
    'a row run twice',
  );
  assert.deepEqual(
    across([{ only: [0, 1] }, [[0, '1s 0ms']]], [{ besides: [0, 1] }, [[2, '1s 0ms']]]),
    [`${oneCase.path} > test_only did not run row 1 in any of the 2 engines its rows were dealt to`],
    'a row no engine ran',
  );
  const leaving = (share: RowShare, ran: number, left: number[]) =>
    ({ handed: holding(share), printed: rowRun(oneCase.path, [[ran, '1s 0ms']], true, left) }) as const;
  assert.deepEqual(
    rowsAcross([leaving({ only: [0] }, 0, [1, 2]), leaving({ only: [1] }, 1, [0, 2])]).map(
      (fault) => fault.fault,
    ),
    [`${oneCase.path} > test_only did not run row 2 in any of the 2 engines its rows were dealt to`],
    'a row past the last one run, which only the engines leaving it out found',
  );
  assert.deepEqual(
    rowsAcross([leaving({ only: [0] }, 0, [1, -1]), leaving({ besides: [0] }, 1, [0])]).map(
      (fault) => fault.fault,
    ),
    [],
    'every row found ran somewhere, and a case left out whole is no row',
  );
  assert.deepEqual(
    across([{ only: [0] }, []], [{ besides: [0] }, []]),
    [`${oneCase.path} > test_only ran in none of the 2 engines its rows were dealt to`],
    'a case that ran nowhere',
  );

  const stray = judgeEngine(
    rowRun(oneCase.path, [
      [0, '1s 0ms'],
      [1, '1s 0ms'],
    ]),
    { suites: holding({ only: [0] }), expected: { errors: {}, warnings: {} } },
    { code: 0, signal: null, ended: null },
  );
  assert.ok(
    stray.faults.includes(`${oneCase.path} > test_only ran row 1, which was dealt to another engine`),
    `an engine running a row it was not dealt says so: ${stray.faults.join(' | ')}`,
  );
  const shrunk = judgeEngine(
    rowRun(oneCase.path, []),
    { suites: holding({ only: [5] }), expected: { errors: {}, warnings: {} } },
    {
      code: 0,
      signal: null,
      ended: null,
    },
  );
  assert.deepEqual(
    shrunk.faults,
    ['the run executed no test case at all, whatever it exited with'],
    'one dealt rows the case no longer has is faulted for running none',
  );
}
