import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, constants, getPriority, setPriority, tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { SLOW_RUN_MARK, sweepRunDirectories } from '../../src/engine-launch.js';
import { EngineUsageError } from '../../src/errors.js';
import { priorityNamed, priorityOf } from '../../src/priority.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { COMPILED_SAID, judgeCompile, judgeEngine } from '../../src/suite-judge.js';
import { readTimes, writeJson } from '../../src/suite-plan.js';
import {
  displayFlags,
  RunLogs,
  shareArguments,
  slowCasesOf,
  slowTimeSaid,
  testOptionsOf,
} from '../../src/suite-run.js';
import { cannedRun, caseLine, readRun, S_TEST } from '../support/regression/console-reports.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { readRunResult } from '../support/regression/run-results.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { slotHeldElsewhere } from '../support/regression/test-command-projects.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

/**
 * The engine compiling every script together fails on any error it printed and on not saying it had
 * compiled them, and an engine fault naming no suite keeps every suite of that engine from passing.
 */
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

/** `--compiled-before` starts an engine without the compile pass over its suites, and nothing changes without it. */
export function testCompiledBeforeStartsEnginesWithoutTheCompilePass(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-compiled-before-'));
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n' });
    const files = { suites: 's', skipping: 'k', rows: 'r', expected: 'e', reached: 'd' };
    const plan = { accessible: false };
    assert.equal(testOptionsOf([project], tmpdir()).compiledBefore, false, 'off unless asked for');
    assert.equal(testOptionsOf([project, '--compiled-before'], tmpdir()).compiledBefore, true);
    assert.ok(shareArguments(plan, files, false).includes('--compile-together'), 'compiled without it');
    const skipped = shareArguments(plan, files, true);
    assert.ok(!skipped.includes('--compile-together'), 'not compiled with it');
    assert.deepEqual(
      skipped,
      shareArguments(plan, files, false).filter((arg) => arg !== '--compile-together'),
      'and nothing else differs',
    );
  } finally {
    sweep(project);
  }
}

/** `gdharness test` reads its own options, and refuses what it does not know before anything runs. */
export function testTheTestCommandReadsItsOwnOptions(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-options-'));
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n', 'tests/a_test.gd': 'extends Node\n' });
    const read = testOptionsOf(
      [
        project,
        'tests/a_test.gd:test_one',
        'res://tests/b',
        '--engines',
        '2',
        '--tests',
        'tests',
        '--order',
        '7',
        '--changed-only',
        '--print-output',
        '--verbose',
        '--result',
        'out/result.json',
        '--times',
        'gate/suite-times.json',
      ],
      tmpdir(),
    );
    assert.equal(
      read.timesFile,
      join(tmpdir(), 'gate', 'suite-times.json'),
      'a times file read from where it ran',
    );
    assert.equal(testOptionsOf([], project).timesFile, null, "and the project's own unless named");
    assert.equal(read.printOutput, true);
    assert.equal(testOptionsOf([], project).printOutput, false, 'off unless asked for');
    assert.equal(read.verbose, true);
    assert.equal(testOptionsOf([], project).verbose, false, 'quiet unless asked for');
    assert.equal(
      read.resultFile,
      join(tmpdir(), 'out', 'result.json'),
      'a result file read from where it ran',
    );
    assert.equal(testOptionsOf([], project).resultFile, null, 'and none unless asked for');
    assert.equal(read.projectPath, project, 'the project named first');
    assert.deepEqual(
      read.selected,
      ['res://tests/a_test.gd:test_one', 'res://tests/b'],
      'read from the project',
    );
    assert.deepEqual(
      [read.engines, read.roots, read.order, read.changedOnly, read.importFirst, read.silenceSeconds],
      [2, ['res://tests'], 7, true, false, 300],
    );
    assert.equal(testOptionsOf(['--order', 'reversed'], project).order, 'reversed');
    assert.equal(testOptionsOf(['tests/b_test.gd', '--order', 'named'], project).order, 'named');
    assert.equal(testOptionsOf([], project).projectPath, project, 'the directory you are in');
    assert.equal(testOptionsOf(['--cores', '1'], project).cores, 1);
    assert.equal(testOptionsOf([], project).cores, null, 'every processor unless asked');
    const most = Math.min(availableParallelism(), 64);
    assert.equal(testOptionsOf(['--cores', String(most)], project).cores, most, 'up to every processor');
    for (const [args, said] of [
      [
        ['--cores', String(most + 1)],
        new RegExp(`--cores ${String(most + 1)} is more than the ${String(most)} processors`),
      ],
      [['--cores', '0'], /whole number above 0/],
      [['--bogus'], /Unknown option --bogus/],
      [['--engines'], /--engines needs a value/],
      // An empty value must not read as the directory the command ran in.
      [['--result', ''], /--result needs a value/],
      [['--times', ''], /--times needs a value/],
      [['--slots', ''], /--slots needs a value/],
      [['--engines', '0'], /whole number above 0/],
      [['--order', 'sideways'], /reversed, named or a whole number/],
      [['--order', 'named'], /--order named needs suites named on the command line/],
      [['../elsewhere.gd'], /is not inside the project/],
    ] as const) {
      assert.throws(
        () => testOptionsOf(args, project),
        (error: unknown) => error instanceof EngineUsageError && said.test(String(error)),
        String(args),
      );
    }
    const outside = join(project, 'outside');
    mkdirSync(outside);
    const said = (args: readonly string[]): string => {
      try {
        testOptionsOf(args, outside);
      } catch (error) {
        return error instanceof EngineUsageError ? error.message : String(error);
      }
      return 'read';
    };
    assert.equal(
      said([]),
      `Not a Godot project: ${outside} holds no project.godot. Run from the project directory, or name it on the command line.`,
    );
    assert.equal(
      said(['elsewhere', 'tests/a_test.gd']),
      `Not a Godot project: neither ${join(outside, 'elsewhere')} nor ${outside} holds a project.godot. Name the project directory first, or run from it.`,
      'a project path that names no project is named in the refusal',
    );
    assert.equal(said(['..', 'tests/a_test.gd']), 'read', 'and the project beside it is read');

    const timesFile = join(project, 'times.json');
    writeFileSync(
      timesFile,
      '{"res://a.gd": {"seconds": 1e999, "cases": {}},' +
        ' "res://b.gd": {"seconds": -3, "cases": {}},' +
        ' "res://c.gd": {"seconds": 2, "cases": {"test_x": 1.5, "test_y": -1, "test_z": 1e999},' +
        ' "rows": {"test_x": [0.5, 1], "test_y": [1, -1], "test_z": [1e999]}}}',
    );
    assert.deepEqual(
      readTimes(timesFile),
      { 'res://c.gd': { seconds: 2, cases: { test_x: 1.5 }, rows: { test_x: [0.5, 1] } } },
      'a time no run could have measured is not dealt by',
    );
    assert.equal(
      writeJson(join(timesFile, 'kept.json'), {}),
      false,
      'a file asked for under a file is answered as not written, where the run went on to its verdict',
    );

    const refused = spawnSyncHidden(process.execPath, ['build/cli.js', 'test', '--bogus'], {
      encoding: 'utf8',
      cwd: process.cwd(),
    });
    assert.equal(refused.status, 2, `${refused.stdout}${refused.stderr}`);
    assert.match(
      refused.stderr,
      /Unknown option --bogus for gdharness test/,
      'refused by its own reading, not setup flags',
    );
    const runner = spawnSyncHidden(process.execPath, ['build/cli.js', 'test', '--runner'], {
      encoding: 'utf8',
    });
    assert.equal(runner.status, 0, runner.stderr);
    assert.ok(existsSync(runner.stdout.trim()) && runner.stdout.trim().endsWith('listed.gd'), runner.stdout);
  } finally {
    sweep(project);
  }
}

