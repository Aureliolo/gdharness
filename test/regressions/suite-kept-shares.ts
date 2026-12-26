import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeclaredSuite } from '../../src/project-scripts.js';
import { dealt, inEngines } from '../../src/suite-engine-plans.js';
import { EVERY_FILE } from '../../src/suite-input-names.js';
import {
  holdsAny,
  holdsNow,
  KEPT_PASSES,
  type KeptEntry,
  keptJson,
  leftOf,
  parseKept,
  shareRan,
  withoutShare,
  withShare,
} from '../../src/suite-kept.js';
import { engineSaid, reachedAlsoSaid } from '../../src/suite-passes.js';
import { type HandedSuite, type RowShare, rowsAcross } from '../../src/suite-rows.js';
import { unitsOf } from '../../src/suite-units.js';
import { caseLine, readRun } from '../support/regression/console-reports.js';

export function testSuitePassesKeyAlikeInEveryCheckout(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-checkouts-'));
  try {
    const install = join(root, 'install');
    mkdirSync(install);
    writeFileSync(join(install, 'godot.exe'), 'an engine');
    const cache = join(root, 'cache', 'pins');
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'pins-1a2b.json'), '{"uv.lock": "3c4d"}');
    const checkouts = [join('code', 'game'), join('worktrees', 'game-gate', 'game')].map((name) => {
      const checkout = join(root, name);
      mkdirSync(join(checkout, '.tools'), { recursive: true });
      symlinkSync(install, join(checkout, '.tools', 'godot'), 'junction');
      mkdirSync(join(checkout, 'tools'));
      writeFileSync(join(checkout, 'tools', 'versions.json'), '{"godot": "4.7.2"}');
      return checkout;
    });
    const [gate, probe] = checkouts.map((checkout) => [
      engineSaid(join(checkout, '.tools', 'godot', 'godot.exe')),
      ...reachedAlsoSaid([
        join(checkout, 'tools', 'versions.json'),
        join(cache, 'pins-1a2b.json'),
        join(checkout, 'gone.toml'),
      ]),
    ]);
    assert.deepEqual(probe, gate, 'the same engine and pins key alike in both checkouts');
    assert.match(gate?.[0] ?? '', /install[\\/]godot\.exe\n9\n/, 'the engine named as the file it is');
    assert.deepEqual(
      gate?.slice(1),
      ['{"godot": "4.7.2"}', '{"uv.lock": "3c4d"}', 'missing'],
      'and each pin by what it holds, inside the checkout or outside',
    );
    writeFileSync(join(checkouts[1] ?? '', 'tools', 'versions.json'), '{"godot": "4.8"}');
    assert.notDeepEqual(
      reachedAlsoSaid([join(checkouts[1] ?? '', 'tools', 'versions.json')]),
      gate.slice(1, 2),
      'while a pin that differs keys apart',
    );
    const folder = join(checkouts[1] ?? '', 'tools');
    const [before] = reachedAlsoSaid([folder]);
    assert.ok(before?.includes('versions.json\n{"godot": "4.8"}'), `a folder is every file in it: ${before}`);
    writeFileSync(join(folder, 'extra.json'), '{}');
    assert.notEqual(reachedAlsoSaid([folder])[0], before, 'and a file added to it keys apart');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function testPassedSharesOfADealtSuiteAreKeptAndOnlyTheRestIsDealt(): void {
  const path = 'res://tests/wide_test.gd';
  const suite: DeclaredSuite = {
    path,
    cases: ['test_a', 'test_b', 'test_c'],
    windowed: false,
    headless: false,
    together: false,
    accessible: false,
  };
  const declared = new Map([[path, suite.cases]]);
  const times = {
    [path]: {
      seconds: 60,
      cases: { test_a: 10, test_b: 10, test_c: 40 },
      rows: { test_c: [10, 10, 10, 10] },
    },
  };
  const printOf = (inputs: readonly string[]): string => inputs.join('|');
  const passed = { print: printOf(['res://x.gd']), inputs: ['res://x.gd'] };
  const handedRows = (rows: RowShare): HandedSuite => ({ path, cases: ['test_c'], rows: { test_c: rows } });
  const printedRows = (rows: number[]) => rows.map((row) => ({ func: 'test_c', row }));

  const whole = shareRan(
    { path, cases: ['test_a', 'test_b'] },
    [
      { func: 'test_a', row: null },
      { func: 'test_b', row: null },
    ],
    passed,
  );
  const front = shareRan(handedRows({ only: [0, 1] }), printedRows([0, 1]), passed);
  assert.deepEqual(front.rows, { test_c: { rows: [0, 1], rest: false } }, 'the rows an engine printed');
  const kept = withShare(withShare(undefined, whole, suite.cases, printOf), front, suite.cases, printOf);
  assert.deepEqual(kept.passes, [], 'two shares of three keep the suite whole no more');
  assert.equal(kept.shares.length, 2);

  const written = keptJson({ [path]: kept, 'res://b_test.gd': kept });
  assert.deepEqual(written['paths'], ['res://x.gd'], 'a path is written once, however many passes read it');
  assert.deepEqual(parseKept(JSON.parse(JSON.stringify(written))), { [path]: kept, 'res://b_test.gd': kept });
  assert.deepEqual(
    parseKept({ paths: [], suites: { [path]: { passes: [{ print: 'x', inputs: [0] }] } } }),
    {},
    'a pass naming no written path is dropped',
  );
  assert.deepEqual(parseKept({ [path]: { passes: [passed] } }), {}, 'a file with no paths keeps nothing');

  const left = leftOf(suite, kept.shares);
  assert.deepEqual(
    [left?.cases, left?.keptRows],
    [['test_c'], { test_c: [0, 1] }],
    'only the case with rows left is dealt, minus the rows kept',
  );
  assert.notEqual(left, null);
  const units = unitsOf(left === null ? [] : [left], times);
  assert.deepEqual(
    units.map((unit) => [unit.row?.index, unit.row?.rest, unit.row?.kept]),
    [
      [2, false, undefined],
      [3, true, [0, 1]],
    ],
    'the remaining rows, the last one taking the rest and the kept rows',
  );
  assert.deepEqual(
    dealt(units, declared, 2)
      .flatMap((plan) => plan.suites.map((one) => JSON.stringify(one.rows?.['test_c'])))
      .toSorted(),
    [JSON.stringify({ besides: [0, 1, 2] }), JSON.stringify({ only: [2] })],
    'dealt over two engines, the one taking the rest leaves out the kept rows too',
  );
  const one = inEngines(units, declared);
  assert.deepEqual(
    one.map((plan) => [plan.suites, plan.skipping]),
    [
      [
        [{ path, cases: ['test_c'], rows: { test_c: { besides: [0, 1] } } }],
        [`${path}:test_a`, `${path}:test_b`],
      ],
    ],
    'one engine left with every remaining row still leaves the kept ones out, and the kept cases',
  );

  assert.deepEqual(
    withoutShare(kept, handedRows({ besides: [0, 1] }), () => false),
    { passes: [], shares: kept.shares },
    'a failed share takes no kept row with it',
  );
  assert.deepEqual(
    withoutShare(kept, handedRows({ only: [1] }), () => false)?.shares.map((share) => share.rows),
    [undefined, { test_c: { rows: [0], rest: false } }],
    'and a row it was dealt is run again',
  );

  const rest = shareRan(handedRows({ besides: [0, 1] }), printedRows([2, 3, 4]), passed);
  assert.deepEqual(
    rest.rows,
    { test_c: { rows: [2, 3, 4], rest: true } },
    'the rows printed, not the besides list',
  );
  const everything = withShare(kept, rest, suite.cases, printOf);
  assert.deepEqual(everything, { passes: [passed], shares: [] });
  const gapped = withShare(
    kept,
    shareRan(handedRows({ besides: [0, 1] }), printedRows([3, 4]), passed),
    suite.cases,
    printOf,
  );
  assert.deepEqual(gapped.passes, [], 'a row nobody ran leaves a gap, so the case is not kept');

  const tail = shareRan(handedRows({ besides: [0, 1, 2] }), printedRows([3, 4]), passed);
  const before = withShare(withShare(undefined, whole, suite.cases, printOf), tail, suite.cases, printOf);
  assert.deepEqual(
    withShare(before, tail, suite.cases, printOf).shares,
    [whole, tail],
    'the older share holds nothing after it, so it is dropped',
  );

  const stale = withShare(kept, rest, suite.cases, (inputs) => `new ${inputs.join('|')}`);
  assert.deepEqual(stale.shares, [rest], 'the older shares are forgotten and only the one just run is kept');
}

