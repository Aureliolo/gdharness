import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { alive } from '../../src/alive.js';
import { engineJobName } from '../../src/desktop.js';
import { watchedEngine } from '../../src/engine-launch.js';
import type { EngineRun } from '../../src/engine-run.js';
import { howItEnded, runEngine } from '../../src/engine-run.js';
import type { Sample } from '../../src/engine-spent.js';
import { nowSeconds } from '../../src/engine-spent.js';
import { runOperation } from '../../src/headless.js';
import { encodedUidCache, mendBeforeStart, shareMends } from '../../src/uid-cache.js';
import { get } from '../support/json.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { answeredWithin, delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export async function testAnOperationThatNeverAnswersIsEnded(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('operation ceiling regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ceiling-'));
  const scripts = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ceiling-script-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Ceiling"\n',
  );
  const script = join(scripts, 'never_answers.gd');
  writeFileSync(
    script,
    'extends SceneTree\n\nvar _left: float = 20.0\n\n\nfunc _init() -> void:\n\tprint("[INFO] walking")\n\n\n' +
      'func _process(delta: float) -> bool:\n\t_left -= delta\n\treturn _left <= 0.0\n',
  );
  try {
    const began = Date.now();
    const outcome = await runOperation(
      {
        godotPath,
        script,
        debug: false,
        ceiling: { ms: 3_000, said: 'three seconds' },
        sample: () => Promise.resolve({ at: nowSeconds(), machine: 0, processors: null }),
      },
      'get_dependencies',
      { resource_path: 'res://project.godot' },
      project,
    );
    const took = Date.now() - began;
    assert.match(
      'message' in outcome ? outcome.message : `answered ${JSON.stringify(outcome)}`,
      /^get_dependencies failed \(.*because it ran past its three seconds\)/,
      JSON.stringify(outcome),
    );
    assert.ok(took < 15_000, `ended at its ceiling, not when it quit by itself: ${String(took)} ms`);
  } finally {
    sweep(project, scripts);
  }
}

export async function testAnEngineCeilingCountsItsOwnTimeOnACrowdedMachine(): Promise<void> {
  class NoneUsed extends Map<number, number> {
    override get(): number {
      return 0;
    }
  }
  const quiet = (): Promise<Sample> => Promise.resolve({ at: nowSeconds(), machine: 0, processors: null });
  const crowdedMachine = (): Promise<Sample> => {
    const at = nowSeconds();
    return Promise.resolve({ at, machine: at * availableParallelism(), processors: new NoneUsed() });
  };
  const timed = async (
    sample: () => Promise<Sample>,
    sleepMs: number,
  ): Promise<{ ran: Awaited<ReturnType<typeof runEngine>>; took: number }> => {
    const began = Date.now();
    const ran = await runEngine(process.execPath, ['-e', `setTimeout(() => {}, ${String(sleepMs)})`], {
      timeout: { ms: 1000, said: 'second' },
      sample,
    });
    return { ran, took: Date.now() - began };
  };
  const onQuiet = await timed(quiet, 6000);
  assert.equal(onQuiet.ran.failure, 'it ran past its second', howItEnded(onQuiet.ran));
  assert.ok(onQuiet.took < 5000, `ended near its second: ${String(onQuiet.took)} ms`);
  const starved = await timed(crowdedMachine, 4000);
  assert.equal(starved.ran.failure, null, `a starved engine runs on to its end: ${howItEnded(starved.ran)}`);
  assert.equal(starved.ran.exitCode, 0, howItEnded(starved.ran));
  const stuck = await timed(crowdedMachine, 60_000);
  assert.match(
    stuck.ran.failure ?? '',
    /^it ran past its second, 8 times over on the clock \(\d+ s\), the machine kept busy by other work$/,
    howItEnded(stuck.ran),
  );
  assert.ok(stuck.took < 20_000, `and one that never ends is ended on the clock: ${String(stuck.took)} ms`);
}