/**
 * `--engine-arg` gives `gdharness test` the flags project_test's engineArgs takes, judged by the same
 * list, and each refusal reads as project_test's does.
 */
export function testTheTestCommandTakesEngineArgsAsProjectTestDoes(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-engine-arg-'));
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n' });
    const given = ['--time-scale', '20', '--debug-collisions', '--max-fps', '60'];
    assert.deepEqual(
      testOptionsOf([project, ...given.flatMap((entry) => ['--engine-arg', entry])], tmpdir()).engineArgs,
      given,
      'every entry, in order, a flag beginning with -- included',
    );
    assert.deepEqual(testOptionsOf([project], tmpdir()).engineArgs, [], 'none unless given');
    const refusal = (args: readonly string[]): string => {
      try {
        testOptionsOf([project, ...args], tmpdir());
      } catch (error) {
        return error instanceof EngineUsageError ? error.message : String(error);
      }
      return 'read';
    };
    const each = (...entries: string[]): string[] => entries.flatMap((entry) => ['--engine-arg', entry]);
    // The same list and rule as project_test, each refusal in this command's own words.
    assert.equal(
      refusal(each('--headless')),
      '--headless is set by gdharness test, which starts each engine headless unless its suites need a window, rather than through --engine-arg.',
    );
    assert.match(
      refusal(each('--script')),
      /^--script is not one of the engine flags --engine-arg takes, .*: --verbose, .*Each flag and each value is one entry, as in --engine-arg --max-fps --engine-arg 60\.$/,
    );
    assert.equal(
      refusal(each('--time-scale', 'fast')),
      '--time-scale takes a number as the next --engine-arg, and "fast" is not one.',
    );
    assert.equal(
      refusal(each('--time-scale')),
      '--time-scale takes a number as the next --engine-arg, and nothing followed it.',
    );
    assert.match(refusal(each('--rendering-driver', 'nonsense')), /takes a rendering driver/);
    assert.match(refusal(['--engine-arg']), /^--engine-arg needs a value/);
    for (const refused of ['--headless', '--script', '--time-scale']) {
      assert.doesNotMatch(refusal(each(refused)), /engineArgs|JSON|\["/, `${refused} names no tool argument`);
    }
  } finally {
    sweep(project);
  }
}

/**
 * A flag that leaves a test run unjudgeable or crashes its engine is refused before any engine
 * starts, as project_test refuses it: `--quiet` silences the lines the verdict is read from, and
 * `--write-movie` needs a renderer the headless engines do not have.
 */
export function testATestRunRefusesFlagsItCannotBeJudgedUnder(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-engine-arg-judged-'));
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n' });
    const refusal = (...entries: string[]): string => {
      try {
        testOptionsOf([project, ...entries.flatMap((entry) => ['--engine-arg', entry])], tmpdir());
      } catch (error) {
        return error instanceof EngineUsageError ? error.message : String(error);
      }
      return 'read';
    };
    assert.match(refusal('--quiet'), /^--quiet stops the engine printing the lines this run is judged by/);
    assert.match(refusal('--write-movie', join(tmpdir(), 'm.avi')), /^--write-movie needs a run that draws/);
    assert.match(refusal('--write-movie', join(project, 'm.avi')), /^--write-movie needs a run that draws/);
    assert.equal(refusal('--verbose'), 'read', 'the flags beside them are still taken');
  } finally {
    sweep(project);
  }
}

