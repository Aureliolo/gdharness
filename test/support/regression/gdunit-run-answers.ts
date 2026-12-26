import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asArray, asNumber, get, text } from '../json.js';
import { ENGINE_CALL_TIMEOUT_MS } from './played-games.js';
import type { ToolCall } from './stdio-server.js';

export interface GdUnitRunFixture {
  call: ToolCall;
  projectDir: string;
}

export async function nothingRanAndStoppedEarly({ call, projectDir }: GdUnitRunFixture): Promise<void> {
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
    await call('project_test', { projectPath: projectDir, path: 'test/long' }, ENGINE_CALL_TIMEOUT_MS * 3),
  ) as unknown;
  rmSync(join(projectDir, 'test', 'long'), { recursive: true, force: true });
  assert.equal(get(long, 'printed'), undefined, 'a run says nothing of what it printed unless asked');
  assert.deepEqual(
    asArray(get(long, 'warnings') ?? []).map((warning) => get(warning, 'path')),
    ['res://test/long/a_leaves_test.gd'],
    JSON.stringify(long, null, 2),
  );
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
}

export async function pathsAndNamedSets({ call, projectDir }: GdUnitRunFixture, run: unknown): Promise<void> {
  assert.equal(get(run, 'notRun'), undefined, JSON.stringify(run, null, 2));

  const stopped: unknown = JSON.parse(
    await call('project_test', { projectPath: projectDir, failFast: true }, ENGINE_CALL_TIMEOUT_MS * 3),
  );
  assert.equal(get(stopped, 'passed'), false, JSON.stringify(stopped, null, 2));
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
  assert.equal(get(stopped, 'testsNotRun'), undefined, JSON.stringify(stopped, null, 2));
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
  const overlapping: unknown = JSON.parse(
    await call(
      'project_test',
      { projectPath: projectDir, path: ['test/sums_test.gd', 'test', 'res://test/sums_test.gd'] },
      ENGINE_CALL_TIMEOUT_MS * 3,
    ),
  );
  assert.equal(get(overlapping, 'tests'), get(run, 'tests'), JSON.stringify(overlapping, null, 2));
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
  const none = await call(
    'project_test',
    { projectPath: projectDir, path: ['test/gone_test.gd', 'gone'] },
    ENGINE_CALL_TIMEOUT_MS * 3,
  );
  assert.match(none, /^No tests ran: nothing at res:\/\/test\/gone_test\.gd and res:\/\/gone\./, none);
  const noneAnswer: unknown = JSON.parse(none.slice(none.indexOf('{')));
  assert.deepEqual(
    [get(noneAnswer, 'passed'), get(noneAnswer, 'tests'), get(noneAnswer, 'classes')],
    [false, 0, undefined],
    `refused before the class list was rebuilt for a run: ${none}`,
  );
}

export async function aPassingSuitesPrintedLines({ call, projectDir }: GdUnitRunFixture): Promise<void> {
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
}
