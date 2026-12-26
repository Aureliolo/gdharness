import assert from 'node:assert/strict';
import { exitNamed } from '../../src/engine-end.js';
import { howItEnded } from '../../src/engine-run.js';
import { COMPILED_SAID, judgeCompile, judgeEngine } from '../../src/suite-judge.js';
import { cannedRun, caseLine, readRun, S_TEST } from '../support/regression/console-reports.js';

export function testACrashIsReadFromTheCrashHandlersReport(): void {
  const handed = {
    suites: [{ path: S_TEST, cases: ['test_a', 'test_b'] }],
    expected: { errors: {}, warnings: {} },
  };
  const report = (build: string, frames: readonly string[]): string[] => [
    '================================================================',
    'CrashHandlerException: Program crashed with signal 11',
    `Engine version: Godot Engine v4.7.2.stable.official (${build})`,
    'Dumping the backtrace. Please include this when reporting the bug on: https://github.com/godotengine/godot/issues',
    'Load address: 7ff557fc0000',
    '[1] 7ff69c094d61 (main+40d4d61) - no debug info in PE/COFF executable',
    ...frames.map(
      (frame, at) => `[${String(at + 2)}] 7ff69baeb734 (${frame}) - no debug info in PE/COFF executable`,
    ),
    '-- END OF C++ BACKTRACE --',
    '================================================================',
  ];
  const ran = (...after: string[]): string =>
    [
      'Godot Engine v4.7.2.stable.official - https://godotengine.org',
      `\u001b[38;2;0;206;209mRun Test Suite: \u001b[0m\u001b[38;2;250;235;215m${S_TEST}\u001b[0m`,
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '5ms'),
      caseLine(S_TEST, 'test_b', 'STARTED'),
      ...after,
    ].join('\r\n');
  const exited5 = { code: 5, signal: null, ended: null, freeBytes: 2.5 * 1024 ** 3 };
  const during = `while ${S_TEST} > test_b ran`;
  const overflow = `the engine's call queue overflowed ${during}: something queued deferred calls without end within one frame, most often a layout that changes the size it is laid out from in a deferred handler, so the frame never ends`;

  const official = 'ed1daf0bf001b61586d9930840f2f1394092c079';
  const queueFrames = ['main+3b2b734', 'main+3e0f4aa', 'main+3e1082a', 'main+3e0e831'];
  const inTheReport = judgeEngine(readRun(ran(...report(official, queueFrames))), handed, exited5).faults;
  assert.ok(
    inTheReport.includes(
      `the engine crashed ${during}, its crash handler reporting signal 11, with 2.5 GB of memory free as it ended`,
    ),
    inTheReport.join('\n'),
  );
  const exited0 = { code: 0, signal: null, ended: null };
  const reportedBesideZero = judgeEngine(readRun(ran(...report(official, queueFrames))), handed, exited0);
  assert.ok(
    reportedBesideZero.faults.includes(`the engine crashed ${during}, its crash handler reporting signal 11`),
    reportedBesideZero.faults.join('\n'),
  );
  assert.deepEqual(
    judgeCompile(readRun([COMPILED_SAID, ...report(official, queueFrames)].join('\r\n')), exited0),
    ['the engine crashed, its crash handler reporting signal 11'],
    'and a compile check that crashed after compiling is no clean one',
  );
  assert.ok(
    inTheReport.includes(`${overflow}, and the engine crashed reporting the overflow`),
    inTheReport.join('\n'),
  );
  assert.ok(!inTheReport.some((fault) => fault.includes('quit(5)')), inTheReport.join('\n'));
  const unsignalled = report(official, []).map((line) =>
    line.replace('Program crashed with signal 11', 'Program crashed'),
  );
  const exception = judgeEngine(readRun(ran(...unsignalled)), handed, exited5).faults;
  assert.deepEqual(
    exception.filter((fault) => fault.startsWith('the engine')),
    [`the engine crashed ${during}, with 2.5 GB of memory free as it ended`],
    exception.join('\n'),
  );

  const elsewhere = judgeEngine(readRun(ran(...report('0'.repeat(40), queueFrames))), handed, exited5).faults;
  assert.ok(
    elsewhere.some((fault) => fault.startsWith(`the engine crashed ${during}`)),
    elsewhere.join('\n'),
  );
  assert.ok(!elsewhere.some((fault) => fault.includes('call queue')), elsewhere.join('\n'));
  const oneFrame = judgeEngine(readRun(ran(...report(official, ['main+3e0f4aa']))), handed, exited5).faults;
  assert.ok(!oneFrame.some((fault) => fault.includes('call queue')), oneFrame.join('\n'));

  const silence = 'the engine printed nothing for 60 s';
  const endless = judgeEngine(readRun(ran('Object was deleted while awaiting a callback.')), handed, {
    code: null,
    signal: null,
    ended: silence,
  }).faults;
  assert.ok(endless.includes(silence), endless.join('\n'));
  assert.ok(endless.includes(overflow), endless.join('\n'));
}