/** `gdharness help` lists `--engine-arg` on the test command's usage line and in its description. */
export function testTheTestHelpListsTheEngineArgOption(): void {
  const helped = spawnSyncHidden(process.execPath, ['build/cli.js', 'help'], { encoding: 'utf8' });
  assert.equal(helped.status, 0, helped.stderr);
  const lines = helped.stdout.split('\n').filter((line) => line.includes('--engine-arg'));
  assert.equal(lines.length, 2, `the usage line and its description: ${helped.stdout}`);
}

/** `--keep-slower-than` takes seconds above 0 and is refused otherwise, before any engine starts. */
export function testTheKeepSlowerThanOptionTakesPositiveSeconds(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-keep-slower-'));
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n' });
    const limit = (...args: string[]): number | null =>
      testOptionsOf([project, ...args], tmpdir()).keepSlowerThanSeconds;
    assert.equal(limit(), null, 'no limit unless given');
    assert.equal(limit('--keep-slower-than', '10'), 10);
    assert.equal(limit('--keep-slower-than', '2.5'), 2.5);
    assert.equal(limit('--keep-slower-than', '1', '--keep-slower-than', '3'), 3, 'the last one stands');
    for (const [plain, seconds] of [
      ['.5', 0.5],
      ['5.', 5],
      ['0.5', 0.5],
      ['007', 7],
      ['0.001', 0.001],
    ] as const) {
      assert.equal(limit('--keep-slower-than', plain), seconds, `${plain} is a plain decimal above 0`);
    }
    const refusalOf = (bad: string): string => {
      try {
        testOptionsOf([project, '--keep-slower-than', bad], tmpdir());
      } catch (error) {
        return error instanceof EngineUsageError ? error.message : String(error);
      }
      return 'read';
    };
    for (const bad of ['0', '0.0', '.0', '0.', '00']) {
      assert.equal(
        refusalOf(bad),
        `--keep-slower-than takes a number of seconds above 0, and ${bad} is not. Give the slowest a case may be before its log is kept, such as 10.`,
      );
    }
    for (const bad of ['-1', '-.5', '+5', 'ten', '1e3', '10s', '5 s', ' 5', '.', '5..1', 'Infinity', 'NaN']) {
      assert.equal(
        refusalOf(bad),
        `--keep-slower-than takes the seconds a case may take as a plain decimal such as 10, 2.5 or .5, with no sign, exponent or unit, and ${bad} is not one.`,
      );
    }
    const fix = 'Give the slowest a case may be before its log is kept, such as 10.';
    assert.equal(
      refusalOf('9'.repeat(309)),
      `--keep-slower-than ${'9'.repeat(40)}... is too large to be a limit in seconds. ${fix}`,
    );
    assert.equal(
      refusalOf(`0.${'0'.repeat(400)}1`),
      `--keep-slower-than 0.${'0'.repeat(38)}... is too small to tell from 0. ${fix}`,
    );
    assert.equal(
      refusalOf('1e-400'),
      `--keep-slower-than takes the seconds a case may take as a plain decimal such as 10, 2.5 or .5, with no sign, exponent or unit, and 1e-400 is not one.`,
    );
    assert.equal(limit('--keep-slower-than', '9'.repeat(308)), Number('9'.repeat(308)), 'the largest finite');
    assert.equal(limit('--keep-slower-than', `0.${'0'.repeat(300)}1`), 1e-301, 'a tiny limit that is not 0');
    assert.equal(refusalOf(''), '--keep-slower-than needs a value.');
    assert.throws(() => testOptionsOf([project, '--keep-slower-than'], tmpdir()), /needs a value/);
  } finally {
    sweep(project);
  }
}

