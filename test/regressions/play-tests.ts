import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { runHidden } from '../../src/spawn.js';
import { get } from '../support/json.js';
import { PROBE_SCENE_HEAD, withAHeadlessProbeGame } from '../support/regression/probe-game.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

const GAME = [
  'extends Control',
  '',
  'var jumps: int = 0',
  'var home: String = ProjectSettings.globalize_path("res://")',
  '',
  '',
  'func _physics_process(_delta: float) -> void:',
  '\tif Input.is_action_just_pressed("ui_accept"):',
  '\t\tjumps += 1',
  '',
].join('\n');

const SCENE = `${PROBE_SCENE_HEAD}[node name="Said" type="Label" parent="."]\ntext = "Ready"\n`;

function plan(expected: number): object {
  return {
    watch: [{ nodePath: '/root/Main', property: 'jumps' }],
    steps: [
      { expect: { says: 'Ready' } },
      { input: 'action', action: 'ui_accept', holdFrames: 3 },
      { frames: 5 },
      { expect: { nodePath: '/root/Main', property: 'jumps', value: expected } },
      { frames: 1 },
    ],
  };
}

const BREAKS = [
  'extends Control',
  '',
  'var home: String = ProjectSettings.globalize_path("res://")',
  '',
  '',
  'func _ready() -> void:',
  '\tvar buy := Button.new()',
  '\tbuy.size = Vector2(200, 100)',
  '\tbuy.pressed.connect(_buy)',
  '\tadd_child(buy)',
  '',
  '',
  'func _buy() -> void:',
  '\tvar stock: Dictionary = {}',
  '\tprint(stock["missing"])',
  '',
].join('\n');

export async function testExploringSavesTheStepsToAScriptErrorAsAPlayTest(): Promise<void> {
  await withAHeadlessProbeGame('explore', PROBE_SCENE_HEAD, { 'main.gd': BREAKS }, async (call) => {
    const project = String(
      get(
        await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'home' }),
        'value',
      ),
    );
    await call('editor_run', { projectPath: project, op: 'stop' });
    const asked = { op: 'explore', projectPath: project, seed: 5, runs: 2, frames: 600 };
    const first = await call('editor_run', asked);
    assert.equal(get(first, 'found', 1), undefined, JSON.stringify(first));
    assert.equal(get(first, 'found', 0, 'times'), 2, JSON.stringify(first));
    assert.match(String(get(first, 'found', 0, 'fault')), /missing.*main\.gd:15/);
    assert.ok(Number(get(first, 'found', 0, 'leftOut')) > 0, JSON.stringify(first));
    const file = String(get(first, 'found', 0, 'file'));
    const saved = readFileSync(file, 'utf8');
    await call('editor_run', asked);
    assert.equal(readFileSync(file, 'utf8'), saved, 'the same seed sends the same input');
    assert.equal(saved.match(/"input":/g)?.length, 1, saved);
    const limited = await call('editor_run', { ...asked, shrinkRuns: 1 });
    assert.equal(get(limited, 'found', 0, 'atLimit'), true, JSON.stringify(limited));

    const rerun = await runHidden(process.execPath, [resolve('build', 'cli.js'), 'playtest', project], {
      env: { ...process.env, GODOT_PATH: resolveGodotPath() ?? '' },
    }).then(
      (done) => done.stdout,
      (error: unknown) => String(get(error, 'stdout')),
    );
    assert.match(rerun, /1 play test, 1 failed/);
    assert.match(rerun, /missing/);
  });
}

