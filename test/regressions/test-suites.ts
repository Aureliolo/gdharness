import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ToolResponse } from '../../src/answer-json.js';
import { withCallSignal } from '../../src/call-signal.js';
import { eachScript } from '../../src/class-cache.js';
import type { CutTestRun } from '../../src/cut-test-run.js';
import { keepCutTestRun, takeCutTestRun } from '../../src/cut-test-run.js';
import { HIDDEN_DESKTOP, windowedDesktop } from '../../src/desktop.js';
import { docCacheCrash, placeEmptyScriptDocs, scriptDocCachePath } from '../../src/doc-cache.js';
import { inTurns, roomFor } from '../../src/engine-launch.js';
import { Refusal } from '../../src/errors.js';
import { GameLog } from '../../src/game-log.js';
import { isLibraryCopy } from '../../src/library-copies.js';
import { bytesOf, entriesOf, contentOf as listedContentOf, statOf } from '../../src/listed-reads.js';
import type { TestEnginePlan } from '../../src/server/test-run.js';
import {
  engineRunnerOf,
  enginesOfTestRun,
  runEngines,
  windowedNeeds,
  windowNoteFor,
} from '../../src/server/test-run.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import {
  EVERY_FILE,
  EVERY_NAME,
  FILE_TIME_LAG_MS,
  reachedBySuite,
  SuiteInputs,
  walkSeen,
} from '../../src/suite-inputs.js';
import type { HandedSuite, RowShare } from '../../src/suite-judge.js';
import { judgeEngine, rowsAcross, uncollectedSaid, versionFault } from '../../src/suite-judge.js';
import type { DeclaredSuite, EnginePlan, Unit } from '../../src/suite-plan.js';
import {
  cheapestFirst,
  dealt,
  GUESS_WINDOW_SETTING,
  headlessInAWindow,
  inEngines,
  lanesOf,
  NOT_SEARCHED_SETTING,
  ProjectScripts,
  Shares,
  SPLIT_PAST_SECONDS,
  splitByWindow,
  splitPastFor,
  timesAfter,
  unitsOf,
  windowedEnginesFor,
  windowedSaid,
  windowNeedsOf,
} from '../../src/suite-plan.js';
import {
  acrossSaid,
  engineSaid,
  reachedAlsoSaid,
  roomSaid,
  sharesSaid,
  testOptionsOf,
  wholeTreeSaid,
} from '../../src/suite-run.js';
import { scriptsWithoutCases, selectTests, suiteFilesUnder } from '../../src/test-selection.js';
import {
  mergedTestAnswers,
  NOT_SUITES_NOTE,
  notSuitesVerdict,
  timeLeft,
  unmatchedSaid,
  withNotSuites,
} from '../../src/test-split.js';
import type { OperationParams } from '../../src/tool-args.js';
import { isRecord } from '../support/json-rpc.js';
import { caseLine, readRun } from '../support/regression/console-reports.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

/**
 * A suite's pass kept in one checkout is a pass in another of the same project on the same engine.
 * A game hands each checkout the shared install through a junction of its own, and the key named
 * the junction, so every cold checkout ran every suite again. A pin file named by its path did too:
 * a game keeps one in a cache outside its checkouts, which lie at different depths.
 */
export function testSuitePassesKeyAlikeInEveryCheckout(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-checkouts-'));
  try {
    const install = join(root, 'install');
    mkdirSync(install);
    writeFileSync(join(install, 'godot.exe'), 'an engine');
    const cache = join(root, 'cache', 'pins');
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'pins-1a2b.json'), '{"uv.lock": "3c4d"}');
    const checkouts = [join('code', 'game'), join('worktrees', 'game-gate', 'game')].map((name) => {
      const checkout = join(root, name);
      mkdirSync(join(checkout, '.tools'), { recursive: true });
      symlinkSync(install, join(checkout, '.tools', 'godot'), 'junction');
      mkdirSync(join(checkout, 'tools'));
      writeFileSync(join(checkout, 'tools', 'versions.json'), '{"godot": "4.7.2"}');
      return checkout;
    });
    const [gate, probe] = checkouts.map((checkout) => [
      engineSaid(join(checkout, '.tools', 'godot', 'godot.exe')),
      ...reachedAlsoSaid([
        join(checkout, 'tools', 'versions.json'),
        join(cache, 'pins-1a2b.json'),
        join(checkout, 'gone.toml'),
      ]),
    ]);
    assert.deepEqual(probe, gate, 'the same engine and pins key alike in both checkouts');
    assert.match(gate?.[0] ?? '', /install[\\/]godot\.exe\n9\n/, 'the engine named as the file it is');
    assert.deepEqual(
      gate?.slice(1),
      ['{"godot": "4.7.2"}', '{"uv.lock": "3c4d"}', 'missing'],
      'and each pin by what it holds, inside the checkout or outside',
    );
    writeFileSync(join(checkouts[1] ?? '', 'tools', 'versions.json'), '{"godot": "4.8"}');
    assert.notDeepEqual(
      reachedAlsoSaid([join(checkouts[1] ?? '', 'tools', 'versions.json')]),
      gate.slice(1, 2),
      'while a pin that differs keys apart',
    );
    // A folder is keyed by the files in it, where it used to end the run.
    const folder = join(checkouts[1] ?? '', 'tools');
    const [before] = reachedAlsoSaid([folder]);
    assert.ok(before?.includes('versions.json\n{"godot": "4.8"}'), `a folder is every file in it: ${before}`);
    writeFileSync(join(folder, 'extra.json'), '{}');
    assert.notEqual(reachedAlsoSaid([folder])[0], before, 'and a file added to it keys apart');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * A suite is found under any spelling of its path the file system accepts, and a folder under any
 * trailing slash. Folders kept out of a search are named with or without `res://`.
 *
 * Windows opens `Tests/A_Test.gd` for `tests/a_test.gd`, and the script map is keyed as the disk spells
 * it, so a suite asked for in another letter case read as holding no case.
 */
export function testASuiteIsFoundUnderAnySpellingOfItsPath(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-spelled-'));
  const cases = (...names: string[]): string =>
    names.map((name) => `\nfunc ${name}() -> void:\n\tpass\n`).join('');
  try {
    writeTree(project, {
      'project.godot': [
        'config_version=5',
        '',
        '[gdharness]',
        '',
        'tests/not_searched=PackedStringArray("tests/bench")',
        '',
      ].join('\n'),
      'tests/a_test.gd': `extends GdUnitTestSuite\n${cases('test_a', 'test_ab')}`,
      'tests/bench/b_test.gd': `extends GdUnitTestSuite\n${cases('test_bench')}`,
    });
    assert.deepEqual(new ProjectScripts(project).notSearched, ['res://tests/bench']);
    assert.deepEqual(
      new ProjectScripts(project).suitesUnder(['res://tests']).map((one) => one.path),
      ['res://tests/a_test.gd'],
      'a folder named without res:// is kept out of the search',
    );
    assert.deepEqual(suiteFilesUnder(project, ['res://tests']), [
      'res://tests/a_test.gd',
      'res://tests/bench/b_test.gd',
    ]);
    assert.deepEqual(
      suiteFilesUnder(project, ['res://tests/']),
      suiteFilesUnder(project, ['res://tests']),
      'a trailing slash names the same folder',
    );
    const spelled = process.platform === 'win32' ? 'res://Tests/A_Test.gd' : 'res://tests/a_test.gd';
    assert.deepEqual(scriptsWithoutCases(project, [spelled]), [], 'a suite with cases is not caseless');
    assert.deepEqual(selectTests(project, [spelled], ['test_a']), {
      ok: true,
      value: {
        suites: ['res://tests/a_test.gd'],
        ignore: ['res://tests/a_test.gd:test_ab'],
        selected: [{ entry: 'test_a', suite: 'res://tests/a_test.gd', test: 'test_a' }],
      },
    });
    assert.deepEqual(selectTests(project, ['res://tests'], []), {
      ok: false,
      reason: 'tests is an empty list: name a case, or leave tests out to run every one.',
    });
    assert.deepEqual(selectTests(project, ['res://tests'], ['test_a', ' ']), {
      ok: false,
      reason: 'tests[1] is not a case name: give "test_name" or "suite:test_name".',
    });
    assert.deepEqual(selectTests(project, ['res://tests/empty'], ['test_a']), {
      ok: false,
      reason:
        'No suite under res://tests/empty has a case test_a: none of them declares a func test_ at the top level.',
    });
    assert.deepEqual(selectTests(project, ['res://tests/a_test.gd'], ['test_aa']), {
      ok: false,
      reason:
        'No suite under res://tests/a_test.gd has a case test_aa. The cases there are a_test:test_a, a_test:test_ab.',
    });
    if (process.platform === 'win32') {
      assert.deepEqual(
        suiteFilesUnder(project, ['res://Tests']),
        ['res://tests/a_test.gd', 'res://tests/bench/b_test.gd'],
        'a folder in another letter case holds the suites the disk spells in its own',
      );
      assert.deepEqual(
        new ProjectScripts(project).suitesUnder(['res://Tests']).map((one) => one.path),
        ['res://tests/a_test.gd'],
        'and the folders kept out stay out',
      );
    }
  } finally {
    sweep(project);
  }
}

/**
 * A script extending an inner class of another script is a suite when that inner class is one.
 *
 * `extends Outer.InnerSuite` was read as `extends Outer`, so a suite built on an inner base suite was
 * called no suite, and a script extending an inner helper of a suite class was called a suite with
 * cases it does not run.
 */
export function testAnInnerClassBaseIsFollowedToTheInnerClass(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-inner-base-'));
  const cases = (...names: string[]): string =>
    names.map((name) => `\nfunc ${name}() -> void:\n\tpass\n`).join('');
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'tests/inner_base.gd': `class_name Outer\nextends RefCounted\n\nclass InnerSuite extends GdUnitTestSuite:\n\tfunc test_from_inner() -> void:\n\t\tpass\n\nclass Deeper extends InnerSuite:\n\tpass\n`,
      'tests/inner_test.gd': `extends Outer.InnerSuite\n${cases('test_mine')}`,
      'tests/holder.gd': `class_name SuiteHolder\nextends GdUnitTestSuite\n\nclass Helper extends RefCounted:\n\tpass\n${cases('test_holder')}`,
      'tests/helper_child.gd': `extends SuiteHolder.Helper\n${cases('test_not_run')}`,
      'tests/missing_test.gd': `extends Outer.NoSuchClass\n${cases('test_lost')}`,
    });
    const scripts = new ProjectScripts(project);
    assert.deepEqual(
      scripts.suitesUnder(['res://tests']).map((one) => [one.path, one.cases]),
      [
        ['res://tests/holder.gd', ['test_holder']],
        ['res://tests/inner_test.gd', ['test_from_inner', 'test_mine']],
      ],
      'the inner suite is the base, with its cases, and an inner helper of a suite class is not',
    );
    assert.deepEqual(
      scripts.uncollectedUnder(['res://tests']),
      [
        { path: 'res://tests/helper_child.gd', cases: ['test_not_run'] },
        { path: 'res://tests/missing_test.gd', cases: ['test_lost'] },
      ],
      'and a script whose base is no suite is named as one gdUnit4 never runs',
    );
  } finally {
    sweep(project);
  }
}

/**
 * Suites are found from the scripts and dealt to engines by what their cases cost.
 *
 * A suite is a script whose chain of bases reaches gdUnit4's, by name, by path or relative path, and
 * which declares a case or inherits one. gdUnit4 itself finds cases through the script's method
 * list, which holds the inherited ones. A suite costing more than the split goes out case by case,
 * except one needing a window, since those all share the one windowed engine.
 */
/**
 * A suite declaring GDHARNESS_ACCESSIBILITY, itself, through a base or through a class's constant,
 * is dealt to the windowed engine, which alone starts with the tree on. One that also says it runs
 * headless is refused, since the tree needs a window.
 */
/**
 * A project_test run of a mixed set is cut into a windowed engine and a headless one after `ignore`
 * and `tests` are applied, keeps every refusal of a single run, says what an engine without a report
 * said, and is one call for time and for a cut-off.
 */
export function testAMixedSetIsCutIntoEnginesAfterWhatIsLeftOut(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cut-engines-'));
  const suite = (window: string, funcs: string[]): string =>
    [
      'extends GdUnitTestSuite',
      '',
      ...(window === '' ? [] : [`const GDHARNESS_NEEDS_WINDOW: bool = ${window}`, '']),
      ...funcs.flatMap((func) => ['', `func ${func}() -> void:`, '\tassert_bool(true).is_true()', '']),
    ].join('\n');
  writeTree(project, {
    'project.godot': 'config_version=5\n',
    'addons/gdUnit4/plugin.cfg': '[plugin]\n',
    'addons/gdUnit4/src/core/runners/GdUnitTestCIRunner.gd': 'extends Node\n',
    'tests/menu_test.gd': suite('true', ['test_menu']),
    'tests/stood_test.gd': suite('false', ['test_stood', 'test_stood_two']),
    'tests/plain_test.gd': suite('', ['test_plain']),
  });
  const folder = (args: Record<string, unknown>): ReturnType<typeof enginesOfTestRun> =>
    enginesOfTestRun(project, ['res://tests'], args);
  const kept = process.env['GDHARNESS_SUITE_FILES_ONLY'];
  try {
    const plain = folder({});
    assert.deepEqual(
      plain?.halves.map((half) => half['path']),
      [['res://tests/menu_test.gd'], ['res://tests/plain_test.gd', 'res://tests/stood_test.gd']],
      'a folder holding both kinds is two engines, the windowed one first',
    );
    // A single run refuses a folder when only suite files may be named, and a cut run has to as well.
    process.env['GDHARNESS_SUITE_FILES_ONLY'] = '1';
    assert.equal(folder({}), null, 'the refusal is left to the single run, before any cut');
    delete process.env['GDHARNESS_SUITE_FILES_ONLY'];

    // Cases left out by ignore leave a kind with nothing to run, and that kind gets no engine.
    const named = (...entries: string[]): ReturnType<typeof enginesOfTestRun> =>
      enginesOfTestRun(project, ['res://tests/menu_test.gd', 'res://tests/stood_test.gd'], {
        ignore: entries,
      });
    assert.equal(
      named('stood_test:test_stood', 'stood_test:test_stood_two'),
      null,
      'every case of the headless kind left out by name leaves one windowed engine',
    );
    assert.equal(named('tests/stood'), null, 'as does a piece of its path');
    assert.equal(
      named('menu_test:test_menu'),
      null,
      'and the windowed kind left out leaves one engine, which the single run gives no window',
    );
    assert.equal(named('stood_test:test_stood')?.halves.length, 2, 'a case left in each kind is two engines');
    assert.equal(
      named('stood_test:test_stood:1')?.halves.length,
      2,
      'one row of a case leaves the case in the kind',
    );

    // A case asked for by name in a script that is no suite is handed to no engine, and answered as
    // not run, since an engine refuses a script that is no suite.
    writeTree(project, {
      'tests/helper_cases.gd': 'extends Node\n\n\nfunc test_helper() -> void:\n\tpass\n',
    });
    const asked = folder({
      tests: ['helper_cases:test_helper', 'menu_test:test_menu', 'stood_test:test_stood'],
    });
    assert.deepEqual(
      asked?.halves.map((half) => [half['path'], half['tests']]),
      [
        [['res://tests/menu_test.gd'], ['res://tests/menu_test.gd:test_menu']],
        [['res://tests/stood_test.gd'], ['res://tests/stood_test.gd:test_stood']],
      ],
      'the script that is no suite is handed to no engine',
    );
    assert.deepEqual(asked.notRun, ['helper_cases:test_helper'], 'and its case is named as not run');
    // A folder run names the scripts left out, to fail the run as a single run does.
    assert.equal(folder({})?.notSuites.length, 1, 'a folder run names the one script that is no suite');
  } finally {
    if (kept === undefined) {
      delete process.env['GDHARNESS_SUITE_FILES_ONLY'];
    } else {
      process.env['GDHARNESS_SUITE_FILES_ONLY'] = kept;
    }
  }

  const failedAnswer = {
    passed: false,
    verdict: 'passed',
    note: `${unmatchedSaid(['stood_test:test_stood'])} Other.`,
    ignoreUnmatched: ['stood_test:test_stood'],
  };
  const matched = { passed: true, verdict: 'passed', ignored: ['stood_test:test_stood'] };
  const mixed = mergedTestAnswers([failedAnswer, matched], ['windowed', 'headless']);
  assert.ok(
    !String(mixed['note']).includes('left nothing out'),
    'an entry one engine matched is not said unmatched',
  );
  assert.equal(mixed['ignoreUnmatched'], undefined);
  const dead = mergedTestAnswers(
    [
      { passed: false, hung: false, timedOut: true, arguments: ['--resolution', '1x1'], note: 'a' },
      { passed: false, hung: true, timedOut: true, arguments: ['--headless'], note: 'b' },
    ],
    ['windowed', 'headless'],
  );
  assert.equal(dead['hung'], true, 'hung when either engine hung');
  assert.deepEqual(
    dead['arguments'],
    { windowed: ['--resolution', '1x1'], headless: ['--headless'] },
    'each command line apart, under its engine',
  );
  const failing: Record<string, unknown> = { passed: true, verdict: 'passed', note: 'Ran.' };
  withNotSuites(failing, ['helper_cases.gd declares cases']);
  assert.deepEqual(
    [failing['passed'], failing['verdict'], failing['notSuites']],
    [false, notSuitesVerdict(1), ['helper_cases.gd declares cases']],
    'passed and the verdict agree',
  );
  assert.ok(String(failing['note']).includes(NOT_SUITES_NOTE), 'and the note says what was left out');

  // One limit for the call: the second engine gets what the first left.
  assert.equal(timeLeft(600_000, 1000, 61_000), 540_000);
  assert.equal(timeLeft(1000, 0, 5000), 0, 'and never a made-up floor');
  rmSync(project, { recursive: true, force: true });
}

/**
 * A run cut into engines, driven through runEngines with an engine that answers what it is told, so
 * the wiring of every part of the merged answer is held without a window.
 */