/** `gdharness help` lists `--keep-slower-than` on the test command's usage line and in its description. */
export function testTheTestHelpListsTheKeepSlowerThanOption(): void {
  const helped = spawnSyncHidden(process.execPath, ['build/cli.js', 'help'], { encoding: 'utf8' });
  assert.equal(helped.status, 0, helped.stderr);
  const lines = helped.stdout.split('\n').filter((line) => line.includes('--keep-slower-than'));
  assert.equal(lines.length, 2, `the usage line and its description: ${helped.stdout}`);
}

/**
 * A slow case is read from the time gdUnit4 prints on its verdict line, a row of a parameterised case
 * by its own time. A line with no time, as an older gdUnit4 or a cut run leaves, is never slow, and a
 * case exactly at the limit is not past it.
 */
export function testASlowCaseIsReadFromGdUnitsOwnTime(): void {
  const printed = readRun(
    cannedRun([
      caseLine(S_TEST, 'test_fast', 'PASSED', '6ms'),
      caseLine(S_TEST, 'test_edge', 'PASSED', '10s 0ms'),
      caseLine(S_TEST, 'test_slow', 'PASSED', '12s 40ms'),
      caseLine(S_TEST, 'test_rows:1 (3)', 'PASSED', '1min 2s 0ms'),
      caseLine(S_TEST, 'test_untimed', 'PASSED'),
      caseLine(S_TEST, 'test_started', 'STARTED'),
    ]),
  );
  const engine = { index: 2, printed, slot: 3, priority: 'below normal', log: 'engine-2/engine.log' };
  assert.deepEqual(
    slowCasesOf([engine], 10),
    [
      {
        suite: S_TEST,
        case: 'test_rows:1 (3)',
        seconds: 62,
        engine: 2,
        slot: 3,
        priority: 'below normal',
        log: engine.log,
      },
      {
        suite: S_TEST,
        case: 'test_slow',
        seconds: 12.04,
        engine: 2,
        slot: 3,
        priority: 'below normal',
        log: engine.log,
      },
    ],
    'slowest first, each with the engine, slot and priority it ran in',
  );
  assert.deepEqual(slowCasesOf([engine], 100), [], 'none past a longer limit');
  const justPast = slowCasesOf(
    [{ ...engine, printed: readRun(cannedRun([caseLine(S_TEST, 'test_just_past', 'PASSED', '1s 3ms')])) }],
    1,
  );
  assert.equal(justPast[0]?.seconds, 1.003, 'the result keeps the exact time');
  assert.equal(slowTimeSaid(1.003), '1.003', 'and the report prints it above the 1 s limit');
  assert.ok(Number(slowTimeSaid(1.003)) > 1, 'never rounded down to the limit');
  assert.equal(slowTimeSaid(12.04), '12.040');
  assert.deepEqual(
    slowCasesOf([{ ...engine, printed: readRun('') }], 0.001),
    [],
    'a run that printed no case',
  );
  assert.deepEqual(
    slowCasesOf(
      [{ ...engine, printed: readRun(cannedRun([caseLine(S_TEST, 'test_untimed', 'PASSED')])) }],
      0.001,
    ),
    [],
    'a case line with no time says nothing',
  );
}

/**
 * A passing run's logs go but those of the engines that ran a slow case, the rest of what an engine
 * wrote with them. Beside a main checkout the kept logs are copied there too, and no others.
 */
export function testARunKeepsOnlyTheLogsItIsToldTo(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-run-logs-'));
  try {
    const made = (name: string): void => {
      writeTree(join(root, name), {
        'engine-0/engine.log': 'zero\n',
        'engine-0/user/save.dat': 'x\n',
        'engine-0/reports/report.xml': 'x\n',
        'engine-1/engine.log': 'one\n',
        'engine-1/user/save.dat': 'x\n',
      });
    };
    made('run');
    made('other');
    const logs = new RunLogs(join(root, 'run'), join(root, 'kept'));
    const slow = new Set([join(root, 'run', 'engine-1', 'engine.log')]);
    logs.keepOnly(slow);
    assert.deepEqual(
      readdirSync(join(root, 'run'), { recursive: true, encoding: 'utf8' }).toSorted(),
      ['engine-1', join('engine-1', 'engine.log'), SLOW_RUN_MARK],
      'the slow engine log and the mark that says so are all that is left in the run',
    );
    assert.deepEqual(
      readdirSync(join(root, 'kept'), { recursive: true, encoding: 'utf8' }).toSorted(),
      ['engine-1', join('engine-1', 'engine.log'), SLOW_RUN_MARK],
      'and all that is copied beside the main checkout',
    );
    const here = new RunLogs(join(root, 'other'), null);
    here.keepOnly(new Set([join(root, 'other', 'engine-0', 'engine.log')]));
    assert.deepEqual(
      readdirSync(join(root, 'other'), { recursive: true, encoding: 'utf8' }).toSorted(),
      ['engine-0', join('engine-0', 'engine.log'), SLOW_RUN_MARK],
      'the same where nothing is copied',
    );
  } finally {
    sweep(root);
  }
}

