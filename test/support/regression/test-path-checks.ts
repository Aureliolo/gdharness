import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testPathsIn } from '../../../src/server/test-paths.js';

export function checkTestPathsGiven(): void {
  const inProject = mkdtempSync(join(tmpdir(), 'gdharness-test-paths-'));
  try {
    assert.deepEqual(
      testPathsIn(inProject, undefined),
      { ok: true, value: ['res://tests', 'res://test'] },
      'both, when neither is there, so the refusal names each',
    );
    mkdirSync(join(inProject, 'tests'));
    assert.deepEqual(
      testPathsIn(inProject, undefined),
      { ok: true, value: ['res://tests'] },
      'where gdharness test looks, and only what is there',
    );
    mkdirSync(join(inProject, 'test'));
    assert.deepEqual(testPathsIn(inProject, ''), { ok: true, value: ['res://tests', 'res://test'] });
    assert.deepEqual(testPathsIn(inProject, 'tests/'), { ok: true, value: ['res://tests'] });
    assert.deepEqual(
      testPathsIn(inProject, ['tests/a_test.gd', 'res://tests/b_test.gd', 'tests/a_test.gd', 'other']),
      { ok: true, value: ['res://tests/a_test.gd', 'res://tests/b_test.gd', 'res://other'] },
    );
    assert.deepEqual(
      testPathsIn(inProject, ['tests/deep/a_test.gd', 'tests_more/b_test.gd', 'tests']),
      { ok: true, value: ['res://tests_more/b_test.gd', 'res://tests'] },
      'a suite inside a listed directory goes, and a directory whose name only starts the same stays',
    );
    for (const [given, reason] of [
      [[], /^path is an empty list/],
      [['tests/a_test.gd', 5], /^path\[1\] is 5, not a suite file/],
      [['tests/a_test.gd', ' '], /^path\[1\] is empty, not a suite file/],
      [['tests/a_test.gd', '../elsewhere/b_test.gd'], /outside the project/],
    ] as const) {
      const refused = testPathsIn(inProject, given);
      assert.ok(!refused.ok, `${JSON.stringify(given)} is refused`);
      assert.match(refused.reason, reason);
    }
  } finally {
    rmSync(inProject, { recursive: true, force: true });
  }
}
