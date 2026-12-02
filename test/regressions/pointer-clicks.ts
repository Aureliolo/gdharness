import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, asNumber, asString, get, plainFloats } from '../support/json.js';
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

/**
 * A click refused because the control does not process names what turned processing off, and what
 * is drawn over it.
 *
 * Reported from game-a as #995: "has its processing disabled" said neither, and the
 * game's menu was over the screen, which took a find, a full-screen read and a guess to learn. Three
 * buttons:
 * - one inheriting DISABLED from the screen it is in, under a panel drawn over it
 * - one set DISABLED itself with nothing over it
 * - one inheriting the root's pausable mode once the game is paused.
 */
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

    // A button that clicks before the pause, so the refusal after it is the pause's doing.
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

/**
 * A double click arrives as one does from the system: a whole click, then a press marked
 * double_click and its release.
 *
 * Found by a probe: sent as the marked press alone, a double click pressed a button once, where a
 * player double-clicking it presses it twice, and nothing in the answer said how many presses went.
 */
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
    // Every press the game is given, in order, as its double_click flag, and every time the button
    // acted on one.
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

/**
 * A control in an embedded window with a content scale is placed and clicked where the window
 * draws it.
 *
 * Reported as #1219: a point was carried out of an embedded window by its position alone, so a
 * button in a window at content_scale_factor 4 was clicked at a quarter of where it is drawn, and
 * its rect in the window's pixels was its rect in the window's own canvas.
 */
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
    // Scaled at 3 holds a button, and a window of its own at 2. An embedded window embeds none, even
    // given gui_embed_subwindows (it reads false in the game), so Inner is embedded in the root
    // beside Scaled rather than drawn in it, and a point carried out of it goes to the root without
    // Scaled's scale. Plain at 1 is the shape that worked.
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

    // Where each window is, read off the game rather than off the scene: the engine moves an embedded
    // window down until its title bar is inside what embeds it, so the scene's y 30 reads 36.
    const at = async (nodePath: string): Promise<{ x: number; y: number }> => {
      const read = await call('runtime_inspect', { op: 'property', nodePath, property: 'position' });
      return { x: asNumber(get(read.parsed, 'value', 'x')), y: asNumber(get(read.parsed, 'value', 'y')) };
    };
    const scaled = await at('/root/Main/Scaled');
    const inner = await at('/root/Main/Scaled/Inner');
    const plain = await at('/root/Main/Plain');
    // A window in a SubViewport that embeds is embedded there, and placed in the SubViewport's pixels.
    const boxed = await at('/root/Main/Box/View/Boxed');
    // Deep first, while Inner is stacked over Scaled, which reaches over Deep's centre from x 30.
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
    // Pressing Press brought Scaled to the top, over Deep's centre, though Scaled holds Inner in the
    // tree: passed over as Deep's own window, it went unnamed, and the miss said only hovered null.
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

/**
 * A watch of a property records it every frame from before the call that changes it, with the game
 * time each reading was taken at.
 *
 * Found by a probe: a 0.3 second slide was over before a wait sent after the click began, so its
 * middle could be read only by slowing the game's clock.
 */