/** A priority is named as its platform names it: a class on Windows, a nice value elsewhere. */
export function testAnEnginesPriorityIsNamedAsItsPlatformNamesIt(): void {
  assert.equal(priorityNamed(10, 'win32'), 'below normal');
  assert.equal(priorityNamed(0, 'win32'), 'normal');
  assert.equal(priorityNamed(19, 'win32'), 'idle');
  assert.equal(priorityNamed(-14, 'win32'), 'high');
  assert.equal(priorityNamed(7, 'win32'), 'priority 7', 'a value no class has');
  assert.equal(priorityNamed(10, 'linux'), 'nice 10');
  assert.equal(priorityNamed(0, 'darwin'), 'nice 0');
  // A child set to each priority in turn, so the read does not depend on the priority this test runs at.
  const child = spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    assert.ok(child.pid !== undefined, 'the child started');
    for (const value of [constants.priority.PRIORITY_BELOW_NORMAL, constants.priority.PRIORITY_LOW]) {
      setPriority(child.pid, value);
      assert.equal(priorityOf(child.pid), priorityNamed(value), 'read from the process');
    }
  } finally {
    child.kill();
  }
  assert.equal(priorityOf(2 ** 22 - 1), null, 'a process that is gone has none');
}

/**
 * A failed run's logs stay until five later runs have failed, and a run that kept only slow logs
 * stays until five later such runs have been kept. Neither kind pushes out the other, and a
 * directory with no mark, as an older release left, counts as a failed run.
 */
export function testFailedAndSlowRunsAreSweptApart(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-sweep-kinds-'));
  try {
    const made = (start: number, slow: boolean): string => {
      // A pid no process has, so every run here has ended.
      const directory = join(root, `${String(start)}-${String(2 ** 22 - 1)}`);
      writeTree(directory, { 'engine-0/engine.log': 'x\n', ...(slow ? { [SLOW_RUN_MARK]: '' } : {}) });
      return directory;
    };
    const left = (): string[] => readdirSync(root).toSorted();
    const named = (...directories: string[]): string[] => directories.map((one) => basename(one)).toSorted();
    const failed = made(100, false);
    const slowFirst = made(101, true);
    const fiveSlow = [102, 103, 104, 105, 106].map((start) => made(start, true));
    assert.deepEqual(sweepRunDirectories(root), [], 'nothing is held');
    assert.deepEqual(left(), named(failed, ...fiveSlow), 'the oldest slow run alone went');
    assert.equal(existsSync(failed), true, 'five slow runs leave an earlier failed run in place');
    assert.equal(existsSync(slowFirst), false, 'the sixth slow run sweeps its own kind oldest');
    assert.equal(
      fiveSlow.every((one) => existsSync(one)),
      true,
      'and the five newest slow runs stay',
    );
    const fiveFailed = [107, 108, 109, 110, 111].map((start) => made(start, false));
    sweepRunDirectories(root);
    assert.equal(existsSync(failed), false, 'the sixth failed run sweeps the oldest failed run');
    assert.equal(
      fiveFailed.every((one) => existsSync(one)),
      true,
      'five failed runs leave the slow runs in place',
    );
    assert.equal(
      fiveSlow.every((one) => existsSync(one)),
      true,
      'five failed runs leave an earlier slow run in place',
    );
    assert.equal(left().length, 10, 'five of each kind');
  } finally {
    sweep(root);
  }
}

/**
 * A windowed engine on Windows is started with the flags the run gives it: a frame cap of its own
 * stops the 60 a second the hidden desktop would otherwise hold it to, and the other platforms add
 * none of them.
 */
export function testAWindowedEngineIsStartedWithTheRunsEngineFlags(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-display-flags-'));
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n' });
    const windowed = { windowed: true };
    assert.deepEqual(
      displayFlags({ projectPath: project, engineArgs: [] }, windowed, 'win32'),
      ['--screen', '0', '--disable-vsync', '--max-fps', '60'],
      'capped at 60 when nothing else caps it',
    );
    assert.deepEqual(
      displayFlags({ projectPath: project, engineArgs: ['--max-fps', '120'] }, windowed, 'win32'),
      ['--screen', '0', '--disable-vsync'],
      'the cap the run was given is the engine flags, not a second one',
    );
    assert.deepEqual(displayFlags({ projectPath: project, engineArgs: [] }, windowed, 'linux'), []);
    assert.deepEqual(displayFlags({ projectPath: project, engineArgs: [] }, { windowed: false }, 'win32'), [
      '--headless',
    ]);
  } finally {
    sweep(project);
  }
}

/**
 * A passing run keeps the log of each engine that ran a case past `--keep-slower-than`, and no other,
 * and names the case, time, slot, priority and log in its report. A failing run keeps every log, and
 * the kept run's directory ages out like a failed run's.
 */
