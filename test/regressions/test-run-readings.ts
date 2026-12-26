import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { failedOnPushErrors } from '../../src/declared-errors.js';
import { gdUnitFailsOnPushErrors } from '../../src/project-settings.js';
import { funcOf, secondsOf } from '../../src/run-printed.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { silenceWhile, spawnedSaid } from '../../src/suite-engine.js';
import { judgeEngine } from '../../src/suite-judge.js';
import { startsSaid } from '../../src/suite-report.js';
import { planningSaid } from '../../src/suite-run.js';
import type { SuiteTimes } from '../../src/suite-times.js';
import { cannedRun, caseLine, readRun, S_TEST } from '../support/regression/console-reports.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { memoryEngine, memoryProject } from '../support/regression/stand-in-engines.js';
import { sweep } from '../support/sweep.js';

export function testAnEngineRunsStartAndSetUpAreReadApart(): void {
  const other = 'res://tests/other_test.gd';
  const printed = readRun(
    [
      'Godot Engine v4.7.2.stable.official - https://godotengine.org',
      'gdharness timing: started 2310 ms, compiled together 450 ms, autoloads up 1020 ms, tests found 610 ms, session hooks 10 ms, runner made 60 ms, first frame 90 ms, runner set up 40 ms, session began 30 ms',
      `Run Test Suite: ${S_TEST}`,
      `gdharness timing: ${S_TEST} loaded 120 ms, before 340 ms`,
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '8ms'),
      `Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 400ms`,
      `Run Test Suite: ${other}`,
      `Statistics: 0 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 5ms`,
    ].join('\r\n'),
  );
  assert.deepEqual(
    printed.started,
    {
      seconds: 2.31,
      compiledSeconds: 0.45,
      autoloadsSeconds: 1.02,
      foundSeconds: 0.61,
      hooksSeconds: 0.01,
      madeSeconds: 0.06,
      firstFrameSeconds: 0.09,
      setUpSeconds: 0.04,
      beganSeconds: 0.03,
    },
    'the engine start',
  );
  assert.deepEqual(
    [...printed.suites.values()].map((suite) => [suite.path, suite.setUp]),
    [
      [S_TEST, { loadSeconds: 0.12, beforeSeconds: 0.34 }],
      [other, null],
    ],
    'each suite set up',
  );
  assert.deepEqual(
    printed.suites.get(S_TEST)?.cases.map((ran) => ran.seconds),
    [0.008],
    'the case keeps its own time',
  );
  assert.deepEqual(printed.errors, [], 'a timing line is no error');
  assert.equal(readRun(cannedRun([])).started, null, 'a run that printed no start has none');
  const first = {
    seconds: 2.31,
    compiledSeconds: 0.45,
    autoloadsSeconds: 1.02,
    foundSeconds: 0.61,
    hooksSeconds: 0.01,
    madeSeconds: 0.06,
    firstFrameSeconds: 0.09,
    setUpSeconds: 0.04,
    beganSeconds: 0.03,
  };
  const second = {
    seconds: 3.04,
    compiledSeconds: 1.2,
    autoloadsSeconds: 0.9,
    foundSeconds: 0.3,
    hooksSeconds: 0.1,
    madeSeconds: 0.1,
    firstFrameSeconds: 0.24,
    setUpSeconds: 0.12,
    beganSeconds: 0.08,
  };
  assert.equal(
    startsSaid([first]),
    'Before its first suite the engine spent 2.3 s starting: 1.0 s until its autoloads were up, 0.5 s compiling the suites and every script they reach, 0.6 s finding the tests, 0.0 s loading the gdUnit4 session hooks, 0.1 s making the runner, 0.1 s until its first frame, 0.0 s setting the runner up and 0.0 s beginning the session.',
  );
  assert.equal(
    startsSaid([first, second]),
    'Before their first suite the engines spent 2.3 s, 3.0 s starting: 1.0 s, 0.9 s until their autoloads were up, 0.5 s, 1.2 s compiling the suites and every script they reach, 0.6 s, 0.3 s finding the tests, 0.0 s, 0.1 s loading the gdUnit4 session hooks, 0.1 s, 0.1 s making the runner, 0.1 s, 0.2 s until their first frame, 0.0 s, 0.1 s setting the runner up and 0.0 s, 0.1 s beginning the session.',
  );
  const parts = (start: typeof first): number =>
    start.autoloadsSeconds +
    start.compiledSeconds +
    start.foundSeconds +
    start.hooksSeconds +
    start.madeSeconds +
    start.firstFrameSeconds +
    start.setUpSeconds +
    start.beganSeconds;
  assert.deepEqual(
    [parts(first), parts(second)].map((sum) => Math.round(sum * 100)),
    [231, 304],
  );
}

