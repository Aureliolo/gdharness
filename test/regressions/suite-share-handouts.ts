import assert from 'node:assert/strict';
import { inTurns, roomFor } from '../../src/engine-lanes.js';
import { atOnceSaid, roomSaid, sharesSaid } from '../../src/suite-deal.js';
import { dealt } from '../../src/suite-engine-plans.js';
import { acrossSaid } from '../../src/suite-report.js';
import { Shares } from '../../src/suite-share-queue.js';
import type { Unit } from '../../src/suite-units.js';
import { quick, timedUnit } from '../support/regression/dealt-suites.js';

export function testAnUntimedSuiteIsNeverBatchedWithTimedOnes(): void {
  const unit = (name: string, cost: number, timed: boolean): Unit => ({
    suite: `res://tests/${name}_test.gd`,
    cases: ['test_a'],
    cost,
    timed,
    windowed: false,
    accessible: false,
    headless: true,
  });
  const units = [
    unit('others_b', 27, true),
    unit('reach', 1, true),
    unit('desk', 21, true),
    unit('mouse', 12, false),
  ];
  const shares = new Shares(units, new Map(units.map((u) => [u.suite, u.cases])), 2, 1, 40);
  const handed: string[][] = [];
  for (let plan = shares.next(0); plan !== null; plan = shares.next(0, 'headless')) {
    handed.push(plan.suites.map((s) => s.path));
  }
  assert.ok(
    handed.some((paths) => paths.length === 1 && paths[0]?.includes('mouse_test')),
    `the untimed suite is a share of its own: ${JSON.stringify(handed)}`,
  );
  assert.equal(handed.flat().length, 4, 'and every suite is handed out once');

  const guessed = ['a', 'b', 'c', 'd'].map((name) => unit(name, 1, false));
  const together = new Shares(guessed, new Map(guessed.map((u) => [u.suite, u.cases])), 2, 1, 40);
  assert.equal(
    together.next(0)?.suites.length,
    4,
    'a run with no recorded times keeps its small suites together',
  );
}

function handedToTheEnd(shares: Shares, reuse: 'headless' | { readonly accessible: boolean }): string[][] {
  const handed: string[][] = [];
  for (let plan = shares.next(0); plan !== null; plan = shares.next(0, reuse)) {
    handed.push(plan.suites.map((suite) => suite.path));
  }
  return handed;
}

const guess = (name: string): Unit => ({ ...timedUnit(name, 1), timed: false });
const guesses = (count: number): Unit[] =>
  Array.from({ length: count }, (_, at) => guess(`new${String(at).padStart(3, '0')}`));

export function testManyUntimedSuitesGoOutAFewSharesAtATime(): void {
  const timed = [30, 30, 0.5, 0.5].map((cost, at) => timedUnit(`old${String(at)}`, cost));
  const units = [...timed, ...guesses(200)];
  const shares = new Shares(units, new Map(units.map((u) => [u.suite, u.cases])), 4, 1, 40);
  const handed = handedToTheEnd(shares, 'headless');
  const kinds = handed.map((paths) => new Set(paths.map((path) => path.includes('/new'))));
  assert.ok(
    kinds.every((kind) => kind.size === 1),
    'no share holds both a timed suite and an untimed one',
  );
  const untimed = handed.filter((paths) => paths[0]?.includes('/new')).map((paths) => paths.length);
  assert.deepEqual(untimed.slice(0, 3), [25, 22, 20], 'an eighth of what is left, on 4 engines');
  assert.deepEqual(untimed.slice(-3), [1, 1, 1], 'and the last few one each');
  assert.ok(untimed.length < 40, `200 untimed suites go out in few shares: ${String(untimed.length)}`);
  assert.deepEqual(
    handed.flat().toSorted(),
    units.map((u) => u.suite).toSorted(),
    'every suite handed out once',
  );
}

export function testUntimedWindowedSuitesAreSharedByTheWindowedEngines(): void {
  const windowed = [timedUnit('old', 0.5), ...guesses(12)].map((unit) => ({ ...unit, windowed: true }));
  const sizes = (windowedMost: number): number[] => {
    const declared = new Map(windowed.map((u) => [u.suite, u.cases]));
    const shares = new Shares(windowed, declared, 4, windowedMost, 40);
    return handedToTheEnd(shares, { accessible: false }).map((paths) => paths.length);
  };
  assert.deepEqual(sizes(1), [6, 3, 2, 1, 1], 'one window takes half of what is left each time');
  assert.deepEqual(sizes(3), [2, 2, 2, 1, 1, 1, 1, 1, 1, 1], 'three windows take a sixth');
}

