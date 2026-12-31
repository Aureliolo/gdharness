import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { frameFunctionsFor, queuedMessagesOf } from '../../src/profile-capture.js';
import { asArray, asNumber, assertHolds, get, holds } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAProfiledRunNamesWhereItsTimeWent(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('profiled run regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-profiled-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-profiled-rt-'));
  try {
    writeTheProfiledProject(project);
    const server = new ServerProcess({
      env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    });
    try {
      await server.initialize('regression-test');
      const runs = profiledRunsOn(server, project);
      await checksTheWholeProfile(runs);
      await checksTheBurstProfile(runs);
      await checksProfilesWithoutTheEnginesTotals(runs);
      await checksSummedFrames(runs);
      await checksShedAndFannedProfiles(runs);
      await checksAStoppedRunsProfile(runs);
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(runtimeDir);
  }
}

function profiledSettings(addon: boolean): string {
  return (
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Profiled"\n\n[threading]\n\nworker_pool/max_threads=4\n' +
    (addon ? '\n[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n' : '')
  );
}

function writeTheProfiledProject(project: string): void {
  const settings = profiledSettings;
  const scene = (name: string, script: string): void => {
    writeFileSync(
      join(project, 'harness', `${name}.tscn`),
      `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://harness/${script}" id="1"]\n\n[node name="Run" type="Node"]\nscript = ExtResource("1")\n`,
    );
  };
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  writeFileSync(join(project, 'project.godot'), settings(true));
  mkdirSync(join(project, 'harness'));
  writeFileSync(
    join(project, 'harness', 'work.gd'),
    [
      'class_name Work',
      'extends "res://harness/league.gd"',
      '',
      '',
      'static func square(n: int) -> int:',
      '\treturn n * n',
      '',
      '',
      'func busy(rounds: int) -> int:',
      '\tvar sum := 0',
      '\tfor i in rounds:',
      '\t\tsum += Work.square(i)',
      '\treturn sum + ranked(range(50)).front()',
      '',
      '',
      'func _ready() -> void:',
      '\tprint(busy(200000), bout(100000))',
      '\t# ranked(this comment is not a call)',
      '\tprint(ranked([3, 1, 2]), "ranked(nor this string)")',
      '\tget_tree().quit()',
      '',
      '',
      'func ranked(values: Array) -> Array:',
      '\tvar by_size := func larger(a: int, b: int) -> bool: return a > b',
      '\tvalues.sort_custom(by_size)',
      '\tvalues.sort_custom(func(a: int, b: int) -> bool: return a < b)',
      '\treturn values',
      '',
      '',
      'func bout(rounds: int) -> int:',
      '\treturn super(rounds) + 1',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'harness', 'league.gd'),
    [
      'class_name League',
      'extends Node',
      '',
      '',
      'func bout(rounds: int) -> int:',
      '\tvar sum := 0',
      '\tfor i in rounds:',
      '\t\tsum += i % 7',
      '\treturn sum',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'harness', 'frames.gd'),
    [
      'extends Node',
      '',
      'var frames := 0',
      '',
      '',
      'func _ready() -> void:',
      '\tEngine.max_fps = 15',
      '',
      '',
      'func each_frame() -> void:',
      '\tframes += 1',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\teach_frame()',
      '\tif frames == 30:',
      '\t\tget_tree().quit()',
      '',
    ].join('\n'),
  );
  scene('once', 'work.gd');
  scene('frames', 'frames.gd');
  writeFileSync(
    join(project, 'harness', 'shed.gd'),
    [
      'extends Node',
      '',
      'var frames := 0',
      '',
      '',
      'func each_frame() -> void:',
      '\tframes += 1',
      '',
      '',
      'func _ready() -> void:',
      '\tget_node("/root/GdharnessRuntime").queue_free()',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\teach_frame()',
      '\tif frames == 30:',
      '\t\tget_tree().quit()',
      '',
    ].join('\n'),
  );
  scene('shed', 'shed.gd');
  const many = 2500;
  writeFileSync(
    join(project, 'harness', 'burst.gd'),
    [
      'extends Node',
      '',
      ...Array.from({ length: many }, (_, i) => `func f${i}() -> int:\n\treturn ${i}\n`),
      'func _ready() -> void:',
      '\tvar sum := 0',
      ...Array.from({ length: many }, (_, i) => `\tsum += f${i}()`),
      '\tprint(sum)',
      '',
      '',
      'var frames := 0',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\tframes += 1',
      '\tif frames == 5:',
      '\t\tget_tree().quit()',
      '',
    ].join('\n'),
  );
  scene('burst', 'burst.gd');
  writeFileSync(
    join(project, 'harness', 'kept.gd'),
    [
      'extends Node',
      '',
      'var _pace := 3',
      'var pace: int:',
      '\tget:',
      '\t\treturn _pace * 2',
      'var frames := 0',
      '',
      '',
      'func each_frame() -> int:',
      '\tframes += 1',
      '\treturn pace',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\teach_frame()',
      '',
    ].join('\n'),
  );
  scene('kept', 'kept.gd');
  // High priority: threading/worker_pool/low_priority_thread_ratio (0.3) gives low-priority tasks
  // one thread on a four-core runner, which ran the eight in turn.
  writeFileSync(
    join(project, 'harness', 'fanned.gd'),
    [
      'extends Node',
      '',
      'var frames := 0',
      '',
      '',
      'func spin(_index: int) -> void:',
      '\tvar sum := 0',
      '\tfor i in 5000000:',
      '\t\tsum += i % 7',
      '\tif sum < 0:',
      '\t\tprint(sum)',
      '',
      '',
      'func fan_out() -> void:',
      '\tWorkerThreadPool.wait_for_group_task_completion(WorkerThreadPool.add_group_task(spin, 8, -1, true))',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\tframes += 1',
      '\tif frames == 3:',
      '\t\tfan_out()',
      '\tif frames == 5:',
      '\t\tget_tree().quit()',
      '',
    ].join('\n'),
  );
  scene('fanned', 'fanned.gd');
}