export async function testAnEngineRunSaysHowItEnded(): Promise<void> {
  const node = (script: string, options?: Parameters<typeof runEngine>[2]): Promise<EngineRun> =>
    runEngine(process.execPath, ['-e', script], options);

  const late = await node('setTimeout(() => {}, 20000)', {
    timeout: { ms: 300, said: 'a moment' },
    sample: () => Promise.resolve({ at: nowSeconds(), machine: 0, processors: null }),
  });
  assert.deepEqual(
    [late.exitCode, late.exitSignal, late.failure, howItEnded(late)],
    [null, 'SIGTERM', 'it ran past its a moment', 'ended by SIGTERM, because it ran past its a moment'],
    'a run past its timeout was killed, has no code, and says why',
  );

  const lines = 40000;
  const talkative = await node(
    `for (let i = 0; i < ${lines}; i++) console.log("line " + i + " " + "x".repeat(40)); console.error("ERROR: last words");`,
  );
  assert.deepEqual(
    [talkative.exitCode, talkative.failure],
    [0, null],
    `two mebibytes of output is not a failure: ${howItEnded(talkative)}`,
  );
  assert.equal(talkative.log.all.length, lines + 1, 'and every line reached the log, the last included');
  const bySource = (source: string) => talkative.log.all.filter((entry) => entry.source === source);
  assert.deepEqual(
    bySource('stderr').map((entry) => [entry.severity, entry.text]),
    [['error', 'last words']],
    'stderr is read as the engine writes it',
  );
  assert.equal(
    bySource('stdout').at(-1)?.text,
    `line ${lines - 1} ${'x'.repeat(40)}`,
    'and stdout to its end',
  );

  const three = await node('process.exit(3)');
  assert.deepEqual(
    [three.exitCode, three.exitSignal, three.failure, howItEnded(three)],
    [3, null, null, 'exit code 3'],
    'a code the process exited with is its own',
  );

  // Bun reports only the low byte of a crashing child's status, so the whole one is rendered, not raised.
  const ended = (exitCode: number | null) => howItEnded({ exitCode, exitSignal: null, failure: null });
  assert.deepEqual(
    [
      ended(0xc0000005),
      ended(0xc00000fd),
      ended(0xc0000135),
      ended(0xc0000001),
      ended(0xbfffffff),
      ended(null),
    ],
    [
      'exit code 0xC0000005, a crash on an access violation',
      'exit code 0xC00000FD, a crash on a stack overflow',
      'exit code 0xC0000135, a start that failed on a missing library',
      'exit code 0xC0000001, a Windows error status',
      'exit code 3221225471',
      'exit code unknown',
    ],
    'a Windows exception status is named in hex with what it means, and an ordinary code is left as it is',
  );

  // Node emits no `exit` for a start that failed, so without the deadline the run would wait for good.
  const missing = await Promise.race([
    runEngine(join(tmpdir(), 'gdharness-no-such-engine'), []),
    delay(10_000).then(() => assert.fail('a run that never started should still settle')),
  ]);
  assert.equal(missing.exitCode, null, 'a program that never started has no exit code');
  assert.match(missing.failure ?? '', /^it could not be started: /, String(missing.failure));
}

export async function testAServersBootCheckEngineRunsInANamedJobAndEndsWithItsCut(): Promise<void> {
  const real = resolveGodotPath();
  if (process.platform !== 'win32' || real === null) {
    if (process.env['GDHARNESS_REQUIRE_GODOT'] && real === null) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    return;
  }
  const { openJob } = await import('../support/job-objects.js');
  const { pidsWithCommandLine } = await import('../support/windows.js');
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-boot-job-'));
  const project = join(scratch, 'project');
  try {
    mkdirSync(project);
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="BootJob"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    await withStdioServer(
      async (call) => {
        const cut = call(
          'editor_run',
          { projectPath: project, op: 'check', frames: 1_000_000_000, timeoutMs: 20_000 },
          ENGINE_CALL_TIMEOUT_MS,
        );
        let engine: number | undefined;
        for (let look = 0; engine === undefined && look < 15; look += 1) {
          engine = (await pidsWithCommandLine('Godot', project))[0];
        }
        assert.ok(engine !== undefined, 'the engine is running');
        const job = openJob(engineJobName(engine));
        assert.ok(job !== null, `the job gdharness-engine-${String(engine)} exists while the engine runs`);
        assert.ok(job.holds(engine), 'and holds the engine');
        job.close();
        const checked: unknown = JSON.parse(await cut);
        assert.equal(
          get(checked, 'booted'),
          false,
          `the cut-off boot is not a boot: ${JSON.stringify(checked)}`,
        );
        assert.equal(
          await answeredWithin(() => (alive(engine) ? undefined : true), 30_000),
          true,
          'and the engine is gone once the check is cut off',
        );
      },
      { GODOT_PATH: real },
    );
  } finally {
    sweep(scratch);
  }
}

export async function testAnEnginesEndLetsTheNextStartMendAgain(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-mend-after-'));
  const release = shareMends(project);
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n', '.godot/keep': '', 'engine/user/keep': '' });
    const cache = join(project, '.godot', 'uid_cache.bin');
    const stale = encodedUidCache([[2n, 'res://gone.gd']]);
    const lock = join(project, '0.held');
    writeFileSync(lock, '');
    const afterAStart = (): Buffer => {
      writeFileSync(cache, stale);
      mendBeforeStart(['--path', project], undefined);
      return readFileSync(cache);
    };
    assert.deepEqual(afterAStart(), encodedUidCache([]));
    assert.deepEqual(afterAStart(), stale, 'no engine has ended, so the mend stands');
    const end = await watchedEngine(
      {
        godotPath: process.execPath,
        projectPath: project,
        deadlineSeconds: 60,
        running: new Set(),
        cores: null,
      },
      lock,
      ['-e', 'console.log("ran")'],
      join(project, 'engine'),
      join(project, 'engine', 'engine.log'),
      30,
    );
    assert.equal(end.code, 0, JSON.stringify(end));
    assert.deepEqual(afterAStart(), encodedUidCache([]), 'an engine ended, so the next start mends');
  } finally {
    release();
    sweep(project);
  }
}
