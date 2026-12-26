import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { HIDDEN_DESKTOP, windowedDesktop } from '../../src/desktop.js';
import { Refusal } from '../../src/errors.js';
import { ProjectScripts } from '../../src/project-scripts.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { dealt, type EnginePlan, windowedEnginesFor } from '../../src/suite-engine-plans.js';
import { Shares } from '../../src/suite-share-queue.js';
import { cheapestFirst, type Unit } from '../../src/suite-units.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

export function testASuiteDeclarationCanNameAClassConstant(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-declared-'));
  const suite = (head: string, extendsAs = 'GdUnitTestSuite'): string =>
    `extends ${extendsAs}\n${head}\n\nfunc test_one() -> void:\n\tpass\n`;
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'addons/gdUnit4/src/GdUnitTestSuite.gd': 'class_name GdUnitTestSuite\nextends Node\n',
      'tests/game_fixture.gd':
        'class_name GameFixture\nextends RefCounted\n\nconst NEEDS_WINDOW: bool = true\nconst KEPT := true\n' +
        'const QUIET: bool = false  # this game runs headless\nconst LOOSE: bool = NEEDS_WINDOW\n',
      'tests/main_test.gd': suite(
        'const GDHARNESS_NEEDS_WINDOW: bool = GameFixture.NEEDS_WINDOW\nconst GDHARNESS_TOGETHER := GameFixture.KEPT',
      ),
      'tests/quiet_test.gd': suite('const GDHARNESS_NEEDS_WINDOW: bool = GameFixture.QUIET  # per game'),
      'tests/child_test.gd': suite('', '"res://tests/main_test.gd"'),
      'refused/unknown_test.gd': suite('const GDHARNESS_NEEDS_WINDOW: bool = MissingFixture.NEEDS_WINDOW'),
      'refused/inherits_test.gd': suite('', '"res://refused/unknown_test.gd"'),
      'refused/absent_test.gd': suite('const GDHARNESS_NEEDS_WINDOW: bool = GameFixture.ABSENT'),
      'refused/loose_test.gd': suite('const GDHARNESS_TOGETHER: bool = GameFixture.LOOSE'),
      'refused/expression_test.gd': suite('const GDHARNESS_NEEDS_WINDOW: bool = not false'),
    });
    const scripts = new ProjectScripts(project);
    assert.deepEqual(
      scripts.suitesUnder(['res://tests']).map((one) => [one.path, one.windowed, one.headless, one.together]),
      [
        ['res://tests/child_test.gd', true, false, true],
        ['res://tests/main_test.gd', true, false, true],
        ['res://tests/quiet_test.gd', false, true, false],
      ],
      'a constant of a class is read as its literal, in the suite and through what it extends',
    );
    const refusals: [string, string][] = [
      [
        'res://refused/unknown_test.gd',
        'res://refused/unknown_test.gd declares GDHARNESS_NEEDS_WINDOW as MissingFixture.NEEDS_WINDOW, and no script in the project declares class_name MissingFixture.',
      ],
      [
        'res://refused/inherits_test.gd',
        'res://refused/unknown_test.gd, which res://refused/inherits_test.gd extends, declares GDHARNESS_NEEDS_WINDOW as MissingFixture.NEEDS_WINDOW, and no script in the project declares class_name MissingFixture.',
      ],
      [
        'res://refused/absent_test.gd',
        'res://refused/absent_test.gd declares GDHARNESS_NEEDS_WINDOW as GameFixture.ABSENT, and res://tests/game_fixture.gd declares no ABSENT as true or false.',
      ],
      [
        'res://refused/loose_test.gd',
        'res://refused/loose_test.gd declares GDHARNESS_TOGETHER as GameFixture.LOOSE, and res://tests/game_fixture.gd declares no LOOSE as true or false, but as NEEDS_WINDOW.',
      ],
      [
        'res://refused/expression_test.gd',
        'res://refused/expression_test.gd declares GDHARNESS_NEEDS_WINDOW as not false, which gdharness cannot read before the run. Declare it as true or false, or as <ClassName>.<CONSTANT> naming a constant declared true or false.',
      ],
    ];
    for (const [path, message] of refusals) {
      assert.throws(
        () => scripts.suite(path),
        (error: unknown) => error instanceof Refusal && error.message === message,
        `${path} is refused with: ${message}`,
      );
    }
    assert.throws(
      () => scripts.suitesUnder(['res://refused']),
      Refusal,
      'and a search meeting one is refused',
    );
  } finally {
    sweep(project);
  }
}