export async function testAPassingRunKeepsTheLogOfAnEngineThatRanASlowCase(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test slow logs regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-slow-logs-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-slow-logs-slots-'));
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="SlowLogs"\n\n' +
        '[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
      'tests/slow_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_slow() -> void:\n' +
        '\tawait get_tree().create_timer(1.3).timeout\n\tassert_bool(true).is_true()\n',
      'tests/quick_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_quick() -> void:\n\tassert_bool(true).is_true()\n',
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const env = { ...process.env, GODOT_PATH: godotPath };
    const resultFile = join(project, 'result.json');
    const testRuns = join(project, '.godot', 'gdharness', 'test-runs');
    // Every suite is recorded at 40 s, rewritten before each run since a run records what it took, so
    // each is dealt an engine's share whatever memory is free.
    const pinned = join(project, 'pinned-times.json');
    const pinnedTimes = JSON.stringify(
      Object.fromEntries(
        [
          ['slow', 'test_slow'],
          ['quick', 'test_quick'],
          ['failing', 'test_fails'],
        ].map(([suite, name]) => [
          `res://tests/${suite}_test.gd`,
          { seconds: 40, cases: { [name ?? '']: 40 } },
        ]),
      ),
    );
    const test = (...args: string[]): { said: string; status: number | null } => {
      writeFileSync(pinned, pinnedTimes);
      const ran = spawnSyncHidden(
        process.execPath,
        [
          'build/cli.js',
          'test',
          project,
          '--slots',
          slots,
          '--engines',
          '2',
          '--times',
          pinned,
          '--result',
          resultFile,
          ...args,
        ],
        { encoding: 'utf8', env, timeout: 4 * ENGINE_CALL_TIMEOUT_MS },
      );
      return { said: `${ran.stdout}${ran.stderr}`, status: ran.status };
    };
    const logFilesIn = (directory: string | null): string[] =>
      directory === null || !existsSync(directory)
        ? []
        : readdirSync(directory, { recursive: true, encoding: 'utf8' })
            .filter((file) => file.endsWith('.log'))
            .toSorted();

    const slow = test('--import', '--keep-slower-than', '1');
    assert.equal(slow.status, 0, slow.said);
    const result = readRunResult(resultFile);
    assert.equal(result.engines.length, 2, `two engines, one for each suite: ${slow.said}`);
    const slowCases = result.slowCases ?? [];
    assert.equal(slowCases.length, 1, `one slow case: ${JSON.stringify(result.slowCases)}`);
    const one = slowCases.at(0);
    assert.ok(one !== undefined, 'a slow case');
    assert.equal(one.suite, 'res://tests/slow_test.gd');
    assert.equal(one.case, 'test_slow');
    assert.ok(one.seconds > 1, `gdUnit4's time for it: ${String(one.seconds)}`);
    assert.ok(Number.isInteger(one.slot), `the slot it held: ${String(one.slot)}`);
    assert.equal(
      one.priority,
      priorityNamed(getPriority()),
      'the priority its process had while it ran, normal as the run itself is',
    );
    assert.match(one.log, /test-runs[\\/]\d+-\d+[\\/]engine-\d[\\/]engine\.log$/);
    assert.match(readFileSync(one.log, 'utf8'), /test_slow/, 'the slow engine ran the slow suite');
    assert.deepEqual(
      result.engines.filter((engine) => engine.log !== null).map((engine) => engine.log),
      [one.log],
      'the engine with no slow case is not kept',
    );
    assert.equal(result.logs === null, false, 'the directory the log is kept under');
    assert.equal(logFilesIn(result.logs).length, 1, `one log is all that is left: ${result.logs}`);
    assert.match(
      slow.said,
      /^--- cases slower than 1 s, their engines' logs kept under .*test-runs[\\/]\d+-\d+ until 5 later runs have kept a slow log:$/m,
      slow.said,
    );
    assert.match(
      slow.said,
      // A priority's name holds only letters, digits, spaces and a minus sign, none special here.
      new RegExp(
        `^ {2}res://tests/slow_test\\.gd > test_slow \\d+\\.\\d{3} s, engine \\d, slot \\d+, priority ${priorityNamed(getPriority())}: .*engine\\.log$`,
        'm',
      ),
      slow.said,
    );
    assert.match(slow.said, /^Passed: /m, slow.said);
    // The run's directory is an ordinary one for the sweep, which keeps it among the five most
    // recent and removes it once more have been left.
    assert.deepEqual(sweepRunDirectories(testRuns), [], 'a sweep keeps it');
    assert.ok(existsSync(one.log), 'among the five most recent');
    assert.deepEqual(sweepRunDirectories(testRuns, 0), [], 'and removes it by the same rule');
    assert.equal(existsSync(one.log), false, 'past them');

    const past = test('--keep-slower-than', '60');
    assert.equal(past.status, 0, past.said);
    const pastResult = readRunResult(resultFile);
    assert.deepEqual(pastResult.slowCases, [], 'no case past the limit');
    assert.equal(pastResult.logs, null, 'so nothing is kept');
    assert.deepEqual(logFilesIn(testRuns), [], 'and nothing is left');
    assert.doesNotMatch(past.said, /cases slower than/, past.said);

    const plain = test();
    assert.equal(plain.status, 0, plain.said);
    const plainResult = readRunResult(resultFile);
    assert.equal(Object.hasOwn(plainResult, 'slowCases'), false, 'no field without the option');
    assert.equal(plainResult.logs, null, 'and a passing run keeps nothing');
    assert.doesNotMatch(plain.said, /cases slower than/, plain.said);

    writeTree(project, {
      'tests/failing_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_fails() -> void:\n\tassert_bool(false).is_true()\n',
    });
    const failing = test('--engines', '3', '--keep-slower-than', '1');
    assert.equal(failing.status, 1, failing.said);
    const failed = readRunResult(resultFile);
    assert.ok(failed.engines.length > 1, `engines: ${failed.engines.length}`);
    assert.ok(
      failed.engines.every((engine) => engine.log !== null && existsSync(engine.log)),
      'every engine kept',
    );
    assert.equal(failed.slowCases?.length, 1, 'and the slow case is still named');
    assert.match(
      failing.said,
      /^Every engine's output is kept under .*test-runs[\\/]\d+-\d+ until 5 later runs have failed\.$/m,
      failing.said,
    );
    assert.match(failing.said, /^--- cases slower than 1 s:$/m, 'a failed run keeps them anyway');
    assert.deepEqual(leftInSlots(slots), [], 'every slot given back');

    // With slot 0 held by another process, one engine takes slot 1 and is handed the suites a share
    // at a time, so a slow case in each share still carries the slot and priority that engine had.
    const slowSuite = (name: string): string =>
      `extends GdUnitTestSuite\n\nfunc ${name}() -> void:\n\tawait get_tree().create_timer(1.3).timeout\n\tassert_bool(true).is_true()\n`;
    const names = ['test_slow_a', 'test_slow_b', 'test_slow_c'];
    const suiteOf = (name: string): string => `tests/${name.replace('test_', '')}_test.gd`;
    // Suites recorded at 40 s each are dealt a share apiece.
    const dealtTimes = join(project, 'dealt-times.json');
    writeTree(project, {
      ...Object.fromEntries(names.map((name) => [suiteOf(name), slowSuite(name)])),
      'dealt-times.json': JSON.stringify(
        Object.fromEntries(
          names.map((name) => [`res://${suiteOf(name)}`, { seconds: 40, cases: { [name]: 40 } }]),
        ),
      ),
    });
    const holder = await slotHeldElsewhere(join(slots, '0.held'), 600_000);
    let shared: { said: string; status: number | null };
    try {
      shared = test(
        ...names.map(suiteOf),
        '--times',
        dealtTimes,
        '--slot-count',
        '2',
        '--keep-slower-than',
        '1',
      );
    } finally {
      holder.kill();
      // The system frees its lock as the process ends, which is after the kill is sent.
      if (holder.exitCode === null && holder.signalCode === null) {
        await new Promise((settle) => {
          holder.once('exit', settle);
        });
      }
    }
    assert.equal(shared.status, 0, shared.said);
    assert.match(shared.said, /a share at a time/, `the run was shared: ${shared.said}`);
    const sharedResult = readRunResult(resultFile);
    assert.equal(sharedResult.engines.length, 3, `a share for each suite: ${shared.said}`);
    const sharedCases = sharedResult.slowCases ?? [];
    assert.deepEqual(
      sharedCases.map((named) => named.case).toSorted(),
      names,
      `every slow case is named: ${shared.said}`,
    );
    for (const sharedCase of sharedCases) {
      assert.equal(
        sharedCase.slot,
        1,
        `the number of the one slot left, whose lock is ${slots}${sep}1.held: ${sharedCase.case}`,
      );
      assert.match(
        sharedCase.priority ?? '',
        new RegExp(`^${priorityNamed(getPriority())}$`),
        `the priority its engine had: ${sharedCase.case}`,
      );
      assert.ok(existsSync(sharedCase.log), `${sharedCase.case}'s log is kept`);
    }
    assert.deepEqual(leftInSlots(slots), [], 'every slot given back');
  } finally {
    sweep(project, slots);
  }
}

