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
import { availableParallelism, constants, getPriority, setPriority, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alive, exitOf } from '../../src/alive.js';
import { answerJson } from '../../src/answer-json.js';
import { callProgress, stillGoingSaid, withCallSignal } from '../../src/call-signal.js';
import { declaredClasses, withAddonClassesCounted } from '../../src/class-cache.js';
import type { CutTestRun } from '../../src/cut-test-run.js';
import { cutTestRunNote, keepCutTestRun, takeCutTestRun } from '../../src/cut-test-run.js';
import {
  ensureHelperCompiled,
  helperExit,
  helperStep,
  spawnOnDesktop,
  throughHelper,
} from '../../src/desktop.js';
import {
  endingWithRunner,
  heldToCores,
  SLOW_RUN_MARK,
  sweepRunDirectories,
  watchedEngine,
} from '../../src/engine-launch.js';
import { WALK_BEGAN, WALK_ENDED } from '../../src/engine-leaks.js';
import { howItEnded, runEngine } from '../../src/engine-run.js';
import type { Sample } from '../../src/engine-spent.js';
import { nowSeconds, processorSecondsOf, STARVED } from '../../src/engine-spent.js';
import { EngineUsageError } from '../../src/errors.js';
import type { LogEntry } from '../../src/game-log.js';
import type { ScriptError } from '../../src/junit.js';
import { HIDDEN_WINDOW_FPS, resolveHeadless, SAVES_NOT_MOVED_NOTE, savesStayPut } from '../../src/launch.js';
import { seedExtensionList } from '../../src/library-copies.js';
import { LOG_LIMIT_BYTES, prependTo, readLog } from '../../src/log-read.js';
import { priorityNamed, priorityOf } from '../../src/priority.js';
import { processTree } from '../../src/process-children.js';
import type { CheckScript } from '../../src/script-origins.js';
import { originsOf, withoutListed } from '../../src/script-origins.js';
import { scriptsToDiagnose } from '../../src/server/script-diagnostics.js';
import { finishedBeforeTheEnd, foldedScriptErrors, scriptErrorsNote } from '../../src/server/test-answer.js';
import {
  aboveTheRunner,
  testPathsIn,
  withoutUidUnder,
  withPreviousCut,
  withUidsMissing,
} from '../../src/server/test-run.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { COMPILED_SAID, judgeCompile, judgeEngine } from '../../src/suite-judge.js';
import type { SuiteTimes } from '../../src/suite-plan.js';
import { readTimes, writeJson } from '../../src/suite-plan.js';
import type { RunResult } from '../../src/suite-run.js';
import {
  displayFlags,
  importNeeded,
  RunLogs,
  sharesSaid,
  slowCasesOf,
  slowTimeSaid,
  testOptionsOf,
} from '../../src/suite-run.js';
import { asArray, asNumber, asObject, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { contentOf, isRecord, parseTextContent } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { cannedRun, caseLine, readRun, S_TEST } from '../support/regression/console-reports.js';
import { writeImported } from '../support/regression/imported-files.js';
import { jsonOf } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS, windowedRunRefused } from '../support/regression/played-games.js';
import { commandTestEngines, readRunResult } from '../support/regression/run-results.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { cameTrue, untilTrue } from '../support/regression/stand-in-engines.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import {
  commandTestProject,
  dealingTestCommand,
  EMBED_REFUSED,
  OS_LOCK_URL,
  slotHeldElsewhere,
  userDataLeftBy,
} from '../support/regression/test-command-projects.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

/**
 * A suite declaring [param constant] true whose one case passes only where the engine builds the
 * accessibility tree: a Control in the tree has an accessibility element two frames on.
 */
function accessibilityTreeSuite(constant: string): string {
  return [
    'extends GdUnitTestSuite',
    '',
    `const ${constant}: bool = true`,
    '',
    '',
    'func test_tree() -> void:',
    '\tvar shown: Control = auto_free(Control.new())',
    '\tget_tree().root.add_child(shown)',
    '\tawait get_tree().process_frame',
    '\tawait get_tree().process_frame',
    '\tassert_bool(shown.get_accessibility_element().is_valid()) \\',
    '\t\t.override_failure_message("no accessibility element for a Control in the tree") \\',
    '\t\t.is_true()',
    '',
  ].join('\n');
}

/**
 * A suite whose control counts the engine's NOTIFICATION_ACCESSIBILITY_UPDATE and makes a
 * sub-element there, which code describing its parts to a screen reader does.
 */
function accessibilityUpdatesSuite(): string {
  return [
    'extends GdUnitTestSuite',
    '',
    'const GDHARNESS_ACCESSIBILITY: bool = true',
    '',
    '',
    'class Counted:',
    '\textends Control',
    '',
    '\tvar updates: int = 0',
    '\tvar part: RID = RID()',
    '',
    '\tfunc _notification(what: int) -> void:',
    '\t\tif what != NOTIFICATION_ACCESSIBILITY_UPDATE:',
    '\t\t\treturn',
    '\t\tupdates += 1',
    '\t\tif not part.is_valid():',
    '\t\t\tpart = DisplayServer.accessibility_create_sub_element(',
    '\t\t\t\tget_accessibility_element(), DisplayServer.ROLE_STATIC_TEXT',
    '\t\t\t)',
    '',
    '',
    'func test_updates() -> void:',
    '\tvar shown: Counted = auto_free(Counted.new())',
    '\tget_tree().root.add_child(shown)',
    '\tfor _frame: int in 10:',
    '\t\tawait get_tree().process_frame',
    '\tassert_int(shown.updates) \\',
    '\t\t.override_failure_message("the control was sent no accessibility update") \\',
    '\t\t.is_greater(0)',
    '\tassert_bool(DisplayServer.accessibility_has_element(shown.part)) \\',
    '\t\t.override_failure_message("the sub-element made in the update is not in the tree") \\',
    '\t\t.is_true()',
    '',
  ].join('\n');
}

/**
 * The suite times a run wrote to [param file]. readTimes reads past a missing file and a malformed
 * entry, as a run must, and a case checking what the writer wrote must not.
 */
function timesWritten(file: string): SuiteTimes {
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(isRecord(parsed), `${file} holds an object: ${JSON.stringify(parsed)}`);
  const times = readTimes(file);
  assert.deepEqual(Object.keys(times), Object.keys(parsed), `every entry in ${file} is a suite time`);
  return times;
}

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
      // An empty value read as the directory the command ran in, for a path that was a variable
      // holding nothing.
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
 * and names the case, its time, the engine's slot and priority and the log in its report and result.
 * A failing run keeps every engine's as before, a run with no slow case or no option keeps none, and
 * the kept run's directory is one the sweep ages out like a failed run's.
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
    // Every suite recorded at 40 s, written again before each run since a run records what it took.
    // Each suite is then dealt an engine's share whatever memory a machine has free: a machine with
    // room for one engine at once hands the suites out a share at a time, and still starts one
    // engine for each.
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
        await new Promise((settle) => holder.once('exit', settle));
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

/**
 * Every call whose client asked for progress hears from the server while it runs, whichever tool
 * it is. Only test runs and the diagnostics loop reported, so Claude Code's thirty-minute idle limit
 * cut off a forty-five-minute `editor_run wait` while the game it watched kept running.
 */
export async function testEveryLongCallIsHeardFrom(): Promise<void> {
  assert.equal(stillGoingSaid('editor_run', 'wait', 125_400), 'editor_run wait is still going, 2m 5s in.');
  assert.equal(stillGoingSaid('editor_status', null, 3200), 'editor_status is still going, 3s in.');
  const still = { everyMs: 60, said: (elapsedMs: number) => `still ${String(elapsedMs)}` };

  // A call that says nothing is sent the heartbeat, again and again, and nothing once it has answered.
  // The call runs until it has heard three, so a tick a busy event loop delays cannot fail the case.
  const quiet: { number: number; message: string }[] = [];
  await withCallSignal(
    undefined,
    () => untilTrue(() => quiet.length >= 3, 10_000),
    (number, message) => {
      quiet.push({ number, message });
    },
    still,
  );
  const heard = quiet.length;
  assert.ok(heard >= 3 && quiet.every((each) => each.message.startsWith('still ')), JSON.stringify(quiet));
  assert.ok(
    quiet.every((each, at) => at === 0 || each.number > (quiet[at - 1]?.number ?? 0)),
    `with numbers that rise: ${JSON.stringify(quiet)}`,
  );
  await delay(200);
  assert.equal(quiet.length, heard, `and stops when the call answers: ${JSON.stringify(quiet)}`);

  // A call that reports for itself more often than the interval is never sent the heartbeat on top.
  const busy: string[] = [];
  await withCallSignal(
    undefined,
    async () => {
      for (let at = 0; at < 8; at += 1) {
        callProgress()?.(at, 'own');
        await delay(30);
      }
    },
    (_number, message) => {
      busy.push(message);
    },
    still,
  );
  assert.deepEqual(busy, Array(8).fill('own'), 'a call reporting for itself is left to say its own');

  // And one that falls silent after reporting is heard from again an interval after its last word.
  const lapsed: string[] = [];
  await withCallSignal(
    undefined,
    async () => {
      callProgress()?.(0, 'own');
      await delay(150);
    },
    (_number, message) => {
      lapsed.push(message);
    },
    still,
  );
  assert.ok(
    lapsed[0] === 'own' && lapsed.slice(1).some((message) => message.startsWith('still ')),
    JSON.stringify(lapsed),
  );

  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names nothing usable.');
    }
    console.log('long call regression: engine half skipped (Godot not found)');
    return;
  }
  // Through a real server: a wait on a game that runs past the interval, which says nothing of its own.
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-long-call-'));
  const server = new ServerProcess({ env: { GODOT_PATH: godotPath, GDHARNESS_HEARTBEAT_MS: '2000' } });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="LongCall"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tawait get_tree().create_timer(6.0).timeout\n\tget_tree().quit()\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    await server.initialize('regression-test');
    const started = parseTextContent(
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: project, op: 'start', headless: true } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.equal(get(started, 'through'), 'gdharness', JSON.stringify(started));
    const waited = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: { op: 'wait', timeoutMs: 60_000 },
          _meta: { progressToken: 'waiting' },
        },
        90_000,
      ),
    );
    assert.equal(get(waited, 'running'), false, `the wait saw the game end: ${JSON.stringify(waited)}`);
    const told = server.notifications
      .filter((message) => message.method === 'notifications/progress')
      .map((message) => (isRecord(message.params) ? message.params : {}))
      .filter((params) => params['progressToken'] === 'waiting')
      .map((params) => text(params['message']));
    assert.ok(
      told.length >= 1 &&
        told.every((message) => /^editor_run wait is still going, \d+s in\.$/.test(message)),
      `a wait that says nothing of its own is told it is still going: ${JSON.stringify(told)}`,
    );
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * Has a process of its own wait for the slot at [param lock] to be seen held and then free, and take
 * it for [param ms], as another run waiting on the machine's slots would. It looks every 2 ms, so it
 * takes a slot given back before a take polling every second does.
 */
function slotTakenWhenFreed(lock: string, ms: number): ReturnType<typeof spawnHidden> {
  return spawnHidden(
    process.execPath,
    [
      '-e',
      `import(${JSON.stringify(OS_LOCK_URL)}).then(({ tryOsLock }) => {
  let seenHeld = false;
  const look = setInterval(() => {
    const taken = tryOsLock(${JSON.stringify(lock)});
    if (taken === null) { seenHeld = true; return; }
    if (!seenHeld) { taken.release(); return; }
    clearInterval(look);
    setTimeout(() => { taken.release(); process.exit(0); }, ${String(ms)});
  }, 2);
});`,
    ],
    { stdio: 'ignore' },
  );
}

/**
 * The tests addon's waits, tween steps and input events, in a real engine: a tween stepped to its
 * end leaves the callback after it until `past` gives it a frame more, a wait asks once a frame and
 * gives up on its bound, `still` holds while a tween runs, and each event reaches what it is built
 * for when the engine is handed it, a button, an action, a key binding and a pad binding.
 */
