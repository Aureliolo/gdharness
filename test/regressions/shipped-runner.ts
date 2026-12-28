import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { handedOver, SHARES_IN, shareMarker } from '../../src/engine-shares.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { COMPILED_SAID } from '../../src/suite-judge.js';
import { asArray, asString, get } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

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

    const compiled = run('compiled', ['--compile-only']);
    assert.match(compiled.said, /res:\/\/wreck\.gd/, `the broken class is named: ${compiled.said}`);
    assert.match(compiled.said, new RegExp(`^${COMPILED_SAID}$`, 'm'), compiled.said);
    assert.doesNotMatch(compiled.said, /Run Test Suite/, `and no suite runs: ${compiled.said}`);
    for (const healthy of [first, second, third, together]) {
      assert.doesNotMatch(healthy.said, /gdharness test: gdUnit4/, 'the checks say nothing on this gdUnit4');
    }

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
            '$s.Flush(); [System.Threading.Thread]::Sleep(700); $s.Close()',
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
