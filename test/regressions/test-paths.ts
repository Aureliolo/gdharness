import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scriptsToDiagnose } from '../../src/server/script-diagnostics.js';
import { testPathsIn } from '../../src/server/test-paths.js';
import { sweep } from '../support/sweep.js';

export function testTestPathsMatchTheFileSystemsCase(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-test-paths-case-'));
  const ignoresCase = process.platform === 'win32' || process.platform === 'darwin';
  try {
    mkdirSync(join(project, 'tests'));
    writeFileSync(join(project, 'tests', 'a_test.gd'), 'extends Node\n');
    writeFileSync(join(project, 'tests', 'a_tests.gd'), 'extends Node\n');
    assert.deepEqual(
      testPathsIn(project, ['tests/a_test.gd', 'tests/A_TEST.gd']),
      {
        ok: true,
        value: ignoresCase ? ['res://tests/a_test.gd'] : ['res://tests/a_test.gd', 'res://tests/A_TEST.gd'],
      },
      'one suite spelt in two cases, keeping the first spelling where case does not count',
    );
    assert.deepEqual(
      testPathsIn(project, ['tests/a_test.gd', 'tests/a_tests.gd']),
      { ok: true, value: ['res://tests/a_test.gd', 'res://tests/a_tests.gd'] },
      'two different suites both stay',
    );
    assert.deepEqual(
      testPathsIn(project, ['tests/a_test.gd', 'TESTS']),
      {
        ok: true,
        value: ignoresCase ? ['res://TESTS'] : ['res://tests/a_test.gd', 'res://TESTS'],
      },
      'a suite inside a folder spelt in another case is dropped where case does not count',
    );
    const refused = testPathsIn(project, ['tests/a_test.gd', null]);
    assert.ok(!refused.ok);
    assert.equal(refused.reason, 'path[1] is null, not a suite file or a directory in the project.');
    const scripts = scriptsToDiagnose(project, ['tests/a_test.gd', null]);
    assert.ok(!scripts.ok);
    assert.equal(scripts.reason, 'scriptPath[1] is null, not a script or a folder in the project.');
  } finally {
    sweep(project);
  }
}