export function testTheRunnersOwnTimesAreSaidInOrder(): void {
  assert.equal(
    planningSaid([
      ['command began', 90],
      ['suites found', 410],
      ['dealt', 460],
    ]),
    'gdharness timing: command began 90 ms, suites found 410 ms, dealt 460 ms',
  );
  assert.equal(
    spawnedSaid(2, 1380, 15, 35),
    'gdharness timing: engine 2 spawned at 1380 ms, slot wait 15 ms, pipeline cache seed 35 ms',
  );
  const project = memoryProject();
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-start-times-slots-'));
  try {
    const ran = spawnSyncHidden(process.execPath, ['build/cli.js', 'test', project, '--slots', slots], {
      encoding: 'utf8',
      env: { ...process.env, GODOT_PATH: memoryEngine(), GDH_STAY_MS: '0' },
      timeout: ENGINE_CALL_TIMEOUT_MS,
    });
    const said = `${ran.stdout}${ran.stderr}`;
    const lines = said.split(/\r?\n/).filter((line) => line.startsWith('gdharness timing:'));
    const planning =
      /^gdharness timing: command began (\d+) ms, suites found (\d+) ms, run opened (\d+) ms, import checked (\d+) ms, dealt (\d+) ms$/.exec(
        lines[0] ?? '',
      );
    assert.ok(planning !== null, said);
    const planned = planning.slice(1).map(Number);
    assert.deepEqual(
      planned,
      planned.toSorted((a, b) => a - b),
      'the planning stages are in order',
    );
    const spawned =
      /^gdharness timing: engine 0 spawned at (\d+) ms, slot wait (\d+) ms, pipeline cache seed (\d+) ms$/.exec(
        lines[1] ?? '',
      );
    assert.ok(spawned !== null, said);
    assert.ok(Number(spawned[1]) >= (planned.at(-1) ?? 0), 'the engine spawns after the deal');
    assert.equal(lines.length, 2, said);
  } finally {
    sweep(project, slots);
  }
}