export async function testACutRunIsDrivenThroughItsEngines(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cut-driven-'));
  const windowedPath = 'res://tests/menu_test.gd';
  const headlessPaths = ['res://tests/plain_test.gd', 'res://tests/stood_test.gd'];
  const plan = (extra: Partial<TestEnginePlan> = {}): TestEnginePlan => ({
    halves: [{ path: [windowedPath] }, { path: headlessPaths }],
    notSuites: [],
    notRun: [],
    root,
    ...extra,
  });
  const reply = (...parts: Array<string | Record<string, unknown>>): ToolResponse => ({
    content: parts.map((part) => ({
      type: 'text',
      text: typeof part === 'string' ? part : JSON.stringify(part),
    })),
  });
  const driven = (
    answers: ToolResponse[],
    options: { aborted?: (call: number) => boolean; clock?: number[]; during?: (call: number) => void } = {},
  ): { seen: OperationParams[]; run: () => Promise<ToolResponse> } => {
    const seen: OperationParams[] = [];
    const clock = options.clock ?? [0];
    let ticks = 0;
    return {
      seen,
      run: async () =>
        await runEngines(
          plan(),
          { timeoutMs: 20_000 },
          {
            run: (given) => {
              seen.push(given);
              options.during?.(seen.length);
              return Promise.resolve(answers[seen.length - 1] ?? reply({ passed: true }));
            },
            aborted: () => options.aborted?.(seen.length) ?? false,
            now: () => clock[Math.min(ticks++, clock.length - 1)] ?? 0,
          },
        ),
    };
  };
  const jsonOfLast = (response: ToolResponse): Record<string, unknown> => {
    const last = response.content.at(-1);
    const parsed: unknown = JSON.parse(last?.type === 'text' ? last.text : '{}');
    return isRecord(parsed) ? parsed : {};
  };

  // The explanations of an engine without a report, and the flags and command lines of both.
  const ended = driven([
    reply('The engine stopped in X.', {
      passed: false,
      verdict: 'timed out',
      hung: false,
      timedOut: false,
      silentForMs: 20,
      arguments: ['--w'],
    }),
    reply('The engine hung in Y.', {
      passed: false,
      verdict: 'timed out; hung',
      hung: true,
      timedOut: true,
      silentForMs: 30,
      arguments: ['--h'],
    }),
  ]);
  const dead = await ended.run();
  assert.deepEqual(
    dead.content.slice(0, -1).map((part) => (part.type === 'text' ? part.text : '')),
    ['The windowed engine: The engine stopped in X.', 'The headless engine: The engine hung in Y.'],
    'each engine without a report keeps its explanation, named for the engine',
  );
  const deadJson = jsonOfLast(dead);
  assert.deepEqual(
    [deadJson['hung'], deadJson['timedOut'], deadJson['silentForMs'], deadJson['arguments']],
    [true, true, 30, { windowed: ['--w'], headless: ['--h'] }],
    'hung and timed out when either was, the longest silence, and the command lines apart',
  );

  // A folder's non-suite scripts and the cases asked for in one fail the run as a single run does.
  const failed = await runEngines(
    plan({ notSuites: ['helper_cases.gd declares cases'], notRun: ['helper_cases:test_helper'] }),
    {},
    {
      run: () => Promise.resolve(reply({ passed: true, verdict: 'passed', tests: 1 })),
      aborted: () => false,
      now: () => 0,
    },
  );
  const failedJson = jsonOfLast(failed);
  assert.deepEqual(
    [
      failedJson['passed'],
      failedJson['verdict'],
      failedJson['notSuites'],
      failedJson['testsNotRun'],
      failedJson['engines'],
    ],
    [
      false,
      `${notSuitesVerdict(1)}; not run: helper_cases:test_helper`,
      ['helper_cases.gd declares cases'],
      ['helper_cases:test_helper'],
      2,
    ],
    'a script that is no suite and a case asked for in one are failures, with the verdict saying so',
  );

  // One limit for the call: the second engine gets what the first, its rebuild and its import left.
  const timed = driven([reply({ passed: true, tests: 1 }), reply({ passed: true, tests: 1 })], {
    clock: [1000, 1000, 13_000],
  });
  await timed.run();
  assert.deepEqual(
    timed.seen.map((call) => call['timeoutMs']),
    [20_000, 8000],
    'the second engine is handed what is left of the call, and the first the whole of it',
  );

  // With almost none left the headless engine is not started, and the answer says why in the caller's number.
  const spent = driven([reply({ passed: false, verdict: 'timed out', tests: 0 })], { clock: [0, 0, 19_000] });
  const spentAnswer = jsonOfLast(await spent.run());
  assert.equal(spent.seen.length, 1, 'no second engine is started');
  assert.deepEqual(spentAnswer['suitesNotRun'], headlessPaths, 'its suites are named as not run');
  assert.equal(
    spentAnswer['verdict'],
    'timed out; the headless engine was not started: only 1000 ms of the timeoutMs of 20000 ms was left, and an engine needs 5000 ms to start',
    'the verdict says what was left and what an engine needs, in the caller own numbers',
  );
  assert.doesNotMatch(JSON.stringify(spentAnswer), /\b1 ms\b/, 'no sentence blames a limit of 1 ms');
  assert.equal(spentAnswer['engines'], 1, 'one engine ran');
  assert.match(
    String(spentAnswer['note']),
    /^Ran as one engine, the windowed one\. The headless suites were not started\./,
    'and the note does not say two engines ran',
  );
  assert.doesNotMatch(String(spentAnswer['note']), /two engines/);

  // A cut inside the headless engine keeps the windowed engine's results beside what is not yet run.
  const cutInside = driven(
    [
      reply({
        passed: false,
        verdict: '1 failed',
        failed: [{ path: windowedPath, name: 'test_menu', status: 'failed' }],
        suites: [{ path: windowedPath, failures: 1, errors: 0 }],
      }),
      reply({ passed: false, verdict: 'cut' }),
    ],
    {
      aborted: (call) => call === 2,
      during: (call) => {
        if (call === 2) {
          keepCutTestRun(root, {
            cutAt: new Date(Date.now() + 5).toISOString(),
            paths: headlessPaths,
            suitesFinished: [headlessPaths[0] ?? ''],
            suiteRunning: headlessPaths[1] ?? '',
          });
        }
      },
      clock: [Date.now()],
    },
  );
  await cutInside.run();
  const record = takeCutTestRun(root);
  assert.ok(record !== null, 'a record is kept');
  assert.deepEqual(record.paths, [windowedPath, ...headlessPaths], 'every suite of the call is named');
  assert.deepEqual(
    record.suitesFinished,
    [windowedPath, headlessPaths[0]],
    'the windowed engine finished, and so did the headless suite before the cut',
  );
  assert.deepEqual(
    record.suitesFailing?.map((suite) => [suite.path, suite.failed]),
    [[windowedPath, ['test_menu']]],
    'and the windowed engine failures are kept',
  );
  assert.equal(record.suiteRunning, headlessPaths[1], 'with the suite that was running');

  // A cut after the windowed engine answered whole keeps the headless suites not yet run.
  const between = driven([reply({ passed: true, tests: 1 })], { aborted: () => true, clock: [Date.now()] });
  await between.run();
  assert.equal(between.seen.length, 1, 'the headless engine never starts');
  const betweenRecord = takeCutTestRun(root);
  assert.ok(betweenRecord !== null, 'a record is kept');
  assert.deepEqual(betweenRecord.paths, [windowedPath, ...headlessPaths]);
  assert.deepEqual(betweenRecord.suitesFinished, [windowedPath]);

  // A record an earlier cut call left stays when this call is cut as its last engine answers.
  const earlier: CutTestRun = { cutAt: '2000-01-01T00:00:00.000Z', paths: ['res://tests/old_test.gd'] };
  keepCutTestRun(root, earlier);
  const lastCut = driven([reply({ passed: true, tests: 1 }), reply({ passed: true, tests: 1 })], {
    aborted: (call) => call === 2,
    clock: [Date.now()],
  });
  await lastCut.run();
  assert.deepEqual(takeCutTestRun(root), earlier, 'the earlier record is kept as a single run keeps it');

  // A path that was not there is not a suite that finished.
  const gone = 'res://tests/gone_test.gd';
  await runEngines(
    plan({ halves: [{ path: [windowedPath, gone] }, { path: headlessPaths }] }),
    {},
    {
      run: () => Promise.resolve(reply({ passed: false, missing: [gone] })),
      aborted: () => true,
      now: () => 0,
    },
  );
  assert.deepEqual(takeCutTestRun(root)?.suitesFinished, [windowedPath], 'a missing path is not finished');

  // Through the runner a call is answered with: its own signal ends the run, and its clock is read.
  const spanned: unknown[] = [];
  const slowEngine = async (given: OperationParams, abort?: AbortController): Promise<ToolResponse> => {
    spanned.push(given['timeoutMs']);
    await new Promise((settle) => setTimeout(settle, 60));
    abort?.abort();
    return reply({ passed: true, tests: 1 });
  };
  await runEngines(
    plan(),
    { timeoutMs: 20_000 },
    engineRunnerOf(async (given) => await slowEngine(given)),
  );
  assert.equal(spanned[0], 20_000);
  assert.ok(Number(spanned[1]) <= 19_950, `the clock is read between engines: ${String(spanned[1])}`);
  const controller = new AbortController();
  await withCallSignal(controller.signal, async () => {
    await runEngines(
      plan(),
      { timeoutMs: 20_000 },
      engineRunnerOf(async (given) => await slowEngine(given, controller)),
    );
  });
  assert.equal(spanned.length, 3, 'the call signal ends the run before the second engine');
  assert.deepEqual(
    takeCutTestRun(root)?.paths,
    [windowedPath, ...headlessPaths],
    'and the run is kept as cut',
  );

  // A suite needing a window needs none once ignore leaves out every case it would run, by its name,
  // a piece of its path or each case by name, on a machine with a display or without one.
  const needs = {
    needing: ['res://tests/menu_test.gd'],
    headless: [],
    accessible: ['res://tests/menu_test.gd'],
  };
  const menuCases = (): readonly string[] => ['test_menu', 'test_menu_two'];
  const neededWith = (...ignore: string[]): ReturnType<typeof windowedNeeds> =>
    windowedNeeds(needs, menuCases, ignore);
  assert.deepEqual(neededWith(), {
    needing: ['res://tests/menu_test.gd'],
    accessible: ['res://tests/menu_test.gd'],
  });
  assert.deepEqual(neededWith('menu_test'), { needing: [], accessible: [] }, 'left out by name');
  assert.deepEqual(neededWith('tests/menu'), { needing: [], accessible: [] }, 'by a piece of its path');
  assert.deepEqual(
    neededWith('menu_test:test_menu', 'menu_test:test_menu_two'),
    { needing: [], accessible: [] },
    'and by every case',
  );
  assert.deepEqual(
    neededWith('menu_test:test_menu').needing,
    ['res://tests/menu_test.gd'],
    'a case left in keeps the window',
  );

  // A headless suite whose every case was left out is said to have run no case, not to have shared a window.
  const note = windowNoteFor(['res://tests/menu_test.gd'], ['res://tests/stood_test.gd'], []);
  assert.match(
    note,
    /stood_test\.gd says it runs headless, and every case of it was left out, so it ran no case in the window\.$/,
  );
  assert.doesNotMatch(note, /also declares/, 'and the reason is not an accessibility declaration');
  rmSync(root, { recursive: true, force: true });
}

