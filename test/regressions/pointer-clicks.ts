import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, get } from '../support/json.js';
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

export async function testADoubleClickPressesTwice(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('double click regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-double-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-double-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Double"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Control\n\nvar presses: Array[bool] = []\nvar pressed_times: int = 0\n\n\n' +
        'func _ready() -> void:\n\t$Twice.pressed.connect(func() -> void: pressed_times += 1)\n\n\n' +
        'func _input(event: InputEvent) -> void:\n' +
        '\tvar button: InputEventMouseButton = event as InputEventMouseButton\n' +
        '\tif button != null and button.pressed:\n\t\tpresses.append(button.double_click)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Control"]\noffset_right = 200.0\noffset_bottom = 200.0\nscript = ExtResource("1")\n\n' +
        '[node name="Twice" type="Button" parent="."]\noffset_right = 60.0\noffset_bottom = 30.0\ntext = "Twice"\n',
    );
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    await server.initialize('regression-test');
    const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
      parseTextContent(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS));
    const started = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
    const read = async (property: string): Promise<unknown> =>
      get(await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property }), 'value');

    const single = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Twice' });
    assert.equal(get(single, 'landed'), true, JSON.stringify(single));
    assert.deepEqual(await read('presses'), [false], 'a click is one press');
    assert.equal(await read('pressed_times'), 1, 'and presses the button once');

    const twice = await call('runtime_input', {
      op: 'click',
      nodePath: '/root/Main/Twice',
      doubleClick: true,
    });
    assert.equal(get(twice, 'double'), true, JSON.stringify(twice));
    assert.deepEqual(
      await read('presses'),
      [false, false, true],
      'a double click is a press, then a second press marked double_click',
    );
    assert.equal(await read('pressed_times'), 3, 'and presses the button twice, as a player would');

    const atAPoint = await call('runtime_input', { op: 'mouse_click', x: 20, y: 10, doubleClick: true });
    assert.equal(get(atAPoint, 'double'), true, JSON.stringify(atAPoint));
    assert.deepEqual(
      await read('presses'),
      [false, false, true, false, true],
      'a double click at a point arrives the same way',
    );
    assert.equal(await read('pressed_times'), 5, JSON.stringify(atAPoint));
    await stopItsRun(server);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

