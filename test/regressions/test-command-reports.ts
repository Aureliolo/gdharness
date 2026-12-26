import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { PASSED_FILE } from '../../src/suite-kept.js';
import type { RunResult } from '../../src/suite-report.js';
import { readTimes } from '../../src/suite-times.js';
import { suitesKeptIn } from '../support/json.js';
import { commandTestEngines, readRunResult } from '../support/regression/run-results.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { commandTestProject, EMBED_REFUSED } from '../support/regression/test-command-projects.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

export function testATestRunTimesStartAndSetUpApartFromItsCases(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    writeTree(project, {
      'tests/set_up_test.gd': [
        'extends GdUnitTestSuite',
        '',
        'static var held: int = _held()',
        '',
        '',
        'static func _held() -> int:',
        '\tOS.delay_msec(300)',
        '\treturn 1',
        '',
        '',
        'func before() -> void:',
        '\tOS.delay_msec(400)',
        '',
        '',
        'func test_first() -> void:',
        '\tassert_int(held).is_equal(1)',
        '',
      ].join('\n'),
    });
    const resultFile = join(checkouts, 'result.json');
    const timesFile = join(checkouts, 'times.json');
    const ran = test(
      'tests/set_up_test.gd',
      'tests/ok_test.gd',
      '--engines',
      '1',
      '--order',
      'reversed',
      '--result',
      resultFile,
      '--times',
      timesFile,
    );
    assert.equal(ran.status, 0, ran.said);
    const result = readRunResult(resultFile);
    const [engine] = result.engines;
    assert.ok(
      engine?.startSeconds != null &&
        engine.compiledSeconds != null &&
        engine.compiledSeconds >= 0.3 &&
        engine.startSeconds > engine.compiledSeconds &&
        engine.startSeconds < engine.seconds,
      `the engine's start holds the compile, inside the engine's time: ${JSON.stringify(result.engines)}`,
    );
    const setUp = result.suites.find((suite) => suite.path === 'res://tests/set_up_test.gd');
    assert.ok(
      setUp?.beforeSeconds != null &&
        setUp.beforeSeconds >= 0.4 &&
        setUp.loadSeconds !== null &&
        setUp.loadSeconds < 0.3,
      `the suite's before() is its own, and its compile is not its load: ${JSON.stringify(result.suites)}`,
    );
    const ok = result.suites.find((suite) => suite.path === 'res://tests/ok_test.gd');
    assert.ok(
      ok?.loadSeconds != null && ok.loadSeconds < 0.3 && ok.beforeSeconds != null && ok.beforeSeconds < 0.4,
      `the suite after it loads from the end of the one before, and has no before() of its own: ${JSON.stringify(result.suites)}`,
    );
    const first = readTimes(timesFile)['res://tests/set_up_test.gd']?.cases['test_first'];
    assert.ok(first !== undefined && first < 0.3, `the first case is timed alone: ${String(first)}`);
    assert.match(
      ran.said,
      /^Before its first suite the engine spent \d+\.\d s starting: \d+\.\d s until its autoloads were up, \d+\.\d s compiling the suites and every script they reach, \d+\.\d s finding the tests, \d+\.\d s loading the gdUnit4 session hooks, \d+\.\d s making the runner, \d+\.\d s until its first frame, \d+\.\d s setting the runner up and \d+\.\d s beginning the session\.$/m,
      ran.said,
    );
  } finally {
    sweep(project, slots, checkouts);
  }
}