export function testAnEngineRunIsReadCaseByCase(): void {
  const printed = readRun(
    [
      'ERROR: printed before any suite',
      '   at: somewhere (core/a.cpp:1)',
      `Run Test Suite: ${S_TEST}`,
      'ERROR: said in before',
      '   at: push_error (core/variant/variant_utility.cpp:1023)',
      caseLine(S_TEST, 'test_a', 'STARTED'),
      'ERROR: the store is closed',
      'WARNING: Detected 1 possible orphan nodes.',
      '    No orphan details available.',
      'WARNING: the store is low',
      caseLine(S_TEST, 'test_a', 'PASSED', '74ms'),
      '',
      caseLine(S_TEST, 'test_b', 'STARTED'),
      caseLine(S_TEST, 'test_b', 'FAILED', '17ms'),
      '  Report:',
      "  Expecting: 2 but was 1\tat 'test_b' in res://tests/s_test.gd:13",
      '',
      'ERROR: left for a later frame',
      caseLine(S_TEST, 'test_p:0 (1)', 'STARTED'),
      'USER ERROR: row said',
      caseLine(S_TEST, 'test_p:0 (1)', 'PASSED', '33ms'),
      caseLine(S_TEST, 'test_p:1 (2)', 'STARTED'),
      'SCRIPT ERROR: row said',
      caseLine(S_TEST, 'test_p:1 (2)', 'FAILED (retry 2)', '1s 21ms'),
      'ERROR: said in after',
      'WARNING: Detected 2 orphan nodes.',
      'Statistics: 4 test cases | 0 errors | 1 failures | 0 flaky | 0 skipped | 0 orphans | FAILED 1min 2s 30ms',
      'Executed test cases : (4/4)',
    ].join('\n'),
  );
  const suite = printed.suites.get(S_TEST);
  assert.ok(suite !== undefined, 'the suite opened');
  assert.deepEqual(
    suite.cases.map((ran) => [ran.name, ran.func, ran.verdict, ran.seconds]),
    [
      ['test_a', 'test_a', 'PASSED', 0.074],
      ['test_b', 'test_b', 'FAILED', 0.017],
      ['test_p:0 (1)', 'test_p', 'PASSED', 0.033],
      ['test_p:1 (2)', 'test_p', 'FAILED', 1.021],
    ],
    'every finished case, its function and its time',
  );
  const closed = suite.closed;
  assert.ok(closed !== null, 'the statistics line closes the suite');
  assert.equal(closed.verdict, 'FAILED', 'with its verdict');
  assert.ok(Math.abs(closed.seconds - 62.03) < 1e-9, `a time past a minute: ${String(closed.seconds)}`);
  assert.deepEqual(
    [...printed.errors]
      .toSorted((a, b) => a.at - b.at)
      .map((error) => [error.text, error.suite, error.during]),
    [
      ['printed before any suite', null, null],
      ['said in before', S_TEST, 'before'],
      ['the store is closed', S_TEST, 'test_a'],
      ['the store is low', S_TEST, 'test_a'],
      ['left for a later frame', S_TEST, 'test_b'],
      ['row said', S_TEST, 'test_p:0 (1)'],
      ['row said', S_TEST, 'test_p:1 (2)'],
      ['said in after', S_TEST, 'after'],
    ],
    "each error credited to what was running as it printed, and gdUnit4's own orphan report left to the orphan count",
  );
  assert.equal(printed.executed, 4, 'the summary count');
  assert.equal(printed.stoppedIn, null, 'a closed run stopped in nothing');
  assert.equal(secondsOf('1h 0min 3s 5ms'), 3603.005, 'hours as well');
  assert.equal(funcOf('test_p:12 (a, b)'), 'test_p', 'a row is its function');

  const cut = readRun([`Run Test Suite: ${S_TEST}`, caseLine(S_TEST, 'test_a', 'STARTED')].join('\n'));
  assert.equal(cut.stoppedIn, `${S_TEST} > test_a`, 'a run cut short names the case it was in');
  assert.equal(cut.suites.get(S_TEST)?.closed, null, 'and its suite never closed');
  assert.equal(
    readRun([`Run Test Suite: ${S_TEST}`, 'ERROR: x'].join('\n')).stoppedIn,
    `${S_TEST}, in before`,
    'or the hook',
  );
}

export function testAnEngineMayBeSilentAsLongAsWhatItRuns(): void {
  const OTHER = 'res://tests/other_test.gd';
  const times: SuiteTimes = {
    [S_TEST]: { seconds: 360, cases: { test_slow: 350, test_p: 6 }, rows: { test_p: [1, 5] } },
    [OTHER]: { seconds: 2, cases: { test_quick: 1 } },
  };
  const runningAfter = (...lines: string[]): ReturnType<typeof readRun>['running'] =>
    readRun(lines.join('\n')).running;
  const opened = (suite: string): string => `Run Test Suite: ${suite}`;
  const closed =
    'Statistics: | 1 tests cases | 0 error | 0 failed | 0 flaky | 0 skipped | 0 orphans | PASSED 2s 0ms';

  const inSlow = runningAfter(opened(S_TEST), caseLine(S_TEST, 'test_slow', 'STARTED'));
  assert.deepEqual(inSlow, { suite: S_TEST, during: 'test_slow' }, 'the case running is read');
  assert.equal(silenceWhile(inSlow, times, 300), 1400, 'a long case has four times its own time');

  const inQuick = runningAfter(
    opened(S_TEST),
    caseLine(S_TEST, 'test_slow', 'STARTED'),
    caseLine(S_TEST, 'test_slow', 'PASSED', '350s 0ms'),
    closed,
    opened(OTHER),
    caseLine(OTHER, 'test_quick', 'STARTED'),
  );
  assert.deepEqual(inQuick, { suite: OTHER, during: 'test_quick' }, 'the next suite in the same engine');
  assert.equal(silenceWhile(inQuick, times, 300), 300, 'and a quick case beside it has the floor');
  assert.equal(silenceWhile(inQuick, times, 0.5), 4, 'which is the least it has');

  const inRow = runningAfter(opened(S_TEST), caseLine(S_TEST, 'test_p:1 (2)', 'STARTED'));
  assert.equal(silenceWhile(inRow, times, 1), 20, "a row has its own row's time");
  assert.equal(
    silenceWhile({ suite: S_TEST, during: 'test_p:7 (8)' }, times, 1),
    24,
    'and a row not timed its case whole',
  );

  const inBefore = runningAfter(opened(S_TEST));
  assert.deepEqual(inBefore, { suite: S_TEST, during: 'before' }, 'a suite in its first hook');
  assert.equal(silenceWhile(inBefore, times, 1), 16, 'has what the suite spent outside its cases');
  const between = runningAfter(
    opened(S_TEST),
    caseLine(S_TEST, 'test_slow', 'STARTED'),
    caseLine(S_TEST, 'test_slow', 'PASSED', '350s 0ms'),
  );
  assert.deepEqual(between, { suite: S_TEST, during: null }, 'between its cases');
  assert.equal(silenceWhile(between, times, 1), 16, 'too');

  assert.equal(runningAfter(opened(S_TEST), closed), null, 'outside every suite');
  assert.equal(silenceWhile(null, times, 300), 300, 'is the floor');
  assert.equal(
    silenceWhile({ suite: 'res://tests/new_test.gd', during: 'test_new' }, times, 300),
    300,
    'as is a suite never timed',
  );
  assert.equal(
    silenceWhile({ suite: OTHER, during: 'test_added' }, times, 300),
    300,
    'and a case never timed',
  );
}