export function testWindowedSuitesAreDealtOverWindowedEngines(): void {
  const unit = (name: string, windowed: boolean): Unit => ({
    suite: `res://tests/${name}_test.gd`,
    cases: ['test_one'],
    cost: 100,
    timed: true,
    windowed,
    accessible: false,
    headless: !windowed,
  });
  const windowed = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => unit(name, true));
  const all = [...windowed, unit('h1', false), unit('h2', false)];
  const declaredOf = (units: readonly Unit[]): Map<string, readonly string[]> =>
    new Map(units.map((one) => [one.suite, one.cases]));
  const windowedPlans = (plans: readonly EnginePlan[]): EnginePlan[] => plans.filter((plan) => plan.windowed);

  const many = windowedPlans(dealt(all, declaredOf(all), 3, Number.POSITIVE_INFINITY));
  assert.deepEqual(
    many.map((plan) => plan.lane),
    [0, 1, 2],
    'six windowed suites and three engines make three windowed engines, each in a lane of its own',
  );
  assert.deepEqual(
    many.flatMap((plan) => plan.suites.map((suite) => suite.path)).toSorted(),
    windowed.map((one) => one.suite).toSorted(),
    'and between them they hold every windowed suite once',
  );
  assert.deepEqual(
    many.map((plan) => plan.suites.length),
    [2, 2, 2],
    'dealt evenly',
  );
  assert.equal(
    windowedPlans(dealt(all, declaredOf(all), 1, Number.POSITIVE_INFINITY)).length,
    1,
    'a run of one engine keeps the windowed suites in one',
  );
  assert.equal(
    windowedPlans(dealt(all, declaredOf(all), 3)).length,
    1,
    'a platform allowing one windowed engine keeps them in one',
  );
  assert.equal(windowedEnginesFor('linux'), 1, 'Linux has one display for every window');
  assert.equal(windowedEnginesFor('darwin'), 1, 'and so does macOS');
  assert.equal(windowedEnginesFor('win32'), 3, 'Windows gives each its own desktop, and three share one GPU');

  const shares = new Shares(all, declaredOf(all), 3, Number.POSITIVE_INFINITY);
  const drawn = [shares.next(0), shares.next(1), shares.next(2)];
  assert.deepEqual(
    drawn.map((plan) => plan?.windowed),
    [true, true, true],
    'shares hand each of the first three lanes a windowed part',
  );
  assert.deepEqual(
    drawn.map((plan) => plan?.suites.length),
    [1, 1, 1],
    'each the slowest suite alone, so a lane ending early takes the next',
  );
  assert.equal(shares.next(0)?.windowed, false, 'and what follows is headless');
  const alone = new Shares(all, declaredOf(all), 1, Number.POSITIVE_INFINITY);
  const aloneTook: number[] = [];
  for (let plan = alone.next(0); plan?.windowed === true; plan = alone.next(0)) {
    aloneTook.push(plan.suites.length);
    alone.ended(plan);
  }
  assert.deepEqual(aloneTook, [1, 1, 1, 1, 1, 1], 'one lane takes the windowed suites a share at a time');

  const desktops = [0, 1, 2].map(windowedDesktop);
  assert.equal(desktops[0], HIDDEN_DESKTOP, 'the first lane keeps the shared desktop');
  assert.equal(new Set(desktops).size, 3, 'and every lane has a desktop of its own');
}

