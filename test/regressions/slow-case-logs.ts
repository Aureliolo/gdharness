import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { constants, getPriority, setPriority, tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { priorityNamed, priorityOf } from '../../src/priority.js';
import { SLOW_RUN_MARK, sweepRunDirectories } from '../../src/run-directories.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { RunLogs } from '../../src/suite-launch.js';
import { slowCasesOf, slowTimeSaid } from '../../src/suite-report.js';
import { cannedRun, caseLine, readRun, S_TEST } from '../support/regression/console-reports.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { readRunResult } from '../support/regression/run-results.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { slotHeldElsewhere } from '../support/regression/test-command-projects.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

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

export function testAnEnginesPriorityIsNamedAsItsPlatformNamesIt(): void {
  assert.equal(priorityNamed(10, 'win32'), 'below normal');
  assert.equal(priorityNamed(0, 'win32'), 'normal');
  assert.equal(priorityNamed(19, 'win32'), 'idle');
  assert.equal(priorityNamed(-14, 'win32'), 'high');
  assert.equal(priorityNamed(7, 'win32'), 'priority 7', 'a value no class has');
  assert.equal(priorityNamed(10, 'linux'), 'nice 10');
  assert.equal(priorityNamed(0, 'darwin'), 'nice 0');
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

export function testFailedAndSlowRunsAreSweptApart(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-sweep-kinds-'));
  try {
    const made = (start: number, slow: boolean): string => {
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
      new RegExp(
        `^ {2}res://tests/slow_test\\.gd > test_slow \\d+\\.\\d{3} s, engine \\d, slot \\d+, priority ${priorityNamed(getPriority())}: .*engine\\.log$`,
        'm',
      ),
      slow.said,
    );
    assert.match(slow.said, /^Passed: /m, slow.said);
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

    const slowSuite = (name: string): string =>
      `extends GdUnitTestSuite\n\nfunc ${name}() -> void:\n\tawait get_tree().create_timer(1.3).timeout\n\tassert_bool(true).is_true()\n`;
    const names = ['test_slow_a', 'test_slow_b', 'test_slow_c'];
    const suiteOf = (name: string): string => `tests/${name.replace('test_', '')}_test.gd`;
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
