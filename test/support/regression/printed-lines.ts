import { caseLine } from './console-reports.js';

export function tenSuitesPrinted(): { text: string; suites: { path: string; cases: string[] }[] } {
  const suites = Array.from({ length: 10 }, (_suite, at) => ({
    path: `res://tests/s${String(at)}_test.gd`,
    cases: Array.from({ length: 20 }, (_, index) => `test_${String(index).padStart(2, '0')}`),
  }));
  const lines = ['Godot Engine v4.7.2.stable.official - https://godotengine.org'];
  for (const suite of suites) {
    lines.push(
      `\u001b[38;2;0;206;209mRun Test Suite: \u001b[0m\u001b[38;2;250;235;215m${suite.path}\u001b[0m`,
    );
    for (const name of suite.cases) {
      lines.push(
        caseLine(suite.path, name, 'STARTED'),
        `frame of ${name}`,
        caseLine(suite.path, name, 'PASSED', '5ms'),
      );
    }
    lines.push(
      `\u001b[38;2;30;144;255mStatistics:\u001b[0m 20 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 1s 30ms`,
    );
  }
  lines.push('', 'Executed test suites: (10/10)', 'Executed test cases : (200/200)', ' Exit code: 0');
  return { text: lines.join('\r\n'), suites };
}

export function engineErrors(said: string, times: number): string[] {
  return Array.from({ length: times }, () => [
    `ERROR: ${said}`,
    '   at: push_error (core/variant/variant_utility.cpp:1024)',
  ]).flat();
}