export function testASuiteAskingForTheAccessibilityTreeGetsAWindowWithItOn(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-tree-'));
  const cases = (...names: string[]): string =>
    names.map((name) => `\nfunc ${name}() -> void:\n\tpass\n`).join('');
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'addons/gdUnit4/src/GdUnitTestSuite.gd': 'class_name GdUnitTestSuite\nextends Node\n',
      'shared.gd': 'class_name Shared\nextends RefCounted\nconst TREE: bool = true\n',
      'tests/tree_test.gd': `extends GdUnitTestSuite\nconst GDHARNESS_ACCESSIBILITY: bool = true\n${cases('test_t')}`,
      'tests/tree_child_test.gd': `extends "res://tests/tree_test.gd"\n${cases('test_c')}`,
      'tests/shared_test.gd': `extends GdUnitTestSuite\nconst GDHARNESS_ACCESSIBILITY: bool = Shared.TREE\n${cases('test_s')}`,
      'tests/off_test.gd': `extends "res://tests/tree_test.gd"\nconst GDHARNESS_ACCESSIBILITY := false\n${cases('test_o')}`,
      'tests/plain_test.gd': `extends GdUnitTestSuite\n${cases('test_p', 'test_q')}`,
    });
    const scripts = new ProjectScripts(project);
    const found = scripts.suitesUnder(['res://tests']);
    assert.deepEqual(
      found.map((suite) => [suite.path, suite.windowed, suite.accessible, suite.headless]),
      [
        ['res://tests/off_test.gd', false, false, false],
        ['res://tests/plain_test.gd', false, false, false],
        ['res://tests/shared_test.gd', true, true, false],
        ['res://tests/tree_child_test.gd', true, true, false],
        ['res://tests/tree_test.gd', true, true, false],
      ],
      'the tree asked for by the suite, by a base and by a class constant, and given a window; the nearest false turns it off',
    );
    assert.deepEqual(windowNeedsOf(scripts, ['res://tests']).accessible, [
      'res://tests/shared_test.gd',
      'res://tests/tree_child_test.gd',
      'res://tests/tree_test.gd',
    ]);
    const declared = new Map(found.map((suite) => [suite.path, suite.cases]));
    const plans = dealt(unitsOf(found, {}), declared, 4);
    assert.deepEqual(
      plans.map((plan) => [
        plan.windowed,
        plan.accessible,
        plan.suites.map((suite) => suite.path).toSorted(),
      ]),
      [
        [
          true,
          true,
          ['res://tests/shared_test.gd', 'res://tests/tree_child_test.gd', 'res://tests/tree_test.gd'],
        ],
        ...plans
          .filter((plan) => !plan.windowed)
          .map((plan) => [false, false, plan.suites.map((suite) => suite.path).toSorted()]),
      ],
      'only the windowed engine starts with the tree on',
    );
    assert.ok(
      plans.some((plan) => !plan.windowed),
      'and the other suites go to a headless one',
    );

    writeTree(project, {
      'tests/both_test.gd': `extends GdUnitTestSuite\nconst GDHARNESS_ACCESSIBILITY: bool = true\nconst GDHARNESS_NEEDS_WINDOW: bool = false\n${cases('test_b')}`,
    });
    assert.throws(
      () => new ProjectScripts(project).suite('res://tests/both_test.gd'),
      (error: unknown) =>
        error instanceof Refusal &&
        error.message ===
          'res://tests/both_test.gd declares GDHARNESS_ACCESSIBILITY true and GDHARNESS_NEEDS_WINDOW false. Godot builds the accessibility tree only with a window. Remove GDHARNESS_NEEDS_WINDOW, since GDHARNESS_ACCESSIBILITY already gives the suite one.',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testSuitesAreFoundAndDealtByWhatTheyCost(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-suites-'));
  const cases = (...names: string[]): string =>
    names.map((name) => `\nfunc ${name}() -> void:\n\tpass\n`).join('');
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'addons/gdUnit4/src/GdUnitTestSuite.gd': 'class_name GdUnitTestSuite\nextends Node\n',
      'tests/a_test.gd': `extends GdUnitTestSuite\n${cases('test_b', 'test_a', 'helper', 'testing_helper')}`,
      'tests/base_suite.gd': `class_name BaseSuite\nextends GdUnitTestSuite\n${cases('test_inherited')}`,
      'tests/child_test.gd': `extends BaseSuite\n${cases('test_own')}`,
      'tests/deep/path_test.gd': `extends "../base_suite.gd"\n${cases('test_by_path')}`,
      'tests/res_test.gd': `extends "res://tests/base_suite.gd"\n${cases()}`,
      'tests/helper.gd': `extends Node\n${cases('test_not_a_suite')}`,
      'tests/typo_test.gd': `extends GdUnitTestSuit\n${cases('test_t', 'helper', 'test_s')}`,
      'tests/deep/stray.gd': `extends RefCounted\n${cases('test_deep')}`,
      'tests/deep/quiet.gd': `extends RefCounted\n${cases('helper')}`,
      'tests/empty_test.gd': 'extends GdUnitTestSuite\n',
      'tests/window_test.gd': `extends GdUnitTestSuite\nconst GDHARNESS_NEEDS_WINDOW: bool = true\n${cases('test_w')}`,
      'tests/scene_test.gd': `extends GdUnitTestSuite\n\nfunc test_s() -> void:\n\tvar r := scene_runner("res://x.tscn")\n`,
      'tests/said_test.gd': `extends GdUnitTestSuite\n# scene_runner( in a comment\n${cases('test_q')}`,
      // Most suites calling the scene runner only stand a scene up, so saying so overrides the guess:
      // in the suite, in a base it extends, and over a guess made in a base.
      'tests/stood_test.gd': `extends GdUnitTestSuite\nconst GDHARNESS_NEEDS_WINDOW: bool = false\n\nfunc test_up() -> void:\n\tvar r := scene_runner("res://x.tscn")\n`,
      'tests/stood_child_test.gd': `extends "res://tests/stood_test.gd"\n\nfunc test_child() -> void:\n\tvar r := scene_runner("res://x.tscn")\n`,
      'tests/scene_child_test.gd': `extends "res://tests/scene_test.gd"\nconst GDHARNESS_NEEDS_WINDOW := false\n${cases('test_c')}`,
      'tests/quiet_test.gd': `extends GdUnitTestSuite\nconst GDHARNESS_NEEDS_WINDOW: bool = false\n${cases('test_h')}`,
      // Kept together by its own declaration, by a base's, and not when the nearest says false.
      'tests/kept_test.gd': `extends GdUnitTestSuite\nconst GDHARNESS_TOGETHER: bool = true\n${cases('test_k')}`,
      'tests/kept_child_test.gd': `extends "res://tests/kept_test.gd"\n${cases('test_kc')}`,
      'tests/parted_test.gd': `extends "res://tests/kept_test.gd"\nconst GDHARNESS_TOGETHER := false\n${cases('test_p')}`,
      'other/outside_test.gd': `extends GdUnitTestSuite\n${cases('test_elsewhere')}`,
    });
    const scripts = new ProjectScripts(project);
    const found = scripts.suitesUnder(['res://tests']);
    assert.deepEqual(
      found.map((suite) => [suite.path, suite.cases, suite.windowed, suite.headless, suite.together]),
      [
        ['res://tests/a_test.gd', ['test_a', 'test_b'], false, false, false],
        ['res://tests/base_suite.gd', ['test_inherited'], false, false, false],
        ['res://tests/child_test.gd', ['test_inherited', 'test_own'], false, false, false],
        ['res://tests/deep/path_test.gd', ['test_by_path', 'test_inherited'], false, false, false],
        ['res://tests/kept_child_test.gd', ['test_k', 'test_kc'], false, false, true],
        ['res://tests/kept_test.gd', ['test_k'], false, false, true],
        ['res://tests/parted_test.gd', ['test_k', 'test_p'], false, false, false],
        ['res://tests/quiet_test.gd', ['test_h'], false, true, false],
        ['res://tests/res_test.gd', ['test_inherited'], false, false, false],
        ['res://tests/said_test.gd', ['test_q'], false, false, false],
        ['res://tests/scene_child_test.gd', ['test_c', 'test_s'], false, true, false],
        ['res://tests/scene_test.gd', ['test_s'], true, false, false],
        ['res://tests/stood_child_test.gd', ['test_child', 'test_up'], false, true, false],
        ['res://tests/stood_test.gd', ['test_up'], false, true, false],
        ['res://tests/window_test.gd', ['test_w'], true, false, false],
      ],
      'every suite under the root, its cases own and inherited, which need a window, which say they run headless and which keep their cases together',
    );
    // A script declaring cases that is no suite runs none of them, and gdUnit4 says nothing of it.
    const noSuite = [
      { path: 'res://tests/deep/stray.gd', cases: ['test_deep'] },
      { path: 'res://tests/helper.gd', cases: ['test_not_a_suite'] },
      { path: 'res://tests/typo_test.gd', cases: ['test_s', 'test_t'] },
    ];
    assert.deepEqual(
      scripts.uncollectedUnder(['res://tests']),
      noSuite,
      'every script with cases and no suite',
    );
    assert.deepEqual(scripts.uncollectedUnder(['res://other']), [], 'and only under the roots searched');
    assert.deepEqual(
      uncollectedSaid(noSuite.slice(1)),
      [
        'res://tests/helper.gd declares test_not_a_suite and does not extend GdUnitTestSuite, directly or through what it extends, so gdUnit4 never runs it: extend GdUnitTestSuite, or take the test_ prefix off a function that is no case',
        'res://tests/typo_test.gd declares test_s, test_t and does not extend GdUnitTestSuite, directly or through what it extends, so gdUnit4 never runs them: extend GdUnitTestSuite, or take the test_ prefix off functions that are no case',
      ],
      'one sentence a script, for one case and for two',
    );
    assert.deepEqual(scripts.searchedAsTold(['res://tests', 'res://other/']), [
      'res://tests',
      'res://other/',
    ]);

    // A project keeping its benches out of every search, and its scene runner suites headless.
    writeTree(project, {
      'project.godot': [
        'config_version=5',
        '',
        '[gdharness]',
        '',
        `${NOT_SEARCHED_SETTING.slice('gdharness/'.length)}=PackedStringArray("res://tests/deep/", "res://other")`,
        `${GUESS_WINDOW_SETTING.slice('gdharness/'.length)}=false`,
        '',
      ].join('\n'),
    });
    const told = new ProjectScripts(project);
    const paths = (suites: DeclaredSuite[]): string[] => suites.map((one) => one.path);
    const under = paths(told.suitesUnder(['res://tests']));
    assert.deepEqual(
      under,
      paths(found).filter((path) => path !== 'res://tests/deep/path_test.gd'),
      'a search leaves the folders the project names out',
    );
    assert.deepEqual(paths(told.suitesUnder(['res://tests/deep'])), ['res://tests/deep/path_test.gd']);
    assert.deepEqual(
      told.uncollectedUnder(['res://tests']),
      noSuite.slice(1),
      'a folder left out of the search is left out of this too',
    );
    assert.deepEqual(
      told.uncollectedUnder(['res://tests/deep']),
      noSuite.slice(0, 1),
      'unless it is searched',
    );
    assert.deepEqual(paths(told.suitesUnder(['res://other/'])), ['res://other/outside_test.gd']);
    assert.deepEqual(
      told
        .suitesUnder(['res://tests'])
        .map((one) => [one.path, one.windowed])
        .filter(([, windowed]) => windowed),
      [['res://tests/window_test.gd', true]],
      'with the guess off, only a suite saying so needs a window',
    );
    assert.deepEqual(
      told.searchedAsTold(['res://tests/', 'res://tests/a_test.gd', 'res://tests/deep', 'res://other']),
      [...under, 'res://tests/deep', 'res://other'],
      'a directory holding a folder left out is handed as its suites, and one named inside it as it is',
    );

    const suite = (path: string, names: string[], windowed = false, headless = false, together = false) => ({
      path,
      cases: names,
      windowed,
      headless,
      together,
      accessible: false,
    });
    // Past the split and with a case timed row by row, kept whole when it says its cases belong
    // together, and dealt out case by case and row by row when it does not.
    const kept = suite('res://tests/kept_test.gd', ['test_k', 'test_l'], false, false, true);
    const keptTimes = {
      [kept.path]: { seconds: 20, cases: { test_k: 12, test_l: 8 }, rows: { test_k: [6, 6] } },
    };
    assert.deepEqual(
      [
        unitsOf([kept], keptTimes).map((unit) => [unit.cases, unit.row?.index, unit.cost]),
        unitsOf([{ ...kept, together: false }], keptTimes).map((unit) => [
          unit.cases,
          unit.row?.index,
          unit.cost,
        ]),
      ],
      [
        [[['test_k', 'test_l'], undefined, 20]],
        [
          [['test_k'], 0, 6],
          [['test_k'], 1, 6],
          [['test_l'], undefined, 8],
        ],
      ],
      'a suite keeping its cases together is one unit; the same suite saying nothing is dealt out',
    );
    const big = suite('res://tests/big_test.gd', ['test_x', 'test_y', 'test_z']);
    const edge = suite('res://tests/edge_test.gd', ['test_e', 'test_f']);
    const shown = suite('res://tests/shown_test.gd', ['test_m', 'test_n'], true);
    const small = suite('res://tests/small_test.gd', ['test_s']);
    const times = {
      [big.path]: { seconds: 12, cases: { test_x: 5, test_y: 4, test_z: 2 } },
      [edge.path]: { seconds: SPLIT_PAST_SECONDS, cases: { test_e: 5, test_f: 5 } },
      [shown.path]: { seconds: 4, cases: { test_m: 2, test_n: 2 } },
    };
    const units = unitsOf([big, edge, shown, small], times);
    assert.deepEqual(
      units.map((unit) => [unit.suite, unit.cases, unit.cost, unit.timed]),
      [
        [big.path, ['test_x'], 6, true],
        [big.path, ['test_y'], 5, true],
        [big.path, ['test_z'], 3, true],
        [edge.path, ['test_e', 'test_f'], 10, true],
        [shown.path, ['test_m', 'test_n'], 4, true],
        // Untimed: the median case, and no time around its cases, which is the median of the others.
        [small.path, ['test_s'], 4, false],
      ],
      'past the split, case by case with the time around them; at it, whole; a windowed one whole',
    );
    // 30 s of suites whole: 12, 10, 4 and the untimed one's 4.
    const four = [big, edge, shown, small];
    assert.equal(
      splitPastFor(four, times, 4),
      SPLIT_PAST_SECONDS,
      'never under the floor, past 7.5 s a share',
    );
    assert.equal(splitPastFor(four, times, 2), 15, "an engine's share of the run");
    assert.equal(splitPastFor(four, times, 0), 30, 'and the whole run for one engine, or none said');
    assert.deepEqual(
      unitsOf(four, times, splitPastFor(four, times, 2)).map((unit) => [unit.suite, unit.cases.length]),
      [
        [big.path, 3],
        [edge.path, 2],
        [shown.path, 2],
        [small.path, 1],
      ],
      'a suite within its share is kept whole, so what its cases share is built once',
    );
    const declared = new Map([big, edge, shown, small].map((s) => [s.path, s.cases]));
    const plans = dealt(units, declared, 4);
    // 32 s of units, the slowest 10 s, so four lanes. The windowed units alone in the first, then the
    // rest slowest first to the lightest lane, a tie in cost going to the suite first by path. The
    // windowed lane starts at its 4 s and the 5 s a following engine takes to start, so the other
    // three stay lighter and nothing follows it.
    assert.deepEqual(
      plans.map((plan) => [
        plan.lane,
        plan.windowed,
        plan.cost,
        plan.suites.map((s) => [s.path, s.cases]),
        plan.skipping,
      ]),
      [
        [0, true, 4, [[shown.path, ['test_m', 'test_n']]], []],
        [1, false, 10, [[edge.path, ['test_e', 'test_f']]], []],
        [2, false, 9, [[big.path, ['test_x', 'test_z']]], [`${big.path}:test_y`]],
        [
          3,
          false,
          9,
          [
            [small.path, ['test_s']],
            [big.path, ['test_y']],
          ],
          [`${big.path}:test_x`, `${big.path}:test_z`],
        ],
      ],
      'the windowed engine holding only the windowed suites, and each engine holding part of a split suite skipping the rest of it',
    );
    for (const plan of plans) {
      const held = plan.suites.flatMap((s) => s.cases.map((c) => `${s.path}:${c}`));
      assert.deepEqual(
        held.filter((entry) => plan.skipping.includes(entry)),
        [],
        'and never a case it holds',
      );
    }
    const quickly = suite('res://tests/t_test.gd', ['test_t']);
    const quickTimes = {
      [small.path]: { seconds: 1, cases: { test_s: 1 } },
      [quickly.path]: { seconds: 1, cases: { test_t: 1 } },
    };
    assert.deepEqual(
      dealt(unitsOf([small, quickly], quickTimes), declared, 4).map((plan) => plan.windowed),
      [false],
      'a few quick suites stay in one engine, with no window when none needs one',
    );
    // A slow suite split in three, the old file keeping its record under a case name it no longer
    // has and the two new files none, all went to one engine of the three asked for: priced at the
    // project's median case, the three looked like seconds of work.
    const faces = [1, 2, 3].map((part) =>
      suite(`res://tests/faces_${String(part)}_test.gd`, [
        `test_part_${String(part)}`,
        `test_fits_${String(part)}`,
      ]),
    );
    const splitTimes = {
      [faces[0]?.path ?? '']: { seconds: 262, cases: { test_every_screen_fits: 260 } },
      ...Object.fromEntries(
        [1, 2, 3, 4, 5].map((index) => [
          `res://tests/q${String(index)}_test.gd`,
          { seconds: 0.5, cases: { test_q: 0.5 } },
        ]),
      ),
    };
    const facesDeclared = new Map(faces.map((s) => [s.path, s.cases]));
    assert.deepEqual(
      dealt(unitsOf(faces, splitTimes), facesDeclared, 3).map((plan) => plan.suites.map((s) => s.path)),
      faces.map((s) => [s.path]),
      'suites with no time of their own each get an engine while there is room',
    );
    assert.equal(
      dealt(unitsOf(faces, splitTimes), facesDeclared, 2).length,
      2,
      'and no more engines than the run may have',
    );
    // A project's first run: nothing is timed, so every case costs the 0.02 s guess, and a whole
    // gate looked like one engine's work.
    const firsts = Array.from({ length: 12 }, (_, index) =>
      suite(`res://tests/f${String(index)}_test.gd`, ['test_f']),
    );
    const firstsDeclared = new Map(firsts.map((s) => [s.path, s.cases]));
    assert.equal(
      dealt(unitsOf(firsts, {}), firstsDeclared, 4).length,
      4,
      'a first run takes every engine it may have',
    );
    const timedOnce = Object.fromEntries(
      firsts.map((s) => [s.path, { seconds: 0.1, cases: { test_f: 0.1 } }]),
    );
    assert.equal(
      dealt(unitsOf(firsts, timedOnce), firstsDeclared, 4).length,
      1,
      'and once they are timed as quick, the next run of the same suites takes one',
    );
    assert.deepEqual(
      dealt(units, declared, 1).map((plan) => [plan.lane, plan.windowed, plan.cost]),
      [
        [0, true, 4],
        [0, false, 28],
      ],
      'one slot at most: the windowed engine, then a headless one running the rest',
    );
    const two = dealt(units, declared, 2);
    assert.deepEqual(
      [lanesOf(two), two.length],
      [2, 3],
      'the windowed engine takes a slot of the most, and a headless engine follows it there',
    );
    assert.deepEqual(
      [
        plans,
        dealt(units, declared, 1),
        dealt(
          units.filter((u) => u.windowed),
          declared,
          4,
        ),
        dealt(
          units.filter((u) => !u.windowed),
          declared,
          4,
        ),
      ].map(windowedSaid),
      [
        ', one of them windowed',
        ', one of them windowed and followed in its slot by a headless one',
        ', with a window',
        '',
      ],
      'the run line says which engine has the window, what follows it, and of a lone engine that it has one',
    );

    // A run whose one windowed suite is quick: kept to that suite alone with nothing after it, its
    // slot sat idle for most of the run while three engines carried 1100 s. With a headless engine
    // following it there, each of the four slots carries about a quarter.
    const unit = (name: string, cost: number, isWindowed = false, isHeadless = false): Unit => ({
      suite: `res://tests/${name}_test.gd`,
      cases: [`test_${name}`],
      cost,
      timed: true,
      windowed: isWindowed,
      accessible: false,
      headless: isHeadless,
    });
    const quick = [
      unit('scene', 18, true),
      ...[227, 200, 180, 150, 120, 100, 60, 40, 23].map((cost, index) => unit(`h${String(index)}`, cost)),
    ];
    const shared = dealt(quick, new Map(quick.map((u) => [u.suite, u.cases])), 4);
    assert.equal(lanesOf(shared), 4, 'every slot asked for is used');
    const carried = [0, 1, 2, 3].map((lane) =>
      shared.filter((plan) => plan.lane === lane).reduce((sum, plan) => sum + plan.cost, 0),
    );
    assert.ok(Math.max(...carried) < 300, `no slot carries much more than a quarter: ${carried.join(', ')}`);
    assert.deepEqual(
      shared.map((plan) => [plan.lane, plan.windowed]),
      [
        [0, true],
        [0, false],
        [1, false],
        [2, false],
        [3, false],
      ],
      'one windowed engine, and a headless one after it in its slot',
    );
    assert.deepEqual(
      shared[0]?.suites.map((s) => s.path),
      ['res://tests/scene_test.gd'],
      'the windowed unit alone in the windowed engine',
    );
    // The windowed units are never split, so when together they are the slowest, they set how many
    // engines are worth starting.
    const slow = [
      unit('menu', 60, true),
      ...[10, 10, 10, 10, 10, 10].map((cost, index) => unit(`s${String(index)}`, cost)),
    ];
    assert.deepEqual(
      dealt(slow, new Map(slow.map((u) => [u.suite, u.cases])), 4).map((plan) => [plan.windowed, plan.cost]),
      [
        [true, 60],
        [false, 60],
      ],
      'two engines as busy as the windowed suite, rather than four with three of them waiting on it',
    );
    // A suite saying it runs headless is dealt as one declaring nothing, since neither is ever dealt
    // to the windowed engine: a suite sizing the root viewport got the window's size there and failed.
    const said = [
      unit('scene', 18, true),
      ...[227, 200, 180, 150, 120, 100, 60, 40, 23].map((cost, index) =>
        unit(`h${String(index)}`, cost, false, true),
      ),
    ];
    const shape = (dealtPlans: readonly EnginePlan[]): unknown[] =>
      dealtPlans.map((plan) => [plan.lane, plan.windowed, plan.suites.map((s) => s.path)]);
    assert.deepEqual(
      shape(dealt(said, new Map(said.map((u) => [u.suite, u.cases])), 4)),
      shape(shared),
      'the declared ones dealt as those declaring nothing',
    );
    assert.deepEqual(
      unitsOf(
        [
          suite(big.path, big.cases, false, true),
          suite(small.path, small.cases, false, true),
          suite(edge.path, edge.cases),
        ],
        times,
      ).map((u) => [u.suite, u.cases.length, u.headless]),
      [
        [big.path, 1, true],
        [big.path, 1, true],
        [big.path, 1, true],
        [small.path, 1, true],
        [edge.path, 2, false],
      ],
      'saying it runs headless holds for a suite whole and for each case of one split',
    );
    // A few quick suites take one slot: the windowed engine runs only the one needing a window, since
    // a suite reading the keyboard layout or the screen passed or failed by where it was dealt, and a
    // headless engine follows it with the rest, whether they declare anything or not.
    const lone = [unit('menu', 1, true), unit('stood', 1, false, true), unit('plain', 1)];
    const loneDeclared = new Map(lone.map((u) => [u.suite, u.cases]));
    for (const most of [4, 1]) {
      const apart = dealt(lone, loneDeclared, most);
      assert.deepEqual(
        apart.map((plan) => [plan.lane, plan.windowed, plan.suites.map((s) => s.path)]),
        [
          [0, true, ['res://tests/menu_test.gd']],
          [0, false, ['res://tests/plain_test.gd', 'res://tests/stood_test.gd']],
        ],
        `with room for ${String(most)}, the windowed engine alone and a headless one after it in its slot`,
      );
      assert.deepEqual(headlessInAWindow(apart, lone), [], 'and none of them is said to run with a window');
    }
    const memory = 'the machine has 5.7 GB of memory free';
    assert.equal(roomSaid(2, 1, 2, memory, 4), `, one at a time, since ${memory}`);
    assert.equal(roomSaid(3, 2, 3, memory, 4), `, 2 at a time, since ${memory}`);
    assert.equal(roomSaid(2, 2, 4, memory, 4), `, of the 4 asked for, since ${memory}`);
    assert.equal(roomSaid(2, 2, 3, memory, 4), `, of the 4 asked for, since ${memory}`);
    assert.equal(roomSaid(1, 1, 1, memory, 4), '', 'a run too small for a second lane was held by nothing');
    assert.equal(roomSaid(2, 1, 1, memory, 4), '', 'nor a windowed engine and the one following it');
    assert.equal(roomSaid(4, 4, 4, undefined, 4), '');

    // A run whose third slot is held by an export for its first 121 s. Dealt at the start, that lane
    // runs its third from 121 s on and the run ends as late as running the suites after the export.
    // Handed out a share at a time, the lanes started at once carry what the late one cannot.
    const quickDeclared = new Map(quick.map((u) => [u.suite, u.cases]));
    const starts = [0, 0, 121];
    const start = 5;
    const handed: Array<[number, boolean, string[]]> = [];
    const shares = new Shares(quick, quickDeclared, starts.length);
    const free = [...starts];
    for (;;) {
      const lane = free.indexOf(Math.min(...free));
      const plan = shares.next(lane);
      if (plan === null) {
        break;
      }
      handed.push([lane, plan.windowed, plan.suites.map((s) => s.path)]);
      free[lane] = (free[lane] ?? 0) + start + plan.cost;
    }
    assert.ok(shares.empty, 'nothing is left once next answers null');
    assert.equal(shares.next(0), null, 'and every lane asking after that is told so');
    const suiteNamed = (name: string): string => `res://tests/${name}_test.gd`;
    assert.deepEqual(
      handed,
      [
        [0, true, [suiteNamed('scene')]],
        [1, false, [suiteNamed('h0')]],
        [0, false, [suiteNamed('h1')]],
        [2, false, [suiteNamed('h2')]],
        [0, false, [suiteNamed('h3')]],
        [1, false, [suiteNamed('h4')]],
        [2, false, [suiteNamed('h5')]],
        [1, false, [suiteNamed('h6')]],
        [0, false, [suiteNamed('h7')]],
        [2, false, [suiteNamed('h8')]],
      ],
      'the windowed suite first and alone, then the slowest up to a third of what is left and never over two minutes, shrinking as it runs out',
    );
    assert.deepEqual(
      handed.flatMap(([, , suitePaths]) => suitePaths).toSorted(),
      quick.map((u) => u.suite).toSorted(),
      'every suite handed out once',
    );
    const staticEnd = Math.max(
      ...starts.map((at, lane) =>
        dealt(quick, quickDeclared, starts.length)
          .filter((plan) => plan.lane === lane)
          .reduce((end, plan) => end + start + plan.cost, at),
      ),
    );
    const sharedEnd = Math.max(...free);
    assert.ok(
      sharedEnd < staticEnd - 40,
      `shares end the run well before a deal made at the start: ${String(sharedEnd)} s against ${String(staticEnd)} s`,
    );
    // The floor: a share is an engine started, so a few quick suites left over go out together.
    const crumbs = [8, 7, 6, 5, 4].map((cost, index) => unit(`c${String(index)}`, cost));
    const crumbShares = new Shares(crumbs, new Map(crumbs.map((u) => [u.suite, u.cases])), 4);
    assert.deepEqual(
      [crumbShares.next(0), crumbShares.next(1), crumbShares.next(2)].map((plan) => plan?.suites.length ?? 0),
      [5, 0, 0],
      'thirty seconds of suites over four lanes is one engine, not four starting for seven seconds each',
    );
    assert.equal(
      sharesSaid(2, 3),
      '2 of the 3 slots this run uses were free as it began, so its engines are handed the suites a share at a time as each starts, and an engine starts as each slot comes free.',
    );
    assert.match(sharesSaid(1, 2), /^1 of the 2 slots this run uses was free as it began/);
    // How many ran together, which a run handed out by shares says beside how many it started.
    assert.deepEqual(
      [
        acrossSaid([
          { began: 0, seconds: 2 },
          { began: 2000, seconds: 1 },
          { began: 2500, seconds: 1 },
        ]),
        acrossSaid([
          { began: 1000, seconds: 1 },
          { began: 0, seconds: 1 },
        ]),
        acrossSaid([
          { began: 0, seconds: 2 },
          { began: 1000, seconds: 2 },
        ]),
        acrossSaid([{ began: 0, seconds: 1 }]),
      ],
      [
        'across 3 engines (at most 2 at once)',
        'across 2 engines (at most 1 at once)',
        'across 2 engines',
        'across 1 engine',
      ],
      'one ending as the next begins is not two at once',
    );
    assert.match(sharesSaid(0, 4), /^None of the 4 slots this run uses were free as it began/);

    let going = 0;
    let most = 0;
    const turned = await inTurns([30, 10, 20, 5], 2, async (wait, index) => {
      going += 1;
      most = Math.max(most, going);
      await new Promise((settle) => setTimeout(settle, wait));
      going -= 1;
      return `${String(index)}:${String(wait)}`;
    });
    assert.deepEqual(turned, ['0:30', '1:10', '2:20', '3:5'], 'every answer in the order given');
    assert.equal(most, 2, 'two at a time and no more');
    // An ordered run is one windowed engine and one headless engine, each in the order given.
    const orderedPlans = inEngines(
      [lone[1], lone[0], lone[2]].filter((one) => one !== undefined),
      loneDeclared,
    );
    assert.deepEqual(
      orderedPlans.map((plan) => [plan.lane, plan.windowed, plan.suites.map((s) => s.path)]),
      [
        [0, true, ['res://tests/menu_test.gd']],
        [0, false, ['res://tests/stood_test.gd', 'res://tests/plain_test.gd']],
      ],
      'the windowed suite alone in a windowed engine, the others headless after it in the order given',
    );
    assert.deepEqual(
      headlessInAWindow(orderedPlans, lone),
      [],
      'so a suite saying it runs headless is not given a window',
    );
    assert.deepEqual(
      inEngines(lone.slice(1), loneDeclared).map((plan) => plan.windowed),
      [false],
      'a set with no windowed suite is one headless engine',
    );
    assert.deepEqual(
      inEngines(
        [lone[0]].filter((one) => one !== undefined),
        loneDeclared,
      ).map((plan) => plan.windowed),
      [true],
      'and one with only windowed suites is one windowed engine',
    );
    const kinds = splitByWindow([
      { path: 'a', windowed: true },
      { path: 'b', windowed: false },
      { path: 'c', windowed: true },
      { path: 'd', windowed: false },
    ]);
    assert.deepEqual(
      [kinds.windowed.map((one) => one.path), kinds.headless.map((one) => one.path)],
      [
        ['a', 'c'],
        ['b', 'd'],
      ],
      'a set splits by what needs a window, each kind in the order given',
    );
    const mixed = mergedTestAnswers([
      { passed: true, verdict: 'passed', tests: 3, failures: 0, windowed: true, windowNote: 'w', failed: [] },
      {
        passed: false,
        verdict: '1 failed',
        tests: 5,
        failures: 1,
        failed: [{ name: 'x' }],
        ignoreUnmatched: ['z'],
      },
    ]);
    assert.deepEqual(
      [
        mixed['passed'],
        mixed['verdict'],
        mixed['tests'],
        mixed['failures'],
        mixed['engines'],
        mixed['windowed'],
      ],
      [false, '1 failed', 8, 1, 2, true],
      'two answers are one run: counts added, failed when either failed, and two engines said',
    );
    assert.deepEqual(mixed['failed'], [{ name: 'x' }]);
    assert.equal(
      mixed['ignoreUnmatched'],
      undefined,
      'an ignore entry only one engine could not match left something out',
    );
    assert.match(String(mixed['note']), /^Ran as two engines/);

    // The room a run has, from the processors: what is asked for when they have it, and otherwise fewer.
    assert.deepEqual(roomFor(2, 16), { engines: 2, held: undefined }, 'room for what was asked');
    assert.deepEqual(
      roomFor(4, 2),
      { engines: 2, held: 'the machine has 2 processors' },
      'and processors hold it below what was asked',
    );
    assert.deepEqual(
      roomFor(3, 0),
      { engines: 1, held: 'the machine has 0 processors' },
      'and never to none',
    );

    const after = timesAfter(
      times,
      [big, small],
      [
        {
          printed: readRun(
            [
              `Run Test Suite: ${big.path}`,
              caseLine(big.path, 'test_x', 'PASSED', '3s 0ms'),
              `Statistics: 1 test cases | PASSED 4s 0ms`,
            ].join('\n'),
          ),
        },
        {
          printed: readRun(
            [
              `Run Test Suite: ${big.path}`,
              caseLine(big.path, 'test_y', 'PASSED', '1s 0ms'),
              caseLine(big.path, 'test_gone', 'PASSED', '1s 0ms'),
              `Statistics: 2 test cases | PASSED 2s 500ms`,
              `Run Test Suite: ${small.path}`,
              caseLine(small.path, 'test_s:0 (1)', 'PASSED', '200ms'),
              caseLine(small.path, 'test_s:1 (2)', 'PASSED', '300ms'),
              `Statistics: 2 test cases | PASSED 600ms`,
            ].join('\n'),
          ),
        },
      ],
      // shown_test.gd is gone from the project.
      (path) => [big, small, edge].find((one) => one.path === path) ?? null,
    );
    assert.deepEqual(
      after[big.path],
      { seconds: 7, cases: { test_x: 3, test_y: 1, test_z: 2 } },
      'cases from each engine, an untimed one kept, one no longer declared dropped, and the most time around them',
    );
    assert.deepEqual(
      after[small.path],
      { seconds: 0.6, cases: { test_s: 0.5 }, rows: { test_s: [0.2, 0.3] } },
      'the rows of a case together, and each on its own',
    );
    assert.deepEqual(after[edge.path], times[edge.path], 'a suite that did not run keeps its times');
    // A short suite run in one engine after a long one records its own time, never the neighbour's.
    const afterNeighbour = timesAfter(
      {},
      [big, small],
      [
        {
          printed: readRun(
            [
              `Run Test Suite: ${big.path}`,
              caseLine(big.path, 'test_x', 'PASSED', '6min 40s 0ms'),
              `Statistics: 1 test cases | PASSED 6min 40s 0ms`,
              `Run Test Suite: ${small.path}`,
              caseLine(small.path, 'test_s', 'PASSED', '3s 0ms'),
              `Statistics: 1 test cases | PASSED 3s 0ms`,
            ].join('\n'),
          ),
        },
      ],
      (path) => [big, small].find((one) => one.path === path) ?? null,
    );
    assert.equal(afterNeighbour[small.path]?.seconds, 3, 'a 3 s suite after a 400 s neighbour records 3 s');
    assert.equal(afterNeighbour[big.path]?.seconds, 400, 'and the neighbour its own 400 s');
    assert.deepEqual(
      Object.keys(after).toSorted(),
      [big.path, edge.path, small.path],
      'and a suite the project no longer has is dropped',
    );
    // A case a suite that did not run no longer declares goes, and its time with it.
    assert.deepEqual(
      timesAfter(times, [], [], (path) => (path === edge.path ? suite(edge.path, ['test_e']) : null)),
      { [edge.path]: { seconds: SPLIT_PAST_SECONDS - 5, cases: { test_e: 5 } } },
      'a case no longer declared is dropped from a suite that did not run',
    );

    // A parameterised case too slow for one engine, dealt out by its rows.
    const matrix = suite('res://tests/matrix_test.gd', ['test_face', 'test_plain']);
    const lone_ = suite('res://tests/lone_test.gd', ['test_only']);
    const rowTimes = {
      [matrix.path]: {
        seconds: 26,
        cases: { test_face: 24, test_plain: 1 },
        rows: { test_face: [6, 6, 6, 6] },
      },
      // One case, so case by case it would stay whole: a single case of 110 to 400 s set a run's length.
      [lone_.path]: { seconds: 12, cases: { test_only: 12 }, rows: { test_only: [4, 4, 4] } },
      // Rows under the split stay one unit.
      [small.path]: { seconds: 2, cases: { test_s: 2 }, rows: { test_s: [1, 1] } },
    };
    const rowUnits = unitsOf([matrix, lone_, small], rowTimes);
    assert.deepEqual(
      rowUnits.map((rowUnit) => [rowUnit.suite, rowUnit.cases, rowUnit.row ?? null, rowUnit.cost]),
      [
        [matrix.path, ['test_face'], { index: 0, rest: false }, 7],
        [matrix.path, ['test_face'], { index: 1, rest: false }, 7],
        [matrix.path, ['test_face'], { index: 2, rest: false }, 7],
        [matrix.path, ['test_face'], { index: 3, rest: true }, 7],
        [matrix.path, ['test_plain'], null, 2],
        [lone_.path, ['test_only'], { index: 0, rest: false }, 4],
        [lone_.path, ['test_only'], { index: 1, rest: false }, 4],
        [lone_.path, ['test_only'], { index: 2, rest: true }, 4],
        [small.path, ['test_s'], null, 2],
      ],
      'a row a unit past the split, the last also taking any rows grown since, and a case under it whole',
    );
    const rowDeclared = new Map([matrix, lone_, small].map((s) => [s.path, s.cases]));
    const rowPlans = dealt(rowUnits, rowDeclared, 4);
    type Shares = [readonly string[], Readonly<Record<string, RowShare>> | null];
    const sharesOf = (dealtPlans: readonly EnginePlan[], path: string): Shares[] =>
      dealtPlans.flatMap((plan) =>
        plan.suites.filter((s) => s.path === path).map((s): Shares => [s.cases, s.rows ?? null]),
      );
    assert.deepEqual(
      sharesOf(rowPlans, matrix.path),
      [
        [['test_face'], { test_face: { only: [0] } }],
        [['test_face'], { test_face: { only: [1] } }],
        [['test_face'], { test_face: { only: [2] } }],
        [['test_face', 'test_plain'], { test_face: { besides: [0, 1, 2] } }],
      ],
      'each engine runs the rows it holds, and the one holding the last row every row the others do not',
    );
    for (const plan of rowPlans) {
      assert.ok(
        !plan.skipping.some((entry) => entry.replace(/^res:\/\//, '').split(':').length > 2),
        `no row reaches gdUnit4's own skipping, which reads it as the whole case: ${plan.skipping.join(', ')}`,
      );
    }
    assert.deepEqual(
      sharesOf(rowPlans, lone_.path).map(([, rows]) => rows),
      [{ test_only: { only: [0] } }, { test_only: { only: [1] } }, { test_only: { besides: [0, 1] } }],
      'and a suite of one case is dealt by its rows too',
    );
    assert.deepEqual(
      sharesOf(dealt(rowUnits, rowDeclared, 1), matrix.path),
      [[['test_face', 'test_plain'], null]],
      'every row in one engine is the case whole there',
    );
    assert.deepEqual(
      sharesOf(inEngines(rowUnits, rowDeclared), lone_.path),
      [[['test_only'], null]],
      'as in an ordered run',
    );

    // The times after a run that dealt rows: added up over the engines, each row its own.
    const rowRun = (
      path: string,
      rows: Array<[number, string]>,
      closed = true,
      leftOut: number[] = [],
    ): ReturnType<typeof readRun> =>
      readRun(
        [
          ...leftOut.map((row) => `gdharness left out ${path} > test_only:${String(row)}`),
          `Run Test Suite: ${path}`,
          ...rows.map(([row, time]) =>
            caseLine(path, `test_only:${String(row)} (${String(row)})`, 'PASSED', time),
          ),
          ...(closed ? [`Statistics: ${String(rows.length)} test cases | PASSED 3s 0ms`] : []),
        ].join('\n'),
      );
    const declaredNow = (path: string): DeclaredSuite | null => (path === lone_.path ? lone_ : null);
    assert.deepEqual(
      timesAfter(
        rowTimes,
        [lone_],
        [
          { printed: rowRun(lone_.path, [[0, '1s 0ms']]) },
          {
            printed: rowRun(lone_.path, [
              [1, '2s 0ms'],
              [2, '1s 0ms'],
              [3, '1s 0ms'],
            ]),
          },
        ],
        declaredNow,
      )[lone_.path],
      // Each engine closed its suite at 3 s, so 2 s around the cases in the first.
      { seconds: 7, cases: { test_only: 5 }, rows: { test_only: [1, 2, 1, 1] } },
      'a row grown since is timed, and the case is its rows added up',
    );
    assert.deepEqual(
      timesAfter(rowTimes, [lone_], [{ printed: rowRun(lone_.path, [[0, '1s 0ms']]) }], declaredNow)[
        lone_.path
      ],
      { seconds: 3, cases: { test_only: 1 }, rows: { test_only: [1] } },
      'every engine holding it having finished, a case with fewer rows is timed as it is now',
    );
    const plainRun = readRun(
      [
        `Run Test Suite: ${lone_.path}`,
        caseLine(lone_.path, 'test_only', 'PASSED', '12s 0ms'),
        'Statistics: 1 test cases | PASSED 12s 500ms',
      ].join('\n'),
    );
    const noLongerRows = timesAfter(rowTimes, [lone_], [{ printed: plainRun }], declaredNow);
    assert.deepEqual(
      noLongerRows[lone_.path],
      { seconds: 12.5, cases: { test_only: 12 } },
      'a case that ran with no row is not parameterised now, and keeps no rows',
    );
    assert.deepEqual(
      unitsOf([lone_], noLongerRows).map((planned) => planned.row),
      [undefined],
      'so it is dealt whole, to one engine',
    );
    assert.deepEqual(
      timesAfter({}, [lone_], [{ printed: plainRun }], declaredNow)[lone_.path],
      { seconds: 12.5, cases: { test_only: 12 } },
      'with no times before it is timed whole',
    );
    assert.deepEqual(
      timesAfter(noLongerRows, [lone_], [{ printed: rowRun(lone_.path, [[0, '1s 0ms']]) }], declaredNow)[
        lone_.path
      ],
      { seconds: 3, cases: { test_only: 1 }, rows: { test_only: [1] } },
      'and a case that gained rows is timed by them',
    );
    assert.deepEqual(
      timesAfter(rowTimes, [], [], () => null),
      {},
      'a suite renamed away is forgotten, with its rows',
    );
    assert.deepEqual(
      timesAfter(
        rowTimes,
        [lone_],
        [
          { printed: rowRun(lone_.path, [[0, '1s 0ms']]) },
          { printed: rowRun(lone_.path, [[1, '2s 0ms']], false) },
        ],
        declaredNow,
        new Set([`${lone_.path}:test_only`]),
      )[lone_.path],
      { seconds: 11, cases: { test_only: 9 }, rows: { test_only: [1, 4, 4] } },
      'and an engine holding some of its rows that never closed its suite leaves the rows it did not reach their old times',
    );

    // Judged over every engine holding the case: each row once, from row 0 up.
    const holding = (rows: RowShare): HandedSuite[] => [
      { path: lone_.path, cases: ['test_only'], rows: { test_only: rows } },
    ];
    // An engine dealt only rows a case cut from 12 rows to 2 no longer has: it leaves out the two
    // rows it finds, runs nothing, and gdUnit4 opens no suite and prints no summary.
    const gone = readRun(
      [0, 1].map((row) => `gdharness left out ${lone_.path} > test_only:${String(row)}`).join('\n'),
    );
    const noEnd = { code: 0, signal: null, ended: null };
    const expected = { errors: {}, warnings: {} };
    const empty = judgeEngine(gone, { suites: holding({ only: [6] }), expected }, noEnd);
    assert.deepEqual(empty.faults, [], 'an engine whose rows the case no longer has has nothing to run');
    assert.deepEqual(
      judgeEngine(gone, { suites: [{ path: lone_.path, cases: ['test_only'] }], expected }, noEnd).faults,
      ['the run wrote no JUnit report', `${lone_.path} never started`],
      'while one handed the case whole that runs nothing still fails',
    );
    const across = (...engines: Array<[RowShare, Array<[number, string]>]>): string[] =>
      rowsAcross(
        engines.map(([share, rows]) => ({ handed: holding(share), printed: rowRun(lone_.path, rows) })),
      ).map((fault) => fault.fault);
    assert.deepEqual(
      across(
        [{ only: [0] }, [[0, '1s 0ms']]],
        [
          { besides: [0] },
          [
            [1, '1s 0ms'],
            [2, '1s 0ms'],
          ],
        ],
      ),
      [],
      'every row once',
    );
    assert.deepEqual(
      across(
        [{ only: [3] }, []],
        [
          { besides: [3] },
          [
            [0, '1s 0ms'],
            [1, '1s 0ms'],
          ],
        ],
      ),
      [],
      'a case with fewer rows than last time, its missing row dealt to an engine that then ran none',
    );
    assert.deepEqual(
      across(
        [
          { only: [0, 1] },
          [
            [0, '1s 0ms'],
            [1, '1s 0ms'],
          ],
        ],
        [
          { besides: [0] },
          [
            [1, '1s 0ms'],
            [2, '1s 0ms'],
          ],
        ],
      ),
      [`${lone_.path} > test_only ran row 1 in more than one engine`],
      'a row run twice',
    );
    assert.deepEqual(
      across([{ only: [0, 1] }, [[0, '1s 0ms']]], [{ besides: [0, 1] }, [[2, '1s 0ms']]]),
      [`${lone_.path} > test_only did not run row 1 in any of the 2 engines its rows were dealt to`],
      'a row no engine ran',
    );
    const leaving = (share: RowShare, ran: number, left: number[]) =>
      ({ handed: holding(share), printed: rowRun(lone_.path, [[ran, '1s 0ms']], true, left) }) as const;
    assert.deepEqual(
      rowsAcross([leaving({ only: [0] }, 0, [1, 2]), leaving({ only: [1] }, 1, [0, 2])]).map(
        (fault) => fault.fault,
      ),
      [`${lone_.path} > test_only did not run row 2 in any of the 2 engines its rows were dealt to`],
      'a row past the last one run, which only the engines leaving it out found',
    );
    assert.deepEqual(
      rowsAcross([leaving({ only: [0] }, 0, [1, -1]), leaving({ besides: [0] }, 1, [0])]).map(
        (fault) => fault.fault,
      ),
      [],
      'every row found ran somewhere, and a case left out whole is no row',
    );
    assert.deepEqual(
      across([{ only: [0] }, []], [{ besides: [0] }, []]),
      [`${lone_.path} > test_only ran in none of the 2 engines its rows were dealt to`],
      'a case that ran nowhere',
    );

    // The engine's version from its banner, and whether it is the one asked for.
    assert.equal(
      readRun(
        'Godot Engine v4.7.2.stable.official.ed1daf0bf - https://godotengine.org\nGodot Engine v9.9.9\n',
      ).engineVersion,
      '4.7.2.stable.official.ed1daf0bf',
      'the first banner, without the address',
    );
    assert.equal(readRun('Godot Engine v4.8.dev1.custom_build\n').engineVersion, '4.8.dev1.custom_build');
    assert.equal(
      readRun(
        'Godot Engine v4.7.2.stable.stable37.ed1daf0bf (2026-08-17 01:18:38 UTC) - https://godotengine.org\r\n',
      ).engineVersion,
      '4.7.2.stable.stable37.ed1daf0bf',
      'a build of its own, which says when it was built',
    );
    assert.equal(readRun('Run Test Suite: res://a_test.gd\n').engineVersion, null);
    const bannered = '4.7.2.stable.official.ed1daf0bf';
    assert.equal(versionFault(bannered, '4.7.2'), null);
    assert.equal(versionFault(bannered, '4.7.2.stable'), null);
    assert.equal(versionFault(bannered, '4.7'), null, 'a shorter version holds for every patch of it');
    assert.equal(
      versionFault(bannered, '4.7.20'),
      `the engine that ran is Godot ${bannered}, not the 4.7.20 --godot-version asks for`,
      'a version is matched part by part, not by its first characters',
    );
    assert.equal(
      versionFault(null, '4.7.2'),
      'the engine printed no version as it started, so it cannot be told to be Godot 4.7.2',
    );
    const stray = judgeEngine(
      rowRun(lone_.path, [
        [0, '1s 0ms'],
        [1, '1s 0ms'],
      ]),
      { suites: holding({ only: [0] }), expected: { errors: {}, warnings: {} } },
      { code: 0, signal: null, ended: null },
    );
    assert.ok(
      stray.faults.includes(`${lone_.path} > test_only ran row 1, which was dealt to another engine`),
      `an engine running a row it was not dealt says so: ${stray.faults.join(' | ')}`,
    );
    const shrunk = judgeEngine(
      rowRun(lone_.path, []),
      { suites: holding({ only: [5] }), expected: { errors: {}, warnings: {} } },
      {
        code: 0,
        signal: null,
        ended: null,
      },
    );
    assert.deepEqual(
      shrunk.faults,
      ['the run executed no test case at all, whatever it exited with'],
      'one dealt rows the case no longer has is faulted for running none',
    );
  } finally {
    sweep(project);
  }
}

