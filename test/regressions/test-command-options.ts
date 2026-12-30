import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineUsageError } from '../../src/errors.js';
import { ownLine } from '../../src/server-version.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { testOptionsOf } from '../../src/suite-options.js';
import { readTimes } from '../../src/suite-times.js';
import { writeJson } from '../../src/whole-file.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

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
    assert.throws(() => testOptionsOf(['--bogus'], project), {
      message: `Unknown option --bogus for gdharness test. Run  ${ownLine('help')}.`,
    });
    assert.throws(() => testOptionsOf(['--order', 'named'], project), {
      message: `--order named needs suites named on the command line: ${ownLine('test a_test.gd b_test.gd --order named')}.`,
    });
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

export function testTheTestHelpListsTheEngineArgOption(): void {
  const helped = spawnSyncHidden(process.execPath, ['build/cli.js', 'help'], { encoding: 'utf8' });
  assert.equal(helped.status, 0, helped.stderr);
  const lines = helped.stdout.split('\n').filter((line) => line.includes('--engine-arg'));
  assert.equal(lines.length, 3, `the usage line, its description and what GUT takes: ${helped.stdout}`);
}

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

export function testTheTestHelpListsTheKeepSlowerThanOption(): void {
  const helped = spawnSyncHidden(process.execPath, ['build/cli.js', 'help'], { encoding: 'utf8' });
  assert.equal(helped.status, 0, helped.stderr);
  const lines = helped.stdout.split('\n').filter((line) => line.includes('--keep-slower-than'));
  assert.equal(lines.length, 2, `the usage line and its description: ${helped.stdout}`);
}