export function testGdUnitFailingOnPushErrorsIsSaid(): void {
  const clean = { code: 0, signal: null, ended: null };
  const printed = readRun(
    cannedRun([
      caseLine(S_TEST, 'test_pushed', 'STARTED'),
      'ERROR: pushed on purpose',
      caseLine(S_TEST, 'test_pushed', 'FAILED', '3ms'),
      caseLine(S_TEST, 'test_faulted', 'STARTED'),
      'SCRIPT ERROR: a script fault',
      caseLine(S_TEST, 'test_faulted', 'FAILED', '3ms'),
      caseLine(S_TEST, 'test_taken', 'STARTED'),
      'ERROR: taken by an assert',
      caseLine(S_TEST, 'test_taken', 'PASSED', '3ms'),
      caseLine(S_TEST, 'test_warned', 'STARTED'),
      'WARNING: warned on purpose',
      caseLine(S_TEST, 'test_warned', 'FAILED', '3ms'),
    ]),
  );
  assert.deepEqual(
    failedOnPushErrors(printed),
    [`${S_TEST} > test_pushed`, `${S_TEST} > test_warned`],
    'the failed cases that printed an error or a warning, a script fault and a passing case aside',
  );
  const handed = {
    suites: [{ path: S_TEST, cases: ['test_pushed', 'test_faulted', 'test_taken', 'test_warned'] }],
    expected: {
      errors: {
        [S_TEST]: {
          test_pushed: ['pushed on purpose'],
          test_faulted: ['a script fault'],
          test_taken: ['taken by an assert'],
        },
      },
      warnings: { [S_TEST]: { test_warned: ['warned on purpose'] } },
    },
  };
  const said = `The project turns on gdUnit4's report/godot/push_error, so gdUnit4 fails a case on every error and warning the engine prints while it runs, declared or not, which failed these cases: ${S_TEST} > test_pushed, ${S_TEST} > test_warned. A case that prints one on purpose does it inside assert_error(...).is_push_error(...) or is_push_warning(...), which gdUnit4 passes, and declares it for gdharness all the same.`;
  assert.deepEqual(judgeEngine(printed, { ...handed, failsOnPushErrors: true }, clean).notes, [said]);
  assert.deepEqual(judgeEngine(printed, handed, clean).notes, [], 'said only where the setting is on');

  const project = mkdtempSync(join(tmpdir(), 'gdharness-push-errors-'));
  try {
    const reads = (section: string): boolean => {
      writeFileSync(join(project, 'project.godot'), `config_version=5\n\n${section}`);
      return gdUnitFailsOnPushErrors(project);
    };
    assert.deepEqual(
      [
        reads('[gdunit4]\n\nreport/godot/push_error=true\n'),
        reads('[gdunit4]\n\nreport/godot/push_error=false\n'),
        reads('[gdunit4]\n\nreport/godot/script_error=true\n'),
        reads(''),
      ],
      [true, false, false, false],
      'on only when the project sets it, as gdUnit4 leaves it off',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