export function testTheTestHelpersWaitStepAndPress(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names nothing usable.');
    }
    console.log('test helpers regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-helpers-'));
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Helpers"\n',
      'case/helpers.tscn':
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://case/helpers.gd" id="1"]\n\n[node name="Helpers" type="Node"]\nscript = ExtResource("1")\n',
      'case/helpers.gd': [
        'extends Node',
        '',
        'var value: float = 0.0',
        'var after: bool = false',
        'var pressed_count: int = 0',
        '',
        '',
        'func _ready() -> void:',
        '\tvar tween: Tween = create_tween()',
        '\ttween.tween_property(self, "value", 1.0, 1.0)',
        '\ttween.tween_callback(func() -> void: after = true)',
        '\tGdhTweens.step(get_tree(), 0.5)',
        '\tprint("half=%.3f" % value)',
        '\tGdhTweens.step(get_tree(), 0.5)',
        '\tprint("whole=%.3f after=%s" % [value, after])',
        '\tGdhTweens.past(get_tree(), 0.0)',
        '\tprint("past after=%s" % after)',
        '\tvar asked: Array[int] = [0]',
        '\tvar fifth: Callable = func() -> bool:',
        '\t\tasked[0] += 1',
        '\t\treturn asked[0] >= 5',
        '\tvar reached: bool = await GdhWait.until(get_tree(), fifth)',
        '\tprint("until=%s asked=%d" % [reached, asked[0]])',
        '\tvar began: int = Time.get_ticks_msec()',
        '\tvar never: bool = await GdhWait.until(get_tree(), func() -> bool: return false, 200)',
        '\tprint("never=%s bounded=%s" % [never, Time.get_ticks_msec() - began < 5000])',
        '\tvar long: Tween = create_tween()',
        '\tlong.tween_property(self, "value", 2.0, 30.0)',
        '\tvar still_running: bool = await GdhWait.still(get_tree(), 3, 200)',
        '\tlong.kill()',
        '\tvar still_after: bool = await GdhWait.still(get_tree())',
        '\tprint("still while running=%s after kill=%s" % [still_running, still_after])',
        '\tvar button: Button = Button.new()',
        '\tbutton.position = Vector2(10, 10)',
        '\tbutton.size = Vector2(100, 40)',
        '\tbutton.pressed.connect(func() -> void: pressed_count += 1)',
        '\tadd_child(button)',
        '\tawait GdhWait.frames(get_tree(), 2)',
        '\tInput.parse_input_event(GdhEvent.click(Vector2(30, 25)))',
        '\tInput.parse_input_event(GdhEvent.release(Vector2(30, 25)))',
        '\tawait GdhWait.frames(get_tree(), 2)',
        '\tprint("button pressed=%d" % pressed_count)',
        '\tInputMap.add_action("go")',
        '\tInput.parse_input_event(GdhEvent.action("go"))',
        '\tawait GdhWait.frames(get_tree(), 1)',
        '\tprint("action go=%s" % Input.is_action_pressed("go"))',
        '\tInputMap.add_action("jump")',
        '\tInputMap.action_add_event("jump", GdhEvent.key(KEY_SPACE))',
        '\tInput.parse_input_event(GdhEvent.key(KEY_SPACE))',
        '\tawait GdhWait.frames(get_tree(), 1)',
        '\tprint("key jump=%s" % Input.is_action_pressed("jump"))',
        '\tInputMap.add_action("confirm")',
        '\tInputMap.action_add_event("confirm", GdhEvent.pad(JOY_BUTTON_A))',
        '\tInput.parse_input_event(GdhEvent.pad(JOY_BUTTON_A))',
        '\tawait GdhWait.frames(get_tree(), 1)',
        '\tprint("pad confirm=%s" % Input.is_action_pressed("confirm"))',
        '\tInputMap.add_action("tap")',
        '\tInputMap.action_add_event("tap", GdhEvent.key(KEY_T))',
        '\tvar taps: Array[String] = []',
        '\tget_tree().root.window_input.connect(func(event: InputEvent) -> void:',
        '\t\tif event.is_action("tap"):',
        '\t\t\ttaps.append(str(event.is_pressed()))',
        '\t)',
        '\tGdhEvent.press_and_release(GdhEvent.key(KEY_T))',
        '\tprint("tap=%s held=%s" % [",".join(taps), Input.is_action_pressed("tap")])',
        '\tGdhEvent.press_and_release(GdhEvent.click(Vector2(30, 25)))',
        '\tprint("tapped button pressed=%d mouse held=%d" % [pressed_count, Input.get_mouse_button_mask()])',
        '\tGdhEvent.press_and_release(GdhEvent.pad(JOY_BUTTON_A))',
        '\tprint("pad let go confirm=%s" % Input.is_action_pressed("confirm"))',
        '\tvar click: InputEventMouseButton = GdhEvent.click(Vector2(3, 4), MOUSE_BUTTON_RIGHT)',
        '\tprint("click=%d %s %s %s mask=%d" % [click.button_index, click.pressed, click.position, click.global_position, click.button_mask])',
        '\tvar wheel: InputEventMouseButton = GdhEvent.wheel(Vector2(1, 2), false)',
        '\tprint("wheel=%d %s" % [wheel.button_index, wheel.pressed])',
        '\tvar moved: InputEventMouseMotion = GdhEvent.motion(Vector2(5, 6), Vector2(1, 0), MOUSE_BUTTON_MASK_LEFT)',
        '\tprint("motion=%s %s %s mask=%d" % [moved.position, moved.global_position, moved.relative, moved.button_mask])',
        '\tvar axis: InputEventJoypadMotion = GdhEvent.axis(JOY_AXIS_LEFT_X, -0.5, 1)',
        '\tprint("axis=%d %.2f device=%d" % [axis.axis, axis.axis_value, axis.device])',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
    });
    const env = { ...process.env, GODOT_PATH: godotPath };
    const setUp = spawnSyncHidden(
      process.execPath,
      [resolve('build', 'cli.js'), 'setup', project, '--no-connect', '--no-skill', '--no-runtime', '--yes'],
      { encoding: 'utf8', env, timeout: 4 * ENGINE_CALL_TIMEOUT_MS },
    );
    assert.equal(setUp.status, 0, `${setUp.stdout}${setUp.stderr}`);
    const ran = spawnSyncHidden(
      godotPath,
      ['--headless', '--audio-driver', 'Dummy', '--path', project, 'res://case/helpers.tscn'],
      { encoding: 'utf8', env, timeout: ENGINE_CALL_TIMEOUT_MS },
    );
    const said = `${ran.stdout}${ran.stderr}`;
    assert.equal(ran.status, 0, said);
    assert.doesNotMatch(said, /SCRIPT ERROR|^ERROR:/m, said);
    assert.deepEqual(
      said.split(/\r?\n/).filter((line) => /^[a-z]+[ =]/.test(line) && !line.startsWith('Godot')),
      [
        'half=0.500',
        'whole=1.000 after=false',
        'past after=true',
        'until=true asked=5',
        'never=false bounded=true',
        'still while running=false after kill=true',
        'button pressed=1',
        'action go=true',
        'key jump=true',
        'pad confirm=true',
        'tap=true,false held=false',
        'tapped button pressed=2 mouse held=0',
        'pad let go confirm=false',
        'click=2 true (3.0, 4.0) (3.0, 4.0) mask=2',
        'wheel=5 true',
        'motion=(5.0, 6.0) (5.0, 6.0) (1.0, 0.0) mask=1',
        'axis=0 -0.50 device=1',
      ],
      said,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** The frame wait a test engine on Windows is given, from the measurements beside it in listed.gd. */
const WINDOWS_FRAME_SLEEP_USEC = 6000;

const FRAME_SLEEP_USEC = 1000;

interface SleepProbe {
  readonly said: string;
  readonly status: number | null;
  readonly start: { pid: number; at: number; frames: number } | null;
  readonly end: { pid: number; at: number; frames: number } | null;
  /** The engine's processor seconds read between the two stamps, with the clock time of each reading. */
  readonly readings: { at: number; seconds: number }[];
}

function stampOf(file: string): { pid: number; at: number; frames: number } | null {
  if (!existsSync(file)) {
    return null;
  }
  const [pid, at, frames] = readFileSync(file, 'utf8').trim().split(' ').map(Number);
  return pid === undefined || at === undefined || frames === undefined ? null : { pid, at, frames };
}

/**
 * Runs one gdUnit4 case in a project through the test command and reads what it stamped: the engine's
 * pid, the time and the frame count when the case's wait began and ended. [param sampling] has the
 * engine's processor time read in between. Null where no engine is to be had and none is required.
 */
async function runSleepProbe(
  body: string,
  options: { args?: string[]; settings?: string; sampling?: boolean } = {},
): Promise<SleepProbe | null> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('frame wait regression skipped (Godot or gdUnit4 not found)');
    return null;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-frame-wait-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-frame-wait-slots-'));
  const stamps = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-frame-wait-out-'));
  try {
    writeTree(project, {
      'project.godot': `config_version=5\n\n[application]\nconfig/name="FrameWait"\n${options.settings ?? ''}`,
      'tests/wait_test.gd':
        'extends GdUnitTestSuite\n\n' +
        'func _stamp(name: String) -> void:\n' +
        '\tvar f: FileAccess = FileAccess.open(OS.get_environment("STAMPS") + "/" + name, FileAccess.WRITE)\n' +
        '\tf.store_string("%d %f %d" % [OS.get_process_id(), Time.get_unix_time_from_system(), Engine.get_process_frames()])\n' +
        '\tf.close()\n\n' +
        'func test_wait() -> void:\n' +
        '\t_stamp("start.txt")\n' +
        body +
        '\t_stamp("end.txt")\n',
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const child = spawnHidden(
      process.execPath,
      ['build/cli.js', 'test', project, '--slots', slots, ...(options.args ?? [])],
      {
        env: {
          ...process.env,
          GODOT_PATH: godotPath,
          STAMPS: stamps,
          RUNNER_GD: resolve('build', 'godot', 'tests', 'listed.gd').replaceAll('\\', '/'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let said = '';
    child.stdout.on('data', (chunk: Buffer) => (said += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (said += chunk.toString()));
    const exited = new Promise<number | null>((done) => child.once('close', done));
    const killer = setTimeout(() => child.kill(), 4 * ENGINE_CALL_TIMEOUT_MS);
    const readings: SleepProbe['readings'] = [];
    const over = { ended: false };
    void exited.then(() => (over.ended = true));
    while (!over.ended) {
      const start = stampOf(join(stamps, 'start.txt'));
      if (options.sampling && start && !existsSync(join(stamps, 'end.txt'))) {
        const seconds = (await processorSecondsOf([start.pid])).get(start.pid);
        if (seconds !== undefined && !existsSync(join(stamps, 'end.txt'))) {
          readings.push({ at: Date.now() / 1000, seconds });
        }
      }
      await delay(100);
    }
    const status = await exited;
    clearTimeout(killer);
    return {
      said,
      status,
      start: stampOf(join(stamps, 'start.txt')),
      end: stampOf(join(stamps, 'end.txt')),
      readings,
    };
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
    rmSync(stamps, { recursive: true, force: true });
  }
}

/**
 * A test engine sleeps after each frame for the wait the system it runs on sleeps through: the
 * measured one on Windows, where a short delay spins, and 1 ms on Linux and macOS. The runner's own
 * answer for each system is read through the script the server ships.
 */
export async function testATestEngineGetsTheFrameWaitItsSystemSleepsThrough(): Promise<void> {
  const wanted = process.platform === 'win32' ? WINDOWS_FRAME_SLEEP_USEC : FRAME_SLEEP_USEC;
  const probe = await runSleepProbe(
    [
      '\tvar runner: GDScript = load(OS.get_environment("RUNNER_GD")) as GDScript',
      `\tassert_int(OS.low_processor_usage_mode_sleep_usec).is_equal(${String(wanted)})`,
      '\tassert_int(runner.call("frame_sleep_usec", "Windows", 0)).is_equal(' +
        String(WINDOWS_FRAME_SLEEP_USEC) +
        ')',
      `\tassert_int(runner.call("frame_sleep_usec", "Linux", 0)).is_equal(${String(FRAME_SLEEP_USEC)})`,
      `\tassert_int(runner.call("frame_sleep_usec", "macOS", 0)).is_equal(${String(FRAME_SLEEP_USEC)})`,
      '',
    ].join('\n'),
  );
  if (probe) {
    assert.equal(probe.status, 0, probe.said);
    assert.ok(probe.end, `the case ran to its end: ${probe.said}`);
  }
}

/** A case waiting on a thread keeps its engine under half a core, where a spinning wait used most of one. */
export async function testACaseWaitingOnAThreadUsesUnderHalfACore(): Promise<void> {
  const probe = await runSleepProbe(
    [
      '\tvar t: Thread = Thread.new()',
      '\tvar _s: int = t.start(func() -> void: OS.delay_msec(3000))',
      '\twhile t.is_alive():',
      '\t\tawait get_tree().process_frame',
      '\tt.wait_to_finish()',
      '',
    ].join('\n'),
    { sampling: true },
  );
  if (!probe) {
    return;
  }
  assert.equal(probe.status, 0, probe.said);
  const first = probe.readings.at(0);
  const last = probe.readings.at(-1);
  assert.ok(
    first && last && last.at - first.at >= 1.5,
    `the engine was read across the wait: ${JSON.stringify(probe.readings)}`,
  );
  const cores = (last.seconds - first.seconds) / (last.at - first.at);
  // A spinning engine held 0.73 to 0.97 of a core, and a sleeping one 0.07 here and 0.25 on a
  // shared CI runner, so half a core tells the two apart on either.
  assert.ok(
    cores < 0.5,
    `the engine used ${cores.toFixed(2)} of a core over the wait: ${JSON.stringify(probe.readings)}`,
  );
}

/** A case awaiting 300 frames ends within a few seconds, whatever the frame wait. */
export async function testACaseAwaitingThreeHundredFramesEndsInSeconds(): Promise<void> {
  const probe = await runSleepProbe(
    ['\tfor i: int in 300:', '\t\tawait get_tree().process_frame', ''].join('\n'),
  );
  if (probe === null) {
    return;
  }
  assert.ok(probe.start && probe.end, `the case ran to its end: ${probe.said}`);
  assert.equal(probe.status, 0, probe.said);
  assert.equal(probe.end.frames - probe.start.frames >= 300, true, 'the frames passed');
  const took = probe.end.at - probe.start.at;
  assert.ok(took < 8, `300 frames took ${took.toFixed(2)} s`);
}

/** A suite naming its own frame cap, by flag or by project setting, keeps it and the 1 ms wait. */
export async function testASuiteNamingItsOwnFrameCapKeepsIt(): Promise<void> {
  const body = (cap: number): string =>
    [
      '\tvar runner: GDScript = load(OS.get_environment("RUNNER_GD")) as GDScript',
      ...['Windows', 'Linux', 'macOS'].map(
        (system) =>
          `\tassert_int(runner.call("frame_sleep_usec", "${system}", ${String(cap)})).is_equal(${String(FRAME_SLEEP_USEC)})`,
      ),
      `\tassert_int(Engine.max_fps).is_equal(${String(cap)})`,
      `\tassert_int(OS.low_processor_usage_mode_sleep_usec).is_equal(${String(FRAME_SLEEP_USEC)})`,
      '',
    ].join('\n');
  const byFlag = await runSleepProbe(body(30), { args: ['--engine-arg', '--max-fps', '--engine-arg', '30'] });
  if (byFlag) {
    assert.equal(byFlag.status, 0, byFlag.said);
    assert.ok(byFlag.end, `the case ran to its end: ${byFlag.said}`);
  }
  const bySetting = await runSleepProbe(body(30), { settings: 'run/max_fps=30\n' });
  if (bySetting) {
    assert.equal(bySetting.status, 0, bySetting.said);
    assert.ok(bySetting.end, `the case ran to its end: ${bySetting.said}`);
  }
}

/** A project setting its own low-processor wait still gets the frame wait the runner chooses for the system. */
export async function testAProjectSettingItsOwnLowProcessorWaitGetsTheRunnersWait(): Promise<void> {
  const wanted = process.platform === 'win32' ? WINDOWS_FRAME_SLEEP_USEC : FRAME_SLEEP_USEC;
  const probe = await runSleepProbe(
    `\tassert_int(OS.low_processor_usage_mode_sleep_usec).is_equal(${String(wanted)})\n`,
    { settings: 'run/low_processor_mode=true\nrun/low_processor_mode_sleep_usec=20000\n' },
  );
  if (probe) {
    assert.equal(probe.status, 0, probe.said);
    assert.ok(probe.end, `the case ran to its end: ${probe.said}`);
  }
}

/**
 * A headless suite run starts the engine with the same flags through project_test as through
 * gdharness test, so a suite reading its own command line passes under both. Only the windowed
 * project_test run named the dummy audio driver, and a suite asserting it failed there alone.
 *
 * Read off the process table while the suite holds, because the engine hands a script none of the
 * options it took for itself: OS.get_cmdline_args() leaves out --headless and --audio-driver alike.
 */
export async function testASuiteRunHasNoSoundWhicheverWayItStarts(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, env } = commandTestProject(engines.godotPath, engines.gdunit);
  const pidFile = join(project, 'driver_pid.txt');
  const seenFile = join(project, 'driver_seen.txt');
  try {
    writeTree(project, {
      'tests/driver_test.gd': [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_held_while_read() -> void:',
        '\tvar mark: FileAccess = FileAccess.open("res://driver_pid.txt", FileAccess.WRITE)',
        '\tmark.store_string(str(OS.get_process_id()))',
        '\tmark.close()',
        '\tvar waited: int = 0',
        '\twhile not FileAccess.file_exists("res://driver_seen.txt") and waited < 600:',
        '\t\tawait get_tree().create_timer(0.1).timeout',
        '\t\twaited += 1',
        '\tassert_bool(FileAccess.file_exists("res://driver_seen.txt")).is_true()',
        '',
      ].join('\n'),
    });
    // The engine command line of the run [param running] starts, read once its suite says its pid.
    const commandOfTheSuite = async (running: Promise<unknown>): Promise<string> => {
      rmSync(pidFile, { force: true });
      rmSync(seenFile, { force: true });
      let pid = 0;
      for (let waited = 0; waited < 120_000 && pid === 0; waited += 250) {
        await delay(250);
        pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) || 0 : 0;
      }
      assert.ok(pid > 0, 'the suite said which engine runs it');
      const command = (await processTree())?.get(pid)?.command ?? '';
      writeFileSync(seenFile, 'seen\n');
      await running;
      return command;
    };

    let said = '';
    const command = await commandOfTheSuite(
      new Promise<number | null>((settle) => {
        const child = spawnHidden(
          process.execPath,
          ['build/cli.js', 'test', project, '--slots', slots, '--import', 'tests/driver_test.gd'],
          { env, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        child.stdout.on('data', (chunk: Buffer) => {
          said += String(chunk);
        });
        child.stderr.on('data', (chunk: Buffer) => {
          said += String(chunk);
        });
        child.on('close', settle);
      }).then((status) => {
        assert.equal(status, 0, said);
      }),
    );
    assert.match(command, /--headless/, `gdharness test runs it headless: ${command}`);
    assert.match(command, /--audio-driver"?\s+"?Dummy\b/, `gdharness test names no sound: ${command}`);

    await withStdioServer(
      async (_call, request) => {
        let blocks: string[] = [];
        const tool = await commandOfTheSuite(
          request(
            'tools/call',
            { name: 'project_test', arguments: { projectPath: project, path: 'res://tests/driver_test.gd' } },
            ENGINE_CALL_TIMEOUT_MS * 3,
          ).then((response) => {
            blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
          }),
        );
        const answer = JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
        assert.equal(get(answer, 'verdict'), 'passed', blocks.join('\n'));
        assert.match(tool, /--headless/, `project_test runs it headless: ${tool}`);
        assert.match(
          tool,
          /--audio-driver"?\s+"?Dummy\b/,
          `and names no sound, as gdharness test does: ${tool}`,
        );
      },
      { GODOT_PATH: engines.godotPath },
    );
  } finally {
    sweep(project, slots, checkouts);
  }
}

export async function testTheTestCommandRunsAndJudgesAProject(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, env, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    // Without --import: a project with no class cache is imported whatever the switches say, since
    // gdUnit4's runner extends classes only the cache names.
    const first = test('tests/ok_test.gd', 'tests/declared_test.gd');
    assert.equal(first.status, 0, first.said);
    assert.match(first.said, /^The project has never been imported, so it is imported first\.$/m, first.said);
    // Nothing is timed yet, so each suite has an engine of its own unless the machine's room holds
    // the run back, which the run then says: held by memory, the first share is all of it.
    assert.match(
      first.said,
      /asked for, since|at a time, since|^Memory had room for /m.test(first.said)
        ? /^Passed: 4 cases in 2 suites across 1 engine, /m
        : /^Passed: 4 cases in 2 suites across [12] engines?, /m,
      first.said,
    );
    assert.doesNotMatch(first.said, /The import was skipped/, 'a project never imported is imported');
    assert.match(
      first.said,
      /^The slowest suites: res:\/\/tests\/(?:ok|declared)_test\.gd \d+\.\d s, res:\/\/tests\/(?:ok|declared)_test\.gd \d+\.\d s\.$/m,
      first.said,
    );
    assert.ok(existsSync(join(project, '.godot', 'global_script_class_cache.cfg')), first.said);
    const state = join(project, '.godot', 'gdharness');
    const times = timesWritten(join(state, 'suite-times.json'));
    assert.deepEqual(
      Object.keys(times).toSorted(),
      ['res://tests/declared_test.gd', 'res://tests/ok_test.gd'],
      'both timed',
    );
    assert.deepEqual(Object.keys(times['res://tests/ok_test.gd']?.cases ?? {}).toSorted(), [
      'test_one',
      'test_two',
    ]);
    const passed = asObject(
      JSON.parse(readFileSync(join(state, 'suite-passed.json'), 'utf8')),
      'suite-passed.json',
    );
    assert.deepEqual(
      Object.keys(passed).toSorted(),
      ['res://tests/declared_test.gd', 'res://tests/ok_test.gd'],
      'both passed',
    );
    assert.deepEqual(leftInSlots(slots), [], 'every slot given back');
    assert.equal(
      existsSync(join(project, '.godot', 'gdharness', 'test-runs')) &&
        readdirSync(join(project, '.godot', 'gdharness', 'test-runs')).length > 0,
      false,
      'a passing run keeps no logs',
    );

    // Nothing changed since, so nothing to import. Then a new file to import, then one that fails.
    const unchanged = test('--import', 'tests/ok_test.gd');
    assert.match(
      unchanged.said,
      /^The import was skipped: every imported file and the class cache are current\.$/m,
      unchanged.said,
    );
    assert.equal(unchanged.status, 0, unchanged.said);
    writeTree(project, {
      'dot.svg':
        '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>\n',
    });
    const changed = test('--import', 'tests/ok_test.gd');
    assert.doesNotMatch(changed.said, /The import was skipped/, changed.said);
    assert.equal(changed.status, 0, changed.said);
    assert.ok(existsSync(join(project, 'dot.svg.import')), `the new file was imported: ${changed.said}`);
    // A sidecar naming no output, as a tool writes one, in a checkout without the editor's cache:
    // the engine's own scan passes over it, so the run has to mark it for the import.
    const dotSidecar = join(project, 'dot.svg.import');
    writeFileSync(
      dotSidecar,
      readFileSync(dotSidecar, 'utf8')
        .replace(/^path=.*\r?\n/m, '')
        .replace(/\[deps\][\s\S]*?(?=\r?\n\[|$)/, ''),
    );
    assert.doesNotMatch(readFileSync(dotSidecar, 'utf8'), /^path=/m, 'the sidecar names no output');
    for (const name of readdirSync(join(project, '.godot', 'editor'))) {
      if (name.startsWith('filesystem_cache')) {
        rmSync(join(project, '.godot', 'editor', name));
      }
    }
    const unnamed = test('--import', 'tests/ok_test.gd');
    assert.equal(unnamed.status, 0, unnamed.said);
    assert.match(
      readFileSync(dotSidecar, 'utf8'),
      /^path="res:\/\/\.godot\/imported\/dot\.svg-/m,
      `the import named its output again: ${unnamed.said}`,
    );
    writeTree(project, { 'broken.svg': 'not an image\n' });
    const failing = test('--import', 'tests/ok_test.gd');
    rmSync(join(project, 'broken.svg'));
    rmSync(join(project, 'broken.svg.import'), { force: true });
    assert.match(
      failing.said,
      /^The import failed, so no suite ran: it printed (?:an engine error|\d+ engine errors)(?: and (?:an engine warning|\d+ engine warnings))?, the first (?:error|warning) ".+", and everything it printed is in .+import\.log$/m,
      failing.said,
    );
    assert.equal(failing.status, 1, failing.said);

    // A class the cache lacks has the run import first without --import, as setup's cache leaves it.
    writeTree(project, { 'helper_thing.gd': 'class_name HelperThing\nextends Node\n' });
    const uncached = test('tests/ok_test.gd');
    rmSync(join(project, 'helper_thing.gd'));
    rmSync(join(project, 'helper_thing.gd.uid'), { force: true });
    const uncachedGone = spawnSyncHidden(process.execPath, ['build/cli.js', 'classes', project], {
      encoding: 'utf8',
      env,
    });
    assert.equal(uncachedGone.status, 0, `${uncachedGone.stdout}${uncachedGone.stderr}`);
    assert.equal(uncached.status, 0, uncached.said);
    assert.match(
      uncached.said,
      /^The class cache does not list HelperThing where the scripts declare it, so the project is imported first\.$/m,
      uncached.said,
    );
    assert.doesNotMatch(uncached.said, /The import was skipped/, `it was imported: ${uncached.said}`);

    const resultFile = join(checkouts, 'result.json');
    const resultOf = (): RunResult => readRunResult(resultFile);
    const noisy = test(
      'tests/ok_test.gd',
      'tests/declared_test.gd',
      'tests/noisy_test.gd',
      '--changed-only',
      '--result',
      resultFile,
    );
    assert.equal(noisy.status, 1, noisy.said);
    assert.deepEqual(
      resultOf().problems,
      [
        `engine 0: an engine error in res://tests/noisy_test.gd > test_noisy: nobody said this. If the suite prints it on purpose, list its text under "test_noisy" in the suite's GDHARNESS_EXPECTED_ERRORS`,
      ],
      "the result holds an engine's problem, named by its engine",
    );
    assert.match(
      noisy.said,
      /^2 suites passed on everything their engines loaded as it stands now, and are not run: res:\/\/tests\/ok_test\.gd, res:\/\/tests\/declared_test\.gd\.$/m,
      noisy.said,
    );
    assert.match(
      noisy.said,
      /^ {2}an engine error in res:\/\/tests\/noisy_test\.gd > test_noisy: nobody said this\. If the suite prints it on purpose, list its text under "test_noisy" in the suite's GDHARNESS_EXPECTED_ERRORS$/m,
      noisy.said,
    );
    assert.match(noisy.said, /^everything it printed: .*engine\.log$/m, 'the log is kept and named');
    const kept = readFileSync(
      /^everything it printed: (.*engine\.log)$/m.exec(noisy.said)?.[1] ?? '',
      'utf8',
    );
    assert.match(
      kept,
      /^gdharness: engine \d+: 1 suite, \d+\.\d s\n {2}an engine error in res:\/\/tests\/noisy_test\.gd > test_noisy: nobody said this\. If the suite prints it on purpose.*\n---\n/,
      `the kept log opens with the verdict: ${kept.slice(0, 400)}`,
    );
    assert.match(kept, /^Godot Engine v/m, 'and goes on with what the engine printed');
    assert.match(
      noisy.said,
      /^Failed: 1 problem, listed above\. Ran 1 case in 1 suite across 1 engine, /m,
      'the problems counted, and only the changed one ran',
    );
    assert.match(
      noisy.said,
      /^Every engine's output is kept under .*test-runs[\\/]\d+-\d+ until 5 later runs have failed\.$/m,
      noisy.said,
    );

    // A suite loading a path worked out at run time is left out until what its engine loaded changes,
    // and a change to a resource nothing loaded leaves it out still.
    const resource = (word: string): string =>
      `[gd_resource type="Resource" format=3]\n\n[resource]\nmetadata/word = "${word}"\n`;
    writeTree(project, {
      'data/word.tres': resource('one'),
      'data/unused.tres': resource('one'),
      'tests/loads_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_loads() -> void:\n\tvar loaded: Resource = load("res://data/" + "word.tres")\n\tassert_str(str(loaded.get_meta("word"))).is_not_empty()\n',
    });
    const SKIPPED_COMPILE =
      /^Every script compiled together on these same files when last checked, so it is not compiled again\.$/m;
    const loads = (): { said: string; status: number | null } =>
      test('tests/ok_test.gd', 'tests/loads_test.gd', '--changed-only');
    const loadsFirst = loads();
    assert.equal(loadsFirst.status, 0, loadsFirst.said);
    assert.match(
      loadsFirst.said,
      /^1 suite passed on everything its engine loaded as it stands now, and is not run: res:\/\/tests\/ok_test\.gd\.$/m,
      loadsFirst.said,
    );
    assert.match(loadsFirst.said, /^Passed: 1 case in 1 suite across 1 engine, /m, loadsFirst.said);
    assert.doesNotMatch(loadsFirst.said, SKIPPED_COMPILE, `a new suite is compiled: ${loadsFirst.said}`);
    // With nothing to run and the scripts as they last compiled together, no engine starts, so the
    // run takes no slot and does not wait for one.
    const loadsHolder = await slotHeldElsewhere(join(slots, '0.held'), 8000);
    const loadsAgain = test('tests/ok_test.gd', 'tests/loads_test.gd', '--changed-only', '--slot-count', '1');
    loadsHolder.kill();
    assert.equal(loadsAgain.status, 0, loadsAgain.said);
    assert.match(loadsAgain.said, /^Nothing has changed since every suite last passed\.$/m, loadsAgain.said);
    assert.match(loadsAgain.said, SKIPPED_COMPILE, loadsAgain.said);
    assert.doesNotMatch(loadsAgain.said, /for an engine/, `no slot waited for: ${loadsAgain.said}`);
    writeTree(project, { 'data/unused.tres': resource('two') });
    const unusedChanged = loads();
    assert.match(
      unusedChanged.said,
      /^Nothing has changed since every suite last passed\.$/m,
      `a resource no engine loaded: ${unusedChanged.said}`,
    );
    // A class no suite loads that no longer compiles fails the run with every suite left out, since
    // the scripts are still compiled together. The import puts it in the class cache. It first
    // compiles, so the break changes the class's file and nothing the cache lists.
    writeTree(project, {
      'broken_thing.gd': 'class_name BrokenThing\nextends Node\n\n\nfunc said() -> void:\n\tpass\n',
    });
    const wholeAside = test('tests/ok_test.gd', 'tests/loads_test.gd', '--changed-only', '--import');
    assert.equal(wholeAside.status, 0, wholeAside.said);
    assert.doesNotMatch(wholeAside.said, SKIPPED_COMPILE, `a new class is compiled: ${wholeAside.said}`);
    writeTree(project, {
      'broken_thing.gd':
        'class_name BrokenThing\nextends Node\n\n\nfunc said() -> void:\n\tnowhere_at_all()\n',
    });
    const brokenAside = test('tests/ok_test.gd', 'tests/loads_test.gd', '--changed-only');
    rmSync(join(project, 'broken_thing.gd'));
    rmSync(join(project, 'broken_thing.gd.uid'), { force: true });
    const recached = spawnSyncHidden(process.execPath, ['build/cli.js', 'classes', project], {
      encoding: 'utf8',
      env,
    });
    assert.equal(recached.status, 0, `${recached.stdout}${recached.stderr}`);
    assert.equal(brokenAside.status, 1, brokenAside.said);
    assert.match(
      brokenAside.said,
      /^Nothing has changed since every suite last passed\.$/m,
      brokenAside.said,
    );
    assert.match(brokenAside.said, /^--- compiling every script together:$/m, brokenAside.said);
    assert.match(brokenAside.said, /^ {2}an engine error: .*nowhere_at_all/m, brokenAside.said);
    writeTree(project, { 'data/word.tres': resource('two') });
    const wordChanged = loads();
    assert.equal(wordChanged.status, 0, wordChanged.said);
    assert.match(
      wordChanged.said,
      /^1 suite passed on everything its engine loaded as it stands now, and is not run: res:\/\/tests\/ok_test\.gd\.$/m,
      `the suite that loaded it runs again: ${wordChanged.said}`,
    );
    assert.match(wordChanged.said, /^Passed: 1 case in 1 suite across 1 engine, /m, wordChanged.said);
    // A suite that runs while the compile check is left out gives its slot back to the machine, not
    // to the check. Its pass is forgotten, so it runs on the files the check last compiled.
    const passedFile = join(project, '.godot', 'gdharness', 'suite-passed.json');
    writeFileSync(
      passedFile,
      JSON.stringify(
        Object.fromEntries(
          Object.entries(asObject(JSON.parse(readFileSync(passedFile, 'utf8')), 'suite-passed.json')).filter(
            ([path]) => path !== 'res://tests/loads_test.gd',
          ),
        ),
      ),
    );
    const besideSkipped = loads();
    assert.equal(besideSkipped.status, 0, besideSkipped.said);
    assert.match(besideSkipped.said, SKIPPED_COMPILE, besideSkipped.said);
    assert.match(besideSkipped.said, /^Passed: 1 case in 1 suite across 1 engine, /m, besideSkipped.said);
    assert.deepEqual(leftInSlots(slots), [], `its slot given back: ${besideSkipped.said}`);
    // A pass kept in one checkout is a pass in another of the same files lying deeper, with the
    // records copied as a game's tools copy them and the pins in a cache outside both.
    const pins = join(checkouts, 'cache', 'pins.json');
    mkdirSync(dirname(pins), { recursive: true });
    writeFileSync(pins, '{"uv.lock": "1"}\n');
    const pinned = test('tests/ok_test.gd', '--changed-only', '--reach-also', pins);
    assert.match(pinned.said, /^Passed: 2 cases in 1 suite across 1 engine, /m, pinned.said);
    const deeper = join(checkouts, 'worktrees', 'game-gate', 'game');
    cpSync(project, deeper, { recursive: true });
    const there = spawnSyncHidden(
      process.execPath,
      [
        'build/cli.js',
        'test',
        deeper,
        '--slots',
        slots,
        'tests/ok_test.gd',
        '--changed-only',
        '--reach-also',
        pins,
      ],
      { encoding: 'utf8', env, timeout: 4 * ENGINE_CALL_TIMEOUT_MS },
    );
    const thereSaid = `${there.stdout}${there.stderr}`;
    assert.equal(there.status, 0, thereSaid);
    assert.match(
      thereSaid,
      /^1 suite passed on everything its engine loaded as it stands now, and is not run: res:\/\/tests\/ok_test\.gd\.$/m,
      thereSaid,
    );
    assert.match(thereSaid, /^Nothing has changed since every suite last passed\.$/m, thereSaid);
    rmSync(join(project, 'tests', 'loads_test.gd'));
  } finally {
    sweep(project, slots, checkouts);
  }
}

/**
 * A suite an editor plugin rewrites during the import keeps its pass against what the new text
 * loads, so a change to a file only the new text names runs it again.
 */
export function testAScriptEditedDuringTheImportIsFollowedAsTheEngineLoadedIt(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, test } = commandTestProject(engines.godotPath, engines.gdunit);
  const word = (said: string): string =>
    `[gd_resource type="Resource" format=3]\n\n[resource]\nmetadata/word = "${said}"\n`;
  const edits = [
    '@tool',
    'extends EditorPlugin',
    '',
    '',
    'func _enter_tree() -> void:',
    '\tif not FileAccess.file_exists("res://edit_once"):',
    '\t\treturn',
    '\tvar suite: FileAccess = FileAccess.open("res://tests/edited_test.gd", FileAccess.WRITE)',
    '\tsuite.store_string(',
    '\t\t"extends GdUnitTestSuite\\n\\nconst WORD: Resource = preload(\\"res://data/word.tres\\")\\n\\n"',
    '\t\t+ "func test_edited() -> void:\\n\\tassert_bool(WORD != null).is_true()\\n"',
    '\t)',
    '\tsuite.close()',
    '\tvar _removed: Error = DirAccess.remove_absolute(ProjectSettings.globalize_path("res://edit_once"))',
    '',
  ].join('\n');
  try {
    writeTree(project, {
      'project.godot': `${readFileSync(join(project, 'project.godot'), 'utf8')}\n[editor_plugins]\n\nenabled=PackedStringArray("res://addons/edits/plugin.cfg")\n`,
      'addons/edits/plugin.cfg':
        '[plugin]\n\nname="edits"\ndescription="Rewrites a suite once."\nauthor="gdharness"\nversion="1"\nscript="plugin.gd"\n',
      'addons/edits/plugin.gd': edits,
      'data/word.tres': word('one'),
      edit_once: '',
      'tests/edited_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_edited() -> void:\n\tassert_bool(true).is_true()\n',
    });
    const first = test('tests/edited_test.gd', '--changed-only', '--import');
    assert.equal(first.status, 0, first.said);
    assert.equal(
      existsSync(join(project, 'edit_once')),
      false,
      `the plugin ran in the import: ${first.said}`,
    );
    assert.match(
      readFileSync(join(project, 'tests', 'edited_test.gd'), 'utf8'),
      /preload\("res:\/\/data\/word\.tres"\)/,
      'and rewrote the suite',
    );
    assert.match(first.said, /^Passed: 1 case in 1 suite across 1 engine, /m, first.said);
    writeFileSync(join(project, 'data', 'word.tres'), word('two'));
    const again = test('tests/edited_test.gd', '--changed-only');
    assert.equal(again.status, 0, again.said);
    assert.match(
      again.said,
      /^Passed: 1 case in 1 suite across 1 engine, /m,
      `a change to what the rewritten suite loads runs it again: ${again.said}`,
    );
  } finally {
    sweep(project, slots, checkouts);
  }
}

/**
 * A case's time is its own: a suite whose script holds the engine 300 ms as it compiles and whose
 * before() holds it 400 ms more still has its first case timed at what the case took. The result
 * puts the compile under the engine's start and the before() under the suite, and so does the line
 * the run prints.
 */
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
      // Reversed by path, so the suite with the slow before() runs first and the other one's load
      // would hold it, were a load timed from anything but the end of the suite before.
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
      /^Before its first suite the engine spent \d+\.\d s starting, \d+\.\d s of it compiling the suites together\.$/m,
      ran.said,
    );
  } finally {
    sweep(project, slots, checkouts);
  }
}

/**
 * A run of one case of a suite says nothing of the cases it left out, so it keeps no pass for the
 * suite: kept, the next `--changed-only` run skipped a case no run had ever passed. A failing case
 * still drops the pass its suite had.
 */
export function testARunOfSomeCasesKeepsNoPassForTheSuite(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    const keptFile = join(project, '.godot', 'gdharness', 'suite-passed.json');
    const kept = (): Record<string, unknown> =>
      existsSync(keptFile) ? asObject(JSON.parse(readFileSync(keptFile, 'utf8')), 'suite-passed.json') : {};
    const suite = 'res://tests/ok_test.gd';

    const oneCase = test('tests/ok_test.gd:test_one');
    assert.equal(oneCase.status, 0, oneCase.said);
    assert.match(oneCase.said, /^Passed: 1 case in 1 suite across 1 engine, /m, oneCase.said);
    assert.deepEqual(Object.keys(kept()), [], 'one case of two passing is no pass of the suite');

    const whole = test('tests/ok_test.gd', '--changed-only');
    assert.equal(whole.status, 0, whole.said);
    assert.match(
      whole.said,
      /^Passed: 2 cases in 1 suite across 1 engine, /m,
      `the case the first run left out is run: ${whole.said}`,
    );
    const keptWhole = kept();
    assert.deepEqual(Object.keys(keptWhole), [suite], 'every case passing is a pass of the suite');

    const otherCase = test('tests/ok_test.gd:test_two');
    assert.equal(otherCase.status, 0, otherCase.said);
    assert.match(otherCase.said, /^Passed: 1 case in 1 suite across 1 engine, /m, otherCase.said);
    assert.deepEqual(kept(), keptWhole, 'a later pass of one case leaves the pass kept for the suite');
    const unchanged = test('tests/ok_test.gd', '--changed-only');
    assert.equal(unchanged.status, 0, unchanged.said);
    assert.match(unchanged.said, /^Nothing has changed since every suite last passed\.$/m, unchanged.said);

    // The case fails on a file the suite never loads, so the suite's own script is as it passed.
    writeTree(project, {
      'tests/switch_test.gd': [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_steady() -> void:',
        '\tassert_int(1).is_equal(1)',
        '',
        '',
        'func test_switched() -> void:',
        '\tassert_bool(FileAccess.file_exists("res://switch_fails.txt")).is_false()',
        '',
      ].join('\n'),
    });
    const switched = 'res://tests/switch_test.gd';
    const before = test('tests/switch_test.gd');
    assert.equal(before.status, 0, before.said);
    assert.deepEqual(Object.keys(kept()).toSorted(), [suite, switched], before.said);
    writeTree(project, { 'switch_fails.txt': '' });
    const failing = test('tests/switch_test.gd:test_switched');
    assert.equal(failing.status, 1, failing.said);
    assert.match(failing.said, /test_switched/, failing.said);
    assert.ok(
      !Object.keys(kept()).includes(switched),
      `a failing case drops the pass its suite had: ${JSON.stringify(Object.keys(kept()))}`,
    );
    assert.ok(Object.keys(kept()).includes(suite), 'and leaves the other suites kept');
  } finally {
    sweep(project, slots, checkouts);
  }
}

/**
 * A result file holds the run that wrote it and no other. A run refused before any engine started
 * left the result of the run before, which a gate read as a pass, and a result that could not be
 * written was dropped while the run exited 0.
 */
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

    // A directory where the passes are kept, so the run cannot drop or add one.
    const passedFile = join(state, 'suite-passed.json');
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

/**
 * The test command's windows, results, deals, engines and slots, on a project of their own: one
 * regression holding every case of the command ran near its deadline on a loaded runner.
 */
export async function testTheTestCommandDealsAndReportsARun(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { godotPath } = engines;
  const { project, slots, checkouts, env, test } = commandTestProject(godotPath, engines.gdunit);
  try {
    const state = join(project, '.godot', 'gdharness');
    const resultFile = join(checkouts, 'result.json');
    const resultOf = (): RunResult => readRunResult(resultFile);
    // Passed once first, so the window suites below are kept as passed beside them.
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
    const passedAfter = asObject(
      JSON.parse(readFileSync(join(state, 'suite-passed.json'), 'utf8')),
      'suite-passed.json',
    );
    assert.deepEqual(
      Object.keys(passedAfter).toSorted(),
      ['res://tests/declared_test.gd', 'res://tests/ok_test.gd', 'res://tests/window_declared_test.gd'],
      'a failing suite is not kept as passed, so the next run asks it again',
    );

    // A directory searched with a script in it declaring a case and extending the wrong class: the
    // suite beside it runs, and the run fails naming the script.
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
      // However many engines the suites' last times dealt them to: two quick suites go to two once
      // they took more than 5 s together, and a slow runner's earlier runs here can measure that.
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
          suite.verdict === 'PASSED' && suite.seconds <= (passedResult.suites[at - 1]?.seconds ?? Infinity),
      ),
      `slowest first: ${JSON.stringify(passedResult.suites)}`,
    );
    assert.doesNotMatch(everything.said, /are not run/, 'without the flag, every suite runs');
    assert.doesNotMatch(everything.said, /Dealt out case by case/, 'nothing took long enough to split');
    // The same result is kept beside the suite times, with the deal it printed and when each engine
    // started, so a passing run in a gate that keeps none of its output can be read afterwards.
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

    /** A benchmark suite reports by printing, the engine named is held to its version, and an autoload that cannot start ends the run. */
    const aBenchmarkSuiteTheEngineVersionAndAnAutoloadThatCannotStart = (): ReturnType<typeof test> => {
      // A benchmark written as a suite reports by printing, which a passing run otherwise throws away.
      writeTree(project, {
        'tests/says_test.gd':
          'extends GdUnitTestSuite\n\nfunc test_says() -> void:\n\tprint("frames per second: 4f2a")\n\tassert_bool(true).is_true()\n',
      });
      const quiet = test('tests/says_test.gd');
      assert.equal(quiet.status, 0, quiet.said);
      assert.deepEqual(
        readRunResult(lastRunFile).suites.map((suite) => suite.path),
        ['res://tests/says_test.gd'],
        'a run given no --result keeps its result there too',
      );
      assert.match(quiet.said, /^Passed: 1 case in 1 suite across 1 engine, /m, quiet.said);
      assert.ok(!quiet.said.includes('frames per second: 4f2a'), quiet.said);
      // The failed runs above keep their logs, so what this one leaves is read against them.
      const runsOf = (): string[] =>
        existsSync(join(state, 'test-runs')) ? readdirSync(join(state, 'test-runs')).toSorted() : [];
      const before = runsOf();
      const told = test('tests/says_test.gd', '--print-output');
      assert.equal(told.status, 0, told.said);
      assert.match(
        told.said,
        /^--- what engine \d+ printed, running res:\/\/tests\/says_test\.gd:\n[\s\S]*^frames per second: 4f2a$[\s\S]*^Passed: 1 case in 1 suite across 1 engine, /m,
        told.said,
      );
      assert.ok(
        !told.said.includes(String.fromCharCode(0x1b)),
        'without the codes that clear the screen and colour the lines',
      );
      assert.deepEqual(runsOf(), before, 'and the run still keeps no logs once it has printed them');

      const reversed = test('tests/ok_test.gd', 'tests/declared_test.gd', '--order', 'reversed');
      assert.match(reversed.said, /over 1 engine, in reverse order of path\.$/m, reversed.said);
      const shuffled = test('tests/ok_test.gd', '--order', '7');
      assert.match(
        shuffled.said,
        /over 1 engine, shuffled by 7\.$/m,
        'the seed, so the order can be had again',
      );
      // Neither the order of path, its reverse nor a shuffle by 0, which a number not read gives.
      const replayed = ['res://tests/says_test.gd', 'res://tests/declared_test.gd', 'res://tests/ok_test.gd'];
      const named = test(...replayed.map((path) => path.slice('res://'.length)), '--order', 'named');
      assert.match(named.said, /over 1 engine, in the order named\.$/m, named.said);
      assert.deepEqual(
        readRunResult(lastRunFile).engines.map((engine) => engine.suites),
        [replayed],
        'one engine runs the suites as named',
      );

      const timesFile = join(state, 'suite-times.json');
      const timed = readFileSync(timesFile, 'utf8');
      const slowTimes = JSON.stringify({
        ...asObject(JSON.parse(timed), 'the times kept'),
        'res://tests/ok_test.gd': { seconds: 30, cases: { test_one: 15, test_two: 15 } },
      });
      writeFileSync(timesFile, slowTimes);
      const split = test('tests/ok_test.gd', 'tests/declared_test.gd', '--engines', '2');
      assert.equal(split.status, 0, split.said);
      // Dealt over two engines whatever the memory. Two engines need about seven gigabytes free, which
      // the macOS runner does not have, so there the run says memory had room for one at once.
      assert.match(
        split.said,
        /^3 test functions in 2 suites over 2 engines\.\nDealt out case by case, since it took more than an engine's share of this run \(\d+ s\) last time: res:\/\/tests\/ok_test\.gd\.$/m,
        split.said,
      );
      if (/^Memory had room for /m.test(split.said)) {
        assert.match(
          split.said,
          /^Memory had room for one of these 2 engines at once as the run began, since the machine has \d+\.\d GB of memory free, 4\.0 GB of it kept for everything else and 1\.5 GB taken for each engine, so its engines are handed the suites a share at a time, and another starts whenever memory has room for it\.$/m,
          split.said,
        );
      }
      // The same run held to one processor starts one engine and says so. A machine short of memory
      // for even one engine names that instead, since memory is what the room is checked against first.
      // The split run kept what the suite took, so it is made slow again to want two engines.
      writeFileSync(timesFile, slowTimes);
      const cored = test('tests/ok_test.gd', 'tests/declared_test.gd', '--engines', '2', '--cores', '1');
      assert.equal(cored.status, 0, cored.said);
      assert.match(
        cored.said,
        /^3 test functions in 2 suites over 1 engine, of the 2 asked for, since (--cores holds it to 1 processor|the machine has \d+\.\d GB of memory free, .*)\.$/m,
        cored.said,
      );
      assert.equal(
        cored.said.includes('macOS offers no way to hold a process to some processors'),
        process.platform === 'darwin',
        cored.said,
      );

      // The engine named on the command line, held to the version asked for by what it prints.
      const version = spawnSyncHidden(godotPath, ['--version'], { encoding: 'utf8' }).stdout.trim();
      const minor = version.split('.').slice(0, 2).join('.');
      assert.match(minor, /^\d+\.\d+$/, version);
      const pinned = test('--godot', godotPath, '--godot-version', minor, 'tests/ok_test.gd');
      assert.equal(pinned.status, 0, pinned.said);
      assert.match(pinned.said, /^Passed: 2 cases in 1 suite across 1 engine, /m, pinned.said);
      const otherVersion = test('--godot', godotPath, '--godot-version', '3.0.0', 'tests/ok_test.gd');
      assert.equal(otherVersion.status, 1, otherVersion.said);
      assert.ok(
        otherVersion.said.includes(
          `  the engine that ran is Godot ${version}, not the 3.0.0 --godot-version asks for\n`,
        ),
        otherVersion.said,
      );
      const noEngine = test('--godot', join(project, 'no-godot.exe'), 'tests/ok_test.gd');
      assert.equal(noEngine.status, 2, noEngine.said);
      assert.ok(
        noEngine.said.includes(`--godot names ${join(project, 'no-godot.exe')}, which does not exist.`),
        noEngine.said,
      );
      const folderEngine = test('--godot', join(project, 'tests'), 'tests/ok_test.gd');
      assert.equal(folderEngine.status, 2, folderEngine.said);
      assert.ok(
        folderEngine.said.includes(
          `--godot names ${join(project, 'tests')}, which is a folder, not a program.`,
        ),
        folderEngine.said,
      );

      // An autoload that cannot start makes every suite after it meaningless, so the run ends there
      // rather than reporting cases that ran without it.
      const godotFile = join(project, 'project.godot');
      const projectText = readFileSync(godotFile, 'utf8');
      writeTree(project, { 'broken.gd': 'extends RefCounted\n' });
      writeFileSync(godotFile, `${projectText}\n[autoload]\n\nBroken="*res://broken.gd"\n`);
      const noAutoload = test('tests/ok_test.gd');
      writeFileSync(godotFile, projectText);
      assert.match(
        noAutoload.said,
        /^ {2}an autoload did not start, so the engine was ended rather than run without it$/m,
        noAutoload.said,
      );
      assert.equal(noAutoload.status, 1, noAutoload.said);

      // gdUnit4 failing the noisy case on its push_error, which it does only under its own setting.
      writeFileSync(godotFile, `${projectText}\n[gdunit4]\n\nreport/godot/push_error=true\n`);
      const pushed = test('tests/noisy_test.gd');
      writeFileSync(godotFile, projectText);
      assert.match(
        pushed.said,
        /^ {2}The project turns on gdUnit4's report\/godot\/push_error, so gdUnit4 fails a case on every error and warning the engine prints while it runs, declared or not, which failed this case: res:\/\/tests\/noisy_test\.gd > test_noisy\. /m,
        pushed.said,
      );
      assert.match(
        pushed.said,
        /^ {2}res:\/\/tests\/noisy_test\.gd > test_noisy failed: ERROR: res:\/\/tests\/noisy_test\.gd:4$/m,
        pushed.said,
      );

      // A suite standing a scene up through the scene runner and saying it runs headless is run
      // headless, where the root viewport takes the size the suite gives it in the next frame.
      writeTree(project, {
        'stood.tscn': '[gd_scene format=3]\n\n[node name="Stood" type="Control"]\n',
        'tests/stood_test.gd': [
          'extends GdUnitTestSuite',
          '',
          'const GDHARNESS_NEEDS_WINDOW: bool = false',
          '',
          'func test_sized() -> void:',
          '\tvar runner: GdUnitSceneRunner = scene_runner("res://stood.tscn")',
          '\tassert_object(runner.scene()).is_not_null()',
          '\tget_tree().root.size = Vector2i(1680, 720)',
          '\tawait get_tree().process_frame',
          '\tassert_str(DisplayServer.get_name()).is_equal("headless")',
          '\tassert_vector(get_viewport().get_visible_rect().size).is_equal(Vector2(1680, 720))',
          '',
        ].join('\n'),
      });
      const stood = test('tests/stood_test.gd');
      assert.equal(stood.status, 0, stood.said);
      // One suite needs one engine, so even a runner short of memory has nothing to say of its room.
      assert.match(stood.said, /^1 test function in 1 suite over 1 engine\.$/m, stood.said);
      assert.doesNotMatch(stood.said, /windowed|with a window/, stood.said);

      return pushed;
    };
    const pushed = aBenchmarkSuiteTheEngineVersionAndAnAutoloadThatCannotStart();
    /** A suite asking for the accessibility tree runs with it on, and its controls are sent updates. */
    const theAccessibilityTreeIsBuilt = (): void => {
      // On Linux a window alone builds no tree, so the same case fails there. A GitHub Windows
      // runner built it for a window alone.
      writeTree(project, {
        'tests/tree_test.gd': accessibilityTreeSuite('GDHARNESS_ACCESSIBILITY'),
        'tests/bare_test.gd': accessibilityTreeSuite('GDHARNESS_NEEDS_WINDOW'),
      });
      const tree = test('tests/tree_test.gd');
      assert.equal(tree.status, 0, tree.said);
      assert.match(tree.said, /^Passed: 1 case in 1 suite/m, tree.said);
      const bare = test('tests/bare_test.gd');
      assert.match(bare.said, /in 1 suite over 1 engine, with a window\./, bare.said);
      if (process.platform === 'linux') {
        assert.equal(bare.status, 1, `a window alone builds no tree: ${bare.said}`);
        assert.match(bare.said, /no accessibility element/, bare.said);
      }
      rmSync(join(project, 'tests', 'tree_test.gd'));
      rmSync(join(project, 'tests', 'bare_test.gd'));
      if (process.platform === 'win32') {
        // The engine sends a control its updates only once a client has asked for the tree, which
        // the run does on Windows as a screen reader would.
        writeTree(project, { 'tests/updates_test.gd': accessibilityUpdatesSuite() });
        const updates = test('tests/updates_test.gd');
        assert.equal(updates.status, 0, updates.said);
        assert.match(updates.said, /^Passed: 1 case in 1 suite/m, updates.said);
        rmSync(join(project, 'tests', 'updates_test.gd'));
      }
    };
    /** A windowed suite and the accessibility tree, on a desktop that has one. */
    const theWindowedRuns = (): void => {
      const windowed = windowedRunRefused();
      if (windowed === null) {
        // gdUnit4 minimises the window as its runner starts and after every suite, and a minimised
        // window draws nothing, so a suite rendering in it waited for a frame that never came. The
        // second suite meets the window as the first one's end left it. The macOS runner's screen is
        // small enough that the default window fills its usable part, which Godot reads as maximised
        // even once minimised, so there a run's first suite meets the window gdUnit4's start left
        // minimised under that reading.
        const drawing = (name: string): string =>
          [
            'extends GdUnitTestSuite',
            '',
            'const GDHARNESS_NEEDS_WINDOW: bool = true',
            '',
            'var drawn: int = 0',
            'var drawn_waiting: int = 0',
            '',
            '',
            `func test_${name}() -> void:`,
            '\tassert_str(DisplayServer.get_name()).is_not_equal("headless")',
            '\tassert_str(AudioServer.get_driver_name()).is_equal("Dummy")',
            // On Windows the engine is on the hidden desktop, which has no refresh for vsync to wait on.
            '\tif OS.get_name() == "Windows":',
            '\t\tassert_int(DisplayServer.window_get_vsync_mode()).is_equal(DisplayServer.VSYNC_DISABLED)',
            `\t\tassert_int(Engine.max_fps).is_equal(${String(HIDDEN_WINDOW_FPS)})`,
            // In seconds rather than frames: on macOS the minimise and the way back are animations.
            '\tvar waiting: Callable = func() -> void: drawn_waiting += 1',
            '\tRenderingServer.frame_post_draw.connect(waiting)',
            '\tawait get_tree().create_timer(1.5).timeout',
            '\tRenderingServer.frame_post_draw.disconnect(waiting)',
            '\tassert_int(DisplayServer.window_get_mode()).is_not_equal(DisplayServer.WINDOW_MODE_MINIMIZED)',
            '\tvar counted: Callable = func() -> void: drawn += 1',
            '\tRenderingServer.frame_post_draw.connect(counted)',
            // Godot skips drawing while the desktop reports none of its windows can be seen, so a
            // failure names the window's state.
            '\tvar until: int = Time.get_ticks_msec() + 500',
            '\twhile Time.get_ticks_msec() < until:',
            '\t\tawait get_tree().process_frame',
            '\tRenderingServer.frame_post_draw.disconnect(counted)',
            '\tvar state: String = (',
            '\t\t"window mode %d, drawable %s, focused %s, %d frames drawn in the 1.5 s before, at %s size %s on a usable screen of %s"',
            '\t\t% [',
            '\t\t\tDisplayServer.window_get_mode(),',
            '\t\t\tDisplayServer.window_can_draw(),',
            '\t\t\tDisplayServer.window_is_focused(),',
            '\t\t\tdrawn_waiting,',
            '\t\t\tDisplayServer.window_get_position(),',
            '\t\t\tDisplayServer.window_get_size(),',
            '\t\t\tDisplayServer.screen_get_usable_rect(),',
            '\t\t]',
            '\t)',
            '\tassert_int(drawn).override_failure_message("no frame was drawn in 0.5 s, %s" % state).is_greater(0)',
            '',
          ].join('\n');
        writeTree(project, {
          'tests/window_test.gd': drawing('window'),
          'tests/window_again_test.gd': drawing('window_again'),
        });
        const both = test('--engines', '1', 'tests/window_test.gd', 'tests/window_again_test.gd');
        assert.equal(both.status, 0, both.said);
        assert.match(both.said, /^Passed: \d+ cases in 2 suites/m, both.said);
        rmSync(join(project, 'tests', 'window_again_test.gd'));
        // The windowed engine runs only the suite needing it, and a headless engine follows it in its
        // slot with the rest, one declaring nothing or one saying it runs headless alike, and with one
        // slot as with four. stood_test.gd fails in a window, which shows the follower ran headless.
        for (const args of [['--engines', '1'], []]) {
          for (const other of ['tests/ok_test.gd', 'tests/stood_test.gd']) {
            const run = test(...args, 'tests/window_test.gd', other);
            assert.equal(run.status, 0, run.said);
            assert.match(
              run.said,
              /in 2 suites over 2 engines, one of them windowed and followed in its slot by a headless one\.$/m,
              run.said,
            );
            assert.match(run.said, /^Passed: \d+ cases in 2 suites across 2 engines/m, run.said);
            assert.doesNotMatch(run.said, /runs with a window here/, run.said);
          }
        }
        // An ordered run keeps its order within each kind and runs the two kinds in two engines, so
        // the suite saying it runs headless is not given the window.
        for (const order of [
          ['--order', 'reversed'],
          ['--order', '7'],
          ['--order', 'named'],
        ]) {
          const ordered = test(...order, 'tests/window_test.gd', 'tests/stood_test.gd');
          assert.equal(ordered.status, 0, ordered.said);
          assert.match(
            ordered.said,
            /in 2 suites over 2 engines, [^\n]*one of them windowed and followed in its slot by a headless one\.$/m,
            ordered.said,
          );
          assert.doesNotMatch(ordered.said, /runs with a window here/, ordered.said);
        }
        theAccessibilityTreeIsBuilt();
      } else {
        console.log(`test command windowed case skipped: ${windowed}`);
      }
    };
    theWindowedRuns();
    /** A gate in a worktree, and runs meeting slots someone else holds. */
    const theLogsAndTheSlotsOfRunsInWorktrees = async (): Promise<void> => {
      // A gate running in a worktree of the commit removes it once the run ends, and the logs with it,
      // so a failed run's logs are copied beside the main checkout and named there.
      const entry = join(checkouts, 'main', '.git', 'worktrees', 'gate');
      mkdirSync(entry, { recursive: true });
      writeFileSync(join(entry, 'commondir'), '../..\n');
      writeTree(join(checkouts, 'main', 'game'), { 'project.godot': 'config_version=5\n' });
      const gated = join(checkouts, 'gate', 'game');
      cpSync(project, gated, { recursive: true, filter: (from) => !from.includes(`${sep}test-runs`) });
      writeFileSync(join(checkouts, 'gate', '.git'), `gitdir: ${entry.replaceAll('\\', '/')}\n`);
      const inGate = spawnSyncHidden(
        process.execPath,
        ['build/cli.js', 'test', gated, '--slots', slots, 'tests/noisy_test.gd'],
        { encoding: 'utf8', env, timeout: 4 * ENGINE_CALL_TIMEOUT_MS },
      );
      const gateSaid = `${inGate.stdout}${inGate.stderr}`;
      assert.equal(inGate.status, 1, gateSaid);
      const keptUnder = /^Every engine's output is kept under (.+) until 5 later runs have failed\.$/m.exec(
        gateSaid,
      )?.[1];
      const mainRuns = join(checkouts, 'main', 'game', '.godot', 'gdharness', 'test-runs');
      assert.equal(dirname(keptUnder ?? ''), mainRuns, `named beside the main checkout: ${gateSaid}`);
      const namedLog = /^everything it printed: (.+)$/m.exec(gateSaid)?.[1] ?? '';
      assert.ok(namedLog.startsWith(keptUnder ?? '\0'), `and so is the engine's log: ${gateSaid}`);
      // The worktree's own logs are named too, so the copy is not taken for logs written to the
      // wrong project.
      const wroteUnder =
        /^That is a copy beside the main checkout\. The run wrote them under (.+) in this worktree, and they go with it when the worktree is removed\.$/m.exec(
          gateSaid,
        )?.[1];
      assert.equal(
        wroteUnder,
        join(gated, '.godot', 'gdharness', 'test-runs', basename(keptUnder ?? '')),
        `the worktree's own named: ${gateSaid}`,
      );
      assert.match(
        readFileSync(join(wroteUnder, relative(keptUnder ?? '', namedLog)), 'utf8'),
        /nobody said this/,
        'and the worktree holds them',
      );
      assert.doesNotMatch(
        pushed.said,
        /^That is a copy beside/m,
        'a run in the main checkout names one place',
      );
      rmSync(join(checkouts, 'gate'), { recursive: true, force: true });
      const keptLog = readFileSync(namedLog, 'utf8');
      assert.match(keptLog, /^gdharness: engine 0: 1 suite, /, 'the copy opens with the verdict');
      assert.match(keptLog, /nobody said this/, 'and holds what the engine printed');
      assert.deepEqual(
        readdirSync(join(keptUnder ?? '', 'engine-0')).filter(
          (name) => !name.endsWith('.log') && name !== 'lane.json',
        ),
        [],
        'only the logs and lane.json are copied, not the engine user folder or the reports',
      );

      // A run held up by a slot someone else holds says so once, whatever its engines.
      const holder = await slotHeldElsewhere(join(slots, '0.held'), 8000);
      const heldUp = test('--slot-count', '1', 'tests/ok_test.gd', 'tests/declared_test.gd');
      holder.kill();
      assert.equal(heldUp.status, 0, heldUp.said);
      assert.equal(
        heldUp.said.split(/\r?\n/).filter((line) => line.includes('for an engine')).length,
        1,
        heldUp.said,
      );
      assert.match(
        heldUp.said,
        /^Waiting [2-4] s so far for an engine: the one engine slot on this machine \(.+\) is in use, and the engine starts when it is given back\.$/m,
        heldUp.said,
      );

      // A run of two lanes meeting one of its two slots held elsewhere is handed out a share at a time.
      // It needs room for two engines. A machine short of memory deals one lane, which has nothing to
      // share, and the run line says why.
      const timedAs = (seconds: number, suites: Record<string, readonly string[]>): void => {
        writeFileSync(
          join(state, 'suite-times.json'),
          JSON.stringify(
            Object.fromEntries(
              Object.entries(suites).map(([path, cases]) => [
                path,
                { seconds, cases: Object.fromEntries(cases.map((name) => [name, seconds / cases.length])) },
              ]),
            ),
          ),
        );
      };
      writeTree(project, {
        'tests/lane_a_test.gd': [
          'extends GdUnitTestSuite',
          '',
          '',
          'func test_holds() -> void:',
          '\tvar marker := FileAccess.open("res://lane_marker.txt", FileAccess.WRITE)',
          '\tmarker.store_string("a")',
          '\tmarker.close()',
          '\tawait get_tree().create_timer(20.0).timeout',
          '\tDirAccess.remove_absolute(ProjectSettings.globalize_path("res://lane_marker.txt"))',
          '\tassert_bool(true).is_true()',
          '',
        ].join('\n'),
        // Passes only beside the first suite's engine, so only when the late slot ran it.
        'tests/lane_b_test.gd':
          'extends GdUnitTestSuite\n\n\nfunc test_meets_a() -> void:\n\tassert_bool(FileAccess.file_exists("res://lane_marker.txt")).is_true()\n',
      });
      const roomHeld = /asked for, since|at a time, since/m;

      // Everything in one share: the run ends without waiting on a slot it no longer needs, though the
      // one its engine gives back goes to another run waiting, as one would on a busy machine.
      timedAs(10, {
        'res://tests/ok_test.gd': ['test_one', 'test_two'],
        'res://tests/declared_test.gd': ['test_rows'],
      });
      const heldLock = join(slots, '0.held');
      const keeper = await slotHeldElsewhere(heldLock, 60_000);
      const taker = slotTakenWhenFreed(join(slots, '1.held'), 60_000);
      const oneShare = test('--slot-count', '2', 'tests/ok_test.gd', 'tests/declared_test.gd');
      const stillKept = existsSync(heldLock);
      keeper.kill();
      taker.kill();
      assert.equal(oneShare.status, 0, oneShare.said);
      // A killed holder frees its lock a moment after the signal.
      await cameTrue(() => leftInSlots(slots).length === 0, 30_000);
      assert.deepEqual(
        leftInSlots(slots),
        [],
        `the lane that stopped waiting left no mark: ${oneShare.said}`,
      );
      if (roomHeld.test(oneShare.said)) {
        console.log(
          `test command shares case not reached: the machine has room for one engine: ${oneShare.said}`,
        );
      } else {
        assert.ok(oneShare.said.includes(sharesSaid(1, 2)), oneShare.said);
        assert.match(oneShare.said, /^Passed: 4 cases in 2 suites across 1 engine, /m, oneShare.said);
        assert.ok(stillKept, `the run ended while the other slot was still held: ${oneShare.said}`);

        // Two shares: the second goes to the slot given back while the first runs.
        timedAs(40, {
          'res://tests/lane_a_test.gd': ['test_holds'],
          'res://tests/lane_b_test.gd': ['test_meets_a'],
        });
        const late = await slotHeldElsewhere(heldLock, 8000);
        const joined = test('--slot-count', '2', 'tests/lane_a_test.gd', 'tests/lane_b_test.gd');
        late.kill();
        assert.equal(joined.status, 0, joined.said);
        assert.ok(joined.said.includes(sharesSaid(1, 2)), joined.said);
        assert.match(joined.said, /^Passed: 2 cases in 2 suites across 2 engines, /m, joined.said);
        await cameTrue(() => leftInSlots(slots).length === 0, 30_000);
        assert.deepEqual(leftInSlots(slots), [], 'every slot given back');
      }
    };
    await theLogsAndTheSlotsOfRunsInWorktrees();
  } finally {
    sweep(project, slots, checkouts);
  }
}

