import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { areaFiles, declaredCases, regressionCases } from '../support/regression/cases.js';
import { REGRESSION_SECONDS, regressionPart, UNMEASURED_SECONDS } from '../support/shards.js';

const CI_PARTS = 10;

const MACOS_CI_PARTS = 8;

const CI_BUDGET_SECONDS = 1200;

export async function testRegressionPartsCoverEveryTestOnceAndBalance(): Promise<void> {
  const names = (await regressionCases()).map((test) => test.name);
  const stale = Object.keys(REGRESSION_SECONDS).filter((name) => !names.includes(name));
  assert.deepEqual(stale, [], 'every name weighted is a regression an area file exports');
  const heaviest = Math.max(...Object.values(REGRESSION_SECONDS));
  const weight = (name: string): number => REGRESSION_SECONDS[name] ?? UNMEASURED_SECONDS;
  const loadsOf = (parts: number): number[] =>
    Array.from({ length: parts }, (_unused, at) =>
      regressionPart(names, at + 1, parts).reduce((total, name) => total + weight(name), 0),
    );
  for (const parts of [1, 2, 3, 4, 5, MACOS_CI_PARTS, CI_PARTS]) {
    const split = Array.from({ length: parts }, (_unused, at) => regressionPart(names, at + 1, parts));
    const covered = split.flat();
    assert.equal(covered.length, names.length, `${parts} parts hold each regression once`);
    assert.deepEqual([...covered].toSorted(), [...names].toSorted(), `${parts} parts hold every regression`);
    const loads = loadsOf(parts);
    assert.ok(
      Math.max(...loads) - Math.min(...loads) <= heaviest,
      `${parts} parts within the heaviest regression of each other: ${loads.join(', ')}`,
    );
  }
  const weights = { a: 20, b: 1, c: 20, d: 1 };
  assert.deepEqual(regressionPart(['a', 'b', 'c', 'd'], 1, 2, weights), ['a', 'b']);
  assert.deepEqual(regressionPart(['a', 'b', 'c', 'd'], 2, 2, weights), ['c', 'd']);

  assert.ok(
    Math.max(...loadsOf(CI_PARTS)) <= CI_BUDGET_SECONDS * 0.8,
    `${CI_PARTS} parts fit four fifths of ${CI_BUDGET_SECONDS}s: ${loadsOf(CI_PARTS).join(', ')}`,
  );
}

export async function testEveryFixtureIsCalled(): Promise<void> {
  const reached = (await regressionCases()).map((test) => test.name);
  assert.deepEqual(reached, [...new Set(reached)], 'no regression is exported twice');
  const declared = areaFiles().flatMap((name) =>
    declaredCases(readFileSync(join('test/regressions', name), 'utf8')),
  );
  assert.deepEqual(
    declared.filter((name) => !reached.includes(name)),
    [],
    'every case an area file declares is exported',
  );
  const helpers = readdirSync('test/support/regression').flatMap((name) =>
    declaredCases(readFileSync(join('test/support/regression', name), 'utf8')),
  );
  assert.deepEqual(helpers, [], 'no support helper is named like a case');
}
