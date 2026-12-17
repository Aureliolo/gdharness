import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolResponse } from '../../src/answer-json.js';
import { withCallSignal } from '../../src/call-signal.js';
import type { CutTestRun } from '../../src/cut-test-run.js';
import { keepCutTestRun, takeCutTestRun } from '../../src/cut-test-run.js';
import { inTurns, roomFor } from '../../src/engine-launch.js';
import { Refusal } from '../../src/errors.js';
import {
  engineRunnerOf,
  enginesOfTestRun,
  runEngines,
  type TestEnginePlan,
  windowedNeeds,
  windowNoteFor,
} from '../../src/server/test-run.js';
import type { HandedSuite, RowShare } from '../../src/suite-judge.js';
import { judgeEngine, rowsAcross, uncollectedSaid, versionFault } from '../../src/suite-judge.js';
import { keptJson, leftOf, parseKept, shareRan, withoutShare, withShare } from '../../src/suite-kept.js';
import type { DeclaredSuite, EnginePlan, Unit } from '../../src/suite-plan.js';
import {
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
  windowedSaid,
  windowNeedsOf,
} from '../../src/suite-plan.js';
import { acrossSaid, engineSaid, reachedAlsoSaid, roomSaid, sharesSaid } from '../../src/suite-run.js';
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
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

export function testAnUntimedSuiteIsNeverBatchedWithTimedOnes(): void {
  const unit = (name: string, cost: number, timed: boolean): Unit => ({
    suite: `res://tests/${name}_test.gd`,
    cases: ['test_a'],
    cost,
    timed,
    windowed: false,
    accessible: false,
    headless: true,
  });
  const units = [
    unit('others_b', 27, true),
    unit('reach', 1, true),
    unit('desk', 21, true),
    unit('mouse', 12, false),
  ];
  const shares = new Shares(units, new Map(units.map((u) => [u.suite, u.cases])), 2, 1, 40);
  const handed: string[][] = [];
  for (let plan = shares.next(0); plan !== null; plan = shares.next(0, 'headless')) {
    handed.push(plan.suites.map((s) => s.path));
  }
  assert.ok(
    handed.some((paths) => paths.length === 1 && paths[0]?.includes('mouse_test')),
    `the untimed suite is a share of its own: ${JSON.stringify(handed)}`,
  );
  assert.equal(handed.flat().length, 4, 'and every suite is handed out once');

  const guessed = ['a', 'b', 'c', 'd'].map((name) => unit(name, 1, false));
  const together = new Shares(guessed, new Map(guessed.map((u) => [u.suite, u.cases])), 2, 1, 40);
  assert.equal(
    together.next(0)?.suites.length,
    4,
    'a run with no recorded times keeps its small suites together',
  );
}

