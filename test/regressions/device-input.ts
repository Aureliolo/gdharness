import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, asNumber, get, plainFloats } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { ENGINE_CALL_TIMEOUT_MS, stopItsRun } from '../support/regression/played-games.js';
import { PROBE_SCENE_HEAD, withAHeadlessProbeGame } from '../support/regression/probe-game.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testATouchReachesTheGameAsAFinger(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('touch regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-touch-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-touch-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Touch"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        '[display]\n\nwindow/size/viewport_width=640\nwindow/size/viewport_height=360\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      [
        'extends Control',
        '',
        'var touches: Array = []',
        'var drags: Array = []',
        'var buttons: Array = []',
        'var motions: Array = []',
        '',
        '',
        'func _input(event: InputEvent) -> void:',
        '\tvar touch: InputEventScreenTouch = event as InputEventScreenTouch',
        '\tif touch != null:',
        '\t\ttouches.append([touch.index, touch.position.x, touch.position.y, touch.pressed])',
        '\tvar drag: InputEventScreenDrag = event as InputEventScreenDrag',
        '\tif drag != null:',
        '\t\tdrags.append([drag.index, drag.position.x, drag.position.y, drag.relative.x, drag.relative.y])',
        '\tvar button: InputEventMouseButton = event as InputEventMouseButton',
        '\tif button != null:',
        '\t\tvar emulated: bool = button.device == InputEvent.DEVICE_ID_EMULATION',
        '\t\tbuttons.append([emulated, button.pressed, button.position.x, button.position.y])',
        '\tvar motion: InputEventMouseMotion = event as InputEventMouseMotion',
        '\tif motion != null and motion.device == InputEvent.DEVICE_ID_EMULATION:',
        '\t\tmotions.append([motion.position.x, motion.position.y])',
        '',
        '',
        'func record() -> Dictionary:',
        '\tvar said: Dictionary = {"touches": touches, "drags": drags, "buttons": buttons, "motions": motions}',
        '\ttouches = []',
        '\tdrags = []',
        '\tbuttons = []',
        '\tmotions = []',
        '\treturn said',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'pad.gd'),
      [
        'extends Control',
        '',
        'var touches: Array = []',
        '',
        '',
        'func _gui_input(event: InputEvent) -> void:',
        '\tvar touch: InputEventScreenTouch = event as InputEventScreenTouch',
        '\tif touch != null:',
        '\t\ttouches.append([touch.index, touch.position.x, touch.position.y, touch.pressed])',
        '',
        '',
        'func record() -> Array:',
        '\treturn touches',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=3 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n' +
        '[ext_resource type="Script" path="res://pad.gd" id="2"]\n\n' +
        '[node name="Main" type="Control"]\noffset_right = 640.0\noffset_bottom = 360.0\nmouse_filter = 2\nscript = ExtResource("1")\n\n' +
        '[node name="Holder" type="Control" parent="."]\noffset_left = 20.0\noffset_top = 10.0\noffset_right = 20.0\noffset_bottom = 10.0\nscale = Vector2(0.5, 0.5)\nmouse_filter = 2\n\n' +
        '[node name="Pad" type="Control" parent="Holder"]\noffset_right = 200.0\noffset_bottom = 100.0\nscript = ExtResource("2")\n',
    );
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    await server.initialize('regression-test');
    const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
      const response = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
      return parseTextContent(response) ?? textOf(response);
    };
    interface Seen {
      touches: unknown[];
      drags: number[][];
      buttons: unknown[];
      motions: unknown[];
    }
    const record = async (): Promise<Seen> => {
      const seen = get(
        plainFloats(await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'record' })),
        'result',
      );
      const listed = (key: string): unknown[] => asArray(get(seen, key), `${key} recorded`);
      return {
        touches: listed('touches'),
        drags: listed('drags').map((drag) =>
          asArray(drag, 'a drag recorded').map((at) => asNumber(at, 'a drag')),
        ),
        buttons: listed('buttons'),
        motions: listed('motions'),
      };
    };
    const touch = async (args: Record<string, unknown>): Promise<unknown> =>
      await call('runtime_input', { op: 'touch', ...args });
    const started = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));

    const tapped = await touch({ x: 100, y: 50 });
    const tappedShown = JSON.stringify(tapped);
    assert.equal(get(tapped, 'input_type'), 'touch', tappedShown);
    assert.equal(get(tapped, 'index'), 0, tappedShown);
    assert.deepEqual(get(tapped, 'position'), [100, 50], tappedShown);
    assert.equal(get(tapped, 'whole'), true, tappedShown);
    assert.equal(get(tapped, 'pressed'), false, `lifted again: ${tappedShown}`);
    assert.equal(get(tapped, 'emulates_mouse'), true, tappedShown);
    const tap = await record();
    assert.deepEqual(
      tap.touches,
      [
        [0, 100, 50, true],
        [0, 100, 50, false],
      ],
      `a finger down and up: ${JSON.stringify(tap)}`,
    );
    assert.deepEqual(
      tap.buttons,
      [
        [true, true, 100, 50],
        [true, false, 100, 50],
      ],
      `and the mouse events the engine made from it, as emulated: ${JSON.stringify(tap)}`,
    );

    const first = await touch({ x: 200, y: 100, pressed: true });
    assert.equal(get(first, 'emulates_mouse'), true, JSON.stringify(first));
    assert.equal(get(first, 'pressed'), true, JSON.stringify(first));
    const second = await touch({ x: 300, y: 120, index: 1, pressed: true });
    assert.equal(get(second, 'index'), 1, JSON.stringify(second));
    assert.equal(
      get(second, 'emulates_mouse'),
      false,
      `the first finger is the mouse: ${JSON.stringify(second)}`,
    );
    const secondUp = await touch({ x: 300, y: 120, index: 1, pressed: false });
    assert.equal(get(secondUp, 'emulates_mouse'), false, JSON.stringify(secondUp));
    const firstUp = await touch({ x: 200, y: 100, pressed: false });
    assert.equal(get(firstUp, 'emulates_mouse'), true, JSON.stringify(firstUp));
    const fingers = await record();
    assert.deepEqual(
      fingers.touches,
      [
        [0, 200, 100, true],
        [1, 300, 120, true],
        [1, 300, 120, false],
        [0, 200, 100, false],
      ],
      JSON.stringify(fingers),
    );
    assert.deepEqual(
      fingers.buttons,
      [
        [true, true, 200, 100],
        [true, false, 200, 100],
      ],
      `the second finger made no mouse events: ${JSON.stringify(fingers)}`,
    );

    const dragged = await call('runtime_input', {
      op: 'touch_drag',
      x: 50,
      y: 50,
      toX: 130,
      toY: 90,
      frames: 4,
    });
    const draggedShown = JSON.stringify(dragged);
    assert.equal(get(dragged, 'input_type'), 'touch_drag', draggedShown);
    assert.deepEqual(get(dragged, 'from'), [50, 50], draggedShown);
    assert.deepEqual(get(dragged, 'to'), [130, 90], draggedShown);
    assert.equal(get(dragged, 'motions'), 4, draggedShown);
    assert.deepEqual(get(dragged, 'relative_total'), [80, 40], draggedShown);
    assert.equal(get(dragged, 'emulates_mouse'), true, draggedShown);
    const drag = await record();
    const dragShown = JSON.stringify(drag);
    assert.deepEqual(
      drag.touches,
      [
        [0, 50, 50, true],
        [0, 130, 90, false],
      ],
      dragShown,
    );
    assert.deepEqual(
      drag.drags,
      [
        [0, 70, 60, 20, 10],
        [0, 90, 70, 20, 10],
        [0, 110, 80, 20, 10],
        [0, 130, 90, 20, 10],
      ],
      `one drag a frame along the stroke: ${dragShown}`,
    );
    assert.deepEqual(
      drag.motions.at(-1),
      [130, 90],
      `the emulated pointer followed the finger: ${dragShown}`,
    );

    const pad = '/root/Main/Holder/Pad';
    const aimed = await touch({ nodePath: pad, x: 60, y: 40 });
    const aimedShown = JSON.stringify(aimed);
    assert.equal(get(aimed, 'path'), pad, aimedShown);
    assert.deepEqual(get(aimed, 'position'), [50, 30], `in the window's pixels: ${aimedShown}`);
    const padTouches = asArray(
      get(
        plainFloats(await call('runtime_invoke', { op: 'call', nodePath: pad, method: 'record' })),
        'result',
      ),
      "the pad's touches",
    );
    assert.deepEqual(
      padTouches.slice(-2),
      [
        [0, 60, 40, true],
        [0, 60, 40, false],
      ],
      'the control was given the touch in its own space',
    );
    assert.deepEqual(
      (await record()).touches,
      [
        [0, 50, 30, true],
        [0, 50, 30, false],
      ],
      'and the game the same touch in window pixels',
    );

    for (const [index, said] of [
      [-1, 'was -1'],
      [1.5, 'was 1.5'],
    ] as const) {
      const refused = textOf(
        await server.request(
          'tools/call',
          { name: 'runtime_input', arguments: { op: 'touch', x: 10, y: 10, index } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.match(
        refused ?? '',
        new RegExp(`index is the finger, a whole number from 0, and ${said}`),
        refused ?? 'no text',
      );
    }
    assert.deepEqual((await record()).touches, [], 'a refused finger touched nothing');
    await stopItsRun(server);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

export async function testAKeyLetGoOfNamesWhatItsPressHeld(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('key release actions regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-key-release-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-key-release-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  const games = new MetProcesses();
  try {
    const key =
      'Object(InputEventKey,"resource_local_to_scene":false,"resource_name":"","device":-1,"window_id":0,' +
      '"alt_pressed":false,"shift_pressed":false,"ctrl_pressed":false,"meta_pressed":false,"pressed":false,' +
      '"keycode":0,"physical_keycode":68,"key_label":0,"unicode":100,"location":0,"echo":false,"script":null)';
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Release"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        `[input]\n\nmove_right={\n"deadzone": 0.2,\n"events": [${key}]\n}\n`,
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n');
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await server.initialize('regression-test');
    const started = parseTextContent(
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: project, op: 'start', headless: true } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
    await games.meet(asNumber(get(started, 'runtime', 'pid')));
    const keyed = async (pressed: boolean): Promise<unknown> =>
      parseTextContent(
        await server.request('tools/call', {
          name: 'runtime_input',
          arguments: { op: 'key', keycode: 'D', pressed },
        }),
      );
    const held = await keyed(true);
    const letGo = await keyed(false);
    await stopItsRun(server);
    assert.deepEqual(
      [get(held, 'actions'), get(letGo, 'actions')],
      [['move_right'], ['move_right']],
      `D alone holds and lets go of move_right, and of no Ctrl+D action: ${JSON.stringify([held, letGo])}`,
    );
  } finally {
    await games.end();
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

export async function testTypedTextLandsWhereTheAnswerSaysItDid(): Promise<void> {
  await withAHeadlessProbeGame(
    'typed-text',
    PROBE_SCENE_HEAD +
      '[node name="Name" type="LineEdit" parent="."]\noffset_right = 200.0\noffset_bottom = 31.0\ntext = "2.1"\n\n' +
      '[node name="Secret" type="LineEdit" parent="."]\noffset_top = 50.0\noffset_right = 200.0\noffset_bottom = 81.0\nsecret = true\n',
    {
      'main.gd':
        'extends Control\n\n' +
        'func focus_on(field_name: String) -> void:\n' +
        '\tvar field: LineEdit = get_node(field_name)\n' +
        '\tfield.edit()\n' +
        '\tfield.caret_column = field.text.length()\n\n\n' +
        'func texts() -> Dictionary:\n' +
        '\treturn { "name": ($Name as LineEdit).text, "secret": ($Secret as LineEdit).text }\n',
    },
    async (call) => {
      const focus = (field: string): Promise<unknown> =>
        call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'focus_on', args: [field] });
      const texts = async (): Promise<unknown> =>
        get(await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'texts' }), 'result');

      await focus('Name');
      const appended = await call('runtime_input', { op: 'text', text: '0.3' });
      const appendedShown = JSON.stringify(appended);
      assert.equal(get(appended, 'type'), 'input_injected', appendedShown);
      assert.equal(get(appended, 'into'), '/root/Main/Name', appendedShown);
      assert.equal(get(appended, 'replaced'), false, appendedShown);
      assert.equal(get(appended, 'characters'), 3, appendedShown);
      assert.equal(
        get(appended, 'holds'),
        '2.10.3',
        `typing without replace lands at the caret: ${appendedShown}`,
      );
      assert.equal(get(await texts(), 'name'), '2.10.3', 'and the field holds what the answer says');

      const replaced = await call('runtime_input', { op: 'text', text: '0.3', replace: true });
      const replacedShown = JSON.stringify(replaced);
      assert.equal(get(replaced, 'replaced'), true, replacedShown);
      assert.equal(get(replaced, 'holds'), '0.3', `replace writes over what was there: ${replacedShown}`);
      assert.equal(get(await texts(), 'name'), '0.3', 'and the field holds that');

      const emptied = await call('runtime_input', { op: 'text', text: '', replace: true });
      assert.equal(
        get(emptied, 'holds'),
        '',
        `"" with replace empties the field: ${JSON.stringify(emptied)}`,
      );
      assert.equal(get(await texts(), 'name'), '', 'and the field is empty');

      await focus('Secret');
      const secret = await call('runtime_input', { op: 'text', text: 'hunter2', replace: true });
      const secretShown = JSON.stringify(secret);
      assert.equal(get(secret, 'into'), '/root/Main/Secret', secretShown);
      assert.equal(get(secret, 'holds'), '•'.repeat(7), `a secret field answers its mask: ${secretShown}`);
      assert.equal(get(await texts(), 'secret'), 'hunter2', 'while the field itself holds the text');

      const clicked = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Name' });
      assert.deepEqual(
        [get(clicked, 'landed'), get(clicked, 'focused_after')],
        [true, '/root/Main/Name'],
        JSON.stringify(clicked),
      );
      const again = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Name' });
      assert.deepEqual(
        [get(again, 'landed'), get(again, 'focused_after')],
        [true, undefined],
        `a click that leaves the focus where it was says nothing of it: ${JSON.stringify(again)}`,
      );
      const moused = await call('runtime_input', { op: 'mouse_click', x: 100, y: 65 });
      assert.equal(get(moused, 'focused_after'), '/root/Main/Secret', JSON.stringify(moused));
      const typed = await call('runtime_input', { op: 'text', text: 'x' });
      assert.equal(get(typed, 'into'), '/root/Main/Secret', JSON.stringify(typed));
    },
  );
}

export async function testAJoypadMotionReachesTheGameOnItsAxis(): Promise<void> {
  await withAHeadlessProbeGame(
    'joypad-motion',
    PROBE_SCENE_HEAD,
    {
      'main.gd':
        'extends Control\n\nvar seen: Array = []\n\n\n' +
        'func _input(event: InputEvent) -> void:\n' +
        '\tvar motion: InputEventJoypadMotion = event as InputEventJoypadMotion\n' +
        '\tif motion != null:\n' +
        '\t\tself.seen.append([motion.device, motion.axis, motion.axis_value])\n\n\n' +
        'func report() -> Dictionary:\n' +
        '\treturn {\n' +
        '\t\t"seen": self.seen,\n' +
        '\t\t"left_x": Input.get_joy_axis(0, JOY_AXIS_LEFT_X),\n' +
        '\t\t"right_y": Input.get_joy_axis(2, JOY_AXIS_RIGHT_Y),\n' +
        '\t}\n',
    },
    async (call) => {
      const named = await call('runtime_input', { op: 'joypad_motion', axis: 'left_x', value: 0.5 });
      const namedShown = JSON.stringify(named);
      assert.equal(get(named, 'type'), 'input_injected', namedShown);
      assert.equal(get(named, 'axis_name'), 'left_x', namedShown);
      assert.equal(get(named, 'value'), 0.5, namedShown);
      assert.equal(get(named, 'device'), 0, namedShown);
      const numbered = await call('runtime_input', { op: 'joypad_motion', axis: 3, value: -0.25, device: 2 });
      const numberedShown = JSON.stringify(numbered);
      assert.equal(get(numbered, 'axis_name'), 'right_y', numberedShown);
      assert.equal(get(numbered, 'device'), 2, numberedShown);
      const report = get(
        await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'report' }),
        'result',
      );
      const reportShown = JSON.stringify(report);
      assert.deepEqual(
        get(report, 'seen'),
        [
          [0, 0, 0.5],
          [2, 3, -0.25],
        ],
        `the game received each motion on its device and axis: ${reportShown}`,
      );
      assert.equal(get(report, 'left_x'), 0.5, `and Input holds the axis: ${reportShown}`);
      assert.equal(get(report, 'right_y'), -0.25, reportShown);
    },
  );
}

