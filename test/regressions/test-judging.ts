import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, get, text } from '../support/json.js';
import { FED_A, FED_B, type FedSuite, fedCase, fedRunAnswered } from '../support/regression/fed-runs.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';

/**
 * A run of named cases. gdUnit4 takes suites and leaves cases out, so a probe that wanted one case
 * ran its suite with every other case under ignore, by names it had to read off the file first.
 */
export async function testATestRunTakesTheCasesNamed(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('named cases regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-named-cases-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="NamedCases"\n\n[gdharness]\n\ntests/not_searched=PackedStringArray("res://kept/slow/")\n',
    );
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(project, 'test', 'more'), { recursive: true });
    mkdirSync(join(project, 'src'), { recursive: true });
    mkdirSync(join(project, 'kept', 'slow'), { recursive: true });
    writeFileSync(
      join(project, 'src', 'purse.gd'),
      'extends RefCounted\n\n\nfunc spend() -> void:\n\tpass\n',
    );
    const suite = (cases: Record<string, boolean>): string =>
      `extends GdUnitTestSuite\n${Object.entries(cases)
        .map(([name, passes]) => `\n\nfunc ${name}() -> void:\n\tassert_bool(${String(passes)}).is_true()\n`)
        .join('')}`;
    writeFileSync(
      join(project, 'test', 'math_test.gd'),
      suite({ test_adds: true, test_doubles: false, test_halves: true }),
    );
    writeFileSync(
      join(project, 'test', 'more', 'math_extra_test.gd'),
      suite({ test_doubles: true, test_adds: true }),
    );
    // The only suite of a folder, in a folder the project keeps out of every search.
    writeFileSync(join(project, 'kept', 'slow', 'slow_test.gd'), suite({ test_slowly: true }));
    // A test_ function in a script gdUnit4 does not run, which the selection reads as a case all the same.
    writeFileSync(
      join(project, 'test', 'helper.gd'),
      'extends RefCounted\n\n\nfunc test_fixture() -> void:\n\tpass\n',
    );
    // And a script that is no suite at all, which a caller can name by mistake.
    writeFileSync(
      join(project, 'test', 'wallet.gd'),
      'extends RefCounted\n\n\nfunc spend() -> void:\n\tpass\n',
    );
    await withStdioServer(async (_call, request) => {
      const run = async (args: Record<string, unknown>): Promise<{ text: string; answer: unknown }> => {
        const response = await request(
          'tools/call',
          { name: 'project_test', arguments: { projectPath: project, path: 'res://test', ...args } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        return {
          text: blocks.join('\n'),
          answer: JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown,
        };
      };
      const failedIn = (answer: unknown): string[] =>
        asArray(get(answer, 'failed')).map((one) => `${text(get(one, 'path'))}:${text(get(one, 'name'))}`);

      // A bare name takes the case from every suite declaring it, and nothing else.
      const doubles = await run({ tests: ['test_doubles'] });
      assert.deepEqual(
        [get(doubles.answer, 'tests'), get(doubles.answer, 'failures'), failedIn(doubles.answer)],
        [2, 1, ['res://test/math_test.gd:test_doubles']],
        doubles.text,
      );
      // A suite by its file name or its path narrows it to that suite.
      const one = await run({
        tests: ['math_extra_test:test_doubles', 'res://test/math_test.gd:test_halves'],
      });
      assert.deepEqual(
        [get(one.answer, 'tests'), get(one.answer, 'failures'), get(one.answer, 'passed')],
        [2, 0, true],
        one.text,
      );
      // A case after a script in path, as gdharness test takes one, runs that case alone: given
      // relative to the project, and from two suites, one of them beside tests naming another.
      const inPath = await run({ path: 'test/math_test.gd:test_halves' });
      assert.deepEqual(
        [get(inPath.answer, 'tests'), get(inPath.answer, 'failures'), get(inPath.answer, 'passed')],
        [1, 0, true],
        inPath.text,
      );
      const inPaths = await run({
        path: ['res://test/math_test.gd:test_doubles', 'res://test/more/math_extra_test.gd:test_adds'],
        tests: ['math_test:test_halves'],
      });
      assert.deepEqual(
        [get(inPaths.answer, 'tests'), get(inPaths.answer, 'failures'), failedIn(inPaths.answer)],
        [3, 1, ['res://test/math_test.gd:test_doubles']],
        inPaths.text,
      );
      // Beside a whole suite or a directory it is refused, since only the cases named would run.
      const mixed = await run({ path: ['res://test/math_test.gd:test_halves', 'res://test/more'] });
      assert.match(
        mixed.text,
        /^path names a case, res:\/\/test\/math_test\.gd:test_halves, beside res:\/\/test\/more, and a run with cases named runs only those: run the cases on their own, and the rest in a run of its own\.$/m,
        mixed.text,
      );
      // A case the suite does not declare is refused as one named under tests is.
      const missed = await run({ path: 'res://test/math_test.gd:test_dobles' });
      assert.match(
        missed.text,
        /^No suite under res:\/\/test\/math_test\.gd has a case res:\/\/test\/math_test\.gd:test_dobles\. The nearest is math_test:test_doubles\.$/m,
        missed.text,
      );
      // A name no suite declares is refused before an engine starts, with the nearest names.
      const misspelt = await run({ tests: ['test_dobles'] });
      assert.match(
        misspelt.text,
        /^No suite under res:\/\/test has a case test_dobles\. The nearest is test_doubles\.$/m,
        misspelt.text,
      );
      const elsewhere = await run({ tests: ['math_extra_test:test_halves'] });
      assert.match(
        elsewhere.text,
        /^No suite under res:\/\/test has a case math_extra_test:test_halves\. The nearest is math_test:test_halves\.$/m,
        elsewhere.text,
      );
      // The test_ every case starts with, and the suite named before one, make no name near.
      for (const unlike of ['test_matches_nothing_here', 'math_test:test_matches_nothing_here']) {
        const far = await run({ tests: [unlike] });
        assert.match(
          far.text,
          new RegExp(
            `^No suite under res://test has a case ${unlike}\\. The cases there are [^\\n]*\\bmath_test:test_adds\\b`,
            'm',
          ),
          far.text,
        );
      }
      // A script named on its own that declares no case is refused before an engine starts, rather
      // than run to gdUnit4 finding nothing. A directory holding one runs the suites beside it, as
      // every run here shows.
      const plain = await run({ path: 'res://test/wallet.gd' });
      assert.match(
        plain.text,
        /^res:\/\/test\/wallet\.gd declares no case: gdUnit4 runs the functions named test_ at the top level of a script that extends GdUnitTestSuite, and it has none\.$/m,
        plain.text,
      );
      const named = await run({ path: 'res://test/math_test.gd' });
      assert.deepEqual([get(named.answer, 'tests'), get(named.answer, 'failures')], [3, 1], named.text);
      // So is a directory holding no suite, which gdUnit4 started an engine to find nothing in.
      const sources = await run({ path: 'res://src' });
      assert.match(
        sources.text,
        /^res:\/\/src holds no gdUnit4 suite: gdUnit4 runs the functions named test_ at the top level of a script that extends GdUnitTestSuite, directly or through what it extends, and no script there does\.$/m,
        sources.text,
      );
      // And one whose only suite is in a folder kept out of the search, which says where it is.
      const kept = await run({ path: 'res://kept' });
      assert.match(
        kept.text,
        /^res:\/\/kept holds no gdUnit4 suite: .* and the only ones there are under res:\/\/kept\/slow, which gdharness\/tests\/not_searched keeps out of every search: name it as path to run its suites\.$/m,
        kept.text,
      );
      const helperSaid =
        'res://test/helper.gd declares test_fixture and does not extend GdUnitTestSuite, directly or through what it extends, so gdUnit4 never runs it: extend GdUnitTestSuite, or take the test_ prefix off a function that is no case';
      // A script named that declares cases and is no suite is refused for what it is.
      const helper = await run({ path: 'res://test/helper.gd' });
      assert.ok(helper.text.startsWith(`${helperSaid}.`), helper.text);
      // Under a directory run whole, it is named and the run is not a pass, whatever its suites did.
      const whole = await run({ path: 'res://test/' });
      assert.deepEqual(
        [get(whole.answer, 'notSuites'), get(whole.answer, 'passed'), get(whole.answer, 'tests')],
        [[helperSaid], false, 5],
        whole.text,
      );
      assert.match(
        text(get(whole.answer, 'verdict')),
        /; one script declares cases gdUnit4 never runs$/,
        whole.text,
      );
      assert.match(
        text(get(whole.answer, 'note')),
        /What notSuites names declares cases gdUnit4 never runs/,
        whole.text,
      );
      // A case read off a file gdUnit4 never ran is named, and the run is not called passed.
      const unrun = await run({ tests: ['test_fixture', 'math_test:test_adds'] });
      assert.deepEqual(
        [
          get(unrun.answer, 'tests'),
          get(unrun.answer, 'testsNotRun'),
          get(unrun.answer, 'passed'),
          get(unrun.answer, 'verdict'),
        ],
        [1, ['helper:test_fixture'], false, 'not run: helper:test_fixture'],
        unrun.text,
      );
      assert.match(
        text(get(unrun.answer, 'note')),
        /helper:test_fixture was asked for and not run, so the run is not called passed: gdUnit4 runs a test_ function only in a script that extends GdUnitTestSuite/,
        unrun.text,
      );
    });
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A suite gdUnit4 runs and passes can leave out a case it declares, or skip every row of one, and say
 * nothing that fails the run. Both were answered passed. The two shapes are those gdUnit4 was seen to
 * do it with: a parameterised case whose list of rows is empty, and rows a function returns with too few values. A case
 * it cannot run as declared is skipped the same way, and run alone it was the whole run, exit 0 and
 * answered passed.
 */
export async function testACaseGdUnitLeavesUnrunIsNoPass(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('unrun cases regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-unrun-cases-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="UnrunCases"\n',
    );
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(project, 'test'), { recursive: true });
    const screens = 'const SCREENS: Array = [[Vector2(1280, 800)], [Vector2(640, 400)]]\n';
    const plain = '\n\nfunc test_plain() -> void:\n\tassert_bool(true).is_true()\n';
    const fits = '\tassert_float(screen.x).is_greater(0.0)\n';
    writeFileSync(
      join(project, 'test', 'one_line_test.gd'),
      `extends GdUnitTestSuite\n\n${screens}\n\nfunc test_fit(screen: Vector2, _test_parameters: Array = SCREENS) -> void:\n${fits}${plain}`,
    );
    writeFileSync(
      join(project, 'test', 'spanning_test.gd'),
      `extends GdUnitTestSuite\n\n${screens}\n\nfunc test_fit(\n\tscreen: Vector2, _test_parameters: Array = SCREENS\n) -> void:\n${fits}${plain}`,
    );
    writeFileSync(
      join(project, 'test', 'empty_test.gd'),
      `extends GdUnitTestSuite\n\nconst NONE: Array = []\n\n\nfunc test_fit(screen: Vector2, _test_parameters: Array = NONE) -> void:\n${fits}${plain}`,
    );
    writeFileSync(
      join(project, 'test', 'returned_test.gd'),
      'extends GdUnitTestSuite\n\nconst PAIRS: Array = [[1], [3]]\n\n\nfunc pairs() -> Array:\n\treturn PAIRS\n\n\n' +
        `func test_pair(a: int, b: int, _test_parameters: Array = pairs()) -> void:\n\tassert_int(a + 1).is_equal(b)\n${plain}`,
    );
    // A parameter nothing fills and a fuzzer after a setting, which gdUnit4 cannot run, beside a case
    // skipped with do_skip, which is listed apart from them.
    writeFileSync(
      join(project, 'test', 'declared_test.gd'),
      'extends GdUnitTestSuite\n\n\nfunc test_typo(value: String) -> void:\n\tassert_str(value).is_equal("x")\n\n\n' +
        'func test_late(timeout := 2000, fuzzer := Fuzzers.rangei(0, 9)) -> void:\n\tassert_int(fuzzer.next_value()).is_less(10)\n\n\n' +
        `func test_later(do_skip := true, skip_reason := "not yet") -> void:\n\tassert_bool(false).is_true()\n${plain}`,
    );
    await withStdioServer(async (_call, request) => {
      const run = async (args: Record<string, unknown>): Promise<{ text: string; answer: unknown }> => {
        const response = await request(
          'tools/call',
          { name: 'project_test', arguments: { projectPath: project, ...args } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        return {
          text: blocks.join('\n'),
          answer: JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown,
        };
      };
      const read = (answer: unknown): unknown[] =>
        ['passed', 'tests', 'testsNotRun', 'rowsMismatched'].map((key) => get(answer, key));

      // A case runs every row on one line or spread over several, and is a pass.
      const oneLine = await run({ path: 'res://test/one_line_test.gd' });
      assert.deepEqual(read(oneLine.answer), [true, 3, undefined, undefined], oneLine.text);
      const spanning = await run({ path: 'res://test/spanning_test.gd' });
      assert.deepEqual(read(spanning.answer), [true, 3, undefined, undefined], spanning.text);

      const empty = await run({ path: 'res://test/empty_test.gd' });
      assert.deepEqual(read(empty.answer), [false, 1, ['empty_test:test_fit'], undefined], empty.text);
      assert.equal(get(empty.answer, 'verdict'), 'not run: empty_test:test_fit', empty.text);
      assert.match(
        text(get(empty.answer, 'note')),
        /empty_test:test_fit is a case of a suite that ran and passed, and gdUnit4 never ran it and said nothing of it, so the run is not called passed/,
        empty.text,
      );
      // A case the run was told to leave out is answered under ignored, and not as unrun.
      const leftOut = await run({ path: 'res://test/empty_test.gd', ignore: ['empty_test:test_fit'] });
      assert.deepEqual(
        [...read(leftOut.answer), get(leftOut.answer, 'ignored')],
        [true, 1, undefined, undefined, ['empty_test:test_fit']],
        leftOut.text,
      );

      const returned = await run({ path: 'res://test/returned_test.gd' });
      const reason = (index: number, value: number): string =>
        `\nThe test data set at index (${String(index)}) does not match the expected test parameters:\n\ttest function: func test...(a: int,b: int)\n\ttest input values: [${String(value)}]\n`;
      assert.deepEqual(read(returned.answer).slice(0, 3), [false, 3, undefined], returned.text);
      assert.deepEqual(
        get(returned.answer, 'rowsMismatched'),
        [
          { test: 'res://test/returned_test.gd > test_pair:0 (1)', reason: reason(0, 1) },
          { test: 'res://test/returned_test.gd > test_pair:1 (3)', reason: reason(1, 3) },
        ],
        returned.text,
      );
      assert.equal(
        get(returned.answer, 'verdict'),
        '2 rows skipped for data that does not fit the case',
        returned.text,
      );

      const declared = await run({ path: 'res://test/declared_test.gd' });
      assert.deepEqual(
        [
          get(declared.answer, 'passed'),
          get(declared.answer, 'verdict'),
          get(declared.answer, 'casesUnrunnable'),
        ],
        [
          false,
          '2 cases skipped as gdUnit4 cannot run them as declared; one case skipped with do_skip, so it never ran',
          [
            {
              test: 'res://test/declared_test.gd > test_typo',
              reason: `Unknown test case argument's ["value"] found.`,
            },
            {
              test: 'res://test/declared_test.gd > test_late',
              reason: `Fuzzer argument 'fuzzer' must be declared before the test config argument(s) ["timeout"].`,
            },
          ],
        ],
        declared.text,
      );
      assert.deepEqual(
        get(declared.answer, 'casesSkipped'),
        [{ test: 'res://test/declared_test.gd > test_later', reason: 'not yet' }],
        declared.text,
      );
      assert.match(
        text(get(declared.answer, 'note')),
        /gdUnit4 skipped what casesUnrunnable names because it cannot run those cases as declared/,
        declared.text,
      );
      // Run alone, the case was the whole run, and gdUnit4 exits 0 on it.
      const alone = await run({ path: 'res://test/declared_test.gd:test_typo' });
      assert.deepEqual(
        [get(alone.answer, 'passed'), get(alone.answer, 'exitCode'), get(alone.answer, 'casesUnrunnable')],
        [
          false,
          0,
          [
            {
              test: 'res://test/declared_test.gd > test_typo',
              reason: `Unknown test case argument's ["value"] found.`,
            },
          ],
        ],
        alone.text,
      );
    });
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

const FED_OTHER = 'res://other/a_test.gd';

/**
 * A case whose report holds a failure is a failure in both tools, whatever its console line says.
 */
export function testAFailureTheReportHoldsIsAFailureInBothTools(): void {
  const failing = fedRunAnswered(
    [
      {
        path: FED_A,
        cases: [fedCase(FED_A, 'test_b', 'PASSED', 'Expecting: true but was false')],
        closed: 'FAILED',
      },
    ],
    100,
  );
  assert.deepEqual(
    [failing.answer['passed'], failing.answer['failures'], failing.faults],
    [false, 1, [`${FED_A} > test_b failed: FAILED: ${FED_A}:5`]],
    JSON.stringify(failing),
  );
}

/**
 * A suite asked for that printed no start, or no closing statistics, fails the run as it fails
 * gdharness test's. gdUnit4 exits 0 beside the suites that did run.
 */
export function testASuiteAskedForThatNeverRanFailsTheRun(): void {
  const first: FedSuite = { path: FED_A, cases: [fedCase(FED_A, 'test_a')], closed: 'PASSED' };
  const afterwards = (closed: FedSuite['closed']): ReturnType<typeof fedRunAnswered> =>
    fedRunAnswered([first, { path: FED_OTHER, cases: [fedCase(FED_OTHER, 'test_u')], closed }]);
  for (const [closed, fault] of [
    ['NEVER', 'res://other/a_test.gd never started'],
    ['UNCLOSED', 'res://other/a_test.gd never finished'],
  ] as const) {
    const run = afterwards(closed);
    assert.deepEqual(run.faults, [fault], `gdharness test, ${closed}`);
    assert.deepEqual(
      [run.answer['passed'], run.answer['verdict'], run.answer['note']],
      [
        false,
        fault,
        `${fault}, though gdUnit4 exited without saying so. The run is not called passed, as gdharness test judges it.`,
      ],
      `project_test, ${closed}`,
    );
  }
  const whole = afterwards('PASSED');
  assert.deepEqual(
    [whole.answer['passed'], whole.answer['verdict'], whole.faults],
    [true, 'passed', []],
    'a suite that ran',
  );
}

const FED_ROWS = 'res://other/p_test.gd';

/**
 * A run of cases named by `tests` hands the runner only the suites holding them, so a suite of the
 * path beside them that printed nothing is no suite that never started. It failed every such run.
 */
export function testASuiteARunOfNamedCasesLeftOutIsNoSuiteThatNeverStarted(): void {
  const beside = (
    selected: ReadonlyArray<{ suite: string; test: string }>,
  ): ReturnType<typeof fedRunAnswered> =>
    fedRunAnswered(
      [
        { path: FED_A, cases: [fedCase(FED_A, 'test_a')], closed: 'PASSED' },
        { path: FED_B, cases: [fedCase(FED_B, 'test_b')], closed: 'NEVER' },
      ],
      0,
      { selected, handed: [...new Set(selected.map((one) => one.suite))] },
    );
  const one = beside([{ suite: FED_A, test: 'test_a' }]);
  assert.deepEqual(
    [one.answer['passed'], one.answer['verdict'], one.answer['note'], one.faults],
    [true, 'passed', undefined, []],
    JSON.stringify(one),
  );
  const both = beside([
    { suite: FED_A, test: 'test_a' },
    { suite: FED_B, test: 'test_b' },
  ]);
  assert.deepEqual(
    [both.answer['passed'], both.answer['verdict'], both.faults],
    [false, `not run: b_test:test_b; ${FED_B} never started`, [`${FED_B} never started`]],
    JSON.stringify(both),
  );
}

/**
 * A suite every case of which an ignore entry left out, whole or by each of its rows, is one
 * gdUnit4 has nothing to run in, so its printing nothing passes the run. One whose cases were left
 * out only in part still fails it as never started.
 */
export function testASuiteEveryCaseOfWhichWasIgnoredIsNoSuiteThatNeverStarted(): void {
  const plain: FedSuite = { path: FED_A, cases: [fedCase(FED_A, 'test_a')], closed: 'PASSED' };
  const rows: FedSuite = {
    path: FED_ROWS,
    cases: [fedCase(FED_ROWS, 'test_p:0 (1)'), fedCase(FED_ROWS, 'test_p:1 (2)')],
    closed: 'NEVER',
  };
  const verdictOf = (run: ReturnType<typeof fedRunAnswered>): unknown[] => [
    run.answer['passed'],
    run.answer['verdict'],
    run.answer['ignored'],
    run.faults,
  ];
  const wholeSuite = fedRunAnswered([plain, rows], 0, { ignored: ['p_test'], handed: [FED_A] });
  assert.deepEqual(
    verdictOf(wholeSuite),
    [true, 'passed', ['p_test:test_p'], []],
    `the suite ignored whole: ${JSON.stringify(wholeSuite)}`,
  );
  const everyRow = fedRunAnswered([plain, rows], 0, {
    ignored: ['p_test:test_p:0', 'p_test:test_p:1'],
    rowsIgnored: [`${FED_ROWS} > test_p:0`, `${FED_ROWS} > test_p:1`],
    handed: [FED_A],
  });
  assert.deepEqual(
    verdictOf(everyRow),
    [true, 'passed', ['p_test:test_p:0', 'p_test:test_p:1'], []],
    `every row ignored: ${JSON.stringify(everyRow)}`,
  );
  const twoCases: FedSuite = {
    path: FED_ROWS,
    cases: [fedCase(FED_ROWS, 'test_p'), fedCase(FED_ROWS, 'test_q')],
    closed: 'NEVER',
  };
  const oneCase = fedRunAnswered([plain, twoCases], 0, { ignored: ['p_test:test_p'] });
  assert.deepEqual(
    verdictOf(oneCase),
    [false, `${FED_ROWS} never started`, ['p_test:test_p'], [`${FED_ROWS} never started`]],
    `one case of two ignored: ${JSON.stringify(oneCase)}`,
  );
}

/**
 * A case both named by `tests` and left out by `ignore` is not run, and the suite holding it is no
 * suite that never started: the cases the selection leaves out of it are left out as well.
 */
export function testASelectedCaseThatIsIgnoredLeavesItsSuiteStarted(): void {
  const run = fedRunAnswered(
    [
      { path: FED_A, cases: [fedCase(FED_A, 'test_a'), fedCase(FED_A, 'test_b')], closed: 'NEVER' },
      { path: FED_B, cases: [fedCase(FED_B, 'test_b')], closed: 'PASSED' },
    ],
    0,
    {
      ignored: ['a_test:test_a'],
      selected: [
        { suite: FED_A, test: 'test_a' },
        { suite: FED_B, test: 'test_b' },
      ],
      selectionIgnore: [`${FED_A}:test_b`],
    },
  );
  assert.deepEqual(
    [run.answer['passed'], run.answer['verdict'], run.answer['testsNotRun']],
    [false, 'not run: a_test:test_a', ['a_test:test_a']],
    JSON.stringify(run),
  );
  assert.equal(
    String(run.answer['note']).includes('never started'),
    false,
    `the suite is not said to have never started: ${JSON.stringify(run)}`,
  );
}

/**
 * An ignore entry hides the cases of the suite at its path and no other of the same file name.
 */
export function testAnIgnoreEntryHidesNoSuiteOfTheSameFileName(): void {
  const beside: FedSuite = { path: FED_B, cases: [fedCase(FED_B, 'test_b')], closed: 'PASSED' };
  const silent = fedRunAnswered(
    [
      { path: FED_A, cases: [fedCase(FED_A, 'test_a')], closed: 'NEVER' },
      { path: FED_OTHER, cases: [fedCase(FED_OTHER, 'test_a')], closed: 'NEVER' },
      beside,
    ],
    0,
    { ignored: ['other/a_test'], handed: [FED_A, FED_B] },
  );
  assert.deepEqual(
    [silent.answer['passed'], silent.answer['verdict'], silent.faults],
    [false, `${FED_A} never started`, [`${FED_A} never started`]],
    JSON.stringify(silent),
  );
  const ran = fedRunAnswered(
    [
      { path: FED_A, cases: [fedCase(FED_A, 'test_a')], closed: 'PASSED' },
      { path: FED_OTHER, cases: [fedCase(FED_OTHER, 'test_a')], closed: 'PASSED' },
    ],
    0,
    { ignored: ['other/a_test:test_a'] },
  );
  assert.deepEqual(
    [ran.answer['passed'], ran.answer['verdict'], ran.faults],
    [true, 'passed', []],
    JSON.stringify(ran),
  );
  const left = fedRunAnswered(
    [
      { path: FED_A, cases: [fedCase(FED_A, 'test_a')], closed: 'PASSED' },
      { path: FED_OTHER, cases: [fedCase(FED_OTHER, 'test_a')], closed: 'NEVER' },
    ],
    0,
    { ignored: ['other/a_test:test_a'], handed: [FED_A] },
  );
  assert.deepEqual(
    [left.answer['passed'], left.answer['verdict'], left.faults],
    [true, 'passed', []],
    JSON.stringify(left),
  );
}

const FED_EMPTY_ROWS = 'res://er/e_test.gd';

/**
 * A suite whose rows were all left out, beside a case with no rows to run, never opens in gdUnit4.
 * It is answered by naming the case with no rows, as the same suite is with nothing ignored.
 */
export function testACaseWithNoRowsIsNamedWhenEveryOtherRowIsIgnored(): void {
  const run = fedRunAnswered(
    [
      { path: FED_A, cases: [fedCase(FED_A, 'test_a')], closed: 'PASSED' },
      {
        path: FED_EMPTY_ROWS,
        cases: [
          fedCase(FED_EMPTY_ROWS, 'test_e'),
          fedCase(FED_EMPTY_ROWS, 'test_p:0 (1)'),
          fedCase(FED_EMPTY_ROWS, 'test_p:1 (2)'),
        ],
        closed: 'NEVER',
      },
    ],
    0,
    {
      ignored: ['e_test:test_p:0', 'e_test:test_p:1'],
      rowsIgnored: [`${FED_EMPTY_ROWS} > test_p:0`, `${FED_EMPTY_ROWS} > test_p:1`],
      handed: [FED_A],
    },
  );
  assert.deepEqual(
    [run.answer['passed'], run.answer['verdict'], run.answer['testsNotRun'], run.faults],
    [false, 'not run: e_test:test_e', ['e_test:test_e'], []],
    JSON.stringify(run),
  );
}