export function testSeveralTreesKeepTheirPassesOfOneSuite(): void {
  const path = 'res://tests/trees_test.gd';
  const cases = ['test_a'];
  const printOfTree =
    (tree: string) =>
    (inputs: readonly string[]): string =>
      `${tree}:${inputs.join('|')}`;
  const passOn = (entry: KeptEntry | undefined, tree: string): KeptEntry => {
    const printOf = printOfTree(tree);
    const share = shareRan({ path, cases }, [{ func: 'test_a', row: null }], {
      print: printOf(['res://x.gd']),
      inputs: ['res://x.gd'],
    });
    return withShare(entry, share, cases, printOf);
  };
  const skips = (entry: KeptEntry | undefined, tree: string): boolean =>
    (entry?.passes ?? []).some((one) => holdsNow(one, printOfTree(tree)));

  const both = passOn(passOn(undefined, 'a'), 'b');
  assert.equal(both.passes.length, 2);
  assert.ok(skips(both, 'a'), 'back on the first tree, nothing is dealt');
  assert.ok(skips(both, 'b'));
  assert.deepEqual(
    passOn(both, 'a').passes.map((one) => one.print),
    ['a:res://x.gd', 'b:res://x.gd'],
    'a print already held moves to the front with no copy',
  );

  const many = ['b', 'c', 'd', 'e'].reduce(passOn, passOn(undefined, 'a'));
  assert.equal(many.passes.length, KEPT_PASSES);
  assert.ok(!skips(many, 'a'), 'the oldest pass is pushed out');
  assert.ok(skips(many, 'e'));
  assert.deepEqual(parseKept(keptJson({ [path]: many }))[path], many);
  const asked: string[] = [];
  const wideFirst = [
    { print: 'no', inputs: [EVERY_FILE] },
    { print: 'res://x.gd', inputs: ['res://x.gd'] },
  ];
  assert.ok(
    holdsAny(wideFirst, (inputs) => {
      asked.push(inputs.join('|'));
      return inputs.join('|');
    }),
  );
  assert.deepEqual(asked, ['res://x.gd'], 'the whole tree is read only when no named list holds');

  const failed = withoutShare(both, undefined, (one) => holdsNow(one, printOfTree('b')));
  assert.ok(skips(failed, 'a'), 'a failure on the second tree keeps the first tree passed');
  assert.ok(!skips(failed, 'b'));
}