export function testAnEngineRunsTheCheapEndOfItsUnitsFirst(): void {
  const unit = (name: string, cost: number, windowed = false, cases = ['test_one'], row?: number): Unit => ({
    suite: `res://tests/${name}_test.gd`,
    cases,
    ...(row === undefined ? {} : { row: { index: row, rest: false } }),
    cost,
    timed: true,
    windowed,
    accessible: false,
    headless: !windowed,
  });
  const declaredOf = (units: readonly Unit[]): Map<string, readonly string[]> =>
    new Map(units.map((one) => [one.suite, one.cases]));
  const named = (plan: EnginePlan): string[] =>
    plan.suites.map((one) => one.path.replace('res://tests/', '').replace('_test.gd', ''));

  const lone = [unit('big', 20), unit('a', 1), unit('b', 1), unit('c', 1)];
  const [only] = dealt(lone, declaredOf(lone), 1);
  assert.deepEqual(only && named(only), ['a', 'b', 'c', 'big'], 'a lane dealt a 20 s unit runs it last');
  assert.equal(only?.cost, 23, 'and its total is what it was');

  const many = [unit('s20', 20), unit('s9', 9), unit('s8', 8), unit('s3', 3), unit('s2', 2), unit('s1', 1)];
  const lanes = dealt(many, declaredOf(many), 3);
  assert.deepEqual(
    lanes.map((plan) => [plan.lane, plan.cost]),
    [
      [0, 20],
      [1, 12],
      [2, 11],
    ],
    'units go slowest first to the lane with least, so every lane keeps its total',
  );
  assert.deepEqual(
    lanes.map(named),
    [['s20'], ['s1', 's2', 's9'], ['s3', 's8']],
    'and each lane runs its cheapest suite first',
  );

  const mixed = [unit('w1', 4, true), unit('w2', 2, true), unit('h1', 10), unit('h2', 1), unit('h3', 2)];
  const [window, after] = dealt(mixed, declaredOf(mixed), 1);
  assert.deepEqual(
    [window?.windowed, window && named(window), after?.windowed, after && named(after)],
    [true, ['w2', 'w1'], false, ['h2', 'h3', 'h1']],
    'the windowed engine and the headless one after it in its lane each order their own units',
  );

  const declared = ['test_a', 'test_b'];
  const split = [
    unit('x', 1, false, ['test_b']),
    unit('x', 5, false, ['test_a']),
    unit('y', 3),
    unit('z', 4, false, ['test_a'], 1),
    unit('z', 0.5, false, ['test_a'], 0),
  ];
  const along = new Map([...declaredOf(split), ['res://tests/x_test.gd', declared]]);
  assert.deepEqual(
    cheapestFirst(split, along).map((one) => [one.suite.slice(12, 13), one.cases[0], one.row?.index]),
    [
      ['y', 'test_one', undefined],
      ['z', 'test_a', 0],
      ['z', 'test_a', 1],
      ['x', 'test_a', undefined],
      ['x', 'test_b', undefined],
    ],
    'a suite splits no further than its total, and its later cheaper case stays after the earlier',
  );

  const ties = [
    unit('c', 2),
    unit('a', 2),
    unit('b', 2),
    unit('m', 1, false, ['test_a'], 1),
    unit('m', 1, false, ['test_a'], 0),
  ];
  const reference = cheapestFirst(ties, declaredOf(ties));
  const turned = [2, 4, 0, 3, 1].map((at) => ties.at(at) ?? unit('missing', 0));
  for (const shuffled of [ties.toReversed(), turned]) {
    assert.deepEqual(
      cheapestFirst(shuffled, declaredOf(ties)),
      reference,
      'a plan is the same in any input order',
    );
  }
  assert.deepEqual(
    reference.map((one) => [one.suite.slice(12, 13), one.row?.index]),
    [
      ['a', undefined],
      ['b', undefined],
      ['c', undefined],
      ['m', 0],
      ['m', 1],
    ],
    'equal costs order by path, then row',
  );

  const queue = [30, 25, 20, 15, 10, 5].map((cost) => unit(`s${String(cost)}`, cost));
  const shares = new Shares(queue, declaredOf(queue), 2);
  const drawn: string[][] = [];
  for (let share = shares.next(0); share !== null; share = shares.next(0)) {
    drawn.push(named(share));
  }
  assert.deepEqual(
    drawn,
    [['s30'], ['s25'], ['s20'], ['s15'], ['s10'], ['s5']],
    'each share holds the slowest suite left, since none beside it fits in its cost',
  );

  const windowedUnits = [unit('w1', 45, true), unit('w2', 5, true), unit('w3', 0.02, true)];
  const headlessUnits = [0.3, 0.4, 0.1, 55.019999999999996].map((cost, at) => unit(`h${String(at)}`, cost));
  const lanesFor = (all: readonly Unit[]): string[][] =>
    dealt(all, declaredOf(all), 3).map((plan) => [String(plan.lane), ...named(plan)]);
  assert.deepEqual(
    lanesFor([...windowedUnits.toReversed(), ...headlessUnits]),
    lanesFor([...windowedUnits, ...headlessUnits]),
    'a plan is the same whichever order the windowed units come in',
  );

  const rowUnits = [1, 0, 3, 2].map((index) => ({
    ...unit('rows', 10 - index * 3, false, ['test_m'], index),
    row: { index, rest: index === 3 },
  }));
  const holdingTheRest = dealt(rowUnits, declaredOf(rowUnits), 3).flatMap((plan) =>
    plan.suites.flatMap((suite) => (suite.rows?.['test_m'] ? [suite.rows['test_m']] : [])),
  );
  assert.deepEqual(
    holdingTheRest.filter((share) => 'besides' in share),
    [{ besides: [0, 1] }],
    'the engine taking the last row lists the others sorted',
  );
}

