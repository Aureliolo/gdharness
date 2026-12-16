import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { availableParallelism, getPriority, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { alive, exitOf } from '../../src/alive.js';
import {
  ensureHelperCompiled,
  helperExit,
  helperStep,
  spawnOnDesktop,
  throughHelper,
} from '../../src/desktop.js';
import { endingWithRunner, heldToCores, watchedEngine } from '../../src/engine-launch.js';
import { WALK_BEGAN, WALK_ENDED } from '../../src/engine-leaks.js';
import { howItEnded, runEngine } from '../../src/engine-run.js';
import {
  bytesFromPs,
  bytesFromStatus,
  bytesFromTable,
  nowSeconds,
  type Sample,
  STARVED,
} from '../../src/engine-spent.js';
import { EngineUsageError } from '../../src/errors.js';
import { LOG_LIMIT_BYTES, prependTo, readLog } from '../../src/log-read.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { peakSaid, testOptionsOf } from '../../src/suite-run.js';
import { asObject } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { delay } from '../support/regression/waiting.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

/**
 * Below 4.8 the runner holds scripts past the engine's shutdown walk (godot#117991), which would
 * report everything unreached as leaked. A real leak, such as a cycle holding a script, still fails.
 * 4.8 and later get neither the hold nor the markers.
 */
export function testTheShutdownWalkIsHeldAndARealLeakStillFails(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('shutdown walk regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-walk-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-walk-slots-'));
  const runner = resolve('build', 'godot', 'tests', 'listed.gd').replaceAll('\\', '/');
  const cycle = (keeps: string): string =>
    [
      'extends GdUnitTestSuite',
      '',
      '',
      'func test_keeps_a_cycle() -> void:',
      '\tvar kept: RefCounted = RefCounted.new()',
      '\tkept.set_meta("me", kept)',
      // Two, since the engine's one-object report alone is the load token's and no fault.
      '\tvar other: RefCounted = RefCounted.new()',
      '\tother.set_meta("me", other)',
      keeps,
      '\tassert_object(kept).is_not_null()',
      '',
    ].join('\n');
  // 4.8 and later run no hold, so their walks carry no markers to find.
  const held = /^4\.[0-7]\./.test(
    spawnSyncHidden(godotPath, ['--version'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
    }).stdout.trim(),
  );
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Walk"\n',
      'core/base.gd': 'class_name WalkBase\nextends RefCounted\n\nvar parts: Array = []\n',
      'core/part.gd': 'class_name WalkPart\nextends WalkBase\n\nfunc named() -> String:\n\treturn "part"\n',
      'clean/clean_test.gd':
        'extends GdUnitTestSuite\n\n\nfunc test_frees_what_it_makes() -> void:\n\tassert_str(WalkPart.new().named()).is_equal("part")\n',
      'cycle/cycle_test.gd': cycle(''),
      'script/script_test.gd': cycle('\tkept.set_meta("script", load("res://core/part.gd"))'),
      'gate.gd': [
        'extends SceneTree',
        '',
        '',
        'func _initialize() -> void:',
        `\tvar walk: Variant = load(${JSON.stringify(runner)}).get("GdhShutdownWalk")`,
        '\tfor version: Dictionary in [',
        '\t\t{"major": 4, "minor": 6}, {"major": 4, "minor": 7}, {"major": 4, "minor": 8},',
        '\t\t{"major": 4, "minor": 9}, {"major": 5, "minor": 0}, {"major": 3, "minor": 7},',
        '\t]:',
        '\t\tprint("walk guarded %d.%d: %s" % [version["major"], version["minor"], walk.guarded(version)])',
        '\tquit()',
        '',
      ].join('\n'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const env = { ...process.env, GODOT_PATH: godotPath };
    const test = (...args: string[]): { said: string; status: number | null } => {
      const ran = spawnSyncHidden(
        process.execPath,
        ['build/cli.js', 'test', project, '--slots', slots, ...args],
        { encoding: 'utf8', env, timeout: 4 * ENGINE_CALL_TIMEOUT_MS },
      );
      return { said: `${ran.stdout}${ran.stderr}`, status: ran.status };
    };
    const printedBy = (said: string): string => {
      const log = /^everything it printed: (.+)$/m.exec(said)?.[1];
      assert.ok(log !== undefined, `the run names its engine's log: ${said}`);
      return readFileSync(log.trim(), 'utf8');
    };

    const clean = test('--import', 'clean');
    assert.equal(clean.status, 0, clean.said);
    assert.match(clean.said, /^Passed: 1 case in 1 suite across 1 engine, /m, clean.said);

    // Both leaks are judged with the walk whole, bracketed by markers where the hold runs, and the leak is a fault.
    for (const [suite, holding] of [
      ['cycle', /ObjectDB instances? (?:was|were) leaked at exit/],
      ['script', /resources? still in use at exit/],
    ] as const) {
      const leaked = test(suite);
      assert.equal(leaked.status, 1, leaked.said);
      assert.match(leaked.said, /the engine exited holding what it should have freed: /, leaked.said);
      assert.match(leaked.said, holding, leaked.said);
      assert.doesNotMatch(leaked.said, /not counted against the run/, leaked.said);
      const printed = printedBy(leaked.said);
      const began = printed.indexOf(WALK_BEGAN);
      const ended = printed.indexOf(WALK_ENDED);
      if (held) {
        assert.ok(began >= 0 && ended > began, `${suite}: the walk went whole: ${printed}`);
      } else {
        assert.ok(began < 0 && ended < 0, `${suite}: no walk is marked: ${printed}`);
      }
    }
    // The cycle alone holds no resource, so the script's leak is the one that holds its script.
    assert.doesNotMatch(test('cycle').said, /resources? still in use at exit/);
    // Verbose engines name what they held, and the verdict carries it. Without, only the counts.
    const named = test('--verbose', 'script');
    assert.equal(named.status, 1, named.said);
    assert.match(
      named.said,
      /The engine named them: objects left alive: [^;\n]*\b2 RefCounted\b[^;\n]*; resources still in use: [^\n]*res:\/\/core\/part\.gd/,
      named.said,
    );
    assert.doesNotMatch(test('script').said, /The engine named them/, 'an engine not verbose names nothing');

    const gate = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://gate.gd'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
    });
    const gated = `${gate.stdout}${gate.stderr}`;
    assert.deepEqual(
      [...gated.matchAll(/^walk guarded (\d+\.\d+): (\w+)$/gm)].map((match) => `${match[1]} ${match[2]}`),
      ['4.6 true', '4.7 true', '4.8 false', '4.9 false', '5.0 false', '3.7 false'],
      gated,
    );
  } finally {
    sweep(project, slots);
  }
}

