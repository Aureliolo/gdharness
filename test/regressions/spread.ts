import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { errorMessage } from '../../src/errors.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import type { ArmPlayed, EngineLeft } from '../../src/spread-run.js';
import {
  armsPlayed,
  engineFaults,
  progressOf,
  shareFaults,
  shareOf,
  spreadOptionsOf,
} from '../../src/spread-run.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { laneFileOf } from '../support/regression/run-results.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { slotHeldElsewhere } from '../support/regression/test-command-projects.js';
import { sweep } from '../support/sweep.js';

/**
 * `gdharness spread` reads its command line strictly: no empty value for a valued option, and a
 * scene that is a file.
 */
export function testSpreadRefusesAnEmptyValueAndASceneThatIsNoFile(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-spread-options-'));
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n', 'bench.tscn': '', 'benches/x.tscn': '' });
    const refused = (...args: string[]): string => {
      try {
        spreadOptionsOf([project, ...args], project);
      } catch (error) {
        return errorMessage(error);
      }
      return 'accepted';
    };
    assert.equal(spreadOptionsOf([project, 'bench.tscn'], project).scene, 'res://bench.tscn');
    for (const flag of ['--slots', '--workers', '--slot-count', '--silence']) {
      assert.equal(refused('bench.tscn', flag, ''), `${flag} needs a value.`, `an empty ${flag}`);
    }
    assert.equal(refused(), 'gdharness spread needs the scene of the bench to play.');
    assert.equal(
      refused('bench.tscn', 'benches/x.tscn'),
      'gdharness spread plays one scene, and was given 2: bench.tscn, benches/x.tscn.',
    );
    assert.equal(
      refused('bench.tscn', '--nope'),
      'Unknown option --nope for gdharness spread. Run gdharness help.',
    );
    assert.equal(refused('bench.tscn', '--workers'), '--workers needs a value.');
    assert.equal(
      refused('bench.tscn', '--', '--gdh-share=1'),
      "--gdh-share=1 is gdharness spread's own to hand each engine, so it cannot be given.",
    );
    assert.match(refused('benches'), /^Nothing at res:\/\/benches /, 'a folder is no scene');
    assert.match(refused(''), /^Nothing at /, 'and an empty name is none');
  } finally {
    sweep(project);
  }
}

/**
 * A spread run says how each engine ended and how far each worker has got.
 *
 * An engine that ended by a signal has no exit code and is a fault, as is one that exits non-zero
 * or that gdharness ended itself. A worker with no log, or none that printed progress, has played no
 * arm yet, and one that did is named by its last progress line.
 */
export function testASpreadRunNamesHowEachEngineEndedAndHowFarEachWorkerIs(): void {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-spread-ended-'));
  try {
    const log = join(scratch, 'engine.log');
    const engine = (code: number | null, ended: string | null = null): EngineLeft => ({
      name: 'worker 1',
      log,
      end: { code, signal: null, ended },
      seconds: 1,
    });
    assert.deepEqual(engineFaults(engine(0), null), [], 'a clean exit with no log is no fault');
    assert.deepEqual(engineFaults(engine(null), null), ['worker 1: the engine exited without an exit code']);
    assert.deepEqual(engineFaults(engine(3), null), ['worker 1: the engine exited 3']);
    assert.deepEqual(engineFaults(engine(0, 'it was stopped after 5 s'), null), [
      'worker 1: it was stopped after 5 s',
    ]);
    assert.deepEqual(engineFaults(engine(-1073741819), null), [
      'worker 1: the engine exited 0xC0000005 (STATUS_ACCESS_VIOLATION)',
    ]);

    const first = join(scratch, 'one.log');
    const second = join(scratch, 'two.log');
    writeFileSync(first, 'gdharness share: fast 2 of 10 runs\nnoise\ngdharness share: slow 7 of 10 runs\n');
    assert.equal(
      progressOf([first, second, join(scratch, 'none.log')]),
      'still playing: worker 0 at slow 7 of 10, worker 1 has played no arm yet, worker 2 has played no arm yet',
    );
    writeFileSync(second, 'nothing printed yet\n');
    assert.equal(
      progressOf([second]),
      'still playing: worker 0 has played no arm yet',
      'a log with no progress line is no progress',
    );
  } finally {
    sweep(scratch);
  }
}

