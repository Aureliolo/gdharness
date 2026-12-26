import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get } from '../support/json.js';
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

export async function testAClickThatDoesNotProcessSaysWhy(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('click that does not process regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unprocessed-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-unprocessed-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Unprocessed"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Control\n\n\nfunc pause_now() -> void:\n\tget_tree().paused = true\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Control"]\nscript = ExtResource("1")\n\n' +
        '[node name="Screen" type="Control" parent="."]\nprocess_mode = 4\n\n' +
        '[node name="Go" type="Button" parent="Screen"]\noffset_right = 30.0\noffset_bottom = 20.0\ntext = "Go"\n\n' +
        '[node name="Menu" type="Panel" parent="."]\noffset_right = 40.0\noffset_bottom = 40.0\n\n' +
        '[node name="Solo" type="Button" parent="."]\nprocess_mode = 4\noffset_left = 44.0\noffset_top = 2.0\noffset_right = 62.0\noffset_bottom = 20.0\ntext = "S"\n\n' +
        '[node name="Later" type="Button" parent="."]\noffset_left = 44.0\noffset_top = 40.0\noffset_right = 62.0\noffset_bottom = 60.0\ntext = "L"\n',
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

    assert.match(
      await call('runtime_input', { op: 'click', nodePath: '/root/Main/Screen/Go' }),
      /\/root\/Main\/Screen\/Go does not process \(\/root\/Main\/Screen\/Go inherits process_mode DISABLED from \/root\/Main\/Screen\), so clicking it does nothing, and \/root\/Main\/Menu is drawn over it/,
      'the screen that turned it off, and the menu over it',
    );
    const solo = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Solo' });
    assert.match(
      solo,
      /\/root\/Main\/Solo does not process \(its process_mode is DISABLED\), so clicking it does nothing/,
      solo,
    );
    assert.doesNotMatch(solo, /drawn over it/, `and nothing is said to be over it: ${solo}`);

    assert.match(
      await call('runtime_input', { op: 'click', nodePath: '/root/Main/Later' }),
      /"type": "clicked"/,
    );
    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'pause_now' });
    assert.match(
      await call('runtime_input', { op: 'click', nodePath: '/root/Main/Later' }),
      /the game is paused and \/root\/Main\/Later does not process while it is \(\/root\/Main\/Later inherits process_mode PAUSABLE from \/root\), so clicking it does nothing/,
      'the pause, and the root it inherits pausable from',
    );
    await stopItsRun(server);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

