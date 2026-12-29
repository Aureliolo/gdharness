import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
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