/**
 * Below 4.8 the runner holds the project's scripts past the engine's shutdown walk, and a leak of a
 * run's own still fails it.
 *
 * Godot 4.7's walk over its scripts ends on freed memory when releasing one frees the next
 * (godot#117991), and reports everything it never reached as leaked at exit: a game's run of suites
 * that freed what it made ended with 1331 instances and 391 resources reported. The hold keeps every
 * script loaded from a file alive until the theme database goes, after the walk. What a test keeps
 * in a cycle holds what it reaches as well, a script resource included, so that is still reported:
 * the hold must not make a real leak pass. The runner's markers bracket the walk, and 4.8 and later
 * get neither the hold nor the markers, so nothing there is excused.
 */
export function testTheShutdownWalkIsHeldAndARealLeakStillFails(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('shutdown walk regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-walk-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-walk-slots-'));
  const runner = resolve('build', 'godot', 'tests', 'listed.gd').replaceAll('\\', '/');
  const cycle = (keeps: string): string =>
    [
      'extends GdUnitTestSuite',
      '',
      '',
      'func test_keeps_a_cycle() -> void:',
      '\tvar kept: RefCounted = RefCounted.new()',
      '\tkept.set_meta("me", kept)',
      // Two, since the engine's one-object report alone is the load token's and no fault.
      '\tvar other: RefCounted = RefCounted.new()',
      '\tother.set_meta("me", other)',
      keeps,
      '\tassert_object(kept).is_not_null()',
      '',
    ].join('\n');
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Walk"\n',
      'core/base.gd': 'class_name WalkBase\nextends RefCounted\n\nvar parts: Array = []\n',
      'core/part.gd': 'class_name WalkPart\nextends WalkBase\n\nfunc named() -> String:\n\treturn "part"\n',
      'clean/clean_test.gd':
        'extends GdUnitTestSuite\n\n\nfunc test_frees_what_it_makes() -> void:\n\tassert_str(WalkPart.new().named()).is_equal("part")\n',
      'cycle/cycle_test.gd': cycle(''),
      'script/script_test.gd': cycle('\tkept.set_meta("script", load("res://core/part.gd"))'),
      'gate.gd': [
        'extends SceneTree',
        '',
        '',
        'func _initialize() -> void:',
        `\tvar walk: Variant = load(${JSON.stringify(runner)}).get("GdhShutdownWalk")`,
        '\tfor version: Dictionary in [',
        '\t\t{"major": 4, "minor": 6}, {"major": 4, "minor": 7}, {"major": 4, "minor": 8},',
        '\t\t{"major": 4, "minor": 9}, {"major": 5, "minor": 0}, {"major": 3, "minor": 7},',
        '\t]:',
        '\t\tprint("walk guarded %d.%d: %s" % [version["major"], version["minor"], walk.guarded(version)])',
        '\tquit()',
        '',
      ].join('\n'),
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
    const printedBy = (said: string): string => {
      const log = /^everything it printed: (.+)$/m.exec(said)?.[1];
      assert.ok(log !== undefined, `the run names its engine's log: ${said}`);
      return readFileSync(log.trim(), 'utf8');
    };

    const clean = test('--import', 'clean');
    assert.equal(clean.status, 0, clean.said);
    assert.match(clean.said, /^Passed: 1 case in 1 suite across 1 engine, /m, clean.said);

    // Both leaks are judged with the walk whole: the markers bracket it, and the leak is a fault.
    for (const [suite, holding] of [
      ['cycle', /ObjectDB instances? (?:was|were) leaked at exit/],
      ['script', /resources? still in use at exit/],
    ] as const) {
      const leaked = test(suite);
      assert.equal(leaked.status, 1, leaked.said);
      assert.match(leaked.said, /the engine exited holding what it should have freed: /, leaked.said);
      assert.match(leaked.said, holding, leaked.said);
      assert.doesNotMatch(leaked.said, /not counted against the run/, leaked.said);
      const printed = printedBy(leaked.said);
      const began = printed.indexOf(WALK_BEGAN);
      const ended = printed.indexOf(WALK_ENDED);
      assert.ok(began >= 0 && ended > began, `${suite}: the walk went whole: ${printed}`);
    }
    // The cycle alone holds no resource, so the script's leak is the one that holds its script.
    assert.doesNotMatch(test('cycle').said, /resources? still in use at exit/);
    // Verbose engines name what they held, and the verdict carries it. Without, only the counts.
    const named = test('--verbose', 'script');
    assert.equal(named.status, 1, named.said);
    assert.match(
      named.said,
      /The engine named them: objects left alive: [^;\n]*\b2 RefCounted\b[^;\n]*; resources still in use: [^\n]*res:\/\/core\/part\.gd/,
      named.said,
    );
    assert.doesNotMatch(test('script').said, /The engine named them/, 'an engine not verbose names nothing');

    const gate = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://gate.gd'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
    });
    const gated = `${gate.stdout}${gate.stderr}`;
    assert.deepEqual(
      [...gated.matchAll(/^walk guarded (\d+\.\d+): (\w+)$/gm)].map((match) => `${match[1]} ${match[2]}`),
      ['4.6 true', '4.7 true', '4.8 false', '4.9 false', '5.0 false', '3.7 false'],
      gated,
    );
  } finally {
    sweep(project, slots);
  }
}

/**
 * A run's silence and deadline end an engine that is hung or never stops printing. Each can wait to
 * eight times its limit on a crowded machine, so these runs have a deadline of their own rather
 * than one shared with the rest of the test command's cases.
 */
export function testATestRunsLimitsEndAHungOrChattyEngine(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test limits regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-limits-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-limits-slots-'));
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="TestLimits"\n\n' +
        '[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
      'tests/ok_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_one() -> void:\n\tassert_int(1).is_equal(1)\n\n\nfunc test_two() -> void:\n\tawait get_tree().process_frame\n\tassert_int(2).is_equal(2)\n',
      'tests/hang_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_hangs() -> void:\n\tawait get_tree().create_timer(60.0).timeout\n',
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
    // Imports the project and times its suite, which the run beside a long suite rewrites.
    const first = test('tests/ok_test.gd');
    assert.equal(first.status, 0, first.said);
    const timesFile = join(project, '.godot', 'gdharness', 'suite-times.json');

    // On a crowded machine a limit counts the engine's own processor time, and an engine waiting
    // on timers has little of it, so its ending says how it was counted and may come only at the
    // clock's bound, eight times the limit.
    const underLoad = String.raw`(?: of its own, counted by its processor time while other work kept the machine busy \(\d+ s on the clock\)|, 8 times over on the clock \(\d+ s\), the machine kept busy by other work)?`;
    // A case printing all the while is never silent, so only the deadline ends it. It runs past
    // the clock's bound on the deadline, so a crowded machine ends it too.
    writeTree(project, {
      'tests/chatty_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_chatters() -> void:\n\tfor tick: int in 1200:\n\t\tprint("tick %d" % tick)\n\t\tawait get_tree().create_timer(0.1).timeout\n',
    });
    const chatty = test('tests/chatty_test.gd', '--silence', '4', '--deadline', '12');
    rmSync(join(project, 'tests', 'chatty_test.gd'));
    assert.match(
      chatty.said,
      new RegExp(
        String.raw`^ {2}the engine ran past the 12 s deadline${underLoad} while running res:\/\/tests\/chatty_test\.gd > test_chatters, so it was ended$`,
        'm',
      ),
      chatty.said,
    );
    assert.doesNotMatch(chatty.said, /printed nothing for/, chatty.said);
    assert.equal(chatty.status, 1, chatty.said);

    const hung = test('tests/hang_test.gd', '--silence', '4');
    assert.match(
      hung.said,
      new RegExp(
        String.raw`^ {2}the engine printed nothing for 4 s${underLoad} while running res:\/\/tests\/hang_test\.gd > test_hangs, so it was ended$`,
        'm',
      ),
      hung.said,
    );
    assert.equal(hung.status, 1, hung.said);
    // Counted against the faults printed under the engine's heading, which a run cut short has
    // several of from one engine.
    const faultLines =
      /^--- engine \d+:.*\n((?: {2}\S.*\n)+)/m.exec(hung.said)?.[1]?.trimEnd().split('\n') ?? [];
    assert.ok(faultLines.length > 1, hung.said);
    assert.match(
      hung.said,
      new RegExp(`^Failed: ${String(faultLines.length)} problems, listed above\\.`, 'm'),
      hung.said,
    );
    assert.deepEqual(leftInSlots(slots), [], 'its slot given back too');

    // A suite timed as long beside it in the same engine leaves the hanging case its own silence:
    // held to the slowest suite dealt, it would wait out the case's 60 s timer and end unjudged.
    writeFileSync(
      timesFile,
      JSON.stringify({
        ...asObject(JSON.parse(readFileSync(timesFile, 'utf8')), 'the times kept'),
        'res://tests/ok_test.gd': { seconds: 201, cases: { test_one: 100, test_two: 100 } },
        'res://tests/hang_test.gd': { seconds: 0.6, cases: { test_hangs: 0.5 } },
      }),
    );
    const besideALongOne = test('tests/ok_test.gd', 'tests/hang_test.gd', '--engines', '1', '--silence', '4');
    assert.match(
      besideALongOne.said,
      new RegExp(
        String.raw`^ {2}the engine printed nothing for 4 s${underLoad} while running res:\/\/tests\/hang_test\.gd > test_hangs, so it was ended$`,
        'm',
      ),
      besideALongOne.said,
    );
    assert.match(
      besideALongOne.said,
      /^--- engine \d+: 2 suites, /m,
      `both in one engine: ${besideALongOne.said}`,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
  }
}

/**
 * `--cores` holds what an engine is started as to the first processors: through the desktop helper
 * on Windows, which starts the process suspended and sets its affinity before it runs, and through
 * taskset on Linux. Each is read from a real process.
 */
