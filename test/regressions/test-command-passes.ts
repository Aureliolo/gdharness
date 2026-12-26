import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { PASSED_FILE } from '../../src/suite-kept.js';
import type { RunResult } from '../../src/suite-report.js';
import { asObject, suitesKeptIn } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { commandTestEngines, readRunResult } from '../support/regression/run-results.js';
import { writeTree } from '../support/regression/scene-trees.js';
import {
  commandTestProject,
  slotHeldElsewhere,
  timesWritten,
} from '../support/regression/test-command-projects.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

export async function testTheTestCommandRunsAndJudgesAProject(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, env, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    const first = test('tests/ok_test.gd', 'tests/declared_test.gd');
    assert.equal(first.status, 0, first.said);
    assert.match(first.said, /^The project has never been imported, so it is imported first\.$/m, first.said);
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
    const passed = suitesKeptIn(join(state, PASSED_FILE));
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
    writeFileSync(
      join(project, '.godot', 'gdharness', 'suite-passed.json'),
      JSON.stringify({ 'res://tests/loads_test.gd': { print: 'older', inputs: [] } }),
    );
    const wordChanged = loads();
    assert.equal(wordChanged.status, 0, wordChanged.said);
    assert.match(
      wordChanged.said,
      /^1 suite passed on everything its engine loaded as it stands now, and is not run: res:\/\/tests\/ok_test\.gd\.$/m,
      `the suite that loaded it runs again: ${wordChanged.said}`,
    );
    assert.match(wordChanged.said, /^Passed: 1 case in 1 suite across 1 engine, /m, wordChanged.said);
    const passedFile = join(project, '.godot', 'gdharness', PASSED_FILE);
    writeFileSync(
      passedFile,
      JSON.stringify({
        ...asObject(JSON.parse(readFileSync(passedFile, 'utf8')), PASSED_FILE),
        suites: Object.fromEntries(
          Object.entries(suitesKeptIn(passedFile)).filter(([path]) => path !== 'res://tests/loads_test.gd'),
        ),
      }),
    );
    const besideSkipped = loads();
    assert.equal(besideSkipped.status, 0, besideSkipped.said);
    assert.match(besideSkipped.said, SKIPPED_COMPILE, besideSkipped.said);
    assert.match(besideSkipped.said, /^Passed: 1 case in 1 suite across 1 engine, /m, besideSkipped.said);
    assert.deepEqual(leftInSlots(slots), [], `its slot given back: ${besideSkipped.said}`);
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

export function testARunOfSomeCasesKeepsNoPassForTheSuite(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    const keptFile = join(project, '.godot', 'gdharness', PASSED_FILE);
    const kept = (): Record<string, unknown> => (existsSync(keptFile) ? suitesKeptIn(keptFile) : {});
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
    const again = test('tests/switch_test.gd', '--changed-only');
    assert.equal(again.status, 1, `a failing case keeps no pass for the tree it failed on: ${again.said}`);
    rmSync(join(project, 'switch_fails.txt'));
    const back = test('tests/switch_test.gd', '--changed-only');
    assert.equal(back.status, 0, back.said);
    assert.match(
      back.said,
      /^Nothing has changed since every suite last passed\.$/m,
      `the tree it passed on keeps its pass: ${back.said}`,
    );
    assert.ok(Object.keys(kept()).includes(suite), 'and leaves the other suites kept');
  } finally {
    sweep(project, slots, checkouts);
  }
}

export function testAFailedShareOfADealtSuiteIsTheOnlyOneRunAgain(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    const suite = 'res://tests/dealt_test.gd';
    const marker = join(slots, 'marker.txt').replaceAll('\\', '/');
    writeFileSync(marker, '');
    writeTree(project, {
      'tests/dealt_test.gd': [
        'extends GdUnitTestSuite',
        '',
        '',
        'func test_one() -> void:',
        '\tassert_int(1).is_equal(1)',
        '',
        '',
        'func test_two() -> void:',
        `\tassert_bool(FileAccess.file_exists(${JSON.stringify(marker)})).is_false()`,
        '',
      ].join('\n'),
    });
    const times = join(slots, 'dealt-times.json');
    writeFileSync(times, JSON.stringify({ [suite]: { seconds: 30, cases: { test_one: 15, test_two: 15 } } }));
    const run = (...args: string[]) =>
      test('tests/dealt_test.gd', '--engines', '2', '--times', times, ...args);
    const keptFile = join(project, '.godot', 'gdharness', PASSED_FILE);
    const kept = (): Record<string, unknown> => (existsSync(keptFile) ? suitesKeptIn(keptFile) : {});

    const first = run();
    assert.notEqual(first.status, 0, first.said);
    assert.match(first.said, /across 2 engines, /m, `dealt over two engines: ${first.said}`);
    assert.notEqual(kept()[suite], undefined, `a share was kept: ${first.said}`);
    const entry = asObject(kept()[suite], 'the suite entry');
    assert.deepEqual(
      (Array.isArray(entry['shares']) ? entry['shares'] : []).map(
        (share: unknown) => asObject(share, 'a share')['cases'],
      ),
      [['test_one']],
      `the share that passed is kept and the failed one is not: ${JSON.stringify(entry)}`,
    );
    assert.equal(entry['passes'], undefined, 'the suite is not kept whole');

    rmSync(marker);
    writeFileSync(times, JSON.stringify({ [suite]: { seconds: 30, cases: { test_one: 15, test_two: 15 } } }));
    const second = run('--changed-only');
    assert.equal(second.status, 0, second.said);
    assert.match(
      second.said,
      /^Passed: 1 case in 1 suite across 1 engine, /m,
      `only the failed share runs: ${second.said}`,
    );
    assert.deepEqual(Object.keys(kept()), [suite]);
    assert.equal(Array.isArray(asObject(kept()[suite], 'the suite entry')['passes']), true, 'now kept whole');

    const third = run('--changed-only');
    assert.equal(third.status, 0, third.said);
    assert.match(third.said, /^Nothing has changed since every suite last passed\.$/m, third.said);
  } finally {
    sweep(project);
    sweep(slots);
    sweep(checkouts);
  }
}