export function testAResultFileHoldsTheRunThatWroteIt(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    const state = join(project, '.godot', 'gdharness');
    const resultFile = join(checkouts, 'result.json');
    const lastRun = join(state, 'last-run.json');

    const passing = test('tests/ok_test.gd', '--result', resultFile);
    assert.equal(passing.status, 0, passing.said);
    assert.equal(readRunResult(resultFile).passed, true, 'a passing run says so in its result');

    const nowhere = test('--tests', 'nowhere', '--result', resultFile);
    assert.equal(nowhere.status, 2, nowhere.said);
    assert.ok(
      nowhere.said.includes(`Nothing at res://nowhere in the project at ${project}.`),
      `a directory that is not there is said to be missing, not empty of suites: ${nowhere.said}`,
    );
    for (const file of [resultFile, lastRun]) {
      const refused = readRunResult(file);
      assert.equal(refused.passed, false, `${file} no longer holds the run before`);
      assert.deepEqual(refused.problems, [`Nothing at res://nowhere in the project at ${project}.`], file);
    }

    const blocked = join(checkouts, 'blocked');
    mkdirSync(blocked);
    const unwritten = test('tests/ok_test.gd', '--result', blocked);
    assert.match(unwritten.said, /^Passed: 2 cases in 1 suite across 1 engine, /m, unwritten.said);
    assert.ok(
      unwritten.said.includes(
        `The result could not be written to ${blocked}, which holds an earlier run's or nothing, so this run exits 1.`,
      ),
      unwritten.said,
    );
    assert.equal(unwritten.status, 1, 'a run whose result is not where it was asked for fails');
    assert.equal(readRunResult(lastRun).passed, true, "the project's own result file is still written");

    const timesBlocked = join(checkouts, 'times');
    mkdirSync(timesBlocked);
    const untimed = test('tests/ok_test.gd', '--times', timesBlocked);
    assert.equal(untimed.status, 0, untimed.said);
    assert.ok(
      untimed.said.includes(
        `The times could not be written to ${timesBlocked}, so the next run is dealt by what that file held before.`,
      ),
      untimed.said,
    );

    const passedFile = join(state, PASSED_FILE);
    rmSync(passedFile);
    mkdirSync(passedFile);
    const unkept = test('tests/ok_test.gd');
    rmSync(passedFile, { recursive: true });
    const unkeptSaid = `what passed could not be written to ${passedFile}, which still keeps a suite that failed here as passed for a --changed-only run`;
    assert.equal(unkept.status, 1, unkept.said);
    assert.ok(unkept.said.includes(`--- what this run keeps for the next:\n  ${unkeptSaid}`), unkept.said);
    assert.match(unkept.said, /^Failed: 1 problem, listed above\. Ran 2 cases in 1 suite /m, unkept.said);
    const unkeptResult = readRunResult(lastRun);
    assert.equal(unkeptResult.passed, false, 'the result says the run failed');
    assert.deepEqual(unkeptResult.problems, [unkeptSaid], 'with the problem the output lists');
  } finally {
    sweep(project, slots, checkouts);
  }
}