/**
 * A suite's GDHARNESS_NEEDS_WINDOW or GDHARNESS_TOGETHER can name a constant of a class the project
 * declares, so games sharing one suite each keep the value in a class of their own. A declaration
 * gdharness cannot read is refused and names the suite, where reading it as undeclared would deal
 * the suite to the wrong engine without a word.
 */
export function testASuiteDeclarationCanNameAClassConstant(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-declared-'));
  const suite = (head: string, extendsAs = 'GdUnitTestSuite'): string =>
    `extends ${extendsAs}\n${head}\n\nfunc test_one() -> void:\n\tpass\n`;
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'addons/gdUnit4/src/GdUnitTestSuite.gd': 'class_name GdUnitTestSuite\nextends Node\n',
      'tests/game_fixture.gd':
        'class_name GameFixture\nextends RefCounted\n\nconst NEEDS_WINDOW: bool = true\nconst KEPT := true\n' +
        'const QUIET: bool = false  # this game runs headless\nconst LOOSE: bool = NEEDS_WINDOW\n',
      'tests/main_test.gd': suite(
        'const GDHARNESS_NEEDS_WINDOW: bool = GameFixture.NEEDS_WINDOW\nconst GDHARNESS_TOGETHER := GameFixture.KEPT',
      ),
      'tests/quiet_test.gd': suite('const GDHARNESS_NEEDS_WINDOW: bool = GameFixture.QUIET  # per game'),
      'tests/child_test.gd': suite('', '"res://tests/main_test.gd"'),
      'refused/unknown_test.gd': suite('const GDHARNESS_NEEDS_WINDOW: bool = MissingFixture.NEEDS_WINDOW'),
      'refused/inherits_test.gd': suite('', '"res://refused/unknown_test.gd"'),
      'refused/absent_test.gd': suite('const GDHARNESS_NEEDS_WINDOW: bool = GameFixture.ABSENT'),
      'refused/loose_test.gd': suite('const GDHARNESS_TOGETHER: bool = GameFixture.LOOSE'),
      'refused/expression_test.gd': suite('const GDHARNESS_NEEDS_WINDOW: bool = not false'),
    });
    const scripts = new ProjectScripts(project);
    assert.deepEqual(
      scripts.suitesUnder(['res://tests']).map((one) => [one.path, one.windowed, one.headless, one.together]),
      [
        ['res://tests/child_test.gd', true, false, true],
        ['res://tests/main_test.gd', true, false, true],
        ['res://tests/quiet_test.gd', false, true, false],
      ],
      'a constant of a class is read as its literal, in the suite and through what it extends',
    );
    const refusals: [string, string][] = [
      [
        'res://refused/unknown_test.gd',
        'res://refused/unknown_test.gd declares GDHARNESS_NEEDS_WINDOW as MissingFixture.NEEDS_WINDOW, and no script in the project declares class_name MissingFixture.',
      ],
      [
        'res://refused/inherits_test.gd',
        'res://refused/unknown_test.gd, which res://refused/inherits_test.gd extends, declares GDHARNESS_NEEDS_WINDOW as MissingFixture.NEEDS_WINDOW, and no script in the project declares class_name MissingFixture.',
      ],
      [
        'res://refused/absent_test.gd',
        'res://refused/absent_test.gd declares GDHARNESS_NEEDS_WINDOW as GameFixture.ABSENT, and res://tests/game_fixture.gd declares no ABSENT as true or false.',
      ],
      [
        'res://refused/loose_test.gd',
        'res://refused/loose_test.gd declares GDHARNESS_TOGETHER as GameFixture.LOOSE, and res://tests/game_fixture.gd declares no LOOSE as true or false, but as NEEDS_WINDOW.',
      ],
      [
        'res://refused/expression_test.gd',
        'res://refused/expression_test.gd declares GDHARNESS_NEEDS_WINDOW as not false, which gdharness cannot read before the run. Declare it as true or false, or as <ClassName>.<CONSTANT> naming a constant declared true or false.',
      ],
    ];
    for (const [path, message] of refusals) {
      assert.throws(
        () => scripts.suite(path),
        (error: unknown) => error instanceof Refusal && error.message === message,
        `${path} is refused with: ${message}`,
      );
    }
    assert.throws(
      () => scripts.suitesUnder(['res://refused']),
      Refusal,
      'and a search meeting one is refused',
    );
  } finally {
    sweep(project);
  }
}

