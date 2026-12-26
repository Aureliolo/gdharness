import assert from 'node:assert/strict';
import { COMPILED_SAID, judgeCompile, judgeEngine } from '../../src/suite-judge.js';
import { cannedRun, caseLine, readRun, S_TEST } from '../support/regression/console-reports.js';

export function testTheCompileCheckAndUnattributedFaultsAreJudged(): void {
  const compiled = (lines: readonly string[], code = 0): string[] =>
    judgeCompile(readRun(`${lines.join('\n')}\n`), { code, signal: null, ended: null });
  assert.deepEqual(
    compiled(['Godot Engine v4.7.2.stable.official', COMPILED_SAID]),
    [],
    'every script compiled',
  );
  assert.deepEqual(
    compiled(['Godot Engine v4.7.2.stable.official']),
    ['it never said it had compiled them'],
    'an engine that stopped before the end',
  );
  const broken = compiled([
    'Godot Engine v4.7.2.stable.official',
    'SCRIPT ERROR: Parse Error: Function "nowhere_at_all()" not found in base self.',
    '   at: GDScript::reload (res://wreck.gd:6)',
    COMPILED_SAID,
  ]);
  assert.equal(broken.length, 1, broken.join(' | '));
  assert.match(broken[0] ?? '', /^an engine error: .*nowhere_at_all/, broken.join(' | '));
  assert.deepEqual(compiled([COMPILED_SAID], 1), ['the engine exited 1'], 'and a failing exit');

  const handed = {
    suites: [{ path: S_TEST, cases: ['test_a', 'test_p'] }],
    expected: { errors: {}, warnings: {} },
  };
  const ran = (extra: readonly string[]): string => {
    const lines = cannedRun([
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
      ...[0, 1, 2].flatMap((row) => [
        caseLine(S_TEST, `test_p:${String(row)} (${String(row + 1)})`, 'STARTED'),
        caseLine(S_TEST, `test_p:${String(row)} (${String(row + 1)})`, 'PASSED', '3ms'),
      ]),
    ]).split('\r\n');
    lines.splice(1, 0, ...extra);
    return lines.join('\r\n');
  };
  const clean = judgeEngine(readRun(ran([])), handed, { code: 0, signal: null, ended: null });
  assert.equal(clean.passed, true, clean.faults.join(' | '));
  assert.equal(clean.unattributed, false, 'a clean engine');
  const outside = judgeEngine(
    readRun(ran(['ERROR: said before any suite', '   at: f (res://x.gd:1)'])),
    handed,
    {
      code: 0,
      signal: null,
      ended: null,
    },
  );
  assert.deepEqual(outside.passedSuites, [S_TEST], 'the suite itself passed');
  assert.equal(outside.unattributed, true, `but the error names no suite: ${outside.faults.join(' | ')}`);
}
