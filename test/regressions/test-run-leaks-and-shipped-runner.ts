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
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { selfTypedExports, selfTypedSentence } from '../../src/engine-leaks.js';
import { handedOver, SHARES_IN, shareMarker } from '../../src/engine-shares.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { COMPILED_SAID, failedOnPushErrors, funcOf, judgeEngine, secondsOf } from '../../src/suite-judge.js';
import type { SuiteTimes } from '../../src/suite-plan.js';
import { gdUnitFailsOnPushErrors } from '../../src/suite-plan.js';
import { silenceWhile, startsSaid } from '../../src/suite-run.js';
import { asArray, asString, get, text } from '../support/json.js';
import { cannedRun, caseLine, readRun, S_TEST } from '../support/regression/console-reports.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

/**
 * A test run's engine flags are judged before anything starts: an engine flag off the list, and a
 * movie, which a test run being headless can never write, are refused with no engine or gdUnit4 to
 * hand, so a wrong call costs no class rebuild.
 */
export async function testATestRunsFlagsAreJudgedFirst(): Promise<void> {
  const projectPath = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-run-flags-'));
  const movies = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-run-movie-'));
  try {
    writeFileSync(join(projectPath, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(projectPath, 'test'));
    await withStdioServer(
      async (call) => {
        const offList = await call('project_test', { projectPath, engineArgs: ['--script', 'res://x.gd'] });
        assert.match(offList, /--script is not one of the engine flags engineArgs takes/, offList);
        const movie = await call('project_test', {
          projectPath,
          engineArgs: ['--write-movie', join(movies, 'suite.avi')],
        });
        assert.match(movie, /--write-movie needs a run that draws, and this one is headless/, movie);
        const quiet = await call('project_test', { projectPath, engineArgs: ['--quiet'] });
        assert.match(quiet, /--quiet stops the engine printing the lines this run is judged by/, quiet);
        // And past those, the same call reaches the check that comes next, so the refusals above
        // were the flags' and not a project that could not be tested at all.
        const verbose = await call('project_test', { projectPath, engineArgs: ['--verbose'] });
        assert.match(verbose, /gdUnit4 is not installed in this project/, verbose);
      },
      { GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot') },
    );
  } finally {
    sweep(projectPath);
    sweep(movies);
  }
}

/**
 * A test run can be handed engine flags, and an ignore entry that left nothing out says so. The form
 * the answer gives back is used, so the remedy is shown to work. gdUnit4 leaves a case out only as
 * suite_name:test_name, and reads suite:case:row as the case.
 */
export async function testATestRunNamesItsLeaksAndItsUnusedIgnores(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test run flags regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-test-flags-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="TestFlags"\n',
    );
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'leaky'));
    writeFileSync(
      join(projectDir, 'leaky', 'leaky_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_keeps_one() -> void:',
        '\tvar kept: Object = Object.new()',
        '\tassert_object(kept).is_not_null()',
        '',
        '',
        'func test_other() -> void:',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
    );
    mkdirSync(join(projectDir, 'rows'));
    writeFileSync(
      join(projectDir, 'rows', 'rows_test.gd'),
      [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_rows(value: int, test_parameters := [[1], [2], [3]]) -> void:',
        '\tassert_int(value).is_less(3)',
        '',
      ].join('\n'),
    );
    await withStdioServer(async (_call, request) => {
      const run = async (asked: Record<string, unknown>): Promise<unknown> => {
        const response = await request(
          'tools/call',
          { name: 'project_test', arguments: { projectPath: projectDir, path: 'res://leaky', ...asked } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        return JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
      };
      const printed = (answer: unknown): string =>
        asArray(get(answer, 'engineEntries'))
          .map((entry) => text(get(entry, 'text')))
          .join('\n');

      const plain = await run({});
      assert.equal(get(plain, 'tests'), 2, JSON.stringify(plain));
      assert.match(
        printed(plain),
        /ObjectDB instances? (?:was|were) leaked/,
        `the leak is reported: ${JSON.stringify(plain)}`,
      );
      assert.doesNotMatch(printed(plain), /Leaked instance:/, 'and not named without verbose');

      const verbose = await run({ engineArgs: ['--verbose'] });
      assert.equal(get(verbose, 'tests'), 2, JSON.stringify(verbose));
      assert.match(
        printed(verbose),
        /Leaked instance: Object/,
        `verbose names the instance: ${printed(verbose)}`,
      );
      assert.match(
        text(get(verbose, 'note')),
        /What the engine still held as it exited fails the run, as gdharness test judges it\. The engine named them: objects left alive: [^;.]*\b1 Object\b/,
        `and the note counts it by class: ${JSON.stringify(verbose)}`,
      );
      assert.doesNotMatch(
        text(get(plain, 'note')),
        /The engine named them/,
        'which a quiet engine never does',
      );

      const refused = await run({ engineArgs: ['--script', 'res://leaky/leaky_test.gd'] });
      assert.equal(get(refused, 'tests'), undefined, 'a flag off the list starts nothing');

      const bare = await run({ ignore: ['test_other'] });
      assert.equal(get(bare, 'tests'), 2, `a bare test name leaves nothing out: ${JSON.stringify(bare)}`);
      const notApplied = asArray(get(bare, 'ignoreNotApplied'));
      assert.equal(notApplied.length, 1, JSON.stringify(bare));
      assert.equal(get(notApplied[0], 'entry'), 'test_other');
      const form = text(get(notApplied[0], 'ran'));
      assert.match(form, /:test_other$/, form);
      assert.match(
        text(get(bare, 'note')),
        /gdUnit4 leaves a case out only as suite_name:test_name/,
        JSON.stringify(bare),
      );

      const formed = await run({ ignore: [form] });
      assert.equal(
        get(formed, 'tests'),
        1,
        `the form given back leaves the case out: ${JSON.stringify(formed)}`,
      );
      assert.equal(get(formed, 'ignoreNotApplied'), undefined, JSON.stringify(formed));
      assert.deepEqual(get(formed, 'ignored'), [form], `and the answer names it: ${JSON.stringify(formed)}`);
      assert.equal(get(bare, 'ignored'), undefined, 'a list that left nothing out names nothing');
      assert.equal(get(bare, 'ignoreUnmatched'), undefined, 'and a bare case name is answered once');

      const misspelt = form.replace(/test_other$/, 'test_othr');
      const typo = await run({ ignore: [misspelt] });
      assert.equal(get(typo, 'tests'), 2, JSON.stringify(typo));
      assert.deepEqual(get(typo, 'ignoreUnmatched'), [misspelt], JSON.stringify(typo));
      assert.match(
        text(get(typo, 'note')),
        new RegExp(`${misspelt} names no suite, case or row under the paths run, so it left nothing out\\.`),
        JSON.stringify(typo),
      );

      // One row of a parameterised case, named as its failure was reported. gdUnit4 reads
      // suite:case:row as the case, so the entry left every row out and said it had matched nothing.
      const rows = await run({ path: 'res://rows' });
      const failedRow = text(get(asArray(get(rows, 'failed'))[0], 'name'));
      assert.match(failedRow, /^test_rows:2\b/, JSON.stringify(rows));
      const oneRow = await run({ path: 'res://rows', ignore: [`rows_test:${failedRow}`] });
      assert.deepEqual(
        [get(oneRow, 'passed'), get(oneRow, 'tests'), get(oneRow, 'ignored'), get(oneRow, 'ignoreUnmatched')],
        [true, 2, ['rows_test:test_rows:2'], undefined],
        `the row alone is left out and named: ${JSON.stringify(oneRow)}`,
      );
      const noRow = await run({ path: 'res://rows', ignore: ['rows_test:test_rows:5'] });
      assert.deepEqual(
        [get(noRow, 'tests'), get(noRow, 'ignored'), get(noRow, 'ignoreUnmatched')],
        [3, undefined, ['rows_test:test_rows:5']],
        `a row the case does not have leaves nothing out and says so: ${JSON.stringify(noRow)}`,
      );

      // What the engine still holds at exit fails the run as it fails gdharness test's, read off the
      // engine's streams: the log file it writes stops taking lines before the engine reports them.
      assert.deepEqual(
        [get(plain, 'passed'), text(get(plain, 'verdict'))],
        [false, 'the engine exited holding what it should have freed'],
        JSON.stringify(plain),
      );
      assert.ok(
        asArray(get(plain, 'leakedAtExit')).some((line) =>
          /ObjectDB instances? (?:was|were) leaked/.test(text(line)),
        ),
        `the lines are named: ${JSON.stringify(plain)}`,
      );
      assert.match(
        text(get(plain, 'note')),
        /What the engine still held as it exited fails the run, as gdharness test judges it\. engineArgs \["--verbose"\] has the engine name what it held\./,
      );
      assert.doesNotMatch(
        text(get(plain, 'note')),
        /Godot never frees/,
        'with no such script, none is named',
      );
      const kept = await run({ ignore: [form.replace(/test_other$/, 'test_keeps_one')] });
      assert.deepEqual(
        [get(kept, 'tests'), get(kept, 'passed'), get(kept, 'leakedAtExit')],
        [1, true, undefined],
        `without the case keeping an object the run passes: ${JSON.stringify(kept)}`,
      );

      // A script exporting an array of its own class is one Godot never frees, so a suite freeing
      // everything it makes still ends the run this way, and the note names the script.
      mkdirSync(join(projectDir, 'cycled'));
      writeFileSync(
        join(projectDir, 'cycled', 'cycled.gd'),
        'class_name Cycled\nextends Resource\n\n@export var parts: Array[Cycled] = []\n',
      );
      writeFileSync(
        join(projectDir, 'cycled', 'cycled_test.gd'),
        'extends GdUnitTestSuite\n\n\nfunc test_makes_one() -> void:\n\tassert_int(Cycled.new().parts.size()).is_equal(0)\n',
      );
      const cycled = await run({ path: 'res://cycled' });
      assert.deepEqual([get(cycled, 'tests'), get(cycled, 'passed')], [1, false], JSON.stringify(cycled));
      assert.match(
        text(get(cycled, 'note')),
        /Godot never frees a script exporting an array or dictionary typed with its own class once a run has loaded it, and reports it as leaked at exit: res:\/\/cycled\/cycled\.gd \(Cycled\.parts\) does, so a run loading it ends with this report whatever else it frees\. Typed with a class it extends instead, as Array\[Resource\], it is freed\./,
        JSON.stringify(cycled),
      );
    });
  } finally {
    sweep(projectDir);
  }
}

/**
 * The runner gdharness ships runs the suites a file lists, in its order, from outside the project. It
 * is started with `-s` and its absolute path, which the engine reports with forward slashes, so a
 * runner comparing the spellings as written hands gdUnit4 no options and it prints its help.
 */
export function testTheShippedRunnerRunsAFileOfSuites(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('shipped runner regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-listed-'));
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-listed-files-'));
  const suite = (cases: readonly string[], extra = ''): string =>
    [
      'extends GdUnitTestSuite',
      '',
      extra,
      ...cases.flatMap((name) => ['', `func ${name}() -> void:`, '\tassert_bool(true).is_true()', '']),
    ].join('\n');
  try {
    // An autoload loading a computed path as it is made, which the record sees only if it starts
    // before the autoloads load.
    writeTree(projectDir, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Listed"\n\n' +
        '[autoload]\n\nEarly="*res://early.gd"\n',
      'early.gd': 'extends Node\n\nvar held: Resource = load("res://data/" + "early.tres")\n',
      'data/early.tres': '[gd_resource type="Resource" format=3]\n\n[resource]\n',
      'data/word.tres': '[gd_resource type="Resource" format=3]\n\n[resource]\n',
    });
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(projectDir, 'tests'));
    // Each suite loads the same resource and lets it go, so the cache holds it for neither.
    const looksUp =
      'func before() -> void:\n\tvar word: Resource = load("res://data/" + "word.tres")\n\tif word == null:\n\t\tpush_error("no word")\n';
    writeFileSync(join(projectDir, 'tests', 'a_test.gd'), suite(['test_one', 'test_two'], looksUp));
    writeFileSync(
      join(projectDir, 'tests', 'b_test.gd'),
      suite(
        ['test_three'],
        'const GDHARNESS_EXPECTED_ERRORS: Dictionary = {"test_three": ["the store is closed"]}\n' +
          `const GDHARNESS_EXPECTED_WARNINGS: Dictionary = {"test_three": ["the till is open"]}\n\n${looksUp}`,
      ),
    );
    writeFileSync(join(projectDir, 'tests', 'c_test.gd'), suite(['test_never']));
    // A class of the game's that no suite reaches and that does not compile.
    writeFileSync(
      join(projectDir, 'wreck.gd'),
      'class_name Wreck\nextends RefCounted\n\n\nfunc sink() -> void:\n\tnowhere_at_all()\n',
    );
    const imported = spawnSyncHidden(godotPath, ['--headless', '--path', projectDir, '--import'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
    });
    assert.equal(imported.status, 0, `${imported.stdout}${imported.stderr}`);
    const suites = join(scratch, 'suites.txt');
    const skipping = join(scratch, 'skipping.txt');
    const expected = join(scratch, 'expected.json');
    writeFileSync(suites, '\nres://tests/b_test.gd\n\n  res://tests/a_test.gd  \n');
    writeFileSync(skipping, 'a_test:test_two\n');
    const runner = join(process.cwd(), 'src', 'godot', 'tests', 'listed.gd');
    // Inside the project and named from res://, as project_test names them: gdUnit4 reads a path
    // starting with a slash as one under res://, so an absolute path on Linux or macOS is not one.
    const reportsAt = (name: string): string => join(projectDir, '.godot', 'reports', name);
    const run = (reports: string, extra: readonly string[]): { said: string; status: number | null } => {
      const ran = spawnSyncHidden(
        godotPath,
        [
          '--headless',
          '--audio-driver',
          'Dummy',
          '--path',
          projectDir,
          '-s',
          runner,
          '--ignoreHeadlessMode',
          '-c',
          '-rd',
          `res://.godot/reports/${reports}`,
          '-rc',
          '1',
          '--',
          '--suites-in',
          suites,
          '--skipping-in',
          skipping,
          ...extra,
        ],
        { encoding: 'utf8', timeout: ENGINE_CALL_TIMEOUT_MS },
      );
      return {
        said: stripVTControlCharacters(`${ran.stdout}${ran.stderr}`),
        status: ran.status,
      };
    };

    const first = run('quiet', ['--html-report-off', '--junit-report-off', '--expected-out', expected]);
    assert.equal(first.status, 0, first.said);
    const opened = [...first.said.matchAll(/Run Test Suite: (res:\/\/\S+\.gd)/g)].map((match) => match[1]);
    assert.deepEqual(
      opened,
      ['res://tests/b_test.gd', 'res://tests/a_test.gd'],
      `the listed suites in the file's order, and no other: ${first.said}`,
    );
    assert.match(
      first.said,
      /Executed test cases\s*:\s*\(2\//,
      `test_two left out by the skipping file: ${first.said}`,
    );
    assert.doesNotMatch(
      first.said,
      /wreck\.gd/,
      `a class no suite reaches is not compiled unasked: ${first.said}`,
    );
    assert.ok(existsSync(expected), 'the expected errors are written where asked');
    assert.deepEqual(
      JSON.parse(readFileSync(expected, 'utf8')) as unknown,
      {
        errors: { 'res://tests/b_test.gd': { test_three: ['the store is closed'] } },
        warnings: { 'res://tests/b_test.gd': { test_three: ['the till is open'] } },
      },
      'the expected errors and warnings as the suite declares them',
    );
    const written = (reports: string): { junit: boolean; html: boolean } => {
      const files = existsSync(reports) ? readdirSync(reports, { recursive: true }).map(String) : [];
      return {
        junit: files.some((entry) => entry.endsWith('results.xml')),
        html: files.some((entry) => entry.endsWith('index.html')),
      };
    };
    assert.deepEqual(
      written(reportsAt('quiet')),
      { junit: false, html: false },
      'neither report with both turned off',
    );

    // As project_test runs it.
    const second = run('junit-only', ['--html-report-off']);
    assert.equal(second.status, 0, second.said);
    assert.deepEqual(
      written(reportsAt('junit-only')),
      { junit: true, html: false },
      `the JUnit report alone with the HTML one off: ${second.said}`,
    );

    const third = run('kept', []);
    assert.equal(third.status, 0, third.said);
    assert.deepEqual(
      written(reportsAt('kept')),
      { junit: true, html: true },
      `both reports when left on: ${third.said}`,
    );

    // As gdharness test runs a suite engine: its own suites compiled together, recording what it
    // loads, and no class of the game that no suite reaches, so the broken one is not compiled here.
    const reached = join(scratch, 'reached.jsonl');
    const together = run('together', [
      '--html-report-off',
      '--junit-report-off',
      '--compile-together',
      '--reached-out',
      reached,
    ]);
    assert.equal(together.status, 0, together.said);
    assert.doesNotMatch(
      together.said,
      /res:\/\/wreck\.gd/,
      `no unreached class is compiled: ${together.said}`,
    );
    assert.match(together.said, /Executed test cases\s*:\s*\(2\//, `the listed suites run: ${together.said}`);
    const lines = readFileSync(reached, 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const entry: unknown = JSON.parse(line);
        const named = (key: string): string | undefined => {
          const value = get(entry, key);
          return value === undefined ? undefined : asString(value, `${key} in ${line}`);
        };
        const paths = (key: string): string[] =>
          asArray(get(entry, key) ?? [], `${key} in ${line}`).map((path) =>
            asString(path, `${key} in ${line}`),
          );
        return {
          autoloads: get(entry, 'autoloads') === true,
          began: named('began'),
          suite: named('suite'),
          resident: paths('resident'),
          reached: paths('reached'),
        };
      });
    assert.deepEqual(
      lines.map((line) => (line.autoloads ? 'autoloads' : (line.began ?? line.suite))),
      [
        'autoloads',
        'res://tests/b_test.gd',
        'res://tests/b_test.gd',
        'res://tests/a_test.gd',
        'res://tests/a_test.gd',
      ],
      `a line once the autoloads are loaded, then one as each suite begins and ends: ${JSON.stringify(lines)}`,
    );
    const autoloads = lines[0]?.reached ?? [];
    for (const path of ['res://early.gd', 'res://data/early.tres']) {
      assert.ok(autoloads.includes(path), `${path} is on the autoloads' line: ${autoloads.join(', ')}`);
    }
    for (const at of [1, 3]) {
      const resident = lines[at]?.resident ?? [];
      assert.ok(
        resident.includes('res://data/early.tres'),
        `what the autoload holds is resident as ${lines[at]?.began ?? ''} begins: ${resident.join(', ')}`,
      );
      assert.ok(
        !resident.includes('res://data/word.tres'),
        `what an earlier suite let go is not: ${resident.join(', ')}`,
      );
    }
    for (const at of [2, 4]) {
      assert.ok(
        (lines[at]?.reached ?? []).includes('res://data/word.tres'),
        `${lines[at]?.suite ?? ''} loading what the suite before it let go is recorded on its own line: ${JSON.stringify(lines[at])}`,
      );
    }
    assert.ok(
      lines.every((line) => !line.reached.includes('res://wreck.gd')),
      `nothing loaded the unreached class: ${JSON.stringify(lines)}`,
    );

    // As gdharness test checks every script: every class of the game compiled with the suites, so
    // the broken one is named although no suite reaches it, and no suite runs.
    const compiled = run('compiled', ['--compile-only']);
    assert.match(compiled.said, /res:\/\/wreck\.gd/, `the broken class is named: ${compiled.said}`);
    assert.match(compiled.said, new RegExp(`^${COMPILED_SAID}$`, 'm'), compiled.said);
    assert.doesNotMatch(compiled.said, /Run Test Suite/, `and no suite runs: ${compiled.said}`);
    for (const healthy of [first, second, third, together]) {
      assert.doesNotMatch(healthy.said, /gdharness test: gdUnit4/, 'the checks say nothing on this gdUnit4');
    }

    // The checks on the gdUnit4 installed, each met by a copy changed the way a release could change
    // it. The run goes on and passes as gdUnit4 judges it, so the line is what fails it.
    const changed = (file: string, from: string, to: string): (() => void) => {
      const path = join(projectDir, 'addons', 'gdUnit4', 'src', 'core', ...file.split('/'));
      const source = readFileSync(path, 'utf8');
      assert.ok(source.includes(from), `${file} still reads ${from}`);
      writeFileSync(path, source.replace(from, to));
      return () => {
        writeFileSync(path, source);
      };
    };
    const announcedLate = changed(
      'runners/GdUnitTestSessionRunner.gd',
      '\t\t\tGdUnitSignals.instance().gdunit_event.emit(GdUnitSessionStart.new())\n\t\t\t# process next test suite\n\t\t\tset_process(false)\n\t\t\tvar result := await _hooks.execute_startup(_test_session)\n',
      '\t\t\tset_process(false)\n\t\t\tvar result := await _hooks.execute_startup(_test_session)\n\t\t\tGdUnitSignals.instance().gdunit_event.emit(GdUnitSessionStart.new())\n',
    );
    const late = run('late', ['--html-report-off', '--junit-report-off']);
    announcedLate();
    assert.match(
      late.said,
      /gdharness test: gdUnit4 \S+ handed its session hooks the session before announcing it/,
      late.said,
    );
    assert.match(late.said, /Executed test cases\s*:\s*\(2\//, `the suites still ran: ${late.said}`);

    const consoleElsewhere = changed(
      'runners/GdUnitTestCIRunner.gd',
      '_console_reporter.test_session = _test_session',
      '_console_reporter.test_session = GdUnitTestSession.new(_test_session._test_cases, _test_session.report_path)',
    );
    const elsewhere = run('elsewhere', ['--html-report-off', '--junit-report-off']);
    consoleElsewhere();
    assert.match(
      elsewhere.said,
      /gdharness test: gdUnit4 \S+ ran 2 cases without looking one up in the runner's indexed session/,
      elsewhere.said,
    );

    // A gdUnit4 whose session finds its cases by id itself, as one with test_count() does, keeps its
    // own session, and the checks pass it rather than failing every run on it.
    const selfIndexed = changed(
      'runners/GdUnitTestSession.gd',
      '## Finds a test case by its unique identifier.',
      'func test_count() -> int:\n\treturn _test_cases.size()\n\n\n## Finds a test case by its unique identifier.',
    );
    const indexing = run('indexing', ['--html-report-off', '--junit-report-off']);
    selfIndexed();
    assert.match(indexing.said, /Executed test cases\s*:\s*\(2\//, `the suites ran: ${indexing.said}`);
    assert.doesNotMatch(indexing.said, /gdharness test: gdUnit4/, indexing.said);

    const noJunitHook = changed(
      'hooks/GdUnitTestSessionHookService.gd',
      'service.register(GdUnitXMLReporterTestSessionHook.new())',
      'pass',
    );
    const unhooked = run('unhooked', ['--html-report-off', '--junit-report-off']);
    noJunitHook();
    assert.match(
      unhooked.said,
      /gdharness test: gdUnit4 \S+ registers no session hook res:\/\/addons\/gdUnit4\/src\/core\/hooks\/GdUnitXMLReporterTestSessionHook\.gd/,
      unhooked.said,
    );
    assert.doesNotMatch(
      unhooked.said,
      /GdUnitHtmlReporterTestSessionHook/,
      'the hook it found is turned off',
    );
  } finally {
    sweep(projectDir, scratch);
  }
}

/**
 * A reused engine keeps trying when its next share's file is held for a moment. On Windows a scanner
 * can open a new file with no sharing, so the engine saw the file and could not read it.
 */
export async function testAReusedEngineReadsAShareFileHeldForAMoment(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('held share file regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-share-'));
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-share-files-'));
  try {
    writeTree(projectDir, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Held"\n',
      'tests/a_test.gd':
        'extends GdUnitTestSuite\n\n\nfunc test_one() -> void:\n\tassert_bool(true).is_true()\n',
    });
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    const imported = spawnSyncHidden(godotPath, ['--headless', '--path', projectDir, '--import'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
    });
    assert.equal(imported.status, 0, `${imported.stdout}${imported.stderr}`);
    const suites = join(scratch, 'suites.txt');
    writeFileSync(suites, 'res://tests/a_test.gd\n');
    const shares = join(scratch, 'shares');
    mkdirSync(shares);
    const noReports = ['--html-report-off', '--junit-report-off'];
    const engine = spawnHidden(
      godotPath,
      [
        '--headless',
        '--audio-driver',
        'Dummy',
        '--path',
        projectDir,
        '-s',
        join(process.cwd(), 'src', 'godot', 'tests', 'listed.gd'),
        '--ignoreHeadlessMode',
        '-c',
        '-rd',
        'res://.godot/reports/held',
        '-rc',
        '1',
        '--',
        '--suites-in',
        suites,
        SHARES_IN,
        shares,
        ...noReports,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let said = '';
    let heldFirst = false;
    let stopped = false;
    const hold = (): void => {
      const next = join(shares, 'next-1.txt');
      const holder = spawnHidden(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          "$s = [IO.File]::Open($env:HELD_FILE, 'CreateNew', 'Write', 'None'); " +
            '$b = [Text.Encoding]::UTF8.GetBytes($env:HELD_TEXT); $s.Write($b, 0, $b.Length); ' +
            '$s.Flush(); Start-Sleep -Milliseconds 700; $s.Close()',
        ],
        {
          stdio: 'ignore',
          env: {
            ...process.env,
            HELD_FILE: next,
            HELD_TEXT: ['--suites-in', suites, ...noReports].join('\n'),
          },
        },
      );
      holder.on('error', () => undefined);
    };
    const heard = (chunk: Buffer): void => {
      said += stripVTControlCharacters(chunk.toString('utf8'));
      if (!heldFirst && said.includes(shareMarker(0))) {
        heldFirst = true;
        hold();
      }
      if (!stopped && said.includes(shareMarker(1))) {
        stopped = true;
        handedOver(shares, 2, null);
      }
    };
    engine.stdout.on('data', heard);
    engine.stderr.on('data', heard);
    const status = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        engine.kill();
      }, ENGINE_CALL_TIMEOUT_MS);
      engine.on('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.doesNotMatch(said, /could not read the next share/, said);
    assert.equal(
      said.split('Run Test Suite: res://tests/a_test.gd').length - 1,
      2,
      `the suite ran in both shares: ${said}`,
    );
    assert.equal(status, 0, said);
  } finally {
    sweep(projectDir, scratch);
  }
}

/**
 * A session hook that declares the scripts it serves is loaded only once the suites have compiled
 * one of them, in the engine's first share and in one it is reused for. Loading it compiles every
 * class it names, which the suites of a game that never touch them would pay for in each engine.
 */
export async function testAHookIsLoadedOnlyOnceTheSuitesReachWhatItServes(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('served hook regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const projectDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-served-hook-'));
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-served-hook-files-'));
  const suite = (body: string): string =>
    `extends GdUnitTestSuite\n\n${body}\n\nfunc test_one() -> void:\n\tassert_bool(true).is_true()\n`;
  const hook = (label: string, declared: string): string =>
    [
      'extends GdUnitTestSessionHook',
      declared,
      '',
      '',
      'func _init() -> void:',
      '\tsuper("Warm", "Warms the heavy class")',
      '',
      '',
      'func startup(_session: GdUnitTestSession) -> GdUnitResult:',
      `\tprint("hook ${label} started")`,
      '\treturn GdUnitResult.success()',
      '',
      '',
      'func shutdown(_session: GdUnitTestSession) -> GdUnitResult:',
      '\treturn GdUnitResult.success()',
      '',
    ].join('\n');
  try {
    writeTree(projectDir, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Served"\n\n' +
        '[gdunit4]\n\nhooks/session_hooks=Dictionary[String, bool]({\n"res://served_hook.gd": true,\n"res://always_hook.gd": true\n})\n',
      'heavy.gd': 'class_name Heavy\nextends RefCounted\n',
      'served_hook.gd': hook('served', 'const GDH_ONLY_WITH: String = "res://heavy.gd"'),
      'always_hook.gd': hook('always', 'const NOT_DECLARED: int = 1'),
      'tests/near_test.gd': suite('const HEAVY: GDScript = preload("res://heavy.gd")'),
      'tests/far_test.gd': suite(''),
    });
    cpSync(gdunit, join(projectDir, 'addons', 'gdUnit4'), { recursive: true });
    const imported = spawnSyncHidden(godotPath, ['--headless', '--path', projectDir, '--import'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
    });
    assert.equal(imported.status, 0, `${imported.stdout}${imported.stderr}`);
    const runner = join(process.cwd(), 'src', 'godot', 'tests', 'listed.gd');
    const noReports = ['--html-report-off', '--junit-report-off', '--compile-together'];
    const started = (said: string, label: string): number => said.split(`hook ${label} started`).length - 1;
    const run = (name: string, suites: readonly string[]): string => {
      const file = join(scratch, `${name}.txt`);
      writeFileSync(file, `${suites.map((one) => `res://tests/${one}_test.gd`).join('\n')}\n`);
      const ran = spawnSyncHidden(
        godotPath,
        [
          '--headless',
          '--audio-driver',
          'Dummy',
          '--path',
          projectDir,
          '-s',
          runner,
          '--ignoreHeadlessMode',
          '-c',
          '-rd',
          `res://.godot/reports/${name}`,
          '-rc',
          '1',
          '--',
          '--suites-in',
          file,
          ...noReports,
        ],
        { encoding: 'utf8', timeout: ENGINE_CALL_TIMEOUT_MS },
      );
      return stripVTControlCharacters(`${ran.stdout}${ran.stderr}`);
    };
    const far = run('far', ['far']);
    assert.match(far, /Executed test cases\s*:\s*\(1\/1/, far);
    assert.equal(started(far, 'always'), 1, far);
    assert.equal(started(far, 'served'), 0, `the hook serving a class no suite reaches stays out: ${far}`);
    const near = run('near', ['near']);
    assert.equal(started(near, 'served'), 1, `a suite compiling what the hook serves gets it: ${near}`);
    const both = run('both', ['far', 'near']);
    assert.equal(started(both, 'served'), 1, `and so does a run of both: ${both}`);

    // An engine reused for a second share brings the hook in when that share reaches what it serves.
    const shares = join(scratch, 'shares');
    mkdirSync(shares);
    const first = join(scratch, 'first.txt');
    writeFileSync(first, 'res://tests/far_test.gd\n');
    const second = join(scratch, 'second.txt');
    writeFileSync(second, 'res://tests/near_test.gd\n');
    const engine = spawnHidden(
      godotPath,
      [
        '--headless',
        '--audio-driver',
        'Dummy',
        '--path',
        projectDir,
        '-s',
        runner,
        '--ignoreHeadlessMode',
        '-c',
        '-rd',
        'res://.godot/reports/shares',
        '-rc',
        '1',
        '--',
        '--suites-in',
        first,
        SHARES_IN,
        shares,
        ...noReports,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let said = '';
    let next = 1;
    const heard = (chunk: Buffer): void => {
      said += stripVTControlCharacters(chunk.toString('utf8'));
      if (next === 1 && said.includes(shareMarker(0))) {
        next = 2;
        handedOver(shares, 1, ['--suites-in', second, ...noReports]);
      } else if (next === 2 && said.includes(shareMarker(1))) {
        next = 3;
        handedOver(shares, 2, null);
      }
    };
    engine.stdout.on('data', heard);
    engine.stderr.on('data', heard);
    const status = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        engine.kill();
      }, ENGINE_CALL_TIMEOUT_MS);
      engine.on('close', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(status, 0, said);
    const afterFirst = said.slice(0, said.indexOf(shareMarker(0)));
    assert.equal(started(afterFirst, 'served'), 0, `the first share leaves the hook out: ${said}`);
    assert.equal(started(said, 'served'), 1, `the second share brings it in: ${said}`);
  } finally {
    sweep(projectDir, scratch);
  }
}

/**
 * What an engine spends outside its cases is read off the runner's timing lines: its start until
 * gdUnit4 opened the session, and each suite's load and `before()`, so no case's figure holds them.
 * A suite whose cases never began has no line and so no set-up.
 */
export function testAnEngineRunsStartAndSetUpAreReadApart(): void {
  const other = 'res://tests/other_test.gd';
  const printed = readRun(
    [
      'Godot Engine v4.7.2.stable.official - https://godotengine.org',
      'gdharness timing: started 2310 ms, compiled together 450 ms',
      `Run Test Suite: ${S_TEST}`,
      `gdharness timing: ${S_TEST} loaded 120 ms, before 340 ms`,
      caseLine(S_TEST, 'test_a', 'STARTED'),
      caseLine(S_TEST, 'test_a', 'PASSED', '8ms'),
      `Statistics: 1 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 400ms`,
      `Run Test Suite: ${other}`,
      `Statistics: 0 test cases | 0 errors | 0 failures | 0 flaky | 0 skipped | 0 orphans | PASSED 5ms`,
    ].join('\r\n'),
  );
  assert.deepEqual(printed.started, { seconds: 2.31, compiledSeconds: 0.45 }, 'the engine start');
  assert.deepEqual(
    [...printed.suites.values()].map((suite) => [suite.path, suite.setUp]),
    [
      [S_TEST, { loadSeconds: 0.12, beforeSeconds: 0.34 }],
      [other, null],
    ],
    'each suite set up',
  );
  assert.deepEqual(
    printed.suites.get(S_TEST)?.cases.map((ran) => ran.seconds),
    [0.008],
    'the case keeps its own time',
  );
  assert.deepEqual(printed.errors, [], 'a timing line is no error');
  assert.equal(readRun(cannedRun([])).started, null, 'a run that printed no start has none');
  assert.equal(
    startsSaid([{ seconds: 2.31, compiledSeconds: 0.45 }]),
    'Before its first suite the engine spent 2.3 s starting, 0.5 s of it compiling the suites together.',
  );
  assert.equal(
    startsSaid([
      { seconds: 2.31, compiledSeconds: 0.45 },
      { seconds: 3.04, compiledSeconds: 1.2 },
    ]),
    'Before their first suite the engines spent 2.3 s, 3.0 s starting, 0.5 s, 1.2 s of it compiling the suites together.',
  );
}

/**
 * An engine's console is read case by case, every error credited to what was running. The shapes are
 * gdUnit4's own: a row prints as `test_p:0 (1)`, times past a minute as `1min 2s 30ms`, and both
 * streams arrive in one file. What a case leaves for a later frame counts as its own.
 */
export function testAnEngineRunIsReadCaseByCase(): void {
  const printed = readRun(
    [
      'ERROR: printed before any suite',
      '   at: somewhere (core/a.cpp:1)',
      `Run Test Suite: ${S_TEST}`,
      'ERROR: said in before',
      '   at: push_error (core/variant/variant_utility.cpp:1023)',
      caseLine(S_TEST, 'test_a', 'STARTED'),
      'ERROR: the store is closed',
      'WARNING: Detected 1 possible orphan nodes.',
      '    No orphan details available.',
      'WARNING: the store is low',
      caseLine(S_TEST, 'test_a', 'PASSED', '74ms'),
      '',
      caseLine(S_TEST, 'test_b', 'STARTED'),
      caseLine(S_TEST, 'test_b', 'FAILED', '17ms'),
      '  Report:',
      "  Expecting: 2 but was 1\tat 'test_b' in res://tests/s_test.gd:13",
      '',
      'ERROR: left for a later frame',
      caseLine(S_TEST, 'test_p:0 (1)', 'STARTED'),
      'USER ERROR: row said',
      caseLine(S_TEST, 'test_p:0 (1)', 'PASSED', '33ms'),
      caseLine(S_TEST, 'test_p:1 (2)', 'STARTED'),
      'SCRIPT ERROR: row said',
      caseLine(S_TEST, 'test_p:1 (2)', 'FAILED (retry 2)', '1s 21ms'),
      'ERROR: said in after',
      'WARNING: Detected 2 orphan nodes.',
      'Statistics: 4 test cases | 0 errors | 1 failures | 0 flaky | 0 skipped | 0 orphans | FAILED 1min 2s 30ms',
      'Executed test cases : (4/4)',
    ].join('\n'),
  );
  const suite = printed.suites.get(S_TEST);
  assert.ok(suite !== undefined, 'the suite opened');
  assert.deepEqual(
    suite.cases.map((ran) => [ran.name, ran.func, ran.verdict, ran.seconds]),
    [
      ['test_a', 'test_a', 'PASSED', 0.074],
      ['test_b', 'test_b', 'FAILED', 0.017],
      ['test_p:0 (1)', 'test_p', 'PASSED', 0.033],
      ['test_p:1 (2)', 'test_p', 'FAILED', 1.021],
    ],
    'every finished case, its function and its time',
  );
  const closed = suite.closed;
  assert.ok(closed !== null, 'the statistics line closes the suite');
  assert.equal(closed.verdict, 'FAILED', 'with its verdict');
  assert.ok(Math.abs(closed.seconds - 62.03) < 1e-9, `a time past a minute: ${String(closed.seconds)}`);
  assert.deepEqual(
    [...printed.errors]
      .toSorted((a, b) => a.at - b.at)
      .map((error) => [error.text, error.suite, error.during]),
    [
      ['printed before any suite', null, null],
      ['said in before', S_TEST, 'before'],
      ['the store is closed', S_TEST, 'test_a'],
      ['the store is low', S_TEST, 'test_a'],
      ['left for a later frame', S_TEST, 'test_b'],
      ['row said', S_TEST, 'test_p:0 (1)'],
      ['row said', S_TEST, 'test_p:1 (2)'],
      ['said in after', S_TEST, 'after'],
    ],
    "each error credited to what was running as it printed, and gdUnit4's own orphan report left to the orphan count",
  );
  assert.equal(printed.executed, 4, 'the summary count');
  assert.equal(printed.stoppedIn, null, 'a closed run stopped in nothing');
  assert.equal(secondsOf('1h 0min 3s 5ms'), 3603.005, 'hours as well');
  assert.equal(funcOf('test_p:12 (a, b)'), 'test_p', 'a row is its function');

  const cut = readRun([`Run Test Suite: ${S_TEST}`, caseLine(S_TEST, 'test_a', 'STARTED')].join('\n'));
  assert.equal(cut.stoppedIn, `${S_TEST} > test_a`, 'a run cut short names the case it was in');
  assert.equal(cut.suites.get(S_TEST)?.closed, null, 'and its suite never closed');
  assert.equal(
    readRun([`Run Test Suite: ${S_TEST}`, 'ERROR: x'].join('\n')).stoppedIn,
    `${S_TEST}, in before`,
    'or the hook',
  );
}

/**
 * An engine may be silent for as long as what it is running last took, four times over, and no
 * longer than the floor for anything that took less. Read from the log, a case is held to its own
 * time, not the slowest suite dealt to the engine.
 */
export function testAnEngineMayBeSilentAsLongAsWhatItRuns(): void {
  const OTHER = 'res://tests/other_test.gd';
  const times: SuiteTimes = {
    [S_TEST]: { seconds: 360, cases: { test_slow: 350, test_p: 6 }, rows: { test_p: [1, 5] } },
    [OTHER]: { seconds: 2, cases: { test_quick: 1 } },
  };
  const runningAfter = (...lines: string[]): ReturnType<typeof readRun>['running'] =>
    readRun(lines.join('\n')).running;
  const opened = (suite: string): string => `Run Test Suite: ${suite}`;
  const closed =
    'Statistics: | 1 tests cases | 0 error | 0 failed | 0 flaky | 0 skipped | 0 orphans | PASSED 2s 0ms';

  const inSlow = runningAfter(opened(S_TEST), caseLine(S_TEST, 'test_slow', 'STARTED'));
  assert.deepEqual(inSlow, { suite: S_TEST, during: 'test_slow' }, 'the case running is read');
  assert.equal(silenceWhile(inSlow, times, 300), 1400, 'a long case has four times its own time');

  const inQuick = runningAfter(
    opened(S_TEST),
    caseLine(S_TEST, 'test_slow', 'STARTED'),
    caseLine(S_TEST, 'test_slow', 'PASSED', '350s 0ms'),
    closed,
    opened(OTHER),
    caseLine(OTHER, 'test_quick', 'STARTED'),
  );
  assert.deepEqual(inQuick, { suite: OTHER, during: 'test_quick' }, 'the next suite in the same engine');
  assert.equal(silenceWhile(inQuick, times, 300), 300, 'and a quick case beside it has the floor');
  assert.equal(silenceWhile(inQuick, times, 0.5), 4, 'which is the least it has');

  const inRow = runningAfter(opened(S_TEST), caseLine(S_TEST, 'test_p:1 (2)', 'STARTED'));
  assert.equal(silenceWhile(inRow, times, 1), 20, "a row has its own row's time");
  assert.equal(
    silenceWhile({ suite: S_TEST, during: 'test_p:7 (8)' }, times, 1),
    24,
    'and a row not timed its case whole',
  );

  const inBefore = runningAfter(opened(S_TEST));
  assert.deepEqual(inBefore, { suite: S_TEST, during: 'before' }, 'a suite in its first hook');
  assert.equal(silenceWhile(inBefore, times, 1), 16, 'has what the suite spent outside its cases');
  const between = runningAfter(
    opened(S_TEST),
    caseLine(S_TEST, 'test_slow', 'STARTED'),
    caseLine(S_TEST, 'test_slow', 'PASSED', '350s 0ms'),
  );
  assert.deepEqual(between, { suite: S_TEST, during: null }, 'between its cases');
  assert.equal(silenceWhile(between, times, 1), 16, 'too');

  assert.equal(runningAfter(opened(S_TEST), closed), null, 'outside every suite');
  assert.equal(silenceWhile(null, times, 300), 300, 'is the floor');
  assert.equal(
    silenceWhile({ suite: 'res://tests/new_test.gd', during: 'test_new' }, times, 300),
    300,
    'as is a suite never timed',
  );
  assert.equal(
    silenceWhile({ suite: OTHER, during: 'test_added' }, times, 300),
    300,
    'and a case never timed',
  );
}

/** An export annotation whose arguments hold a call or a bracket in a string is still an export. */
export function testAnExportAnnotationHoldingACallIsFound(): void {
  const found = selfTypedExports([
    [
      'res://custom.gd',
      'class_name Item\nextends Resource\n@export_custom(PROPERTY_HINT_NONE, str(1)) var parts: Array[Item]\n',
    ],
    [
      'res://deep.gd',
      'class_name Item\nextends Resource\n@export_custom(PROPERTY_HINT_NONE, str(abs(1))) @export_range(0, 1) var parts: Array[Item]\n',
    ],
    [
      'res://string.gd',
      'class_name Item\nextends Resource\n@export_custom(PROPERTY_HINT_NONE, ")") var parts: Array[Item]\n',
    ],
    ['res://empty.gd', ''],
    [
      'res://quiet.gd',
      'class_name Item\nextends Resource\n@export_custom(PROPERTY_HINT_NONE, str(1)) var parts: Array[Resource]\n',
    ],
  ]);
  assert.deepEqual(
    found.map((one) => `${one.script}:${one.property}`),
    ['res://custom.gd:parts', 'res://deep.gd:parts', 'res://string.gd:parts'],
  );
}

/**
 * The scripts Godot never frees once loaded: an exported array or dictionary typed with the script's
 * own class. A test run loading one fails with nothing naming why. A group heading, an unexported
 * variable and one typed with a base class do not leak.
 */
export function testTheScriptsGodotNeverFreesAreFound(): void {
  const found = selfTypedExports([
    ['res://item.gd', 'class_name Item\nextends Resource\n\n@export var parts: Array[Item] = []\n'],
    ['res://node.gd', 'class_name Kin\nextends Node\n\n@export\nvar kids: Array[Kin] = []\n'],
    [
      'res://stash.gd',
      'class_name Stash\nextends Resource\n\n@export_storage var held: Dictionary[String, Stash] = {}\n',
    ],
    [
      'res://quiet.gd',
      [
        'class_name Quiet',
        'extends Resource',
        '',
        '@export_group("Parts")',
        'var grouped: Array[Quiet] = []',
        'var local: Array[Quiet] = []',
        '@export var others: Array[Resource] = []',
        '@export var longer: Array[QuietPart] = []',
        '# @export var commented: Array[Quiet] = []',
        '@export var named: String = "@export var quoted: Array[Quiet]"',
        '',
      ].join('\n'),
    ],
    ['res://nameless.gd', 'extends Resource\n\n@export var parts: Array[Resource] = []\n'],
  ]);
  assert.deepEqual(
    found,
    [
      { script: 'res://item.gd', className: 'Item', property: 'parts' },
      { script: 'res://node.gd', className: 'Kin', property: 'kids' },
      { script: 'res://stash.gd', className: 'Stash', property: 'held' },
    ],
    'each exported variable typed with its own class, and nothing else',
  );
  assert.equal(selfTypedSentence([]), undefined, 'none is said as nothing');
  assert.match(
    selfTypedSentence(found) ?? '',
    /: res:\/\/item\.gd \(Item\.parts\), res:\/\/node\.gd \(Kin\.kids\) and res:\/\/stash\.gd \(Stash\.held\) do, so a run loading one ends with this report whatever else it frees\. Typed with a class it extends instead, as Array\[Resource\], each is freed\.$/,
    'several are listed and the sentence follows them',
  );
}

export function testGdUnitFailingOnPushErrorsIsSaid(): void {
  const clean = { code: 0, signal: null, ended: null };
  const printed = readRun(
    cannedRun([
      caseLine(S_TEST, 'test_pushed', 'STARTED'),
      'ERROR: pushed on purpose',
      caseLine(S_TEST, 'test_pushed', 'FAILED', '3ms'),
      caseLine(S_TEST, 'test_faulted', 'STARTED'),
      'SCRIPT ERROR: a script fault',
      caseLine(S_TEST, 'test_faulted', 'FAILED', '3ms'),
      caseLine(S_TEST, 'test_taken', 'STARTED'),
      'ERROR: taken by an assert',
      caseLine(S_TEST, 'test_taken', 'PASSED', '3ms'),
      caseLine(S_TEST, 'test_warned', 'STARTED'),
      'WARNING: warned on purpose',
      caseLine(S_TEST, 'test_warned', 'FAILED', '3ms'),
    ]),
  );
  assert.deepEqual(
    failedOnPushErrors(printed),
    [`${S_TEST} > test_pushed`, `${S_TEST} > test_warned`],
    'the failed cases that printed an error or a warning, a script fault and a passing case aside',
  );
  const handed = {
    suites: [{ path: S_TEST, cases: ['test_pushed', 'test_faulted', 'test_taken', 'test_warned'] }],
    expected: {
      errors: {
        [S_TEST]: {
          test_pushed: ['pushed on purpose'],
          test_faulted: ['a script fault'],
          test_taken: ['taken by an assert'],
        },
      },
      warnings: { [S_TEST]: { test_warned: ['warned on purpose'] } },
    },
  };
  const said = `The project turns on gdUnit4's report/godot/push_error, so gdUnit4 fails a case on every error and warning the engine prints while it runs, declared or not, which failed these cases: ${S_TEST} > test_pushed, ${S_TEST} > test_warned. A case that prints one on purpose does it inside assert_error(...).is_push_error(...) or is_push_warning(...), which gdUnit4 passes, and declares it for gdharness all the same.`;
  assert.deepEqual(judgeEngine(printed, { ...handed, failsOnPushErrors: true }, clean).notes, [said]);
  assert.deepEqual(judgeEngine(printed, handed, clean).notes, [], 'said only where the setting is on');

  const project = mkdtempSync(join(tmpdir(), 'gdharness-push-errors-'));
  try {
    const reads = (section: string): boolean => {
      writeFileSync(join(project, 'project.godot'), `config_version=5\n\n${section}`);
      return gdUnitFailsOnPushErrors(project);
    };
    assert.deepEqual(
      [
        reads('[gdunit4]\n\nreport/godot/push_error=true\n'),
        reads('[gdunit4]\n\nreport/godot/push_error=false\n'),
        reads('[gdunit4]\n\nreport/godot/script_error=true\n'),
        reads(''),
      ],
      [true, false, false, false],
      'on only when the project sets it, as gdUnit4 leaves it off',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