export async function testAWatchRecordsAPropertyEveryFrame(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('property watch regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-trace-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-trace-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Trace"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    // clock is the process time the game has been given, which a watch's game_time has to match.
    // Jolted, the clock runs at one and three times speed by turns, so no two frames in a row are
    // given the same time: held to a steady rate they all are, and a game time a frame out matched.
    writeFileSync(
      join(project, 'main.gd'),
      'extends Control\n\nvar clock: float = 0.0\nvar jolting: bool = false\nvar found: Array[int] = []\n\n\n' +
        'func _process(delta: float) -> void:\n\tclock += delta\n' +
        '\tif jolting:\n\t\tEngine.time_scale = 3.0 if Engine.time_scale == 1.0 else 1.0\n\n\n' +
        'func slide() -> void:\n\tcreate_tween().tween_property($Toast, "position:x", 700.0, 1.0)\n\n\n' +
        'func drop() -> void:\n\t$Gone.queue_free()\n\n\n' +
        'func find_one() -> void:\n\tfound.append(found.size() + 1)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Control"]\nscript = ExtResource("1")\n\n' +
        '[node name="Toast" type="Panel" parent="."]\noffset_left = 980.0\noffset_right = 1220.0\noffset_bottom = 40.0\n\n' +
        '[node name="Gone" type="Node2D" parent="."]\n',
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
    // Held to the clock, so a fraction of a second is a few dozen frames rather than thousands.
    const started = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
      engineArgs: ['--max-fps', '60'],
    });
    assert.equal(get(started.parsed, 'runtime', 'listening'), true, started.said);
    const watch = async (nodePath: string, property: string): Promise<number> => {
      const armed = await call('runtime_wait', { op: 'watch', nodePath, property });
      assert.equal(get(armed.parsed, 'type'), 'watching', armed.said);
      return asNumber(get(armed.parsed, 'watch'));
    };
    const recorded = async (id: number): Promise<{ parsed: unknown; said: string }> =>
      await call('runtime_wait', { op: 'recorded', watch: id });
    const changesOf = (answer: unknown): { frame: number; game_time: number; value: unknown }[] =>
      asArray(get(answer, 'changes')).map((one) => ({
        frame: asNumber(get(one, 'frame')),
        game_time: asNumber(get(one, 'game_time')),
        value: get(one, 'value'),
      }));

    const slid = await watch('/root/Main/Toast', 'position:x');
    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'slide' });
    const arrived = await call('runtime_wait', {
      op: 'until',
      nodePath: '/root/Main/Toast',
      property: 'position:x',
      value: 700,
    });
    assert.equal(get(arrived.parsed, 'met'), true, arrived.said);
    const slide = await recorded(slid);
    const along = changesOf(slide.parsed).map((one) => asNumber(one.value));
    assert.equal(along[0], 980, `the reading at arming comes first: ${slide.said}`);
    assert.equal(along.at(-1), 700, slide.said);
    // How many frames a second of sliding takes is the runner's: a loaded macOS one gave about ten.
    // What holds on any is a reading on every frame from the first move to the last, each where a
    // linear slide of 280 in a second puts it at that reading's game time.
    const moving = changesOf(slide.parsed).slice(1);
    assert.ok(
      moving.filter((one) => asNumber(one.value) > 700).length >= 3,
      `the slide is seen partway: ${slide.said}`,
    );
    assert.deepEqual(
      moving.map((one) => one.frame - asNumber(moving[0]?.frame)),
      moving.map((_, index) => index),
      `one reading a frame, none skipped: ${slide.said}`,
    );
    for (const [index, one] of moving.entries()) {
      const before = moving[index - 1];
      if (before === undefined || asNumber(one.value) === 700) {
        continue;
      }
      const took = one.game_time - before.game_time;
      const rate = (asNumber(one.value) - asNumber(before.value)) / took;
      // Game time is answered whole, so what is left is the position, held as a 32-bit float: one
      // step of it between 512 and 1024 is 2^-14, which a frame a tenth of a millisecond long, as a
      // macOS runner gave, turns into most of a pixel a second.
      const most = 0.5 + 2 ** -14 / took;
      assert.ok(
        Math.abs(rate + 280) < most,
        `frame ${one.frame} moved at ${rate} a second over ${took} s: ${slide.said}`,
      );
    }
    // The call that started the slide is noted beside the last reading before it ran, and the tween
    // it made steps in that frame, so the first move is the very next reading. The watch, the wait
    // and the collection are not calls on the game.
    assert.deepEqual(
      asArray(get(slide.parsed, 'calls')).map((one) => [
        get(one, 'call'),
        get(one, 'path'),
        get(one, 'method'),
      ]),
      [['runtime_invoke call', '/root/Main', 'slide']],
      slide.said,
    );
    assert.equal(
      asNumber(get(slide.parsed, 'calls', 0, 'frame')) + 1,
      moving[0]?.frame,
      `the slide moves on the reading after the call: ${slide.said}`,
    );
    const again = await recorded(slid);
    assert.match(
      again.said,
      new RegExp(`No property watch ${slid} is armed in this game: it was collected already`),
    );

    // Each reading's game time is the time the game had been given by then: the clock it keeps
    // itself, less what it read at arming.
    await call('runtime_invoke', { op: 'set', nodePath: '/root/Main', property: 'jolting', value: true });
    const clocked = await watch('/root/Main', 'clock');
    await call('runtime_wait', { op: 'frames', frames: 20 });
    await call('runtime_invoke', { op: 'set', nodePath: '/root/Main', property: 'jolting', value: false });
    await call('runtime_invoke', { op: 'set', nodePath: 'Engine', property: 'time_scale', value: 1 });
    const wrongWay = await call('runtime_wait', { op: 'signal', watch: clocked });
    assert.match(
      wrongWay.said,
      new RegExp(
        `Watch ${clocked} records /root/Main:clock, a property, and is collected with runtime_wait recorded`,
      ),
    );
    const clockAnswer = await recorded(clocked);
    const clock = changesOf(clockAnswer.parsed);
    assert.ok(clock.length >= 20, JSON.stringify(clock));
    // Both sets came after the twenty frames waited, one after the other, and Engine is a path too.
    const sets = asArray(get(clockAnswer.parsed, 'calls')).map((one) => ({
      call: get(one, 'call'),
      path: get(one, 'path'),
      property: get(one, 'property'),
      frame: asNumber(get(one, 'frame')),
    }));
    assert.deepEqual(
      sets.map(({ call: made, path, property }) => [made, path, property]),
      [
        ['runtime_invoke set', '/root/Main', 'jolting'],
        ['runtime_invoke set', 'Engine', 'time_scale'],
      ],
      clockAnswer.said,
    );
    assert.ok(
      (sets[0]?.frame ?? 0) >= 20 && (sets[1]?.frame ?? 0) >= (sets[0]?.frame ?? Number.POSITIVE_INFINITY),
      clockAnswer.said,
    );
    const atArming = asNumber(clock[0]?.value);
    for (const one of clock) {
      assert.ok(
        Math.abs(asNumber(one.value) - atArming - one.game_time) < 0.0002,
        `frame ${one.frame} was read at ${one.game_time}s of game time, and the game had been given ${asNumber(one.value) - atArming}s: ${JSON.stringify(clock)}`,
      );
    }
    assert.deepEqual(
      clock.map((one) => one.frame),
      clock.map((_, index) => index),
      'a clock changes every frame, so every frame is a change',
    );

    const gone = await watch('/root/Main/Gone', 'position');
    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'drop' });
    await call('runtime_wait', { op: 'frames', frames: 3 });
    const freed = await recorded(gone);
    assert.match(
      asString(get(freed.parsed, 'ended')),
      /^\/root\/Main\/Gone was freed \d+ frames after the watch was armed$/,
      freed.said,
    );
    assert.equal(
      changesOf(freed.parsed).length,
      1,
      `a node that never moved has its reading at arming: ${freed.said}`,
    );

    // A list the game adds to in place is a change, though it is the same list: held as the game's
    // own, the reading kept would read the same as every later one.
    const finds = await watch('/root/Main', 'found');
    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'find_one' });
    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'find_one' });
    await call('runtime_wait', { op: 'frames', frames: 2 });
    const found = await recorded(finds);
    assert.deepEqual(
      changesOf(found.parsed).map((one) => one.value),
      [[], [1], [1, 2]],
      found.said,
    );

    // Past the most kept, each change takes the last place, so the list still ends on the latest.
    await call('runtime_invoke', { op: 'set', nodePath: 'Engine', property: 'max_fps', value: 0 });
    const flood = await watch('/root/Main', 'clock');
    await call('runtime_wait', { op: 'frames', frames: 600 });
    await call('runtime_wait', { op: 'frames', frames: 600 });
    const flooded = await recorded(flood);
    const kept = changesOf(flooded.parsed);
    assert.equal(kept.length, 1000, flooded.said.slice(0, 400));
    assert.match(
      asString(get(flooded.parsed, 'dropped')),
      /^\d+ changes are left out: past 1000, each new one took the last place, so the list ends on the latest$/,
    );
    assert.equal(kept.at(-1)?.frame, asNumber(get(flooded.parsed, 'frames')), 'the last kept is the latest');
    await stopItsRun(server);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