/**
 * A suite's pass kept in one checkout holds in another of the same project and engine, though a
 * game's junction to the shared install and a pin file's depth differ between checkouts.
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
    // A folder is keyed by the files in it.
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
 * trailing slash. Windows opens `Tests/A_Test.gd` for `tests/a_test.gd` but the script map keeps disk case.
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
 * A script extending an inner class of another script is a suite only when that inner class is one,
 * so `extends Outer.InnerSuite` is not read as `extends Outer`.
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
    await new Promise((settle) => {
      setTimeout(settle, 60);
    });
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
        // Untimed: the mean of the measured suites, whole.
        [small.path, ['test_s'], (12 + 10 + 4) / 3, false],
      ],
      'past the split, case by case with the time around them; at it, whole; a windowed one whole',
    );
    // About 34.7 s of suites whole: 12, 10, 4 and the untimed one's 8.7.
    const four = [big, edge, shown, small];
    assert.equal(
      splitPastFor(four, times, 4),
      SPLIT_PAST_SECONDS,
      'never under the floor, past 7.5 s a share',
    );
    assert.ok(
      Math.abs(splitPastFor(four, times, 2) - (26 + 26 / 3) / 2) < 1e-9,
      "an engine's share of the run",
    );
    assert.ok(
      Math.abs(splitPastFor(four, times, 0) - (26 + 26 / 3)) < 1e-9,
      'and the whole run for one engine, or none said',
    );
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
    // Four lanes: the windowed units alone in the first, the rest slowest first to the lightest lane.
    // The windowed lane starts at its 4 s plus the 5 s a following engine takes to start, so nothing
    // follows it.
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
        [
          2,
          false,
          26 / 3 + 3,
          [
            [big.path, ['test_z']],
            [small.path, ['test_s']],
          ],
          [`${big.path}:test_x`, `${big.path}:test_y`],
        ],
        [3, false, 11, [[big.path, ['test_x', 'test_y']]], [`${big.path}:test_z`]],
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
    // has and the two new files none. The new files are priced at the mean of the measured suites.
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
    const facesUnits = unitsOf(faces, splitTimes);
    const mean = (262 + 5 * 0.5) / 6;
    assert.deepEqual(
      facesUnits.filter((unit) => unit.suite !== faces[0]?.path).map((unit) => [unit.suite, unit.cost]),
      [faces[1], faces[2]].map((s) => [s?.path, mean]),
      'a suite with no time of its own costs the mean of the measured suites, whole',
    );
    assert.deepEqual(
      dealt(facesUnits, facesDeclared, 3)
        .flatMap((plan) => plan.suites.map((s) => s.path))
        .toSorted(),
      faces.map((s) => s.path).toSorted(),
      'and every suite is dealt once',
    );
    assert.equal(
      dealt(unitsOf(faces, splitTimes), facesDeclared, 2).length,
      2,
      'and no more engines than the run may have',
    );
    // A project's first run: nothing is timed, so every case costs the 0.02 s guess.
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
        [0, false, 32 + 2 / 3],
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
      'the windowed suite first and alone, then the slowest left, with cheaper ones beside it only where they fit in its cost',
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
    // Each suite over one engine start's work is a share of its own, since the engine is reused.
    const crumbs = [8, 7, 6, 5, 4].map((cost, index) => unit(`c${String(index)}`, cost));
    const crumbShares = new Shares(crumbs, new Map(crumbs.map((u) => [u.suite, u.cases])), 4);
    assert.deepEqual(
      [crumbShares.next(0), crumbShares.next(1), crumbShares.next(2)].map((plan) => plan?.suites.length ?? 0),
      [1, 1, 1],
      'suites of 8, 7 and 6 s are a share each, the slowest first',
    );
    assert.equal(
      sharesSaid(2, 3),
      '2 of the 3 slots this run uses were free as it began, so its engines are handed the suites a share at a time as each starts, and an engine starts as each slot comes free.',
    );
    assert.match(sharesSaid(1, 2), /^1 of the 2 slots this run uses was free as it began/);
    // How many ran together, which a run handed out by shares says beside how many it started.
    const engineAt = (began: number, seconds: number, windowed = false) => ({
      began,
      seconds,
      handedOn: false,
      plan: { windowed },
    });
    const handedAt = (began: number, seconds: number) => ({ ...engineAt(began, seconds), handedOn: true });
    assert.deepEqual(
      [
        acrossSaid([engineAt(0, 2), engineAt(2000, 1), engineAt(2500, 1)]),
        acrossSaid([engineAt(1000, 1), engineAt(0, 1)]),
        acrossSaid([engineAt(0, 2), engineAt(1000, 2)]),
        acrossSaid([engineAt(0, 1)]),
        acrossSaid([engineAt(0, 3), handedAt(3000, 1), handedAt(4000, 1), engineAt(0, 5, true)]),
        acrossSaid([engineAt(0, 2), handedAt(2000, 2), engineAt(0, 1), engineAt(1000, 1)]),
      ],
      [
        'across 3 engines (at most 2 at once)',
        'across 2 engines (at most 1 at once)',
        'across 2 engines',
        'across 1 engine',
        'across 2 engines over 4 shares (1 windowed)',
        'across 3 engines over 4 shares (at most 2 at once)',
      ],
      'one ending as the next begins is not two at once',
    );
    assert.match(sharesSaid(0, 4), /^None of the 4 slots this run uses were free as it began/);

    let going = 0;
    let most = 0;
    const turned = await inTurns([30, 10, 20, 5], 2, async (wait, index) => {
      going += 1;
      most = Math.max(most, going);
      await new Promise((settle) => {
        setTimeout(settle, wait);
      });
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
    assert.deepEqual(
      timesAfter(
        rowTimes,
        [lone_],
        [
          {
            printed: rowRun(lone_.path, [[0, '1s 0ms']], true, [1]),
            plan: {
              suites: [{ path: lone_.path, cases: ['test_only'], rows: { test_only: { only: [0] } } }],
            },
          },
          {
            printed: rowRun(lone_.path, [], false),
            plan: {
              suites: [{ path: lone_.path, cases: ['test_only'], rows: { test_only: { besides: [0] } } }],
            },
          },
        ],
        declaredNow,
        new Set([`${lone_.path}:test_only`]),
      )[lone_.path],
      { seconds: 7, cases: { test_only: 5 }, rows: { test_only: [1, 4] } },
      'unless an engine that closed it found how many rows the case has now, which drops the rows it lost',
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
 * A suite dealt over several engines keeps each share that passed, so a run cut before its last engine ends
 * leaves the next one only what is not kept: the cases, and the rows of a case dealt by rows.
 */