export async function testExploringKeepsEveryStepOfAFaultThatDoesNotRepeat(): Promise<void> {
  const once = BREAKS.replace(
    '\tprint(stock["missing"])',
    [
      '\tif not FileAccess.file_exists("res://broke"):',
      '\t\tFileAccess.open("res://broke", FileAccess.WRITE).close()',
      '\t\tprint(stock["missing"])',
    ].join('\n'),
  );
  await withAHeadlessProbeGame('explore-once', PROBE_SCENE_HEAD, { 'main.gd': once }, async (call) => {
    const project = String(
      get(
        await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'home' }),
        'value',
      ),
    );
    await call('editor_run', { projectPath: project, op: 'stop' });
    const answer = await call('editor_run', { op: 'explore', projectPath: project, seed: 5 });
    assert.equal(get(answer, 'found', 0, 'repeats'), false, JSON.stringify(answer));
    assert.equal(get(answer, 'found', 0, 'leftOut'), undefined, JSON.stringify(answer));
    const saved: unknown = JSON.parse(readFileSync(String(get(answer, 'found', 0, 'file')), 'utf8'));
    const count = Number(get(answer, 'found', 0, 'steps'));
    assert.ok(get(saved, 'steps', count - 1) !== undefined, JSON.stringify(saved));
    assert.equal(get(saved, 'steps', count), undefined, JSON.stringify(saved));

    rmSync(join(project, 'broke'));
    const limited = await call('editor_run', {
      op: 'explore',
      projectPath: project,
      seed: 5,
      shrinkRuns: 0,
    });
    assert.equal(get(limited, 'found', 0, 'repeats'), undefined, JSON.stringify(limited));
  });
}

export async function testExploringNamesAGameLeftPaused(): Promise<void> {
  const pauses = BREAKS.replace(
    '\tvar stock: Dictionary = {}\n\tprint(stock["missing"])',
    '\tget_tree().paused = true',
  );
  await withAHeadlessProbeGame('explore-paused', PROBE_SCENE_HEAD, { 'main.gd': pauses }, async (call) => {
    const project = String(
      get(
        await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'home' }),
        'value',
      ),
    );
    await call('editor_run', { projectPath: project, op: 'stop' });
    const answer = await call('editor_run', { op: 'explore', projectPath: project, seed: 5 });
    assert.match(String(get(answer, 'found', 0, 'fault')), /stayed paused through 600 frames/);
  });
}

export async function testASavedPlayTestPassesOrFailsWithTheValueSeen(): Promise<void> {
  await withAHeadlessProbeGame('playtest', SCENE, { 'main.gd': GAME }, async (call) => {
    const passed = await call('runtime_input', { op: 'sequence', ...plan(1) });
    assert.equal(get(passed, 'passed'), true, JSON.stringify(passed));
    assert.deepEqual(get(passed, 'steps', 1, 'changed', '/root/Main:jumps'), [0, 1], JSON.stringify(passed));

    const project = String(
      get(
        await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'home' }),
        'value',
      ),
    );
    await call('editor_run', { projectPath: project, op: 'stop' });
    const run = async (): Promise<{ code: number; said: string }> => {
      try {
        const done = await runHidden(process.execPath, [resolve('build', 'cli.js'), 'playtest', project], {
          env: { ...process.env, GODOT_PATH: resolveGodotPath() ?? '' },
        });
        return { code: 0, said: done.stdout };
      } catch (error) {
        return { code: Number(get(error, 'code')), said: String(get(error, 'stdout')) };
      }
    };
    writeFileSync(join(project, 'jump.play.json'), JSON.stringify(plan(1)));
    const green = await run();
    assert.equal(green.code, 0, green.said);
    assert.match(green.said, /1 play test, 0 failed/);

    writeFileSync(join(project, 'jump.play.json'), JSON.stringify(plan(2)));
    writeFileSync(
      join(project, 'quits.play.json'),
      JSON.stringify({ steps: [{ input: 'key', keycode: 'Q' }, { frames: 600 }] }),
    );
    writeFileSync(
      join(project, 'main.gd'),
      `${GAME}\n\nfunc _input(event: InputEvent) -> void:\n\tif event is InputEventKey:\n\t\tget_tree().quit()\n`,
    );
    const red = await run();
    assert.equal(red.code, 1, red.said);
    assert.match(red.said, /step 4, expect \/root\/Main:jumps == 2: saw 1/);
    assert.match(red.said, /ended or hung at step 1, input key, with 2 of 2 steps unfinished/);
  });
}