interface ProfiledRuns {
  server: ServerProcess;
  project: string;
  started: unknown;
  call: (args: Record<string, unknown>) => Promise<string>;
  profiledRun: (sceneName: string, profile: boolean, asked?: Record<string, unknown>) => Promise<unknown>;
}

function profiledRunsOn(server: ServerProcess, project: string): ProfiledRuns {
  const call = async (args: Record<string, unknown>): Promise<string> =>
    textOf(
      await server.request('tools/call', { name: 'editor_run', arguments: args }, ENGINE_CALL_TIMEOUT_MS),
    ) ?? '';
  const runs: ProfiledRuns = {
    server,
    project,
    started: null,
    call,
    profiledRun: async (sceneName, profile, asked = {}) => {
      const answer = await call({
        op: 'start',
        projectPath: project,
        scene: `harness/${sceneName}.tscn`,
        headless: true,
        profile,
        runtimeWaitMs: 0,
      });
      assertHolds(answer, { started: true });
      runs.started = JSON.parse(answer) as unknown;
      const waited = await call({ op: 'wait', timeoutMs: 60_000 });
      assertHolds(waited, { running: false }, `the run ended: ${waited}`);
      const answered = await call({ op: 'profile', limit: 10, ...asked });
      return answered.trimStart().startsWith('{') ? (JSON.parse(answered) as unknown) : answered;
    },
  };
  return runs;
}

