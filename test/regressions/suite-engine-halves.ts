import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolResponse } from '../../src/answer-json.js';
import { withCallSignal } from '../../src/call-signal.js';
import { type CutTestRun, keepCutTestRun, takeCutTestRun } from '../../src/cut-test-run.js';
import {
  engineRunnerOf,
  enginesOfTestRun,
  runEngines,
  type TestEnginePlan,
} from '../../src/server/test-halves.js';
import { windowedNeeds, windowNoteFor } from '../../src/server/test-window.js';
import { versionFault } from '../../src/suite-judge.js';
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
import { readRun } from '../support/regression/console-reports.js';
import { writeTree } from '../support/regression/scene-trees.js';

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
    process.env['GDHARNESS_SUITE_FILES_ONLY'] = '1';
    assert.equal(folder({}), null, 'the refusal is left to the single run, before any cut');
    delete process.env['GDHARNESS_SUITE_FILES_ONLY'];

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

  assert.equal(timeLeft(600_000, 1000, 61_000), 540_000);
  assert.equal(timeLeft(1000, 0, 5000), 0, 'and never a made-up floor');
  rmSync(project, { recursive: true, force: true });
}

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

  const timed = driven([reply({ passed: true, tests: 1 }), reply({ passed: true, tests: 1 })], {
    clock: [1000, 1000, 13_000],
  });
  await timed.run();
  assert.deepEqual(
    timed.seen.map((call) => call['timeoutMs']),
    [20_000, 8000],
    'the second engine is handed what is left of the call, and the first the whole of it',
  );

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

  const between = driven([reply({ passed: true, tests: 1 })], { aborted: () => true, clock: [Date.now()] });
  await between.run();
  assert.equal(between.seen.length, 1, 'the headless engine never starts');
  const betweenRecord = takeCutTestRun(root);
  assert.ok(betweenRecord !== null, 'a record is kept');
  assert.deepEqual(betweenRecord.paths, [windowedPath, ...headlessPaths]);
  assert.deepEqual(betweenRecord.suitesFinished, [windowedPath]);

  const earlier: CutTestRun = { cutAt: '2000-01-01T00:00:00.000Z', paths: ['res://tests/old_test.gd'] };
  keepCutTestRun(root, earlier);
  const lastCut = driven([reply({ passed: true, tests: 1 }), reply({ passed: true, tests: 1 })], {
    aborted: (call) => call === 2,
    clock: [Date.now()],
  });
  await lastCut.run();
  assert.deepEqual(takeCutTestRun(root), earlier, 'the earlier record is kept as a single run keeps it');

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

  const note = windowNoteFor(['res://tests/menu_test.gd'], ['res://tests/stood_test.gd'], []);
  assert.match(
    note,
    /stood_test\.gd says it runs headless, and every case of it was left out, so it ran no case in the window\.$/,
  );
  assert.doesNotMatch(note, /also declares/, 'and the reason is not an accessibility declaration');
  rmSync(root, { recursive: true, force: true });
}

export function testTwoEngineAnswersAreMergedAsOneRun(): void {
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
}

export function testAnEngineIsHeldToTheVersionItsBannerSays(): void {
  assert.equal(
    readRun('Godot Engine v4.7.2.stable.official.ed1daf0bf - https://godotengine.org\nGodot Engine v9.9.9\n')
      .engineVersion,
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
}