export async function testAnEngineIsHeldToTheProcessorsAsked(): Promise<void> {
  assert.deepEqual(heldToCores(3, 'godot', ['--headless'], 'linux'), {
    command: 'taskset',
    args: ['-c', '0-2', 'godot', '--headless'],
  });
  assert.deepEqual(heldToCores(3, 'godot', ['--headless'], 'darwin'), {
    command: 'godot',
    args: ['--headless'],
  });
  assert.deepEqual(heldToCores(null, 'godot', [], 'linux'), { command: 'godot', args: [] });
  if (process.platform === 'linux') {
    const held = heldToCores(1, 'grep', ['Cpus_allowed_list', '/proc/self/status']);
    const ran = spawnSyncHidden(held.command, held.args, { encoding: 'utf8' });
    assert.match(ran.stdout, /^Cpus_allowed_list:\s*0\s*$/m, `${ran.stdout}${ran.stderr}`);
    return;
  }
  if (process.platform !== 'win32') {
    console.log('processor hold regression: macOS cannot hold a process to some processors');
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cores-'));
  try {
    // Windows PowerShell started without a console exits before running its command, so the held
    // process is a waiting runtime, asked from outside while it runs.
    const affinityOf = async (affinity: bigint | undefined, name: string): Promise<string> => {
      const files = {
        spec: join(scratch, `${name}.spec`),
        pid: join(scratch, `${name}.pid`),
        error: join(scratch, `${name}.error`),
        stop: join(scratch, `${name}.stop`),
        step: join(scratch, `${name}.step`),
        exit: join(scratch, `${name}.exit`),
      };
      // Written once the process runs, which a start left suspended never reaches.
      const ran = join(scratch, `${name}.ran`);
      const wrapper = throughHelper(
        { directory: scratch, ...(affinity === undefined ? {} : { affinity }) },
        process.execPath,
        ['-e', `require('node:fs').writeFileSync(${JSON.stringify(ran)}, ''); setTimeout(() => {}, 120000)`],
        files,
      );
      const helper = spawnHidden(wrapper.command, wrapper.args, { stdio: 'ignore' });
      const ended = new Promise<number | null>((settle) => helper.once('exit', settle));
      try {
        const until = Date.now() + 60_000;
        while (!existsSync(ran) && !existsSync(files.error) && Date.now() < until) {
          await delay(100);
        }
        const error = existsSync(files.error) ? readFileSync(files.error, 'utf8') : '';
        assert.ok(existsSync(ran), `the process it started runs: ${error}${helperStep(files.step)}`);
        const pid = Number(readFileSync(files.pid, 'utf8'));
        const asked = spawnSyncHidden(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).ProcessorAffinity`],
          { encoding: 'utf8', timeout: 60_000 },
        );
        assert.equal(asked.status, 0, `${asked.stdout}${asked.stderr}`);
        return asked.stdout.trim();
      } finally {
        writeFileSync(files.stop, '');
        await ended;
      }
    };
    assert.equal(await affinityOf(1n, 'one'), '1', 'held to the first processor');
    assert.equal(await affinityOf(3n, 'two'), '3', 'held to the first two');
    const all = (1n << BigInt(Math.min(availableParallelism(), 64))) - 1n;
    assert.equal(
      await affinityOf(undefined, 'every'),
      all.toString(),
      'and to every processor when none is asked',
    );
  } finally {
    sweep(scratch);
  }
}

/**
 * An engine `gdharness test` starts ends with the runner that started it, however the runner went.
 * A runner killed on Windows took the desktop helper with it, through the runner's own job, while
 * the engine broke away from that job and ran on with no parent, holding its slot and its run's
 * directory. On Linux it ran on, started detached. macOS has no signal for a parent gone.
 */
export async function testAnEngineEndsWithTheRunnerThatStartedIt(): Promise<void> {
  assert.deepEqual(endingWithRunner('godot', ['--headless'], 'linux', '/usr/bin/setpriv'), {
    command: '/usr/bin/setpriv',
    args: ['--pdeathsig', 'KILL', '--', 'godot', '--headless'],
  });
  assert.deepEqual(endingWithRunner('godot', [], 'linux', null), { command: 'godot', args: [] });
  assert.deepEqual(endingWithRunner('godot', [], 'darwin', '/usr/bin/setpriv'), {
    command: 'godot',
    args: [],
  });
  if (process.platform === 'darwin') {
    console.log('  skipped on macOS, where an engine outlives a runner that was killed');
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-runner-gone-'));
  let engine = 0;
  try {
    const directory = join(scratch, 'engine-0');
    mkdirSync(directory);
    const pidFile = join(scratch, 'engine.pid');
    // The code is fixed and what it runs on comes in the environment, which the engine inherits.
    const own =
      "require('node:fs').writeFileSync(process.env.GDH_TEST_PID_FILE, String(process.pid)); setTimeout(() => {}, 120000)";
    const run = {
      module: pathToFileURL(resolve('src', 'engine-launch.ts')).href,
      launch: { godotPath: process.execPath, projectPath: scratch, deadlineSeconds: 120, cores: null },
      lock: join(scratch, '0.held'),
      args: ['-e', own],
      directory,
      log: join(directory, 'engine.log'),
    };
    const runner = spawnHidden(
      process.execPath,
      [
        '-e',
        [
          'const run = JSON.parse(process.env.GDH_TEST_RUN);',
          'const { watchedEngine } = await import(run.module);',
          'await watchedEngine({ ...run.launch, running: new Set() }, run.lock, run.args, run.directory, run.log, 60);',
        ].join('\n'),
      ],
      {
        stdio: 'ignore',
        env: { ...process.env, GDH_TEST_RUN: JSON.stringify(run), GDH_TEST_PID_FILE: pidFile },
      },
    );
    const started = Date.now() + 60_000;
    while (!existsSync(pidFile) && Date.now() < started) {
      await delay(100);
    }
    assert.ok(existsSync(pidFile), 'the runner starts its engine');
    await delay(200);
    engine = Number(readFileSync(pidFile, 'utf8'));
    assert.ok(alive(engine), `the engine ${String(engine)} runs while its runner does`);
    runner.kill('SIGKILL');
    await exitOf(runner);
    const gone = Date.now() + 15_000;
    while (alive(engine) && Date.now() < gone) {
      await delay(100);
    }
    assert.ok(!alive(engine), 'and is gone once the runner has been killed');
  } finally {
    if (engine > 0 && alive(engine)) {
      process.kill(engine, 'SIGKILL');
    }
    sweep(scratch);
  }
}

/**
 * An engine's log is read only up to a limit, and an engine printing past it is ended.
 *
 * A layout loop in a change under test made an engine print 2 GB. The server held the whole log in
 * one string as it watched, ran out of memory, and left the engine running, since the failure went
 * past the only code that could end it. So the reader is held to its head and tail on a small
 * limit, a stand-in printing without end is run to the real one, and a failure while the log is
 * read is made on purpose: each time the engine has to be gone afterwards.
 */
export async function testARunawayEngineLogIsCutAndEnded(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-runaway-'));
  try {
    const small = join(scratch, 'small.log');
    const lines = Array.from({ length: 100 }, (_, index) => `line ${String(index).padStart(3, '0')}`);
    writeFileSync(small, `${lines.join('\n')}\n`);
    assert.equal(readLog(small), `${lines.join('\n')}\n`, 'a log within the limit is read whole');
    const cut = readLog(small, 400);
    const kept = cut.split('\n').filter((line) => line.startsWith('line '));
    assert.deepEqual(
      kept,
      [...lines.slice(0, 11), ...lines.slice(-33)],
      `its first quarter and its last three quarters, cut at whole lines: ${cut}`,
    );
    assert.match(cut, /\[gdharness: 504 bytes of this 900-byte log were not read, since at most 400 are\]/);
    prependTo(small, 'the verdict\n---\n');
    assert.equal(
      readFileSync(small, 'utf8'),
      `the verdict\n---\n${lines.join('\n')}\n`,
      'a verdict goes on top',
    );

    const launch = {
      godotPath: process.execPath,
      projectPath: scratch,
      deadlineSeconds: 120,
      running: new Set<() => void>(),
      cores: null,
    };
    const endless = join(scratch, 'endless');
    mkdirSync(endless);
    const runaway = await watchedEngine(
      launch,
      join(scratch, '0.held'),
      [
        '-e',
        "console.log('pid ' + process.pid); const mib = ('x'.repeat(1023) + '\\n').repeat(1024); setInterval(() => process.stdout.write(mib), 1)",
      ],
      endless,
      join(endless, 'engine.log'),
      60,
    );
    assert.equal(
      runaway.ended,
      `the engine printed more than the ${String(LOG_LIMIT_BYTES / 1024 / 1024)} MiB a log may hold, so it was ended`,
    );
    // Ended by a stop file on Windows, which the helper acts on in its own time.
    const gone = async (pid: number): Promise<boolean> => {
      const until = Date.now() + 15_000;
      while (alive(pid) && Date.now() < until) {
        await delay(100);
      }
      return Number.isInteger(pid) && pid > 0 && !alive(pid);
    };
    const runawayPid = Number(/^pid (\d+)/.exec(readLog(join(endless, 'engine.log')))?.[1]);
    assert.ok(await gone(runawayPid), `and it is gone: pid ${String(runawayPid)}`);

    const silent = join(scratch, 'silent');
    mkdirSync(silent);
    await assert.rejects(
      watchedEngine(
        launch,
        join(scratch, '0.held'),
        ['-e', "console.log('pid ' + process.pid); setInterval(() => {}, 1000)"],
        silent,
        join(silent, 'engine.log'),
        1,
        (printed) => {
          // A loaded machine starts the stand-in after the first second of silence has passed, and
          // the case reads which process to look for from the pid line it prints.
          if (!printed.lines.some((line) => line.startsWith('pid '))) {
            return 60;
          }
          throw new Error('the log could not be read');
        },
      ),
      /the log could not be read/,
    );
    const silentPid = Number(/^pid (\d+)/.exec(readLog(join(silent, 'engine.log')))?.[1]);
    assert.ok(
      await gone(silentPid),
      `a failure reading the log still ends the engine: pid ${String(silentPid)}`,
    );

    // The deadline and the silence counted as the machine is. Held free, each ends at its limit
    // by the clock. Held crowded by others while the engine does nothing, only the clock's bound
    // ends it, at eight times the limit.
    const freeMachine = (): Promise<Sample> =>
      Promise.resolve({ at: nowSeconds(), machine: 0, processors: null });
    const idleEverywhere = new (class extends Map<number, number> {
      override get(): number {
        return 0;
      }
    })();
    const crowdedMachine = (): Promise<Sample> =>
      Promise.resolve({
        at: nowSeconds(),
        machine: nowSeconds() * availableParallelism(),
        processors: idleEverywhere,
      });
    const counted = async (
      name: string,
      sample: () => Promise<Sample>,
      deadlineSeconds: number | null,
      script: string,
    ): Promise<{ ended: string | null; seconds: number }> => {
      const directory = join(scratch, name);
      mkdirSync(directory);
      const began = Date.now();
      const end = await watchedEngine(
        { ...launch, deadlineSeconds, sample },
        join(scratch, '0.held'),
        ['-e', script],
        directory,
        join(directory, 'engine.log'),
        1,
      );
      return { ended: end.ended, seconds: (Date.now() - began) / 1000 };
    };
    const quietly = "console.log('started'); setInterval(() => {}, 1000)";
    const chattily = "setInterval(() => console.log('tick'), 100)";
    const freeQuiet = await counted('free-quiet', freeMachine, null, quietly);
    assert.equal(
      freeQuiet.ended,
      'the engine printed nothing for 1 s, so it was ended',
      JSON.stringify(freeQuiet),
    );
    assert.ok(freeQuiet.seconds < STARVED, JSON.stringify(freeQuiet));
    const freeChatty = await counted('free-chatty', freeMachine, 1, chattily);
    assert.equal(
      freeChatty.ended,
      'the engine ran past the 1 s deadline, so it was ended',
      JSON.stringify(freeChatty),
    );
    assert.ok(freeChatty.seconds < STARVED, JSON.stringify(freeChatty));
    const crowdedQuiet = await counted('crowded-quiet', crowdedMachine, null, quietly);
    assert.match(
      String(crowdedQuiet.ended),
      /^the engine printed nothing for 1 s, 8 times over on the clock \(\d+ s\), the machine kept busy by other work, so it was ended$/,
      JSON.stringify(crowdedQuiet),
    );
    assert.ok(crowdedQuiet.seconds >= STARVED, JSON.stringify(crowdedQuiet));
    // Two seconds, since the stretches before the hidden desktop's helper names the engine's pid
    // have no processor to read and count by the clock.
    const crowdedChatty = await counted('crowded-chatty', crowdedMachine, 2, chattily);
    assert.match(
      String(crowdedChatty.ended),
      /^the engine ran past the 2 s deadline, 8 times over on the clock \(\d+ s\), the machine kept busy by other work, so it was ended$/,
      JSON.stringify(crowdedChatty),
    );
    assert.ok(crowdedChatty.seconds >= 2 * STARVED, JSON.stringify(crowdedChatty));

    // A sample that lands as the engine exits puts its last stretch far past the deadline by the
    // clock, as an exited engine's unread processor does. One that finished is not ended for it.
    const exiting = join(scratch, 'exiting');
    mkdirSync(exiting);
    let looks = 0;
    const asItExits = async (): Promise<Sample> => {
      looks += 1;
      if (looks > 1) {
        const exitingPid = Number(/^pid (\d+)/.exec(readLog(join(exiting, 'engine.log')))?.[1]);
        const exited = (): boolean => Number.isInteger(exitingPid) && exitingPid > 0 && !alive(exitingPid);
        const until = Date.now() + 15_000;
        while (!exited() && Date.now() < until) {
          await delay(50);
        }
      }
      return { at: nowSeconds() + (looks > 1 ? 1000 : 0), machine: 0, processors: null };
    };
    const finishedWithin = await watchedEngine(
      { ...launch, deadlineSeconds: 100, sample: asItExits },
      join(scratch, '0.held'),
      ['-e', "console.log('pid ' + process.pid); setTimeout(() => console.log('done'), 1500)"],
      exiting,
      join(exiting, 'engine.log'),
      60,
    );
    assert.deepEqual(
      [finishedWithin.ended, finishedWithin.code],
      [null, 0],
      `an engine that exited is not ended for the stretch it exited in: ${JSON.stringify(finishedWithin)}`,
    );
    assert.ok(looks > 1, 'and the sample landed after it had started');
  } finally {
    sweep(scratch);
  }
}

/**
 * An engine that crashes is told by its whole exit code, run under Bun too. Bun hands a parent on
 * Windows only the low byte of a child's code, so two game engines that died on an access
 * violation at exit, 0xC0000005, were reported as exiting 5, "most likely a quit(5) in the
 * project's code". The helper writes the whole code beside the run, and a code it did not write,
 * or one whose low byte differs from the one told, leaves the told code standing.
 */
export async function testAnEngineCrashIsToldByItsWholeExitCode(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-whole-exit-'));
  try {
    const written = join(scratch, 'written');
    writeFileSync(written, '3221225477');
    assert.equal(helperExit(written, 5), 0xc0000005, 'the low byte Bun tells is made whole');
    assert.equal(helperExit(written, 0xc0000005), 0xc0000005, 'the whole code Node tells stands');
    assert.equal(helperExit(written, 3), 3, 'a code with another low byte is not the one written');
    assert.equal(helperExit(written, null), null, 'nor is an end without a code');
    assert.equal(helperExit(join(scratch, 'none'), 5), 5, 'a code never written leaves the told one');
    writeFileSync(written, 'not a code');
    assert.equal(helperExit(written, 5), 5, 'and so does a file holding no code');
    if (process.platform !== 'win32') {
      console.log('whole exit code regression: the helper and the cut code are Windows-only');
      return;
    }
    // A stand-in engine that exits as an access violation does, without crashing anything.
    const directory = join(scratch, 'engine');
    mkdirSync(directory);
    const launch = {
      godotPath: join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      projectPath: scratch,
      deadlineSeconds: 120,
      running: new Set<() => void>(),
      cores: null,
    };
    const end = await watchedEngine(
      launch,
      join(scratch, '1.held'),
      ['/d', '/c', 'exit', '-1073741819'],
      directory,
      join(directory, 'engine.log'),
      60,
    );
    assert.equal(end.ended, null, JSON.stringify(end));
    assert.equal(end.code, 0xc0000005, `the engine's whole code: ${JSON.stringify(end)}`);
  } finally {
    sweep(scratch);
  }
}

/**
 * Every engine and game runs at the priority its parent has, started directly, through a lane,
 * through the desktop helper and through the keeper. Load is held by the engine slots, never by
 * lowering an engine. A stand-in engine prints its own priority.
 */
export async function testAnEngineRunsAtNormalPriority(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-normal-priority-'));
  try {
    // Read after a pause, so a start that changes the engine just after creating it is not missed.
    const own = [
      '-e',
      'setTimeout(() => { console.log("priority " + require("node:os").getPriority()); }, 500)',
    ];
    const below = `priority ${String(getPriority())}`;
    const ran = await runEngine(process.execPath, own);
    assert.equal(ran.failure, null, howItEnded(ran));
    const printed = ran.log
      .everything()
      .map((entry) => entry.text)
      .join('\n');
    assert.match(printed, new RegExp(`^${below}$`, 'm'), `a direct start: ${printed}`);

    if (process.platform === 'win32') {
      assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
      const helped = spawnOnDesktop(
        { directory: scratch, endsWithHelper: true, separateErrors: true, scratch },
        process.execPath,
        own,
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let said = '';
      helped.child.stdout?.on('data', (chunk: Buffer) => {
        said += chunk.toString();
      });
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((done) => {
        helped.child.once('exit', () => {
          done();
        });
        timer = setTimeout(done, 20_000);
      });
      clearTimeout(timer);
      assert.match(said, new RegExp(`^${below}$`, 'm'), `through the desktop helper: ${said}`);
    }

    const kept = join(scratch, 'keeper.txt');
    const launcher = join(scratch, 'keeper.mjs');
    const gameScript = [
      'setTimeout(() => {',
      `  require('node:fs').writeFileSync(${JSON.stringify(kept)}, 'priority ' + require('node:os').getPriority());`,
      '}, 500);',
      'setTimeout(() => {}, 3000);',
    ].join('\n');
    writeFileSync(
      launcher,
      [
        `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
        `await launchOutsideTheTree(${JSON.stringify({ command: process.execPath, args: ['-e', gameScript] })}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
      ].join('\n'),
    );
    const launched = spawnSyncHidden(process.execPath, [launcher], { encoding: 'utf8', timeout: 90_000 });
    for (let waited = 0; waited < 30_000 && !existsSync(kept); waited += 200) {
      await delay(200);
    }
    assert.ok(existsSync(kept), `the keeper's game ran: ${launched.stdout} ${launched.stderr}`);
    assert.match(readFileSync(kept, 'utf8'), new RegExp(`^${below}$`), "a keeper's game");

    const directory = join(scratch, 'engine');
    mkdirSync(directory);
    const log = join(directory, 'engine.log');
    const launch = {
      godotPath: process.execPath,
      projectPath: scratch,
      deadlineSeconds: 120,
      running: new Set<() => void>(),
      cores: null,
    };
    const end = await watchedEngine(launch, join(scratch, '1.held'), own, directory, log, 60);
    assert.equal(end.ended, null, JSON.stringify(end));
    assert.match(readFileSync(log, 'utf8'), new RegExp(`^${below}$`, 'm'), readFileSync(log, 'utf8'));
  } finally {
    sweep(scratch);
  }
}

/**
 * A project with no extension list, as a fresh clone has, is given one naming every manifest the
 * editor's scan would find, so the import that follows loads the extensions. One with a list keeps
 * it.
 */
export function testAFreshCloneHasItsExtensionsListed(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-extensions-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'addons/sandbox/sandbox.gdextension': '[configuration]\n',
      'native/b.gdextension': '[configuration]\n',
      'skipped/.gdignore': '',
      'skipped/c.gdextension': '[configuration]\n',
      '.hidden/d.gdextension': '[configuration]\n',
      'native/notes.txt': 'not a manifest\n',
    });
    const list = join(project, '.godot', 'extension_list.cfg');
    assert.deepEqual(seedExtensionList(project), [
      'res://addons/sandbox/sandbox.gdextension',
      'res://native/b.gdextension',
    ]);
    assert.equal(
      readFileSync(list, 'utf8'),
      'res://addons/sandbox/sandbox.gdextension\nres://native/b.gdextension\n',
    );
    writeFileSync(list, 'res://native/b.gdextension\n');
    assert.equal(seedExtensionList(project), null, 'a list already there is left as the editor wrote it');
    assert.equal(readFileSync(list, 'utf8'), 'res://native/b.gdextension\n');
    const bare = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-extensions-none-'));
    try {
      writeTree(bare, { 'project.godot': 'config_version=5\n' });
      assert.deepEqual(seedExtensionList(bare), []);
      assert.equal(existsSync(join(bare, '.godot', 'extension_list.cfg')), false, 'no manifest, no list');
    } finally {
      sweep(bare);
    }
  } finally {
    sweep(project);
  }
}

/**
 * A test run imports first what setup left unimported. Setup writes the class cache without an
 * import, so a project it set up has a cache and still no extension list, and the engine loads none
 * of its extensions: every suite using a class one adds failed to compile until it was imported by
 * hand. A cache lacking a class a script declares, or listing it at another path, fails the suites
 * reaching it the same way. Each is put to it alone, then the project with all three current.
 */
export function testATestRunImportsWhatSetupLeftUnimported(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-import-needed-'));
  const cacheOf = (classes: Record<string, string>): string =>
    `list=[${Object.entries(classes)
      .map(
        ([name, path]) =>
          `{\n"base": &"Node",\n"class": &"${name}",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "${path}"\n}`,
      )
      .join(', ')}]\n`;
  const cache = join(project, '.godot', 'global_script_class_cache.cfg');
  const list = join(project, '.godot', 'extension_list.cfg');
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'native/kit.gdextension': '[configuration]\n',
      'kit/thing.gd': 'class_name SharedThing\nextends Node\n',
    });
    assert.equal(
      importNeeded(project),
      'The project has never been imported, so it is imported first.',
      'no cache at all',
    );
    mkdirSync(join(project, '.godot'));
    writeFileSync(cache, cacheOf({ SharedThing: 'res://kit/thing.gd' }));
    assert.equal(
      importNeeded(project),
      "No import has listed the project's extensions, res://native/kit.gdextension, so the engine would load none of them, and the project is imported first.",
      'a cache and no extension list, as setup leaves it',
    );
    writeFileSync(list, 'res://native/kit.gdextension\n');
    assert.equal(importNeeded(project), null, 'everything current');
    writeTree(project, { 'kit/other.gd': 'class_name SharedOther\nextends Node\n' });
    assert.equal(
      importNeeded(project),
      'The class cache does not list SharedOther where the scripts declare it, so the project is imported first.',
      'a class the cache lacks',
    );
    writeFileSync(cache, cacheOf({ SharedThing: 'res://old/thing.gd', SharedOther: 'res://kit/other.gd' }));
    assert.equal(
      importNeeded(project),
      'The class cache does not list SharedThing where the scripts declare it, so the project is imported first.',
      'a class the cache has at another path',
    );
    writeFileSync(cache, cacheOf({ SharedThing: 'res://kit/thing.gd', SharedOther: 'res://kit/other.gd' }));
    assert.equal(importNeeded(project), null, 'current again');
    writeImported(project, 'cull.glsl', '#[compute]\n', { importer: 'glsl' });
    writeImported(project, 'wool.glsl', '#[compute]\n', { importer: 'glsl' });
    assert.equal(importNeeded(project), null, 'imported files as their imports left them');
    writeFileSync(join(project, 'cull.glsl'), '#[compute]\nbroken\n');
    assert.equal(
      importNeeded(project),
      'The import of res://cull.glsl is out of date, since the source changed after it was imported, so the project is imported first.',
      'a source changed after its import',
    );
    writeFileSync(join(project, 'wool.glsl'), '#[compute]\nbroken\n');
    assert.equal(
      importNeeded(project),
      'The imports of res://cull.glsl, res://wool.glsl are out of date, so the project is imported first.',
      'two sources changed after their imports',
    );
    writeImported(project, 'cull.glsl', '#[compute]\nbroken\n', { importer: 'glsl' });
    writeImported(project, 'wool.glsl', '#[compute]\nbroken\n', { importer: 'glsl' });
    assert.equal(importNeeded(project), null, 'imported again');
    rmSync(list);
    rmSync(join(project, 'native'), { recursive: true });
    assert.equal(importNeeded(project), null, 'no extension list is needed with no extension');
  } finally {
    sweep(project);
  }
}

/**
 * A parameterised case too slow for one engine is dealt out by its rows, and each row runs once.
 *
 * The games write their matrices as parameterised cases, single cases of 110 to 408 s, which no
 * number of engines brought down while each ran whole. Each row prints the engine it ran in. The
 * times are set by hand after a first run, since six rows of nothing are too quick to be dealt. And
 * a row the case gains after they were taken runs once all the same, in the engine holding the last.
 * A suite declaring GDHARNESS_TOGETHER is not dealt out at all: its cases share a setup kept in the
 * suite, which every engine holding part of it computed again, 394 s whole against 612 s dealt out.
 */
export function testAParameterisedCaseIsDealtByItsRows(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('row dealing regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rows-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rows-slots-'));
  const matrix = (rows: number, together = false): string =>
    [
      'extends GdUnitTestSuite',
      together ? 'const GDHARNESS_TOGETHER: bool = true' : '',
      '',
      `func test_face(value: int, test_parameters := [${Array.from({ length: rows }, (_, row) => `[${String(row)}]`).join(', ')}]) -> void:`,
      '\tprint("ROW %d IN %d" % [value, OS.get_process_id()])',
      '\tassert_int(value).is_greater_equal(0)',
      '',
      '',
      'func test_plain() -> void:',
      '\tassert_bool(true).is_true()',
      '',
    ].join('\n');
  const path = 'res://tests/matrix_test.gd';
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Rows"\n',
      'tests/matrix_test.gd': matrix(6),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const test = dealingTestCommand(project, slots, { ...process.env, GODOT_PATH: godotPath });
    const timesFile = join(project, '.godot', 'gdharness', 'suite-times.json');
    const rowsTimed = (): number | undefined => timesWritten(timesFile)[path]?.rows?.['test_face']?.length;
    const first = test('--import', '--engines', '1');
    assert.equal(first.status, 0, first.said);
    assert.equal(rowsTimed(), 6, `each row is timed on its own: ${readFileSync(timesFile, 'utf8')}`);

    // Which engine ran each row, by the process each printed.
    const ranIn = (said: string): Map<number, number[]> => {
      const ran = new Map<number, number[]>();
      for (const [, row, pid] of said.matchAll(/^ROW (\d+) IN (\d+)\s*$/gm)) {
        ran.set(Number(row), [...(ran.get(Number(row)) ?? []), Number(pid)]);
      }
      return ran;
    };
    const slowedTimes = (rows: number): SuiteTimes => ({
      [path]: {
        seconds: 5 * rows + 1,
        cases: { test_face: 5 * rows, test_plain: 0.5 },
        rows: { test_face: Array.from({ length: rows }, () => 5) },
      },
    });
    const slowed = (rows: number): string => JSON.stringify(slowedTimes(rows));
    // Read off the dealt runs, since a run whose only suite is kept whole uses one engine anyway and
    // never says what memory held it to.
    let heldByMemory = false;
    for (const [rows, what] of [
      [6, 'the rows the times know'],
      [7, 'a row added since the times were taken'],
    ] as const) {
      writeTree(project, { 'tests/matrix_test.gd': matrix(rows) });
      writeFileSync(timesFile, slowed(6));
      const run = test('--engines', '2', '--print-output');
      assert.equal(run.status, 0, `${what}: ${run.said}`);
      const ran = ranIn(run.said);
      assert.deepEqual(
        [...ran].map(([row, pids]) => [row, pids.length]).toSorted((a, b) => (a[0] ?? 0) - (b[0] ?? 0)),
        Array.from({ length: rows }, (_, row) => [row, 1]),
        `${what}: every row once: ${run.said}`,
      );
      // Two engines need about seven gigabytes free, which the macOS runner does not have. There the
      // run is handed out a share at a time, so how many engines the rows met is the shares' to say.
      if (/^Memory had room for /m.test(run.said)) {
        console.log(`row dealing: held by memory, so the rows ran in shares (${what})`);
        heldByMemory = true;
        continue;
      }
      assert.match(
        run.said,
        /^Dealt out row by row, since it took more than an engine's share of this run \(\d+ s\) last time: res:\/\/tests\/matrix_test\.gd > test_face\.$/m,
        `${what}: ${run.said}`,
      );
      assert.equal(new Set([...ran.values()].flat()).size, 2, `${what}: over both engines: ${run.said}`);
      assert.match(
        run.said,
        /^The engines took \d+\.\d s, \d+\.\d s, dealt \d+\.\d s, \d+\.\d s\.$/m,
        `${what}: what each took beside what it was dealt: ${run.said}`,
      );
      assert.equal(rowsTimed(), rows, `${what}: and every row is timed afterwards`);
    }

    // Held to one processor, the run's one engine takes the suite whole, which it would have dealt
    // over the two asked for, and says it was held: the deal it compares with is cut for two.
    writeTree(project, { 'tests/matrix_test.gd': matrix(6) });
    writeFileSync(timesFile, slowed(6));
    const cored = test('--engines', '2', '--cores', '1');
    assert.equal(cored.status, 0, cored.said);
    assert.match(
      cored.said,
      /^2 test functions in 1 suite over 1 engine, of the 2 asked for, since (--cores holds it to 1 processor|the machine has \d+\.\d GB of memory free, .*)\.$/m,
      cored.said,
    );

    // The same suite and the same times, declaring its cases belong together: one engine runs every
    // row, and nothing is dealt out, so work the rows share is done once.
    writeTree(project, { 'tests/matrix_test.gd': matrix(6, true) });
    writeFileSync(timesFile, slowed(6));
    const kept = test('--engines', '2', '--print-output');
    assert.equal(kept.status, 0, kept.said);
    const keptRan = ranIn(kept.said);
    assert.deepEqual(
      [
        [...keptRan].map(([row, pids]) => [row, pids.length]).toSorted((a, b) => (a[0] ?? 0) - (b[0] ?? 0)),
        new Set([...keptRan.values()].flat()).size,
      ],
      [Array.from({ length: 6 }, (_, row) => [row, 1]), 1],
      `a suite kept together runs every row once, in one engine: ${kept.said}`,
    );
    assert.doesNotMatch(kept.said, /^Dealt out (row by row|case by case)/m, kept.said);
    // With memory for one engine, as on the macOS runner, there is no deal to keep it out of.
    if (!heldByMemory) {
      assert.match(
        kept.said,
        /^Kept whole in one engine, since it declares GDHARNESS_TOGETHER: res:\/\/tests\/matrix_test\.gd\.$/m,
        kept.said,
      );
    }

    // Saying nothing, beside two suites that make an engine's share of the run larger than its 31 s:
    // dealt whole, since the others balance it, and split it would set up once an engine. Split, its
    // rows would go to both engines, one at a time after the 20 s each of the others.
    const other = 'extends GdUnitTestSuite\n\n\nfunc test_other() -> void:\n\tpass\n';
    writeTree(project, {
      'tests/matrix_test.gd': matrix(6),
      'tests/other_a_test.gd': other,
      'tests/other_b_test.gd': other,
    });
    writeFileSync(
      timesFile,
      JSON.stringify({
        ...slowedTimes(6),
        'res://tests/other_a_test.gd': { seconds: 20, cases: { test_other: 20 } },
        'res://tests/other_b_test.gd': { seconds: 20, cases: { test_other: 20 } },
      }),
    );
    const shared = test('--engines', '2', '--print-output');
    assert.equal(shared.status, 0, shared.said);
    const sharedRan = ranIn(shared.said);
    assert.deepEqual(
      [
        [...sharedRan].map(([row, pids]) => [row, pids.length]).toSorted((a, b) => (a[0] ?? 0) - (b[0] ?? 0)),
        new Set([...sharedRan.values()].flat()).size,
      ],
      [Array.from({ length: 6 }, (_, row) => [row, 1]), 1],
      `a suite within an engine's share runs every row once, in one engine: ${shared.said}`,
    );
    // Two engines, so the rows met in one by the deal.
    assert.match(shared.said, /^4 test functions in 3 suites over 2 engines\.$/m, shared.said);
    assert.doesNotMatch(shared.said, /^(Dealt out|Kept whole)/m, shared.said);
    assert.deepEqual(leftInSlots(slots), [], 'every slot given back');
  } finally {
    sweep(project, slots);
  }
}

/**
 * A case a suite inherits is left out of that suite alone. gdUnit4 matches a leave-out against the
 * script declaring a case, so a game's shell suite extending a kit's base suites, dealt out case by
 * case once it passed 10 s, ran every inherited case in each engine it was dealt to, and the run
 * failed on cases nobody asked for while every case passed. The same match left a case of
 * `res://tests/shell_test.gd` out of `res://tests/more/tests/shell_test.gd` too. gdUnit4's reports
 * added an inherited case to no suite, so project_test counted none, and an inherited parameterised
 * case ran as a suite of the base's own, outside the suites inheriting it. And project_test read a
 * suite's cases from its own file, so it refused a suite inheriting all of them as having none and
 * could not be asked for an inherited case.
 */