async function checksTheWholeProfile(runs: ProfiledRuns): Promise<void> {
  const { server, profiledRun } = runs;
  const beside = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-profiled-beside-'));
  writeFileSync(join(beside, 'o.gd'), 'extends Node\n\n\nfunc other() -> void:\n\tranked([])\n');
  symlinkSync(beside, join(runs.project, 'shared'), 'junction');
  let whole: unknown;
  try {
    whole = await profiledRun('once', true, { callersOf: 'ranked', limit: 100 });
  } finally {
    rmSync(join(runs.project, 'shared'), { recursive: true, force: true });
    sweep(beside);
  }
  const wholeShown = JSON.stringify(whole);
  assert.equal(
    get(runs.started, 'profile', 'on'),
    true,
    `the start says the profiler is on: ${JSON.stringify(runs.started)}`,
  );
  assert.match(
    String(get(runs.started, 'profile', 'totals')),
    /the process that keeps the run.*replace the sum when the game quits\.$/,
    JSON.stringify(runs.started),
  );
  assert.equal(get(whole, 'through'), 'gdharness', wholeShown);
  assert.equal(get(whole, 'connected'), true, wholeShown);
  assert.equal(get(whole, 'complete'), true, `the runtime addon sent the engine's totals: ${wholeShown}`);
  assert.match(
    String(get(whole, 'note')),
    /^One function calls through super, marked selfIncludesSuper/,
    wholeShown,
  );
  const rows = asArray(get(whole, 'functions'));
  const row = (name: string): unknown => rows.find((one) => get(one, 'function') === name);
  assert.deepEqual(
    [get(row('Work.square'), 'script'), get(row('Work.square'), 'line'), get(row('Work.square'), 'calls')],
    ['res://harness/work.gd', 6, 200000],
    `square, at the line its body starts, called once per round: ${wholeShown}`,
  );
  assert.deepEqual(
    [get(row('Work.busy'), 'line'), get(row('Work.busy'), 'calls')],
    [10, 1],
    `busy, called once from _ready: ${wholeShown}`,
  );
  const selves = rows.map((one) => Number(get(one, 'selfMs')));
  assert.deepEqual(
    selves,
    [...selves].toSorted((a, b) => b - a),
    `sorted by self time: ${wholeShown}`,
  );
  assert.ok(Number(get(whole, 'scriptMs')) > 0, wholeShown);
  assert.ok(Number(get(whole, 'perCallOverheadUs')) > 0, `the profiler's cost a call: ${wholeShown}`);
  assert.deepEqual(
    rows
      .map((one) => String(get(one, 'function')))
      .filter((name) => name === '_profiler_probe' || name === '_calibrate_the_profiler'),
    [],
    wholeShown,
  );
  const printed =
    textOf(
      await server.request('tools/call', { name: 'editor_output', arguments: {} }, ENGINE_CALL_TIMEOUT_MS),
    ) ?? '';
  assert.match(printed, /\[gdharness\] runtime listening/, printed);
  assert.doesNotMatch(printed, /did not confirm the profiler's totals/, printed);

  const lambdas = rows
    .filter((one) => String(get(one, 'function')).includes('lambda'))
    .map((one) => [get(one, 'line'), get(one, 'within'), Number(get(one, 'calls')) > 50]);
  assert.deepEqual(
    lambdas.toSorted((a, b) => Number(a[0]) - Number(b[0])),
    [
      [24, 'ranked', true],
      [26, 'ranked', true],
    ],
    `the two comparison lambdas, both in ranked: ${wholeShown}`,
  );
  assert.equal(
    get(row('Work.busy'), 'within'),
    undefined,
    `a named function needs no placing: ${wholeShown}`,
  );
  assert.deepEqual(
    [
      get(row('Work.bout'), 'line'),
      get(row('Work.bout'), 'selfIncludesSuper'),
      get(row('League.bout'), 'calls'),
      get(row('League.bout'), 'selfIncludesSuper'),
    ],
    [31, true, 1, undefined],
    `Work.bout calls super, League.bout does not: ${wholeShown}`,
  );

  const sites = asArray(get(whole, 'callers', 'sites')).map((one) => [
    get(one, 'script'),
    get(one, 'line'),
    get(one, 'within'),
    get(one, 'called'),
    get(one, 'withinCalls'),
  ]);
  assert.deepEqual(
    sites.toSorted((a, b) => Number(a[1]) - Number(b[1])),
    [
      ['res://harness/work.gd', 13, 'busy', true, 1],
      ['res://harness/work.gd', 19, '_ready', true, 1],
    ],
    `ranked is called from busy and from _ready: ${wholeShown}`,
  );
  assert.deepEqual(
    asArray(get(whole, 'callers', 'rows')).map((one) => [get(one, 'function'), get(one, 'calls')]),
    [['Work.ranked', 2]],
    `beside the function's own row: ${wholeShown}`,
  );
  assert.match(String(get(whole, 'callers', 'note')), /^Found by name in the project's scripts/, wholeShown);
}

async function checksTheBurstProfile({ profiledRun }: ProfiledRuns): Promise<void> {
  const burst = await profiledRun('burst', true, { limit: 5000 });
  const burstShown = JSON.stringify(burst).slice(0, 2000);
  const burstRows = asArray(get(burst, 'functions'));
  assert.deepEqual(
    burstRows
      .filter((one) => String(get(one, 'function')).startsWith('#'))
      .map((one) => get(one, 'function')),
    [],
    `no function is left as a bare number: ${burstShown}`,
  );
  const most = frameFunctionsFor(queuedMessagesOf(null));
  const unrunSaid =
    /(?:^|\. )(One|\d+) of the 1536 (?:is a function|are functions) counted as never called/.exec(
      String(get(burst, 'note')),
    )?.[1];
  const unrun = unrunSaid === undefined ? 0 : unrunSaid === 'One' ? 1 : Number(unrunSaid);
  const methodsSaid =
    /(?:^|\. )(One|\d+) of the 1536 (?:is an engine method|are engine methods) the scripts called/.exec(
      String(get(burst, 'note')),
    )?.[1];
  const methodPlaces = methodsSaid === undefined ? 0 : methodsSaid === 'One' ? 1 : Number(methodsSaid);
  const placed = burstRows.length + asNumber(get(burst, 'runtimeAddonFunctions')) + unrun + methodPlaces;
  assert.ok(
    burstRows.length > 0 && placed >= most - 2 && placed <= most,
    `the totals' ${String(most)} places are all accounted for: ${burstRows.length} rows, ${String(get(burst, 'runtimeAddonFunctions'))} addon functions, ${String(unrun)} never called, ${String(methodPlaces)} engine methods; note: ${String(get(burst, 'note'))}, ${burstShown}`,
  );
  assert.match(
    String(get(burst, 'note')),
    /(?:^|\. )The engine's totals carried the most functions the profiler asks for, 1536,/,
    `the note: ${String(get(burst, 'note'))}`,
  );
}

async function checksProfilesWithoutTheEnginesTotals(runs: ProfiledRuns): Promise<void> {
  const { project, profiledRun } = runs;
  const unprofiled = await profiledRun('once', false);
  assert.match(String(unprofiled), /started without profile: true/, String(unprofiled));
  assert.equal(
    get(runs.started, 'profile'),
    undefined,
    `nor does its start say otherwise: ${JSON.stringify(runs.started)}`,
  );

  writeFileSync(join(project, 'project.godot'), profiledSettings(false));
  const lost = await profiledRun('once', true);
  const lostShown = JSON.stringify(lost);
  assert.equal(get(lost, 'connected'), true, lostShown);
  assert.equal(get(lost, 'complete'), false, lostShown);
  assert.match(
    String(get(lost, 'note')),
    Number(get(lost, 'frames')) === 0
      ? /ended before a frame of the profile reached this server/
      : /^These are the one frame that arrived, summed, without the engine's own totals/,
    lostShown,
  );
  assert.match(String(get(lost, 'note')), /no gdharness runtime addon/, lostShown);
  if (Number(get(lost, 'frames')) === 1) {
    const lostRows = asArray(get(lost, 'functions'));
    const lostRow = (name: string): unknown => lostRows.find((one) => get(one, 'function') === name);
    assert.deepEqual(
      [get(lostRow('Work.busy'), 'calls'), get(lostRow('Work.square'), 'calls')],
      [1, 200000],
      lostShown,
    );
  }
}

async function checksSummedFrames({ profiledRun }: ProfiledRuns): Promise<void> {
  const summed = await profiledRun('frames', true);
  const summedShown = JSON.stringify(summed);
  assert.equal(get(summed, 'complete'), false, summedShown);
  assert.match(
    String(get(summed, 'note')),
    /frames that arrived, summed, without the engine's own totals/,
    summedShown,
  );
  const frames = asNumber(get(summed, 'frames'));
  const firstFrame = asNumber(get(summed, 'firstFrame'));
  const lastFrame = asNumber(get(summed, 'lastFrame'));
  assert.ok(frames >= 1 && firstFrame >= 0 && lastFrame <= 29, `the scene's frames, 0 to 29: ${summedShown}`);
  assert.equal(lastFrame - firstFrame + 1, frames, `an unbroken run of them: ${summedShown}`);
  const perFrame = asArray(get(summed, 'functions')).find((one) => get(one, 'function') === 'each_frame');
  assert.equal(get(perFrame, 'calls'), frames, `called once a frame: ${summedShown}`);
  if (firstFrame > 0) {
    assert.match(
      String(get(summed, 'note')),
      new RegExp(`The profiler came on at the game's frame ${firstFrame},`),
      summedShown,
    );
  }
}

async function checksShedAndFannedProfiles({ project, profiledRun }: ProfiledRuns): Promise<void> {
  writeFileSync(join(project, 'project.godot'), profiledSettings(true));
  const shed = await profiledRun('shed', true, { limit: 100 });
  const shedShown = JSON.stringify(shed);
  const shedEach = asArray(get(shed, 'functions')).find((one) => get(one, 'function') === 'each_frame');
  assert.ok(Number(get(shedEach, 'calls')) >= 25, `the frames after the runtime went: ${shedShown}`);

  const fanned = await profiledRun('fanned', true, { limit: 100 });
  const fannedShown = JSON.stringify(fanned);
  const spin = asArray(get(fanned, 'functions')).find((one) => get(one, 'function') === 'spin');
  assert.equal(get(spin, 'calls'), 8, fannedShown);
  const fanOut = asArray(get(fanned, 'functions')).find((one) => get(one, 'function') === 'fan_out');
  assert.ok(
    Number(get(spin, 'selfMs')) > 1.5 * Number(get(fanOut, 'selfMs')),
    `the tasks ran on several workers at once: ${fannedShown}`,
  );
  assert.ok(
    Number(get(fanned, 'scriptMs')) > Number(get(fanned, 'coveredMs')),
    `the threads' time summed is more than the time covered: ${fannedShown}`,
  );
  assert.match(
    String(get(fanned, 'note')),
    /scriptMs, [\d.]+ms, is more than the \d+ms the profile covers\. One thread cannot spend more time than passes, so that is functions running on several threads at once/,
    fannedShown,
  );
}

async function checksAStoppedRunsProfile({ project, call }: ProfiledRuns): Promise<void> {
  const kept = await call({
    op: 'start',
    projectPath: project,
    scene: 'harness/kept.tscn',
    headless: true,
    profile: true,
    runtimeWaitMs: 0,
  });
  assertHolds(kept, { started: true });
  const framesBy = Date.now() + 60_000;
  let going: string;
  for (;;) {
    going = await call({ op: 'profile', limit: 10 });
    const read = going.trimStart().startsWith('{') ? (JSON.parse(going) as unknown) : null;
    if (Number(get(read, 'frames')) >= 10) {
      break;
    }
    assert.ok(Date.now() < framesBy, `ten frames of the profile within a minute: ${going}`);
    await delay(250);
  }
  const stopped = await call({ op: 'stop', graceful: false });
  assert.ok(
    holds(stopped, { endedThrough: 'keeper' }) || holds(stopped, { endedThrough: 'signal' }),
    stopped,
  );
  const after = await call({ op: 'profile', limit: 100, callersOf: '@pace_getter' });
  assert.ok(after.trimStart().startsWith('{'), `the stopped run's profile: ${after}`);
  const afterRead = JSON.parse(after) as unknown;
  assert.equal(get(afterRead, 'running'), false, after);
  assert.equal(get(afterRead, 'complete'), true, `the engine's own totals: ${after}`);
  const afterRows = asArray(get(afterRead, 'functions'));
  assert.ok(
    Number(
      get(
        afterRows.find((one) => get(one, 'function') === 'each_frame'),
        'calls',
      ),
    ) >= 10,
    `the frames summed before the stop: ${after}`,
  );
  assert.deepEqual(
    [
      get(
        afterRows.find((one) => get(one, 'function') === '@pace_getter'),
        'property',
      ),
    ],
    ['pace'],
    after,
  );
  assert.deepEqual(
    asArray(get(afterRead, 'callers', 'rows')).map((one) => get(one, 'function')),
    ['@pace_getter'],
    after,
  );
  assert.deepEqual(
    asArray(get(afterRead, 'callers', 'sites')).map((one) => [get(one, 'line'), get(one, 'within')]),
    [[12, 'each_frame']],
    after,
  );
}
