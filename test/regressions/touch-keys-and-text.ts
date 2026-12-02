import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, asNumber, get, plainFloats } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { ENGINE_CALL_TIMEOUT_MS, stopItsRun, WINDOWED_BOOT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * A touch reaches the game as InputEventScreenTouch and InputEventScreenDrag, and the engine makes
 * its mouse events from the first finger down.
 *
 * Reported from a game that switches its prompts and focus on a finger: input code tells one from a
 * mouse by the event's class, or by mouse events carrying InputEvent.DEVICE_ID_EMULATION, and a
 * mouse_click is neither. The game records every touch, drag and mouse button it reads, and a
 * control in a moved and scaled holder records the touch it is given in its own space. A second
 * finger goes down while the first is held, which the engine makes no mouse events from.
 */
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
    // The pad was also given the earlier touches that landed on it. These are the aimed one's.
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

/**
 * A headless game lays out at the size the project opens its window at, and says it has no window
 * when a click or a capture needs one.
 *
 * Found by driving the tools through a model: a click by the words on a button twenty pixels in
 * from the corner was refused, when the only screen a headless game had was the engine's 64 by 64,
 * and a capture was told to restore a window the game never had. The runtime now gives the root the
 * project's window size, so the button a hundred pixels in is clicked, and one past the project's
 * width is refused with the size it is outside of.
 */
export async function testAHeadlessGameSaysItHasNoWindow(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('headless window regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-window-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-window-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="NoWindow"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        '[display]\n\nwindow/size/viewport_width=800\nwindow/size/viewport_height=600\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Control\n\nvar lives: int = 3\n@export var speed: float = 1.5\nvar _hidden: int = 7\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Control"]\nscript = ExtResource("1")\n\n' +
        '[node name="Near" type="Button" parent="."]\noffset_right = 30.0\noffset_bottom = 20.0\ntext = "Near"\n\n' +
        '[node name="Far" type="Button" parent="."]\nunique_name_in_owner = true\noffset_left = 100.0\noffset_top = 20.0\noffset_right = 160.0\noffset_bottom = 50.0\ntext = "Far"\n\n' +
        '[node name="Beyond" type="Button" parent="."]\noffset_left = 900.0\noffset_top = 20.0\noffset_right = 960.0\noffset_bottom = 50.0\ntext = "Beyond"\n',
    );
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await server.initialize('regression-test');
    const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
      textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
    const started = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    assert.match(started, /"listening": true/, started);

    // A tree read with properties carries the script's own variables, the game's state, beside what
    // the node stores: a plain var is not stored, and was left out of every tree read.
    const tree: unknown = JSON.parse(
      await call('runtime_inspect', {
        op: 'tree',
        nodePath: '/root/Main',
        depth: 0,
        includeProperties: true,
      }),
    );
    const held = get(tree, 'root', 'properties');
    assert.deepEqual(
      [get(held, 'lives'), get(held, 'speed'), get(held, '_hidden')],
      [3, 1.5, undefined],
      JSON.stringify(held),
    );
    // Named whatever part of the tree is read, since a read of a screen inside it is the usual one.
    const inside: unknown = JSON.parse(
      await call('runtime_inspect', { op: 'tree', nodePath: '/root/Main/Near', depth: 0 }),
    );
    assert.deepEqual(
      get(inside, 'current_scene'),
      { path: '/root/Main', file: 'res://main.tscn' },
      JSON.stringify(inside),
    );

    const size = await call('runtime_inspect', { op: 'property', nodePath: '/root', property: 'size' });
    assert.match(size, /"x": 800,\s*"y": 600/, `the root has the project's window size: ${size}`);
    assert.match(await call('runtime_input', { op: 'click', says: 'Near' }), /"type": "clicked"/);
    assert.match(
      await call('runtime_input', { op: 'click', says: 'Far' }),
      /"type": "clicked"/,
      'a button a hundred pixels in, outside the engine 64 by 64, is clicked',
    );
    const beyond = await call('runtime_input', { op: 'click', says: 'Beyond' });
    assert.match(
      beyond,
      /no control on screen says "Beyond", so nothing was clicked\. 1 control says it outside what the screen shows\. This game has no window, and its viewport is 800 by 600/,
      beyond,
    );
    assert.doesNotMatch(beyond, /run it with a window|64 by 64/, beyond);
    const captured = await call('runtime_capture', { op: 'screenshot' });
    assert.match(
      captured,
      /This game runs headless, so it has no window and draws nothing to capture/,
      captured,
    );
    assert.doesNotMatch(captured, /Restore the window/, captured);

    // Claude Code runs an input call only after a wait sent beside it has answered, so a signal the
    // input sets off is caught by a watch armed before it and collected after.
    const armed = await call('runtime_wait', { op: 'watch', nodePath: '/root/Main/Near', signal: 'pressed' });
    const watch = /"watch": (\d+)/.exec(armed)?.[1];
    assert.ok(watch !== undefined, armed);
    assert.match(await call('runtime_input', { op: 'click', says: 'Near' }), /"type": "clicked"/);
    const collected = await call('runtime_wait', { op: 'signal', watch: Number(watch), timeoutMs: 2000 });
    assert.match(collected, /"fired": true/, collected);
    assert.match(collected, /"fired_before_wait": true/, collected);
    assert.match(collected, /"times": 1/, collected);
    assert.doesNotMatch(collected, /hears the signal only from when it was armed/, collected);
    // A watch armed after the signal went has nothing to collect, and says why.
    const late = await call('runtime_wait', { op: 'watch', nodePath: '/root/Main/Near', signal: 'pressed' });
    const lateWatch = /"watch": (\d+)/.exec(late)?.[1];
    assert.ok(lateWatch !== undefined, late);
    const missed = await call('runtime_wait', { op: 'signal', watch: Number(lateWatch), timeoutMs: 200 });
    assert.match(missed, /"fired": false/, missed);
    assert.match(
      missed,
      /A watch hears the signal only from when it was armed, so one that fired before, such as in the game's first frames, is not counted\. Put back the state that sends it/,
      missed,
    );

    // A unique name is the current scene's, as the scene's own scripts read it.
    const renamed = await call('runtime_invoke', {
      op: 'set',
      nodePath: '%Far',
      property: 'text',
      value: 'Farther',
    });
    assert.doesNotMatch(renamed, /"type": "error"|Node not found/, renamed);
    assert.match(
      await call('runtime_inspect', { op: 'property', nodePath: '/root/Main/Far', property: 'text' }),
      /"value": "Farther"/,
    );
    assert.match(
      await call('runtime_invoke', { op: 'set', nodePath: '%Gone', property: 'text', value: 'x' }),
      /Node not found: %Gone\. A unique name is looked up in the current scene, \/root\/Main, whose unique names are %Far\./,
    );
    assert.match(
      await call('runtime_wait', { op: 'signal', timeoutMs: 100 }),
      /runtime_wait signal needs nodePath and signal, or the watch an earlier runtime_wait watch answered\./,
    );

    const pidOf = /"pid": (\d+)/.exec(started)?.[1];
    assert.ok(pidOf !== undefined, started);
    assert.match(await call('editor_run', { op: 'stop' }), /"stopped": true/);
    // After its own stop, the server says the run it started ended and how, rather than the
    // sentence a project that never ran a game is given.
    const after = await call('runtime_inspect', { op: 'tree', nodePath: '/root' });
    assert.match(
      after,
      new RegExp(
        `No game with the runtime addon is running: the game this server started \\(pid ${pidOf}\\) ended \\d+s ago, and this server (asked it to close|ended it through the keeper holding it|signalled it)\\. editor_output has what it printed, and editor_run start runs it again\\.`,
      ),
      after,
    );
    assert.doesNotMatch(after, /play the project from the editor/, after);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

/**
 * A pointer answer from a game on gdharness's own desktop says what does not follow the pointer.
 *
 * Reported from game-a: the engine asks Windows where the pointer is for the root
 * window, GetCursorPos refuses a process on a desktop that is not in use (measured: false, access
 * denied, the point unwritten), the engine does not check, and get_mouse_position() read x 836852416
 * after a motion to 1310. Measured here too, at -698365248 after a motion to 300, while the tooltip
 * opened beside the injected pointer. Nothing can put a pointer there, so the answer says so.
 * The name of the desktop reaches the game through the keeper, which is what is exercised: a
 * windowed run on Windows is started there, and a headless run, started nowhere, answers the same
 * motion without the note.
 */
export async function testAPointerOnTheHiddenDesktopIsNoted(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('pointer note regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-pointer-note-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-pointer-note-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  const games = new MetProcesses();
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Pointer"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[sub_resource type="BoxMesh" id="box"]\n\n' +
        '[node name="Main" type="Control"]\n\n' +
        '[node name="Go" type="Button" parent="."]\noffset_right = 30.0\noffset_bottom = 20.0\ntext = "Go"\n\n' +
        '[node name="Camera" type="Camera3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 4)\ncurrent = true\n\n' +
        '[node name="Box" type="MeshInstance3D" parent="."]\nmesh = SubResource("box")\n',
    );
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await server.initialize('regression-test');
    // Each pointer op, since each builds its own answer.
    const pointed = async (): Promise<unknown[]> => {
      const answers: unknown[] = [];
      for (const args of [
        { op: 'mouse_motion', x: 20, y: 10 },
        { op: 'mouse_click', x: 20, y: 10 },
        { op: 'click', nodePath: '/root/Main/Go' },
        { op: 'click', nodePath: '/root/Main/Box' },
      ]) {
        const answer = parseTextContent(
          await server.request('tools/call', { name: 'runtime_input', arguments: args }),
        );
        assert.ok(
          ['input_injected', 'clicked'].includes(String(get(answer, 'type'))),
          `${args.op}: ${JSON.stringify(answer)}`,
        );
        answers.push(answer);
      }
      return answers;
    };
    const moved = async (headless: boolean): Promise<unknown[]> => {
      const started = parseTextContent(
        await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: { projectPath: project, op: 'start', headless, runtimeWaitMs: WINDOWED_BOOT_MS },
          },
          WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
      await games.meet(asNumber(get(started, 'runtime', 'pid')));
      const answers = await pointed();
      await stopItsRun(server);
      return answers;
    };
    for (const answer of await moved(true)) {
      assert.deepEqual(
        [get(answer, 'pointer_note'), get(answer, 'pointer_on_hidden_desktop')],
        [undefined, undefined],
        `a headless run is on no desktop: ${JSON.stringify(answer)}`,
      );
    }
    if (process.platform !== 'win32') {
      console.log('pointer note regression: the desktop half runs on Windows alone, where desktops are');
      return;
    }
    // Every answer marked, and the explanation on the first of the run alone (#893): four hundred
    // characters on each of dozens of calls was most of what a session read back.
    const windowed = await moved(false);
    for (const [index, answer] of windowed.entries()) {
      assert.equal(
        get(answer, 'pointer_on_hidden_desktop'),
        true,
        `a windowed run on gdharness's desktop marks every pointer answer: ${JSON.stringify(answer)}`,
      );
      if (index === 0) {
        assert.match(
          String(get(answer, 'pointer_note')),
          /^This game is on gdharness's own desktop, where Windows refuses to say where the pointer is/,
          `and explains it on the first: ${JSON.stringify(answer)}`,
        );
      } else {
        assert.equal(
          get(answer, 'pointer_note'),
          undefined,
          `and only on the first: ${JSON.stringify(answer)}`,
        );
      }
    }
  } finally {
    await games.end();
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

/** A key let go of names the actions its press held, not every one bound to it with a modifier. */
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

/**
 * Plays a scratch project headless with the runtime addon and hands the body a tool caller.
 *
 * `scene` is the whole main scene, whose root script is `main.gd` in `files`. `input` is the text
 * of a `[input]` section. The run is stopped and every process it left is swept on the way out.
 */
async function withAHeadlessProbeGame(
  prefix: string,
  scene: string,
  files: Record<string, string>,
  body: (
    call: (tool: string, args: Record<string, unknown>) => Promise<unknown>,
    said: (tool: string, args: Record<string, unknown>) => Promise<string>,
  ) => Promise<void>,
): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log(`${prefix} regression skipped (Godot not found)`);
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), `gdharness-${prefix}-`));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), `gdharness-${prefix}-rt-`));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  const games = new MetProcesses();
  try {
    writeFileSync(
      join(project, 'project.godot'),
      `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Probe"\n` +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(join(project, 'main.tscn'), scene);
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(project, name), content);
    }
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      { recursive: true },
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
    await body(
      async (tool, args) =>
        parseTextContent(
          await server.request('tools/call', { name: tool, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        ),
      async (tool, args) =>
        textOf(await server.request('tools/call', { name: tool, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ??
        '',
    );
    await stopItsRun(server);
  } finally {
    await games.end();
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

const PROBE_SCENE_HEAD =
  '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
  '[node name="Main" type="Control"]\nscript = ExtResource("1")\n\n';

/**
 * Typing replaces a field's text or adds at the caret, and a secret field answers its mask.
 *
 * The answer names the field the characters landed in and what it then holds, read back from the
 * field. The game's own reading of both fields is compared, so a mask in the answer is not a mask
 * in the field.
 */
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

      // A click says where it moved the focus, so typing next is known to land there.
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

/**
 * A physics query's parameters are built from their class and properties. intersect_point takes a
 * PhysicsPointQueryParameters2D, which the game holds none of to name by path, so no call could ask
 * whether a point hits a collision shape.
 */
export async function testAQueryObjectIsBuiltFromItsProperties(): Promise<void> {
  await withAHeadlessProbeGame(
    'query-object',
    '[gd_scene load_steps=2 format=3]\n\n[sub_resource type="RectangleShape2D" id="box"]\nsize = Vector2(32, 32)\n\n' +
      '[node name="Main" type="Node2D"]\n\n' +
      '[node name="Wall" type="StaticBody2D" parent="."]\nposition = Vector2(100, 100)\n\n' +
      '[node name="Shape" type="CollisionShape2D" parent="Wall"]\nshape = SubResource("box")\n',
    { 'wide.tres': '[gd_resource type="CircleShape2D" format=3]\n\n[resource]\nradius = 200.0\n' },
    async (call, said) => {
      await call('runtime_wait', { op: 'frames', frames: 3 });
      const asked = (argument: unknown): Record<string, unknown> => ({
        op: 'call',
        nodePath: '/root/Main',
        method: 'get_world_2d():direct_space_state:intersect_point',
        args: [argument],
      });
      const at = (position: unknown): Record<string, unknown> =>
        asked({ _type: 'PhysicsPointQueryParameters2D', position });
      const hit = await call('runtime_invoke', at({ x: 100, y: 100 }));
      const hits = get(hit, 'result');
      assert.ok(Array.isArray(hits) && hits.length === 1, JSON.stringify(hit));
      assert.match(JSON.stringify(hits), /\/root\/Main\/Wall/, JSON.stringify(hit));
      const missed = await call('runtime_invoke', at({ x: 300, y: 300 }));
      assert.deepEqual(get(missed, 'result'), [], JSON.stringify(missed));

      const misnamed = await said(
        'runtime_invoke',
        asked({ _type: 'PhysicsPointQueryParameters2D', place: { x: 1, y: 1 } }),
      );
      assert.match(misnamed, /argument 1: PhysicsPointQueryParameters2D has no property place/, misnamed);
      const unfitting = await said('runtime_invoke', at('left'));
      assert.match(unfitting, /argument 1: PhysicsPointQueryParameters2D\.position holds Vector2/, unfitting);
      const bare = await said('runtime_invoke', asked({ position: { x: 1, y: 1 } }));
      assert.match(bare, /is built from \{"_type": its class, and its properties\}/, bare);
      const node = await said('runtime_invoke', asked({ _type: 'Node2D' }));
      assert.match(
        node,
        /a node is named by its path, such as \/root\/Main\/Player, and the Node2D given has none/,
        node,
      );
      // A resource is the game's to make or load, so one is named by its file and never built.
      const shape = await said('runtime_invoke', asked({ _type: 'RectangleShape2D', size: { x: 1, y: 1 } }));
      assert.match(
        shape,
        /a resource is named by the res:\/\/ path of its file, and the RectangleShape2D given has none/,
        shape,
      );

      // Inside a query being built, its shape is part of the query and is built with it. The shape
      // sits at the origin, so a radius of 200 reaches the wall at (100, 100) and one of 50 does not.
      const overlapping = (circle: unknown): Record<string, unknown> => ({
        op: 'call',
        nodePath: '/root/Main',
        method: 'get_world_2d():direct_space_state:intersect_shape',
        args: [{ _type: 'PhysicsShapeQueryParameters2D', shape: circle }],
      });
      const reaching = await call('runtime_invoke', overlapping({ _type: 'CircleShape2D', radius: 200 }));
      assert.match(JSON.stringify(get(reaching, 'result')), /\/root\/Main\/Wall/, JSON.stringify(reaching));
      const short = await call('runtime_invoke', overlapping({ _type: 'CircleShape2D', radius: 50 }));
      assert.deepEqual(get(short, 'result'), [], JSON.stringify(short));
      // One naming its file is the game's, loaded from there rather than built.
      const filed = await call('runtime_invoke', overlapping({ _type: 'Resource', path: 'res://wide.tres' }));
      assert.match(JSON.stringify(get(filed, 'result')), /\/root\/Main\/Wall/, JSON.stringify(filed));
      const typed = await call(
        'runtime_invoke',
        overlapping({ _type: 'CircleShape2D', path: 'res://wide.tres' }),
      );
      assert.match(JSON.stringify(get(typed, 'result')), /\/root\/Main\/Wall/, JSON.stringify(typed));
      const mistyped = await said(
        'runtime_invoke',
        overlapping({ _type: 'RectangleShape2D', path: 'res://wide.tres' }),
      );
      assert.match(
        mistyped,
        /res:\/\/wide\.tres holds a CircleShape2D, not the RectangleShape2D given/,
        mistyped,
      );
    },
  );
}

/**
 * A joypad motion reaches the game as an InputEventJoypadMotion and moves the axis it names.
 *
 * Two axes on two devices, one named and one numbered, so the device, the axis and the value are
 * each read from the call and none from a default.
 */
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

/** Shift, Ctrl and Alt on a key press arrive on the InputEventKey the game receives. */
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

/** Words on a hidden node meet a wait only when it counts hidden nodes. */
export async function testAWaitForWordsCountsHiddenNodesOnlyWhenAsked(): Promise<void> {
  await withAHeadlessProbeGame(
    'wait-hidden',
    PROBE_SCENE_HEAD +
      '[node name="Shown" type="Label" parent="."]\ntext = "Plainly visible"\n\n' +
      '[node name="Tucked" type="Label" parent="."]\nvisible = false\ntext = "Tucked away"\n',
    { 'main.gd': 'extends Control\n' },
    async (call) => {
      const wait = (says: string, extra: Record<string, unknown>): Promise<unknown> =>
        call('runtime_wait', { op: 'until', nodePath: '/root/Main', says, timeoutMs: 1500, ...extra });
      const shown = await wait('Plainly visible', {});
      assert.equal(get(shown, 'met'), true, `words on a shown node are met: ${JSON.stringify(shown)}`);
      const unseen = await wait('Tucked away', {});
      assert.equal(get(unseen, 'met'), false, `a hidden node's words are not met: ${JSON.stringify(unseen)}`);
      assert.match(String(get(unseen, 'unseen_note')), /Tucked away|hidden/u, JSON.stringify(unseen));
      const counted = await wait('Tucked away', { includeHidden: true });
      assert.equal(get(counted, 'met'), true, `with includeHidden they are: ${JSON.stringify(counted)}`);
    },
  );
}

/** A call's `properties` reads the object it answered with, in the same answer. */
export async function testACallReadsThePropertiesOfWhatItReturned(): Promise<void> {
  await withAHeadlessProbeGame(
    'call-properties',
    PROBE_SCENE_HEAD,
    {
      'main.gd': 'extends Control\n\nfunc make_lamp() -> Object:\n\treturn preload("res://lamp.gd").new()\n',
      'lamp.gd': 'extends RefCounted\n\nvar label: String = "lamp"\nvar weight: int = 3\n',
    },
    async (call) => {
      const make = (extra: Record<string, unknown>): Promise<unknown> =>
        call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'make_lamp', ...extra });
      const bare = await make({});
      assert.equal(get(bare, 'type'), 'method_result', JSON.stringify(bare));
      assert.equal(
        get(bare, 'result_properties'),
        undefined,
        `without properties none are read: ${JSON.stringify(bare)}`,
      );
      const some = await make({ properties: ['weight'] });
      assert.deepEqual(get(some, 'result_properties'), { weight: 3 }, JSON.stringify(some));
      const every = await make({ properties: true });
      assert.deepEqual(
        get(every, 'result_properties'),
        { label: 'lamp', weight: 3 },
        `true reads every variable the script declares: ${JSON.stringify(every)}`,
      );
      const missing = await make({ properties: ['weight', 'colour'] });
      assert.equal(get(missing, 'result_properties', 'weight'), 3, JSON.stringify(missing));
      assert.match(
        JSON.stringify(get(missing, 'result_properties_missing')),
        /colour/u,
        JSON.stringify(missing),
      );
    },
  );
}
