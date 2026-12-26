import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { HIDDEN_WINDOW_FPS } from '../../src/launch.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { sharesSaid } from '../../src/suite-deal.js';
import { asObject } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS, windowedRunRefused } from '../support/regression/played-games.js';
import { commandTestEngines, readRunResult } from '../support/regression/run-results.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { cameTrue } from '../support/regression/stand-in-engines.js';
import {
  accessibilityTreeSuite,
  accessibilityUpdatesSuite,
  commandTestProject,
  OS_LOCK_URL,
  slotHeldElsewhere,
} from '../support/regression/test-command-projects.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

function slotTakenWhenFreed(lock: string, ms: number): ReturnType<typeof spawnHidden> {
  return spawnHidden(
    process.execPath,
    [
      '-e',
      `import(${JSON.stringify(OS_LOCK_URL)}).then(({ tryOsLock }) => {
  let heldLooks = 0;
  const look = () => {
    const taken = tryOsLock(${JSON.stringify(lock)});
    if (taken === null) { heldLooks += 1; setTimeout(look, heldLooks >= 2 ? 2 : 100); return; }
    if (heldLooks < 2) { heldLooks = 0; taken.release(); setTimeout(look, 100); return; }
    setTimeout(() => { taken.release(); process.exit(0); }, ${String(ms)});
  };
  look();
});`,
    ],
    { stdio: 'ignore' },
  );
}

const STOOD_SUITE: Record<string, string> = {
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
};

export function testTheTestCommandTakesAnOrderAnEngineAndTheProjectAsItStands(): void {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { godotPath } = engines;
  const { project, slots, checkouts, test } = commandTestProject(godotPath, engines.gdunit);
  try {
    const state = join(project, '.godot', 'gdharness');
    const lastRunFile = join(state, 'last-run.json');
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

    writeTree(project, STOOD_SUITE);
    const stood = test('tests/stood_test.gd');
    assert.equal(stood.status, 0, stood.said);
    assert.match(stood.said, /^1 test function in 1 suite over 1 engine\.$/m, stood.said);
    assert.doesNotMatch(stood.said, /windowed|with a window/, stood.said);
    assert.doesNotMatch(pushed.said, /^That is a copy beside/m, 'a run in the main checkout names one place');
  } finally {
    sweep(project, slots, checkouts);
  }
}

export function testTheTestCommandRunsSuitesThatNeedAWindow(): void {
  const windowed = windowedRunRefused();
  if (windowed !== null) {
    console.log(`test command windowed case skipped: ${windowed}`);
    return;
  }
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    writeTree(project, STOOD_SUITE);
    const primed = test('tests/ok_test.gd', 'tests/stood_test.gd');
    assert.equal(primed.status, 0, primed.said);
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
        '\tif OS.get_name() == "Windows":',
        '\t\tassert_int(DisplayServer.window_get_vsync_mode()).is_equal(DisplayServer.VSYNC_DISABLED)',
        `\t\tassert_int(Engine.max_fps).is_equal(${String(HIDDEN_WINDOW_FPS)})`,
        '\tvar waiting: Callable = func() -> void: drawn_waiting += 1',
        '\tRenderingServer.frame_post_draw.connect(waiting)',
        '\tawait get_tree().create_timer(1.5).timeout',
        '\tRenderingServer.frame_post_draw.disconnect(waiting)',
        '\tassert_int(DisplayServer.window_get_mode()).is_not_equal(DisplayServer.WINDOW_MODE_MINIMIZED)',
        '\tvar counted: Callable = func() -> void: drawn += 1',
        '\tRenderingServer.frame_post_draw.connect(counted)',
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
    for (const args of [['--engines', '1'], []]) {
      for (const other of ['tests/ok_test.gd', 'tests/stood_test.gd']) {
        const run = test(...args, 'tests/window_test.gd', other);
        assert.equal(run.status, 0, run.said);
        assert.match(
          run.said,
          /in 2 suites over 2 engines, one at a time, one of them windowed and followed in its slot by a headless one\.$/m,
          run.said,
        );
        assert.match(run.said, /^Passed: \d+ cases in 2 suites across 2 engines/m, run.said);
        assert.doesNotMatch(run.said, /runs with a window here/, run.said);
      }
    }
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
      const beside = test('--engines', '1', 'tests/tree_test.gd', 'tests/bare_test.gd');
      assert.equal(beside.status, 1, `the window-only suite ran without the tree: ${beside.said}`);
      assert.match(beside.said, /no accessibility element/, beside.said);
    }
    rmSync(join(project, 'tests', 'tree_test.gd'));
    rmSync(join(project, 'tests', 'bare_test.gd'));
    if (process.platform === 'win32') {
      writeTree(project, { 'tests/updates_test.gd': accessibilityUpdatesSuite() });
      const updates = test('tests/updates_test.gd');
      assert.equal(updates.status, 0, updates.said);
      assert.match(updates.said, /^Passed: 1 case in 1 suite/m, updates.said);
      rmSync(join(project, 'tests', 'updates_test.gd'));
    }
  } finally {
    sweep(project, slots, checkouts);
  }
}

export async function testTheTestCommandKeepsLogsAndSharesSlotsBetweenRuns(): Promise<void> {
  const engines = commandTestEngines();
  if (engines === null) {
    return;
  }
  const { project, slots, checkouts, env, test } = commandTestProject(engines.godotPath, engines.gdunit);
  try {
    const state = join(project, '.godot', 'gdharness');
    const primed = test('tests/ok_test.gd', 'tests/declared_test.gd');
    assert.equal(primed.status, 0, primed.said);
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
        '\tvar until: int = Time.get_ticks_msec() + 60000',
        '\twhile not FileAccess.file_exists("res://lane_met.txt") and Time.get_ticks_msec() < until:',
        '\t\tawait get_tree().process_frame',
        '\tDirAccess.remove_absolute(ProjectSettings.globalize_path("res://lane_marker.txt"))',
        '\tassert_bool(true).is_true()',
        '',
      ].join('\n'),
      'tests/lane_b_test.gd':
        'extends GdUnitTestSuite\n\n\nfunc test_meets_a() -> void:\n\tassert_bool(FileAccess.file_exists("res://lane_marker.txt")).is_true()\n\tFileAccess.open("res://lane_met.txt", FileAccess.WRITE).close()\n',
    });
    const roomHeld = /asked for, since|at a time, since/m;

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
    await cameTrue(() => leftInSlots(slots).length === 0, 30_000);
    assert.deepEqual(leftInSlots(slots), [], `the lane that stopped waiting left no mark: ${oneShare.said}`);
    if (roomHeld.test(oneShare.said)) {
      console.log(
        `test command shares case not reached: the machine has room for one engine: ${oneShare.said}`,
      );
    } else {
      assert.ok(oneShare.said.includes(sharesSaid(1, 2)), oneShare.said);
      assert.match(
        oneShare.said,
        /^Passed: 4 cases in 2 suites across 1 engine over 2 shares, /m,
        oneShare.said,
      );
      assert.ok(stillKept, `the run ended while the other slot was still held: ${oneShare.said}`);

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
  } finally {
    sweep(project, slots, checkouts);
  }
}
