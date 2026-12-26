import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { carryLaneFile, inTurns, writeLaneFile } from '../../src/engine-launch.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { RunLogs } from '../../src/suite-launch.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { laneFileOf } from '../support/regression/run-results.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export function testEachEnginesFolderNamesItsLaneAndPid(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('lane file regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-lanes-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-lane-slots-'));
  try {
    const failing = (name: string): string =>
      `extends GdUnitTestSuite\n\nfunc test_${name}() -> void:\n\tassert_int(1).is_equal(2)\n`;
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\nconfig/name="LaneFiles"\n',
      'tests/a_test.gd': failing('a'),
      'tests/b_test.gd': failing('b'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const times = join(project, 'times.json');
    writeFileSync(
      times,
      JSON.stringify(
        Object.fromEntries(
          ['a', 'b'].map((name) => [
            `res://tests/${name}_test.gd`,
            { seconds: 100, cases: { [`test_${name}`]: 100 }, peak: 1 },
          ]),
        ),
      ),
    );
    spawnSyncHidden(
      process.execPath,
      [
        'build/cli.js',
        'test',
        project,
        '--slots',
        slots,
        '--engines',
        '2',
        '--slot-count',
        '4',
        '--times',
        times,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, GODOT_PATH: godotPath },
        timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      },
    );
    const runs = join(project, '.godot', 'gdharness', 'test-runs');
    const run = readdirSync(runs).toSorted().at(-1) ?? '';
    const engines = readdirSync(join(runs, run)).filter((name) => /^engine-\d+$/.test(name));
    const lanes = engines.map((name) => laneFileOf(join(runs, run, name)));
    assert.equal(engines.length, 2, `two engines ran: ${engines.join(' ')}`);
    assert.deepEqual(
      lanes.map((lane) => lane?.lane ?? -1).toSorted((a, b) => a - b),
      [0, 1],
      `each engine's folder names its own lane: ${JSON.stringify(lanes)}`,
    );
    const pids = lanes.map((lane) => lane?.pid);
    assert.ok(
      pids.every((pid) => typeof pid === 'number' && pid > 0) && pids[0] !== pids[1],
      `and an engine pid of its own: ${JSON.stringify(lanes)}`,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
  }
}

export function testEveryShareAnEngineIsHandedNamesItsLaneAndPid(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('handed share lane regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-handed-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-handed-slots-'));
  try {
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    const failing = (name: string): string =>
      `extends GdUnitTestSuite\n\nfunc test_${name}() -> void:\n\tassert_int(1).is_equal(2)\n`;
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\nconfig/name="HandedShares"\n',
      ...Object.fromEntries(names.map((name) => [`tests/${name}_test.gd`, failing(name)])),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const times = join(project, 'times.json');
    writeFileSync(
      times,
      JSON.stringify(
        Object.fromEntries(
          names.map((name) => [
            `res://tests/${name}_test.gd`,
            { seconds: 100, cases: { [`test_${name}`]: 100 }, peak: 1 },
          ]),
        ),
      ),
    );
    const ran = spawnSyncHidden(
      process.execPath,
      [
        'build/cli.js',
        'test',
        project,
        '--slots',
        slots,
        '--engines',
        '2',
        '--slot-count',
        '1',
        '--times',
        times,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, GODOT_PATH: godotPath },
        timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      },
    );
    const runs = join(project, '.godot', 'gdharness', 'test-runs');
    const run = readdirSync(runs).toSorted().at(-1) ?? '';
    const shares = readdirSync(join(runs, run)).filter((name) => /^engine-\d+$/.test(name));
    const named = shares.map((name) => laneFileOf(join(runs, run, name)));
    assert.ok(shares.length >= 3, `the suites were dealt as shares: ${shares.join(' ')}\n${ran.stdout}`);
    assert.ok(
      named.every((lane) => lane !== null),
      `every share's folder names a lane and an engine: ${JSON.stringify(named)}`,
    );
    const engines = new Set(named.map((lane) => lane.pid));
    assert.ok(
      engines.size < shares.length,
      `an engine ran more than one share: ${JSON.stringify(named)}\n${ran.stdout}`,
    );
    for (const pid of engines) {
      const ofEngine: number[] = named.flatMap((share) => (share.pid === pid ? [share.lane] : []));
      assert.equal(
        new Set(ofEngine).size,
        1,
        `the shares of engine ${String(pid)} name one lane: ${JSON.stringify(named)}`,
      );
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
  }
}

export function testAHandedShareKeepsItsEnginesLane(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-lane-share-'));
  try {
    const first = join(root, 'run', 'engine-0');
    const share = join(root, 'run', 'engine-3');
    mkdirSync(first, { recursive: true });
    mkdirSync(share, { recursive: true });
    writeLaneFile(first, 1, 4242);
    assert.deepEqual(laneFileOf(first), { lane: 1, pid: 4242 }, 'the lane and pid are written');
    assert.equal(existsSync(join(first, 'lane.json.tmp')), false, 'by a rename, leaving no temporary file');
    carryLaneFile(first, share);
    assert.deepEqual(
      laneFileOf(share),
      { lane: 1, pid: 4242 },
      "the share's folder names the same lane and engine",
    );
    writeFileSync(join(share, 'engine.log'), 'x\n');
    new RunLogs(join(root, 'run'), join(root, 'kept')).keepOnly(new Set([join(share, 'engine.log')]));
    assert.deepEqual(
      laneFileOf(join(root, 'kept', 'engine-3')),
      { lane: 1, pid: 4242 },
      'and a log kept beside the main checkout has it too',
    );
    assert.deepEqual(laneFileOf(join(root, 'run', 'engine-3')), { lane: 1, pid: 4242 }, 'and in the run');
    assert.equal(laneFileOf(first), null, 'while a folder whose log was not kept is gone');
  } finally {
    sweep(root);
  }
}

export async function testInTurnsNamesEachItemsLane(): Promise<void> {
  const seen: number[] = [];
  await inTurns([0, 1, 2, 3], 2, async (_item, _index, lane) => {
    seen.push(lane);
    await delay(20);
  });
  assert.deepEqual(
    seen.toSorted((a, b) => a - b),
    [0, 0, 1, 1],
    'two lanes took two items each',
  );
}