/**
 * A hidden editor starts on an empty script reference cache, made once per engine by that engine.
 *
 * With no cache the editor walks its file list on a thread, and a scan ending during the walk frees
 * the list under it, which crashed the editor. The cache made is read back by the engine as the
 * empty reference, a project's own cache is left alone, and a second project reuses the one made.
 */
export async function testAHiddenEditorStartsOnAnEmptyScriptReference(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('script reference cache regression skipped (Godot not found)');
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-script-docs-'));
  const kept = join(root, 'kept');
  const first = join(root, 'first');
  const second = join(root, 'second');
  try {
    for (const project of [first, second]) {
      writeTree(project, { 'project.godot': 'config_version=5\n' });
    }
    assert.equal(await placeEmptyScriptDocs(godotPath, first, kept), null);
    const placed = scriptDocCachePath(first);
    const made = readdirSync(kept);
    assert.deepEqual(made.length, 1, `one cache made for the engine: ${made.join(', ')}`);
    assert.deepEqual(
      readFileSync(placed),
      readFileSync(join(kept, made[0] ?? '')),
      'and copied into the project',
    );

    writeFileSync(
      join(first, 'read.gd'),
      'extends SceneTree\n\n\nfunc _initialize() -> void:\n' +
        '\tvar cache: Resource = load("res://.godot/editor/editor_script_doc_cache.res")\n' +
        '\tprint("classes=", cache.get_meta("classes", null))\n\tquit()\n',
    );
    const read = spawnSyncHidden(godotPath, ['--headless', '--path', first, '-s', 'res://read.gd'], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.match(
      read.stdout,
      /^classes=\[\]$/m,
      `the engine reads it as an empty reference: ${read.stdout}${read.stderr}`,
    );

    // A project's own cache, which a clean quit wrote, is the editor's to read.
    writeFileSync(placed, 'its own');
    assert.equal(await placeEmptyScriptDocs(godotPath, first, kept), null);
    assert.equal(readFileSync(placed, 'utf8'), 'its own', "a project's own cache is left alone");

    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(kept, made[0] ?? ''), old, old);
    assert.equal(await placeEmptyScriptDocs(godotPath, second, kept), null);
    assert.equal(
      statSync(join(kept, made[0] ?? '')).mtimeMs,
      old.getTime(),
      'a second project reuses the cache made for the engine',
    );
    assert.ok(existsSync(scriptDocCachePath(second)), 'and gets it too');

    assert.equal(
      await placeEmptyScriptDocs(join(root, 'no-engine.exe'), second, kept),
      null,
      'a project holding a cache needs no engine',
    );
    rmSync(scriptDocCachePath(second));
    assert.equal(
      await placeEmptyScriptDocs(join(root, 'no-engine.exe'), second, kept),
      `the engine at ${join(root, 'no-engine.exe')} is not there`,
    );
  } finally {
    sweep(root);
  }
}

// An engine that ends mid-save leaves no bytes, and a kept cache of none must not be placed.
export async function testAKeptScriptReferenceOfNoBytesIsMadeAgainNotPlaced(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-script-docs-empty-'));
  const kept = join(root, 'kept');
  const project = join(root, 'project');
  const engine = join(root, 'not-an-engine');
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n' });
    writeFileSync(engine, 'x');
    const { size, mtimeMs } = statSync(engine);
    const digest = createHash('sha256')
      .update(`${engine}\0${String(size)}\0${String(mtimeMs)}`)
      .digest('hex')
      .slice(0, 16);
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, `${digest}.res`), '');
    const answer = await placeEmptyScriptDocs(engine, project, kept);
    assert.match(
      answer ?? '',
      /did not save an empty script reference cache/,
      'it is made again, and cannot be',
    );
    assert.equal(
      existsSync(scriptDocCachePath(project)),
      false,
      'and nothing of no bytes reaches the project',
    );
  } finally {
    sweep(root);
  }
}

// The cache folder is shared by every engine, so only the crashing engine's own version counts.
export function testACrashIsBlamedOnlyOnTheCacheOfTheEnginesOwnVersion(): void {
  const ran = (printed: string) => {
    const log = new GameLog();
    log.append('stdout', printed);
    log.finish();
    return { exitCode: 0xc0000005, exitSignal: null, failure: null, log };
  };
  const mine = join('cache', 'editor_doc_cache-4.7.res');
  const other = join('cache', 'editor_doc_cache-4.3.res');
  const before = new Map([
    [mine, 1],
    [other, 1],
  ]);
  const banner = 'Godot Engine v4.7.2.stable.official.abc - https://godotengine.org\n';
  assert.equal(
    docCacheCrash(
      ran(banner),
      before,
      new Map([
        [mine, 1],
        [other, 2],
      ]),
      'import',
    ),
    null,
    "another version's cache written meanwhile is not this crash's",
  );
  const own = docCacheCrash(
    ran(banner),
    before,
    new Map([
      [mine, 2],
      [other, 2],
    ]),
    'import',
  );
  assert.ok(own?.includes(`cache, ${mine}. `), `the engine's own cache is the one named: ${own}`);
}

/**
 * A read's path is followed only through the calls that can reach its function, however many
 * functions deep.
 *
 * Every same-named call in the project was taken as one. An addon's `read(path)` given a run-time
 * path, a local named `read`, or a chain of three wrappers made a read by constant folders count as
 * one of every file. `--whole-tree` names what is left, so a gate can see it come back.
 */