export async function testAClickInAWindowNothingEnteredPresses(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('click in a window nothing entered regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unentered-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unentered-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Unentered"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        '[display]\n\nwindow/size/viewport_width=64\nwindow/size/viewport_height=64\n' +
        'window/size/borderless=true\nwindow/size/no_focus=true\nwindow/subwindows/embed_subwindows=false\n\n' +
        '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      [
        'extends Control',
        '',
        'var pressed: Array[String] = []',
        'var entered: Array[String] = []',
        'var left: Array[String] = []',
        '',
        '',
        'func _ready() -> void:',
        '\t# A headless engine embeds whatever the project says, and nothing is shown yet to refuse it.',
        '\tget_tree().root.gui_embed_subwindows = false',
        '\tvar buttons: Array[Button] = [$Yes, $No, $Covered]',
        '\tif DisplayServer.get_name() != "headless":',
        '\t\tvar screen: Rect2i = DisplayServer.screen_get_usable_rect()',
        '\t\tget_window().position = Vector2i(screen.end.x - 80, screen.position.y + 16)',
        '\t\tvar second: Window = Window.new()',
        '\t\tsecond.name = "Second"',
        '\t\tsecond.borderless = true',
        '\t\tsecond.unfocusable = true',
        '\t\tsecond.size = Vector2i(64, 128)',
        '\t\tsecond.position = Vector2i(screen.end.x - 160, screen.position.y + 16)',
        '\t\tvar other: Button = Button.new()',
        '\t\tother.name = "Other"',
        '\t\tother.text = "O"',
        '\t\tother.position = Vector2(4, 4)',
        '\t\tother.size = Vector2(56, 40)',
        '\t\tsecond.add_child(other)',
        '\t\t# What a container shows from a SubViewport that is its internal child, as a game adds one.',
        '\t\tvar box: SubViewportContainer = SubViewportContainer.new()',
        '\t\tbox.name = "Box"',
        '\t\tbox.stretch = true',
        '\t\tbox.position = Vector2(4, 68)',
        '\t\tbox.size = Vector2(56, 40)',
        '\t\tvar view: SubViewport = SubViewport.new()',
        '\t\tview.name = "View"',
        '\t\tvar shown: Button = Button.new()',
        '\t\tshown.name = "Shown"',
        '\t\tshown.text = "S"',
        '\t\tshown.size = Vector2(56, 40)',
        '\t\tview.add_child(shown)',
        '\t\tbox.add_child(view, false, Node.INTERNAL_MODE_FRONT)',
        '\t\tsecond.add_child(box)',
        '\t\tadd_child(second)',
        '\t\tbuttons.append_array([other, shown])',
        '\tfor button: Button in buttons:',
        '\t\tvar named: String = button.name',
        '\t\tvar _p: int = button.pressed.connect(func() -> void: pressed.append(named))',
        '\t\tvar _e: int = button.mouse_entered.connect(func() -> void: entered.append(named))',
        '\t\tvar _l: int = button.mouse_exited.connect(func() -> void: left.append(named))',
        '',
        '',
        'func record() -> Dictionary:',
        '\treturn {"pressed": pressed, "entered": entered, "left": left}',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Control"]\noffset_right = 64.0\noffset_bottom = 64.0\nmouse_filter = 2\nscript = ExtResource("1")\n\n' +
        '[node name="Yes" type="Button" parent="."]\noffset_right = 30.0\noffset_bottom = 20.0\ntext = "Y"\n\n' +
        '[node name="No" type="Button" parent="."]\noffset_left = 34.0\noffset_right = 62.0\noffset_bottom = 20.0\ntext = "N"\n\n' +
        '[node name="Covered" type="Button" parent="."]\noffset_top = 30.0\noffset_right = 30.0\noffset_bottom = 60.0\ntext = "C"\n\n' +
        '[node name="Over" type="Panel" parent="."]\noffset_top = 28.0\noffset_right = 40.0\noffset_bottom = 62.0\n',
    );
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await server.initialize('regression-test');
    const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
      const response = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
      return parseTextContent(response) ?? textOf(response);
    };
    const read = async (property: string): Promise<unknown> =>
      get(
        await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'record' }),
        'result',
        property,
      );
    const run = async (headless: boolean): Promise<void> => {
      const how = headless ? 'headless' : 'windowed';
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless,
        runtimeWaitMs: headless ? 30_000 : WINDOWED_BOOT_MS,
      });
      assert.equal(get(started, 'runtime', 'listening'), true, `${how}: ${JSON.stringify(started)}`);

      const yes = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Yes' });
      const yesShown = `${how}: ${JSON.stringify(yes)}`;
      assert.equal(get(yes, 'landed'), true, yesShown);
      assert.equal(get(yes, 'hovered'), '/root/Main/Yes', yesShown);
      assert.deepEqual(await read('pressed'), ['Yes'], `${how}: the click pressed it`);

      await call('runtime_input', { op: 'mouse_click', x: 48, y: 10 });
      assert.deepEqual(await read('pressed'), ['Yes', 'No'], `${how}: the click at its position pressed it`);
      assert.deepEqual(await read('entered'), ['Yes', 'No'], `${how}: each was entered once`);
      assert.deepEqual(await read('left'), ['Yes'], `${how}: and the first left when the pointer moved on`);

      const covered = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Covered' });
      const coveredShown = `${how}: ${JSON.stringify(covered)}`;
      assert.equal(get(covered, 'landed'), false, coveredShown);
      assert.equal(get(covered, 'hovered'), '/root/Main/Over', coveredShown);
      assert.deepEqual(await read('pressed'), ['Yes', 'No'], `${how}: nothing under the panel was pressed`);
      assert.deepEqual(await read('left'), ['Yes', 'No'], `${how}: No was left for the panel`);

      if (!headless) {
        const other = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Second/Other' });
        const otherShown = JSON.stringify(other);
        assert.equal(get(other, 'landed'), true, otherShown);
        assert.equal(get(other, 'hovered'), '/root/Main/Second/Other', otherShown);
        assert.deepEqual(
          await read('pressed'),
          ['Yes', 'No', 'Other'],
          `the button in the second window: ${otherShown}`,
        );
        const inBox = await call('runtime_input', {
          op: 'click',
          nodePath: '/root/Main/Second/Box/View/Shown',
        });
        const inBoxShown = JSON.stringify(inBox);
        assert.equal(get(inBox, 'landed'), true, inBoxShown);
        assert.equal(get(inBox, 'hovered'), '/root/Main/Second/Box/View/Shown', inBoxShown);
        assert.deepEqual(
          await read('pressed'),
          ['Yes', 'No', 'Other', 'Shown'],
          `the button a container shows: ${inBoxShown}`,
        );
        await call('runtime_input', {
          op: 'mouse_motion',
          nodePath: '/root/Main/Second/Other',
          x: 10,
          y: 10,
        });
        assert.deepEqual(
          asArray(await read('left'), 'the nodes left').slice(-1),
          ['Shown'],
          'and left when the pointer moved out of the container',
        );
      }
      await stopItsRun(server);
    };
    await run(true);
    const refused = windowedRunRefused();
    if (refused === null) {
      await run(false);
    } else {
      console.log(`click in a window nothing entered: the windowed half skipped (${refused})`);
    }
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}
