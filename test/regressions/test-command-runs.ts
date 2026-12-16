import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { HIDDEN_WINDOW_FPS } from '../../src/launch.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { readTimes } from '../../src/suite-plan.js';
import type { RunResult } from '../../src/suite-run.js';
import { sharesSaid } from '../../src/suite-run.js';
import { asObject } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS, windowedRunRefused } from '../support/regression/played-games.js';
import { commandTestEngines, readRunResult } from '../support/regression/run-results.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import {
  accessibilityTreeSuite,
  accessibilityUpdatesSuite,
  commandTestProject,
  EMBED_REFUSED,
  OS_LOCK_URL,
  slotHeldElsewhere,
  timesWritten,
} from '../support/regression/test-command-projects.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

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
 * A case's time is its own: compile time goes under the engine's start and before() under the
 * suite, in the result and in the printed line.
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
 * A result file holds the run that wrote it and no other. A refused run replaces the earlier result,
 * and a result that cannot be written fails the run.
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
          suite.verdict === 'PASSED' &&
          suite.seconds <= (passedResult.suites[at - 1]?.seconds ?? Number.POSITIVE_INFINITY),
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

    /** A benchmark suite reports by printing, the engine is held to its version, and a broken autoload ends the run. */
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
        // The flag is the whole engine's, so a suite run beside one asking for it still gets an engine without it.
        const both = test('--engines', '1', 'tests/tree_test.gd', 'tests/bare_test.gd');
        assert.equal(both.status, 1, `the window-only suite ran without the tree: ${both.said}`);
        assert.match(both.said, /no accessibility element/, both.said);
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
        // gdUnit4 minimises the window at its start and after every suite, and a minimised window draws
        // nothing, so the second suite meets the window as the first left it. On the small macOS runner
        // Godot reads the default window as maximised even once minimised.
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
        // Each suite is its own share, and the one engine the run's one slot holds is handed both in turn.
        assert.match(
          oneShare.said,
          /^Passed: 4 cases in 2 suites across 1 engine over 2 shares, /m,
          oneShare.said,
        );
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
 * A suite dealt over two engines keeps the share that passed when the other fails, so the next
 * `--changed-only` run runs only the failed share, and once that passes the suite is kept whole.
 */
export function testAFailedShareOfADealtSuiteIsTheOnlyOneRunAgain(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    const suite = 'res://tests/dealt_test.gd';
    // The failing case fails on a file outside the project, which is no input of the suite, so the share holding test_one stays valid.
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
    // Outside the project: a run rewriting it there would move the project folder's time past the run's start.
    const times = join(slots, 'dealt-times.json');
    writeFileSync(times, JSON.stringify({ [suite]: { seconds: 30, cases: { test_one: 15, test_two: 15 } } }));
    const run = (...args: string[]) =>
      test('tests/dealt_test.gd', '--engines', '2', '--times', times, ...args);
    const keptFile = join(project, '.godot', 'gdharness', 'suite-passed.json');
    const kept = (): Record<string, unknown> =>
      existsSync(keptFile) ? asObject(JSON.parse(readFileSync(keptFile, 'utf8')), 'suite-passed.json') : {};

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
    assert.equal(entry['print'], undefined, 'the suite is not kept whole');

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
    assert.equal(typeof asObject(kept()[suite], 'the suite entry')['print'], 'string', 'now kept whole');

    const third = run('--changed-only');
    assert.equal(third.status, 0, third.said);
    assert.match(third.said, /^Nothing has changed since every suite last passed\.$/m, third.said);
  } finally {
    sweep(project);
    sweep(slots);
    sweep(checkouts);
  }
}

/** Every run names its heaviest engine, and a run with a --memory-budget ends an engine past it. */
export function testTheTestCommandNamesAnEnginesPeakAndEndsOneOverItsBudget(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    const resultFile = join(checkouts, 'result.json');
    const plain = test('tests/ok_test.gd', '--result', resultFile);
    assert.equal(plain.status, 0, plain.said);
    assert.match(
      plain.said,
      /^Peak memory: \d+\.\d\d GB \(engine \d+(?:, in res:\/\/tests\/ok_test\.gd)?\)\.$/m,
      plain.said,
    );
    const [first] = readRunResult(resultFile).engines;
    assert.ok((first?.peakBytes ?? 0) > 0, JSON.stringify(first));

    writeTree(project, {
      'tests/heavy_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_holds() -> void:\n\tvar held := PackedByteArray()\n\theld.resize(1_300_000_000)\n\tawait get_tree().create_timer(60.0).timeout\n',
    });
    const heavy = test('tests/heavy_test.gd', '--memory-budget', '1', '--result', resultFile);
    assert.equal(heavy.status, 1, heavy.said);
    assert.match(
      heavy.said,
      /^ {2}the engine held \d+\.\d\d GB of memory, past the --memory-budget of 1\.00 GB while running res:\/\/tests\/heavy_test\.gd > test_holds, so it was ended$/m,
      heavy.said,
    );
    const ended = readRunResult(resultFile);
    assert.ok(
      ended.problems.some((problem) =>
        /^engine \d+: the engine held .* --memory-budget of 1\.00 GB/.test(problem),
      ),
      JSON.stringify(ended.problems),
    );
    assert.deepEqual(
      ended.engines.map((engine) => engine.peakSuite),
      ['res://tests/heavy_test.gd'],
    );
    assert.ok(
      ended.engines.every((engine) => (engine.peakBytes ?? 0) > 1024 ** 3),
      JSON.stringify(ended.engines),
    );
    assert.deepEqual(leftInSlots(slots), [], 'every slot given back');
  } finally {
    sweep(project, slots, checkouts);
  }
}