export function testAReadsCallersAreThoseThatCanReachIt(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-callers-'));
  const clean = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-callers-clean-'));
  const func = (head: string, ...body: string[]): string =>
    `\n\n${head}\n${body.map((line) => `\t${line}\n`).join('')}`;
  const reads = 'return FileAccess.get_file_as_string(path)';
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[autoload]\n\nSaves="*res://saves.gd"\nLoose="*res://loose.gd"\n',
      'book.gd':
        'class_name Book\nextends RefCounted\n\nconst FOLDER: String = "res://books/"\n' +
        func(
          'static func read(folder: String) -> String:',
          'return FileAccess.get_file_as_string(folder.path_join("a.txt"))',
        ) +
        func('static func words_in(folder: String) -> String:', 'return read(folder)'),
      'shelf.gd':
        'extends Node\n' +
        func('func fill() -> void:', 'Book.read(Book.FOLDER)', 'Book.words_in("res://books/b")'),
      'library.gd':
        'class_name Library\nextends RefCounted\n' +
        func('static func extra_in(id: String, folder: String) -> String:', 'return id + _extra(folder)') +
        func('static func _extra(folder: String) -> String:', 'return Book.words_in(folder)'),
      'tests/e_test.gd':
        'extends GdUnitTestSuite\n' +
        func(
          'func test_e() -> void:',
          'var where: String = Book.FOLDER + "extra"',
          'Library.extra_in("x", where)',
        ),
      'saves.gd':
        'extends Node\n' +
        func('func read(path: String) -> String:', 'return path') +
        func('func any(name: String) -> void:', 'read(name)', 'self.read(name)', 'super.read(name)'),
      'addons/kit/json.gd':
        'extends RefCounted\n' +
        func('static func read(path: String) -> String:', reads) +
        func('static func any(path: String) -> void:', 'read(path)'),
      'callers.gd':
        'extends Node\n\nconst Kit = preload("res://addons/kit/json.gd")\n' +
        func(
          'func through(name: String, given: Dictionary, consent) -> void:',
          'var other: Note = Note.new()',
          'var made := Note.new()',
          'Saves.read(name)',
          'given.read(name)',
          'consent.read()',
          'Kit.read(name)',
          'other.read(name)',
          'made.read(name)',
          'for each: Note in []:',
          '\teach.read(name)',
        ) +
        func('func local() -> void:', 'var read: Array = []', 'read.append(1)'),
      'note.gd': `class_name Note\nextends RefCounted\n${func('static func open(path: String) -> String:', reads)}${func('static func every() -> void:', 'open("res://levels/one.txt")')}`,
      'pad.gd': `extends Node\n${func('func any(name: String) -> void:', 'Note.open(name)')}`,
      'leaf.gd': `class_name Leaf\nextends RefCounted\n${func('func turn(path: String) -> String:', reads)}${func('func every() -> void:', 'turn("res://levels/one.txt")')}`,
      'leaf_child.gd': `extends Leaf\n${func('func any(name: String) -> void:', 'turn(name)')}`,
      'page.gd': `class_name Page\nextends RefCounted\n${func('func shown(path: String) -> String:', reads)}${func('func every() -> void:', 'shown("res://levels/one.txt")')}`,
      'typed_page.gd': `extends Node\n${func('func any(page: Page, name: String) -> void:', 'page.shown(name)')}`,
      'scroll.gd': `extends Node\n${func('func unroll(path: String) -> String:', reads)}${func('func every() -> void:', 'unroll("res://levels/one.txt")')}`,
      'unrolled.gd': `extends Node\n${func('func any(thing, name: String) -> void:', 'thing.unroll(name)')}`,
      'entry.gd': `extends Node\n${func('func on_text(path: String) -> String:', reads)}${func('func every() -> void:', 'on_text("res://levels/one.txt")')}`,
      'entry.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://entry.gd" id="1"]\n\n[node name="Entry" type="Node"]\nscript = ExtResource("1")\n\n' +
        '[connection signal="tree_entered" from="." to="." method="on_text"]\n',
      'track.gd': `extends Node\n${func('func tracked(path: String) -> String:', reads)}${func('func every() -> void:', 'tracked("res://levels/one.txt")')}`,
      'track.tres':
        '[gd_resource type="Animation" format=3]\n\n[resource]\ntracks/0/type = "method"\n' +
        'tracks/0/keys = {\n"times": PackedFloat32Array(0),\n"values": [{\n"args": ["res://anywhere"],\n"method": &"tracked"\n}]\n}\n',
      'walk.gd':
        'extends Node\n' +
        func('func walk(path: String) -> String:', 'walk(path.path_join("deeper"))', reads) +
        func('func every() -> void:', 'walk("res://levels")'),
      'stem.gd': `class_name Stem\nextends RefCounted\n${func('func grow(path: String) -> String:', 'return path')}${func('func any(name: String) -> void:', 'grow(name)')}`,
      'branch.gd': `class_name Branch\nextends Stem\n${func('func grow(path: String) -> String:', reads)}${func('func every() -> void:', 'grow("res://levels/one.txt")')}`,
      'spine.gd': `extends Node\n${func('func spine_read(path: String) -> String:', reads)}${func('func every() -> void:', 'spine_read("res://levels/one.txt")')}`,
      'spine_caller.gd': `extends Node\n${func('func any(name: String) -> void:', 'owner.Saves.spine_read(name)')}`,
      'rib.gd': `extends Node\n${func('func rib_read(path: String) -> String:', reads)}${func('func every() -> void:', 'rib_read("res://levels/one.txt")')}`,
      'rib_caller.gd': `extends Node\n${func('func any(name: String) -> void:', 'inherited.rib_read(name)')}`,
      'string_named.gd': `extends Node\n${func('func sn_read(path: String) -> String:', reads)}${func('func every() -> StringName:', 'sn_read("res://levels/one.txt")', 'return &"sn_read"')}`,
      'callable_named.gd': `extends Node\n${func('func cn_read(path: String) -> String:', reads)}${func('func every() -> Callable:', 'cn_read("res://levels/one.txt")', 'return Callable(self, "cn_read")')}`,
      'varargs.gd': `extends Node\n${func('func v_read(path: String, ...rest: Array) -> String:', reads)}${func('func every() -> void:', 'v_read("res://levels/one.txt", 1, 2, 3)')}`,
      'varargs_one.gd': `extends Node\n${func('func w_read(path: String, ...rest: Array) -> String:', reads)}${func('func any(name: String) -> void:', 'w_read("res://levels/one.txt", 1)', 'w_read(name)')}`,
      'loose.gd': `extends Node\n${func('func any(name: String) -> String:', 'return FileAccess.get_file_as_string(name)')}`,
      'by_uid.gd': 'extends Node\nconst SCENE = preload("uid://b1234")\n',
      'tests/f_test.gd': `extends GdUnitTestSuite\n\nconst UID = preload("res://by_uid.gd")\n${func('func test_f() -> void:', 'Page.new()')}`,
      'books/a.txt': 'a\n',
      'levels/one.txt': 'one\n',
    });
    const inputs = new SuiteInputs(new ProjectScripts(project), ['1']);
    const book = inputs.inputsOf(['res://book.gd']);
    assert.ok(
      !book.includes(EVERY_FILE) && book.some((path) => path.includes('res://books')),
      `a reader whose calls can be told apart reads its folders alone: ${JSON.stringify(book)}`,
    );
    assert.ok(
      !inputs.inputsOf(['res://varargs.gd']).includes(EVERY_FILE),
      'a function taking any number of arguments after its own is reached by a call passing more',
    );
    for (const [script, how] of [
      ['res://note.gd', 'through its class'],
      ['res://leaf.gd', 'bare from a script extending it'],
      ['res://page.gd', 'through a variable typed as its class'],
      ['res://scroll.gd', 'through an untyped variable'],
      ['res://entry.gd', "as a scene's method"],
      ['res://track.gd', "by an animation's method track"],
      ['res://walk.gd', 'by itself, with a path it works out'],
      ['res://branch.gd', 'bare from a base it overrides'],
      ['res://spine.gd', 'through a chain of names'],
      ['res://rib.gd', 'through a name its caller does not declare'],
      ['res://string_named.gd', 'as a StringName'],
      ['res://callable_named.gd', 'by name in a Callable'],
      ['res://varargs_one.gd', 'by a call passing only what it needs'],
    ] as const) {
      assert.ok(
        inputs.inputsOf([script]).includes(EVERY_FILE),
        `${script} is reached ${how} with any path, so it reads every file`,
      );
    }
    assert.deepEqual(
      inputs.wholeTreeReads(['res://tests/e_test.gd', 'res://tests/f_test.gd']),
      [
        { path: 'res://loose.gd', suites: 2, line: 5, argument: 'name' },
        { path: 'res://by_uid.gd', suites: 1, line: 2, argument: 'preload("uid://b1234")' },
        { path: 'res://page.gd', suites: 1, line: 6, argument: 'path' },
      ],
      'the report names each script a suite reaches that reads every file, an autoload for every suite',
    );
    assert.deepEqual(wholeTreeSaid(testOptionsOf([project, '--whole-tree'], project)), [
      'res://loose.gd:5: name could be any path, reached by 2 of 2 suites.',
      'res://by_uid.gd:2: preload("uid://b1234") could be any path, reached by 1 of 2 suites.',
      'res://page.gd:6: path could be any path, reached by 1 of 2 suites.',
    ]);
    writeTree(clean, {
      'project.godot': 'config_version=5\n',
      'tests/g_test.gd': `extends GdUnitTestSuite\n${func('func test_g() -> void:', 'Book.new()')}`,
    });
    assert.deepEqual(wholeTreeSaid(testOptionsOf([clean, '--whole-tree'], clean)), [
      'No script makes a suite depend on every file (1 suite checked).',
    ]);
  } finally {
    sweep(project, clean);
  }
}

/**
 * A suite's inputs are what its engine recorded, followed along what compiles with a script and what
 * a resource names, and its print moves with those and nothing else. A file read or a folder listed
 * by a literal or constant path is an input. One read by a path worked out at run time makes every
 * file in the project one.
 */
export function testASuitesInputsAreWhatItsEngineLoaded(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-inputs-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[autoload]\n\nGame="*res://game.gd"\n',
      'game.gd': 'extends Node\n',
      'addons/gdUnit4/src/GdUnitTestSuite.gd':
        'class_name GdUnitTestSuite\nextends Node\nfunc a() -> void:\n\tDirAccess.open("res://")\n',
      'helper.gd': 'class_name Helper\nextends RefCounted\nconst TABLE = preload("res://data/table.tres")\n',
      'data/table.tres':
        '[gd_resource type="Resource" format=3]\n[ext_resource path="res://data/icon.png" type="Texture2D" id="1"]\n',
      'data/icon.png': 'png',
      'data/levels.json': '[1]\n',
      'levels/one.txt': 'one\n',
      'other.gd': 'class_name Other\nextends Node\n',
      'tests/a_test.gd': 'extends GdUnitTestSuite\n\nfunc test_a() -> void:\n\tHelper.new()\n',
      'reader.gd':
        'extends Node\n\nconst LEVELS: String = "res://data/levels.json"\n\n\nfunc read() -> String:\n' +
        '\t# FileAccess.open(somewhere) in a comment reads nothing.\n' +
        '\tFileAccess.open("user://saved.cfg", FileAccess.READ)\n' +
        '\tFileAccess.open(str(self), FileAccess.WRITE)\n\treturn FileAccess.get_file_as_string(LEVELS)\n',
      'lister.gd':
        'extends Node\n\n\nfunc names() -> PackedStringArray:\n\treturn DirAccess.get_files_at("res://levels")\n',
      'computed.gd':
        'extends Node\n\n\nfunc read(name: String) -> String:\n\treturn FileAccess.get_file_as_string(name)\n',
      'checker.gd':
        'extends Node\n\n\nfunc there(folder: String) -> bool:\n' +
        '\treturn FileAccess.file_exists(folder.path_join("art")) or ResourceLoader.exists(folder)\n\n\n' +
        'func names(folder: String) -> PackedStringArray:\n\treturn DirAccess.get_files_at(folder)\n',
      'held.gd':
        'extends Node\n\nconst FOLDER: String = "res://data/"\n\n\nfunc read(type: String) -> String:\n' +
        '\tvar path: String = FOLDER + type + ".json"\n\treturn FileAccess.get_file_as_string(path)\n\n\n' +
        'func named(type: String) -> String:\n\tvar path: String = type\n\treturn path\n',
      'lambda_shadowed.gd':
        'extends Node\n\nconst FOLDER: String = "res://data/"\n\n\nfunc read(type: String, names: Array) -> Array:\n' +
        '\tvar path: String = FOLDER + type\n' +
        '\treturn names.map(func(path: String) -> String: return FileAccess.get_file_as_string(path))\n',
      'match_shadowed.gd':
        'extends Node\n\nconst FOLDER: String = "res://data/"\n\n\nfunc read(type: String, given: Variant) -> String:\n' +
        '\tvar path: String = FOLDER + type\n\tmatch given:\n\t\t[var path]:\n' +
        '\t\t\treturn FileAccess.get_file_as_string(path)\n\treturn path\n',
      'parameter_shadowed.gd':
        'extends Node\n\nconst FOLDER: String = "res://data/"\n\n\nfunc every() -> void:\n\t_bound(FOLDER + "a.json", [])\n\n\n' +
        'func _bound(path: String, given: Variant) -> String:\n\tmatch given:\n\t\t[var path]:\n' +
        '\t\t\treturn FileAccess.get_file_as_string(path)\n\treturn path\n',
      'set_again.gd':
        'extends Node\n\n\nfunc read(type: String) -> String:\n\tvar path: String = "res://data/" + type\n' +
        '\tpath = type\n\treturn FileAccess.get_file_as_string(path)\n',
      'passed.gd':
        'extends Node\n\nconst LEVELS: String = "res://levels"\n\n\nfunc every() -> void:\n' +
        '\tfor file: String in DirAccess.get_files_at(LEVELS):\n\t\t_level("%s/%s" % [LEVELS, file])\n\n\n' +
        'func _level(path: String) -> String:\n\treturn FileAccess.get_file_as_string(path)\n',
      'passed_anything.gd':
        'extends Node\n\n\nfunc other(name: String) -> void:\n\t_any(name)\n\n\n' +
        'func _any(path: String) -> String:\n\treturn FileAccess.get_file_as_string(path)\n',
      'handed.gd':
        'extends Node\n\nconst LEVELS: String = "res://levels/"\n\n\nfunc every() -> Callable:\n' +
        '\t_handed(LEVELS + "one.txt")\n\treturn _handed\n\n\n' +
        'func _handed(path: String) -> String:\n\treturn FileAccess.get_file_as_string(path)\n',
      'by_name.gd':
        'extends Node\n\nconst LEVELS: String = "res://levels/"\n\n\nfunc every() -> void:\n' +
        '\t_by_name(LEVELS + "one.txt")\n\tcall("_by_name", get_meta("anywhere"))\n\n\n' +
        'func _by_name(path: String) -> String:\n\treturn FileAccess.get_file_as_string(path)\n',
      'globalized.gd':
        'extends Node\n\n\nfunc read() -> Image:\n' +
        '\treturn Image.load_from_file(ProjectSettings.globalize_path("res://data/icon.png"))\n',
      'globalized_folder.gd':
        'extends Node\n\n\nfunc folder() -> PackedByteArray:\n' +
        '\treturn FileAccess.get_file_as_bytes(ProjectSettings.globalize_path("res://data/icon.png").get_base_dir())\n',
      'defaulted.gd':
        'extends Node\n\nconst SOUNDS: String = "res://sound/"\n\n\nfunc every() -> void:\n\t_sound()\n\n\n' +
        'func _sound(folder: String = SOUNDS) -> String:\n' +
        '\treturn FileAccess.get_file_as_string(folder.path_join("a.ogg"))\n',
      'paths.gd': 'class_name Paths\nextends Node\n\nconst DATA: String = "res://da" + "ta"\n',
      'joined.gd':
        'extends Paths\n\nconst LEVELS: String = DATA + "/"\n\n\nfunc read(name: String) -> String:\n' +
        '\treturn FileAccess.get_file_as_string(LEVELS.path_join(name))\n',
      'formatted.gd':
        'extends Node\n\n\nfunc read(name: String) -> String:\n' +
        '\treturn FileAccess.get_file_as_string("res://levels/%s.txt" % name)\n',
      'store.gd': 'class_name Store\nextends Node\n\nconst SAVE_ROOT: String = "user://"\n',
      'saves.gd':
        'extends Node\n\nconst SAVES: String = Store.SAVE_ROOT + "saves"\n\n\nfunc read(name: String) -> String:\n' +
        '\treturn FileAccess.get_file_as_string(SAVES.path_join(name))\n',
      'maybe.gd':
        'extends Node\n\n\nfunc there() -> bool:\n\treturn ResourceLoader.exists("res://data/maybe.tres")\n',
      'by_uid.gd': 'extends Node\n\nconst SCENE = preload("uid://b1234")\n',
      'tests/b_test.gd': 'extends GdUnitTestSuite\n\nfunc test_b(name: String) -> void:\n\tload(name)\n',
      'sounds.gd': 'class_name Sounds\nextends Node\n\nconst ROOT: String = "res://sound/"\n',
      'sound/a.ogg': 'ogg',
      'sound/player.gd': 'extends Node\n\n\nfunc play(path: String) -> void:\n\tload(path)\n',
      'tests/c_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_c(take: String) -> void:\n\tload(Sounds.ROOT + take + ".ogg")\n',
      'tests/d_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_d() -> void:\n\tload("res://data/table.tres")\n',
      '.godot/extension_list.cfg': 'res://ext/native.gdextension\n',
      'ext/native.gdextension': '[configuration]\nentry_symbol = "init"\n',
    });
    // What the engine reads at start, which every suite depends on and these cases leave aside.
    const readAtStart = (path: string): boolean =>
      ['res://project', 'res://ext', 'res://override', 'res://.godot'].some((start) =>
        path.startsWith(start),
      );
    const inputsOf = (reached: readonly string[]): string[] =>
      new SuiteInputs(new ProjectScripts(project), ['1']).inputsOf(reached);
    const printOf = (reached: readonly string[], always: readonly string[] = ['1']): string => {
      const inputs = new SuiteInputs(new ProjectScripts(project), always);
      return inputs.printOf(inputs.inputsOf(reached));
    };
    // As an engine records it: the autoload, the suite, gdUnit4, and what the project has no file of.
    const suite = [
      'res://game.gd',
      'res://tests/a_test.gd',
      'user://saved.cfg',
      'res://.godot/imported/x.ctex',
      'res://addons/gdUnit4/src/GdUnitTestSuite.gd',
    ];
    assert.deepEqual(
      inputsOf(suite),
      [
        'res://.godot/extension_list.cfg',
        'res://addons/gdUnit4/',
        'res://data/icon.png',
        'res://data/table.tres',
        'res://ext/native.gdextension',
        'res://game.gd',
        'res://helper.gd',
        'res://override.cfg',
        'res://project.godot',
        'res://tests/a_test.gd',
      ],
      'the class it names, what that preloads and what that names, its addon whole, the project, its overrides, its extensions and their list, and nothing outside the project files',
    );
    assert.deepEqual(
      inputsOf(['res://reader.gd']).filter((path) => path.startsWith('res://data') || path === EVERY_FILE),
      ['res://data/levels.json'],
      'a file read by a constant path, and no user:// file, written file or comment',
    );
    assert.ok(inputsOf(['res://lister.gd']).includes('res://levels'), 'a folder listed by a literal path');
    assert.deepEqual(inputsOf(['res://computed.gd']), [EVERY_FILE], 'a file read by a computed path');
    assert.deepEqual(inputsOf(['res://by_uid.gd']), [EVERY_FILE], 'and a preload by uid');
    assert.deepEqual(
      inputsOf(['res://checker.gd']).filter((path) => !readAtStart(path)),
      [EVERY_NAME, 'res://checker.gd'],
      'a check or listing by a computed path, as the names alone',
    );
    assert.deepEqual(
      inputsOf(['res://joined.gd']).filter((path) => !readAtStart(path)),
      ['res://joined.gd', 'res://paths.gd', 'tree:res://data/'],
      'a path joined onto an inherited constant built from literals, read as that folder whole',
    );
    assert.ok(
      inputsOf(['res://formatted.gd']).includes('tree:res://levels/'),
      'and a path formatted into a literal, as the folder it begins in',
    );
    const own = (script: string): string[] => inputsOf([script]).filter((path) => !readAtStart(path));
    assert.deepEqual(
      own('res://held.gd'),
      ['res://held.gd', 'tree:res://data/'],
      'a path held in a local set once from a constant folder, read as that folder',
    );
    assert.deepEqual(own('res://set_again.gd'), [EVERY_FILE], 'and not one set again');
    assert.deepEqual(own('res://lambda_shadowed.gd'), [EVERY_FILE], 'nor one a lambda takes as its own');
    assert.deepEqual(own('res://match_shadowed.gd'), [EVERY_FILE], 'nor one a match binds again');
    assert.deepEqual(
      own('res://parameter_shadowed.gd'),
      [EVERY_FILE],
      "nor a parameter's name a match binds",
    );
    assert.deepEqual(
      own('res://passed.gd'),
      ['res://levels', 'res://passed.gd', 'tree:res://levels/'],
      'a parameter every call fills with a path formatted onto a constant folder',
    );
    assert.deepEqual(own('res://passed_anything.gd'), [EVERY_FILE], 'and not one filled from anywhere');
    assert.deepEqual(own('res://handed.gd'), [EVERY_FILE], 'nor one of a function handed on as a value');
    assert.deepEqual(own('res://by_name.gd'), [EVERY_FILE], 'or called by its name');
    assert.deepEqual(
      own('res://globalized.gd'),
      ['res://data/icon.png', 'res://globalized.gd'],
      'a path handed to the system as the file it names',
    );
    assert.deepEqual(own('res://globalized_folder.gd'), [EVERY_FILE], 'and not one made into another');
    assert.deepEqual(
      own('res://defaulted.gd'),
      ['res://defaulted.gd', 'tree:res://sound/'],
      'a parameter left to its default',
    );
    assert.deepEqual(
      inputsOf(['res://saves.gd']).filter((path) => !readAtStart(path)),
      ['res://saves.gd', 'res://store.gd'],
      "no file for a path joined onto another class's user:// constant",
    );
    assert.ok(
      inputsOf(['res://maybe.gd']).includes('res://data/maybe.tres'),
      'a resource asked about by path',
    );

    const first = printOf(suite);
    assert.equal(printOf(suite), first, 'the same files, the same print');
    const moves = (reached: readonly string[], path: string, content: string): boolean => {
      const before = printOf(reached);
      writeFileSync(join(project, path), content);
      return printOf(reached) !== before;
    };
    assert.equal(moves(['res://reader.gd'], 'data/levels.json', '[2]\n'), true, 'the file it reads');
    assert.equal(
      moves(['res://lister.gd'], 'levels/one.txt', 'uno\n'),
      false,
      'a listed file it does not read',
    );
    assert.equal(
      moves(['res://lister.gd'], 'levels/two.txt', 'two\n'),
      true,
      'a file added to a folder it lists',
    );
    assert.equal(
      moves(['res://computed.gd'], 'other.gd', 'class_name Other\nextends Node3D\n'),
      true,
      'any file, for a computed read',
    );
    assert.equal(
      moves(['res://checker.gd'], 'other.gd', 'class_name Other\nextends Control\n'),
      false,
      "no file's content, for a computed check",
    );
    assert.equal(moves(['res://checker.gd'], 'levels/three.txt', 'three\n'), true, 'a file added anywhere');
    const beforeFolder = printOf(['res://checker.gd']);
    mkdirSync(join(project, 'art'));
    assert.notEqual(printOf(['res://checker.gd']), beforeFolder, 'and a folder');
    const named = inputsOf(['res://checker.gd']);
    const later = Date.now() + 60_000;
    const changedSince = (): boolean =>
      new SuiteInputs(new ProjectScripts(project), ['1']).modifiedAfter(named, later);
    assert.equal(changedSince(), false, 'no name changed since');
    utimesSync(join(project, 'art'), new Date(later + 5000), new Date(later + 5000));
    assert.equal(changedSince(), true, 'a folder whose entries changed since');
    assert.equal(
      moves(['res://joined.gd'], 'data/levels.json', '[3]\n'),
      true,
      'a file in the folder joined onto',
    );
    assert.equal(moves(['res://joined.gd'], 'levels/one.txt', 'eins\n'), false, 'and not one outside it');
    assert.equal(
      moves(['res://formatted.gd'], 'levels/one.txt', 'une\n'),
      true,
      'a file in the folder formatted into',
    );
    assert.equal(
      moves(['res://maybe.gd'], 'data/maybe.tres', '[gd_resource type="Resource" format=3]\n'),
      true,
      'the resource it asked about appearing',
    );
    const changes = (path: string, content: string): boolean => moves(suite, path, content);
    assert.equal(
      changes('other.gd', 'class_name Other\nextends Node2D\n'),
      false,
      'a script it never reaches',
    );
    assert.equal(
      changes(
        'helper.gd',
        'class_name Helper\nextends RefCounted\nconst TABLE = preload("res://data/table.tres")\nvar x := 1\n',
      ),
      true,
      'a class it names',
    );
    assert.equal(changes('data/icon.png', 'png2'), true, 'what a resource it preloads names');
    assert.equal(changes('game.gd', 'extends Node2D\n'), true, 'an autoload its engine loaded');
    assert.equal(
      changes('ext/native.gdextension', '[configuration]\nentry_symbol = "begin"\n'),
      true,
      'an extension the engine loads into every run',
    );
    assert.equal(
      changes('addons/gdUnit4/plugin.cfg', '[plugin]\nversion="6.1"\n'),
      true,
      'its addon, read whole',
    );
    assert.equal(
      changes('project.godot', 'config_version=5\n\n[autoload]\n\nGame="*res://game.gd"\n; edited\n'),
      true,
      'the project',
    );
    assert.notEqual(printOf(suite, ['2']), printOf(suite, ['1']), 'what every suite depends on');

    // An input changed after the run began may not be what the suite ran on.
    const scripts = new ProjectScripts(project);
    const inputs = new SuiteInputs(scripts, ['1']);
    const kept = inputs.inputsOf(suite);
    // Setting a time back is itself a change to a file, so it is done before the moment the run began.
    const aged = new Date(Date.now() - 60_000);
    utimesSync(join(project, 'data', 'icon.png'), aged, aged);
    utimesSync(join(project, 'helper.gd'), aged, aged);
    const settled = Date.now() + FILE_TIME_LAG_MS + 25;
    while (Date.now() < settled) {
      // The last change reads further back than a file's time can lag.
    }
    const began = Date.now();
    assert.equal(new SuiteInputs(scripts, ['1']).modifiedAfter(kept, began), false, 'nothing since');
    utimesSync(join(project, 'data', 'icon.png'), new Date(began + 5000), new Date(began + 5000));
    assert.equal(new SuiteInputs(scripts, ['1']).modifiedAfter(kept, began), true, 'one input since');

    // A suite has the autoloads' line, its own, and what the cache held as it began but the other
    // suites. Not what an earlier suite loaded and let go, nor the loads between suites.
    const record = join(project, 'reached.jsonl');
    writeFileSync(
      record,
      [
        { autoloads: true, reached: ['res://game.gd'] },
        { began: 'res://tests/a_test.gd', resident: ['res://game.gd'], reached: ['res://tests/a_test.gd'] },
        { suite: 'res://tests/a_test.gd', reached: ['res://levels/one.txt'] },
        {
          began: 'res://tests/b_test.gd',
          resident: ['res://game.gd', 'res://helper.gd', 'res://tests/a_test.gd'],
          reached: ['res://between.gd'],
        },
        { suite: 'res://tests/b_test.gd', reached: ['res://data/levels.json'] },
        { suite: 'res://tests/never_began_test.gd', reached: [] },
      ]
        .map((line) => `${JSON.stringify(line)}\n`)
        .join(''),
    );
    const recorded = reachedBySuite(record);
    assert.deepEqual(Object.fromEntries(recorded), {
      'res://tests/a_test.gd': {
        autoloads: ['res://game.gd'],
        during: ['res://levels/one.txt'],
        resident: ['res://game.gd'],
      },
      'res://tests/b_test.gd': {
        autoloads: ['res://game.gd'],
        during: ['res://data/levels.json'],
        resident: ['res://game.gd', 'res://helper.gd'],
      },
    });
    const ofB = new SuiteInputs(scripts, ['1']).inputsOfSuite(
      'res://tests/b_test.gd',
      recorded.get('res://tests/b_test.gd') ?? { autoloads: [], during: [], resident: [] },
    );
    assert.ok(ofB.includes('res://helper.gd'), `what the cache held as it began: ${ofB.join(', ')}`);
    assert.ok(ofB.includes('res://data/levels.json'), `what it loaded: ${ofB.join(', ')}`);
    assert.ok(
      !ofB.includes('res://levels/one.txt'),
      `not what the suite before it loaded: ${ofB.join(', ')}`,
    );
    assert.ok(!ofB.includes('res://between.gd'), `nor what was loaded between them: ${ofB.join(', ')}`);

    // Of what the cache held, a load by a path that names nothing takes it all, one by a path begun
    // with a constant what lies under it, and one by a path it names none.
    const held = (suitePath: string, resident: readonly string[]): string[] =>
      new SuiteInputs(scripts, ['1']).inputsOfSuite(suitePath, { autoloads: [], during: [], resident });
    const ofC = held('res://tests/c_test.gd', ['res://sound/a.ogg', 'res://helper.gd']);
    assert.ok(ofC.includes('res://sound/a.ogg'), `what the cache held under the start: ${ofC.join(', ')}`);
    assert.ok(!ofC.includes('res://helper.gd'), `and nothing else it held: ${ofC.join(', ')}`);
    const ofPlayer = held('res://tests/c_test.gd', [
      'res://sound/a.ogg',
      'res://sound/player.gd',
      'res://helper.gd',
    ]);
    assert.ok(
      ofPlayer.includes('res://helper.gd'),
      `everything held, once a held script loads by a path naming nothing: ${ofPlayer.join(', ')}`,
    );
    const ofD = held('res://tests/d_test.gd', ['res://helper.gd']);
    assert.ok(
      ofD.includes('res://data/table.tres') && ofD.includes('res://data/icon.png'),
      `what a load by a path it names gives, followed: ${ofD.join(', ')}`,
    );
    assert.ok(!ofD.includes('res://helper.gd'), `and nothing the cache held: ${ofD.join(', ')}`);
    assert.deepEqual(
      reachedBySuite(join(project, 'never-written.jsonl')).size,
      0,
      'an engine that never started',
    );
    // An engine ended part way through a line, as the run ends one whose autoload did not start,
    // leaves that line torn. What it recorded whole still counts.
    const torn = join(project, 'torn.jsonl');
    writeFileSync(
      torn,
      `${readFileSync(record, 'utf8')}{"began":"res://tests/c_test.gd","resident":["res://ga`,
    );
    assert.deepEqual(
      Object.fromEntries(reachedBySuite(torn)),
      Object.fromEntries(recorded),
      'a torn last line',
    );
  } finally {
    sweep(project);
  }
}