export async function testAnInheritedCaseIsLeftOutOfItsOwnSuiteOnly(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('inherited case regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-inherited-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-inherited-slots-'));
  const cases = (...names: string[]): string[] =>
    names.flatMap((name) => [
      '',
      '',
      `func ${name}() -> void:`,
      `\tprint("CASE %s:${name} IN %d" % [get_script().resource_path, OS.get_process_id()])`,
      '\tassert_bool(true).is_true()',
    ]);
  const suite = (extendsAs: string, ...names: string[]): string =>
    [`extends ${extendsAs}`, ...cases(...names), ''].join('\n');
  const shell = 'res://tests/shell_test.gd';
  const sibling = 'res://tests/sibling_test.gd';
  const nested = 'res://tests/more/tests/shell_test.gd';
  const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Inherited"\n',
      'addons/kit/tests/kit_base_suite.gd': [
        'class_name SharedBaseSuite',
        'extends GdUnitTestSuite',
        ...cases('test_base_a', 'test_base_b'),
        '',
        '',
        'func test_base_rows(row: int, test_parameters := [[1], [2]]) -> void:',
        '\tprint("CASE %s:test_base_rows/%d IN %d" % [get_script().resource_path, row, OS.get_process_id()])',
        '\tassert_int(row).is_greater(0)',
        '',
      ].join('\n'),
      'addons/kit/tests/kit_shell_suite.gd': [
        'class_name SharedShellSuite',
        'extends SharedBaseSuite',
        ...cases('test_shell_a'),
        '',
      ].join('\n'),
      'tests/shell_test.gd': suite('SharedShellSuite', 'test_own_a', 'test_own_b', 'test_own_c'),
      'tests/sibling_test.gd': suite('SharedShellSuite', 'test_sibling'),
      'tests/more/tests/shell_test.gd': suite('GdUnitTestSuite', 'test_own_a', 'test_own_b'),
      'tests/bare_test.gd': suite('SharedShellSuite'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const test = dealingTestCommand(project, slots, { ...process.env, GODOT_PATH: godotPath });
    // Every case of every suite, a parameterised one a row, each as the suite running it says.
    const inherited = ['test_base_a', 'test_base_b', 'test_base_rows/1', 'test_base_rows/2', 'test_shell_a'];
    const expected = [
      ...[...inherited, 'test_own_a', 'test_own_b', 'test_own_c'].map((name) => `${shell}:${name}`),
      ...[...inherited, 'test_sibling'].map((name) => `${sibling}:${name}`),
      ...['test_own_a', 'test_own_b'].map((name) => `${nested}:${name}`),
      ...inherited.map((name) => `res://tests/bare_test.gd:${name}`),
    ].toSorted();
    const ranOf = (said: string): string[] =>
      [...said.matchAll(/^CASE (\S+) IN \d+\s*$/gm)].map((found) => found[1] ?? '').toSorted();
    const first = test('--import', '--engines', '1', '--print-output');
    assert.equal(first.status, 0, first.said);
    assert.deepEqual(ranOf(first.said), expected, `one engine runs every case once: ${first.said}`);

    // The shell suite slow enough to be dealt out case by case, and the rest quick enough to go whole.
    const timesFile = join(project, '.godot', 'gdharness', 'suite-times.json');
    const times = timesWritten(timesFile);
    writeFileSync(
      timesFile,
      JSON.stringify({
        ...times,
        [shell]: {
          seconds: 36,
          cases: Object.fromEntries(
            [
              'test_base_a',
              'test_base_b',
              'test_base_rows',
              'test_shell_a',
              'test_own_a',
              'test_own_b',
              'test_own_c',
            ].map((name) => [name, 5]),
          ),
        },
      }),
    );
    const split = test('--engines', '2', '--print-output');
    assert.equal(split.status, 0, `every case passed, and none ran unasked: ${split.said}`);
    assert.deepEqual(
      ranOf(split.said),
      expected,
      `two engines run every case once between them: ${split.said}`,
    );
    assert.match(
      split.said,
      /^Dealt out case by case, since it took more than an engine's share of this run \(\d+ s\) last time: res:\/\/tests\/shell_test\.gd\.$/m,
      split.said,
    );
    // Two engines need about seven gigabytes free, which the macOS runner does not have, and there
    // the run is handed out a share at a time, so how many engines the cases met is the shares' to say.
    if (/^Memory had room for /m.test(split.said)) {
      console.log('inherited cases: held by memory, so the shell suite ran in shares');
    } else {
      const pids = new Set(
        [...split.said.matchAll(/^CASE res:\/\/tests\/shell_test\.gd:\S+ IN (\d+)\s*$/gm)].map(
          (found) => found[1],
        ),
      );
      assert.equal(pids.size, 2, `the shell suite's cases ran over both engines: ${split.said}`);
    }

    // project_test reads a suite's cases as the run does: one inheriting all of them is a suite,
    // and an inherited case can be asked for by name.
    await server.initialize('regression-test');
    const call = async (args: Record<string, unknown>): Promise<unknown> => {
      const response = await server.request(
        'tools/call',
        { name: 'project_test', arguments: { projectPath: project, ...args } },
        ENGINE_CALL_TIMEOUT_MS * 3,
      );
      const content = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
      return JSON.parse(content.find((part) => part.trimStart().startsWith('{')) ?? '{}') as unknown;
    };
    // Counted from gdUnit4's report, which filed an inherited case under its base and so left it out.
    const whole = await call({ path: shell });
    assert.equal(get(whole, 'passed'), true, JSON.stringify(whole));
    assert.equal(get(whole, 'tests'), 8, `every case the suite runs is counted: ${JSON.stringify(whole)}`);
    const bare = await call({ path: 'res://tests/bare_test.gd' });
    assert.equal(get(bare, 'passed'), true, `a suite inheriting every case is run: ${JSON.stringify(bare)}`);
    assert.equal(get(bare, 'tests'), 5, JSON.stringify(bare));
    const one = await call({ path: shell, tests: ['shell_test:test_base_b'] });
    assert.equal(
      get(one, 'passed'),
      true,
      `an inherited case asked for by name runs: ${JSON.stringify(one)}`,
    );
    assert.equal(get(one, 'tests'), 1, `and it alone: ${JSON.stringify(one)}`);
    assert.deepEqual(leftInSlots(slots), [], 'every slot given back');
  } finally {
    await server.stop();
    sweep(project, slots);
  }
}

/**
 * The orphan nodes a case or a suite's hooks leave are named, with the case. gdUnit4 names them only
 * where a case calls collect_orphan_node_details(), so a run said "exited 101" and nothing else, and
 * a game found Sandbox nodes held through a static only by printing Node.print_orphan_nodes() at the
 * end of the case. And the suite was recorded as passed, so the next run skipping what passed
 * skipped it and passed.
 */
export async function testAnOrphanIsNamedWithTheCaseThatLeftIt(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('orphan naming regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-orphans-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-orphans-slots-'));
  const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Orphans"\n',
      'tests/sandbox.gd': 'extends Node\n\nstatic var kept: Array[Node] = []\n',
      'tests/leak_test.gd': [
        'extends GdUnitTestSuite',
        '',
        'const Sandbox = preload("res://tests/sandbox.gd")',
        '',
        '',
        'func before() -> void:',
        '\tvar setUp := Node2D.new()',
        '\tsetUp.name = "SetUp"',
        '\tSandbox.kept.append(setUp)',
        '',
        '',
        'func after() -> void:',
        '\tvar tearDown := Node3D.new()',
        '\ttearDown.name = "TearDown"',
        '\tSandbox.kept.append(tearDown)',
        '',
        '',
        'func test_leaks() -> void:',
        '\tvar held: Node = Sandbox.new()',
        '\theld.name = "Sandbox"',
        '\tSandbox.kept.append(held)',
        '\tSandbox.kept.append(Timer.new())',
        '\tassert_int(1).is_equal(1)',
        '',
        '',
        'func test_many() -> void:',
        '\tfor at: int in 10:',
        '\t\tvar each := Node.new()',
        '\t\teach.name = "Each%d" % at',
        '\t\tSandbox.kept.append(each)',
        '\tassert_int(1).is_equal(1)',
        '',
        '',
        'func test_clean() -> void:',
        '\tauto_free(Node.new())',
        '\tassert_int(2).is_equal(2)',
        '',
      ].join('\n'),
      'tests/clean_test.gd':
        'extends GdUnitTestSuite\n\n\nfunc test_fine() -> void:\n\tassert_int(1).is_equal(1)\n',
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const ran = spawnSyncHidden(
      process.execPath,
      ['build/cli.js', 'test', project, '--slots', slots, '--import'],
      {
        encoding: 'utf8',
        env: { ...process.env, GODOT_PATH: godotPath },
        timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      },
    );
    const said = `${ran.stdout}${ran.stderr}`;
    assert.equal(ran.status, 1, said);
    const free = 'Free each one, or make it with auto_free(), which frees it once the case is over.';
    const freeHooked = 'Free each one, or make it with auto_free(), which frees it once the suite is over.';
    const named = said.split(/\r?\n/).filter((line) => line.includes('which gdUnit4 counts as orphans'));
    assert.deepEqual(
      named.map((line) => line.trim()),
      [
        `res://tests/leak_test.gd > test_leaks left 2 nodes neither freed nor in the tree, which gdUnit4 counts as orphans: Node "Sandbox" of res://tests/sandbox.gd, Timer. ${free}`,
        `res://tests/leak_test.gd > test_many left 10 nodes neither freed nor in the tree, which gdUnit4 counts as orphans: ${Array.from({ length: 8 }, (_, at) => `Node "Each${String(at)}"`).join(', ')}, and 2 more. ${free}`,
        `res://tests/leak_test.gd's before() left 1 node neither freed nor in the tree, which gdUnit4 counts as orphans: Node2D "SetUp". ${freeHooked}`,
        `res://tests/leak_test.gd's after() left 1 node neither freed nor in the tree, which gdUnit4 counts as orphans: Node3D "TearDown". ${freeHooked}`,
      ],
      said,
    );
    assert.doesNotMatch(said, /exited 101/, `the code says nothing the lines do not: ${said}`);
    // The suite that left them is not one that passed, and the clean one beside it is when it had an
    // engine of its own. A machine with room for one engine runs both together, and the nodes the
    // leaking suite keeps are then leaked at that engine's exit, which names no suite, so neither
    // is kept.
    const passed = asObject(
      JSON.parse(readFileSync(join(project, '.godot', 'gdharness', 'suite-passed.json'), 'utf8')),
      'suite-passed.json',
    );
    const together = /^Failed: .* across 1 engine, /m.test(said);
    assert.deepEqual(
      Object.keys(passed).toSorted(),
      together ? [] : ['res://tests/clean_test.gd'],
      `${together ? 'both in one engine' : 'an engine each'}: ${JSON.stringify(passed)}\n${said}`,
    );

    await server.initialize('regression-test');
    const response = await server.request(
      'tools/call',
      { name: 'project_test', arguments: { projectPath: project, path: 'res://tests/leak_test.gd' } },
      ENGINE_CALL_TIMEOUT_MS * 3,
    );
    const content = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
    const answer = JSON.parse(content.find((part) => part.trimStart().startsWith('{')) ?? '{}') as unknown;
    const warning = asArray(get(answer, 'warnings')).find((entry) => get(entry, 'kind') === 'orphans');
    assert.deepEqual(
      get(warning, 'left'),
      [
        { case: 'test_leaks', count: 2, nodes: 'Node "Sandbox" of res://tests/sandbox.gd, Timer' },
        {
          case: 'test_many',
          count: 10,
          nodes: `${Array.from({ length: 8 }, (_, at) => `Node "Each${String(at)}"`).join(', ')}, and 2 more`,
        },
        { case: 'before', count: 1, nodes: 'Node2D "SetUp"' },
        { case: 'after', count: 1, nodes: 'Node3D "TearDown"' },
      ],
      JSON.stringify(answer),
    );
    assert.match(
      String(get(warning, 'message')),
      /^res:\/\/tests\/leak_test\.gd > test_leaks left 2 nodes /,
      JSON.stringify(warning),
    );
  } finally {
    await server.stop();
    sweep(project, slots);
  }
}

/**
 * Each case begins on an engine frame after the one the case before it ended on, rows of a
 * parameterised case included. gdUnit4 ends a case with a deferred call, so a suite ran inside one
 * flush of deferred calls: a guard counting work per frame saw thirty-two cases' work in one frame
 * and warned on a later case than the one doing it.
 */
export function testEachCaseBeginsOnAFrameOfItsOwn(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('case frame regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-case-frames-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-case-frames-slots-'));
  const aCase = (name: string): string[] => [
    `func ${name} -> void:`,
    '\tassert_int(began).override_failure_message("began on frame %d, the frame the case before ended on" % began).is_greater(ended)',
    '',
    '',
  ];
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="CaseFrames"\n',
      'tests/frames_test.gd': [
        'extends GdUnitTestSuite',
        '',
        'static var ended: int = -1',
        'var began: int = -1',
        '',
        '',
        'func before_test() -> void:',
        '\tbegan = Engine.get_process_frames()',
        '',
        '',
        'func after_test() -> void:',
        '\tended = Engine.get_process_frames()',
        '',
        '',
        ...aCase('test_first()'),
        ...aCase('test_second()'),
        ...aCase('test_rows(row: int, test_parameters: Array = [[1], [2], [3]])'),
        ...aCase('test_last()'),
      ].join('\n'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const ran = spawnSyncHidden(
      process.execPath,
      ['build/cli.js', 'test', project, '--slots', slots, '--import'],
      {
        encoding: 'utf8',
        env: { ...process.env, GODOT_PATH: godotPath },
        timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      },
    );
    const said = `${ran.stdout}${ran.stderr}`;
    assert.equal(ran.status, 0, said);
    assert.match(said, /Passed: 6 cases in 1 suite/, said);
  } finally {
    sweep(project, slots);
  }
}

/**
 * project_test judges the engine errors a run printed as `gdharness test` does, looks where it
 * looks, and counts a case a suite inherits as run.
 */