export function testRowsKeptByAnEarlierRunAreNotFaultedAsMissing(): void {
  const path = 'res://tests/wide_test.gd';
  const handed: HandedSuite[] = [{ path, cases: ['test_c'], rows: { test_c: { besides: [0, 1] } } }];
  const printed = readRun(
    [
      `Run Test Suite: ${path}`,
      ...[2, 3].map((row) => caseLine(path, `test_c:${String(row)} (${String(row)})`, 'PASSED', '1s 0ms')),
      'Statistics: 2 test cases | PASSED 3s 0ms',
    ].join('\n'),
  );
  assert.deepEqual(
    rowsAcross([{ handed, printed }]).map((fault) => fault.fault),
    [`${path} > test_c did not run row 0, row 1 in any of the 1 engines its rows were dealt to`],
    'rows no engine ran are a fault',
  );
  assert.deepEqual(
    rowsAcross([{ handed, printed }], new Map([[`${path} > test_c`, [0, 1]]])),
    [],
    'unless an earlier run kept them as passed',
  );
  const none = readRun([`Run Test Suite: ${path}`, 'Statistics: 0 test cases | PASSED 0s 0ms'].join('\n'));
  assert.deepEqual(
    rowsAcross([{ handed, printed: none }], new Map([[`${path} > test_c`, [0, 1]]])),
    [],
    'an engine left only kept rows runs none and is no fault',
  );
  assert.deepEqual(
    rowsAcross([{ handed, printed: none }]).map((fault) => fault.fault),
    [`${path} > test_c ran in none of the 1 engines its rows were dealt to`],
    'which is one when nothing was kept',
  );
}