/**
 * A suite depends on every file a script, scene, shader or resource names, by whichever spelling the
 * engine takes: a constant of another script, a sum of strings, a path with a space, a binary
 * resource, an included shader, an import's materials, a base given to an inner class, a class
 * declared in lower case, a file opened by a parser, and the settings the engine reads at start.
 */
export function testASuiteDependsOnEveryFileItsScriptsAndResourcesNameInAnySpelling(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-named-'));
  try {
    const script = (body: string): string => `extends Node\n${body}\n`;
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'paths.gd': 'class_name Paths\nextends RefCounted\nconst TABLE = "res://data/t.tres"\n',
      'data/t.tres': '[gd_resource type="Resource" format=3]\n',
      'data/inner.tres': '[gd_resource type="Resource" format=3]\n',
      's_dotted.gd': script('const T = preload(Paths.TABLE)'),
      's_sum.gd': script('const T = preload("res://data/" + "t.tres")'),
      's_local.gd': script('const P = "res://data/t.tres"\nconst T = preload(P)'),
      's_literal.gd': script('const T = preload("res://data/t.tres")'),
      's_function.gd': script('func f() -> void:\n\tload("res://data/t.tres")'),
      's_chain.gd': script('const T = preload("res://chain.tres")'),
      'chain.tres': '[ext_resource type="Resource" path="res://data/t.tres" id="1"]\n',
      's_space.gd': script('const T = preload("res://scene.tscn")'),
      'scene.tscn': '[ext_resource type="Texture2D" path="res://my art/icon.png" id="1"]\n',
      'my art/icon.png': 'a',
      's_shader.gd': script('const T = preload("res://shaders/main.gdshader")'),
      'shaders/main.gdshader': 'shader_type canvas_item;\n#include "res://shaders/inc.gdshaderinc"\n',
      'shaders/inc.gdshaderinc': 'const float A = 1.0;\n',
      's_res.gd': script('const T = preload("res://pack.res")'),
      'pack.res': 'RSRC\0\0res://data/inner.tres\0\0',
      's_import.gd': script('const T = preload("res://model.glb")'),
      'model.glb': 'glb',
      'model.glb.import': '[params]\nmaterials/use_external/path="res://mats/m.tres"\n',
      'mats/m.tres': '[gd_resource type="Material" format=3]\n',
      's_inner.gd': script('class Inner extends "res://base.gd":\n\tpass'),
      'base.gd': 'extends RefCounted\n',
      's_lower.gd': script('func f() -> void:\n\thelper_thing.new()'),
      'helper_thing.gd': 'class_name helper_thing\nextends RefCounted\n',
      's_xml.gd': script('func f() -> void:\n\tvar parser := XMLParser.new()\n\tparser.open("res://x.xml")'),
      'x.xml': '<a/>',
      's_nothing.gd': script('func f() -> int:\n\treturn 1'),
    });
    const printOf = (reached: string): string => {
      const inputs = new SuiteInputs(new ProjectScripts(project), ['1']);
      return inputs.printOf(inputs.inputsOf([reached]));
    };
    const moves = (reached: string, file: string, content: string): boolean => {
      const before = printOf(reached);
      writeTree(project, { [file]: content });
      return printOf(reached) !== before;
    };
    const rules: [string, string, string, string][] = [
      ['s_literal', 'data/t.tres', '1', 'a literal preload'],
      ['s_local', 'data/t.tres', '2', 'a preload of a constant of the same script'],
      ['s_dotted', 'data/t.tres', '3', 'a preload of a constant of another script'],
      ['s_sum', 'data/t.tres', '4', 'a preload of a sum of strings'],
      ['s_function', 'data/t.tres', '5', 'a load in a function'],
      ['s_chain', 'data/t.tres', '6', 'a resource that names another resource'],
      ['s_space', 'my art/icon.png', '7', 'a path with a space in a scene'],
      ['s_shader', 'shaders/inc.gdshaderinc', '8', 'an included shader'],
      ['s_res', 'data/inner.tres', '9', 'a path in a binary resource'],
      ['s_import', 'mats/m.tres', '10', "an import's external material"],
      ['s_inner', 'base.gd', '11', 'a base given to an inner class'],
      ['s_lower', 'helper_thing.gd', '12', 'a class declared in lower case'],
      ['s_xml', 'x.xml', '13', 'a file opened by a parser'],
    ];
    assert.deepEqual(
      rules
        .filter(([suite, file, edit]) => !moves(`res://${suite}.gd`, file, `${edit}\n`))
        .map(([, file, , how]) => `${how}: ${file} is not an input`),
      [],
      'every file a script or resource names moves the print of a suite reaching it',
    );
    assert.equal(
      moves('res://s_nothing.gd', 'data/t.tres', 'other\n'),
      false,
      'and a script naming no file does not depend on one',
    );
    for (const settings of ['override.cfg', '.godot/extension_list.cfg']) {
      assert.equal(
        moves('res://s_nothing.gd', settings, '[x]\n'),
        true,
        `${settings} read at start is an input`,
      );
    }
    const base = join(project, 'case_probe');
    writeTree(project, { 'case_probe/low.gd': script('const T = preload("res://data/t.tres")') });
    if (existsSync(join(base, 'LOW.gd'))) {
      assert.equal(
        moves('res://case_probe/LOW.gd', 'data/t.tres', 'cased\n'),
        true,
        'a script named in another letter case still names what it preloads',
      );
    }
  } finally {
    sweep(project);
  }
}

/**
 * A suite reading a computed path depends on the files in a folder a link leads to, and not on a
 * folder holding a `.gdignore`, which the engine leaves out and where exports are written as suites
 * run. A suite reading data kept there names the folder with `--reach-also`.
 */
export function testAComputedReadFollowsLinksAndSkipsWhatTheEngineIgnores(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ignored-'));
  const elsewhere = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-linked-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'raw/.gdignore': '',
      'raw/a.json': '1\n',
      'fake/f.json': '1\n',
      'fake/project.godot/x.txt': '1\n',
      'demo/project.godot': 'config_version=5\n',
      'demo/d.json': '1\n',
    });
    writeTree(elsewhere, { 'shared.json': '1\n' });
    symlinkSync(elsewhere, join(project, 'linked'), 'junction');
    symlinkSync(project, join(elsewhere, 'back'), 'junction');
    const print = (): string => new SuiteInputs(new ProjectScripts(project), ['1']).printOf([EVERY_FILE]);
    const before = print();
    writeFileSync(join(elsewhere, 'shared.json'), 'changed\n');
    const linked = print();
    assert.notEqual(linked, before, 'a file in a folder a link leads to is read by a computed path');
    writeFileSync(join(project, 'raw', 'a.json'), 'changed\n');
    assert.equal(print(), linked, 'and a file in a folder holding a .gdignore is not');
    const names: string[] = [];
    walkSeen(project, (under) => names.push(under));
    assert.deepEqual(
      names,
      ['fake/f.json', 'fake/project.godot/x.txt', 'linked/shared.json', 'project.godot'],
      'a link back up the tree is not walked again, a folder named project.godot is no project and a nested project holds nothing',
    );
    const listing = (): string => new SuiteInputs(new ProjectScripts(project), ['1']).printOf([EVERY_NAME]);
    const listed = listing();
    writeFileSync(join(project, 'demo', 'e.json'), '1\n');
    assert.equal(listing(), listed, 'a file in a nested project is no name a listing sees');
    rmSync(join(project, 'demo'), { recursive: true });
    assert.notEqual(listing(), listed, 'while the nested project is itself named');
    assert.deepEqual(
      reachedAlsoSaid([join(project, 'raw')]),
      ['.gdignore\n\na.json\nchanged\n'],
      'a folder named with --reach-also is read whole, .gdignore or not',
    );
  } finally {
    sweep(project, elsewhere);
  }
}

/**
 * A file another process holds shut reads as changed now, whether a computed read walks to it, a
 * read names it or `--reach-also` names it. It never fails the run. One an export is writing under
 * a `.gdignore` is never opened.
 */