/**
 * `gdharness spread` against the same bench played on its own: the same table to the last digit,
 * floats included, from three workers and a gathering engine, none of which announces itself as
 * the game. Then each way a fan-out can half work, each refused before or after the gathering with
 * the fault named: a worker that played no arm, one that went another way through the arms, one
 * that printed an error, a gathering run that skipped an arm, and an outcome that is an object.
 */
export async function testASpreadBenchGathersTheTableItPlaysAlone(): Promise<void> {
  // The share each worker plays and the faults read from what they say they played, without an engine.
  assert.deepEqual(
    [0, 1, 2].map((index) => shareOf(10, index, 3)),
    [4, 3, 3],
    'every third run from the worker index, the first worker taking the remainder',
  );
  assert.deepEqual(
    [0, 1, 2, 3].map((index) => shareOf(2, index, 4)),
    [1, 1, 0, 0],
    'workers past the last run play none of it',
  );
  const arms = (index: number, workers: number): ArmPlayed[] => [
    { arm: 'a', runs: 10, played: shareOf(10, index, workers) },
    { arm: 'b', runs: 7, played: shareOf(7, index, workers) },
  ];
  assert.deepEqual(shareFaults([arms(0, 2), arms(1, 2)]), [], 'two workers each playing their own share');
  assert.deepEqual(
    shareFaults([arms(0, 2), [{ arm: 'a', runs: 10, played: 4 }, ...arms(1, 2).slice(1)]]),
    ["worker 1 played 4 of a's 10 runs, and its share is 5"],
    'a worker that played one run fewer than its share',
  );
  assert.deepEqual(
    shareFaults([arms(0, 2), []]),
    ['worker 1 played no arm: the scene never asked GdhShare.outcomes for one, or quit before it did'],
    'a worker that played nothing',
  );
  assert.deepEqual(
    shareFaults([arms(0, 2), arms(1, 2).slice(0, 1)]),
    [
      'worker 1 played a (10 runs), and worker 0 played a (10 runs), b (7 runs): which arms a bench plays must depend on its command line alone',
    ],
    'a worker that went another way through the arms',
  );
  assert.deepEqual(
    shareFaults([arms(0, 2), null]),
    ['worker 1 left a line about its arms that cannot be read'],
    'a line that does not read',
  );
  assert.deepEqual(
    armsPlayed('{"arm":"a","runs":10,"played":4}\n\n{"arm":"b c","runs":7,"played":3}\n'),
    [
      { arm: 'a', runs: 10, played: 4 },
      { arm: 'b c', runs: 7, played: 3 },
    ],
    'one arm a line, blank lines passed over',
  );
  assert.equal(armsPlayed('{"arm":"a","runs":"10","played":4}'), null, 'a count that is not a number');

  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names nothing usable.');
    }
    console.log('spread regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-spread-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-spread-slots-'));
  const spreadRuntime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-spread-runtime-'));
  try {
    writeTree(project, {
      'project.godot':
        '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Spread"\n',
      'bench/bench.tscn':
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://bench/bench.gd" id="1"]\n\n[node name="Bench" type="Node"]\nscript = ExtResource("1")\n',
      'bench/bench.gd': [
        'extends Node',
        '',
        '',
        'func _ready() -> void:',
        '\tvar mode: String = ""',
        '\tvar me: int = -1',
        '\tfor given: String in OS.get_cmdline_user_args():',
        '\t\tif given.begins_with("--break="):',
        '\t\t\tmode = given.trim_prefix("--break=")',
        '\t\telif given.begins_with("--gdh-share="):',
        '\t\t\tme = given.trim_prefix("--gdh-share=").get_slice("/", 0).to_int()',
        '\tif mode == "none" and me == 1:',
        '\t\tget_tree().quit()',
        '\t\treturn',
        '\tvar a: Array = GdhShare.outcomes("a", 10, func(run: int) -> Dictionary: return {"won": run % 3, "most_x": run})',
        '\tvar b: Array = []',
        '\tif not (mode == "skip" and GdhShare.gathering()):',
        '\t\tvar second: String = "c" if mode == "other" and me == 1 else "b"',
        '\t\tb = GdhShare.outcomes(second, 7, func(run: int) -> Variant: return _played(run, mode))',
        '\tif mode == "error" and me == 2:',
        '\t\tpush_error("worker two broke")',
        '\tif not GdhShare.working():',
        '\t\tprint("a=", var_to_str(a).replace("\\n", ""))',
        '\t\tprint("b=", var_to_str(b).replace("\\n", ""))',
        '\t\tprint("added=", GdhShare.added(a, ["most_x"]))',
        '\tget_tree().quit()',
        '',
        '',
        'func _played(run: int, mode: String) -> Variant:',
        '\tif mode == "object" and run == 4:',
        '\t\treturn RefCounted.new()',
        '\treturn sqrt(float(run)) / 7.0',
        '',
      ].join('\n'),
    });
    const env = { ...process.env, GODOT_PATH: godotPath, GDHARNESS_RUNTIME_DIR: spreadRuntime };
    const cli = (...args: string[]): { said: string; status: number | null } => {
      const ran = spawnSyncHidden(process.execPath, [resolve('build', 'cli.js'), ...args], {
        encoding: 'utf8',
        env,
        timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      });
      return { said: `${ran.stdout}${ran.stderr}`, status: ran.status };
    };
    const setUp = cli('setup', project, '--no-connect', '--no-skill', '--yes');
    assert.equal(setUp.status, 0, setUp.said);
    assert.match(
      readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8'),
      /"class": &"GdhShare"/,
      `the rebuilt class list names GdhShare, from the tests addon: ${setUp.said}`,
    );
    const alone = spawnSyncHidden(
      godotPath,
      ['--headless', '--audio-driver', 'Dummy', '--path', project, 'res://bench/bench.tscn'],
      { encoding: 'utf8', env, timeout: ENGINE_CALL_TIMEOUT_MS },
    );
    const aloneSaid = `${alone.stdout}${alone.stderr}`;
    assert.equal(alone.status, 0, aloneSaid);
    assert.match(
      aloneSaid,
      /\[gdharness\] runtime listening on/,
      `the runtime is up in this project: ${aloneSaid}`,
    );
    const table = (said: string): string[] =>
      said.split(/\r?\n/).filter((line) => /^(a|b|added)=/.test(line));
    assert.deepEqual(
      table(aloneSaid).map((line) => line.split('=')[0]),
      ['a', 'b', 'added'],
      `the bench prints its table alone: ${aloneSaid}`,
    );
    assert.match(aloneSaid, /^added=\{ "won": 9, "most_x": 9 \}$/m, aloneSaid);
    rmSync(spreadRuntime, { recursive: true, force: true });
    mkdirSync(spreadRuntime);

    const spread = cli('spread', project, 'bench/bench.tscn', '--workers', '3', '--slots', slots);
    assert.equal(spread.status, 0, spread.said);
    assert.deepEqual(
      table(spread.said),
      table(aloneSaid),
      `the same table to the last digit: ${spread.said}`,
    );
    assert.match(spread.said, /^\[spread\] 3 of 3 workers done, worker \d in \d+\.\d s$/m, spread.said);

    // Held up by a slot someone else holds, a spread says so once for all its workers, and says
    // nothing while they queue behind each other in the one slot.
    const holder = await slotHeldElsewhere(join(slots, '0.held'), 8000);
    const queued = cli(
      'spread',
      project,
      'bench/bench.tscn',
      '--workers',
      '3',
      '--slots',
      slots,
      '--slot-count',
      '1',
    );
    holder.kill();
    assert.equal(queued.status, 0, queued.said);
    assert.deepEqual(
      queued.said.split(/\r?\n/).filter((line) => line.includes('for an engine')).length,
      1,
      queued.said,
    );
    assert.match(
      queued.said,
      /^\[spread\] Waiting [2-4] s so far for an engine: the one engine slot on this machine \(.+\) is in use, and the engine starts when it is given back\.$/m,
      queued.said,
    );
    assert.deepEqual(table(queued.said), table(aloneSaid), queued.said);
    assert.match(
      spread.said,
      /^Spread: 17 runs in 2 arms over 3 workers, \d+\.\d s\. The longest worker took \d+\.\d s\.$/m,
      spread.said,
    );
    assert.doesNotMatch(
      spread.said,
      /runtime listening/,
      `the gathering engine serves nothing: ${spread.said}`,
    );
    assert.deepEqual(readdirSync(spreadRuntime), [], 'no engine of the spread announced itself as the game');
    assert.deepEqual(
      readdirSync(join(project, '.godot', 'gdharness', 'spread-runs')),
      [],
      'a run that passed leaves nothing behind',
    );

    const broken = (mode: string): string => {
      const ran = cli(
        'spread',
        project,
        'res://bench/bench.tscn',
        '--workers',
        '3',
        '--slots',
        slots,
        '--',
        `--break=${mode}`,
      );
      assert.equal(ran.status, 1, `${mode}: ${ran.said}`);
      return ran.said;
    };
    const none = broken('none');
    // Each worker's folder names the lane it ran in and its engine's pid.
    const kept = join(project, '.godot', 'gdharness', 'spread-runs');
    const workers = readdirSync(kept).flatMap((run) =>
      readdirSync(join(kept, run))
        .filter((name) => name.startsWith('worker-'))
        .map((name) => laneFileOf(join(kept, run, name))),
    );
    assert.deepEqual(
      workers.map((worker) => worker?.lane ?? -1).toSorted((a, b) => a - b),
      [0, 1, 2],
      `three workers ran in three lanes: ${JSON.stringify(workers)}`,
    );
    assert.equal(
      new Set(workers.map((worker) => worker?.pid)).size,
      3,
      `each with an engine pid of its own: ${JSON.stringify(workers)}`,
    );
    assert.match(
      none,
      /^Failed, so nothing was gathered:\n {2}worker 1 played no arm: the scene never asked GdhShare\.outcomes for one, or quit before it did$/m,
      none,
    );
    assert.doesNotMatch(none, /^a=/m, `no table from a half-played run: ${none}`);
    const other = broken('other');
    assert.match(
      other,
      /^ {2}worker 1 played a \(10 runs\), c \(7 runs\), and worker 0 played a \(10 runs\), b \(7 runs\): which arms a bench plays must depend on its command line alone$/m,
      other,
    );
    const error = broken('error');
    assert.match(error, /^ {2}worker-2: it printed an engine error, the first "worker two broke"$/m, error);
    assert.match(
      error,
      /^Every engine's output is kept under .+spread-runs.+ until 5 later runs have failed\.$/m,
      error,
    );
    const workerLog = /^what worker-0 printed: (.+)$/m.exec(error)?.[1] ?? '';
    const workerSaid = readFileSync(workerLog.trim(), 'utf8');
    assert.match(
      workerSaid,
      /^gdharness share: b 3 of 3 runs$/m,
      `the worker played its share of b: ${workerSaid}`,
    );
    assert.doesNotMatch(workerSaid, /runtime listening/, `a worker serves nothing: ${workerSaid}`);
    const skip = broken('skip');
    assert.match(skip, /^a=/m, `the gathering run printed its table: ${skip}`);
    assert.match(
      skip,
      /^Failed, so the table above is not to be trusted:\n {2}the gathering run never asked for b, which the workers played: it went another way through the arms than they did$/m,
      skip,
    );
    const object = broken('object');
    assert.match(
      object,
      /worker-1: it printed an engine error, the first "GdhShare: run 4 of b answered an object, which cannot be handed from one engine to another"/,
      object,
    );

    const ours = cli('spread', project, 'bench/bench.tscn', '--', '--gdh-share=0/1');
    assert.equal(ours.status, 2, ours.said);
    assert.match(
      ours.said,
      /--gdh-share=0\/1 is gdharness spread's own to hand each engine, so it cannot be given\./,
      ours.said,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
    rmSync(spreadRuntime, { recursive: true, force: true });
  }
}