export async function testAClickThatFreesWhatItMissedAnswers(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('click that frees what it missed regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-freed-miss-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-freed-miss-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Freed miss"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        '[display]\n\nwindow/size/viewport_width=320\nwindow/size/viewport_height=180\n\n' +
        '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      [
        'extends Control',
        '',
        'var rebuilt: int = 0',
        '',
        '',
        'func _ready() -> void:',
        '\tvar _room: int = $Room.gui_input.connect(_on_room)',
        '\tvar _cover: int = $Cover.gui_input.connect(_on_cover)',
        '',
        '',
        'func _on_room(event: InputEvent) -> void:',
        '\tvar press: InputEventMouseButton = event as InputEventMouseButton',
        '\tif press != null and press.pressed:',
        '\t\tfor spot: Node in get_tree().get_nodes_in_group("spots"):',
        '\t\t\tspot.queue_free()',
        '\t\trebuilt += 1',
        '\t\tprint("room rebuilt %d" % rebuilt)',
        '',
        '',
        'func _on_cover(event: InputEvent) -> void:',
        '\tvar press: InputEventMouseButton = event as InputEventMouseButton',
        '\tif press != null and press.pressed:',
        '\t\t$Covered.queue_free()',
        '\t\t$Cover.queue_free()',
        '\t\trebuilt += 1',
        '\t\tprint("cover taken down %d" % rebuilt)',
        '',
        '',
        'func record() -> int:',
        '\treturn rebuilt',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Control"]\noffset_right = 320.0\noffset_bottom = 180.0\nmouse_filter = 2\nscript = ExtResource("1")\n\n' +
        '[node name="Room" type="Control" parent="."]\noffset_right = 320.0\noffset_bottom = 180.0\n\n' +
        '[node name="Spot" type="Button" parent="." groups=["spots"]]\noffset_left = 10.0\noffset_top = 10.0\noffset_right = 60.0\noffset_bottom = 40.0\nmouse_filter = 2\ntext = "S"\n\n' +
        '[node name="Covered" type="Button" parent="."]\noffset_left = 10.0\noffset_top = 80.0\noffset_right = 60.0\noffset_bottom = 110.0\ntext = "C"\n\n' +
        '[node name="Cover" type="Panel" parent="."]\noffset_top = 70.0\noffset_right = 80.0\noffset_bottom = 120.0\n',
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
    const started = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));

    const under = await call('runtime_inspect', { op: 'rect', nodePath: '/root/Main/Covered' });
    assert.deepEqual(
      [get(under, 'visible'), get(under, 'in_view'), get(under, 'drawn_over')],
      [true, true, '/root/Main/Cover'],
      JSON.stringify(under),
    );
    const top = await call('runtime_inspect', { op: 'rect', nodePath: '/root/Main/Cover' });
    assert.deepEqual(
      [get(top, 'visible'), get(top, 'drawn_over')],
      [true, undefined],
      `what is on top is drawn over by nothing: ${JSON.stringify(top)}`,
    );

    const spot = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Spot' });
    const spotShown = JSON.stringify(spot);
    assert.equal(get(spot, 'type'), 'clicked', `a whole answer: ${spotShown}`);
    assert.equal(get(spot, 'landed'), false, spotShown);
    assert.equal(get(spot, 'hovered'), '/root/Main/Room', spotShown);
    assert.equal(get(spot, 'control_afterwards'), 'freed', spotShown);
    assert.match(String(get(spot, 'why_not_landed')), /Spot's mouse_filter is ignore/, spotShown);

    const covered = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Covered' });
    const coveredShown = JSON.stringify(covered);
    assert.equal(get(covered, 'type'), 'clicked', `a whole answer: ${coveredShown}`);
    assert.equal(get(covered, 'landed'), false, coveredShown);
    assert.equal(get(covered, 'control_afterwards'), 'freed', coveredShown);
    assert.match(
      String(get(covered, 'why_not_landed')),
      /\/root\/Main\/Cover is drawn over it/,
      coveredShown,
    );

    const rebuilt = await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'record' });
    assert.equal(get(rebuilt, 'result'), 2, `each press reached what it went to: ${JSON.stringify(rebuilt)}`);
    const printed = JSON.stringify(await call('editor_output', { op: 'run' }));
    assert.match(printed, /room rebuilt 1/, `the game printed the room's rebuild: ${printed}`);
    assert.match(printed, /cover taken down 2/, `and the cover's: ${printed}`);
    assert.doesNotMatch(printed, /previously freed/, `and nothing read a freed control: ${printed}`);
    await stopItsRun(server);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

