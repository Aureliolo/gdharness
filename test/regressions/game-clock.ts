import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asNumber, get } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

export async function testAFrozenGameStepsByExactFramesAndKeepsItsInput(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('game clock regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(
        join(project, 'main.gd'),
        [
          'extends Node',
          '',
          'var ticks: int = 0',
          'var passes: int = 0',
          'var jumps: int = 0',
          'var clicks: int = 0',
          'var keys: int = 0',
          '',
          '',
          'func _ready() -> void:',
          '\tvar button: Button = Button.new()',
          '\tbutton.name = "Go"',
          '\tbutton.text = "Go"',
          '\tadd_child(button)',
          '\tvar _wired: int = button.pressed.connect(func() -> void: clicks += 1)',
          '',
          '',
          'func _input(event: InputEvent) -> void:',
          '\tif event is InputEventKey and event.is_pressed():',
          '\t\tkeys += 1',
          '',
          '',
          'func _physics_process(_delta: float) -> void:',
          '\tticks += 1',
          '\tif Input.is_action_just_pressed("ui_accept"):',
          '\t\tjumps += 1',
          '',
          '',
          'func _process(_delta: float) -> void:',
          '\tpasses += 1',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        const said =
          textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
        try {
          return JSON.parse(said);
        } catch {
          return said;
        }
      };
      const clock = (op: string, args: Record<string, unknown> = {}): Promise<unknown> =>
        call('runtime_invoke', { op, ...args });
      const read = async (property: string): Promise<number> =>
        asNumber(
          get(await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property }), 'value'),
        );
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 30_000,
      });
      assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));

      const early = await clock('step', { frames: 1 });
      assert.match(String(early), /runtime_invoke freeze first/, JSON.stringify(early));

      assert.equal(get(await clock('freeze'), 'frozen'), true);
      const still = { ticks: await read('ticks'), passes: await read('passes') };
      await call('runtime_wait', { op: 'frames', frames: 20 });
      assert.deepEqual(
        { ticks: await read('ticks'), passes: await read('passes') },
        still,
        'a frozen game runs no frame of its own',
      );

      const five = await clock('step', { frames: 5 });
      assert.equal(get(five, 'physics_frames'), 5, JSON.stringify(five));
      assert.equal((await read('ticks')) - still.ticks, 5, JSON.stringify(five));

      const half = await clock('step', { seconds: 0.5 });
      assert.equal(get(half, 'physics_frames'), 30, JSON.stringify(half));
      assert.equal((await read('ticks')) - still.ticks, 35, JSON.stringify(half));

      const before = await read('passes');
      const drawn = await clock('step', { frames: 3, frameKind: 'process' });
      assert.equal(get(drawn, 'process_frames'), 3, JSON.stringify(drawn));
      assert.equal((await read('passes')) - before, 3, JSON.stringify(drawn));

      const pressed = await call('runtime_input', { op: 'action', action: 'ui_accept' });
      assert.equal(get(pressed, 'type'), 'input_held', JSON.stringify(pressed));
      const clicked = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Go' });
      assert.equal(get(clicked, 'held_inputs'), 2, JSON.stringify(clicked));
      assert.equal(await read('jumps'), 0, 'nothing is sent while frozen');

      const landed = await clock('step', { frames: 10 });
      assert.equal(
        await read('jumps'),
        1,
        `the action is just pressed in the step: ${JSON.stringify(landed)}`,
      );
      assert.equal(await read('clicks'), 1, `and the click lands: ${JSON.stringify(landed)}`);
      assert.match(JSON.stringify(get(landed, 'input')), /input_injected.*"clicked"/, JSON.stringify(landed));

      await call('runtime_input', { op: 'action', action: 'ui_accept' });
      const single = await clock('step', { frames: 1 });
      assert.equal(await read('jumps'), 2, `a one-frame step takes the input: ${JSON.stringify(single)}`);

      await call('runtime_input', { op: 'key', keycode: 'A' });
      const glimpse = await clock('step', { frames: 1, frameKind: 'process' });
      assert.equal(await read('keys'), 1, `as does a one-process-frame step: ${JSON.stringify(glimpse)}`);

      const resumed = await clock('resume');
      assert.equal(get(resumed, 'was_frozen'), true, JSON.stringify(resumed));
      const after = await read('ticks');
      await call('runtime_wait', { op: 'seconds', seconds: 0.2 });
      assert.ok((await read('ticks')) > after, 'a resumed game runs on');
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}