/**
 * A click in a native window the platform has not said the pointer entered presses what it lands on.
 *
 * Reported from Game C as #1122: with subwindow embedding off, Godot hovers a control in a native
 * window only after the platform's mouse-enter. An injected event never brings one, and a BaseButton
 * takes a press only while hovered. So a click on a button in a second native window answered
 * `landed: false, hovered: null` and pressed nothing.
 *
 * Windowed, which needs CI: the game's window goes to the right edge of the screen, away from where
 * any pointer rests, and opens a second native window beside it. Three buttons in the first, one
 * clicked by path, one by its position and one under a panel that stops the pointer, which the panel
 * takes, and one in the second. Headless as well, wherever this runs: the engine fakes the root's
 * mouse-enter there, since the headless platform puts its pointer at the origin, inside the window,
 * so the engine hovers by itself and nothing may be supplied or entered twice over it.
 *
 * The second window also holds a container showing a SubViewport that is its internal child, which
 * the supplied hover is carried into and taken out of.
 */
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
      if (headless) {
        assert.equal(get(yes, 'hover_supplied'), undefined, `the engine hovered by itself: ${yesShown}`);
      }
      assert.deepEqual(await read('pressed'), ['Yes'], `${how}: the click pressed it`);

      // By position, as mouse_click sends it: the hover moves, so Yes is left and No entered.
      await call('runtime_input', { op: 'mouse_click', x: 48, y: 10 });
      assert.deepEqual(await read('pressed'), ['Yes', 'No'], `${how}: the click at its position pressed it`);
      assert.deepEqual(await read('entered'), ['Yes', 'No'], `${how}: each was entered once`);
      assert.deepEqual(await read('left'), ['Yes'], `${how}: and the first left when the pointer moved on`);

      // Under a panel that stops the pointer, which takes the click.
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

