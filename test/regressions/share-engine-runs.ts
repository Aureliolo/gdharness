import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import type { RunResult } from '../../src/suite-report.js';
import { readTimes } from '../../src/suite-times.js';
import { readRun } from '../support/regression/console-reports.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { commandTestEngines, readRunResult } from '../support/regression/run-results.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';

export function testTheCompileTimeOfAReusedShareIsReadFromTheRunnersLine(): void {
  const printed = readRun('gdharness timing: reused engine, compiled together 450 ms\n');
  assert.equal(printed.reusedCompiledSeconds, 0.45, 'read in seconds');
  assert.equal(printed.started, null, 'and not taken for the start of an engine');
  assert.equal(readRun('').reusedCompiledSeconds, null, 'a share without the line has none');
}

const STRAY_REPORT =
  '\tvar args: PackedStringArray = OS.get_cmdline_args()\n' +
  '\tvar at: int = args.find("-rd")\n' +
  '\tvar dir: String = ProjectSettings.globalize_path(args[at + 1])\n' +
  '\tDirAccess.make_dir_recursive_absolute(dir)\n' +
  '\tvar file: FileAccess = FileAccess.open(dir.path_join("stray.html"), FileAccess.WRITE)\n' +
  '\tfile.store_string("x")\n' +
  '\tfile.close()\n';

export function testAStrayReportFailsOnlyTheShareOfAReusedEngineThatWroteIt(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    { a: sharedEngineSuite(STRAY_REPORT), b: sharedEngineSuite(''), c: sharedEngineSuite('') },
    1,
  );
  try {
    assert.notEqual(run.status, 0, run.said);
    assert.deepEqual(
      run.result.engines.map((engine) => engine.passed),
      [false, true, true],
      'only the share that wrote the report fails',
    );
  } finally {
    run.cleanup();
  }
}

export function testAReportRewrittenUnderTheSameNameFailsTheShareThatRewroteIt(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    { a: sharedEngineSuite(STRAY_REPORT), b: sharedEngineSuite(STRAY_REPORT), c: sharedEngineSuite('') },
    1,
  );
  try {
    assert.notEqual(run.status, 0, run.said);
    assert.deepEqual(
      run.result.engines.map((engine) => engine.passed),
      [false, false, true],
      'each share that wrote the report fails, the one that wrote none passes',
    );
  } finally {
    run.cleanup();
  }
}

const LOADS_NOTHING_MORE =
  '\t# Holds every file handle the engine can open past the suite, as a cache a game keeps may.\n' +
  '\tvar held: Array[FileAccess] = []\n' +
  '\tvar own: String = (get_script() as Script).resource_path\n' +
  '\twhile held.size() < 200000:\n' +
  '\t\tvar handle: FileAccess = FileAccess.open(own, FileAccess.READ)\n' +
  '\t\tif handle == null:\n' +
  '\t\t\tbreak\n' +
  '\t\theld.append(handle)\n' +
  '\tEngine.set_meta("held_files", held)\n' +
  '\n';

export function testASharedEngineThatFindsNoCasesHandsItsShareToAFreshEngine(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    { a: sharedEngineSuite(LOADS_NOTHING_MORE), b: sharedEngineSuite(''), c: sharedEngineSuite('') },
    1,
  );
  try {
    assert.deepEqual(
      run.result.engines.map((engine) => engine.passed),
      [false, true, true],
      `the share that broke its engine fails, and both after it ran and passed: ${run.said}`,
    );
    assert.ok(!run.said.includes('never started'), run.said);
    assert.match(run.said, /ran again in a fresh engine/, 'and the run says why it started another');
  } finally {
    run.cleanup();
  }
}

function sharedEngineSuite(body: string): string {
  return `extends GdUnitTestSuite\n\nfunc test_it() -> void:\n${body}\tassert_bool(true).is_true()\n`;
}

