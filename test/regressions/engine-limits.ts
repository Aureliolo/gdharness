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
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { alive } from '../../src/alive.js';
import { watchedEngine } from '../../src/engine-launch.js';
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
import { testOptionsOf } from '../../src/suite-options.js';
import { peakSaid } from '../../src/suite-report.js';
import { asObject } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { delay } from '../support/regression/waiting.js';
import { leftInSlots } from '../support/slots.js';
import { sweep } from '../support/sweep.js';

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
    const first = test('tests/ok_test.gd');
    assert.equal(first.status, 0, first.said);
    const timesFile = join(project, '.godot', 'gdharness', 'suite-times.json');

    const underLoad = String.raw`(?: of its own, counted by its processor time while other work kept the machine busy \(\d+ s on the clock\)|, 8 times over on the clock \(\d+ s\), the machine kept busy by other work)?`;
    const silentFor = (seconds: number): string =>
      String.raw`printed nothing for (?:${String(seconds)} s${underLoad}|\d+ s on the clock, the machine kept busy by other work)`;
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
    const faultLines =
      /^--- engine \d+:.*\n((?: {2}\S.*\n)+)/m.exec(hung.said)?.[1]?.trimEnd().split('\n') ?? [];
    assert.ok(faultLines.length > 1, hung.said);
    assert.match(
      hung.said,
      new RegExp(`^Failed: ${String(faultLines.length)} problems, listed above\\.`, 'm'),
      hung.said,
    );
    assert.deepEqual(leftInSlots(slots), [], 'its slot given back too');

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
    const crowdedChatty = await counted('crowded-chatty', crowdedMachine, 2, chattily);
    assert.match(
      String(crowdedChatty.ended),
      /^the engine ran past the 2 s deadline, 8 times over on the clock \(\d+ s\), the machine kept busy by other work, so it was ended$/,
      JSON.stringify(crowdedChatty),
    );
    assert.ok(crowdedChatty.seconds >= 2 * STARVED, JSON.stringify(crowdedChatty));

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

const GIB = 1024 ** 3;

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