/**
 * A click that misses its control answers in full when what it pressed instead frees that control.
 *
 * Reported from a game whose room rebuilds its pointer spots, Buttons whose mouse_filter is ignore,
 * when a click changes the room: a click on a spot by nodePath answered `{}`, and the game's log held
 * "Invalid access to property or key 'mouse_filter' on a base object of type 'previously freed'",
 * because why_not_landed read the spot's filter after the press had freed it. A control under a
 * cover that frees both on the press is the same fault on the other branch, the cover's path.
 */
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

    // Visible and in view read as clickable for a button under a dialog covering the screen.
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

/**
 * A click, a mouse_click and a touch whose press frees the window it went to still answer.
 *
 * Reported from a game whose notice closes itself from its own button: the click answered {} and
 * the game logged a type error from the runtime addon, since the window was its viewport. A button
 * acting on the press frees its window before the release is sent. In a native window, which only
 * the windowed run has, that release goes into the freed window.
 */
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
        '[display]\n\nwindow/size/viewport_width=320\nwindow/size/viewport_height=180\n' +
        'window/size/borderless=true\nwindow/size/no_focus=true\n\n' +
        '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
    );
    writeFileSync(
      join(project, 'closer.gd'),
      [
        'extends Button',
        '',
        'var on_touch: bool = false',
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
        '\t\t["Notice", "Close", false], ["Prompt", "Shut", true], ["Panel", "Dismiss", true], ["Toast", "Lift", true]',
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

      // Only a native window takes a touch pushed at it, and only the windowed run has one.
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
        /gdharness_runtime|previously freed/,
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

/**
 * A pointer call aims at a point in a named node's own space, and reaches it in a native window.
 *
 * Reported from a game with subwindow embedding off whose second window holds one Control that
 * draws its buttons and hit-tests them in _gui_input: mouse_click took only the game's window
 * pixels, which do not reach a native window, and click pressed the control's centre alone, so no
 * drawn button could be pressed or hovered. Each control here records the press and motion positions
 * it reads. The holder is moved and scaled, so the node's space and the window's pixels differ, and
 * one window is embedded, reached through the game's window, and named by its own pixels.
 *
 * Reported from a game whose reader is a CanvasLayer added as an internal child of a Node2D under a
 * scaled Control: mouse_click pressed the reader's button and answered press_went_to with the
 * layer-0 control under it, since the prediction walked children without the internal ones. The
 * layer's button here is its holder's internal child too, and so is the SubViewport the Box shows.
 */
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
        // Over the top right of Drawn: its x 460 to 600 and y 0 to 100.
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
      // Off every control, so null is told apart from an answer that never reads the hover.
      const away = await call('runtime_input', { op: 'mouse_motion', x: 600, y: 20 });
      assert.equal(get(away, 'hovered'), null, `${how}: over nothing: ${JSON.stringify(away)}`);
      const afterDrag = await record(drawn);
      assert.deepEqual(afterDrag.presses.at(-1), [30, 180], `${how}: the drag pressed where it was named`);
      assert.deepEqual(afterDrag.motions.at(-1), [280, 190], `${how}: and moved to where it ends`);

      // Aimed at Drawn where Cover is drawn over it, so the press goes to Cover: path alone named
      // Drawn, and was read as Drawn pressed.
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
        // A Window's own space is its pixels, which a content scale of 2 makes twice its canvas. This
        // one is embedded, so the events go through the game's.
        const inPopup = await call('runtime_input', {
          op: 'mouse_click',
          nodePath: '/root/Main/Popup',
          x: 50,
          y: 60,
        });
        const inPopupShown = JSON.stringify(inPopup);
        assert.deepEqual(get(inPopup, 'position'), [380, 210], inPopupShown);
        assert.equal(get(inPopup, 'hovered'), '/root/Main/Popup/Inside', inPopupShown);
        // Into the window over the point, not past it to the game's window under it.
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