function sharedEngineRun(
  engines: { godotPath: string; gdunit: string },
  suites: Readonly<Record<string, string>>,
  slotCount: number,
  extra: readonly string[] = [],
): { said: string; status: number | null; result: RunResult; cleanup: () => void } {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-shared-engine-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-shared-engine-slots-'));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\nconfig/name="SharedEngine"\n',
    ...Object.fromEntries(Object.entries(suites).map(([name, body]) => [`tests/${name}_test.gd`, body])),
  });
  cpSync(engines.gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
  const times = join(project, 'gate', 'suite-times.json');
  const resultFile = join(project, 'gate', 'result.json');
  mkdirSync(dirname(times), { recursive: true });
  writeFileSync(
    times,
    JSON.stringify(
      Object.fromEntries(
        Object.keys(suites).map((name) => [
          `res://tests/${name}_test.gd`,
          { seconds: 40, cases: { test_it: 40 }, peak: 0.25 * 1024 ** 3 },
        ]),
      ),
    ),
  );
  const ran = spawnSyncHidden(
    process.execPath,
    [
      'build/cli.js',
      'test',
      project,
      '--slots',
      slots,
      '--times',
      times,
      '--result',
      resultFile,
      '--engines',
      '2',
      '--slot-count',
      String(slotCount),
      ...extra,
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, GODOT_PATH: engines.godotPath },
      timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
    },
  );
  const said = `${ran.stdout}${ran.stderr}`;
  const cleanup = (): void => {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
  };
  if (/^Memory had room for /m.test(said)) {
    cleanup();
    assert.fail(`the machine had too little memory free for the run these cases need: ${said}`);
  }
  return { said, status: ran.status, result: readRunResult(resultFile), cleanup };
}

export function testARunDealtSharesOverOneSlotStartsOneEngineForThem(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    { a: sharedEngineSuite(''), b: sharedEngineSuite(''), c: sharedEngineSuite('') },
    1,
  );
  try {
    assert.equal(run.status, 0, run.said);
    assert.deepEqual(
      run.result.engines.map((engine) => engine.suites),
      [['res://tests/a_test.gd'], ['res://tests/b_test.gd'], ['res://tests/c_test.gd']],
      `three shares, a suite each: ${run.said}`,
    );
    assert.match(
      run.said,
      /^Before its first suite the engine spent /m,
      `and one engine was started for them: ${run.said}`,
    );
  } finally {
    run.cleanup();
  }
}

export function testAShareInAReusedEngineHasNoStartTime(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(engines, { a: sharedEngineSuite(''), b: sharedEngineSuite('') }, 1);
  try {
    assert.equal(run.status, 0, run.said);
    const starts = run.result.engines.map((engine) => engine.startSeconds);
    assert.ok(
      (starts[0] ?? 0) > 0 && starts[1] === null,
      `the first share has the start its engine took, and the share after it none rather than 0: ${JSON.stringify(starts)}`,
    );
    const compiled = run.result.engines.map((engine) => engine.compiledSeconds);
    assert.ok(
      compiled.every((seconds) => seconds !== null),
      `and each share has the time its suites compiled together, the reused one from the runner's own line: ${JSON.stringify(compiled)}`,
    );
  } finally {
    run.cleanup();
  }
}

export function testACrashInAReusedEngineFailsOnlyItsShareAndTheLaneGoesOn(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    {
      a: sharedEngineSuite(''),
      b: sharedEngineSuite('\tOS.crash("deliberate")\n'),
      c: sharedEngineSuite(''),
    },
    1,
  );
  try {
    assert.equal(run.status, 1, run.said);
    assert.deepEqual(
      run.result.engines.map((engine) => [engine.suites[0], engine.passed]),
      [
        ['res://tests/a_test.gd', true],
        ['res://tests/b_test.gd', false],
        ['res://tests/c_test.gd', true],
      ],
      `only the share that crashed failed: ${run.said}`,
    );
    assert.deepEqual(
      run.result.engines.map((engine) => engine.startSeconds === null),
      [false, true, false],
      `the share after the crash started an engine of its own: ${JSON.stringify(run.result.engines)}`,
    );
  } finally {
    run.cleanup();
  }
}

export function testAnOutOfMemoryShareInAReusedEngineIsNotRunAgain(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const starving =
    '\tawait get_tree().create_timer(1.5).timeout\n\tprinterr("ERROR: Parameter \\"mem\\" is null.\\n   at: alloc_static (core/os/memory.cpp:75)")\n\tassert_int(1).is_equal(2)\n';
  const waiting = '\tawait get_tree().create_timer(1.5).timeout\n';
  const run = sharedEngineRun(
    engines,
    { a: sharedEngineSuite(waiting), b: sharedEngineSuite(starving), c: sharedEngineSuite(waiting) },
    1,
  );
  try {
    assert.equal(run.status, 1, run.said);
    const logs = run.result.logs ?? '';
    assert.deepEqual(
      ['engine-0-again', 'engine-1-again', 'engine-2-again'].map((name) => existsSync(join(logs, name))),
      [false, false, false],
      `no share ran again: ${logs}`,
    );
  } finally {
    run.cleanup();
  }
}