/**
 * Silence and deadline can each wait eight times their limit on a crowded machine, so these runs
 * have a deadline of their own.
 */
export async function testATestRunsLimitsEndAHungOrChattyEngine(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('test limits regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-limits-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-limits-slots-'));
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="TestLimits"\n\n' +
        '[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
      'tests/ok_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_one() -> void:\n\tassert_int(1).is_equal(1)\n\n\nfunc test_two() -> void:\n\tawait get_tree().process_frame\n\tassert_int(2).is_equal(2)\n',
      'tests/hang_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_hangs() -> void:\n\tawait get_tree().create_timer(60.0).timeout\n',
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const env = { ...process.env, GODOT_PATH: godotPath };
    const test = (...args: string[]): { said: string; status: number | null } => {
      const ran = spawnSyncHidden(
        process.execPath,
        ['build/cli.js', 'test', project, '--slots', slots, ...args],
        { encoding: 'utf8', env, timeout: 4 * ENGINE_CALL_TIMEOUT_MS },
      );
      return { said: `${ran.stdout}${ran.stderr}`, status: ran.status };
    };
    // Imports the project and times its suite, which the run beside a long suite rewrites.
    const first = test('tests/ok_test.gd');
    assert.equal(first.status, 0, first.said);
    const timesFile = join(project, '.godot', 'gdharness', 'suite-times.json');

    // On a crowded machine a limit counts the engine's own processor time, and an engine waiting
    // on timers has little of it, so its ending says how it was counted and may come only at the
    // clock's bound: eight times the deadline, and the floor for a silence no record lengthens.
    const underLoad = String.raw`(?: of its own, counted by its processor time while other work kept the machine busy \(\d+ s on the clock\)|, 8 times over on the clock \(\d+ s\), the machine kept busy by other work)?`;
    const silentFor = (seconds: number): string =>
      String.raw`printed nothing for (?:${String(seconds)} s${underLoad}|\d+ s on the clock, the machine kept busy by other work)`;
    // A case printing all the while is never silent, so only the deadline ends it. It runs past
    // the clock's bound on the deadline, so a crowded machine ends it too.
    writeTree(project, {
      'tests/chatty_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_chatters() -> void:\n\tfor tick: int in 1200:\n\t\tprint("tick %d" % tick)\n\t\tawait get_tree().create_timer(0.1).timeout\n',
    });
    const chatty = test('tests/chatty_test.gd', '--silence', '4', '--deadline', '12');
    rmSync(join(project, 'tests', 'chatty_test.gd'));
    assert.match(
      chatty.said,
      new RegExp(
        String.raw`^ {2}the engine ran past the 12 s deadline${underLoad} while running res:\/\/tests\/chatty_test\.gd > test_chatters, so it was ended$`,
        'm',
      ),
      chatty.said,
    );
    assert.doesNotMatch(chatty.said, /printed nothing for/, chatty.said);
    assert.equal(chatty.status, 1, chatty.said);

    const hung = test('tests/hang_test.gd', '--silence', '4');
    assert.match(
      hung.said,
      new RegExp(
        String.raw`^ {2}the engine ${silentFor(4)} while running res:\/\/tests\/hang_test\.gd > test_hangs, so it was ended$`,
        'm',
      ),
      hung.said,
    );
    assert.equal(hung.status, 1, hung.said);
    // Counted against the faults printed under the engine's heading, which a run cut short has
    // several of from one engine.
    const faultLines =
      /^--- engine \d+:.*\n((?: {2}\S.*\n)+)/m.exec(hung.said)?.[1]?.trimEnd().split('\n') ?? [];
    assert.ok(faultLines.length > 1, hung.said);
    assert.match(
      hung.said,
      new RegExp(`^Failed: ${String(faultLines.length)} problems, listed above\\.`, 'm'),
      hung.said,
    );
    assert.deepEqual(leftInSlots(slots), [], 'its slot given back too');

    // A suite timed as long beside it in the same engine leaves the hanging case its own silence:
    // held to the slowest suite dealt, it would wait out the case's 60 s timer and end unjudged.
    writeFileSync(
      timesFile,
      JSON.stringify({
        ...asObject(JSON.parse(readFileSync(timesFile, 'utf8')), 'the times kept'),
        'res://tests/ok_test.gd': { seconds: 201, cases: { test_one: 100, test_two: 100 } },
        'res://tests/hang_test.gd': { seconds: 0.6, cases: { test_hangs: 0.5 } },
      }),
    );
    const besideALongOne = test('tests/ok_test.gd', 'tests/hang_test.gd', '--engines', '1', '--silence', '4');
    assert.match(
      besideALongOne.said,
      new RegExp(
        String.raw`^ {2}the engine ${silentFor(4)} while running res:\/\/tests\/hang_test\.gd > test_hangs, so it was ended$`,
        'm',
      ),
      besideALongOne.said,
    );
    assert.match(
      besideALongOne.said,
      /^--- engine \d+: 2 suites, /m,
      `both in one engine: ${besideALongOne.said}`,
    );

    // A gate's clock can kill a run with no handler seeing it, so an engine's times are on disk
    // as soon as it ends, while an engine beside it still hangs.
    const unmeasured = 999;
    writeFileSync(
      timesFile,
      JSON.stringify({
        ...asObject(JSON.parse(readFileSync(timesFile, 'utf8')), 'the times kept'),
        'res://tests/ok_test.gd': { seconds: unmeasured, cases: { test_one: 499, test_two: 500 } },
        'res://tests/hang_test.gd': { seconds: 0.6, cases: { test_hangs: 0.5 } },
      }),
    );
    const beside = spawnHidden(
      process.execPath,
      [
        'build/cli.js',
        'test',
        project,
        '--slots',
        slots,
        '--engines',
        '2',
        '--silence',
        '30',
        'tests/ok_test.gd',
        'tests/hang_test.gd',
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let besideSaid = '';
    beside.stdout.on('data', (chunk: Buffer) => {
      besideSaid += chunk.toString();
    });
    beside.stderr.on('data', (chunk: Buffer) => {
      besideSaid += chunk.toString();
    });
    const run = { ended: false };
    const besideEnded = new Promise<number | null>((done) => {
      beside.once('exit', (code) => {
        run.ended = true;
        done(code);
      });
    });
    const okSeconds = (): unknown =>
      asObject(JSON.parse(readFileSync(timesFile, 'utf8')), 'the times kept')['res://tests/ok_test.gd'];
    let keptWhileRunning = false;
    for (let waited = 0; waited < 60_000 && !run.ended; waited += 200) {
      const kept = asObject(okSeconds(), "the ok suite's times")['seconds'];
      if (typeof kept === 'number' && kept < unmeasured) {
        keptWhileRunning = !run.ended;
        break;
      }
      await delay(200);
    }
    const besideStatus = await besideEnded;
    assert.ok(keptWhileRunning, `the ok suite's times kept before the run ended: ${besideSaid}`);
    assert.equal(besideStatus, 1, besideSaid);
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
  }
}