export function testTheTestCommandDealsAndReportsARun(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    const state = join(project, '.godot', 'gdharness');
    const resultFile = join(checkouts, 'result.json');
    const resultOf = (): RunResult => readRunResult(resultFile);
    const first = test('tests/ok_test.gd', 'tests/declared_test.gd');
    assert.equal(first.status, 0, first.said);

    const embedRefused = test('tests/window_test.gd');
    assert.equal(embedRefused.status, 1, embedRefused.said);
    assert.ok(
      embedRefused.said.includes(
        `  an engine warning in res://tests/window_test.gd > test_window: ${EMBED_REFUSED} If the suite prints it on purpose, list its text under "test_window" in the suite's GDHARNESS_EXPECTED_WARNINGS\n`,
      ),
      embedRefused.said,
    );
    const windowDeclared = test('tests/window_declared_test.gd');
    assert.equal(windowDeclared.status, 0, windowDeclared.said);
    assert.match(windowDeclared.said, /^Passed: 1 case in 1 suite across 1 engine, /m, windowDeclared.said);

    const nowhere = test('tests/nothing_test.gd');
    assert.equal(nowhere.status, 2, nowhere.said);
    assert.match(
      nowhere.said,
      /Nothing at res:\/\/tests\/nothing_test\.gd in the project at /,
      'a path that is nowhere is missing from the project, not outside it',
    );
    const passedAfter = suitesKeptIn(join(state, PASSED_FILE));
    assert.deepEqual(
      Object.keys(passedAfter).toSorted(),
      ['res://tests/declared_test.gd', 'res://tests/ok_test.gd', 'res://tests/window_declared_test.gd'],
      'a failing suite is not kept as passed, so the next run asks it again',
    );

    writeTree(project, {
      'tests/stray/kept_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_kept() -> void:\n\tassert_int(1).is_equal(1)\n',
      'tests/stray/misnamed_test.gd': 'extends Node\n\nfunc test_lost() -> void:\n\tpass\n',
    });
    const strayRun = test('tests/stray', '--result', resultFile);
    rmSync(join(project, 'tests', 'stray'), { recursive: true });
    assert.equal(strayRun.status, 1, strayRun.said);
    const strayResult = resultOf();
    assert.equal(strayResult.passed, false, 'the result says the run failed');
    assert.deepEqual(
      strayResult.problems.map((problem) => problem.split(' declares ')[0]),
      ['res://tests/stray/misnamed_test.gd'],
      'with the problem the output lists',
    );
    assert.deepEqual(
      strayResult.suites.map(({ path, verdict, engine }) => [path, verdict, engine]),
      [['res://tests/stray/kept_test.gd', 'PASSED', 0]],
      'and the suite that ran',
    );
    assert.equal(strayResult.engines.length, 1, JSON.stringify(strayResult));
    assert.ok(
      existsSync(strayResult.engines[0]?.log ?? ''),
      `whose log is kept: ${JSON.stringify(strayResult)}`,
    );
    assert.equal(
      strayResult.logs,
      dirname(dirname(strayResult.engines[0]?.log ?? '')),
      'under the run directory',
    );
    assert.match(strayRun.said, /^--- scripts among the suites that gdUnit4 never runs:$/m, strayRun.said);
    assert.match(
      strayRun.said,
      /^ {2}res:\/\/tests\/stray\/misnamed_test\.gd declares test_lost and does not extend GdUnitTestSuite, /m,
      strayRun.said,
    );
    assert.match(
      strayRun.said,
      /^Failed: 1 problem, listed above\. Ran 1 case in 1 suite across 1 engine, /m,
      strayRun.said,
    );

    const everything = test('tests/ok_test.gd', 'tests/declared_test.gd', '--result', resultFile);
    assert.equal(everything.status, 0, everything.said);
    const passedResult = resultOf();
    assert.deepEqual(
      [
        passedResult.passed,
        passedResult.problems,
        passedResult.logs,
        passedResult.engines.length > 0,
        passedResult.engines.filter((one) => one.log !== null),
      ],
      [true, [], null, true, []],
      `a passing run removes its logs, and its result says so: ${JSON.stringify(passedResult.engines)} ${JSON.stringify(passedResult.suites)}`,
    );
    assert.deepEqual(
      passedResult.suites.map((suite) => suite.path).toSorted(),
      ['res://tests/declared_test.gd', 'res://tests/ok_test.gd'],
      'every suite it ran',
    );
    assert.ok(
      passedResult.suites.every(
        (suite, at) =>
          suite.verdict === 'PASSED' &&
          suite.seconds <= (passedResult.suites[at - 1]?.seconds ?? Number.POSITIVE_INFINITY),
      ),
      `slowest first: ${JSON.stringify(passedResult.suites)}`,
    );
    assert.doesNotMatch(everything.said, /are not run/, 'without the flag, every suite runs');
    assert.doesNotMatch(everything.said, /Dealt out case by case/, 'nothing took long enough to split');
    const lastRunFile = join(state, 'last-run.json');
    assert.deepEqual(
      JSON.parse(readFileSync(lastRunFile, 'utf8')),
      passedResult,
      'the last run is kept as written',
    );
    const dealtLine = /^\d+ test functions in 2 suites over \d+ engines?.*\.$/m.exec(everything.said)?.[0];
    assert.deepEqual(passedResult.dealing, [dealtLine], everything.said);
    assert.ok(
      passedResult.enginesAsked >= 1 &&
        passedResult.slotsFree === new Set(passedResult.engines.map((one) => one.lane)).size &&
        passedResult.engines.every(
          (one) => one.startedAfter > 0 && one.startedAfter + one.seconds <= passedResult.seconds,
        ),
      `each engine says its lane and when it started, inside the run: ${JSON.stringify(passedResult)}`,
    );
    assert.deepEqual(
      [...new Set(passedResult.engines.flatMap((one) => one.suites))].toSorted(),
      ['res://tests/declared_test.gd', 'res://tests/ok_test.gd'],
      'and the suites each was handed',
    );
  } finally {
    sweep(project, slots, checkouts);
  }
}