const STARVING_IN_BEFORE =
  'extends GdUnitTestSuite\n\nfunc before() -> void:\n\tprinterr("ERROR: Parameter \\"mem\\" is null.\\n   at: alloc_static (core/os/memory.cpp:75)")\n\nfunc test_it() -> void:\n\tawait get_tree().create_timer(1.5).timeout\n\tassert_bool(true).is_true()\n';

function enginesRunning(result: RunResult, path: string): boolean[] {
  return result.engines.filter((engine) => engine.suites.includes(path)).map((engine) => engine.passed);
}

function anyRunAgain(logs: string): boolean {
  return existsSync(logs) && readdirSync(logs).some((name) => name.endsWith('-again'));
}

export function testAStarvedEngineWithNoFailedCaseIsNotRunAgain(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    { a: STARVING_IN_BEFORE, b: sharedEngineSuite('\tawait get_tree().create_timer(1.5).timeout\n') },
    2,
  );
  try {
    assert.equal(run.status, 1, run.said);
    assert.equal(run.result.passed, false, run.said);
    assert.deepEqual(enginesRunning(run.result, 'res://tests/a_test.gd'), [false], run.said);
    assert.deepEqual(enginesRunning(run.result, 'res://tests/b_test.gd'), [true], run.said);
    assert.ok(
      run.result.problems.some((problem) => problem.includes('the engine ran out of memory')),
      run.result.problems.join('\n'),
    );
    assert.doesNotMatch(run.said, /runs? again/, run.said);
    assert.equal(anyRunAgain(run.result.logs ?? ''), false, `no engine ran again: ${run.said}`);
  } finally {
    run.cleanup();
  }
}

export function testAStarvedEngineBesideARealFailureLeavesBothNamed(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const failing =
    'extends GdUnitTestSuite\n\nfunc test_it() -> void:\n\tawait get_tree().create_timer(1.5).timeout\n\tassert_int(1).is_equal(2)\n';
  const run = sharedEngineRun(engines, { a: STARVING_IN_BEFORE, b: failing }, 2);
  try {
    assert.equal(run.status, 1, run.said);
    assert.deepEqual(enginesRunning(run.result, 'res://tests/a_test.gd'), [false], run.said);
    assert.deepEqual(enginesRunning(run.result, 'res://tests/b_test.gd'), [false], run.said);
    const { problems } = run.result;
    assert.ok(
      problems.some((problem) => problem.includes('the engine ran out of memory')),
      problems.join('\n'),
    );
    assert.ok(
      problems.some((problem) => problem.includes('res://tests/b_test.gd > test_it failed')),
      problems.join('\n'),
    );
    assert.equal(anyRunAgain(run.result.logs ?? ''), false, `no engine ran again: ${run.said}`);
  } finally {
    run.cleanup();
  }
}

export function testAFailedEngineBesideAStarvedOneIsNotRunToPassOnASecondTry(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const failsFirst =
    'extends GdUnitTestSuite\n\nfunc test_it() -> void:\n\tvar marker := ProjectSettings.globalize_path("res://") + "first-run.txt"\n\tvar seen := FileAccess.file_exists(marker)\n\tvar file := FileAccess.open(marker, FileAccess.READ_WRITE if seen else FileAccess.WRITE)\n\tfile.seek_end()\n\tfile.store_line("ran")\n\tfile.close()\n\tawait get_tree().create_timer(1.5).timeout\n\tassert_bool(seen).is_true()\n';
  const run = sharedEngineRun(engines, { a: STARVING_IN_BEFORE, b: failsFirst }, 2);
  try {
    assert.equal(run.status, 1, run.said);
    assert.equal(run.result.passed, false, run.said);
    assert.deepEqual(enginesRunning(run.result, 'res://tests/a_test.gd'), [false], run.said);
    assert.deepEqual(enginesRunning(run.result, 'res://tests/b_test.gd'), [false], run.said);
    const { problems } = run.result;
    assert.ok(
      problems.some((problem) => problem.includes('res://tests/b_test.gd > test_it failed')),
      problems.join('\n'),
    );
    assert.ok(
      problems.some((problem) => problem.includes('the engine ran out of memory')),
      problems.join('\n'),
    );
    assert.equal(anyRunAgain(run.result.logs ?? ''), false, `no engine ran again: ${run.said}`);
  } finally {
    run.cleanup();
  }
}