export function testPassedSharesOfADealtSuiteAreKeptAndOnlyTheRestIsDealt(): void {
  const path = 'res://tests/wide_test.gd';
  const suite: DeclaredSuite = {
    path,
    cases: ['test_a', 'test_b', 'test_c'],
    windowed: false,
    headless: false,
    together: false,
    accessible: false,
  };
  const declared = new Map([[path, suite.cases]]);
  const times = {
    [path]: {
      seconds: 60,
      cases: { test_a: 10, test_b: 10, test_c: 40 },
      rows: { test_c: [10, 10, 10, 10] },
    },
  };
  const printOf = (inputs: readonly string[]): string => inputs.join('|');
  const passed = { print: printOf(['res://x.gd']), inputs: ['res://x.gd'] };
  const handedRows = (rows: RowShare): HandedSuite => ({ path, cases: ['test_c'], rows: { test_c: rows } });
  const printedRows = (rows: number[]) => rows.map((row) => ({ func: 'test_c', row }));

  // Three shares, the third cut: the first two passed, as each engine ended.
  const whole = shareRan(
    { path, cases: ['test_a', 'test_b'] },
    [
      { func: 'test_a', row: null },
      { func: 'test_b', row: null },
    ],
    passed,
  );
  const front = shareRan(handedRows({ only: [0, 1] }), printedRows([0, 1]), passed);
  assert.deepEqual(front.rows, { test_c: { rows: [0, 1], rest: false } }, 'the rows an engine printed');
  const kept = withShare(withShare(undefined, whole, suite.cases, printOf), front, suite.cases, printOf);
  assert.equal(kept.whole, undefined, 'two shares of three keep the suite whole no more');
  assert.equal(kept.shares.length, 2);

  // The file round-trips, and an entry of the old shape, a whole pass alone, still reads.
  assert.deepEqual(parseKept({ [path]: keptJson(kept) })[path], kept);
  assert.deepEqual(parseKept({ [path]: passed })[path], { whole: passed, shares: [] }, 'an old whole entry');

  const left = leftOf(suite, kept.shares);
  assert.deepEqual(
    [left?.cases, left?.keptRows],
    [['test_c'], { test_c: [0, 1] }],
    'only the case with rows left is dealt, minus the rows kept',
  );
  assert.notEqual(left, null);
  const units = unitsOf(left === null ? [] : [left], times);
  assert.deepEqual(
    units.map((unit) => [unit.row?.index, unit.row?.rest, unit.row?.kept]),
    [
      [2, false, undefined],
      [3, true, [0, 1]],
    ],
    'the remaining rows, the last one taking the rest and the kept rows',
  );
  assert.deepEqual(
    dealt(units, declared, 2)
      .flatMap((plan) => plan.suites.map((one) => JSON.stringify(one.rows?.['test_c'])))
      .toSorted(),
    [JSON.stringify({ besides: [0, 1, 2] }), JSON.stringify({ only: [2] })],
    'dealt over two engines, the one taking the rest leaves out the kept rows too',
  );
  const one = inEngines(units, declared);
  assert.deepEqual(
    one.map((plan) => [plan.suites, plan.skipping]),
    [
      [
        [{ path, cases: ['test_c'], rows: { test_c: { besides: [0, 1] } } }],
        [`${path}:test_a`, `${path}:test_b`],
      ],
    ],
    'one engine left with every remaining row still leaves the kept ones out, and the kept cases',
  );

  // A rest share that failed keeps nothing and leaves the shares that passed.
  assert.deepEqual(
    withoutShare(kept, handedRows({ besides: [0, 1] })),
    { shares: kept.shares },
    'a failed share takes no kept row with it, and the whole keeping goes',
  );
  assert.deepEqual(
    withoutShare(kept, handedRows({ only: [1] }))?.shares.map((share) => share.rows),
    [undefined, { test_c: { rows: [0], rest: false } }],
    'and a row it was dealt is run again',
  );

  // The rest share passing keeps the suite whole.
  const rest = shareRan(handedRows({ besides: [0, 1] }), printedRows([2, 3, 4]), passed);
  assert.deepEqual(
    rest.rows,
    { test_c: { rows: [2, 3, 4], rest: true } },
    'the rows printed, not the besides list',
  );
  const everything = withShare(kept, rest, suite.cases, printOf);
  assert.deepEqual(everything, { whole: passed, shares: [] });
  const gapped = withShare(
    kept,
    shareRan(handedRows({ besides: [0, 1] }), printedRows([3, 4]), passed),
    suite.cases,
    printOf,
  );
  assert.equal(gapped.whole, undefined, 'a row nobody ran leaves a gap, so the case is not kept');

  // A share run again takes the rest from the older one that held it.
  const tail = shareRan(handedRows({ besides: [0, 1, 2] }), printedRows([3, 4]), passed);
  const before = withShare(withShare(undefined, whole, suite.cases, printOf), tail, suite.cases, printOf);
  assert.deepEqual(
    withShare(before, tail, suite.cases, printOf).shares,
    [whole, tail],
    'the older share holds nothing after it, so it is dropped',
  );

  // A share whose inputs changed since is forgotten.
  const stale = withShare(kept, rest, suite.cases, (inputs) => `new ${inputs.join('|')}`);
  assert.deepEqual(stale.shares, [rest], 'the older shares are forgotten and only the one just run is kept');
}

