import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, asNumber, get, plainFloats } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import {
  ENGINE_CALL_TIMEOUT_MS,
  stopItsRun,
  WINDOWED_BOOT_MS,
  windowedRunRefused,
} from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAClickReachesAControlInAScaledWindow(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('scaled window click regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-scaled-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-scaled-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Scaled"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Control\n\nvar pressed: Dictionary[String, int] = {}\n\n\n' +
        'func _ready() -> void:\n' +
        '\tfor button: Button in [$Scaled/Press, $Scaled/Inner/Deep, $Plain/Flat, $Box/View/Boxed/Held]:\n' +
        '\t\tbutton.pressed.connect(func() -> void: pressed[button.name] = pressed.get(button.name, 0) + 1)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Control"]\nscript = ExtResource("1")\n\n' +
        '[node name="Scaled" type="Window" parent="."]\nposition = Vector2i(30, 30)\nsize = Vector2i(600, 900)\n' +
        'content_scale_factor = 3.0\n\n' +
        '[node name="Press" type="Button" parent="Scaled"]\noffset_left = 50.0\noffset_top = 20.0\noffset_right = 90.0\noffset_bottom = 36.0\n\n' +
        '[node name="Inner" type="Window" parent="Scaled"]\nposition = Vector2i(10, 150)\nsize = Vector2i(100, 80)\ncontent_scale_factor = 2.0\n\n' +
        '[node name="Deep" type="Button" parent="Scaled/Inner"]\noffset_left = 5.0\noffset_top = 5.0\noffset_right = 25.0\noffset_bottom = 15.0\n\n' +
        '[node name="Plain" type="Window" parent="."]\nposition = Vector2i(700, 30)\nsize = Vector2i(200, 100)\n\n' +
        '[node name="Flat" type="Button" parent="Plain"]\noffset_left = 10.0\noffset_top = 10.0\noffset_right = 50.0\noffset_bottom = 26.0\n\n' +
        '[node name="Box" type="SubViewportContainer" parent="."]\noffset_left = 900.0\noffset_top = 300.0\noffset_right = 1100.0\noffset_bottom = 500.0\n\n' +
        '[node name="View" type="SubViewport" parent="Box"]\nsize = Vector2i(200, 200)\ngui_embed_subwindows = true\nhandle_input_locally = false\n\n' +
        '[node name="Boxed" type="Window" parent="Box/View"]\nposition = Vector2i(20, 60)\nsize = Vector2i(100, 100)\ncontent_scale_factor = 2.0\n\n' +
        '[node name="Held" type="Button" parent="Box/View/Boxed"]\noffset_left = 5.0\noffset_top = 5.0\noffset_right = 25.0\noffset_bottom = 15.0\n',
    );
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    await server.initialize('regression-test');
    const call = async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<{ parsed: unknown; said: string }> => {
      const response = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
      return { parsed: parseTextContent(response), said: textOf(response) ?? '' };
    };
    const started = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    assert.equal(get(started.parsed, 'runtime', 'listening'), true, started.said);

    const at = async (nodePath: string): Promise<{ x: number; y: number }> => {
      const read = await call('runtime_inspect', { op: 'property', nodePath, property: 'position' });
      return { x: asNumber(get(read.parsed, 'value', 'x')), y: asNumber(get(read.parsed, 'value', 'y')) };
    };
    const scaled = await at('/root/Main/Scaled');
    const inner = await at('/root/Main/Scaled/Inner');
    const plain = await at('/root/Main/Plain');
    const boxed = await at('/root/Main/Box/View/Boxed');
    const cases: [string, string, Record<string, number>][] = [
      ['/root/Main/Scaled/Inner/Deep', 'Deep', { x: inner.x + 10, y: inner.y + 10, w: 40, h: 20 }],
      ['/root/Main/Scaled/Press', 'Press', { x: scaled.x + 150, y: scaled.y + 60, w: 120, h: 48 }],
      ['/root/Main/Plain/Flat', 'Flat', { x: plain.x + 10, y: plain.y + 10, w: 40, h: 16 }],
      [
        '/root/Main/Box/View/Boxed/Held',
        'Held',
        { x: 900 + boxed.x + 10, y: 300 + boxed.y + 10, w: 40, h: 20 },
      ],
    ];
    for (const [nodePath, name, drawn] of cases) {
      const rect = await call('runtime_inspect', { op: 'rect', nodePath });
      const read: Record<string, unknown> = {
        x: get(rect.parsed, 'window', 'position', 'x'),
        y: get(rect.parsed, 'window', 'position', 'y'),
        w: get(rect.parsed, 'window', 'size', 'x'),
        h: get(rect.parsed, 'window', 'size', 'y'),
      };
      for (const [side, wanted] of Object.entries(drawn)) {
        assert.ok(
          Math.abs(asNumber(read[side], rect.said) - wanted) < 0.5,
          `${nodePath} is drawn with ${side} ${wanted} in the window's pixels: ${rect.said}`,
        );
      }
      const clicked = await call('runtime_input', { op: 'click', nodePath });
      assert.equal(get(clicked.parsed, 'landed'), true, clicked.said);
      const counted = await call('runtime_inspect', {
        op: 'property',
        nodePath: '/root/Main',
        property: 'pressed',
      });
      assert.equal(get(counted.parsed, 'value', name), 1, `${nodePath} pressed once: ${counted.said}`);
    }
    const covered = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Scaled/Inner/Deep' });
    assert.equal(get(covered.parsed, 'landed'), false, covered.said);
    assert.equal(
      get(covered.parsed, 'why_not_landed'),
      '/root/Main/Scaled is drawn over it at the point clicked',
      covered.said,
    );
    const after = await call('runtime_inspect', {
      op: 'property',
      nodePath: '/root/Main',
      property: 'pressed',
    });
    assert.equal(get(after.parsed, 'value', 'Deep'), 1, `and Deep was not pressed again: ${after.said}`);
    await stopItsRun(server);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

export async function testAPointerAimsInsideANamedNode(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('pointer inside a named node regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-aimed-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-aimed-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Aimed"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        '[display]\n\nwindow/size/viewport_width=640\nwindow/size/viewport_height=360\n' +
        'window/size/borderless=true\nwindow/size/no_focus=true\n\n' +
        '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
    );
    writeFileSync(
      join(project, 'drawn.gd'),
      [
        'extends Control',
        '',
        'var presses: Array = []',
        'var motions: Array = []',
        '',
        '',
        'func _gui_input(event: InputEvent) -> void:',
        '\tvar press: InputEventMouseButton = event as InputEventMouseButton',
        '\tif press != null and press.pressed:',
        '\t\tpresses.append([press.position.x, press.position.y])',
        '\tvar motion: InputEventMouseMotion = event as InputEventMouseMotion',
        '\tif motion != null:',
        '\t\tmotions.append([motion.position.x, motion.position.y])',
        '',
        '',
        'func record() -> Dictionary:',
        '\treturn {"presses": presses, "motions": motions}',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'main.gd'),
      [
        'extends Control',
        '',
        '',
        'func _ready() -> void:',
        "\t# A layer that is a node's internal child, as a game adds one, under a Node2D in a scaled",
        "\t# Control, which the layer's own transform leaves out; its button is over Lower.",
        '\tvar layer: CanvasLayer = CanvasLayer.new()',
        '\tlayer.name = "Layer"',
        '\tlayer.layer = 64',
        '\tvar reader: Control = Control.new()',
        '\treader.name = "Reader"',
        '\treader.position = Vector2(40, 270)',
        '\treader.size = Vector2(160, 60)',
        '\treader.mouse_filter = Control.MOUSE_FILTER_IGNORE',
        '\tvar upper: Button = Button.new()',
        '\tupper.name = "Upper"',
        '\tupper.text = "Upper"',
        '\tupper.set_script(load("res://drawn.gd"))',
        '\tupper.size = Vector2(160, 60)',
        '\treader.add_child(upper, false, Node.INTERNAL_MODE_FRONT)',
        '\tlayer.add_child(reader)',
        '\t$Scaled/Plane.add_child(layer, false, Node.INTERNAL_MODE_BACK)',
        "\t# A container showing a SubViewport that is the container's internal child.",
        '\tvar box: SubViewportContainer = SubViewportContainer.new()',
        '\tbox.name = "Box"',
        '\tbox.stretch = true',
        '\tbox.position = Vector2(220, 260)',
        '\tbox.size = Vector2(100, 80)',
        '\tvar shown: SubViewport = SubViewport.new()',
        '\tshown.name = "Shown"',
        '\tvar boxed: Control = Control.new()',
        '\tboxed.name = "Boxed"',
        '\tboxed.set_script(load("res://drawn.gd"))',
        '\tboxed.size = Vector2(100, 80)',
        '\tshown.add_child(boxed)',
        '\tbox.add_child(shown, false, Node.INTERNAL_MODE_FRONT)',
        '\tadd_child(box)',
        '\tif DisplayServer.get_name() == "headless":',
        '\t\treturn',
        "\t# A native window beside the game's, which the game's window pixels cannot reach.",
        '\tvar screen: Rect2i = DisplayServer.screen_get_usable_rect()',
        '\tget_window().position = Vector2i(screen.end.x - 660, screen.position.y + 16)',
        '\tvar native: Window = Window.new()',
        '\tnative.name = "Native"',
        '\tnative.borderless = true',
        '\tnative.unfocusable = true',
        '\tnative.size = Vector2i(200, 100)',
        '\tnative.position = Vector2i(screen.end.x - 880, screen.position.y + 16)',
        '\tvar drawn: Control = Control.new()',
        '\tdrawn.name = "Drawn"',
        '\tdrawn.set_script(load("res://drawn.gd"))',
        '\tdrawn.size = Vector2(200, 100)',
        '\tnative.add_child(drawn)',
        "\t# Embedding cannot change while a window is shown, and the embedded one is the headless half's.",
        '\t$Popup.free()',
        '\tget_tree().root.gui_embed_subwindows = false',
        '\tadd_child(native)',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=3 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n' +
        '[ext_resource type="Script" path="res://drawn.gd" id="2"]\n\n' +
        '[node name="Main" type="Control"]\noffset_right = 640.0\noffset_bottom = 360.0\nmouse_filter = 2\nscript = ExtResource("1")\n\n' +
        '[node name="Plain" type="Node" parent="."]\n\n' +
        '[node name="Holder" type="Control" parent="."]\noffset_left = 20.0\noffset_top = 10.0\noffset_right = 20.0\noffset_bottom = 10.0\nscale = Vector2(0.5, 0.5)\nmouse_filter = 2\n\n' +
        '[node name="Drawn" type="Control" parent="Holder"]\noffset_right = 600.0\noffset_bottom = 230.0\nscript = ExtResource("2")\n\n' +
        '[node name="Cover" type="Control" parent="."]\noffset_left = 250.0\noffset_top = 10.0\noffset_right = 320.0\noffset_bottom = 60.0\n\n' +
        '[node name="Away" type="Button" parent="."]\noffset_left = -400.0\noffset_top = 20.0\noffset_right = -300.0\noffset_bottom = 60.0\ntext = "Away"\n\n' +
        '[node name="Lower" type="Button" parent="."]\noffset_left = 40.0\noffset_top = 270.0\noffset_right = 200.0\noffset_bottom = 330.0\ntext = "Lower"\nscript = ExtResource("2")\n\n' +
        '[node name="Scaled" type="Control" parent="."]\noffset_left = 10.0\noffset_top = 250.0\noffset_right = 10.0\noffset_bottom = 250.0\nscale = Vector2(2, 2)\nmouse_filter = 2\n\n' +
        '[node name="Plane" type="Node2D" parent="Scaled"]\n\n' +
        '[node name="Popup" type="Window" parent="."]\nposition = Vector2i(330, 150)\nsize = Vector2i(300, 200)\nunfocusable = true\ncontent_scale_factor = 2.0\n\n' +
        '[node name="Inside" type="Control" parent="Popup"]\noffset_right = 300.0\noffset_bottom = 200.0\nscript = ExtResource("2")\n',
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
    const record = async (nodePath: string): Promise<{ presses: unknown[]; motions: unknown[] }> => {
      const read = plainFloats(await call('runtime_invoke', { op: 'call', nodePath, method: 'record' }));
      return {
        presses: asArray(get(read, 'result', 'presses'), `presses recorded on ${nodePath}`),
        motions: asArray(get(read, 'result', 'motions'), `motions recorded on ${nodePath}`),
      };
    };
    const run = async (headless: boolean): Promise<void> => {
      const how = headless ? 'headless' : 'windowed';
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless,
        runtimeWaitMs: headless ? 30_000 : WINDOWED_BOOT_MS,
      });
      assert.equal(get(started, 'runtime', 'listening'), true, `${how}: ${JSON.stringify(started)}`);
      const drawn = '/root/Main/Holder/Drawn';

      const clicked = await call('runtime_input', { op: 'click', nodePath: drawn, x: 157, y: 186 });
      const clickedShown = `${how}: ${JSON.stringify(clicked)}`;
      assert.equal(get(clicked, 'landed'), true, clickedShown);
      assert.deepEqual(
        get(clicked, 'position'),
        { x: 98.5, y: 103, _type: 'Vector2' },
        `in the window's pixels: ${clickedShown}`,
      );
      assert.deepEqual((await record(drawn)).presses, [[157, 186]], `${how}: click pressed the point named`);

      const mouse = await call('runtime_input', { op: 'mouse_click', nodePath: drawn, x: 442, y: 186 });
      const mouseShown = `${how}: ${JSON.stringify(mouse)}`;
      assert.equal(get(mouse, 'path'), drawn, mouseShown);
      assert.deepEqual(get(mouse, 'position'), [241, 103], `in the window's pixels: ${mouseShown}`);
      assert.equal(get(mouse, 'window'), undefined, `the game's own window: ${mouseShown}`);
      assert.equal(get(mouse, 'hovered'), drawn, mouseShown);
      assert.equal(get(mouse, 'press_went_to'), drawn, mouseShown);
      assert.equal(get(mouse, 'landed'), true, mouseShown);
      assert.deepEqual(
        (await record(drawn)).presses,
        [
          [157, 186],
          [442, 186],
        ],
        `${how}: mouse_click pressed the point named`,
      );

      const moved = await call('runtime_input', { op: 'mouse_motion', nodePath: drawn, x: 157, y: 186 });
      assert.deepEqual(get(moved, 'position'), [98.5, 103], `${how}: ${JSON.stringify(moved)}`);
      assert.equal(get(moved, 'hovered'), drawn, `${how}: the motion says what it left the pointer over`);
      assert.deepEqual(
        (await record(drawn)).motions.at(-1),
        [157, 186],
        `${how}: the motion reached the point`,
      );

      const dragged = await call('runtime_input', {
        op: 'mouse_drag',
        nodePath: drawn,
        x: 30,
        y: 180,
        toX: 280,
        toY: 190,
        frames: 4,
      });
      assert.deepEqual(get(dragged, 'from'), [35, 100], `${how}: ${JSON.stringify(dragged)}`);
      assert.equal(get(dragged, 'hovered'), drawn, `${how}: and the drag: ${JSON.stringify(dragged)}`);
      assert.equal(get(dragged, 'press_went_to'), drawn, `${how}: ${JSON.stringify(dragged)}`);
      assert.equal(get(dragged, 'landed'), true, `${how}: ${JSON.stringify(dragged)}`);
      const away = await call('runtime_input', { op: 'mouse_motion', x: 600, y: 20 });
      assert.equal(get(away, 'hovered'), null, `${how}: over nothing: ${JSON.stringify(away)}`);
      const afterDrag = await record(drawn);
      assert.deepEqual(afterDrag.presses.at(-1), [30, 180], `${how}: the drag pressed where it was named`);
      assert.deepEqual(afterDrag.motions.at(-1), [280, 190], `${how}: and moved to where it ends`);

      const covered = await call('runtime_input', { op: 'mouse_click', nodePath: drawn, x: 500, y: 50 });
      const coveredShown = `${how}: ${JSON.stringify(covered)}`;
      assert.equal(get(covered, 'path'), drawn, coveredShown);
      assert.equal(get(covered, 'press_went_to'), '/root/Main/Cover', coveredShown);
      assert.equal(get(covered, 'landed'), false, coveredShown);
      const coverDrag = await call('runtime_input', {
        op: 'mouse_drag',
        nodePath: drawn,
        x: 500,
        y: 50,
        toX: 560,
        toY: 80,
        frames: 2,
      });
      const coverDragShown = `${how}: ${JSON.stringify(coverDrag)}`;
      assert.equal(get(coverDrag, 'press_went_to'), '/root/Main/Cover', coverDragShown);
      assert.equal(get(coverDrag, 'landed'), false, coverDragShown);
      assert.equal(
        (await record(drawn)).presses.length,
        afterDrag.presses.length,
        `${how}: neither press reached Drawn`,
      );

      const upper = '/root/Main/Scaled/Plane/Layer/Reader/Upper';
      const layered = await call('runtime_input', { op: 'mouse_click', nodePath: upper, x: 80, y: 30 });
      const layeredShown = `${how}: ${JSON.stringify(layered)}`;
      assert.deepEqual(get(layered, 'position'), [120, 300], layeredShown);
      assert.equal(get(layered, 'press_went_to'), upper, layeredShown);
      assert.equal(get(layered, 'hovered'), upper, layeredShown);
      assert.equal(get(layered, 'landed'), true, layeredShown);
      assert.deepEqual(
        (await record(upper)).presses,
        [[80, 30]],
        `${how}: the layer's button took the press`,
      );
      assert.deepEqual((await record('/root/Main/Lower')).presses, [], `${how}: the button under it did not`);
      const boxed = '/root/Main/Box/Shown/Boxed';
      const inBox = await call('runtime_input', { op: 'mouse_click', nodePath: boxed, x: 30, y: 20 });
      const inBoxShown = `${how}: ${JSON.stringify(inBox)}`;
      assert.deepEqual(get(inBox, 'position'), [250, 280], inBoxShown);
      assert.equal(get(inBox, 'press_went_to'), boxed, inBoxShown);
      assert.equal(get(inBox, 'hovered'), boxed, inBoxShown);
      assert.deepEqual((await record(boxed)).presses, [[30, 20]], `${how}: the shown control took the press`);
      const offered = textOf(
        await server.request(
          'tools/call',
          { name: 'runtime_input', arguments: { op: 'click', says: 'Away' } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.match(offered ?? '', /The buttons on screen say [^.]*"Upper"/, `${how}: ${offered}`);

      if (headless) {
        const inPopup = await call('runtime_input', {
          op: 'mouse_click',
          nodePath: '/root/Main/Popup',
          x: 50,
          y: 60,
        });
        const inPopupShown = JSON.stringify(inPopup);
        assert.deepEqual(get(inPopup, 'position'), [380, 210], inPopupShown);
        assert.equal(get(inPopup, 'hovered'), '/root/Main/Popup/Inside', inPopupShown);
        assert.equal(get(inPopup, 'press_went_to'), '/root/Main/Popup/Inside', inPopupShown);
        assert.equal(get(inPopup, 'landed'), undefined, `a Window is not a control: ${inPopupShown}`);
        assert.deepEqual((await record('/root/Main/Popup/Inside')).presses, [[25, 30]], 'inside the window');
      }

      const plain = textOf(
        await server.request(
          'tools/call',
          {
            name: 'runtime_input',
            arguments: { op: 'mouse_motion', nodePath: '/root/Main/Plain', x: 1, y: 1 },
          },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.match(
        plain ?? '',
        /\/root\/Main\/Plain is a Node, and the points are in a Control's, a Node2D's or a Window's own space/,
        `${how}: ${plain}`,
      );
      const half = textOf(
        await server.request(
          'tools/call',
          { name: 'runtime_input', arguments: { op: 'click', nodePath: drawn, x: 10 } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.match(half ?? '', /x and y are both needed/, `${how}: ${half}`);

      if (!headless) {
        const native = '/root/Main/Native/Drawn';
        const there = await call('runtime_input', { op: 'mouse_click', nodePath: native, x: 150, y: 80 });
        const thereShown = JSON.stringify(there);
        assert.equal(get(there, 'window'), '/root/Main/Native', thereShown);
        assert.deepEqual(get(there, 'position'), [150, 80], thereShown);
        const hovered = await call('runtime_input', { op: 'mouse_motion', nodePath: native, x: 40, y: 20 });
        assert.equal(get(hovered, 'window'), '/root/Main/Native', JSON.stringify(hovered));
        assert.equal(get(hovered, 'hovered'), native, JSON.stringify(hovered));
        const pressed = await call('runtime_input', { op: 'click', nodePath: native, x: 170, y: 30 });
        assert.equal(get(pressed, 'landed'), true, JSON.stringify(pressed));
        const nativeRecord = await record(native);
        assert.deepEqual(
          nativeRecord.presses,
          [
            [150, 80],
            [170, 30],
          ],
          `the native window's control pressed at each point named: ${JSON.stringify(nativeRecord)}`,
        );
        assert.ok(
          nativeRecord.motions.some((at) => JSON.stringify(at) === '[40,20]'),
          `and given the motion: ${JSON.stringify(nativeRecord)}`,
        );
      }
      await stopItsRun(server);
    };
    await run(true);
    const refused = windowedRunRefused();
    if (refused === null) {
      await run(false);
    } else {
      console.log(`pointer inside a named node: the windowed half skipped (${refused})`);
    }
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}