/**
 * `--cores` pins an engine to the first processors: through the desktop helper on Windows, taskset
 * on Linux. Each is read from a real process.
 */
export async function testAnEngineIsHeldToTheProcessorsAsked(): Promise<void> {
  assert.deepEqual(heldToCores(3, 'godot', ['--headless'], 'linux'), {
    command: 'taskset',
    args: ['-c', '0-2', 'godot', '--headless'],
  });
  assert.deepEqual(heldToCores(3, 'godot', ['--headless'], 'darwin'), {
    command: 'godot',
    args: ['--headless'],
  });
  assert.deepEqual(heldToCores(null, 'godot', [], 'linux'), { command: 'godot', args: [] });
  if (process.platform === 'linux') {
    const held = heldToCores(1, 'grep', ['Cpus_allowed_list', '/proc/self/status']);
    const ran = spawnSyncHidden(held.command, held.args, { encoding: 'utf8' });
    assert.match(ran.stdout, /^Cpus_allowed_list:\s*0\s*$/m, `${ran.stdout}${ran.stderr}`);
    return;
  }
  if (process.platform !== 'win32') {
    console.log('processor hold regression: macOS cannot hold a process to some processors');
    return;
  }
  assert.equal(await ensureHelperCompiled(), null, 'the helper compiles');
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cores-'));
  try {
    // Windows PowerShell started without a console exits before running its command, so the held
    // process is a waiting runtime, asked from outside while it runs.
    const affinityOf = async (affinity: bigint | undefined, name: string): Promise<string> => {
      const files = {
        spec: join(scratch, `${name}.spec`),
        pid: join(scratch, `${name}.pid`),
        error: join(scratch, `${name}.error`),
        stop: join(scratch, `${name}.stop`),
        step: join(scratch, `${name}.step`),
        exit: join(scratch, `${name}.exit`),
      };
      // Written once the process runs, which a start left suspended never reaches.
      const ran = join(scratch, `${name}.ran`);
      const wrapper = throughHelper(
        { directory: scratch, ...(affinity === undefined ? {} : { affinity }) },
        process.execPath,
        ['-e', `require('node:fs').writeFileSync(${JSON.stringify(ran)}, ''); setTimeout(() => {}, 120000)`],
        files,
      );
      const helper = spawnHidden(wrapper.command, wrapper.args, { stdio: 'ignore' });
      const ended = new Promise<number | null>((settle) => {
        helper.once('exit', settle);
      });
      try {
        const until = Date.now() + 60_000;
        while (!existsSync(ran) && !existsSync(files.error) && Date.now() < until) {
          await delay(100);
        }
        const error = existsSync(files.error) ? readFileSync(files.error, 'utf8') : '';
        assert.ok(existsSync(ran), `the process it started runs: ${error}${helperStep(files.step)}`);
        const pid = Number(readFileSync(files.pid, 'utf8'));
        const asked = spawnSyncHidden(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).ProcessorAffinity`],
          { encoding: 'utf8', timeout: 60_000 },
        );
        assert.equal(asked.status, 0, `${asked.stdout}${asked.stderr}`);
        return asked.stdout.trim();
      } finally {
        writeFileSync(files.stop, '');
        await ended;
      }
    };
    assert.equal(await affinityOf(1n, 'one'), '1', 'held to the first processor');
    assert.equal(await affinityOf(3n, 'two'), '3', 'held to the first two');
    const all = (1n << BigInt(Math.min(availableParallelism(), 64))) - 1n;
    assert.equal(
      await affinityOf(undefined, 'every'),
      all.toString(),
      'and to every processor when none is asked',
    );
  } finally {
    sweep(scratch);
  }
}

/**
 * An engine `gdharness test` starts ends with its runner, however the runner went. Windows engines
 * break away from the runner's job and Linux ones start detached, so neither dies with it.
 * macOS has no signal for a parent gone.
 */
export async function testAnEngineEndsWithTheRunnerThatStartedIt(): Promise<void> {
  assert.deepEqual(endingWithRunner('godot', ['--headless'], 'linux', '/usr/bin/setpriv'), {
    command: '/usr/bin/setpriv',
    args: ['--pdeathsig', 'KILL', '--', 'godot', '--headless'],
  });
  assert.deepEqual(endingWithRunner('godot', [], 'linux', null), { command: 'godot', args: [] });
  assert.deepEqual(endingWithRunner('godot', [], 'darwin', '/usr/bin/setpriv'), {
    command: 'godot',
    args: [],
  });
  if (process.platform === 'darwin') {
    console.log('  skipped on macOS, where an engine outlives a runner that was killed');
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-runner-gone-'));
  let engine = 0;
  try {
    const directory = join(scratch, 'engine-0');
    mkdirSync(directory);
    const pidFile = join(scratch, 'engine.pid');
    // The code is fixed and what it runs on comes in the environment, which the engine inherits.
    const own =
      "require('node:fs').writeFileSync(process.env.GDH_TEST_PID_FILE, String(process.pid)); setTimeout(() => {}, 120000)";
    const run = {
      module: pathToFileURL(resolve('src', 'engine-launch.ts')).href,
      launch: { godotPath: process.execPath, projectPath: scratch, deadlineSeconds: 120, cores: null },
      lock: join(scratch, '0.held'),
      args: ['-e', own],
      directory,
      log: join(directory, 'engine.log'),
    };
    const runner = spawnHidden(
      process.execPath,
      [
        '-e',
        [
          'const run = JSON.parse(process.env.GDH_TEST_RUN);',
          'const { watchedEngine } = await import(run.module);',
          'await watchedEngine({ ...run.launch, running: new Set() }, run.lock, run.args, run.directory, run.log, 60);',
        ].join('\n'),
      ],
      {
        stdio: 'ignore',
        env: { ...process.env, GDH_TEST_RUN: JSON.stringify(run), GDH_TEST_PID_FILE: pidFile },
      },
    );
    const started = Date.now() + 60_000;
    while (!existsSync(pidFile) && Date.now() < started) {
      await delay(100);
    }
    assert.ok(existsSync(pidFile), 'the runner starts its engine');
    await delay(200);
    engine = Number(readFileSync(pidFile, 'utf8'));
    assert.ok(alive(engine), `the engine ${String(engine)} runs while its runner does`);
    runner.kill('SIGKILL');
    await exitOf(runner);
    const gone = Date.now() + 15_000;
    while (alive(engine) && Date.now() < gone) {
      await delay(100);
    }
    assert.ok(!alive(engine), 'and is gone once the runner has been killed');
  } finally {
    if (engine > 0 && alive(engine)) {
      process.kill(engine, 'SIGKILL');
    }
    sweep(scratch);
  }
}

/**
 * An engine's log is read only up to a limit, and an engine printing past it is ended. The reader
 * keeps head and tail, so a stand-in printing without end and a failure while reading both leave
 * the engine gone.
 */
export async function testARunawayEngineLogIsCutAndEnded(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-runaway-'));
  try {
    const small = join(scratch, 'small.log');
    const lines = Array.from({ length: 100 }, (_, index) => `line ${String(index).padStart(3, '0')}`);
    writeFileSync(small, `${lines.join('\n')}\n`);
    assert.equal(readLog(small), `${lines.join('\n')}\n`, 'a log within the limit is read whole');
    const cut = readLog(small, 400);
    const kept = cut.split('\n').filter((line) => line.startsWith('line '));
    assert.deepEqual(
      kept,
      [...lines.slice(0, 11), ...lines.slice(-33)],
      `its first quarter and its last three quarters, cut at whole lines: ${cut}`,
    );
    assert.match(cut, /\[gdharness: 504 bytes of this 900-byte log were not read, since at most 400 are\]/);
    prependTo(small, 'the verdict\n---\n');
    assert.equal(
      readFileSync(small, 'utf8'),
      `the verdict\n---\n${lines.join('\n')}\n`,
      'a verdict goes on top',
    );

    const launch = {
      godotPath: process.execPath,
      projectPath: scratch,
      deadlineSeconds: 120,
      running: new Set<() => void>(),
      cores: null,
    };
    const endless = join(scratch, 'endless');
    mkdirSync(endless);
    const runaway = await watchedEngine(
      launch,
      join(scratch, '0.held'),
      [
        '-e',
        "console.log('pid ' + process.pid); const mib = ('x'.repeat(1023) + '\\n').repeat(1024); setInterval(() => process.stdout.write(mib), 1)",
      ],
      endless,
      join(endless, 'engine.log'),
      60,
    );
    assert.equal(
      runaway.ended,
      `the engine printed more than the ${String(LOG_LIMIT_BYTES / 1024 / 1024)} MiB a log may hold, so it was ended`,
    );
    // Ended by a stop file on Windows, which the helper acts on in its own time.
    const gone = async (pid: number): Promise<boolean> => {
      const until = Date.now() + 15_000;
      while (alive(pid) && Date.now() < until) {
        await delay(100);
      }
      return Number.isInteger(pid) && pid > 0 && !alive(pid);
    };
    const runawayPid = Number(/^pid (\d+)/.exec(readLog(join(endless, 'engine.log')))?.[1]);
    assert.ok(await gone(runawayPid), `and it is gone: pid ${String(runawayPid)}`);

    const silent = join(scratch, 'silent');
    mkdirSync(silent);
    await assert.rejects(
      watchedEngine(
        launch,
        join(scratch, '0.held'),
        ['-e', "console.log('pid ' + process.pid); setInterval(() => {}, 1000)"],
        silent,
        join(silent, 'engine.log'),
        1,
        (printed) => {
          // A loaded machine starts the stand-in after the first second of silence has passed, and
          // the case reads which process to look for from the pid line it prints.
          if (!printed.lines.some((line) => line.startsWith('pid '))) {
            return 60;
          }
          throw new Error('the log could not be read');
        },
      ),
      /the log could not be read/,
    );
    const silentPid = Number(/^pid (\d+)/.exec(readLog(join(silent, 'engine.log')))?.[1]);
    assert.ok(
      await gone(silentPid),
      `a failure reading the log still ends the engine: pid ${String(silentPid)}`,
    );

    // The deadline and the silence counted as the machine is. Held free, each ends at its limit
    // by the clock. Held crowded by others while the engine does nothing, only the clock's bound
    // ends it: eight times the deadline, the floor for a silence, and eight times what a record earned.
    const freeMachine = (): Promise<Sample> =>
      Promise.resolve({ at: nowSeconds(), machine: 0, processors: null });
    const idleEverywhere = new (class extends Map<number, number> {
      override get(): number {
        return 0;
      }
    })();
    const crowdedMachine = (): Promise<Sample> =>
      Promise.resolve({
        at: nowSeconds(),
        machine: nowSeconds() * availableParallelism(),
        processors: idleEverywhere,
      });
    const counted = async (
      name: string,
      sample: () => Promise<Sample>,
      deadlineSeconds: number | null,
      script: string,
      earned?: () => number,
    ): Promise<{ ended: string | null; seconds: number }> => {
      const directory = join(scratch, name);
      mkdirSync(directory);
      const began = Date.now();
      const end = await watchedEngine(
        { ...launch, deadlineSeconds, sample },
        join(scratch, '0.held'),
        ['-e', script],
        directory,
        join(directory, 'engine.log'),
        1,
        earned,
      );
      return { ended: end.ended, seconds: (Date.now() - began) / 1000 };
    };
    const quietly = "console.log('started'); setInterval(() => {}, 1000)";
    const chattily = "setInterval(() => console.log('tick'), 100)";
    const freeQuiet = await counted('free-quiet', freeMachine, null, quietly);
    assert.equal(
      freeQuiet.ended,
      'the engine printed nothing for 1 s, so it was ended',
      JSON.stringify(freeQuiet),
    );
    assert.ok(freeQuiet.seconds < STARVED, JSON.stringify(freeQuiet));
    const freeChatty = await counted('free-chatty', freeMachine, 1, chattily);
    assert.equal(
      freeChatty.ended,
      'the engine ran past the 1 s deadline, so it was ended',
      JSON.stringify(freeChatty),
    );
    assert.ok(freeChatty.seconds < STARVED, JSON.stringify(freeChatty));
    const crowdedQuiet = await counted('crowded-quiet', crowdedMachine, null, quietly);
    assert.match(
      String(crowdedQuiet.ended),
      /^the engine printed nothing for \d+ s on the clock, the machine kept busy by other work, so it was ended$/,
      JSON.stringify(crowdedQuiet),
    );
    assert.ok(crowdedQuiet.seconds < STARVED, JSON.stringify(crowdedQuiet));
    const crowdedEarned = await counted('crowded-earned', crowdedMachine, null, quietly, () => 1);
    assert.match(
      String(crowdedEarned.ended),
      /^the engine printed nothing for \d+ s on the clock, the machine kept busy by other work, so it was ended$/,
      JSON.stringify(crowdedEarned),
    );
    assert.ok(crowdedEarned.seconds >= STARVED, JSON.stringify(crowdedEarned));
    // Two seconds, since the stretches before the hidden desktop's helper names the engine's pid
    // have no processor to read and count by the clock.
    const crowdedChatty = await counted('crowded-chatty', crowdedMachine, 2, chattily);
    assert.match(
      String(crowdedChatty.ended),
      /^the engine ran past the 2 s deadline, 8 times over on the clock \(\d+ s\), the machine kept busy by other work, so it was ended$/,
      JSON.stringify(crowdedChatty),
    );
    assert.ok(crowdedChatty.seconds >= 2 * STARVED, JSON.stringify(crowdedChatty));

    // A sample that lands as the engine exits puts its last stretch far past the deadline by the
    // clock, as an exited engine's unread processor does. One that finished is not ended for it.
    const exiting = join(scratch, 'exiting');
    mkdirSync(exiting);
    let looks = 0;
    const asItExits = async (): Promise<Sample> => {
      looks += 1;
      if (looks > 1) {
        const exitingPid = Number(/^pid (\d+)/.exec(readLog(join(exiting, 'engine.log')))?.[1]);
        const exited = (): boolean => Number.isInteger(exitingPid) && exitingPid > 0 && !alive(exitingPid);
        const until = Date.now() + 15_000;
        while (!exited() && Date.now() < until) {
          await delay(50);
        }
      }
      return { at: nowSeconds() + (looks > 1 ? 1000 : 0), machine: 0, processors: null };
    };
    const finishedWithin = await watchedEngine(
      { ...launch, deadlineSeconds: 100, sample: asItExits },
      join(scratch, '0.held'),
      ['-e', "console.log('pid ' + process.pid); setTimeout(() => console.log('done'), 1500)"],
      exiting,
      join(exiting, 'engine.log'),
      60,
    );
    assert.deepEqual(
      [finishedWithin.ended, finishedWithin.code],
      [null, 0],
      `an engine that exited is not ended for the stretch it exited in: ${JSON.stringify(finishedWithin)}`,
    );
    assert.ok(looks > 1, 'and the sample landed after it had started');
  } finally {
    sweep(scratch);
  }
}

/**
 * An engine that crashes is told by its whole exit code, under Bun too, which hands a Windows parent
 * only the low byte (0xC0000005 reads as 5). The helper writes the whole code beside the run, and a
 * code it did not write leaves the told code standing.
 */
export async function testAnEngineCrashIsToldByItsWholeExitCode(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-whole-exit-'));
  try {
    const written = join(scratch, 'written');
    writeFileSync(written, '3221225477');
    assert.equal(helperExit(written, 5), 0xc0000005, 'the low byte Bun tells is made whole');
    assert.equal(helperExit(written, 0xc0000005), 0xc0000005, 'the whole code Node tells stands');
    assert.equal(helperExit(written, 3), 3, 'a code with another low byte is not the one written');
    assert.equal(helperExit(written, null), null, 'nor is an end without a code');
    assert.equal(helperExit(join(scratch, 'none'), 5), 5, 'a code never written leaves the told one');
    writeFileSync(written, 'not a code');
    assert.equal(helperExit(written, 5), 5, 'and so does a file holding no code');
    if (process.platform !== 'win32') {
      console.log('whole exit code regression: the helper and the cut code are Windows-only');
      return;
    }
    // A stand-in engine that exits as an access violation does, without crashing anything.
    const directory = join(scratch, 'engine');
    mkdirSync(directory);
    const launch = {
      godotPath: join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe'),
      projectPath: scratch,
      deadlineSeconds: 120,
      running: new Set<() => void>(),
      cores: null,
    };
    const end = await watchedEngine(
      launch,
      join(scratch, '1.held'),
      ['/d', '/c', 'exit', '-1073741819'],
      directory,
      join(directory, 'engine.log'),
      60,
    );
    assert.equal(end.ended, null, JSON.stringify(end));
    assert.equal(end.code, 0xc0000005, `the engine's whole code: ${JSON.stringify(end)}`);
  } finally {
    sweep(scratch);
  }
}

/**
 * Every engine and game runs at the priority its parent has, started directly, through a lane,
 * through the desktop helper and through the keeper. Load is held by the engine slots, never by
 * lowering an engine. A stand-in engine prints its own priority.
 */
export async function testAnEngineRunsAtNormalPriority(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-normal-priority-'));
  try {
    // Read after a pause, so a start that changes the engine just after creating it is not missed.
    const own = [
      '-e',
      'setTimeout(() => { console.log("priority " + require("node:os").getPriority()); }, 500)',
    ];
    const below = `priority ${String(getPriority())}`;
    const ran = await runEngine(process.execPath, own);
    assert.equal(ran.failure, null, howItEnded(ran));
    const printed = ran.log
      .everything()
      .map((entry) => entry.text)
      .join('\n');
    assert.match(printed, new RegExp(`^${below}$`, 'm'), `a direct start: ${printed}`);

    if (process.platform === 'win32') {
      assert.equal(await ensureHelperCompiled(), null, 'the helper is compiled');
      const helped = spawnOnDesktop(
        { directory: scratch, endsWithHelper: true, separateErrors: true, scratch },
        process.execPath,
        own,
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let said = '';
      helped.child.stdout?.on('data', (chunk: Buffer) => {
        said += chunk.toString();
      });
      let timer: NodeJS.Timeout | undefined;
      await new Promise<void>((done) => {
        helped.child.once('exit', () => {
          done();
        });
        timer = setTimeout(done, 20_000);
      });
      clearTimeout(timer);
      assert.match(said, new RegExp(`^${below}$`, 'm'), `through the desktop helper: ${said}`);
    }

    const kept = join(scratch, 'keeper.txt');
    const launcher = join(scratch, 'keeper.mjs');
    const gameScript = [
      'setTimeout(() => {',
      `  require('node:fs').writeFileSync(${JSON.stringify(kept)}, 'priority ' + require('node:os').getPriority());`,
      '}, 500);',
      'setTimeout(() => {}, 3000);',
    ].join('\n');
    writeFileSync(
      launcher,
      [
        `import { launchOutsideTheTree } from ${JSON.stringify(pathToFileURL(resolve('build', 'outside.js')).href)};`,
        `await launchOutsideTheTree(${JSON.stringify({ command: process.execPath, args: ['-e', gameScript] })}, process.execPath, ${JSON.stringify(resolve('build', 'keeper.js'))});`,
      ].join('\n'),
    );
    const launched = spawnSyncHidden(process.execPath, [launcher], { encoding: 'utf8', timeout: 90_000 });
    for (let waited = 0; waited < 30_000 && !existsSync(kept); waited += 200) {
      await delay(200);
    }
    assert.ok(existsSync(kept), `the keeper's game ran: ${launched.stdout} ${launched.stderr}`);
    assert.match(readFileSync(kept, 'utf8'), new RegExp(`^${below}$`), "a keeper's game");

    const directory = join(scratch, 'engine');
    mkdirSync(directory);
    const log = join(directory, 'engine.log');
    const launch = {
      godotPath: process.execPath,
      projectPath: scratch,
      deadlineSeconds: 120,
      running: new Set<() => void>(),
      cores: null,
    };
    const end = await watchedEngine(launch, join(scratch, '1.held'), own, directory, log, 60);
    assert.equal(end.ended, null, JSON.stringify(end));
    assert.match(readFileSync(log, 'utf8'), new RegExp(`^${below}$`, 'm'), readFileSync(log, 'utf8'));
  } finally {
    sweep(scratch);
  }
}

const GIB = 1024 ** 3;

/** The readings of each OS, the peak an engine keeps with its suite, the line that names it and the budget's decision. */
export async function testAnEnginesPeakMemoryIsKeptAndABudgetEndsIt(): Promise<void> {
  assert.equal(
    bytesFromStatus('Name:\tx\nRssAnon:\t    2048 kB\nRssFile:\t 9 kB\nVmSwap:\t    1024 kB\n'),
    3072 * 1024,
  );
  assert.equal(bytesFromStatus('RssAnon:\t 2048 kB\n'), 2048 * 1024, 'no swap counts none');
  assert.equal(
    bytesFromStatus('Name:\tkthreadd\nVmSwap:\t 5 kB\n'),
    undefined,
    'a status with no RssAnon is no reading',
  );
  assert.deepEqual(
    [...bytesFromTable('12 8589934592 13,14\r\n\nnot a line\n15 x \n')],
    [[12, 8_589_934_592]],
    'the table answers pid, bytes and children',
  );
  assert.deepEqual([...bytesFromPs('  12  2048\n 13 x\n\n')], [[12, 2048 * 1024]], 'ps answers kilobytes');

  assert.equal(peakSaid([{ index: 1, peak: null }]), null, 'no reading, no line');
  assert.equal(
    peakSaid([
      { index: 1, peak: { bytes: GIB, suite: 'res://a_test.gd' } },
      { index: 2, peak: { bytes: 2.1 * GIB, suite: 'res://world_test.gd' } },
      { index: 3, peak: null },
    ]),
    'Peak memory: 2.10 GB (engine 2, in res://world_test.gd).',
  );
  assert.equal(
    peakSaid([{ index: 1, peak: { bytes: GIB, suite: null } }]),
    'Peak memory: 1.00 GB (engine 1).',
    'an engine reached before any suite names none',
  );

  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-memory-peak-'));
  try {
    writeFileSync(join(scratch, 'project.godot'), 'config_version=5\n');
    const budget = (value: string): number | null =>
      testOptionsOf([scratch, '--memory-budget', value], scratch).memoryBudgetGb;
    assert.equal(testOptionsOf([scratch], scratch).memoryBudgetGb, null, 'no budget by default');
    assert.equal(budget('1.5'), 1.5);
    assert.equal(budget('.01'), 0.01);
    for (const bad of ['0', '-1', 'abc', '1e3', '']) {
      assert.throws(() => budget(bad), EngineUsageError, `${bad} is no budget`);
    }

    const launch = {
      godotPath: process.execPath,
      projectPath: scratch,
      deadlineSeconds: null as number | null,
      running: new Set<() => void>(),
      cores: null,
    };
    const script =
      "console.log('pid ' + process.pid); console.log('Run Test Suite: res://tests/light_test.gd');" +
      " setTimeout(() => console.log('Run Test Suite: res://tests/heavy_test.gd'), 1200); setInterval(() => {}, 1000)";
    const held = async (name: string, withBudget: number | null, deadlineSeconds: number | null) => {
      const directory = join(scratch, name);
      mkdirSync(directory);
      const log = join(directory, 'engine.log');
      const sample = (): Promise<Sample> => {
        const text = existsSync(log) ? readLog(log) : '';
        const pid = Number(/^pid (\d+)/.exec(text)?.[1]);
        return Promise.resolve({
          at: nowSeconds(),
          machine: 0,
          processors: null,
          memory: new Map(Number.isInteger(pid) ? [[pid, text.includes('heavy_test') ? 3 * GIB : GIB]] : []),
        });
      };
      return await watchedEngine(
        { ...launch, deadlineSeconds, memoryBudgetBytes: withBudget, sample },
        join(scratch, '0.held'),
        ['-e', script],
        directory,
        log,
        60,
      );
    };
    const unbudgeted = await held('unbudgeted', null, 4);
    assert.deepEqual(
      unbudgeted.peak,
      { bytes: 3 * GIB, suite: 'res://tests/heavy_test.gd' },
      'the peak is the heaviest reading and the suite it was read in',
    );
    assert.match(
      String(unbudgeted.ended),
      /^the engine ran past the 4 s deadline/,
      'with no budget nothing ends for memory',
    );

    const budgeted = await held('budgeted', 2 * GIB, null);
    assert.equal(
      budgeted.ended,
      'the engine held 3.00 GB of memory, past the --memory-budget of 2.00 GB while running res://tests/heavy_test.gd, in before, so it was ended',
    );
    assert.equal(
      budgeted.silent,
      undefined,
      'and is not an end for silence, so its suites are not dealt again',
    );
    assert.equal(budgeted.peak?.bytes, 3 * GIB);
  } finally {
    sweep(scratch);
  }
}