export function testRowsKeptByAnEarlierRunAreNotFaultedAsMissing(): void {
  const path = 'res://tests/wide_test.gd';
  const handed: HandedSuite[] = [{ path, cases: ['test_c'], rows: { test_c: { besides: [0, 1] } } }];
  const printed = readRun(
    [
      `Run Test Suite: ${path}`,
      ...[2, 3].map((row) => caseLine(path, `test_c:${String(row)} (${String(row)})`, 'PASSED', '1s 0ms')),
      'Statistics: 2 test cases | PASSED 3s 0ms',
    ].join('\n'),
  );
  assert.deepEqual(
    rowsAcross([{ handed, printed }]).map((fault) => fault.fault),
    [`${path} > test_c did not run row 0, row 1 in any of the 1 engines its rows were dealt to`],
    'rows no engine ran are a fault',
  );
  assert.deepEqual(
    rowsAcross([{ handed, printed }], new Map([[`${path} > test_c`, [0, 1]]])),
    [],
    'unless an earlier run kept them as passed',
  );
  const none = readRun([`Run Test Suite: ${path}`, 'Statistics: 0 test cases | PASSED 0s 0ms'].join('\n'));
  assert.deepEqual(
    rowsAcross([{ handed, printed: none }], new Map([[`${path} > test_c`, [0, 1]]])),
    [],
    'an engine left only kept rows runs none and is no fault',
  );
  assert.deepEqual(
    rowsAcross([{ handed, printed: none }]).map((fault) => fault.fault),
    [`${path} > test_c ran in none of the 1 engines its rows were dealt to`],
    'which is one when nothing was kept',
  );
}