export async function testAKeyPressCarriesItsModifiers(): Promise<void> {
  await withAHeadlessProbeGame(
    'key-modifiers',
    PROBE_SCENE_HEAD,
    {
      'main.gd':
        'extends Control\n\nvar seen: Array = []\n\n\n' +
        'func _input(event: InputEvent) -> void:\n' +
        '\tvar key: InputEventKey = event as InputEventKey\n' +
        '\tif key != null and key.pressed:\n' +
        '\t\tself.seen.append([key.shift_pressed, key.ctrl_pressed, key.alt_pressed])\n\n\n' +
        'func report() -> Array:\n' +
        '\treturn self.seen\n',
    },
    async (call) => {
      const wanted: [string, boolean[]][] = [
        ['none', [false, false, false]],
        ['shift', [true, false, false]],
        ['ctrl', [false, true, false]],
        ['alt', [false, false, true]],
        ['all', [true, true, true]],
      ];
      for (const [which, flags] of wanted) {
        const args: Record<string, unknown> = {
          op: 'key',
          keycode: 'F5',
          shift: which === 'shift' || which === 'all',
          ctrl: which === 'ctrl' || which === 'all',
          alt: which === 'alt' || which === 'all',
        };
        const answer = await call('runtime_input', args);
        const shown = JSON.stringify(answer);
        assert.deepEqual(
          [get(answer, 'shift'), get(answer, 'ctrl'), get(answer, 'alt')],
          flags,
          `${which}: the answer names the modifiers held: ${shown}`,
        );
      }
      const seen = get(
        await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'report' }),
        'result',
      );
      assert.deepEqual(
        seen,
        wanted.map(([, flags]) => flags),
        `the game received each press with those modifiers: ${JSON.stringify(seen)}`,
      );
    },
  );
}