export function testTheSlowestSuiteLeftIsHandedToEachSlotAsItFrees(): void {
  const quickDeclared = new Map(quick.map((u) => [u.suite, u.cases]));
  const starts = [0, 0, 121];
  const start = 5;
  const handed: Array<[number, boolean, string[]]> = [];
  const shares = new Shares(quick, quickDeclared, starts.length);
  const free = [...starts];
  for (;;) {
    const lane = free.indexOf(Math.min(...free));
    const plan = shares.next(lane);
    if (plan === null) {
      break;
    }
    handed.push([lane, plan.windowed, plan.suites.map((s) => s.path)]);
    free[lane] = (free[lane] ?? 0) + start + plan.cost;
  }
  assert.ok(shares.empty, 'nothing is left once next answers null');
  assert.equal(shares.next(0), null, 'and every lane asking after that is told so');
  const suiteNamed = (name: string): string => `res://tests/${name}_test.gd`;
  assert.deepEqual(
    handed,
    [
      [0, true, [suiteNamed('scene')]],
      [1, false, [suiteNamed('h0')]],
      [0, false, [suiteNamed('h1')]],
      [2, false, [suiteNamed('h2')]],
      [0, false, [suiteNamed('h3')]],
      [1, false, [suiteNamed('h4')]],
      [2, false, [suiteNamed('h5')]],
      [1, false, [suiteNamed('h6')]],
      [0, false, [suiteNamed('h7')]],
      [2, false, [suiteNamed('h8')]],
    ],
    'the windowed suite first and alone, then the slowest left, with cheaper ones beside it only where they fit in its cost',
  );
  assert.deepEqual(
    handed.flatMap(([, , suitePaths]) => suitePaths).toSorted(),
    quick.map((u) => u.suite).toSorted(),
    'every suite handed out once',
  );
  const staticEnd = Math.max(
    ...starts.map((at, lane) =>
      dealt(quick, quickDeclared, starts.length)
        .filter((plan) => plan.lane === lane)
        .reduce((end, plan) => end + start + plan.cost, at),
    ),
  );
  const sharedEnd = Math.max(...free);
  assert.ok(
    sharedEnd < staticEnd - 40,
    `shares end the run well before a deal made at the start: ${String(sharedEnd)} s against ${String(staticEnd)} s`,
  );
  const crumbs = [8, 7, 6, 5, 4].map((cost, index) => timedUnit(`c${String(index)}`, cost));
  const crumbShares = new Shares(crumbs, new Map(crumbs.map((u) => [u.suite, u.cases])), 4);
  assert.deepEqual(
    [crumbShares.next(0), crumbShares.next(1), crumbShares.next(2)].map((plan) => plan?.suites.length ?? 0),
    [1, 1, 1],
    'suites of 8, 7 and 6 s are a share each, the slowest first',
  );
}

export async function testTheRunLineSaysHowItsEnginesShareTheSlots(): Promise<void> {
  const memory = 'the machine has 5.7 GB of memory free';
  assert.equal(roomSaid(2, 1, 2, memory, 4), `, one at a time, since ${memory}`);
  assert.equal(roomSaid(3, 2, 3, memory, 4), `, 2 at a time, since ${memory}`);
  assert.equal(roomSaid(2, 2, 4, memory, 4), `, of the 4 asked for, since ${memory}`);
  assert.equal(roomSaid(2, 2, 3, memory, 4), `, of the 4 asked for, since ${memory}`);
  assert.equal(roomSaid(1, 1, 1, memory, 4), '', 'a run too small for a second lane was held by nothing');
  assert.equal(roomSaid(2, 1, 1, memory, 4), '', 'nor a windowed engine and the one following it');
  assert.equal(roomSaid(4, 4, 4, undefined, 4), '');
  assert.equal(atOnceSaid(4, 2), ', 2 at a time', 'four engines in two slots say how many run at once');
  assert.equal(atOnceSaid(2, 1), ', one at a time');
  assert.equal(atOnceSaid(3, 3), '', 'engines that all run at once need no word on it');

  assert.equal(
    sharesSaid(2, 3),
    '2 of the 3 slots this run uses were free as it began, so its engines are handed the suites a share at a time as each starts, and an engine starts as each slot comes free.',
  );
  assert.match(sharesSaid(1, 2), /^1 of the 2 slots this run uses was free as it began/);
  const engineAt = (began: number, seconds: number, windowed = false) => ({
    began,
    seconds,
    handedOn: false,
    plan: { windowed },
  });
  const handedAt = (began: number, seconds: number) => ({ ...engineAt(began, seconds), handedOn: true });
  assert.deepEqual(
    [
      acrossSaid([engineAt(0, 2), engineAt(2000, 1), engineAt(2500, 1)]),
      acrossSaid([engineAt(1000, 1), engineAt(0, 1)]),
      acrossSaid([engineAt(0, 2), engineAt(1000, 2)]),
      acrossSaid([engineAt(0, 1)]),
      acrossSaid([engineAt(0, 3), handedAt(3000, 1), handedAt(4000, 1), engineAt(0, 5, true)]),
      acrossSaid([engineAt(0, 2), handedAt(2000, 2), engineAt(0, 1), engineAt(1000, 1)]),
    ],
    [
      'across 3 engines (at most 2 at once)',
      'across 2 engines (at most 1 at once)',
      'across 2 engines',
      'across 1 engine',
      'across 2 engines over 4 shares (1 windowed)',
      'across 3 engines over 4 shares (at most 2 at once)',
    ],
    'one ending as the next begins is not two at once',
  );
  assert.match(sharesSaid(0, 4), /^None of the 4 slots this run uses were free as it began/);

  let going = 0;
  let most = 0;
  const turned = await inTurns([30, 10, 20, 5], 2, async (wait, index) => {
    going += 1;
    most = Math.max(most, going);
    await new Promise((settle) => {
      setTimeout(settle, wait);
    });
    going -= 1;
    return `${String(index)}:${String(wait)}`;
  });
  assert.deepEqual(turned, ['0:30', '1:10', '2:20', '3:5'], 'every answer in the order given');
  assert.equal(most, 2, 'two at a time and no more');

  assert.deepEqual(roomFor(2, 16), { engines: 2, held: undefined }, 'room for what was asked');
  assert.deepEqual(
    roomFor(4, 2),
    { engines: 2, held: 'the machine has 2 processors' },
    'and processors hold it below what was asked',
  );
  assert.deepEqual(roomFor(3, 0), { engines: 1, held: 'the machine has 0 processors' }, 'and never to none');
}