export function testAWindowsExitStatusIsNamedTheSameEverywhere(): void {
  const statuses: readonly [number, string, string][] = [
    [0xc0000005, 'STATUS_ACCESS_VIOLATION', 'a crash on an access violation'],
    [0xc00000fd, 'STATUS_STACK_OVERFLOW', 'a crash on a stack overflow'],
    [0xc0000374, 'STATUS_HEAP_CORRUPTION', 'a crash on a corrupted heap'],
    [0xc0000017, 'STATUS_NO_MEMORY', 'a crash with no memory left'],
    [0xc0000142, 'STATUS_DLL_INIT_FAILED', 'a start that failed in a library it needs'],
    [
      0xc06d007e,
      'a module that could not be found (VcppException)',
      'a start that failed on a missing module',
    ],
  ];
  for (const [code, name, meaning] of statuses) {
    const hex = `0x${code.toString(16).toUpperCase()}`;
    assert.equal(exitNamed(code), `${hex} (${name})`, `the judge names ${hex}`);
    assert.equal(exitNamed(Math.trunc(code)), `${hex} (${name})`, `and ${hex} signed`);
    assert.equal(
      howItEnded({ exitCode: code, exitSignal: null, failure: null }),
      `exit code ${hex}, ${meaning}`,
      `a sentence about the run names ${hex}`,
    );
  }
  assert.equal(exitNamed(0xc0000123), '3221225763', 'a status neither names is left as a number');
  assert.equal(
    howItEnded({ exitCode: 0xc0000123, exitSignal: null, failure: null }),
    'exit code 0xC0000123, a Windows error status',
  );
}