export async function testAClickThatClosesItsWindowAnswers(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('click that closes its window regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-closing-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-closing-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Closing"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        '[display]\n\nwindow/size/viewport_width=400\nwindow/size/viewport_height=180\n' +
        'window/size/borderless=true\nwindow/size/no_focus=true\n\n' +
        '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
    );
    writeFileSync(
      join(project, 'closer.gd'),
      [
        'extends Button',
        '',
        'var on_touch: bool = false',
        'var leaves: bool = false',
        '',
        '',
        'func _ready() -> void:',
        '\tvar _closed: int = pressed.connect(_close)',
        '',
        '',
        'func _gui_input(event: InputEvent) -> void:',
        '\tvar touch: InputEventScreenTouch = event as InputEventScreenTouch',
        '\tif on_touch and touch != null and touch.pressed:',
        '\t\t_close()',
        '',
        '',
        'func _close() -> void:',
        '\t# A page turned: the button leaves the tree and lives on, the window stays.',
        '\tif leaves:',
        '\t\tget_parent().remove_child.call_deferred(self)',
        '\t\treturn',
        '\tget_window().queue_free()',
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
        '\tvar native: bool = DisplayServer.get_name() != "headless"',
        '\tget_tree().root.gui_embed_subwindows = not native',
        '\tvar screen: Rect2i = DisplayServer.screen_get_usable_rect() if native else Rect2i()',
        '\t# The window, its button, and whether the button acts on the press rather than the release.',
        '\tvar windows: Array = [',
        '\t\t["Notice", "Close", false], ["Prompt", "Shut", true], ["Panel", "Dismiss", true], ["Toast", "Lift", true],',
        '\t\t["Page", "Book", true],',
        '\t]',
        '\tfor at: int in windows.size():',
        '\t\tvar window: Window = Window.new()',
        '\t\twindow.name = windows[at][0]',
        '\t\twindow.borderless = true',
        '\t\twindow.unfocusable = true',
        '\t\twindow.size = Vector2i(72, 40)',
        '\t\tif native:',
        '\t\t\twindow.position = Vector2i(screen.end.x - 80 * (at + 1), screen.position.y + 16)',
        '\t\telse:',
        '\t\t\twindow.position = Vector2i(4 + 80 * at, 40)',
        '\t\tvar button: Button = load("res://closer.gd").new()',
        '\t\tbutton.name = windows[at][1]',
        '\t\tbutton.text = windows[at][1]',
        '\t\tbutton.position = Vector2(4, 4)',
        '\t\tbutton.size = Vector2(64, 32)',
        '\t\tif windows[at][2]:',
        '\t\t\tbutton.action_mode = BaseButton.ACTION_MODE_BUTTON_PRESS',
        '\t\tbutton.on_touch = windows[at][0] == "Toast"',
        '\t\tbutton.leaves = windows[at][0] == "Page"',
        '\t\twindow.add_child(button)',
        '\t\tadd_child(window)',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Control"]\noffset_right = 320.0\noffset_bottom = 180.0\nmouse_filter = 2\nscript = ExtResource("1")\n',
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
    const gone = async (how: string, window: string): Promise<void> => {
      const left = JSON.stringify(
        await call('runtime_inspect', { op: 'rect', nodePath: `/root/Main/${window}` }),
      );
      assert.match(left, /not found|no node/i, `${how}: ${window} is gone: ${left}`);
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

      const clicked = await call('runtime_input', { op: 'click', says: 'Close' });
      const shown = `${how}: ${JSON.stringify(clicked)}`;
      assert.equal(get(clicked, 'type'), 'clicked', `a whole answer: ${shown}`);
      assert.deepEqual(
        [get(clicked, 'path'), get(clicked, 'found', 'says'), get(clicked, 'landed')],
        ['/root/Main/Notice/Close', 'Close', true],
        shown,
      );
      assert.equal(get(clicked, 'control_afterwards'), 'freed', shown);
      await gone(how, 'Notice');

      const shut = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Prompt/Shut' });
      const shutShown = `${how}: ${JSON.stringify(shut)}`;
      assert.deepEqual(
        [get(shut, 'type'), get(shut, 'landed'), get(shut, 'control_afterwards')],
        ['clicked', true, 'freed'],
        `a button acting on the press: ${shutShown}`,
      );
      await gone(how, 'Prompt');

      const dismissed = await call('runtime_input', {
        op: 'mouse_click',
        nodePath: '/root/Main/Panel/Dismiss',
        x: 10,
        y: 10,
      });
      const dismissedShown = `${how}: ${JSON.stringify(dismissed)}`;
      assert.deepEqual(
        [get(dismissed, 'type'), get(dismissed, 'input_type'), get(dismissed, 'hovered')],
        ['input_injected', 'mouse_click', null],
        `a mouse_click, with nothing hovered in a window that is gone: ${dismissedShown}`,
      );
      await gone(how, 'Panel');

      const turned = await call('runtime_input', {
        op: 'mouse_click',
        nodePath: '/root/Main/Page/Book',
        x: 10,
        y: 10,
      });
      const turnedShown = `${how}: ${JSON.stringify(turned)}`;
      assert.deepEqual(
        [get(turned, 'type'), get(turned, 'landed'), get(turned, 'hovered')],
        ['input_injected', true, null],
        `a mouse_click, with nothing hovered once the button left the tree: ${turnedShown}`,
      );
      await gone(how, 'Page/Book');

      if (!headless) {
        const lifted = await call('runtime_input', {
          op: 'touch',
          nodePath: '/root/Main/Toast/Lift',
          x: 10,
          y: 10,
        });
        const liftedShown = JSON.stringify(lifted);
        assert.deepEqual(
          [get(lifted, 'type'), get(lifted, 'input_type')],
          ['input_injected', 'touch'],
          `a touch: ${liftedShown}`,
        );
        await gone(how, 'Toast');
      }

      const printed = JSON.stringify(await call('editor_output', { op: 'run' }));
      assert.doesNotMatch(
        printed,
        /gdharness_runtime|previously freed|not in a scene tree/,
        `${how}: and the addon raised nothing: ${printed}`,
      );
      await stopItsRun(server);
    };
    await run(true);
    const refused = windowedRunRefused();
    if (refused === null) {
      await run(false);
    } else {
      console.log(`click that closes its window: the windowed half skipped (${refused})`);
    }
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}