export function testAnEngineRunsItsSuitesCheapestFirstInTheGame(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('cheapest-first regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-cheap-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-slots-'));
  try {
    const marker = join(project, 'order.txt').replaceAll('\\', '/');
    const suite = (name: string): string =>
      `extends GdUnitTestSuite\n\nfunc test_${name}() -> void:\n\tvar file := FileAccess.open("${marker}", FileAccess.READ_WRITE if FileAccess.file_exists("${marker}") else FileAccess.WRITE)\n\tfile.seek_end()\n\tfile.store_line("${name}")\n\tfile.close()\n`;
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\nconfig/name="CheapFirst"\n',
      'tests/a_slow_test.gd': suite('a'),
      'tests/b_quick_test.gd': suite('b'),
      'tests/c_quick_test.gd': suite('c'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const gateTimes = join(project, 'gate', 'suite-times.json');
    mkdirSync(dirname(gateTimes), { recursive: true });
    writeFileSync(
      gateTimes,
      JSON.stringify({
        'res://tests/a_slow_test.gd': { seconds: 20, cases: { test_a: 20 } },
        'res://tests/b_quick_test.gd': { seconds: 1, cases: { test_b: 1 } },
        'res://tests/c_quick_test.gd': { seconds: 1, cases: { test_c: 1 } },
      }),
    );
    const ran = spawnSyncHidden(
      process.execPath,
      [
        'build/cli.js',
        'test',
        project,
        '--slots',
        slots,
        '--times',
        gateTimes,
        '--engines',
        '1',
        '--slot-count',
        '1',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, GODOT_PATH: godotPath },
        timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      },
    );
    assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
    assert.deepEqual(
      readFileSync(join(project, 'order.txt'), 'utf8').split('\n').filter(Boolean),
      ['b', 'c', 'a'],
      'the engine ran the 1 s suites before the 20 s one it was dealt first',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
  }
}