/**
 * A fixed frame step reaches the engines of a test run: a case reading the step of the frame after a
 * load finds 1/60 s with `--fixed-fps 60` and the clock's own step without it. A headless engine
 * given the flag races, so the run says so, and a run without it says nothing of the kind.
 */
export function testATestRunHoldsItsFramesToAFixedStepWhenGivenFixedFps(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test fixed-fps regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-fixed-fps-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-fixed-fps-slots-'));
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="FixedFps"\n\n' +
        '[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
      'tests/step_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_step_is_a_sixtieth() -> void:\n' +
        '\tawait get_tree().process_frame\n\tawait get_tree().process_frame\n' +
        '\tassert_float(get_process_delta_time()).is_equal_approx(1.0 / 60.0, 0.00001)\n',
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const env = { ...process.env, GODOT_PATH: godotPath };
    const test = (...args: string[]): { said: string; status: number | null } => {
      const ran = spawnSyncHidden(
        process.execPath,
        ['build/cli.js', 'test', project, '--slots', slots, ...args],
        { encoding: 'utf8', env, timeout: 4 * ENGINE_CALL_TIMEOUT_MS },
      );
      return { said: `${ran.stdout}${ran.stderr}`, status: ran.status };
    };
    const free = test('--import');
    assert.equal(free.status, 1, `the clock's own step is not a sixtieth: ${free.said}`);
    const fixed = test('--engine-arg', '--fixed-fps', '--engine-arg', '60');
    assert.equal(fixed.status, 0, fixed.said);
    assert.match(
      fixed.said,
      /^--fixed-fps stops a headless engine holding its frames to the clock.*gdUnit4 case timeouts/m,
      fixed.said,
    );
    assert.doesNotMatch(free.said, /--fixed-fps stops/, 'no note without the flag');
    assert.deepEqual(leftInSlots(slots), [], 'every slot given back');
  } finally {
    sweep(project, slots);
  }
}