export function testAnEnginesEndIsJudgedByItsSignalItsOrphansAndItsVersion(): void {
  const handed = {
    suites: [{ path: S_TEST, cases: ['test_a'] }],
    expected: { errors: {}, warnings: {} },
  };
  const passing = [caseLine(S_TEST, 'test_a', 'STARTED'), caseLine(S_TEST, 'test_a', 'PASSED', '5ms')];
  const printed = readRun(cannedRun(passing, 'PASSED', 1));
  const judged = (end: Partial<{ code: number | null; signal: string | null; ended: string | null }>) =>
    judgeEngine(printed, handed, { code: null, signal: null, ended: null, ...end });
  assert.deepEqual(judged({ signal: 'SIGSEGV' }).faults, ['the engine was ended by SIGSEGV']);
  assert.deepEqual(judged({}).faults, ['the engine was ended by a signal'], 'a signal that is not named');
  assert.deepEqual(
    judgeEngine(printed, handed, { code: null, signal: 'SIGSEGV', ended: null, freeBytes: 2.5 * 1024 ** 3 })
      .faults,
    ['the engine was ended by SIGSEGV, with 2.5 GB of memory free as it ended'],
  );
  assert.deepEqual(
    judged({ signal: 'SIGKILL', ended: 'it printed nothing for 30 s, so it was ended' }).faults,
    ['it printed nothing for 30 s, so it was ended'],
    'what gdharness ended it for is said instead of the signal that followed',
  );
  assert.deepEqual(judged({ code: 0 }).faults, [], 'an engine that exited 0 after passing');

  const orphan =
    'gdharness orphans: res://tests/s_test.gd > test_a left 2: Timer, Node "Board" of res://board.gd';
  const leaking = readRun(cannedRun([...passing, orphan], 'PASSED', 1));
  const left = judgeEngine(leaking, handed, { code: 101, signal: null, ended: null });
  assert.deepEqual(
    [left.faults, left.passedSuites, left.passed],
    [
      [
        `${S_TEST} > test_a left 2 nodes neither freed nor in the tree, which gdUnit4 counts as orphans: Timer, Node "Board" of res://board.gd. Free each one, or make it with auto_free(), which frees it once the case is over.`,
      ],
      [],
      false,
    ],
    'the orphans the runner named explain gdUnit4 ending on 101, so the exit adds no fault',
  );
  const other = 'res://tests/other_test.gd';
  const statistics = (orphans: number) =>
    `Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | ${String(orphans)} orphans | PASSED 400ms`;
  const twoSuites = {
    ...handed,
    suites: [...handed.suites, { path: other, cases: ['test_b'] }],
  };
  const countedOn = (...named: string[]) =>
    judgeEngine(
      readRun(
        [
          'Godot Engine v4.7.2.stable.official - https://godotengine.org',
          `Run Test Suite: ${S_TEST}`,
          ...passing,
          ...named,
          statistics(4),
          `Run Test Suite: ${other}`,
          caseLine(other, 'test_b', 'STARTED'),
          caseLine(other, 'test_b', 'PASSED', '5ms'),
          statistics(0),
        ].join('\r\n'),
      ),
      twoSuites,
      { code: 101, signal: null, ended: null },
    );
  const unnamed = countedOn();
  assert.deepEqual(
    [unnamed.faults, unnamed.passedSuites, unnamed.unattributed],
    [
      [
        `${S_TEST} left 4 nodes neither freed nor in the tree, which gdUnit4 counts as orphans, and none was still there to be named. Free each one, or make it with auto_free(), which frees it once the case is over.`,
      ],
      [other],
      false,
    ],
    'orphans gdUnit4 counted and the runner could not name are put on their suite alone',
  );
  assert.deepEqual(countedOn(orphan).faults, left.faults, 'a suite whose orphans are named is named once');
  assert.deepEqual(
    judged({ code: 101 }).faults,
    ["the engine exited 101 (gdUnit4's code for orphan nodes left behind)"],
    'a 101 with no orphan named is a fault of its own',
  );
  assert.deepEqual(
    judged({ code: 100 }).faults,
    ["the engine exited 100 (gdUnit4's code for a case that failed or errored)"],
    'and so is a 100 with no case failed',
  );

  const version = (said: string | null) =>
    judgeEngine(
      readRun(
        said === null
          ? cannedRun(passing, 'PASSED', 1).split('\r\n').slice(1).join('\r\n')
          : cannedRun(passing, 'PASSED', 1).replace('v4.7.2.stable.official', `v${said}`),
      ),
      { ...handed, godotVersion: '4.7.2' },
      { code: 0, signal: null, ended: null },
    ).faults;
  assert.deepEqual(version('4.7.2.stable.official'), [], 'a build of the version asked for');
  assert.deepEqual(version('4.6.1.stable.official'), [
    'the engine that ran is Godot 4.6.1.stable.official, not the 4.7.2 --godot-version asks for',
  ]);
  assert.deepEqual(version(null), [
    'the engine printed no version as it started, so it cannot be told to be Godot 4.7.2',
  ]);

  const compiled = (lines: readonly string[]) => readRun(`${lines.join('\n')}\n`);
  const compiledOk = [COMPILED_SAID];
  const none = { code: 0, signal: null, ended: null };
  assert.deepEqual(judgeCompile(compiled(compiledOk), none), [], 'a clean compile');
  assert.deepEqual(judgeCompile(compiled(compiledOk), { code: null, signal: 'SIGKILL', ended: null }), [
    'the engine was ended by SIGKILL',
  ]);
  assert.deepEqual(judgeCompile(compiled(compiledOk), { code: null, signal: null, ended: null }), [
    'the engine was ended by a signal',
  ]);
  assert.deepEqual(judgeCompile(compiled(compiledOk), { code: 0xc0000005, signal: null, ended: null }), [
    'the engine exited 0xC0000005 (STATUS_ACCESS_VIOLATION)',
  ]);
  assert.deepEqual(
    judgeCompile(compiled(compiledOk), { code: 3, signal: null, ended: 'it ran past its limit' }),
    ['it ran past its limit'],
    'what ended it is said instead of its code',
  );
  assert.deepEqual(
    judgeCompile(compiled(['CrashHandlerException: Program crashed with signal 11', COMPILED_SAID]), none),
    ['the engine crashed, its crash handler reporting signal 11'],
    'a crash report beside an exit of 0',
  );
  assert.deepEqual(judgeCompile(compiled([]), none), ['it never said it had compiled them']);
  assert.deepEqual(judgeCompile(compiled([...compiledOk, 'ERROR: boom']), none), ['an engine error: boom']);
  assert.deepEqual(
    judgeCompile(compiled([...compiledOk, 'WARNING: 4 ObjectDB instances were leaked at exit.']), none),
    [
      'the engine exited holding what it should have freed: WARNING: 4 ObjectDB instances were leaked at exit.',
    ],
    'what the engine held at exit',
  );
}