export function testTheTestCommandNamesAnEnginesPeakAndEndsOneOverItsBudget(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    const resultFile = join(checkouts, 'result.json');
    const plain = test('tests/ok_test.gd', '--result', resultFile);
    assert.equal(plain.status, 0, plain.said);
    assert.match(
      plain.said,
      /^Peak memory: \d+\.\d\d GB \(engine \d+(?:, in res:\/\/tests\/ok_test\.gd)?\)\.$/m,
      plain.said,
    );
    const [first] = readRunResult(resultFile).engines;
    assert.ok((first?.peakBytes ?? 0) > 0, JSON.stringify(first));

    writeTree(project, {
      'tests/heavy_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_holds() -> void:\n\tvar held := PackedByteArray()\n\theld.resize(1_300_000_000)\n\tawait get_tree().create_timer(60.0).timeout\n',
    });
    const heavy = test('tests/heavy_test.gd', '--memory-budget', '1', '--result', resultFile);
    assert.equal(heavy.status, 1, heavy.said);
    assert.match(
      heavy.said,
      /^ {2}the engine held \d+\.\d\d GB of memory, past the --memory-budget of 1\.00 GB while running res:\/\/tests\/heavy_test\.gd > test_holds, so it was ended$/m,
      heavy.said,
    );
    const ended = readRunResult(resultFile);
    assert.ok(
      ended.problems.some((problem) =>
        /^engine \d+: the engine held .* --memory-budget of 1\.00 GB/.test(problem),
      ),
      JSON.stringify(ended.problems),
    );
    assert.deepEqual(
      ended.engines.map((engine) => engine.peakSuite),
      ['res://tests/heavy_test.gd'],
    );
    assert.ok(
      ended.engines.every((engine) => (engine.peakBytes ?? 0) > 1024 ** 3),
      JSON.stringify(ended.engines),
    );
    assert.deepEqual(leftInSlots(slots), [], 'every slot given back');
  } finally {
    sweep(project, slots, checkouts);
  }
}

export function testTheCompileCheckRunsInTheFirstEngineOfARunOfShares(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, env, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    const resultFile = join(checkouts, 'result.json');
    const state = join(project, '.godot', 'gdharness', 'compiled-together.json');
    const suites = ['tests/ok_test.gd', 'tests/declared_test.gd'];
    const clean = test(...suites, '--engines', '2', '--changed-only', '--result', resultFile);
    assert.equal(clean.status, 0, clean.said);
    assert.match(clean.said, /^Passed: 4 cases in 2 suites across [12] engines?, /m, clean.said);
    assert.match(
      clean.said,
      /The first engine also compiled every script of the run for the compile check/,
      `the check ran in the first engine: ${clean.said}`,
    );
    assert.ok(
      readRunResult(resultFile).engines.length <= 2,
      'no engine started for the check beside the two lanes',
    );
    assert.ok(existsSync(state), `the kept print is written from the in-engine check: ${clean.said}`);
    writeTree(project, {
      'broken_thing.gd':
        'class_name BrokenThing\nextends Node\n\n\nfunc said() -> void:\n\tnowhere_at_all()\n',
    });
    const broken = test(...suites, '--engines', '2', '--result', resultFile);
    rmSync(join(project, 'broken_thing.gd'));
    rmSync(join(project, 'broken_thing.gd.uid'), { force: true });
    const recached = spawnSyncHidden(process.execPath, ['build/cli.js', 'classes', project], {
      encoding: 'utf8',
      env,
    });
    assert.equal(recached.status, 0, `${recached.stdout}${recached.stderr}`);
    assert.equal(broken.status, 1, broken.said);
    assert.match(broken.said, /^--- compiling every script together:$/m, broken.said);
    assert.equal(
      broken.said.match(/an engine error: .*nowhere_at_all/g)?.length,
      1,
      `the compile error is said once: ${broken.said}`,
    );
    const { problems } = readRunResult(resultFile);
    assert.ok(
      problems.length > 0 &&
        problems.every((problem) => problem.startsWith('compiling every script together: ')),
      `every problem is the compile check's, since no share failed for it: ${JSON.stringify(problems)}`,
    );
  } finally {
    sweep(project, slots, checkouts);
  }
}