/**
 * Every engine a test run starts takes the flags it was given, and an engine given none starts as it
 * did. A case awaiting two frames while a node acts after 0.25 s of game time fails only when the
 * flags make a frame last longer than that.
 */
export function testATestRunStartsEveryEngineWithTheEngineArgsItIsGiven(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test engine args regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-engine-args-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-engine-args-slots-'));
  try {
    const suite =
      'extends GdUnitTestSuite\n\nfunc test_two_frames() -> void:\n' +
      '\tvar ticker: Node = auto_free(preload("res://core/ticker.gd").new())\n' +
      '\tadd_child(ticker)\n\tawait get_tree().process_frame\n\tawait get_tree().process_frame\n' +
      '\tassert_bool(ticker.get("acted")).is_false()\n';
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="EngineArgs"\n\n' +
        '[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
      'core/ticker.gd':
        'extends Node\n\nvar acted := false\nvar _elapsed := 0.0\n\n\nfunc _process(delta: float) -> void:\n' +
        '\t_elapsed += delta\n\tif _elapsed >= 0.25:\n\t\tacted = true\n',
      'tests/a_test.gd': suite,
      'tests/b_test.gd': suite,
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const env = { ...process.env, GODOT_PATH: godotPath };
    const resultFile = join(project, 'result.json');
    const test = (...args: string[]): { said: string; status: number | null } => {
      const ran = spawnSyncHidden(
        process.execPath,
        ['build/cli.js', 'test', project, '--slots', slots, '--result', resultFile, ...args],
        { encoding: 'utf8', env, timeout: 4 * ENGINE_CALL_TIMEOUT_MS },
      );
      return { said: `${ran.stdout}${ran.stderr}`, status: ran.status };
    };
    // A frame of 1/60 s at twenty times the speed is 0.33 s of game time, past the node's 0.25 s.
    const faster = [
      '--engine-arg',
      '--fixed-fps',
      '--engine-arg',
      '60',
      '--engine-arg',
      '--time-scale',
      '--engine-arg',
      '20',
    ];
    const verdicts = (): string[] =>
      readRunResult(resultFile)
        .suites.map((one) => `${one.path} ${one.verdict}`)
        .toSorted();
    const plain = test('--import');
    assert.equal(plain.status, 0, plain.said);
    assert.deepEqual(
      verdicts(),
      ['res://tests/a_test.gd PASSED', 'res://tests/b_test.gd PASSED'],
      plain.said,
    );

    // Both suites passed without the flags, which does not make them pass with them: a changed-only
    // run under the flags runs them again, and one without the flags still leaves them out.
    const changed = test('--changed-only', ...faster);
    assert.equal(changed.status, 1, changed.said);
    assert.deepEqual(
      verdicts(),
      ['res://tests/a_test.gd FAILED', 'res://tests/b_test.gd FAILED'],
      changed.said,
    );
    const changedPlain = test('--changed-only');
    assert.equal(changedPlain.status, 0, changedPlain.said);
    assert.match(
      changedPlain.said,
      /^Passed: 2 cases in 2 suites/m,
      'run again, the flagged failure kept no pass',
    );
    const unchanged = test('--changed-only');
    assert.match(
      unchanged.said,
      /passed on everything (?:its|their) engines? loaded as it stands now/,
      unchanged.said,
    );
    const flagged = test(...faster);
    assert.equal(flagged.status, 1, flagged.said);
    assert.deepEqual(
      verdicts(),
      ['res://tests/a_test.gd FAILED', 'res://tests/b_test.gd FAILED'],
      flagged.said,
    );
    assert.deepEqual(leftInSlots(slots), [], 'every slot given back');
  } finally {
    sweep(project, slots);
  }
}