export async function testProjectTestJudgesItsRunAsTheGateDoes(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('project_test judging regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-project-test-judged-'));
  try {
    writeTree(project, {
      // File logging off, which the engine's own log file would otherwise follow. The Compatibility
      // renderer, because Metal under Forward+ on a GitHub macOS runner prints "timeout waiting for
      // fence" in most windowed runs, which fails the windowed suites here (docs/test-runs.md).
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Judged"\n\n[debug]\n\nfile_logging/enable_file_logging=false\n\n[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
      'tests/base_suite.gd':
        'class_name JudgedBaseSuite\nextends GdUnitTestSuite\n\n\nfunc test_shared() -> void:\n\tassert_bool(true).is_true()\n',
      'tests/derived_test.gd':
        'extends JudgedBaseSuite\n\n\nfunc test_own() -> void:\n\tassert_int(1).is_equal(1)\n',
      'tests/noisy_test.gd': [
        'extends GdUnitTestSuite',
        '',
        'const GDHARNESS_EXPECTED_ERRORS: Dictionary = {"test_meant": ["meant to say this"]}',
        'const GDHARNESS_EXPECTED_WARNINGS: Dictionary = {"test_meant": ["meant to warn"]}',
        '',
        '',
        'func test_meant() -> void:',
        '\tpush_error("meant to say this")',
        '\tpush_warning("meant to warn")',
        '\tassert_bool(true).is_true()',
        '',
        '',
        'func test_unmeant() -> void:',
        '\tpush_error("nobody declared this")',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
      'tests/warned_test.gd':
        'extends GdUnitTestSuite\n\n\nfunc test_warned() -> void:\n\tpush_warning("a warning nobody declared")\n\tassert_bool(true).is_true()\n',
      'tests/promised_test.gd': [
        'extends GdUnitTestSuite',
        '',
        'const GDHARNESS_EXPECTED_ERRORS: Dictionary = {"test_quiet": ["Could not parse broken.json"]}',
        'const GDHARNESS_EXPECTED_WARNINGS: Dictionary = {"test_quiet": ["the till is open"]}',
        '',
        '',
        'func test_quiet() -> void:',
        '\tassert_int(1).is_equal(1)',
        '',
      ].join('\n'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    await withStdioServer(
      async (call) => {
        const said = await call('project_test', { projectPath: project }, ENGINE_CALL_TIMEOUT_MS * 3);
        const answer = jsonOf(said, 'project_test');
        assert.equal(get(answer, 'passed'), false, said);
        assert.equal(get(answer, 'tests'), 7, `every suite under tests, where gdharness test looks: ${said}`);
        assert.equal(
          get(answer, 'notRun'),
          undefined,
          `the inherited case ran in the suite inheriting it: ${said}`,
        );
        assert.deepEqual(
          get(answer, 'undeclaredErrors'),
          [
            { suite: 'res://tests/noisy_test.gd', case: 'test_unmeant', text: 'nobody declared this' },
            {
              suite: 'res://tests/warned_test.gd',
              case: 'test_warned',
              text: 'a warning nobody declared',
              warning: true,
            },
          ],
          `the declared ones are the run going as written: ${said}`,
        );
        assert.deepEqual(
          get(answer, 'declaredNotPrinted'),
          [
            {
              suite: 'res://tests/promised_test.gd',
              case: 'test_quiet',
              text: 'Could not parse broken.json',
            },
            {
              suite: 'res://tests/promised_test.gd',
              case: 'test_quiet',
              text: 'the till is open',
              warning: true,
            },
          ],
          said,
        );
        assert.match(
          text(get(answer, 'verdict')),
          /one engine error no suite declared; one engine warning no suite declared; one declared error never printed; one declared warning never printed/,
        );
        assert.doesNotMatch(
          text(get(answer, 'verdict')),
          /^passed/,
          'not called passed beside what failed it',
        );
        assert.match(
          text(get(answer, 'note')),
          /list its text under "test_unmeant" in the suite's GDHARNESS_EXPECTED_ERRORS, once for each time it prints it, and a warning in its GDHARNESS_EXPECTED_WARNINGS\./,
          said,
        );
        // The declaration itself, since a caller of the tool never sees the documentation giving it.
        assert.ok(
          text(get(answer, 'note')).includes(
            ' A suite declaring none yet does it as const GDHARNESS_EXPECTED_ERRORS: Dictionary = {"test_unmeant":["nobody declared this"]}, keyed by case function, or by before and after for the suite\'s own hooks.',
          ),
          said,
        );
        assert.deepEqual(
          asArray(get(answer, 'suites')).map((suite) => [
            get(suite, 'path'),
            get(suite, 'tests'),
            get(suite, 'undeclaredErrors'),
            get(suite, 'declaredNotPrinted'),
          ]),
          [
            ['res://tests/noisy_test.gd', 2, 1, undefined],
            ['res://tests/promised_test.gd', 1, undefined, 2],
            ['res://tests/warned_test.gd', 1, 1, undefined],
          ],
          said,
        );
        assert.equal(get(answer, 'suitesPassed'), 2, said);
        assert.equal(
          get(answer, 'engineErrors'),
          1,
          `the declared error is not counted, and the warnings are no errors: ${said}`,
        );

        /** Past the most an answer names, a script error, gdUnit4's own setting, declarations never matched and overflows. */
        const declaredAndUndeclaredErrorsOfOtherShapes = async (): Promise<void> => {
          // One past the most an answer names, each its own text.
          writeTree(project, {
            'many/many_test.gd':
              'extends GdUnitTestSuite\n\n\nfunc test_says_a_lot() -> void:\n\tfor at: int in 21:\n\t\tpush_error("said %d" % at)\n\tassert_bool(true).is_true()\n',
          });
          const many = jsonOf(
            await call('project_test', { projectPath: project, path: 'many' }, ENGINE_CALL_TIMEOUT_MS * 3),
            'many',
          );
          assert.deepEqual(
            [asArray(get(many, 'undeclaredErrors')).length, get(many, 'undeclaredErrorsOmitted')],
            [20, 1],
            JSON.stringify(many),
          );
          assert.match(
            text(get(many, 'verdict')),
            /^21 engine errors no suite declared$/,
            JSON.stringify(many),
          );
          rmSync(join(project, 'many'), { recursive: true, force: true });

          // A script error the case erred on is that case's failure, and nothing a suite declares.
          writeTree(project, {
            'erred/erred_test.gd':
              'extends GdUnitTestSuite\n\n\nfunc test_null_call() -> void:\n\tvar kit: Object = null\n\tkit.call("add", 1, 2)\n\tassert_bool(true).is_true()\n',
          });
          const erred = jsonOf(
            await call('project_test', { projectPath: project, path: 'erred' }, ENGINE_CALL_TIMEOUT_MS * 3),
            'erred',
          );
          assert.deepEqual(
            asArray(get(erred, 'failed')).map((entry) => [get(entry, 'name'), get(entry, 'status')]),
            [['test_null_call', 'error']],
            JSON.stringify(erred),
          );
          assert.deepEqual(
            [get(erred, 'undeclaredErrors'), get(erred, 'errors')],
            [undefined, 1],
            `counted once, as the case's error: ${JSON.stringify(erred)}`,
          );
          assert.doesNotMatch(text(get(erred, 'verdict')), /no suite declared/, JSON.stringify(erred));
          rmSync(join(project, 'erred'), { recursive: true, force: true });

          // gdUnit4's own setting fails a case on what it prints, declared or not, unless an
          // assert_error took it.
          const settings = readFileSync(join(project, 'project.godot'), 'utf8');
          writeTree(project, {
            'project.godot': `${settings}\n[gdunit4]\n\nreport/godot/push_error=true\n`,
            'pushed/pushed_test.gd': [
              'extends GdUnitTestSuite',
              '',
              'const GDHARNESS_EXPECTED_ERRORS: Dictionary = {',
              '\t"test_bare": ["pushed bare"],',
              '\t"test_taken": ["pushed and taken"],',
              '}',
              'const GDHARNESS_EXPECTED_WARNINGS: Dictionary = {"test_warned": ["warned and taken"]}',
              '',
              '',
              'func test_bare() -> void:',
              '\tpush_error("pushed bare")',
              '',
              '',
              'func test_taken() -> void:',
              '\tassert_error(func() -> void: push_error("pushed and taken")).is_push_error("pushed and taken")',
              '',
              '',
              'func test_warned() -> void:',
              '\tassert_error(func() -> void: push_warning("warned and taken")).is_push_warning(',
              '\t\t"warned and taken"',
              '\t)',
              '',
            ].join('\n'),
          });
          const pushedSaid = await call(
            'project_test',
            { projectPath: project, path: 'pushed' },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          const pushed = jsonOf(pushedSaid, 'pushed');
          assert.deepEqual(
            [
              get(pushed, 'tests'),
              get(pushed, 'errors'),
              asArray(get(pushed, 'failed')).map((one) => get(one, 'name')),
              get(pushed, 'undeclaredErrors'),
            ],
            [3, 1, ['test_bare'], undefined],
            `gdUnit4 fails the bare one and passes the two an assert_error took: ${pushedSaid}`,
          );
          assert.match(
            text(get(pushed, 'note')),
            /The project turns on gdUnit4's report\/godot\/push_error, so gdUnit4 fails a case on every error and warning the engine prints while it runs, declared or not, which failed this case: res:\/\/pushed\/pushed_test\.gd > test_bare\. A case that prints one on purpose does it inside assert_error\(\.\.\.\)\.is_push_error\(\.\.\.\) or is_push_warning\(\.\.\.\), which gdUnit4 passes, and declares it for gdharness all the same\./,
            pushedSaid,
          );
          writeFileSync(join(project, 'project.godot'), settings);
          rmSync(join(project, 'pushed'), { recursive: true, force: true });

          // A declared text matches the whole error, so the start of one is never printed. Only the
          // case that declared it can have printed it instead: test_silent declares the same text
          // beside test_near printing the longer error, and test_far prints one that does not hold it.
          writeTree(project, {
            'near/near_test.gd': [
              'extends GdUnitTestSuite',
              '',
              'const GDHARNESS_EXPECTED_ERRORS: Dictionary = {',
              '\t"test_near": ["the amount was refused"],',
              '\t"test_silent": ["the amount was refused"],',
              '\t"test_far": ["never said at all"],',
              '}',
              '',
              '',
              'func test_near() -> void:',
              '\tpush_error("the amount was refused, got -1")',
              '\tassert_bool(true).is_true()',
              '',
              '',
              'func test_silent() -> void:',
              '\tassert_bool(true).is_true()',
              '',
              '',
              'func test_far() -> void:',
              '\tpush_error("the amount was refused, got -2")',
              '\tassert_bool(true).is_true()',
              '',
            ].join('\n'),
          });
          const near = jsonOf(
            await call('project_test', { projectPath: project, path: 'near' }, ENGINE_CALL_TIMEOUT_MS * 3),
            'near',
          );
          assert.deepEqual(
            Object.fromEntries(
              asArray(get(near, 'declaredNotPrinted')).map((missing) => [
                text(get(missing, 'case')),
                get(missing, 'printedInstead'),
              ]),
            ),
            { test_far: undefined, test_near: 'the amount was refused, got -1', test_silent: undefined },
            JSON.stringify(near),
          );
          rmSync(join(project, 'near'), { recursive: true, force: true });

          // Godot writes an error raised while it prints another straight to stderr, past the log
          // file the run is read from. gdUnit4's loggers raise two as the engine exits after a stack
          // overflow, and they were counted under engineErrors and judged nowhere.
          writeTree(project, {
            'deep/deep_test.gd': [
              'extends GdUnitTestSuite',
              '',
              '',
              'func deeper(n: int) -> int:',
              '\treturn deeper(n + 1) if n < 100000 else n',
              '',
              '',
              'func test_recurses() -> void:',
              '\tassert_int(deeper(0)).is_greater(0)',
              '',
            ].join('\n'),
          });
          const deep = jsonOf(
            await call('project_test', { projectPath: project, path: 'deep' }, ENGINE_CALL_TIMEOUT_MS * 3),
            'deep',
          );
          const undeclared = asArray(get(deep, 'undeclaredErrors'));
          assert.equal(
            undeclared.reduce((sum: number, error) => sum + asNumber(get(error, 'times') ?? 1), 0),
            get(deep, 'engineErrors'),
            `every error the run printed is judged: ${JSON.stringify(deep)}`,
          );
          assert.ok(
            undeclared.some(
              (error) =>
                get(error, 'suite') === undefined && text(get(error, 'text')).startsWith('Stack overflow'),
            ),
            `the overflows printed past the log file belong to no suite: ${JSON.stringify(deep)}`,
          );
          rmSync(join(project, 'deep'), { recursive: true, force: true });
        };
        /** A suite standing a scene up through the scene runner is given a window, and one declaring false runs headless alone. */
        const windowedSuites = async (): Promise<void> => {
          // A suite standing a scene up through the scene runner and declaring nothing is given a
          // window, as gdharness test gives it one, and one declaring false beside it runs in a second
          // engine without it, and asserts the display server there is the headless one.
          writeTree(project, {
            'win/stood.tscn': '[gd_scene format=3]\n\n[node name="Stood" type="Control"]\n',
            'win/shown_test.gd': [
              'extends GdUnitTestSuite',
              '',
              '',
              'func test_shown() -> void:',
              '\tvar runner: GdUnitSceneRunner = scene_runner("res://win/stood.tscn")',
              '\tassert_object(runner.scene()).is_not_null()',
              '\tassert_str(DisplayServer.get_name()).is_not_equal("headless")',
              '\tassert_str(AudioServer.get_driver_name()).is_equal("Dummy")',
              '',
            ].join('\n'),
            'win/quiet_test.gd':
              'extends GdUnitTestSuite\n\nconst GDHARNESS_NEEDS_WINDOW: bool = false\n\n\nfunc test_quiet() -> void:\n\tassert_str(DisplayServer.get_name()).is_equal("headless")\n',
          });
          const noDisplay = resolveHeadless(undefined, {
            platform: process.platform,
            variables: process.env,
          });
          const windowRefused = windowedRunRefused();
          if (windowRefused === null || noDisplay) {
            const shown = jsonOf(
              await call('project_test', { projectPath: project, path: 'win' }, ENGINE_CALL_TIMEOUT_MS * 3),
              'win',
            );
            const why =
              'A suite needs one when it declares GDHARNESS_NEEDS_WINDOW or GDHARNESS_ACCESSIBILITY as true. It needs one too when it calls scene_runner and declares nothing. One that uses the scene runner only to stand a scene up declares GDHARNESS_NEEDS_WINDOW false and runs headless.';
            if (noDisplay) {
              // Headless, where the case asserting a window fails, and the answer says why.
              assert.deepEqual(
                [get(shown, 'passed'), get(shown, 'tests'), get(shown, 'windowed'), get(shown, 'windowNote')],
                [
                  false,
                  2,
                  false,
                  `res://win/shown_test.gd needs a window, as gdharness test reads it. This machine has no display, so the run was headless. Input events went nowhere. ${why} Run under xvfb-run to give it a display.`,
                ],
                JSON.stringify(shown),
              );
            } else {
              assert.deepEqual(
                [get(shown, 'passed'), get(shown, 'tests'), get(shown, 'windowed'), get(shown, 'windowNote')],
                [
                  true,
                  2,
                  true,
                  `res://win/shown_test.gd needs a window, as gdharness test reads it, so the run had one. The engine ran without --headless, at the size project.godot gives its viewport, with no sound.${process.platform === 'win32' ? ' Its window sat on a desktop of its own, so it neither showed nor took the keyboard.' : ''} ${why}`,
                ],
                JSON.stringify(shown),
              );
              assert.equal(
                get(shown, 'engines'),
                2,
                `the two kinds ran in two engines: ${JSON.stringify(shown)}`,
              );
              const theTreeIsBuiltForAnAccessibilitySuite = async (): Promise<void> => {
                // A suite asking for the accessibility tree gets a window with the tree on, and its case
                // sees the element the tree made for a Control. A window alone starts the engine without
                // the flag. Only Linux shows that the flag is what builds the tree, since a GitHub
                // Windows runner built it for a window alone.
                writeTree(project, {
                  'tree/tree_test.gd': accessibilityTreeSuite('GDHARNESS_ACCESSIBILITY'),
                  'bare/bare_test.gd': accessibilityTreeSuite('GDHARNESS_NEEDS_WINDOW'),
                });
                const tree = jsonOf(
                  await call(
                    'project_test',
                    { projectPath: project, path: 'tree' },
                    ENGINE_CALL_TIMEOUT_MS * 3,
                  ),
                  'tree',
                );
                assert.deepEqual(
                  [get(tree, 'passed'), get(tree, 'tests'), get(tree, 'windowed')],
                  [true, 1, true],
                  JSON.stringify(tree),
                );
                assert.ok(
                  text(get(tree, 'windowNote')).includes(
                    ' The engine also ran with --accessibility always, since res://tree/tree_test.gd declares GDHARNESS_ACCESSIBILITY.',
                  ),
                  JSON.stringify(tree),
                );
                const bare = jsonOf(
                  await call(
                    'project_test',
                    { projectPath: project, path: 'bare' },
                    ENGINE_CALL_TIMEOUT_MS * 3,
                  ),
                  'bare',
                );
                assert.equal(get(bare, 'windowed'), true, JSON.stringify(bare));
                assert.doesNotMatch(text(get(bare, 'windowNote')), /--accessibility/, JSON.stringify(bare));
                if (process.platform === 'linux') {
                  assert.equal(
                    get(bare, 'passed'),
                    false,
                    `a window alone builds no tree: ${JSON.stringify(bare)}`,
                  );
                }
                rmSync(join(project, 'tree'), { recursive: true, force: true });
                rmSync(join(project, 'bare'), { recursive: true, force: true });
                if (process.platform === 'win32') {
                  // Its controls are sent their updates too, since the run asks for the tree.
                  writeTree(project, { 'updates/updates_test.gd': accessibilityUpdatesSuite() });
                  const updates = jsonOf(
                    await call(
                      'project_test',
                      { projectPath: project, path: 'updates' },
                      ENGINE_CALL_TIMEOUT_MS * 3,
                    ),
                    'updates',
                  );
                  assert.deepEqual(
                    [get(updates, 'passed'), get(updates, 'tests')],
                    [true, 1],
                    JSON.stringify(updates),
                  );
                  rmSync(join(project, 'updates'), { recursive: true, force: true });
                }
              };
              await theTreeIsBuiltForAnAccessibilitySuite();
            }
          } else {
            console.log(`project_test windowed case skipped: ${windowRefused}`);
          }
          // Alone, the suite declaring false runs headless, and the answer speaks of no window.
          const quiet = jsonOf(
            await call(
              'project_test',
              { projectPath: project, path: 'win/quiet_test.gd' },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
            'quiet',
          );
          assert.equal(get(quiet, 'engines'), undefined, 'a set of one kind is one engine, with no count');
          assert.deepEqual(
            [get(quiet, 'passed'), get(quiet, 'tests'), get(quiet, 'windowed'), get(quiet, 'windowNote')],
            [true, 1, undefined, undefined],
            JSON.stringify(quiet),
          );
          // Left out by ignore, the suite needing a window gives the run none.
          const ignoring = jsonOf(
            await call(
              'project_test',
              { projectPath: project, path: 'win', ignore: ['shown_test'] },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
            'ignoring',
          );
          assert.deepEqual(
            [get(ignoring, 'passed'), get(ignoring, 'tests'), get(ignoring, 'windowed')],
            [true, 1, undefined],
            JSON.stringify(ignoring),
          );
          // The same when only the cases of that suite are left out: one headless engine, no window,
          // and the suite saying it runs headless sees the headless display server.
          const casesIgnored = jsonOf(
            await call(
              'project_test',
              { projectPath: project, path: 'win', ignore: ['shown_test:test_shown'] },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
            'casesIgnored',
          );
          assert.deepEqual(
            [
              get(casesIgnored, 'passed'),
              get(casesIgnored, 'tests'),
              get(casesIgnored, 'windowed'),
              get(casesIgnored, 'engines'),
            ],
            [true, 1, undefined, undefined],
            JSON.stringify(casesIgnored),
          );
          rmSync(join(project, 'win'), { recursive: true, force: true });
        };
        /** Each undeclared error and warning fails a run on its own. */
        const eachOnItsOwn = async (): Promise<void> => {
          // Each on its own, since either fails the run and the run above holds both.
          for (const [path, verdict] of [
            ['tests/noisy_test.gd', 'one engine error no suite declared'],
            ['tests/warned_test.gd', 'one engine warning no suite declared'],
            [
              'tests/promised_test.gd',
              'one declared error never printed; one declared warning never printed',
            ],
          ] as const) {
            const alone = await call(
              'project_test',
              { projectPath: project, path },
              ENGINE_CALL_TIMEOUT_MS * 3,
            );
            assert.deepEqual(
              [get(jsonOf(alone, path), 'passed'), get(jsonOf(alone, path), 'verdict')],
              [false, verdict],
              alone,
            );
            if (path === 'tests/warned_test.gd') {
              assert.match(
                text(get(jsonOf(alone, path), 'note')),
                /list its text under "test_warned" in the suite's GDHARNESS_EXPECTED_WARNINGS, once for each time it prints it\./,
                `a warning alone is told where warnings are declared: ${alone}`,
              );
              assert.ok(
                text(get(jsonOf(alone, path), 'note')).includes(
                  'does it as const GDHARNESS_EXPECTED_WARNINGS: Dictionary = {"test_warned":["a warning nobody declared"]},',
                ),
                `and how: ${alone}`,
              );
            }
          }
        };
        await declaredAndUndeclaredErrorsOfOtherShapes();
        await windowedSuites();
        await eachOnItsOwn();
      },
      { GODOT_PATH: godotPath },
    );
  } finally {
    sweep(project);
  }
}

/** SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX and SEM_NOOPENFILEERRORBOX. */
const FAIL_CRITICAL = 0x1;

const NO_FAULT_BOX = 0x2;

const NO_OPEN_FILE_BOX = 0x8000;

/**
 * Reads any process's Windows error mode from outside it, as GetErrorMode would answer inside it.
 * The kernel keeps SEM_FAILCRITICALERRORS inverted in what it answers for the process, which
 * GetErrorMode undoes; [method own] reads this process both ways so a reading that got it wrong
 * shows.
 */
async function errorModes(): Promise<{
  of: (pid: number) => number | null;
  own: () => number;
  set: (mode: number) => void;
  close: () => void;
}> {
  const { dlopen, FFIType, ptr } = await import('bun:ffi');
  const kernel32 = dlopen('kernel32.dll', {
    GetErrorMode: { args: [], returns: FFIType.u32 },
    SetErrorMode: { args: [FFIType.u32], returns: FFIType.u32 },
    OpenProcess: { args: [FFIType.u32, FFIType.bool, FFIType.u32], returns: FFIType.ptr },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.bool },
  });
  const ntdll = dlopen('ntdll.dll', {
    NtQueryInformationProcess: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr],
      returns: FFIType.i32,
    },
  });
  const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const PROCESS_DEFAULT_HARD_ERROR_MODE = 12;
  return {
    of: (pid) => {
      const handle = kernel32.symbols.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
      if (handle === null) {
        return null;
      }
      try {
        const read = new Uint32Array(1);
        const status = ntdll.symbols.NtQueryInformationProcess(
          handle,
          PROCESS_DEFAULT_HARD_ERROR_MODE,
          ptr(read),
          4,
          null,
        );
        return status === 0 ? (read[0] ?? 0) ^ FAIL_CRITICAL : null;
      } finally {
        kernel32.symbols.CloseHandle(handle);
      }
    },
    own: () => kernel32.symbols.GetErrorMode(),
    set: (mode) => {
      kernel32.symbols.SetErrorMode(mode);
    },
    close: () => {
      kernel32.close();
      ntdll.close();
    },
  };
}

/**
 * Every engine gdharness starts on Windows can have its crash reported, under Bun and under Node.
 *
 * Node and Bun both set SEM_NOGPFAULTERRORBOX in themselves as they start, and every process
 * inherits its parent's error mode, so each engine they started had it too. With that bit set
 * Windows Error Reporting never runs when the process crashes: an engine that died of an access
 * violation left no dump on a machine set to write one, and no Application Error event. The other
 * two bits must stay, or a missing drive or file opens a box nobody will answer. Read from outside
 * the engine, since what an engine starts to report it would be a Node or a Bun setting it again.
 */
export async function testAnEngineGdharnessStartsCanHaveItsCrashReported(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('error mode regression skipped (the error mode is Windows only)');
    return;
  }
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('error mode regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const modes = await errorModes();
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-error-mode-'));
  const project = join(scratch, 'project');
  const runtime = join(scratch, 'runtime');
  const started = new MetProcesses();
  const children: ChildProcess[] = [];
  const before = modes.own();
  try {
    // As a Claude Code session hands it to the server, which the server then has to undo.
    modes.set(before | NO_FAULT_BOX | FAIL_CRITICAL | NO_OPEN_FILE_BOX);
    assert.equal(modes.of(process.pid), modes.own(), 'the reading from outside agrees with GetErrorMode');
    assert.equal(
      (modes.of(process.pid) ?? 0) & NO_FAULT_BOX,
      NO_FAULT_BOX,
      'and sees the bit where it is set',
    );
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="ErrorMode"\n',
      'wait.gd': [
        'extends SceneTree',
        '',
        '',
        'func _initialize() -> void:',
        '\tvar at := OS.get_environment("GDHARNESS_ERROR_MODE_READY")',
        '\tvar ready := FileAccess.open(at + ".part", FileAccess.WRITE)',
        '\tready.store_string(str(OS.get_process_id()))',
        '\tready.close()',
        '\tvar _moved := DirAccess.rename_absolute(at + ".part", at)',
        '\tcreate_timer(60.0).timeout.connect(quit)',
        '',
      ].join('\n'),
      'tests/read_test.gd': [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_waits_to_be_read() -> void:',
        '\tvar at := OS.get_environment("GDHARNESS_ERROR_MODE_READY")',
        '\tvar ready := FileAccess.open(at + ".part", FileAccess.WRITE)',
        '\tready.store_string(str(OS.get_process_id()))',
        '\tready.close()',
        '\tvar _moved := DirAccess.rename_absolute(at + ".part", at)',
        '\tvar read := OS.get_environment("GDHARNESS_ERROR_MODE_READ")',
        '\tvar until := Time.get_ticks_msec() + 60000',
        '\twhile not FileAccess.file_exists(read) and Time.get_ticks_msec() < until:',
        '\t\tawait get_tree().create_timer(0.1).timeout',
        '\tassert_bool(FileAccess.file_exists(read)).is_true()',
        '',
      ].join('\n'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(runtime, 'runs'), { recursive: true });
    // Both scripts rename the file into place: the wait is for the file, which exists before its pid.
    const readyPid = async (ready: string, what: string): Promise<number> => {
      for (let waited = 0; waited < 4 * ENGINE_CALL_TIMEOUT_MS && !existsSync(ready); waited += 100) {
        await delay(100);
      }
      const pid = existsSync(ready) ? Number(readFileSync(ready, 'utf8').trim()) : 0;
      assert.ok(pid > 0, `${what}: the engine started and said its pid`);
      await started.meet(pid);
      return pid;
    };
    const assertReportable = (pid: number, what: string): void => {
      const mode = modes.of(pid);
      assert.ok(mode !== null, `${what}: the platform answers for pid ${String(pid)}`);
      assert.equal(mode & NO_FAULT_BOX, 0, `${what}: a crash is reported (mode 0x${mode.toString(16)})`);
      assert.equal(
        mode & (FAIL_CRITICAL | NO_OPEN_FILE_BOX),
        FAIL_CRITICAL | NO_OPEN_FILE_BOX,
        `${what}: and no box can open (mode 0x${mode.toString(16)})`,
      );
    };
    // Every Windows start goes through the desktop helper, which sets the error mode itself, so a kept
    // run under either runtime is the helper's child.
    const assertStartedBy = async (pid: number, parent: RegExp, what: string): Promise<void> => {
      const tree = await processTree();
      const parentPid = tree?.get(pid)?.parent;
      const command = parentPid === undefined ? undefined : tree?.get(parentPid)?.command;
      assert.match(
        command ?? '',
        parent,
        `${what}: started by ${String(parentPid)} ${command ?? '(not listed)'}`,
      );
    };

    const fixture: CrashReportFixture = {
      scratch,
      project,
      runtime,
      godotPath,
      started,
      children,
      readyPid,
      assertReportable,
      assertStartedBy,
    };
    for (const [runtimeName, interpreter] of [
      ['Bun', process.execPath],
      ['Node', 'node'],
    ] as const) {
      await checksAnEngineLaunchedWithAndWithoutAKeeper(fixture, runtimeName, interpreter);
      await checksTheEngineOfATestRun(fixture, runtimeName, interpreter);
    }
  } finally {
    modes.set(before);
    modes.close();
    await started.end();
    for (const child of children) {
      child.kill();
    }
    sweep(scratch);
  }
}

/** What the crash-report checks share: the project, the engine and how to read and check a started one. */
interface CrashReportFixture {
  scratch: string;
  project: string;
  runtime: string;
  godotPath: string;
  started: MetProcesses;
  children: ChildProcess[];
  readyPid: (ready: string, what: string) => Promise<number>;
  assertReportable: (pid: number, what: string) => void;
  assertStartedBy: (pid: number, parent: RegExp, what: string) => Promise<void>;
}

/** An engine launched with its keeper holding the run, and one launched with nothing holding it. */
async function checksAnEngineLaunchedWithAndWithoutAKeeper(
  fixture: CrashReportFixture,
  runtimeName: string,
  interpreter: string,
): Promise<void> {
  const { scratch, project, runtime, godotPath, started, readyPid, assertReportable, assertStartedBy } =
    fixture;
  const launchOne = async (kept: boolean): Promise<void> => {
    const what = `${runtimeName}, ${kept ? 'a run its keeper holds' : 'a launch nothing holds'}`;
    const ready = join(scratch, `ready-${runtimeName}-${String(kept)}`);
    const answer = join(scratch, `launched-${runtimeName}-${String(kept)}.json`);
    const launcher = join(scratch, `launch-${runtimeName}-${String(kept)}.mjs`);
    const spec = {
      command: godotPath,
      args: ['--headless', '--path', project, '-s', 'res://wait.gd'],
      env: { ...process.env, GDHARNESS_ERROR_MODE_READY: ready },
      ...(kept
        ? {
            run: {
              transcript: join(runtime, 'runs', `${runtimeName}.log`),
              startedAt: Date.now(),
              projectPath: project,
              debugged: false,
            },
          }
        : {}),
    };
    writeFileSync(
      launcher,
      [
        `import { writeFileSync } from 'node:fs';`,
        `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
        `const launched = await launchOutsideTheTree(${JSON.stringify(spec)}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
        `writeFileSync(${JSON.stringify(answer)}, JSON.stringify(launched));`,
      ].join('\n'),
    );
    const ran = spawnSyncHidden(interpreter, [launcher], {
      encoding: 'utf8',
      timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      env: { ...process.env, GDHARNESS_RUNTIME_DIR: runtime },
    });
    const said: unknown = existsSync(answer) ? JSON.parse(readFileSync(answer, 'utf8')) : null;
    const pid = get(said, 'pid');
    assert.ok(
      typeof pid === 'number',
      `${what}: launched ${JSON.stringify(said)} ${ran.stdout} ${ran.stderr}`,
    );
    await started.meet(pid);
    assert.equal(await readyPid(ready, what), pid, `${what}: the engine is the process launched`);
    assertReportable(pid, what);
    if (kept) {
      await assertStartedBy(pid, /gdharness-desktop-[0-9a-f]{16}\.exe/i, what);
    }
  };
  for (const kept of [true, false]) {
    await launchOne(kept);
  }
}

/** A gdharness test run starts its engine on the hidden desktop, where a crash is still reported. */
async function checksTheEngineOfATestRun(
  fixture: CrashReportFixture,
  runtimeName: string,
  interpreter: string,
): Promise<void> {
  const { scratch, project, godotPath, children, readyPid, assertReportable, assertStartedBy } = fixture;
  const what = `${runtimeName}, gdharness test`;
  const ready = join(scratch, `ready-test-${runtimeName}`);
  const read = join(scratch, `read-test-${runtimeName}`);
  let printed = '';
  const run = spawnHidden(
    interpreter,
    [
      'build/cli.js',
      'test',
      project,
      '--slots',
      join(scratch, 'slots'),
      '--silence',
      '120',
      ...(runtimeName === 'Bun' ? ['--import'] : []),
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GODOT_PATH: godotPath,
        GDHARNESS_ERROR_MODE_READY: ready,
        GDHARNESS_ERROR_MODE_READ: read,
      },
    },
  );
  children.push(run);
  run.stdout.on('data', (chunk: Buffer) => {
    printed += chunk.toString();
  });
  run.stderr.on('data', (chunk: Buffer) => {
    printed += chunk.toString();
  });
  const exited = exitOf(run);
  const pid = await readyPid(ready, what);
  assertReportable(pid, what);
  // Every engine of a test run is on the hidden desktop, so it goes through the helper under
  // either runtime, which is what makes its error mode the helper's to set.
  await assertStartedBy(pid, /gdharness-desktop-[0-9a-f]{16}\.exe/i, what);
  writeFileSync(read, '');
  const { code } = await exited;
  assert.equal(code, 0, `${what}: the suite was let go and passed: ${printed}`);
}

/**
 * A run whose every case raises the same errors over and over answers a size a client can take.
 *
 * Issue #1142: nineteen suites on a project whose core had stopped compiling answered 18 MB on one
 * line, one case carrying 2,062 near-identical reports, and Claude Code closed the connection on it.
 * Failing assertions rather than the issue's runtime errors, because gdUnit4 ends a case at the
 * first runtime error in its own body and goes on past a failed assertion: the loop makes 2,000
 * identical reports, and the hundred and twenty cases beside it, each failing on twenty long lines
 * of its own, are more than the budget for `failed` holds once folded.
 */
export async function testARunawayTestRunAnswersASizeTheClientTakes(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('runaway test run regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-test-runaway-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Runaway"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'runaway'));
    writeFileSync(
      join(projectDir, 'runaway', 'loop_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_loop() -> void:',
        '\tfor _pass: int in 2000:',
        '\t\tassert_int(1).is_equal(2)',
        '',
      ].join('\n'),
    );
    const cases = Array.from({ length: 120 }, (_, index) =>
      [
        '',
        '',
        `func test_many_${index}() -> void:`,
        ...Array.from(
          { length: 20 },
          (_unused, line) => `\tassert_str("${`case ${index} line ${line} `.repeat(30)}").is_equal("other")`,
        ),
      ].join('\n'),
    );
    writeFileSync(
      join(projectDir, 'runaway', 'many_test.gd'),
      `extends GdUnitTestSuite\n${cases.join('\n')}\n`,
    );
    await withStdioServer(async (_call, request) => {
      const response = await request(
        'tools/call',
        { name: 'project_test', arguments: { projectPath: projectDir, path: 'res://runaway' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const sent = JSON.stringify(response).length;
      const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
      const answer: unknown = JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}');
      const failed = asArray(get(answer, 'failed'));
      const said = `${sent} characters: ${JSON.stringify(answer).slice(0, 2_000)}`;
      assert.equal(get(answer, 'answerTooLarge'), undefined, `the run bounds its own answer: ${said}`);
      assert.equal(failed.length, 121, `every failing case is named: ${said}`);

      const loop = failed.find((entry) => get(entry, 'name') === 'test_loop');
      const listed = get(loop, 'reports');
      const reports = Array.isArray(listed) ? listed : [];
      assert.deepEqual(
        [reports.length, get(reports[0], 'times'), get(loop, 'reportCount')],
        [1, 2000, 2000],
        `the loop's one error is answered once, with how many times: ${JSON.stringify(loop).slice(0, 2_000)}`,
      );

      const briefed = asNumber(get(answer, 'failedWithoutDetail'), said);
      assert.ok(briefed > 0 && briefed < 121, said);
      const withoutDetail = failed.filter(
        (entry) => get(entry, 'detail') === null && get(entry, 'reports') === undefined,
      );
      assert.equal(withoutDetail.length, briefed, `the cases past the budget are named alone: ${said}`);
      assert.match(
        text(get(answer, 'note')),
        new RegExp(`${briefed} of the 121 failing cases, those with the largest reports, are named`),
        said,
      );
      assert.ok(sent < 2_000_000, `the answer is well inside what the client takes: ${sent} characters`);
    });
  } finally {
    sweep(projectDir);
  }
}

/**
 * A run whose cases all passed beside a stack overflow is not called passed.
 *
 * gdUnit4 fails a case on a script error through a logger written in GDScript, and a stack
 * overflow is raised at the deepest call the engine allows, where that logger cannot be called. So
 * a case whose assertion accepted what the overflowed call returned passed, gdUnit4 exited 0, and
 * the answer said passed beside two thousand engine errors. Three runs:
 * - the overflow
 * - a suite whose only errors are its own (an expected runtime error and a deliberate push_error),
 *   which must still pass
 * - the overflow again with the project's gdUnit4 setting for script errors turned off.
 */
export async function testAStackOverflowIsNotAPass(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('stack overflow regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-overflow-'));
  const settings =
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="OverflowRun"\n';
  try {
    writeFileSync(join(projectDir, 'project.godot'), settings);
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'overflow'));
    writeFileSync(
      join(projectDir, 'overflow', 'overflow_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func ping(n: int) -> int:',
        '\treturn pong(n + 1)',
        '',
        '',
        'func pong(n: int) -> int:',
        '\treturn ping(n + 1)',
        '',
        '',
        'func test_runs_away() -> void:',
        '\tvar got: Variant = ping(0)',
        '\tassert_bool(got == null or got is int).is_true()',
        '',
      ].join('\n'),
    );
    mkdirSync(join(projectDir, 'asked'));
    writeFileSync(
      join(projectDir, 'asked', 'asked_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        // Declared as a gate requires, so the run passes on what is under test here: neither error
        // is an uncaught one.
        'const GDHARNESS_EXPECTED_ERRORS: Dictionary = {',
        '\t"test_expects_a_runtime_error": ["Out of bounds get index \'3\' (on base: \'Array\')"],',
        '\t"test_pushes_an_error": ["an error this case means to print"],',
        '}',
        '',
        '',
        'func test_expects_a_runtime_error() -> void:',
        '\tawait assert_error(func() -> void:',
        '\t\tvar items: Array = []',
        '\t\tprint(items[3])',
        '\t).is_runtime_error(any_string())',
        '',
        '',
        'func test_pushes_an_error() -> void:',
        '\tpush_error("an error this case means to print")',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
    );
    await withStdioServer(async (_call, request) => {
      const run = async (path: string): Promise<unknown> => {
        const response = await request(
          'tools/call',
          { name: 'project_test', arguments: { projectPath: projectDir, path } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        return JSON.parse(blocks.find((block) => block.trimStart().startsWith('{')) ?? '{}') as unknown;
      };

      const overflow = await run('res://overflow');
      const shown = JSON.stringify(overflow).slice(0, 4000);
      assert.equal(get(overflow, 'tests'), 1, shown);
      assert.equal(get(overflow, 'failures'), 0, `gdUnit4 failed nothing: ${shown}`);
      assert.equal(get(overflow, 'exitCode'), 0, `and exited 0: ${shown}`);
      assert.equal(get(overflow, 'passed'), false, `a stack overflow is not a pass: ${shown}`);
      assert.match(
        String(get(overflow, 'verdict')),
        /^(one script error|\d+ script errors) that failed no case; \d+ engine errors no suite declared$/,
        shown,
      );
      // The engine's underflow after each frame, which no suite declared: once, counted, and not
      // the overflow a second time, which uncaughtScriptErrors already names.
      assert.deepEqual(
        asArray(get(overflow, 'undeclaredErrors')).map((entry) => [
          get(entry, 'text'),
          Number(get(entry, 'times')) > 100,
        ]),
        [['Stack underflow! (Engine Bug)', true]],
        shown,
      );
      const uncaught = asArray(get(overflow, 'uncaughtScriptErrors'));
      assert.ok(uncaught.length > 0, shown);
      for (const entry of uncaught) {
        assert.equal(
          get(entry, 'text'),
          'Stack overflow. Check for infinite recursion in your script.',
          shown,
        );
      }
      assert.match(String(get(overflow, 'note')), /no case failed on, the first "Stack overflow\./, shown);

      // One entry per distinct message, each counted, and the count of errors is still of every one.
      const entries = asArray(get(overflow, 'engineEntries'));
      const underflows = entries.filter((entry) => get(entry, 'text') === 'Stack underflow! (Engine Bug)');
      assert.equal(underflows.length, 1, `the underflows fold into one entry: ${shown}`);
      assert.ok(Number(get(underflows[0], 'times')) > 100, `counted: ${shown}`);
      assert.ok(entries.length < 10, `a handful of distinct entries rather than hundreds: ${shown}`);
      assert.equal(get(overflow, 'engineEntriesOmitted'), undefined, shown);
      const printedErrors = entries
        .filter((entry) => get(entry, 'severity') === 'error')
        .reduce((sum: number, entry) => sum + Number(get(entry, 'times') ?? 1), 0);
      assert.equal(get(overflow, 'engineErrors'), printedErrors, `every error is counted once: ${shown}`);

      // Two functions calling each other give a backtrace of one two-frame cycle a thousand frames
      // deep, and the answer once carried it whole, twice: once here and once under engineEntries.
      const cycled = uncaught.find((entry) =>
        asArray(get(entry, 'detail')).some((line) => /these 2 frames, \d+ times over:$/.test(String(line))),
      );
      assert.ok(cycled !== undefined, `the cycle is written once with how many times: ${shown}`);
      for (const entry of uncaught) {
        const twin = entries.find((one) => get(one, 'index') === get(entry, 'index'));
        assert.deepEqual(
          [get(twin, 'detailUnder'), get(twin, 'detail')],
          ['uncaughtScriptErrors', undefined],
          `an uncaught error is named under engineEntries without its detail again: ${shown}`,
        );
      }
      assert.ok(
        JSON.stringify(overflow).length < 20_000,
        `small enough to be read inline: ${JSON.stringify(overflow).length}`,
      );

      const asked = await run('res://asked');
      const askedShown = JSON.stringify(asked).slice(0, 4000);
      assert.equal(get(asked, 'tests'), 2, askedShown);
      assert.equal(get(asked, 'passed'), true, `errors a test asked for are not uncaught: ${askedShown}`);
      assert.equal(get(asked, 'verdict'), 'passed', askedShown);
      assert.equal(get(asked, 'uncaughtScriptErrors'), undefined, askedShown);
      assert.equal(get(asked, 'engineErrors'), 0, `both were declared: ${askedShown}`);
      assert.ok(
        asArray(get(asked, 'engineEntries')).filter((entry) => get(entry, 'severity') === 'error').length >=
          2,
        `and the engine printed both of them: ${askedShown}`,
      );

      writeFileSync(
        join(projectDir, 'project.godot'),
        `${settings}\n[gdunit4]\n\nreport/godot/script_error=false\n`,
      );
      const allowed = await run('res://overflow');
      const allowedShown = JSON.stringify(allowed).slice(0, 4000);
      // gdUnit4's setting is a run-wide allow, which a gate has none of: it decides what gdUnit4
      // fails a case on, and the errors still fail the run undeclared, as gdharness test fails it.
      assert.equal(get(allowed, 'uncaughtScriptErrors'), undefined, allowedShown);
      assert.deepEqual(
        [
          get(allowed, 'passed'),
          asArray(get(allowed, 'undeclaredErrors')).some(
            (entry) => get(entry, 'text') === 'Stack overflow. Check for infinite recursion in your script.',
          ),
        ],
        [false, true],
        `the overflow is an engine error no suite declared: ${allowedShown}`,
      );
    });
  } finally {
    sweep(projectDir);
  }
}

/**
 * project_test against a real gdUnit4: a suite with a pass, a failure and a skip, read back as
 * cases rather than a console. The failing case has to be named with what the assertion said,
 * a project without the runner has to be refused, and nothing of the run may be left behind.
 */
export async function testGdUnitRunner(): Promise<void> {
  // The trimmed backtrace's last line, rendered for one frame and for several, since a real run
  // below leaves the runner's usual twenty and never one.
  const pushed = (detail: string[]): LogEntry => ({
    index: 0,
    severity: 'error',
    source: 'stderr',
    text: 'minded',
    detail,
  });
  assert.deepEqual(
    aboveTheRunner(pushed(['[0] test (res://test/a_test.gd:4)', '[1] run (res://addons/gdUnit4/src/x.gd:9)']))
      .detail,
    ['[0] test (res://test/a_test.gd:4)', '[and one frame inside addons/gdUnit4/]'],
  );
  assert.deepEqual(
    aboveTheRunner(
      pushed([
        '[0] test (res://test/a_test.gd:4)',
        '[1] run (res://addons/gdUnit4/src/x.gd:9)',
        '[2] stage (res://addons/gdUnit4/src/y.gd:2)',
      ]),
    ).detail,
    ['[0] test (res://test/a_test.gd:4)', '[and 2 frames inside addons/gdUnit4/]'],
  );
  assert.deepEqual(
    aboveTheRunner(pushed(['[0] test (res://test/a_test.gd:4)'])).detail,
    ['[0] test (res://test/a_test.gd:4)'],
    'a backtrace with no runner in it is left whole',
  );

  // The rebuild's answer as a test run gives it, on the branches a first run does not reach: a
  // changed list, addons with nothing but their own classes, and a rebuild naming no addon at all.
  const listed = new Map([
    ['Ledger', 'res://scripts/ledger.gd'],
    ['GdUnitRunner', 'res://addons/gdUnit4/src/runner.gd'],
    ['HarnessNote', 'res://addons/gdharness_editor/note.gd'],
    ['GdUnitMock', 'res://addons/gdUnit4/src/mock.gd'],
  ]);
  assert.deepEqual(
    withAddonClassesCounted(
      {
        added: ['GdUnitRunner', 'GdUnitMock', 'HarnessNote'],
        changed: ['Ledger', 'GdUnitMock'],
        removed: ['Gone'],
      },
      listed,
    ),
    {
      added: [],
      addedInAddons: { gdUnit4: 2, gdharness_editor: 1 },
      changed: ['Ledger'],
      changedInAddons: { gdUnit4: 1 },
      removed: ['Gone'],
    },
  );
  const ownOnly = { added: ['Ledger'], changed: [], classes: 4 };
  assert.deepEqual(
    withAddonClassesCounted(ownOnly, listed),
    ownOnly,
    'a rebuild naming no addon is left as it was',
  );

  // The sentence for a run stopped at discovery, on the branches the real run below does not
  // reach: one script with one error, and one script holding two.
  const fault = (line: number, message: string): { path: string; line: number; message: string } => ({
    path: 'res://test/a_test.gd',
    line,
    message,
  });
  assert.equal(
    scriptErrorsNote([fault(5, 'Parse Error: one.')]),
    'No tests ran: gdUnit4 could not load one script while looking for suites, and it runs no suite at all when one fails to load. res://test/a_test.gd:5 Parse Error: one.',
  );
  assert.match(
    scriptErrorsNote([fault(5, 'Parse Error: one'), fault(9, 'Parse Error: two')]),
    /could not load one script .* res:\/\/test\/a_test\.gd:5 Parse Error: one\. One more error in that script is under scriptErrors\.$/,
  );
  assert.match(
    scriptErrorsNote([
      fault(5, 'Parse Error: one.'),
      { path: 'res://test/b_test.gd', line: 2, message: 'Parse Error: two' },
      fault(9, 'Parse Error: three'),
      fault(12, 'Parse Error: four'),
    ]),
    /could not load 2 scripts .* res:\/\/test\/a_test\.gd:5 Parse Error: one\. res:\/\/test\/b_test\.gd:2 Parse Error: two\. 2 more errors in those scripts are under scriptErrors\.$/,
    'each script ends its own sentence, whether or not gdUnit4 gave it a period',
  );

  // The shape game-b's tier met: one unused parameter, with warnings treated as errors, and four
  // scripts that failed only for depending on it, sorted by path so the cause fell third.
  const dependedOn = (path: string): { path: string; line: null; message: string } => ({
    path,
    line: null,
    message: 'Compile Error: Failed to compile depended scripts.',
  });
  assert.equal(
    scriptErrorsNote([
      dependedOn('res://core/league.gd'),
      dependedOn('res://core/planner.gd'),
      {
        path: 'res://core/prize.gd',
        line: 90,
        message:
          'Parse Error: The parameter "last" is never used in the function "from()". (Warning treated as error.)',
      },
      dependedOn('res://core/run.gd'),
      dependedOn('res://tests/run_test.gd'),
    ]),
    'No tests ran: gdUnit4 could not load 5 scripts while looking for suites, and it runs no suite at all when one fails to load. res://core/prize.gd:90 Parse Error: The parameter "last" is never used in the function "from()". (Warning treated as error.) 4 more failed only because a script they depend on did: res://core/league.gd, res://core/planner.gd, res://core/run.gd, res://tests/run_test.gd.',
    'the script with an error of its own comes first, and a line the engine printed as 0 is not given',
  );
  assert.match(
    scriptErrorsNote([dependedOn('res://core/run.gd'), { ...fault(3, 'Parse Error: one.') }]),
    /a_test\.gd:3 Parse Error: one\. One more failed only because a script it depends on did: res:\/\/core\/run\.gd\.$/,
  );
  assert.match(
    scriptErrorsNote([dependedOn('res://core/run.gd')]),
    /could not load one script .*\. res:\/\/core\/run\.gd depends on a script that did not compile, and gdUnit4 named none with an error of its own: script_diagnostics on one of them finds it\.$/,
    'with no cause among them, the sentence says where to look rather than naming nothing',
  );
  // The answer beside that sentence: each error of a script's own in full, and the scripts that
  // failed only through a dependency by path, once each. game-b's tier answered nineteen copies
  // of the depended line, about ten kilobytes, under a first line that had counted them.
  const prize = {
    path: 'res://core/prize.gd',
    line: 90,
    message:
      'Parse Error: The parameter "last" is never used in the function "from()". (Warning treated as error.)',
  };
  assert.deepEqual(
    foldedScriptErrors([
      dependedOn('res://core/league.gd'),
      prize,
      dependedOn('res://core/run.gd'),
      dependedOn('res://core/league.gd'),
      { ...prize, line: 95 },
    ]),
    {
      scriptErrors: [prize, { ...prize, line: 95 }],
      failedThroughDependency: ['res://core/league.gd', 'res://core/run.gd'],
      followFromUnresolved: [],
    },
  );
  assert.deepEqual(
    foldedScriptErrors([
      dependedOn('res://core/run.gd'),
      fault(3, 'Parse Error: one.'),
      dependedOn('res://test/a_test.gd'),
    ]),
    {
      scriptErrors: [fault(3, 'Parse Error: one.')],
      failedThroughDependency: ['res://core/run.gd'],
      followFromUnresolved: [],
    },
    'a script with an error of its own is not also listed as failing through a dependency',
  );

  // #908: a parse error in a class_name script reaches the run as every script using the class
  // failing to resolve it, and gdUnit4 never names the script declaring it. The engine's check of
  // each declaring script is handed in, so the chain, a cycle and a check that found nothing are
  // all walked without starting one.
  const unresolved = (path: string, line: number, name: string): ScriptError => ({
    path,
    line,
    message: `Parse Error: Could not resolve class "${name}", because of a parser error.`,
  });
  const declared = new Map([
    ['Pattern', 'res://core/pattern.gd'],
    ['Base', 'res://core/base.gd'],
    ['Listed', 'res://core/listed.gd'],
    ['Quiet', 'res://core/quiet.gd'],
  ]);
  const checked: string[] = [];
  const engineSays =
    (says: Record<string, ScriptError[]>, failure: string | null = null): CheckScript =>
    (path) => {
      checked.push(path);
      return Promise.resolve({ errors: says[path] ?? [], failure });
    };
  const chain = await originsOf(
    [
      unresolved('res://core/armed.gd', 94, 'Pattern'),
      unresolved('res://core/hearing.gd', 298, 'Pattern'),
      dependedOn('res://test/armed_test.gd'),
    ],
    declared,
    engineSays({
      'res://core/pattern.gd': [unresolved('res://core/pattern.gd', 3, 'Base')],
      'res://core/base.gd': [
        { path: 'res://core/other.gd', line: 1, message: 'Parse Error: elsewhere.' },
        {
          path: 'res://core/base.gd',
          line: 7,
          message: 'Parse Error: Expected ":" after function declaration.',
        },
      ],
    }),
  );
  assert.deepEqual(
    chain,
    {
      origins: [
        { ...unresolved('res://core/pattern.gd', 3, 'Base'), declares: 'Pattern' },
        {
          path: 'res://core/base.gd',
          line: 7,
          message: 'Parse Error: Expected ":" after function declaration.',
          declares: 'Base',
        },
      ],
      unconfirmed: [],
    },
    'followed to the script the declaring one could not resolve either, each checked once, and an error the check printed for another script left out',
  );
  assert.deepEqual(checked, ['res://core/pattern.gd', 'res://core/base.gd']);
  const chainNote = scriptErrorsNote(
    [
      unresolved('res://core/armed.gd', 94, 'Pattern'),
      unresolved('res://core/hearing.gd', 298, 'Pattern'),
      dependedOn('res://test/armed_test.gd'),
    ],
    chain,
  );
  assert.equal(
    chainNote,
    'No tests ran: 5 scripts did not compile, and gdUnit4 runs no suite at all when one fails to load. It could not load 3 of them while looking for suites, and the 2 it did not name come first. res://core/base.gd:7 Parse Error: Expected ":" after function declaration. gdUnit4 did not name this script, which declares Base. The engine\'s own check of it found the error. res://core/pattern.gd:3 Parse Error: Could not resolve class "Base", because of a parser error. gdUnit4 did not name this script, which declares Pattern. The engine\'s own check of it found the error. res://core/armed.gd:94, res://core/hearing.gd:298 could not resolve Pattern because of it. One more failed only because a script it depends on did: res://test/armed_test.gd.',
    'the script to open is named first with its line, and those that failed on its class after it',
  );

  checked.length = 0;
  assert.deepEqual(
    await originsOf(
      [
        unresolved('res://core/listed.gd', 4, 'Missing'),
        unresolved('res://core/a.gd', 2, 'Listed'),
        unresolved('res://core/b.gd', 2, 'Quiet'),
        unresolved('res://core/c.gd', 2, 'Quiet'),
      ],
      declared,
      engineSays({}),
    ),
    {
      origins: [],
      unconfirmed: [
        { path: 'res://core/quiet.gd', declares: 'Quiet', why: "the engine's check of it found no error" },
      ],
    },
    'a class no script declares is left unnamed, a declaring script gdUnit4 listed is not checked again, and a class two scripts failed on is checked once',
  );
  assert.deepEqual(checked, ['res://core/quiet.gd']);
  assert.deepEqual(
    (
      await originsOf(
        [unresolved('res://core/b.gd', 2, 'Quiet')],
        declared,
        engineSays({}, 'it ran past its minute'),
      )
    ).unconfirmed,
    [
      {
        path: 'res://core/quiet.gd',
        declares: 'Quiet',
        why: "the engine's check of it did not finish (it ran past its minute)",
      },
    ],
  );
  assert.equal(
    scriptErrorsNote([unresolved('res://core/b.gd', 2, 'Quiet')], {
      origins: [],
      unconfirmed: [
        {
          path: 'res://core/quiet.gd',
          declares: 'Quiet',
          why: "the engine's check of it did not finish (it ran past its minute)",
        },
      ],
    }),
    "No tests ran: gdUnit4 could not load one script while looking for suites, and it runs no suite at all when one fails to load. res://core/quiet.gd declares Quiet, which gdUnit4 did not name, and the engine's check of it did not finish (it ran past its minute). res://core/b.gd:2 could not resolve Quiet because of it.",
    'a declaring script the check found nothing in is named as the place to look, without an error put to it',
  );

  // #912: the errors a script has only because a class did not resolve. The engine reads the class
  // as Variant, so each member used on it is not present on the inferred type, at that line and at
  // any line using a variable typed with it, and that variable's type fails to parse the class.
  const variant = (path: string, line: number, member: string): ScriptError => ({
    path,
    line,
    message: `Parse Error: The method "${member}()" is not present on the inferred type "Variant" (but may be present on a subtype). (Warning treated as error.)`,
  });
  const reparsed = (path: string, line: number, name: string): ScriptError => ({
    path,
    line,
    message: `Parse Error: Could not parse global class "${name}" from "res://core/${name.toLowerCase()}.gd".`,
  });
  const hearingErrors = [
    unresolved('res://core/hearing.gd', 6, 'Pattern'),
    variant('res://core/hearing.gd', 6, 'held'),
    reparsed('res://core/hearing.gd', 10, 'Pattern'),
    unresolved('res://core/hearing.gd', 10, 'Pattern'),
    variant('res://core/hearing.gd', 11, 'held'),
    reparsed('res://core/hearing.gd', 12, 'Other'),
    variant('res://core/sound.gd', 4, 'rang'),
    dependedOn('res://test/hearing_test.gd'),
  ];
  assert.deepEqual(
    foldedScriptErrors(hearingErrors),
    {
      scriptErrors: [
        unresolved('res://core/hearing.gd', 6, 'Pattern'),
        unresolved('res://core/hearing.gd', 10, 'Pattern'),
        reparsed('res://core/hearing.gd', 12, 'Other'),
        variant('res://core/sound.gd', 4, 'rang'),
      ],
      failedThroughDependency: ['res://test/hearing_test.gd'],
      followFromUnresolved: [
        variant('res://core/hearing.gd', 6, 'held'),
        reparsed('res://core/hearing.gd', 10, 'Pattern'),
        variant('res://core/hearing.gd', 11, 'held'),
      ],
    },
    'kept apart only in a script that could not resolve a class, and a class it resolved failing to parse is its own error',
  );
  assert.equal(
    scriptErrorsNote(hearingErrors),
    'No tests ran: gdUnit4 could not load 3 scripts while looking for suites, and it runs no suite at all when one fails to load. res://core/hearing.gd:6 Parse Error: Could not resolve class "Pattern", because of a parser error. res://core/sound.gd:4 Parse Error: The method "rang()" is not present on the inferred type "Variant" (but may be present on a subtype). (Warning treated as error.) One more failed only because a script it depends on did: res://test/hearing_test.gd. 2 more errors in those scripts are under scriptErrors. 3 more errors come only from a class that did not resolve, which the engine reads as Variant, and are under followFromUnresolved.',
  );
  assert.match(
    scriptErrorsNote([
      unresolved('res://core/hearing.gd', 6, 'Pattern'),
      variant('res://core/hearing.gd', 6, 'held'),
    ]),
    /\. One more error comes only from a class that did not resolve, which the engine reads as Variant, and is under followFromUnresolved\.$/,
  );
  checked.length = 0;
  const looped = await originsOf(
    [unresolved('res://core/a.gd', 2, 'Pattern')],
    declared,
    engineSays({
      'res://core/pattern.gd': [unresolved('res://core/pattern.gd', 3, 'Base')],
      'res://core/base.gd': [unresolved('res://core/base.gd', 3, 'Pattern')],
    }),
  );
  assert.deepEqual(
    looped.origins.map((origin) => origin.path),
    ['res://core/pattern.gd', 'res://core/base.gd'],
    'two classes failing on each other end the walk',
  );
  assert.deepEqual(checked, ['res://core/pattern.gd', 'res://core/base.gd']);
  // Each check is an engine start, so a run that failed on many broken classes at once is not
  // made to wait on one for each of them.
  checked.length = 0;
  const many = Array.from({ length: 9 }, (_, at) => `Broken${at}`);
  await originsOf(
    many.map((name, at) => unresolved(`res://core/user${at}.gd`, 2, name)),
    new Map(many.map((name, at) => [name, `res://core/broken${at}.gd`])),
    engineSays({}),
  );
  assert.equal(checked.length, 8);

  // #900: the entries beside a run stopped at discovery hold what scriptErrors does not. Each
  // listed error was printed twice more, once by the engine with a backtrace and once in gdUnit4's
  // list, and each dependent added a load failure: nineteen of them ran an answer past 15 kB.
  const logged = (
    line: string,
    detail: string[] = [],
    severity: LogEntry['severity'] = 'error',
  ): LogEntry => ({
    index: 0,
    severity,
    source: severity === 'info' ? 'stdout' : 'stderr',
    text: line,
    detail,
  });
  const stoppedRun = [
    logged('Godot Engine v4.7.2.stable.official', [], 'info'),
    logged('Parse Error: Could not resolve class "Pattern", because of a parser error.', [
      'at: GDScript::reload (res://core/hearing.gd:6)',
    ]),
    logged('Parse Error: Could not resolve class "Pattern", because of a parser error.', [
      'at: GDScript::reload (res://core/hearing.gd:7)',
    ]),
    logged('Compile Error: Failed to compile depended scripts.', [
      'at: GDScript::reload (res://test/armed_test.gd:0)',
    ]),
    logged('Failed to load script "res://test/armed_test.gd" with error "Compilation failed".', [
      'at: load (modules/gdscript/gdscript_resource_format.cpp:46)',
    ]),
    logged('Failed to load script "res://core/elsewhere.gd" with error "Compilation failed".'),
    logged('Script errors were detected during test discovery!', [], 'info'),
    logged('  Parse Error: Could not resolve class "Pattern", because of a parser error.', [], 'info'),
    logged('\tat res://core/hearing.gd:6', [], 'info'),
    logged('  Compile Error: Failed to compile depended scripts.', [], 'info'),
    logged('\tat res://test/armed_test.gd:0', [], 'info'),
    logged('Abnormal exit with 105', [], 'info'),
  ];
  assert.deepEqual(
    withoutListed(stoppedRun, [
      unresolved('res://core/pattern.gd', 10, 'Base'),
      unresolved('res://core/hearing.gd', 6, 'Pattern'),
      dependedOn('res://test/armed_test.gd'),
    ]).map((entry) => entry.text),
    [
      'Godot Engine v4.7.2.stable.official',
      'Parse Error: Could not resolve class "Pattern", because of a parser error.',
      'Failed to load script "res://core/elsewhere.gd" with error "Compilation failed".',
      'Abnormal exit with 105',
    ],
    'what is listed goes, and an error at a line the list does not hold stays, as does a load failure of a script it does not name',
  );
  assert.equal(
    withoutListed(stoppedRun, [unresolved('res://core/hearing.gd', 6, 'Pattern')])[1]?.detail[0],
    'at: GDScript::reload (res://core/hearing.gd:7)',
  );
  assert.deepEqual(
    withoutListed(stoppedRun, []),
    stoppedRun,
    'a run with no script errors keeps every entry',
  );

  // The paths a run is given, which the engine half below runs: one or a list, each held inside
  // the project, overlaps dropped, and anything that is not a path refused by where it sits.
  const inProject = mkdtempSync(join(tmpdir(), 'gdharness-test-paths-'));
  try {
    assert.deepEqual(
      testPathsIn(inProject, undefined),
      { ok: true, value: ['res://tests', 'res://test'] },
      'both, when neither is there, so the refusal names each',
    );
    mkdirSync(join(inProject, 'tests'));
    assert.deepEqual(
      testPathsIn(inProject, undefined),
      { ok: true, value: ['res://tests'] },
      'where gdharness test looks, and only what is there',
    );
    mkdirSync(join(inProject, 'test'));
    assert.deepEqual(testPathsIn(inProject, ''), { ok: true, value: ['res://tests', 'res://test'] });
    assert.deepEqual(testPathsIn(inProject, 'tests/'), { ok: true, value: ['res://tests'] });
    assert.deepEqual(
      testPathsIn(inProject, ['tests/a_test.gd', 'res://tests/b_test.gd', 'tests/a_test.gd', 'other']),
      { ok: true, value: ['res://tests/a_test.gd', 'res://tests/b_test.gd', 'res://other'] },
    );
    assert.deepEqual(
      testPathsIn(inProject, ['tests/deep/a_test.gd', 'tests_more/b_test.gd', 'tests']),
      { ok: true, value: ['res://tests_more/b_test.gd', 'res://tests'] },
      'a suite inside a listed directory goes, and a directory whose name only starts the same stays',
    );
    for (const [given, reason] of [
      [[], /^path is an empty list/],
      [['tests/a_test.gd', 5], /^path\[1\] is 5, not a suite file/],
      [['tests/a_test.gd', ' '], /^path\[1\] is empty, not a suite file/],
      [['tests/a_test.gd', '../elsewhere/b_test.gd'], /outside the project/],
    ] as const) {
      const refused = testPathsIn(inProject, given);
      assert.ok(!refused.ok, `${JSON.stringify(given)} is refused`);
      assert.match(refused.reason, reason);
    }
  } finally {
    rmSync(inProject, { recursive: true, force: true });
  }

  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('gdUnit4 runner regression skipped (Godot or gdUnit4 not found)');
    return;
  }

  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-gdunit-'));
  const began = Date.now();
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="GdUnitRegression"\n',
    );
    mkdirSync(join(projectDir, 'test'));
    writeFileSync(
      join(projectDir, 'test', 'sums_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_two_and_two() -> void:',
        '\tassert_int(2 + 2).is_equal(4)',
        '',
        '',
        'func test_two_and_two_is_not_five() -> void:',
        '\tassert_int(2 + 2).is_equal(5)',
        '',
        '',
        'func test_skipped_for_now(_do_skip: bool = true, _skip_reason: String = "not today") -> void:',
        '\tassert_bool(true).is_true()',
        '',
        '',
        'func test_the_game_said_something() -> void:',
        '\tpush_error("the game minded about something")',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(projectDir, 'test', 'quiet_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_nothing_went_wrong() -> void:',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
    );
    // A suite whose failures are only failures, with no error beside them, because that is the
    // shape gdUnit4 summarises as passed while reporting them. Measured on 4.7.2 with gdUnit4
    // v6.2.1, in a project built for the purpose:
    //
    //   Statistics: 7 test cases | 0 errors | 3 failures | 0 flaky | 0 skipped | 0 orphans | PASSED
    //
    // The counts on that line are right and the word at the end is not, so a verdict read off it
    // is wrong in the direction that matters. Nothing here reads it: the verdict comes from the
    // statuses in the JUnit report and the exit code, which was 100. This suite is here so that a
    // future reader of that console line is caught by a test rather than by a green tier.
    writeFileSync(
      join(projectDir, 'test', 'summary_lies_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_the_summary_says_passed() -> void:',
        '\tassert_int(2 + 2).is_equal(5)',
        '',
        '',
        'func test_and_says_it_again() -> void:',
        '\tassert_int(2 + 2).is_equal(6)',
        '',
      ].join('\n'),
    );
    mkdirSync(join(projectDir, 'scripts'));
    writeFileSync(
      join(projectDir, 'scripts', 'shop_ledger.gd'),
      'class_name ShopLedger\nextends RefCounted\n',
    );

    await withStdioServer(
      async (call) => {
        const missing = await call('project_test', { projectPath: projectDir }, ENGINE_CALL_TIMEOUT_MS);
        assert.match(missing, /gdUnit4 is not installed/, missing);

        cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });

        // A report from another run of this project, which is what a second project_test is.
        // Numbered above anything this run will write, because the reading takes the highest it
        // finds: while the directory was one path per project, this was read as this run's own
        // answer and then deleted along with the rest. The counts below are the other half of
        // the check, since reading this one instead would make them 99.
        const elsewhere = join(projectDir, '.godot', 'gdharness-reports', 'report_999');
        mkdirSync(elsewhere, { recursive: true });
        writeFileSync(
          join(elsewhere, 'results.xml'),
          '<testsuites tests="99" failures="99" errors="0" skipped="0">\n<testsuite name="not_ours" tests="99" failures="99" errors="0" skipped="0"/>\n</testsuites>\n',
        );

        const run: unknown = JSON.parse(
          await call('project_test', { projectPath: projectDir }, ENGINE_CALL_TIMEOUT_MS * 3),
        );
        assert.equal(get(run, 'passed'), false, JSON.stringify(run, null, 2));
        assert.equal(
          get(run, 'verdict'),
          'failures; one engine error no suite declared; one case skipped with do_skip, so it never ran',
        );
        assert.deepEqual(
          {
            tests: get(run, 'tests'),
            failures: get(run, 'failures'),
            errors: get(run, 'errors'),
            skipped: get(run, 'skipped'),
          },
          { tests: 7, failures: 3, errors: 0, skipped: 1 },
        );
        // The first run after gdUnit4 was copied in, so the rebuild before it added every class
        // gdUnit4 declares, its runner among them, which is what made the runner resolvable:
        // counted, against what is on disk, while the project's own is named.
        const inGdUnit = [...declaredClasses(projectDir).values()].filter((path) =>
          path.startsWith('res://addons/gdUnit4/'),
        ).length;
        assert.ok(inGdUnit > 0, 'gdUnit4 declares classes of its own');
        assert.deepEqual(
          {
            added: get(run, 'classes', 'added'),
            addedInAddons: get(run, 'classes', 'addedInAddons'),
          },
          { added: ['ShopLedger'], addedInAddons: { gdUnit4: inGdUnit } },
        );
        assert.ok(
          existsSync(join(elsewhere, 'results.xml')),
          "and should leave the other run's report where it found it",
        );
        // Whether the run's saves were moved is said on the platform where they were not, and
        // left unsaid where they were: both halves from the same function the engine probe holds
        // its expectation against, so the three cannot disagree.
        assert.equal(
          get(run, 'savesNote'),
          savesStayPut() ? SAVES_NOT_MOVED_NOTE : undefined,
          `${process.platform}: the answer says whether its saves were moved: ${text(get(run, 'savesNote'))}`,
        );

        // By name rather than by position: two suites fail here, and which of them gdUnit4 runs
        // first is not something this fixture is about.
        const failed = asArray(get(run, 'failed')).find(
          (entry) => get(entry, 'name') === 'test_two_and_two_is_not_five',
        );
        assert.ok(failed !== undefined, JSON.stringify(get(run, 'failed'), null, 2));
        assert.equal(get(failed, 'path'), 'res://test/sums_test.gd');
        assert.match(text(get(failed, 'message')), /sums_test\.gd:9/);
        assert.match(text(get(failed, 'detail')), /Expecting:\s+5\s+but was\s+4/);
        // The suite whose own summary line calls itself passed is reported failed, because the
        // verdict is read from the statuses rather than from that word.
        assert.ok(
          asArray(get(run, 'failed')).some(
            (entry) => get(entry, 'path') === 'res://test/summary_lies_test.gd',
          ),
          JSON.stringify(get(run, 'failed'), null, 2),
        );
        // The suite that passed everything is counted, not listed: a tier of them is otherwise
        // most of the answer.
        const named = asArray(get(run, 'suites'))
          .map((suite) => text(get(suite, 'name')))
          .toSorted();
        assert.deepEqual(named, ['summary_lies_test', 'sums_test'], JSON.stringify(named));
        assert.equal(get(run, 'suitesPassed'), 1);
        // And an engine message keeps the frames above gdUnit4 and says how many it left inside.
        const said = asArray(get(run, 'engineEntries')).find((entry) =>
          text(get(entry, 'text')).includes('the game minded about something'),
        );
        assert.ok(said !== undefined, JSON.stringify(get(run, 'engineEntries')));
        const frames = asArray(get(said, 'detail')).map(text);
        assert.ok(
          frames.some((line) => line.includes('test_the_game_said_something')),
          frames.join('\n'),
        );
        assert.equal(
          frames.filter((line) => line.includes('addons/gdUnit4/src')).length,
          0,
          frames.join('\n'),
        );
        assert.match(frames.at(-1) ?? '', /^\[and \d+ frames inside addons\/gdUnit4\/\]$/);
        // This run's report is cleaned up and the other run's is still there. Asserted as the
        // whole listing, because the way this read before was that the shared directory had gone
        // altogether, which was true only because a run took every other run's reports with it.
        assert.deepEqual(
          readdirSync(join(projectDir, '.godot', 'gdharness-reports')),
          ['report_999'],
          'the report this run wrote is cleaned up, and nothing else is',
        );
        // With the other run's report gone, the next run takes the shared directory down with its
        // own: a project that has been tested is left as it was found, and an empty directory of
        // ours in somebody's .godot is a leftover however small.
        rmSync(elsewhere, { recursive: true, force: true });

        const only: unknown = JSON.parse(
          await call(
            'project_test',
            {
              projectPath: projectDir,
              ignore: [
                'sums_test:test_two_and_two_is_not_five',
                // Its error is declared nowhere, which fails a run as the gate fails it.
                'sums_test:test_the_game_said_something',
                'summary_lies_test:test_the_summary_says_passed',
                'summary_lies_test:test_and_says_it_again',
                // A case skipped with do_skip fails a run that does not ignore it.
                'sums_test:test_skipped_for_now',
              ],
            },
            ENGINE_CALL_TIMEOUT_MS * 3,
          ),
        );
        assert.equal(get(only, 'passed'), true, JSON.stringify(only, null, 2));
        assert.equal(get(only, 'tests'), 2);
        assert.equal(
          existsSync(join(projectDir, '.godot', 'gdharness-reports')),
          false,
          `the reports directory goes with the last report in it: ${readdirSync(join(projectDir, '.godot')).join(', ')}`,
        );
        assert.deepEqual(
          await userDataLeftBy('GdUnitRegression', began),
          [],
          'and so does the user data directory each run was given',
        );

        /** Nothing ran, two ways, and a run that stopped early. */
        const nothingRanAndStoppedEarly = async (): Promise<void> => {
          // Nothing ran, two ways: every suite ignored, and a suite with no cases in it. Measured with the
          // pinned gdUnit4 on 4.7.2, an ignored run writes no report, so it reaches the no-report answer.
          // One with a report of no cases is refused as passed by the same rule should a runner write it.
          // A suite with no cases named on its own is refused before an engine starts.
          writeFileSync(join(projectDir, 'test', 'hollow_test.gd'), 'extends GdUnitTestSuite\n');
          const ignored = await call(
            'project_test',
            {
              projectPath: projectDir,
              ignore: ['sums_test', 'summary_lies_test', 'quiet_test', 'hollow_test'],
            },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          const ignoredAnswer: unknown = JSON.parse(ignored.slice(ignored.indexOf('{')));
          assert.match(ignored, /^No tests ran: no test cases found at /, ignored);
          assert.equal(get(ignoredAnswer, 'passed'), false, `every suite ignored did not pass: ${ignored}`);
          assert.equal(get(ignoredAnswer, 'tests'), 0, ignored);
          const hollow = await call(
            'project_test',
            { projectPath: projectDir, path: 'test/hollow_test.gd' },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          assert.match(hollow, /^res:\/\/test\/hollow_test\.gd declares no case: /, hollow);
          rmSync(join(projectDir, 'test', 'hollow_test.gd'));

          writeFileSync(
            join(projectDir, 'test', 'hooked_test.gd'),
            'extends GdUnitTestSuite\n\n\nfunc before() -> void:\n\tassert_bool(false).is_true()\n\n\nfunc test_after_a_failed_hook() -> void:\n\tassert_int(1).is_equal(1)\n',
          );
          writeFileSync(
            join(projectDir, 'test', 'crashing_test.gd'),
            'extends GdUnitTestSuite\n\n\nfunc test_crashes() -> void:\n\tvar nothing: Node = null\n\tprint(nothing.get_name())\n\tassert_int(1).is_equal(1)\n',
          );
          // A before() that failed: gdUnit4 counts it on the suite and on no case, so it was answered as
          // no failure and a passed suite beside exit 100. And a runtime error inside a case, which
          // gdUnit4 does report as that case's error, held so it stays so.
          const asked = async (suite: string): Promise<unknown> => {
            const answer = JSON.parse(
              await call(
                'project_test',
                { projectPath: projectDir, path: `test/${suite}.gd` },
                ENGINE_CALL_TIMEOUT_MS * 3,
              ),
            ) as unknown;
            rmSync(join(projectDir, 'test', `${suite}.gd`));
            return answer;
          };
          const hooked = await asked('hooked_test');
          assert.deepEqual(
            [get(hooked, 'passed'), get(hooked, 'suitesPassed'), get(hooked, 'suites', 0, 'hookFailures')],
            [false, 0, 1],
            JSON.stringify(hooked, null, 2),
          );
          assert.deepEqual(
            get(hooked, 'hookFailures'),
            [
              {
                suite: 'hooked_test',
                hook: 'before',
                path: 'res://test/hooked_test.gd',
                line: 5,
                message: "Expecting: 'true' but is 'false'",
              },
            ],
            JSON.stringify(hooked, null, 2),
          );
          // #800: a case failing two assertions, in a suite with no hooks. gdUnit4 counts each failed
          // assertion on the suite, and the second was answered as a failed before().
          writeFileSync(
            join(projectDir, 'test', 'twice_test.gd'),
            'extends GdUnitTestSuite\n\n\nfunc test_two_assertions_fail() -> void:\n\tassert_bool(false).is_true()\n\tassert_bool(false).is_true()\n',
          );
          const twice = await asked('twice_test');
          assert.deepEqual(
            [get(twice, 'failures'), get(twice, 'suites', 0, 'hookFailures'), get(twice, 'hookFailures')],
            [1, undefined, undefined],
            `a case failing twice is one failure and no hook: ${JSON.stringify(twice, null, 2)}`,
          );
          assert.deepEqual(
            asArray(get(twice, 'failed', 0, 'reports') ?? []).map((report) => get(report, 'message')),
            ['FAILED: res://test/twice_test.gd:5', 'FAILED: res://test/twice_test.gd:6'],
            `and both its failed assertions are named: ${JSON.stringify(get(twice, 'failed'), null, 2)}`,
          );
          // #1000: a case that fails an assertion and then hits a runtime error. gdUnit4 writes the
          // error ahead of the failure, and the answer was the error alone with no failure counted.
          writeFileSync(
            join(projectDir, 'test', 'then_errors_test.gd'),
            'extends GdUnitTestSuite\n\n\nfunc test_fails_then_errors() -> void:\n\tassert_int(1).is_equal(2)\n\tvar empty: Dictionary[String, int] = {}\n\tprint(empty["missing"])\n',
          );
          const thenErrors = await asked('then_errors_test');
          assert.deepEqual(
            [
              get(thenErrors, 'failures'),
              get(thenErrors, 'errors'),
              get(thenErrors, 'failed', 0, 'status'),
              get(thenErrors, 'failed', 0, 'message'),
              asArray(get(thenErrors, 'failed', 0, 'reports') ?? []).map((report) => [
                get(report, 'kind'),
                get(report, 'message'),
              ]),
            ],
            [
              1,
              1,
              'error',
              'FAILED: res://test/then_errors_test.gd:5',
              [
                ['failure', 'FAILED: res://test/then_errors_test.gd:5'],
                ['error', 'ERROR: res://test/then_errors_test.gd:7'],
              ],
            ],
            `the failed assertion is named and counted beside the error after it: ${JSON.stringify(thenErrors, null, 2)}`,
          );
          // The same failing suite, run again and again. Reported downstream on 1.1.22 as a hook count
          // that changed between runs of one suite, which would be an earlier run's report being read
          // as well as #800's arithmetic. The answer has to be this run's alone, and the same each time.
          writeFileSync(
            join(projectDir, 'test', 'thrice_test.gd'),
            'extends GdUnitTestSuite\n\n\nfunc test_three_assertions_fail() -> void:\n\tassert_bool(false).is_true()\n\tassert_bool(false).is_true()\n\tassert_bool(false).is_true()\n',
          );
          const runs: unknown[] = [];
          for (let attempt = 0; attempt < 4; attempt += 1) {
            const answer = JSON.parse(
              await call(
                'project_test',
                { projectPath: projectDir, path: 'test/thrice_test.gd' },
                ENGINE_CALL_TIMEOUT_MS * 3,
              ),
            ) as unknown;
            runs.push([
              get(answer, 'failures'),
              get(answer, 'suites', 0, 'hookFailures'),
              get(answer, 'hookFailures'),
            ]);
          }
          rmSync(join(projectDir, 'test', 'thrice_test.gd'));
          assert.deepEqual(
            runs,
            Array.from({ length: 4 }, () => [1, undefined, undefined]),
            `one case failing three times is one failure and no hook, on every run: ${JSON.stringify(runs)}`,
          );
          // Orphans left early in a run that prints a great deal after: counted off what was printed,
          // they were lost with everything before the newest two hundred lines.
          mkdirSync(join(projectDir, 'test', 'long'));
          writeFileSync(
            join(projectDir, 'test', 'long', 'a_leaves_test.gd'),
            'extends GdUnitTestSuite\n\n\nfunc test_leaves_a_node() -> void:\n\tvar kept: Node = Node.new()\n\tvar beside: Node = Node.new()\n\tassert_object(kept).is_not_null()\n\tassert_object(beside).is_not_null()\n',
          );
          writeFileSync(
            join(projectDir, 'test', 'long', 'z_talks_test.gd'),
            'extends GdUnitTestSuite\n\n\nfunc test_talks() -> void:\n\tfor index: int in range(300):\n\t\tprint("line ", index)\n\tassert_int(1).is_equal(1)\n',
          );
          const long = JSON.parse(
            await call(
              'project_test',
              { projectPath: projectDir, path: 'test/long' },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
          ) as unknown;
          rmSync(join(projectDir, 'test', 'long'), { recursive: true, force: true });
          // Three hundred lines printed and printed not asked for: none of them comes back.
          assert.equal(get(long, 'printed'), undefined, 'a run says nothing of what it printed unless asked');
          assert.deepEqual(
            asArray(get(long, 'warnings') ?? []).map((warning) => get(warning, 'path')),
            ['res://test/long/a_leaves_test.gd'],
            JSON.stringify(long, null, 2),
          );
          // gdUnit4's orphans are the nodes outside the tree, and the warning once called them the
          // ones still in it. The case that left them is named however much was printed after it.
          assert.match(
            text(get(long, 'warnings', 0, 'message')),
            /^res:\/\/test\/long\/a_leaves_test\.gd > test_leaves_a_node left 2 nodes neither freed nor in the tree, which gdUnit4 counts as orphans: Node, Node\. Free each one, or make it with auto_free\(\)/,
            JSON.stringify(long, null, 2),
          );

          const crashed = await asked('crashing_test');
          assert.deepEqual(
            [get(crashed, 'passed'), get(crashed, 'errors'), get(crashed, 'failed', 0, 'status')],
            [false, 1, 'error'],
            JSON.stringify(crashed, null, 2),
          );
        };
        /** The first failing case ends a suite unless told otherwise, a path with nothing at it, and a named set of suites. */
        const pathsAndNamedSets = async (): Promise<void> => {
          // Nothing stopped early in the runs above, and the answer says so by leaving the field
          // out. Asserted here so the presence of it below means something.
          assert.equal(get(run, 'notRun'), undefined, JSON.stringify(run, null, 2));

          // gdUnit4 stops a suite at its first failing case unless it is told not to, and gdharness
          // asks it not to unless `failFast` says otherwise. The counts are then of what ran, which
          // an answer that reported the suite's own `tests` attribute contradicted: the totals said
          // two ran while the suite beside them said nine tests and one failure, which reads as
          // eight passes that never happened.
          const stopped: unknown = JSON.parse(
            await call(
              'project_test',
              { projectPath: projectDir, failFast: true },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
          );
          assert.equal(get(stopped, 'passed'), false, JSON.stringify(stopped, null, 2));
          // Read before it is a number, so a run that omitted the field fails saying that rather
          // than failing inside asNumber about a type.
          const left = get(stopped, 'notRun');
          assert.ok(
            typeof left === 'number' && left > 0,
            `a run that stopped early says how many cases it left: ${JSON.stringify(stopped, null, 2)}`,
          );
          const leftOver = left;
          assert.ok(
            asNumber(get(stopped, 'tests')) < asNumber(get(run, 'tests')),
            `and runs fewer than the whole set: ${JSON.stringify(stopped, null, 2)}`,
          );
          assert.match(text(get(stopped, 'note')), /never ran/, text(get(stopped, 'note')));
          // The cases a failure stopped are counted under notRun, and not named as cases gdUnit4
          // left out of a suite that passed.
          assert.equal(get(stopped, 'testsNotRun'), undefined, JSON.stringify(stopped, null, 2));
          // Every suite's own numbers count what ran, so the totals and the suites agree.
          for (const suite of asArray(get(stopped, 'suites'))) {
            const ran = asNumber(get(suite, 'tests'));
            const missed = get(suite, 'notRun') === undefined ? 0 : asNumber(get(suite, 'notRun'));
            assert.ok(
              ran >= asNumber(get(suite, 'failures')) + asNumber(get(suite, 'errors')),
              `a suite never reports more failures than cases it ran: ${JSON.stringify(suite)}`,
            );
            assert.ok(missed >= 0, JSON.stringify(suite));
          }
          assert.equal(
            asArray(get(stopped, 'suites')).reduce<number>(
              (sum, suite) => sum + (get(suite, 'notRun') === undefined ? 0 : asNumber(get(suite, 'notRun'))),
              0,
            ),
            leftOver,
            'the total left behind is the sum of what each suite left',
          );

          // A path with nothing at it. gdUnit4 finds nothing, exits 0 and says why, so a verdict
          // read off the exit code called this a pass: the one word a skimming reader must never
          // be handed for a tier that never ran. Met in a project whose suites live in `tests`
          // while the default here is `test`, which is one letter and a whole false green.
          const nowhere = await call(
            'project_test',
            { projectPath: projectDir, path: 'res://tests' },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          const note = nowhere.slice(0, nowhere.indexOf('{'));
          assert.doesNotMatch(note, /passed/, note);
          assert.match(note, /No tests ran/, note);
          assert.match(note, /res:\/\/test\b/, note);
          const empty: unknown = JSON.parse(nowhere.slice(nowhere.indexOf('{')));
          assert.equal(get(empty, 'passed'), false, nowhere);
          assert.equal(get(empty, 'verdict'), 'nothing at res://tests', nowhere);
          assert.equal(get(empty, 'tests'), 0, nowhere);

          // #875: a named set of suites in one run. Two of the three, as a list: both counted, each
          // failure on its own suite, and the third not run.
          const set: unknown = JSON.parse(
            await call(
              'project_test',
              { projectPath: projectDir, path: ['test/quiet_test.gd', 'res://test/summary_lies_test.gd'] },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
          );
          assert.deepEqual(
            {
              tests: get(set, 'tests'),
              failures: get(set, 'failures'),
              suitesPassed: get(set, 'suitesPassed'),
              failedIn: [...new Set(asArray(get(set, 'failed')).map((entry) => get(entry, 'path')))],
            },
            { tests: 3, failures: 2, suitesPassed: 1, failedIn: ['res://test/summary_lies_test.gd'] },
            JSON.stringify(set, null, 2),
          );
          // A suite named twice, and inside a directory also named, runs once: the whole directory's
          // count, as the first run here had it.
          const overlapping: unknown = JSON.parse(
            await call(
              'project_test',
              { projectPath: projectDir, path: ['test/sums_test.gd', 'test', 'res://test/sums_test.gd'] },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
          );
          assert.equal(get(overlapping, 'tests'), get(run, 'tests'), JSON.stringify(overlapping, null, 2));
          // #898: entries not there among one that is. The one that is runs, the others are named,
          // and a run of fewer paths than were asked for is not a pass even when all of it passed.
          const partly: unknown = JSON.parse(
            await call(
              'project_test',
              { projectPath: projectDir, path: ['test/quiet_test.gd', 'test/gone_test.gd', 'gone'] },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
          );
          assert.deepEqual(
            {
              passed: get(partly, 'passed'),
              verdict: get(partly, 'verdict'),
              tests: get(partly, 'tests'),
              suitesPassed: get(partly, 'suitesPassed'),
              missing: get(partly, 'missing'),
            },
            {
              passed: false,
              verdict: 'nothing at res://test/gone_test.gd and res://gone',
              tests: 1,
              suitesPassed: 1,
              missing: ['res://test/gone_test.gd', 'res://gone'],
            },
            JSON.stringify(partly, null, 2),
          );
          assert.match(
            text(get(partly, 'note')),
            /^Nothing at res:\/\/test\/gone_test\.gd and res:\/\/gone, so they were left out and only res:\/\/test\/quiet_test\.gd ran/,
            JSON.stringify(partly, null, 2),
          );
          // Every entry not there: nothing to run, refused before anything runs, and each named.
          const none = await call(
            'project_test',
            { projectPath: projectDir, path: ['test/gone_test.gd', 'gone'] },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          assert.match(
            none,
            /^No tests ran: nothing at res:\/\/test\/gone_test\.gd and res:\/\/gone\./,
            none,
          );
          const noneAnswer: unknown = JSON.parse(none.slice(none.indexOf('{')));
          assert.deepEqual(
            [get(noneAnswer, 'passed'), get(noneAnswer, 'tests'), get(noneAnswer, 'classes')],
            [false, 0, undefined],
            `refused before the class list was rebuilt for a run: ${none}`,
          );
        };
        /** A passing suite's numbers, which come back through printed. */
        const aPassingSuitesPrintedLines = async (): Promise<void> => {
          // A probe measuring something has no need to fail an assertion for its numbers.
          mkdirSync(join(projectDir, 'probe'));
          writeFileSync(
            join(projectDir, 'probe', 'probe_test.gd'),
            [
              'extends GdUnitTestSuite',
              '',
              '',
              'func test_measures() -> void:',
              '\tprint("PROBE rounds=%d" % (6 * 7))',
              '\tprint("an ordinary line")',
              '\tassert_int(1).is_equal(1)',
              '',
            ].join('\n'),
          );
          const probed: unknown = JSON.parse(
            await call(
              'project_test',
              { projectPath: projectDir, path: 'res://probe', printed: 'probe rounds' },
              ENGINE_CALL_TIMEOUT_MS * 3,
            ),
          );
          assert.equal(get(probed, 'passed'), true, JSON.stringify(probed));
          assert.deepEqual(
            get(probed, 'printed'),
            ['PROBE rounds=42'],
            'a passing run answers with the lines holding the marker, case aside, and no others',
          );
        };
        /** Directories where suites do not load, and scripts with errors of their own. */
        const suitesThatDoNotLoad = async (): Promise<void> => {
          // A directory where two suites do not load and one does. gdUnit4 stops at discovery and
          // runs none of them, the good one included, which "script errors" alone did not say.
          mkdirSync(join(projectDir, 'broken', 'deeper'), { recursive: true });
          writeFileSync(
            join(projectDir, 'broken', 'good_test.gd'),
            [
              'extends GdUnitTestSuite',
              '',
              '',
              'func test_fine() -> void:',
              '\tassert_int(1).is_equal(1)',
              '',
            ].join('\n'),
          );
          writeFileSync(
            join(projectDir, 'broken', 'parse_test.gd'),
            [
              'extends GdUnitTestSuite',
              '',
              '',
              'func test_does_not_parse() -> void:',
              '\tassert_int(undefined_thing).is_equal(1)',
              '',
            ].join('\n'),
          );
          writeFileSync(
            join(projectDir, 'broken', 'deeper', 'missing_base_test.gd'),
            ['extends NoSuchBaseClass', '', '', 'func test_never() -> void:', '\tpass', ''].join('\n'),
          );
          const broken = await call(
            'project_test',
            { projectPath: projectDir, path: 'res://broken' },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          const brokenNote = broken.slice(0, broken.indexOf('{'));
          assert.match(
            brokenNote,
            /^No tests ran: gdUnit4 could not load 2 scripts while looking for suites/,
            broken,
          );
          assert.match(
            brokenNote,
            /res:\/\/broken\/parse_test\.gd:5 Parse Error: Identifier "undefined_thing"/,
            broken,
          );
          const brokenAnswer: unknown = JSON.parse(broken.slice(broken.indexOf('{')));
          assert.equal(get(brokenAnswer, 'verdict'), 'script errors in 2 scripts, so no suite ran', broken);
          assert.deepEqual(
            asArray(get(brokenAnswer, 'scriptErrors')).map(
              (error) => `${text(get(error, 'path'))}:${Number(get(error, 'line'))}`,
            ),
            ['res://broken/deeper/missing_base_test.gd:1', 'res://broken/parse_test.gd:5'],
          );
          // The entries beside them hold what the run printed apart from those errors, which the
          // engine printed once with gdUnit4's frames under each and gdUnit4 listed again.
          const brokenEntries = asArray(get(brokenAnswer, 'entries')).map((entry) =>
            text(get(entry, 'text')),
          );
          assert.ok(
            brokenEntries.some((line) => line.startsWith('Scanning for test suites in: res://broken')),
            broken,
          );
          assert.deepEqual(
            brokenEntries.filter((line) =>
              /undefined_thing|NoSuchBaseClass|Failed to load script|Script errors were detected|^\s*at res:\/\//.test(
                line,
              ),
            ),
            [],
            broken,
          );
          assert.equal(
            get(brokenAnswer, 'failedThroughDependency'),
            undefined,
            'and none failed only through another',
          );
          // A run stopped before any suite still rebuilt the class list first, and what the rebuild
          // found is what a caller reads when a class did not resolve. gdUnit4's classes are listed.
          assert.ok(
            Number(get(brokenAnswer, 'classes', 'classes')) > 0,
            `classes holds the rebuild: ${broken}`,
          );

          // #900: a script with an error of its own and a suite that fails only for depending on it.
          // The engine says the same line for each such script, and the answer gives them by path.
          // game-b's shape: the script parses and fails to compile, on an unused parameter with
          // that warning raised to an error. One that does not parse is a different line, "Could not
          // resolve class", which the engine gives each suite as an error of its own.
          const settingsBefore = readFileSync(join(projectDir, 'project.godot'), 'utf8');
          writeFileSync(
            join(projectDir, 'project.godot'),
            `${settingsBefore}\n[debug]\n\ngdscript/warnings/unused_parameter=2\n`,
          );
          mkdirSync(join(projectDir, 'leaning'));
          writeFileSync(
            join(projectDir, 'leaning', 'core.gd'),
            [
              'class_name LeaningCore',
              'extends RefCounted',
              '',
              '',
              'func weight(last: int) -> int:',
              '\treturn 1',
              '',
            ].join('\n'),
          );
          writeFileSync(
            join(projectDir, 'leaning', 'leans_test.gd'),
            [
              'extends GdUnitTestSuite',
              '',
              '',
              'func test_leans() -> void:',
              '\tassert_object(LeaningCore.new()).is_not_null()',
              '',
            ].join('\n'),
          );
          const leaning = await call(
            'project_test',
            { projectPath: projectDir, path: 'res://leaning' },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          const leaningAnswer: unknown = JSON.parse(leaning.slice(leaning.indexOf('{')));
          assert.deepEqual(
            {
              ownErrorsIn: [
                ...new Set(
                  asArray(get(leaningAnswer, 'scriptErrors')).map((error) => text(get(error, 'path'))),
                ),
              ],
              dependedLines: asArray(get(leaningAnswer, 'scriptErrors')).filter((error) =>
                text(get(error, 'message')).includes('Failed to compile depended scripts'),
              ).length,
              failedThroughDependency: get(leaningAnswer, 'failedThroughDependency'),
            },
            {
              ownErrorsIn: ['res://leaning/core.gd'],
              dependedLines: 0,
              failedThroughDependency: ['res://leaning/leans_test.gd'],
            },
            leaning,
          );
          rmSync(join(projectDir, 'leaning'), { recursive: true, force: true });
          writeFileSync(join(projectDir, 'project.godot'), settingsBefore);

          // #908: game-b's shape, a colon missing from a static function in a class_name script.
          // Every script using the class fails to resolve it and the engine prints nothing naming
          // the script itself, so its path and line come from the engine's check of it. The engine
          // places the error on the line after the missing colon, the first it could not parse.
          mkdirSync(join(projectDir, 'pattern'));
          writeFileSync(
            join(projectDir, 'pattern', 'pattern.gd'),
            [
              'class_name RegressionPattern',
              'extends RefCounted',
              '',
              '',
              'static func plain(beats: int) -> int:',
              '\treturn beats',
              '',
              '',
              'static func doubled(beats: int) -> int',
              '\treturn beats * 2',
              '',
            ].join('\n'),
          );
          writeFileSync(
            join(projectDir, 'pattern', 'hearing.gd'),
            [
              'class_name RegressionHearing',
              'extends RefCounted',
              '',
              '',
              'func beats() -> int:',
              '\treturn RegressionPattern.plain(2)',
              '',
              '',
              'func twice() -> int:',
              '\tvar pattern: RegressionPattern = RegressionPattern.new()',
              '\treturn pattern.held() * 2',
              '',
            ].join('\n'),
          );
          // #912: with unsafe access raised to an error, as game-b's project has it, the class read
          // as Variant gives this script errors that come only from the fault.
          writeFileSync(
            join(projectDir, 'project.godot'),
            `${settingsBefore}\n[debug]\n\ngdscript/warnings/unsafe_method_access=2\n`,
          );
          writeFileSync(
            join(projectDir, 'pattern', 'hearing_test.gd'),
            [
              'extends GdUnitTestSuite',
              '',
              '',
              'func test_beats() -> void:',
              '\tassert_int(RegressionHearing.new().beats()).is_equal(2)',
              '',
            ].join('\n'),
          );
          const pattern = await call(
            'project_test',
            { projectPath: projectDir, path: 'res://pattern/hearing_test.gd' },
            ENGINE_CALL_TIMEOUT_MS * 3,
          );
          const patternNote = pattern.slice(0, pattern.indexOf('{'));
          const patternAnswer: unknown = JSON.parse(pattern.slice(pattern.indexOf('{')));
          assert.deepEqual(
            asArray(get(patternAnswer, 'scriptErrors'))[0],
            {
              path: 'res://pattern/pattern.gd',
              line: 10,
              message: 'Parse Error: Unexpected "Indent" in class body.',
              declares: 'RegressionPattern',
            },
            pattern,
          );
          assert.match(
            patternNote,
            /^No tests ran: 3 scripts did not compile, and gdUnit4 runs no suite at all when one fails to load\. It could not load 2 of them while looking for suites, and the one it did not name comes first\. res:\/\/pattern\/pattern\.gd:10 Parse Error: Unexpected "Indent" in class body\. gdUnit4 did not name this script, which declares RegressionPattern\. The engine's own check of it found the error\. res:\/\/pattern\/hearing\.gd:6 could not resolve RegressionPattern because of it\. One more failed only because a script it depends on did: res:\/\/pattern\/hearing_test\.gd\. [\s\S]* more errors come only from a class that did not resolve, which the engine reads as Variant, and are under followFromUnresolved\.$/,
            pattern,
          );
          // #911: one number for one run, in the head and in the verdict beside it.
          assert.equal(get(patternAnswer, 'verdict'), 'script errors in 3 scripts, so no suite ran', pattern);
          const followed = asArray(get(patternAnswer, 'followFromUnresolved'));
          assert.ok(followed.length >= 2, pattern);
          for (const error of followed) {
            assert.equal(get(error, 'path'), 'res://pattern/hearing.gd', pattern);
            assert.match(
              text(get(error, 'message')),
              /inferred type "Variant"|Could not parse global class "RegressionPattern"/,
              pattern,
            );
          }
          assert.ok(
            followed.some((error) => Number(get(error, 'line')) === 11),
            `a line using a variable typed with the class, not only the line that failed to resolve it: ${pattern}`,
          );
          assert.deepEqual(
            asArray(get(patternAnswer, 'scriptErrors'))
              .map((error) => text(get(error, 'message')))
              .filter((message) => /inferred type "Variant"|Could not parse global class/.test(message)),
            [],
            pattern,
          );
          // What the answer carries beside them: what the run printed, without the errors listed
          // above it a second and third time.
          const patternEntries = asArray(get(patternAnswer, 'entries')).map((entry) =>
            text(get(entry, 'text')),
          );
          assert.ok(
            patternEntries.some((line) => line.startsWith('Godot Engine v')),
            pattern,
          );
          assert.deepEqual(
            patternEntries.filter((line) =>
              /Failed to compile depended scripts|Could not resolve class|Failed to load script|Script errors were detected|^\s*at res:\/\//.test(
                line,
              ),
            ),
            [],
            pattern,
          );
          rmSync(join(projectDir, 'pattern'), { recursive: true, force: true });
          writeFileSync(join(projectDir, 'project.godot'), settingsBefore);
        };
        await nothingRanAndStoppedEarly();
        await pathsAndNamedSets();
        await aPassingSuitesPrintedLines();
        await suitesThatDoNotLoad();
      },
      { GODOT_PATH: godotPath },
    );
  } finally {
    sweep(projectDir);
  }
}

/**
 * Suites named in another case are one suite where the file system ignores case, and two where it
 * does not. A null entry is called null, not an object.
 */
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

/**
 * #915: a test run says how far it has got, and keeps what it finished when it is cut off.
 *
 * game-b's tier of 110 suites ran past thirty minutes, Claude Code ended the call for sending
 * nothing in that time, and every finished suite went with it. A client asking for progress is
 * told as each suite finishes and at least once a heartbeat through a long one, a client that
 * did not ask is told nothing, a run its own timeout ends answers with what it finished, and a run
 * its client cancels leaves that in the project for the next run there to hand back once.
 */
export async function testATestRunSaysHowFarItHasGot(): Promise<void> {
  // The sentences, for each count, without an engine.
  assert.equal(finishedBeforeTheEnd(0, 0, null), '');
  assert.equal(
    finishedBeforeTheEnd(0, 0, 'res://test/c_test.gd'),
    ' Before it ended, no suite had finished and res://test/c_test.gd was running.',
  );
  assert.equal(
    finishedBeforeTheEnd(1, 1, 'res://test/c_test.gd'),
    ' Before it ended, one suite finished, with failures, and res://test/c_test.gd was running. It is under suitesFinished, with the failing cases under suitesFailing, so a run of the rest need not repeat it.',
  );
  assert.equal(
    finishedBeforeTheEnd(3, 2, null),
    ' Before it ended, 3 suites finished, 2 of them with failures. They are under suitesFinished, with the failing cases under suitesFailing, so a run of the rest need not repeat them.',
  );
  const cut: CutTestRun = {
    cutAt: '2026-10-07T01:00:00.000Z',
    paths: ['res://test'],
    suitesFinished: ['res://test/a_test.gd', 'res://test/b_test.gd'],
    suitesFailing: [{ path: 'res://test/b_test.gd', errors: 0, failures: 1, failed: ['test_fails'] }],
    suiteRunning: 'res://test/c_test.gd',
  };
  assert.equal(
    cutTestRunNote(cut),
    'The test run before this one in this project, of res://test, was cut off by its client at 2026-10-07T01:00:00.000Z after 2 suites had finished, 1 of them with failures, while res://test/c_test.gd was running. What it finished is under previousRunCut.',
  );
  assert.equal(
    cutTestRunNote({ cutAt: cut.cutAt, paths: ['res://a_test.gd', 'res://b_test.gd'] }),
    'The test run before this one in this project, of res://a_test.gd, res://b_test.gd, was cut off by its client at 2026-10-07T01:00:00.000Z before any suite had finished. What it finished is under previousRunCut.',
  );
  const carried = withPreviousCut(
    {
      content: [
        { type: 'text', text: 'All 3 tests passed.' },
        { type: 'text', text: '{"passed": true}' },
      ],
    },
    cut,
  );
  assert.equal(carried.content[0]?.text, `All 3 tests passed. ${cutTestRunNote(cut)}`);
  assert.deepEqual(JSON.parse(carried.content[1]?.text ?? ''), { passed: true, previousRunCut: cut });
  // A passing run answers in JSON alone, so the sentence goes ahead of it rather than onto it.
  const alone = withPreviousCut({ content: [{ type: 'text', text: '{"passed": true}' }] }, cut);
  assert.deepEqual(
    alone.content.map((part) => part.text),
    [cutTestRunNote(cut), answerJson({ passed: true, previousRunCut: cut })],
  );
  // The scripts a run covered that have no .uid sidecar yet, which a gate tracking them fails on:
  // a suite named, anything in a directory named, and nothing outside them or merely sharing a prefix.
  assert.deepEqual(
    withoutUidUnder(
      [
        'test/new_test.gd',
        'test/deep/helper.gd',
        'tests/other_test.gd',
        'core/game.gd',
        'suites/one_test.gd',
      ],
      ['res://test', 'res://suites/one_test.gd'],
    ),
    ['res://test/new_test.gd', 'res://test/deep/helper.gd', 'res://suites/one_test.gd'],
  );
  const flagged = withUidsMissing({ content: [{ type: 'text', text: '{"passed": true}' }] }, [
    'res://test/a_test.gd',
  ]);
  assert.deepEqual(JSON.parse(flagged.content[0]?.text ?? ''), {
    passed: true,
    uidsMissing: ['res://test/a_test.gd'],
    uidsNote:
      'This script has no .uid sidecar yet: the engine writes one when it imports the project, and this run had nothing to import, so a check that tracks the sidecars fails on it. project_import refresh_uids writes them.',
  });
  assert.match(
    String(
      get(
        JSON.parse(
          withUidsMissing({ content: [{ type: 'text', text: '{}' }] }, ['res://a.gd', 'res://b.gd'])
            .content[0]?.text ?? '',
        ),
        'uidsNote',
      ),
    ),
    /^These scripts have no \.uid sidecar yet: .* fails on them\./,
  );

  const kept = mkdtempSync(join(tmpdir(), 'gdharness-cut-run-'));
  try {
    assert.equal(takeCutTestRun(kept), null, 'nothing kept in a project no run was cut in');
    keepCutTestRun(kept, cut);
    assert.deepEqual(takeCutTestRun(kept), cut);
    assert.equal(takeCutTestRun(kept), null, 'handed back once');
    mkdirSync(join(kept, '.godot', 'gdharness-reports'), { recursive: true });
    writeFileSync(join(kept, '.godot', 'gdharness-reports', 'cut-run.json'), '{"cutAt": 5, "paths": "x"}');
    assert.equal(takeCutTestRun(kept), null, 'a record of the wrong shape is not handed back');
    assert.equal(existsSync(join(kept, '.godot', 'gdharness-reports', 'cut-run.json')), false, 'and goes');
  } finally {
    rmSync(kept, { recursive: true, force: true });
  }

  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test run progress regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-test-progress-'));
  const server = new ServerProcess({ env: { GODOT_PATH: godotPath, GDHARNESS_HEARTBEAT_MS: '2000' } });
  const answerOf = (response: JsonRpcMessage): { note: string; json: unknown } => {
    const content = contentOf(response) ?? [];
    const json = content.findLast((part) => part.text?.startsWith('{') === true)?.text;
    return {
      note: content[0]?.text ?? '',
      json:
        json === undefined
          ? assert.fail(`no JSON in ${JSON.stringify(content)}`)
          : jsonOf(json, 'project_test'),
    };
  };
  const progressFor = (token: string): { progress: number; message: string }[] =>
    server.notifications
      .filter((message) => message.method === 'notifications/progress')
      .map((message) => (isRecord(message.params) ? message.params : {}))
      .filter((params) => params['progressToken'] === token)
      .map((params) => ({ progress: Number(params['progress']), message: text(params['message']) }));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="TestProgress"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'test'));
    const suite = (name: string, seconds: number, passes: boolean): void => {
      writeFileSync(
        join(projectDir, 'test', `${name}_test.gd`),
        [
          'extends GdUnitTestSuite',
          '',
          '',
          `func test_${passes ? 'holds' : 'fails'}() -> void:`,
          `\tawait get_tree().create_timer(${seconds.toFixed(1)}).timeout`,
          `\tassert_int(1).is_equal(${passes ? 1 : 2})`,
          '',
        ].join('\n'),
      );
    };
    // b's two seconds are what give the progress ticker, once a second, a finished suite to report
    // before the run ends. a's guard nothing, so it is over at once.
    suite('a', 0.1, true);
    suite('b', 2, false);
    suite('c', 120, true);
    const a = 'res://test/a_test.gd';
    const b = 'res://test/b_test.gd';
    const c = 'res://test/c_test.gd';
    await server.initialize('regression-test');

    // Asked for: told as each suite finishes, with a number that only goes up.
    const asked = await server.request(
      'tools/call',
      {
        name: 'project_test',
        arguments: { projectPath: projectDir, path: [a, b] },
        _meta: { progressToken: 'two' },
      },
      ENGINE_CALL_TIMEOUT_MS * 3,
    );
    assert.equal(get(answerOf(asked).json, 'verdict'), 'failures', JSON.stringify(asked));
    const told = progressFor('two');
    assert.ok(told.length >= 1, JSON.stringify(server.notifications));
    for (const [at, each] of told.entries()) {
      assert.ok(
        at === 0 || each.progress > (told[at - 1]?.progress ?? 0),
        `progress only goes up: ${JSON.stringify(told)}`,
      );
    }
    assert.ok(
      told.some((each) => /^(One suite has|2 suites have) finished/.test(each.message)),
      `a finished suite is counted: ${JSON.stringify(told)}`,
    );
    // Its own timeout: the answer says what had finished and what was running. Asked with no
    // progress token, over a run that finishes a suite and runs past a heartbeat, so it is told
    // nothing where it would have been told twice.
    const before = server.notifications.length;
    const timed = answerOf(
      await server.request(
        'tools/call',
        { name: 'project_test', arguments: { projectPath: projectDir, path: [a, c], timeoutMs: 15_000 } },
        ENGINE_CALL_TIMEOUT_MS * 3,
      ),
    );
    assert.deepEqual(
      { finished: get(timed.json, 'suitesFinished'), running: get(timed.json, 'suiteRunning') },
      { finished: [a], running: c },
      timed.note,
    );
    assert.match(
      timed.note,
      /Before it ended, one suite finished, and res:\/\/test\/c_test\.gd was running\. It is under suitesFinished/,
    );
    assert.equal(
      server.notifications.slice(before).filter((message) => message.method === 'notifications/progress')
        .length,
      0,
      'a call with no progress token is sent no progress',
    );

    await aRunCutOffByItsClientKeepsWhatItFinished({ server, projectDir, answerOf, progressFor, a, b, c });
  } finally {
    await server.stop();
    sweep(projectDir);
  }
}

/** What the test run progress case hands the stretch after the first two runs. */
interface TestRunProgressFixture {
  server: ServerProcess;
  projectDir: string;
  answerOf: (response: JsonRpcMessage) => { note: string; json: unknown };
  progressFor: (token: string) => { progress: number; message: string }[];
  a: string;
  b: string;
  c: string;
}

/** A run cut off by its client is told through the long suite, its finish is kept, and the next run carries it and the missing sidecar. */
async function aRunCutOffByItsClientKeepsWhatItFinished(fixture: TestRunProgressFixture): Promise<void> {
  const { server, projectDir, answerOf, progressFor, a, b, c } = fixture;
  // Cut off by its client: told through the long suite, and what it finished kept for the next run.
  const id = server.nextRequestId;
  void server
    .request(
      'tools/call',
      {
        name: 'project_test',
        arguments: { projectPath: projectDir, path: [a, b, c] },
        _meta: { progressToken: 'cut' },
      },
      ENGINE_CALL_TIMEOUT_MS * 4,
    )
    .catch(() => {
      // A cancelled call is not answered. The next call is where its leftovers come back.
    });
  const inTheLongOne = (each: { message: string }): boolean =>
    each.message.startsWith('2 suites have finished, 1 with failures, running res://test/c_test.gd');
  for (let waited = 0; waited < 90_000 && progressFor('cut').filter(inTheLongOne).length < 2; waited += 500) {
    await delay(500);
  }
  assert.ok(
    progressFor('cut').filter(inTheLongOne).length >= 2,
    `told again through a suite that takes long, with nothing finishing: ${JSON.stringify(progressFor('cut'))}`,
  );
  server.notify('notifications/cancelled', { requestId: id, reason: 'the caller stopped waiting' });
  const keptAt = join(projectDir, '.godot', 'gdharness-reports', 'cut-run.json');
  for (let waited = 0; waited < 20_000 && !existsSync(keptAt); waited += 250) {
    await delay(250);
  }
  assert.ok(existsSync(keptAt), 'a cancelled run keeps what it finished in the project');
  const next = answerOf(
    await server.request(
      'tools/call',
      { name: 'project_test', arguments: { projectPath: projectDir, path: a } },
      ENGINE_CALL_TIMEOUT_MS * 3,
    ),
  );
  const previous = get(next.json, 'previousRunCut');
  assert.deepEqual(
    {
      paths: get(previous, 'paths'),
      finished: get(previous, 'suitesFinished'),
      failing: get(previous, 'suitesFailing'),
      running: get(previous, 'suiteRunning'),
    },
    {
      paths: [a, b, c],
      finished: [a, b],
      failing: [{ path: b, errors: 0, failures: 1, failed: ['test_fails'] }],
      running: c,
    },
    next.note,
  );
  assert.match(
    next.note,
    /The test run before this one in this project, of res:\/\/test\/a_test\.gd, res:\/\/test\/b_test\.gd, res:\/\/test\/c_test\.gd, was cut off by its client at \S+ after 2 suites had finished, 1 of them with failures, while res:\/\/test\/c_test\.gd was running\. What it finished is under previousRunCut\.$/,
  );
  // A suite written since the last import, so it has no .uid sidecar, which a gate that tracks them
  // fails on later. The runs above imported gdUnit4's icons first and gave every suite one then.
  rmSync(join(projectDir, 'test', 'a_test.gd.uid'), { force: true });
  const after = answerOf(
    await server.request(
      'tools/call',
      { name: 'project_test', arguments: { projectPath: projectDir, path: a } },
      ENGINE_CALL_TIMEOUT_MS * 3,
    ),
  );
  assert.equal(get(after.json, 'verdict'), 'passed', after.note);
  assert.equal(get(after.json, 'previousRunCut'), undefined, 'handed back once');
  // Nothing was behind, so nothing was imported: the run names it, and stops once the sidecar is
  // there.
  assert.equal(get(after.json, 'importedFirst'), undefined, after.note);
  assert.deepEqual(get(after.json, 'uidsMissing'), [a], after.note);
  writeFileSync(join(projectDir, 'test', 'a_test.gd.uid'), 'uid://b1gdharnesstest\n');
  const minted = answerOf(
    await server.request(
      'tools/call',
      { name: 'project_test', arguments: { projectPath: projectDir, path: a } },
      ENGINE_CALL_TIMEOUT_MS * 3,
    ),
  );
  assert.equal(get(minted.json, 'verdict'), 'passed', minted.note);
  assert.equal(get(minted.json, 'uidsMissing'), undefined, `and with the sidecar, nothing: ${minted.note}`);
}
