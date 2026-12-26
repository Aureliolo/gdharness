import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { get } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

export async function testAPressIsHeldForTheFramesAsked(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('held press regression skipped (Godot not found)');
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
          'var mouse_down: bool = false',
          'var mouse_frames: int = 0',
          'var mouse_held: int = -1',
          'var key_down: bool = false',
          'var key_frames: int = 0',
          'var key_held: int = -1',
          'var action_down: bool = false',
          'var action_frames: int = 0',
          'var action_held: int = -1',
          'var pad_down: bool = false',
          'var pad_frames: int = 0',
          'var pad_held: int = -1',
          'var stick_down: bool = false',
          'var stick_frames: int = 0',
          'var stick_held: int = -1',
          'var stick_value: float = 0.0',
          'var ticks: Dictionary = {"mouse": 0, "key": 0, "action": 0, "pad": 0, "stick": 0}',
          'var ticks_held: Dictionary = {}',
          '',
          '',
          'func _physics_process(_delta: float) -> void:',
          '\tfor named: String in ["mouse", "key", "action", "pad", "stick"]:',
          '\t\tif get(named + "_down"):',
          '\t\t\tticks[named] += 1',
          '',
          '',
          'func _pressed(named: String, down: bool) -> void:',
          '\tif down:',
          '\t\tticks[named] = 0',
          '\telse:',
          '\t\tticks_held[named] = ticks[named]',
          '',
          '',
          'func _input(event: InputEvent) -> void:',
          '\tvar acted: InputEventAction = event as InputEventAction',
          '\tif acted != null and acted.action == &"ui_accept":',
          '\t\taction_down = acted.pressed',
          '\t\t_pressed("action", acted.pressed)',
          '\t\tif acted.pressed:',
          '\t\t\taction_frames = 0',
          '\t\telse:',
          '\t\t\taction_held = action_frames',
          '\tvar pad: InputEventJoypadButton = event as InputEventJoypadButton',
          '\tif pad != null and pad.button_index == JOY_BUTTON_A:',
          '\t\tpad_down = pad.pressed',
          '\t\t_pressed("pad", pad.pressed)',
          '\t\tif pad.pressed:',
          '\t\t\tpad_frames = 0',
          '\t\telse:',
          '\t\t\tpad_held = pad_frames',
          '\tvar stick: InputEventJoypadMotion = event as InputEventJoypadMotion',
          '\tif stick != null and stick.axis == JOY_AXIS_LEFT_X:',
          '\t\tstick_value = stick.axis_value',
          '\t\tvar moved: bool = not is_zero_approx(stick.axis_value)',
          '\t\tif moved != stick_down:',
          '\t\t\tstick_down = moved',
          '\t\t\t_pressed("stick", moved)',
          '\t\t\tif moved:',
          '\t\t\t\tstick_frames = 0',
          '\t\t\telse:',
          '\t\t\t\tstick_held = stick_frames',
          '\tvar button: InputEventMouseButton = event as InputEventMouseButton',
          '\tif button != null and button.button_index == MOUSE_BUTTON_LEFT:',
          '\t\tmouse_down = button.pressed',
          '\t\t_pressed("mouse", button.pressed)',
          '\t\tif button.pressed:',
          '\t\t\tmouse_frames = 0',
          '\t\telse:',
          '\t\t\tmouse_held = mouse_frames',
          '\tvar key: InputEventKey = event as InputEventKey',
          '\tif key != null and key.keycode == KEY_SPACE and not key.echo:',
          '\t\tkey_down = key.pressed',
          '\t\t_pressed("key", key.pressed)',
          '\t\tif key.pressed:',
          '\t\t\tkey_frames = 0',
          '\t\telse:',
          '\t\t\tkey_held = key_frames',
          '',
          '',
          'func _process(_delta: float) -> void:',
          '\tif mouse_down:',
          '\t\tmouse_frames += 1',
          '\tif key_down:',
          '\t\tkey_frames += 1',
          '\tif action_down:',
          '\t\taction_frames += 1',
          '\tif pad_down:',
          '\t\tpad_frames += 1',
          '\tif stick_down:',
          '\t\tstick_frames += 1',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
      const read = async (property: string): Promise<unknown> =>
        get(
          JSON.parse(await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property })),
          'value',
        );
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        engineArgs: ['--max-fps', '60'],
        runtimeWaitMs: 30_000,
      });
      assert.match(started, /"listening": true/, started);

      const clicked = await call('runtime_input', { op: 'mouse_click', x: 10, y: 10, holdFrames: 30 });
      assert.match(clicked, /"held_frames": 30/, clicked);
      assert.equal(await read('mouse_held'), 30, `the button was down for the 30 frames asked: ${clicked}`);

      const keyed = await call('runtime_input', { op: 'key', keycode: 'Space', holdFrames: 12 });
      assert.match(keyed, /"held_frames": 12/, keyed);
      assert.equal(await read('key_held'), 12, `the key was down for the 12 frames asked: ${keyed}`);
      const acted = await call('runtime_input', { op: 'action', action: 'ui_accept', holdFrames: 7 });
      assert.match(acted, /"held_frames": 7/, acted);
      assert.equal(await read('action_held'), 7, `the action was down for the 7 frames asked: ${acted}`);
      const padded = await call('runtime_input', { op: 'joypad_button', button: 'a', holdFrames: 9 });
      assert.match(padded, /"held_frames": 9/, padded);
      assert.equal(await read('pad_held'), 9, `the pad button was down for the 9 frames asked: ${padded}`);
      const stuck = await call('runtime_input', {
        op: 'joypad_motion',
        axis: 'left_x',
        value: -1,
        holdFrames: 11,
      });
      assert.match(stuck, /"held_frames": 11/, stuck);
      assert.equal(await read('stick_held'), 11, `the stick was over for the 11 frames asked: ${stuck}`);
      assert.equal(await read('stick_value'), 0, `and let go back to 0: ${stuck}`);
      const centred = await call('runtime_input', {
        op: 'joypad_motion',
        axis: 'left_x',
        value: 0,
        holdFrames: 3,
      });
      assert.match(
        centred,
        /^holdFrames holds an axis away from 0 and then lets it go, so value cannot be 0\.$/,
        centred,
      );
      for (const [answer, frames, named] of [
        [clicked, 30, 'mouse'],
        [keyed, 12, 'key'],
        [acted, 7, 'action'],
        [padded, 9, 'pad'],
        [stuck, 11, 'stick'],
      ] as const) {
        const held = get(JSON.parse(answer), 'held_for');
        const seconds = Number(get(held, 'seconds'));
        const ticks = Number(get(held, 'physics_frames'));
        const ran = Number(await read(`ticks_held:${named}`));
        assert.ok(seconds >= (frames - 2) / 60 && seconds < 5, answer);
        assert.ok(
          Number.isInteger(ticks) && ran > 0 && Math.abs(ticks - ran) <= 1,
          `the ${named} hold says ${ticks} ticks and the game ran ${ran} while it was down: ${answer}`,
        );
      }

      const halves: [Record<string, unknown>, Record<string, unknown>, string | null][] = [
        [
          { op: 'mouse_click', x: 10, y: 10, pressed: true },
          { op: 'mouse_click', x: 10, y: 10, pressed: false },
          'mouse',
        ],
        [
          { op: 'key', keycode: 'Space', pressed: true },
          { op: 'key', keycode: 'Space', pressed: false },
          'key',
        ],
        [
          { op: 'action', action: 'ui_accept', pressed: true },
          { op: 'action', action: 'ui_accept', pressed: false },
          'action',
        ],
        [
          { op: 'joypad_button', button: 'a', pressed: true },
          { op: 'joypad_button', button: 'a', pressed: false },
          'pad',
        ],
        [
          { op: 'joypad_motion', axis: 'left_x', value: -1 },
          { op: 'joypad_motion', axis: 'left_x', value: 0 },
          'stick',
        ],
        [{ op: 'touch', x: 10, y: 10, pressed: true }, { op: 'touch', x: 10, y: 10, pressed: false }, null],
      ];
      for (const [down, up, named] of halves) {
        const pressed = await call('runtime_input', down);
        assert.equal(
          get(JSON.parse(pressed), 'held_for'),
          null,
          `a press alone has held nothing yet: ${pressed}`,
        );
        const waited = await call('runtime_wait', { op: 'frames', frames: 20 });
        const released = await call('runtime_input', up);
        const held = get(JSON.parse(released), 'held_for');
        const ticks = Number(get(held, 'physics_frames'));
        const waitedFor: unknown = JSON.parse(waited);
        assert.ok(
          Number(get(JSON.parse(released), 'held_frames')) >= Number(get(waitedFor, 'frames')) &&
            Number(get(held, 'seconds')) * 1000 >= Number(get(waitedFor, 'elapsed_ms')),
          `the release counts the wait between the halves: ${released} after ${waited}`,
        );
        if (named !== null) {
          const ran = Number(await read(`ticks_held:${named}`));
          assert.ok(
            Math.abs(ticks - ran) <= 1,
            `the ${named} release says ${ticks} ticks, the game ran ${ran}`,
          );
        }
      }

      const both = await call('runtime_input', { op: 'key', keycode: 'Space', pressed: true, holdFrames: 5 });
      assert.match(
        both,
        /^holdFrames holds a whole press and then lets go, and pressed asks for one half/,
        both,
      );
      assert.equal(await read('key_down'), false, 'and the refused press was never sent');
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

export async function testAWholePressIsSeenByAPhysicsTick(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('physics tick press regression skipped (Godot not found)');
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
          'var seen: int = 0',
          '',
          '',
          'func _physics_process(_delta: float) -> void:',
          '\tif Input.is_action_pressed("ui_accept"):',
          '\t\tseen += 1',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 30_000,
      });
      assert.match(started, /"listening": true/, started);
      const presses = 8;
      for (let press = 0; press < presses; press += 1) {
        const answer = await call('runtime_input', { op: 'action', action: 'ui_accept' });
        const parsed: unknown = JSON.parse(answer);
        assert.ok(Number(get(get(parsed, 'held_for'), 'physics_frames')) >= 1, answer);
        assert.ok(Number(get(parsed, 'held_frames')) >= 1, answer);
      }
      const seen = get(
        JSON.parse(
          await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'seen' }),
        ),
        'value',
      );
      assert.ok(
        Number(seen) >= presses,
        `_physics_process saw ${String(seen)} ticks of ${String(presses)} presses`,
      );
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}