export async function testAFileHeldShutReadsAsChangedNow(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('held-file regression skipped: only Windows holds a file shut against readers');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-'));
  const held = join(project, 'saves', 'slot.tmp');
  const exporting = join(project, 'export', 'game.pck.tmp');
  writeTree(project, {
    'project.godot': 'config_version=5\n',
    'saves/slot.tmp': 'partial',
    'export/.gdignore': '',
    'export/game.pck.tmp': 'partial',
  });
  const holding = `$a = [System.IO.File]::Open('${held}', 'Open', 'ReadWrite', 'None'); $b = [System.IO.File]::Open('${exporting}', 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('held'); Start-Sleep -Seconds 60`;
  const holder = spawnHidden(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(holding, 'utf16le').toString('base64')],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  try {
    await new Promise<void>((settle, fail) => {
      holder.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('held')) {
          settle();
        }
      });
      holder.once('exit', () => {
        fail(new Error('the holder ended before it held the file'));
      });
    });
    assert.throws(() => readFileSync(held), /EBUSY/, 'the file is held shut');
    const began = Date.now();
    const walked: [string, string, number][] = [];
    walkSeen(project, (under, bytes, modified) => {
      walked.push([under, bytes.toString(), modified]);
    });
    assert.deepEqual(
      walked.map(([under, bytes]) => [under, bytes]),
      [
        ['project.godot', 'config_version=5\n'],
        ['saves/slot.tmp', 'unopened'],
      ],
      'the walk passes the held file with no content it could read, and leaves the export alone',
    );
    const slot = walked[1]?.[2] ?? 0;
    assert.ok(slot >= began, `as modified now: ${String(slot)} against ${String(began)}`);
    const inputs = new SuiteInputs(new ProjectScripts(project), ['1']);
    assert.equal(inputs.modifiedAfter([EVERY_FILE], began - 1), true, 'a computed read counts it as changed');
    assert.equal(
      inputs.modifiedAfter(['res://saves/slot.tmp'], began - 1),
      true,
      'and so does a read naming it',
    );
    const [named] = reachedAlsoSaid([held]);
    assert.match(named ?? '', /^unopened at \d+$/, 'and so does --reach-also');
  } finally {
    holder.kill();
    await new Promise((settle) => {
      if (holder.exitCode !== null) {
        settle(null);
      } else {
        holder.once('exit', settle);
      }
    });
    sweep(project);
  }
}

/**
 * An input replaced with a copy that keeps its old modification time, and an input deleted, count as
 * changed since a moment, so a pass recorded on a state the suite did not run on is not kept. So does
 * one whose time reads a tick before the moment, as a coarse file clock stamps it.
 */
export function testAnInputChangedDuringARunIsSeenWhateverItsTimeStamp(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-during-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      's.gd': 'extends Node\nconst T = preload("res://t.tres")\nconst U = preload("res://u.tres")\n',
      't.tres': 'one\n',
      'u.tres': 'two\n',
    });
    const longAgo = new Date(Date.now() - 86_400_000);
    for (const name of ['project.godot', 's.gd', 't.tres', 'u.tres']) {
      utimesSync(join(project, name), longAgo, longAgo);
    }
    const inputs = (): SuiteInputs => new SuiteInputs(new ProjectScripts(project), ['1']);
    const named = inputs().inputsOf(['res://s.gd']);
    // Every time the setup left reads further before the moment than a file's time can lag.
    const settled = (): number => {
      const at = Date.now() + FILE_TIME_LAG_MS + 25;
      while (Date.now() < at) {
        // Busy, since the case is synchronous.
      }
      return Date.now();
    };
    const since = settled();
    assert.equal(inputs().modifiedAfter(named, since), false, 'nothing is changed since');
    writeFileSync(join(project, 't.tres'), 'new!\n');
    utimesSync(join(project, 't.tres'), longAgo, longAgo);
    assert.equal(
      inputs().modifiedAfter(named, since),
      true,
      'a file replaced with the old modification time is changed',
    );
    const after = settled();
    rmSync(join(project, 'u.tres'));
    // The folder's time a tick before the moment, as a file clock that moves once a tick stamps it.
    const tick = new Date(after - 16);
    utimesSync(project, tick, tick);
    assert.equal(
      inputs().modifiedAfter(named, after),
      true,
      'and a file deleted is, its folder stamped a tick early',
    );
  } finally {
    sweep(project);
  }
}

/**
 * A walk over a project passes over a file or folder removed after it was listed, as an engine on
 * Windows removes the copy of a library it loads, and a suite's print leaves such copies out.
 */
export function testAFileGoneBetweenTheListingAndTheReadIsPassedOver(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gone-'));
  const tree = { 'a.gd': 'a', 'b.gd': 'b', 'c.gd': 'c', 'd/e.gd': 'e' };
  // The first file read takes every other entry away, whichever order the listing came in.
  const takeTheRest = (kept: string): void => {
    for (const name of ['a.gd', 'b.gd', 'c.gd', 'd'].filter((one) => one !== kept)) {
      rmSync(join(project, name), { recursive: true });
    }
  };
  try {
    writeTree(project, tree);
    const walked: string[] = [];
    walkSeen(project, (under, bytes) => {
      if (walked.length === 0) {
        takeTheRest(under);
      }
      walked.push(`${under}=${bytes.toString('utf8')}`);
    });
    assert.deepEqual(walked, ['a.gd=a'], 'the walk a suite print reads');

    writeTree(project, tree);
    const scripts: string[] = [];
    eachScript(project, (script, source) => {
      if (scripts.length === 0) {
        takeTheRest(script.slice('res://'.length));
      }
      scripts.push(`${script}=${source}`);
    });
    assert.equal(scripts.length, 1, `the walk over every script: ${JSON.stringify(scripts)}`);

    // Gone is the one failure passed over.
    assert.equal(statOf(join(project, 'gone.gd')), undefined);
    assert.equal(bytesOf(join(project, 'gone.gd')), null);
    assert.equal(listedContentOf(join(project, 'gone.gd')), null);
    assert.deepEqual(entriesOf(join(project, 'gone')), []);
    // A failure both runtimes throw on every platform. Bun on Linux and macOS lists a file as a
    // directory without ENOTDIR.
    const unreadable = join(project, 'a\0.gd');
    assert.throws(() => entriesOf(unreadable), { code: 'ERR_INVALID_ARG_VALUE' });
    assert.throws(() => bytesOf(unreadable), { code: 'ERR_INVALID_ARG_VALUE' });

    const copies = ['~lib.dll', '~LIB.DLL', '~lib_0.pdb', '~lib_12.pdb', '~lib.dll.aside-40-1700000000000'];
    const kept = ['lib.dll', '~notes.txt', '~lib_x.pdb', '~lib.pdb', '~other.dll', 'lib_0.pdb'];
    assert.deepEqual(
      [...copies, ...kept].filter((name) => isLibraryCopy(name, ['lib.dll', 'notes.txt'])),
      copies,
    );

    writeTree(project, { 'project.godot': 'config_version=5\n', 'bin/lib.dll': 'dll', 'bin/notes.txt': 'n' });
    const print = (): string => new SuiteInputs(new ProjectScripts(project), ['1']).printOf([EVERY_FILE]);
    const before = print();
    writeTree(project, { 'bin/~lib.dll': 'dll', 'bin/~lib_0.pdb': 'pdb' });
    assert.equal(print(), before, "an engine's copies of a library are no input");
    writeTree(project, { 'bin/~notes.txt': 'n' });
    assert.notEqual(print(), before, 'a file of the project whose name starts with ~ is one');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * Windowed suites are dealt over several windowed engines, each in a lane and on a desktop of its
 * own, and one engine keeps them all in one. No engine starts here, so CI's engine legs need not
 * run it for the dealing to be checked.
 */
export function testWindowedSuitesAreDealtOverWindowedEngines(): void {
  const unit = (name: string, windowed: boolean): Unit => ({
    suite: `res://tests/${name}_test.gd`,
    cases: ['test_one'],
    cost: 100,
    timed: true,
    windowed,
    accessible: false,
    headless: !windowed,
  });
  const windowed = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => unit(name, true));
  const all = [...windowed, unit('h1', false), unit('h2', false)];
  const declaredOf = (units: readonly Unit[]): Map<string, readonly string[]> =>
    new Map(units.map((one) => [one.suite, one.cases]));
  const windowedPlans = (plans: readonly EnginePlan[]): EnginePlan[] => plans.filter((plan) => plan.windowed);

  const many = windowedPlans(dealt(all, declaredOf(all), 3, Number.POSITIVE_INFINITY));
  assert.deepEqual(
    many.map((plan) => plan.lane),
    [0, 1, 2],
    'six windowed suites and three engines make three windowed engines, each in a lane of its own',
  );
  assert.deepEqual(
    many.flatMap((plan) => plan.suites.map((suite) => suite.path)).toSorted(),
    windowed.map((one) => one.suite).toSorted(),
    'and between them they hold every windowed suite once',
  );
  assert.deepEqual(
    many.map((plan) => plan.suites.length),
    [2, 2, 2],
    'dealt evenly',
  );
  assert.equal(
    windowedPlans(dealt(all, declaredOf(all), 1, Number.POSITIVE_INFINITY)).length,
    1,
    'a run of one engine keeps the windowed suites in one',
  );
  assert.equal(
    windowedPlans(dealt(all, declaredOf(all), 3)).length,
    1,
    'a platform allowing one windowed engine keeps them in one',
  );
  assert.equal(windowedEnginesFor('linux'), 1, 'Linux has one display for every window');
  assert.equal(windowedEnginesFor('darwin'), 1, 'and so does macOS');
  assert.equal(windowedEnginesFor('win32'), 3, 'Windows gives each its own desktop, and three share one GPU');

  const shares = new Shares(all, declaredOf(all), 3, Number.POSITIVE_INFINITY);
  const drawn = [shares.next(0), shares.next(1), shares.next(2)];
  assert.deepEqual(
    drawn.map((plan) => plan?.windowed),
    [true, true, true],
    'shares hand each of the first three lanes a windowed part',
  );
  assert.deepEqual(
    drawn.map((plan) => plan?.suites.length),
    [2, 2, 2],
    'of equal size',
  );
  assert.equal(shares.next(0)?.windowed, false, 'and what follows is headless');
  const alone = new Shares(all, declaredOf(all), 1, Number.POSITIVE_INFINITY);
  assert.equal(alone.next(0)?.suites.length, 6, 'one lane takes every windowed suite whole');

  const desktops = [0, 1, 2].map(windowedDesktop);
  assert.equal(desktops[0], HIDDEN_DESKTOP, 'the first lane keeps the shared desktop');
  assert.equal(new Set(desktops).size, 3, 'and every lane has a desktop of its own');
}

/**
 * An engine runs the cheap end of what it was dealt first, while the units go to lanes slowest first
 * as ever. A slow unit run first meets its sibling engines starting and ranks first again for it.
 */
export function testAnEngineRunsTheCheapEndOfItsUnitsFirst(): void {
  const unit = (name: string, cost: number, windowed = false, cases = ['test_one'], row?: number): Unit => ({
    suite: `res://tests/${name}_test.gd`,
    cases,
    ...(row === undefined ? {} : { row: { index: row, rest: false } }),
    cost,
    timed: true,
    windowed,
    accessible: false,
    headless: !windowed,
  });
  const declaredOf = (units: readonly Unit[]): Map<string, readonly string[]> =>
    new Map(units.map((one) => [one.suite, one.cases]));
  const named = (plan: EnginePlan): string[] =>
    plan.suites.map((one) => one.path.replace('res://tests/', '').replace('_test.gd', ''));

  const lone = [unit('big', 20), unit('a', 1), unit('b', 1), unit('c', 1)];
  const [only] = dealt(lone, declaredOf(lone), 1);
  assert.deepEqual(only && named(only), ['a', 'b', 'c', 'big'], 'a lane dealt a 20 s unit runs it last');
  assert.equal(only?.cost, 23, 'and its total is what it was');

  const many = [unit('s20', 20), unit('s9', 9), unit('s8', 8), unit('s3', 3), unit('s2', 2), unit('s1', 1)];
  const lanes = dealt(many, declaredOf(many), 3);
  assert.deepEqual(
    lanes.map((plan) => [plan.lane, plan.cost]),
    [
      [0, 20],
      [1, 12],
      [2, 11],
    ],
    'units go slowest first to the lane with least, so every lane keeps its total',
  );
  assert.deepEqual(
    lanes.map(named),
    [['s20'], ['s1', 's2', 's9'], ['s3', 's8']],
    'and each lane runs its cheapest suite first',
  );

  const mixed = [unit('w1', 4, true), unit('w2', 2, true), unit('h1', 10), unit('h2', 1), unit('h3', 2)];
  const [window, after] = dealt(mixed, declaredOf(mixed), 1);
  assert.deepEqual(
    [window?.windowed, window && named(window), after?.windowed, after && named(after)],
    [true, ['w2', 'w1'], false, ['h2', 'h3', 'h1']],
    'the windowed engine and the headless one after it in its lane each order their own units',
  );

  // A suite is as dear as its units together, and its units keep the declared case and row order.
  const declared = ['test_a', 'test_b'];
  const split = [
    unit('x', 1, false, ['test_b']),
    unit('x', 5, false, ['test_a']),
    unit('y', 3),
    unit('z', 4, false, ['test_a'], 1),
    unit('z', 0.5, false, ['test_a'], 0),
  ];
  const along = new Map([...declaredOf(split), ['res://tests/x_test.gd', declared]]);
  assert.deepEqual(
    cheapestFirst(split, along).map((one) => [one.suite.slice(12, 13), one.cases[0], one.row?.index]),
    [
      ['y', 'test_one', undefined],
      ['z', 'test_a', 0],
      ['z', 'test_a', 1],
      ['x', 'test_a', undefined],
      ['x', 'test_b', undefined],
    ],
    'a suite splits no further than its total, and its later cheaper case stays after the earlier',
  );

  // Ties go by path, case and row, whatever order the units arrive in.
  const ties = [
    unit('c', 2),
    unit('a', 2),
    unit('b', 2),
    unit('m', 1, false, ['test_a'], 1),
    unit('m', 1, false, ['test_a'], 0),
  ];
  const reference = cheapestFirst(ties, declaredOf(ties));
  const turned = [2, 4, 0, 3, 1].map((at) => ties.at(at) ?? unit('missing', 0));
  for (const shuffled of [ties.toReversed(), turned]) {
    assert.deepEqual(
      cheapestFirst(shuffled, declaredOf(ties)),
      reference,
      'a plan is the same in any input order',
    );
  }
  assert.deepEqual(
    reference.map((one) => [one.suite.slice(12, 13), one.row?.index]),
    [
      ['a', undefined],
      ['b', undefined],
      ['c', undefined],
      ['m', 0],
      ['m', 1],
    ],
    'equal costs order by path, then row',
  );

  // Shares are drawn slowest first, each one run cheapest first.
  const queue = [30, 25, 20, 15, 10, 5].map((cost) => unit(`s${String(cost)}`, cost));
  const shares = new Shares(queue, declaredOf(queue), 2);
  const drawn: string[][] = [];
  for (let share = shares.next(0); share !== null; share = shares.next(0)) {
    drawn.push(named(share));
  }
  assert.deepEqual(
    drawn,
    [
      ['s20', 's30'],
      ['s5', 's25'],
      ['s10', 's15'],
    ],
    'the first share holds the slowest, and each runs its cheaper suites first',
  );

  // The windowed units' float sum picks the headless lanes, so it cannot depend on their input order.
  const windowedUnits = [unit('w1', 45, true), unit('w2', 5, true), unit('w3', 0.02, true)];
  const headlessUnits = [0.3, 0.4, 0.1, 55.019999999999996].map((cost, at) => unit(`h${String(at)}`, cost));
  const lanesFor = (all: readonly Unit[]): string[][] =>
    dealt(all, declaredOf(all), 3).map((plan) => [String(plan.lane), ...named(plan)]);
  assert.deepEqual(
    lanesFor([...windowedUnits.toReversed(), ...headlessUnits]),
    lanesFor([...windowedUnits, ...headlessUnits]),
    'a plan is the same whichever order the windowed units come in',
  );

  // The rows an engine leaves to the others are a set, listed by index whatever the input order.
  const rowUnits = [1, 0, 3, 2].map((index) => ({
    ...unit('rows', 10 - index * 3, false, ['test_m'], index),
    row: { index, rest: index === 3 },
  }));
  const holdingTheRest = dealt(rowUnits, declaredOf(rowUnits), 3).flatMap((plan) =>
    plan.suites.flatMap((suite) => (suite.rows?.['test_m'] ? [suite.rows['test_m']] : [])),
  );
  assert.deepEqual(
    holdingTheRest.filter((share) => 'besides' in share),
    [{ besides: [0, 1] }],
    'the engine taking the last row lists the others sorted',
  );
}

/**
 * Real engine: an engine's suites run in the order its plan lists them, which puts the dearest suite
 * last. Each suite appends its name to a file as it runs.
 */
export function testAnEngineRunsItsSuitesCheapestFirstInTheGame(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('cheapest-first regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-cheap-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-slots-'));
  try {
    const marker = join(project, 'order.txt').replaceAll('\\', '/');
    const suite = (name: string): string =>
      `extends GdUnitTestSuite\n\nfunc test_${name}() -> void:\n\tvar file := FileAccess.open("${marker}", FileAccess.READ_WRITE if FileAccess.file_exists("${marker}") else FileAccess.WRITE)\n\tfile.seek_end()\n\tfile.store_line("${name}")\n\tfile.close()\n`;
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\nconfig/name="CheapFirst"\n',
      'tests/a_slow_test.gd': suite('a'),
      'tests/b_quick_test.gd': suite('b'),
      'tests/c_quick_test.gd': suite('c'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const gateTimes = join(project, 'gate', 'suite-times.json');
    mkdirSync(dirname(gateTimes), { recursive: true });
    writeFileSync(
      gateTimes,
      JSON.stringify({
        'res://tests/a_slow_test.gd': { seconds: 20, cases: { test_a: 20 } },
        'res://tests/b_quick_test.gd': { seconds: 1, cases: { test_b: 1 } },
        'res://tests/c_quick_test.gd': { seconds: 1, cases: { test_c: 1 } },
      }),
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
        gateTimes,
        '--engines',
        '1',
        '--slot-count',
        '1',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, GODOT_PATH: godotPath },
        timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      },
    );
    assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
    assert.deepEqual(
      readFileSync(join(project, 'order.txt'), 'utf8').split('\n').filter(Boolean),
      ['b', 'c', 'a'],
      'the engine ran the 1 s suites before the 20 s one it was dealt first',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
  }
}