export function testAHungShareInAReusedEngineIsEndedByTheDeadlineOfItsOwn(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    {
      a: sharedEngineSuite('\tawait get_tree().create_timer(8.0).timeout\n'),
      b: sharedEngineSuite('\tawait get_tree().create_timer(60.0).timeout\n'),
    },
    1,
    ['--deadline', '12'],
  );
  try {
    assert.equal(run.status, 1, run.said);
    const passed = run.result.engines.map((engine) => engine.passed);
    assert.deepEqual(passed, [true, false], `the hung share failed, the one before it passed: ${run.said}`);
    assert.match(run.said, /the engine ran past the 12 s deadline/, run.said);
    const seconds = run.result.engines.map((engine) => engine.seconds);
    assert.ok(
      (seconds[1] ?? 0) >= 10,
      `after the 12 s of its own, not the 12 s of the engine: ${JSON.stringify(seconds)}`,
    );
  } finally {
    run.cleanup();
  }
}

export function testARunNotDealtInSharesStartsEveryEngineForItsOwnPart(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const run = sharedEngineRun(
    engines,
    { a: sharedEngineSuite(''), b: sharedEngineSuite('\tassert_int(1).is_equal(2)\n') },
    2,
    ['--engines', '1'],
  );
  try {
    assert.equal(run.status, 1, run.said);
    assert.doesNotMatch(run.said, /a share at a time/, run.said);
    const logs = run.result.engines.map((engine) => engine.log ?? '');
    assert.equal(logs.length, 1, 'one engine ran');
    for (const log of logs) {
      assert.equal(basename(log), 'engine.log', 'each wrote the log it always has');
      assert.equal(existsSync(join(dirname(log), 'process.log')), false, 'and none was handed shares');
      assert.equal(existsSync(join(dirname(log), 'shares')), false);
    }
    assert.ok(
      run.result.engines.every((engine) => engine.startSeconds !== null),
      'every engine has its start',
    );
  } finally {
    run.cleanup();
  }
}

export function testATestRunDealsByAndRecordsIntoTheTimesItIsGiven(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('times file regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-times-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-slots-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\nconfig/name="TimesNamed"\n',
      'tests/ok_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_one() -> void:\n\tassert_int(1).is_equal(1)\n\n\nfunc test_two() -> void:\n\tawait get_tree().process_frame\n\tassert_int(2).is_equal(2)\n',
      'tests/other_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_other() -> void:\n\tassert_int(3).is_equal(3)\n',
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const test = (...args: string[]): { said: string; status: number | null } => {
      const ran = spawnSyncHidden(
        process.execPath,
        ['build/cli.js', 'test', project, '--slots', slots, ...args],
        {
          encoding: 'utf8',
          env: { ...process.env, GODOT_PATH: godotPath },
          timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
        },
      );
      return { said: `${ran.stdout}${ran.stderr}`, status: ran.status };
    };
    const own = join(project, '.godot', 'gdharness', 'suite-times.json');
    const gateTimes = join(project, 'gate', 'suite-times.json');
    const first = test('--times', gateTimes);
    assert.equal(first.status, 0, first.said);
    const recorded = readTimes(gateTimes);
    assert.deepEqual(
      Object.keys(recorded['res://tests/ok_test.gd']?.cases ?? {}).toSorted(),
      ['test_one', 'test_two'],
      `what the run took, recorded into the file named: ${JSON.stringify(recorded)}`,
    );
    assert.equal(existsSync(own), false, "and nothing into the project's own");

    writeFileSync(own, '{}\n');
    writeFileSync(
      gateTimes,
      JSON.stringify({
        ...recorded,
        'res://tests/ok_test.gd': { seconds: 30, cases: { test_one: 15, test_two: 15 } },
      }),
    );
    const byGateTimes = test('--engines', '2', '--times', gateTimes);
    assert.equal(byGateTimes.status, 0, byGateTimes.said);
    assert.match(
      byGateTimes.said,
      /^Dealt out case by case, since it took more than an engine's share of this run \(\d+ s\) last time: res:\/\/tests\/ok_test\.gd\.$/m,
      `dealt by the times in the file named, the project's own being empty: ${byGateTimes.said}`,
    );
    assert.equal(readFileSync(own, 'utf8'), '{}\n', "the project's own left as it was");
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
  }
}
