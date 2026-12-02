import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { HIDDEN_WINDOW_FPS, SAVES_NOT_MOVED_NOTE, savesStayPut } from '../../src/launch.js';
import { discoverRuntimes } from '../../src/runtime-client.js';
import { captureDestinationRefusal } from '../../src/server/capture.js';
import { movieRefusal } from '../../src/server/project-checks.js';
import { captureDetail } from '../../src/server/runtime-calls.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { installedRuntimeDigest, shippedRuntimeDigest } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnShown } from '../../src/spawn.js';
import { asArray, asNumber, asString, get, plainFloats, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { runnerPrefix } from '../support/regression/class-lists.js';
import {
  ENGINE_CALL_TIMEOUT_MS,
  stopItsRun,
  WINDOWED_BOOT_MS,
  windowedRunRefused,
} from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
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
      (sets[0]?.frame ?? 0) >= 20 && (sets[1]?.frame ?? 0) >= (sets[0]?.frame ?? Infinity),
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
    type Seen = { touches: unknown[]; drags: number[][]; buttons: unknown[]; motions: unknown[] };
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
      'main.gd':
        'extends Control\n\n' + 'func make_lamp() -> Object:\n' + '\treturn preload("res://lamp.gd").new()\n',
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

/**
 * An injected mouse motion carries the distance from where the last injected event put the pointer.
 *
 * A control that drags reads the event's `relative` rather than its position, and every motion
 * sent through the bridge said it had moved by nothing, so a grip under a bridge drag stood still
 * through the whole drag. The distance from where the bridge last put the pointer is what a real
 * move would carry, and the first motion has nowhere to have come from. A relative the caller
 * gives is kept. Read off a script in the game that records what the events said, since the
 * answer's own `relative` only says what was sent.
 *
 * Windowed wherever the host has a display, because the reading that is wrong is only wrong
 * there: the root viewport answers its mouse position from the operating system's pointer, which
 * an injected event never moves, so a bridge that took its last position from the viewport
 * answered the distance from wherever the user's mouse sat, another monitor included, off by
 * thousands on a played game while a headless run, with no pointer to read, measured it right. A
 * host with no display runs it headless and holds the arithmetic alone.
 *
 * The other thing a drag reads is which buttons are down as the pointer moves, and a motion
 * between a held click and its release carried none, so a drag written as "moved with the left
 * button down" never began. The mask is what Input holds, which the injected click sets. The
 * click's own events carry it too, the pressed button in on the press and out on the release.
 */
export async function testAnInjectedMotionCarriesHowFarThePointerMoved(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('injected motion regression skipped (Godot not found)');
    return;
  }
  // Windows plays a windowed run on the server's hidden desktop, so only a desktop elsewhere needs
  // the leave to open a window.
  const windowRefused = process.platform === 'win32' ? null : windowedRunRefused();
  const headless = windowRefused !== null;
  console.log(`injected motion regression runs ${headless ? `headless: ${windowRefused}` : 'windowed'}`);
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project, runtimeDir }) => {
      // Every motion, with where it landed: a windowed run on a desk has a real pointer, and a
      // motion of its own from that pointer arriving after an injected one is what a reading of
      // "the last motion" was measuring once. Each reading below is of the last motion at the
      // point the injection named, which no pointer resting in a new window lands on.
      writeFileSync(
        join(project, 'main.gd'),
        'extends Node\n\nvar last_button_mask: int = 0\nvar motions: Array[Dictionary] = []\n\n\n' +
          'func _input(event: InputEvent) -> void:\n' +
          '\tif event is InputEventMouseMotion:\n' +
          '\t\tvar motion: InputEventMouseMotion = event\n' +
          '\t\tmotions.append({"x": motion.position.x, "y": motion.position.y, ' +
          '"rx": motion.relative.x, "ry": motion.relative.y, "mask": motion.button_mask})\n' +
          '\tif event is InputEventMouseButton:\n' +
          '\t\tvar button: InputEventMouseButton = event\n' +
          '\t\tlast_button_mask = button.button_mask\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const began = Date.now();
      const started = parseTextContent(
        await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: {
              projectPath: project,
              op: 'start',
              headless,
              // The compatibility renderer where there is a window, for the reason the opened
              // menu fixture asks for it: the window is what this needs, not the pipelines.
              ...(headless ? {} : { args: ['--rendering-method', 'gl_compatibility'] }),
              runtimeWaitMs: headless ? 60_000 : WINDOWED_BOOT_MS,
            },
          },
          WINDOWED_BOOT_MS + 30_000,
        ),
      );
      try {
        assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
        console.log(`injected motion: the engine announced after ${Date.now() - began}ms`);
        // The addon writes its announcement whole under a name no server reads and moves it into
        // place, so a look never meets it empty: the announcement is there and the stage is not.
        const announcedAs = `runtime-${asNumber(get(started, 'runtime', 'pid'), 'pid')}.json`;
        const listed = readdirSync(runtimeDir);
        assert.ok(listed.includes(announcedAs), `the game announced under its number: ${listed.join(', ')}`);
        assert.deepEqual(
          listed.filter((entry) => entry.endsWith('.tmp')),
          [],
          `and nothing staged outlives the move: ${listed.join(', ')}`,
        );
        const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
          parseTextContent(
            await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
          );
        const read = async (property: string): Promise<unknown> =>
          plainFloats(
            get(await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property }), 'value'),
          );
        // The last motion the game saw at a point, which is the injected one: named by position
        // rather than taken as the latest, since a real pointer resting inside a new window is a
        // motion of its own on a desk and on the Windows runner, and it lands nowhere named here.
        const motionAt = async (x: number, y: number): Promise<{ relative: unknown[]; mask: unknown }> => {
          const seen = asArray(await read('motions'));
          const last = seen.filter((motion) => get(motion, 'x') === x && get(motion, 'y') === y).at(-1);
          assert.ok(last !== undefined, `a motion reached the game at ${x},${y}: ${JSON.stringify(seen)}`);
          return { relative: [get(last, 'rx'), get(last, 'ry')], mask: get(last, 'mask') };
        };
        // The first motion has nowhere to have come from, wherever the real pointer sits.
        const first = await call('runtime_input', { op: 'mouse_motion', x: 10, y: 10 });
        assert.deepEqual(
          get(first, 'relative'),
          [0, 0],
          `the first motion moves from nowhere: ${JSON.stringify(first)}`,
        );
        const moved = await call('runtime_input', { op: 'mouse_motion', x: 40, y: 30 });
        assert.deepEqual(
          get(moved, 'relative'),
          [30, 20],
          `the motion says how far the pointer moved: ${JSON.stringify(moved)}`,
        );
        await call('runtime_wait', { op: 'frames', frames: 2 });
        // Both injected motions reached the game at the points they were sent to, and the second
        // carried the distance the answer said.
        await motionAt(10, 10);
        assert.deepEqual(
          (await motionAt(40, 30)).relative,
          [30, 20],
          'and the game read the same distance off the event',
        );
        // A relative the caller gives is what the event carries, whatever the position says.
        const told = await call('runtime_input', {
          op: 'mouse_motion',
          x: 40,
          y: 30,
          relativeX: 5,
          relativeY: -5,
        });
        assert.deepEqual(get(told, 'relative'), [5, -5], JSON.stringify(told));
        await call('runtime_wait', { op: 'frames', frames: 2 });
        assert.deepEqual((await motionAt(40, 30)).relative, [5, -5], 'a given relative is kept');
        // One axis given says the motion on it, and nothing on the other, rather than nothing at
        // all: the pair fallback answers zero for a missing pair, which would swallow the axis.
        const oneAxis = await call('runtime_input', { op: 'mouse_motion', x: 40, y: 30, relativeX: 7 });
        assert.deepEqual(get(oneAxis, 'relative'), [7, 0], JSON.stringify(oneAxis));
        // A motion while a button is held carries that button, as a real drag's does: a drag
        // written as "moved with the left button down" reads the mask and not the click before.
        await call('runtime_wait', { op: 'frames', frames: 2 });
        assert.equal((await motionAt(40, 30)).mask, 0, 'no button held, none carried');
        // Sent as fast as a caller can, with no wait between: an answer that came back before
        // the event was delivered would let the next event read the state from before it. The
        // press lands somewhere the pointer was not, since a press puts the pointer where it
        // pressed and the drag after it measures from there.
        await call('runtime_input', { op: 'mouse_click', x: 50, y: 40, pressed: true });
        const dragged = await call('runtime_input', { op: 'mouse_motion', x: 60, y: 30 });
        assert.deepEqual(
          get(dragged, 'relative'),
          [10, -10],
          `the drag measures from the press: ${JSON.stringify(dragged)}`,
        );
        await call('runtime_input', { op: 'mouse_click', x: 60, y: 30, pressed: false });
        assert.equal(await read('last_button_mask'), 0, 'the release carries the button no longer');
        assert.equal(
          (await motionAt(60, 30)).mask,
          1,
          'the left button was held through the motion before it',
        );
        await call('runtime_input', { op: 'mouse_click', x: 60, y: 30, pressed: true });
        assert.equal(await read('last_button_mask'), 1, 'the press carries the button it presses');
        await call('runtime_input', { op: 'mouse_click', x: 60, y: 30, pressed: false });
        await call('runtime_input', { op: 'mouse_motion', x: 80, y: 30 });
        await call('runtime_wait', { op: 'frames', frames: 2 });
        assert.equal((await motionAt(80, 30)).mask, 0, 'and a motion after the release carries none');
      } finally {
        await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop' } },
          ENGINE_CALL_TIMEOUT_MS,
        );
      }
    },
    { realAddon: true, engine, playsWindowed: true },
  );
}

/**
 * A run asked for an environment of its own gets one, and is started here to have it.
 *
 * Godot takes no flag for the user data directory, so `user://` can only be moved by the
 * environment, and the editor plays a game as a child of itself with the environment it was
 * started with. Downstream that left the one engine a session can watch, the windowed one, as the
 * only engine it could not isolate: playing to watch the game wrote into the player's saves,
 * because opening another save writes the one being left and a fresh one autosaves as it plays.
 *
 * The editor here is connected and the project's own run arguments say it plays headless, so this
 * start would be played by the editor, which in this fixture is a stub that never really plays.
 * Asking for an environment is what makes the server start the game itself. So the answer saying
 * `through: gdharness` and a real runtime announcing are the same assertion twice over: nothing
 * announces on the editor's path here at all.
 *
 * What the game reads back is the measurement. The saves are checked against `savesStayPut`, the
 * same function the answer's note reads, so an engine that starts honouring the variables on
 * macOS fails here and the change that makes it pass is the change that stops the note.
 */
export async function testARunCanBeGivenItsOwnEnvironment(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('run environment regression skipped (Godot not found)');
    return;
  }
  const saves = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-run-saves-'));
  try {
    await withAPlayingEditor(
      ({ adapter }) =>
        (tool) =>
          tool === 'playing_status'
            ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
            : { ok: true },
      async ({ server, project }) => {
        // The editor plays this project headless, so a headless start would be its to play and
        // the environment is the only reason the server takes it instead.
        const settings = join(project, 'project.godot');
        writeFileSync(
          settings,
          `${readFileSync(settings, 'utf8')}\n[editor]\n\nrun/main_run_args="--headless"\n`,
        );
        // The game says what it read twice over: as properties, for the start that a runtime can
        // be asked about, and as a warning, which is what a boot probe's answer carries. Nothing
        // a boot prints reaches the check's entries, since those are warnings and above.
        writeFileSync(
          join(project, 'main.gd'),
          'extends Node\n\nvar saves: String = ""\nvar carried: String = ""\n\n\n' +
            'func _ready() -> void:\n' +
            '\tsaves = OS.get_user_data_dir()\n' +
            '\tcarried = OS.get_environment("GAME_FIXTURE_FLAG")\n' +
            '\tpush_warning("FIXTURE saves=%s flag=%s" % [saves, carried])\n',
        );
        writeFileSync(
          join(project, 'main.tscn'),
          '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
            '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
        );

        const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
          parseTextContent(
            await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
          );
        const started = await call('editor_run', {
          projectPath: project,
          op: 'start',
          headless: true,
          savesIn: saves,
          env: { GAME_FIXTURE_FLAG: 'carried' },
          runtimeWaitMs: 60_000,
        });
        try {
          assert.equal(
            get(started, 'through'),
            'gdharness',
            `a run given an environment is started here rather than played: ${JSON.stringify(started)}`,
          );
          assert.equal(
            get(started, 'runtime', 'listening'),
            true,
            `and it announced, which the editor's stub never would: ${JSON.stringify(started)}`,
          );
          const read = async (property: string): Promise<unknown> =>
            get(await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property }), 'value');
          assert.equal(await read('carried'), 'carried', "the game reads the run's own variable");

          const printed = text(await read('saves'));
          const spelled = (path: string): string => path.replaceAll('\\', '/').toLowerCase();
          const moved = spelled(printed).startsWith(spelled(saves));
          if (savesStayPut()) {
            assert.equal(
              moved,
              false,
              `${process.platform}: the engine has started honouring the moved environment, ${printed}`,
            );
            assert.equal(
              get(started, 'savesNote'),
              SAVES_NOT_MOVED_NOTE,
              `and the answer says the saves did not move: ${JSON.stringify(started)}`,
            );
          } else {
            assert.ok(moved, `user:// should be under ${saves}, not ${printed}`);
            assert.equal(
              get(started, 'savesNote'),
              undefined,
              `and nothing claims otherwise: ${JSON.stringify(started)}`,
            );
          }
          // Where the game's user:// is, as its own engine says, both where it is started and where
          // the running games are listed, since no tool reads a user:// path and a caller checking a
          // save it wrote has to read it there.
          assert.equal(get(started, 'runtime', 'userDir'), printed, JSON.stringify(started));
          const listed = asArray(get(await call('editor_status', {}), 'game', 'runtimes')).find(
            (one) => get(one, 'pid') === get(started, 'runtime', 'pid'),
          );
          assert.equal(get(listed, 'userDir'), printed, JSON.stringify(listed));
          const userPath = await server.request(
            'tools/call',
            {
              name: 'resource_edit',
              arguments: { projectPath: project, op: 'read', resourcePath: 'user://settings.cfg' },
            },
            ENGINE_CALL_TIMEOUT_MS,
          );
          assert.match(
            textOf(userPath) ?? '',
            /uses the 'user:\/\/' scheme, .* a running game's is under userDir in editor_status runtimes/,
          );
        } finally {
          await server.request(
            'tools/call',
            { name: 'editor_run', arguments: { op: 'stop' } },
            ENGINE_CALL_TIMEOUT_MS,
          );
        }

        // The two a caller can get wrong, refused rather than trimmed: a variable of this
        // server's own would send the game's announcement where nothing looks, and a relative
        // directory names a place only this server's own working directory can find.
        const refused = async (args: Record<string, unknown>): Promise<string> => {
          const response = await server.request(
            'tools/call',
            { name: 'editor_run', arguments: { projectPath: project, op: 'start', ...args } },
            ENGINE_CALL_TIMEOUT_MS,
          );
          assert.equal(
            get(response, 'result', 'isError'),
            true,
            `should have been refused: ${text(response)}`,
          );
          return textOf(response) ?? '';
        };
        assert.match(
          await refused({ env: { GDHARNESS_RUNTIME_DIR: saves } }),
          /env may not set GDHARNESS_RUNTIME_DIR/,
          "a variable of this server's own is refused by name",
        );
        assert.match(
          await refused({ env: { WORKERS: 4 } }),
          /env values must be strings, and WORKERS is number/,
          'and a value that is not a string is refused saying what it was',
        );
        assert.match(
          await refused({ savesIn: 'saves' }),
          /savesIn must be an absolute path, not "saves"/,
          'and a relative directory for user:// is refused',
        );

        // The boot probe takes the same two and spawns its own engine, so it is the branch a
        // start's reproduction never reaches: a caller checking whether a project comes up at all
        // is the one most likely to want it kept away from the saves, since a boot that fails
        // half way through is exactly what leaves files behind.
        const booted = await call('editor_run', {
          projectPath: project,
          op: 'check',
          savesIn: saves,
          env: { GAME_FIXTURE_FLAG: 'checked' },
          frames: 3,
        });
        assert.equal(
          get(booted, 'booted'),
          true,
          `the check boots with an environment: ${JSON.stringify(booted)}`,
        );
        // What the booted game itself read, off its own warning, rather than the note this server
        // writes from what it was asked for: that note reads the same whether or not the
        // environment ever reached the engine.
        const warned =
          asArray(get(booted, 'entries'))
            .map((entry) => text(get(entry, 'text')))
            .find((line) => line.includes('FIXTURE ')) ?? '';
        assert.match(
          warned,
          /flag=checked/,
          `the boot read the run's own variable: ${JSON.stringify(booted)}`,
        );
        const bootSaves = /saves=(.+?) flag=/.exec(warned)?.[1] ?? '';
        assert.equal(
          bootSaves.replaceAll('\\', '/').toLowerCase().startsWith(saves.replaceAll('\\', '/').toLowerCase()),
          !savesStayPut(),
          `and put user:// where the platform allows: ${warned}`,
        );
        assert.equal(
          get(booted, 'savesNote'),
          savesStayPut() ? SAVES_NOT_MOVED_NOTE : undefined,
          `and says what the platform did with the saves: ${JSON.stringify(booted)}`,
        );
      },
      { realAddon: true, engine },
    );
  } finally {
    sweep(saves);
  }
}

/**
 * A key sent to the game does not choose from a menu a click has opened. `choose` does.
 *
 * An OptionButton's menu opens as a window of its own, and an injected key is delivered to the
 * game's main window, so it never reaches the menu: the item under the pointer stays where it
 * was, and Enter, which presses the button that owns the menu, closes it without choosing. The
 * key op's description sends a caller to choose for this, and this is what holds the description
 * to what the engine does. A windowed run played through the fake editor, the shape downstream
 * has: a headless engine has no windows and a click there opens nothing, and a host with no
 * display cannot run one and says so. The compatibility renderer, since the window is what this
 * needs and Forward+ on the macOS runner's paravirtual device spends the first twenty seconds
 * compiling pipelines. The scene counts what the button and its menu did and logs their focus
 * and visibility events by frame, which is what separated a menu the click never opened from
 * one that opened and shut on its own. Every assertion about the menu carries that account.
 *
 * It needs the foreground of whatever machine it runs on, which a CI runner gives and a
 * developer's does not: focus belongs to the desktop rather than to this game, so a window
 * opening beside it takes it away. Measured here on 2026-09-22, where an editor for another
 * project started at 17:02:39 and this failed at the focus wait between 17:03 and 17:11 with
 * `window focus_exited` in the log. The failure it produces then is about the machine and not
 * about the input path, which is why the assertion below says so rather than leaving the next
 * reader to debug the click.
 */
export async function testAKeyDoesNotChooseFromAnOpenedMenu(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('opened menu regression skipped (Godot not found)');
    return;
  }
  const refused = windowedRunRefused();
  if (refused !== null) {
    console.log(`opened menu regression skipped (${refused})`);
    return;
  }
  const held: { game: ChildProcess | null } = { game: null };
  const said: string[] = [];
  await withAPlayingEditor(
    ({ adapter, project, runtimeDir }) =>
      (tool) => {
        if (tool === 'play_scene') {
          // The compatibility renderer, since the window is what this needs and not the
          // renderer: Forward+ on a macOS runner's paravirtual Metal device spent twenty
          // seconds compiling its pipelines before the scene ran, with nothing said but the
          // device's name. What the engine says is kept for the next time it does not announce.
          held.game = spawnShown(engine, ['--path', project, '--rendering-method', 'gl_compatibility'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              GDHARNESS_RUNTIME_DIR: runtimeDir,
              GDHARNESS_EDITOR_PID: String(FAKE_EDITOR_PID),
            },
          });
          held.game.stdout?.on('data', (chunk: Buffer) => {
            said.push(String(chunk));
          });
          held.game.stderr?.on('data', (chunk: Buffer) => {
            said.push(String(chunk));
          });
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          return {
            ok: true,
            playing: held.game?.exitCode === null,
            scenePath: 'res://main.tscn',
            debugPort: adapter,
          };
        }
        if (tool === 'stop_playing') {
          held.game?.kill();
          return { ok: true };
        }
        return { ok: true };
      },
    async ({ server, project, start }) => {
      // The scene counts what the button and its menu did, so a menu that reads as closed can
      // be told apart from a click that never pressed the button and from a menu that opened
      // and shut again on its own.
      writeFileSync(
        join(project, 'main.gd'),
        'extends Control\n\nvar presses: int = 0\nvar openings: int = 0\nvar closings: int = 0\n' +
          'var log: Array[String] = []\nvar focus_changed_at: int = 0\n\n\n' +
          'func _ready() -> void:\n' +
          '\tvar pick: OptionButton = $Pick\n' +
          '\tvar menu: PopupMenu = pick.get_popup()\n' +
          '\tpick.pressed.connect(func() -> void:\n\t\tpresses += 1\n\t\t_note("pressed"))\n' +
          '\tmenu.about_to_popup.connect(func() -> void:\n\t\topenings += 1\n\t\t_note("about_to_popup"))\n' +
          '\tmenu.popup_hide.connect(func() -> void:\n\t\tclosings += 1\n\t\t_note("popup_hide"))\n' +
          '\tmenu.focus_entered.connect(func() -> void: _note("menu focus_entered"))\n' +
          '\tmenu.focus_exited.connect(func() -> void: _note("menu focus_exited"))\n' +
          '\tmenu.visibility_changed.connect(func() -> void: _note("menu visible %s" % menu.visible))\n' +
          '\tget_window().focus_entered.connect(func() -> void: _focus("window focus_entered"))\n' +
          '\tget_window().focus_exited.connect(func() -> void: _focus("window focus_exited"))\n' +
          '\tget_window().size_changed.connect(func() -> void: _note("window size %s" % get_window().size))\n\n\n' +
          'func _note(what: String) -> void:\n' +
          '\tlog.append("%d %s" % [Engine.get_process_frames(), what])\n\n\n' +
          'func _focus(what: String) -> void:\n' +
          '\tfocus_changed_at = Engine.get_process_frames()\n' +
          '\t_note(what)\n\n\n' +
          'func focus_settled() -> bool:\n' +
          '\treturn get_window().has_focus() and Engine.get_process_frames() - focus_changed_at >= 30\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Control"]\nanchors_preset = 15\n' +
          'anchor_right = 1.0\nanchor_bottom = 1.0\nscript = ExtResource("1")\n\n' +
          '[node name="Pick" type="OptionButton" parent="."]\noffset_left = 20.0\n' +
          'offset_top = 20.0\noffset_right = 200.0\noffset_bottom = 60.0\nselected = 0\n' +
          'item_count = 3\npopup/item_0/text = "One"\npopup/item_0/id = 0\n' +
          'popup/item_1/text = "Two"\npopup/item_1/id = 1\n' +
          'popup/item_2/text = "Three"\npopup/item_2/id = 2\n',
      );
      const started = await start(WINDOWED_BOOT_MS);
      assert.equal(
        get(started.answer, 'runtime', 'listening'),
        true,
        `${JSON.stringify(started.answer)}\nthe engine said:\n${said.join('')}`,
      );
      // Printed so the wait above can be sized to what a windowed boot takes on each leg.
      console.log(`opened menu: the windowed engine announced after ${started.waitedMs}ms`);
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        );
      const property = async (nodePath: string, name: string): Promise<unknown> =>
        get(await call('runtime_inspect', { op: 'property', nodePath, property: name }), 'value');
      const settle = async (): Promise<unknown> => await call('runtime_wait', { op: 'frames', frames: 3 });
      const account = async (): Promise<string> => {
        const counted = await Promise.all(
          ['presses', 'openings', 'closings'].map(
            async (name) => `${name} ${String(await property('/root/Main', name))}`,
          ),
        );
        const focused = await call('runtime_invoke', {
          op: 'call',
          nodePath: '/root',
          method: 'has_focus',
        });
        const noted = asArray(await property('/root/Main', 'log'))
          .map(text)
          .join('; ');
        return `${counted.join(', ')}, window focused ${JSON.stringify(get(focused, 'result'))}, noted: ${noted}`;
      };

      // The window has to be the focused one before the menu is opened, and to have been so
      // for a while. The macOS runner focuses it a frame or two after the game announces, and
      // an embedded popup closes when its window's focus moves: a menu opened on the frame
      // before that focus arrived was read as closed, with the log showing focus_entered on the
      // window, focus_exited on the menu and popup_hide on the same frame. Held for thirty
      // frames rather than read once, because the runner's focus also flickers: a window read as
      // focused lost it on frame 3 and got it back on frame 7, and the menu opened on frame 6
      // was closed by the return. A player's window is focused long before they click, so this
      // is the fixture catching up with that, not the click. Through the wait, which walks the
      // call again every frame.
      const settled = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'focus_settled()',
        value: true,
        timeoutMs: 15_000,
      });
      assert.equal(
        get(settled, 'met'),
        true,
        `the window should have held the focus for thirty frames before anything is clicked: ${JSON.stringify(settled)}, ${await account()}. A focus_exited in that log, or a window that never reads as focused, is another window on this desktop holding the foreground rather than anything about the input path: check what else is open before reading this as a fault here.`,
      );

      const clicked = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Pick' });
      assert.equal(get(clicked, 'landed'), true, JSON.stringify(clicked));
      await settle();
      const menus = asArray(
        get(await call('runtime_inspect', { op: 'find', className: 'PopupMenu' }), 'nodes'),
      );
      assert.equal(menus.length, 1, 'the button owns one menu');
      const menu = text(get(menus[0], 'path'));
      assert.equal(
        await property(menu, 'visible'),
        true,
        `the click opened the menu: ${await account()}, click ${JSON.stringify(clicked)}`,
      );
      // Printed on a pass too, so a leg where it fails has a working leg's reading beside it.
      console.log(`opened menu: after the click, ${await account()}`);

      await call('runtime_input', { op: 'key', keycode: 'Down' });
      await settle();
      assert.equal(
        await property(menu, 'visible'),
        true,
        `an arrow key leaves the menu open: ${await account()}`,
      );
      await call('runtime_input', { op: 'key', keycode: 'Enter' });
      await settle();
      assert.equal(await property(menu, 'visible'), false, `Enter closes it: ${await account()}`);
      assert.equal(await property('/root/Main/Pick', 'selected'), 0, 'having chosen nothing');

      const chosen = await call('runtime_input', { op: 'choose', nodePath: '/root/Main/Pick', index: 2 });
      assert.equal(get(chosen, 'type'), 'chosen', JSON.stringify(chosen));
      await settle();
      assert.equal(await property('/root/Main/Pick', 'selected'), 2, 'choose is what selects');
      assert.equal(await property('/root/Main/Pick', 'text'), 'Three', 'and the button shows it');

      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    },
    { realAddon: true, engine, held },
  );
}

/**
 * A capture asked for the moment the game announces is a picture of what the game drew.
 *
 * The runtime announces itself before the game's first frame, and until a frame has been drawn the
 * viewport texture holds nothing the game drew: blank here, solid white downstream, where it was
 * answered as a screenshot and read as the game flashing white on boot. The main scene takes three
 * seconds over its `_ready`, which falls after the announcement and before the first frame, so the
 * capture sent on the announcement is read before anything is drawn on every machine rather than
 * on a slow one. Asked for at one pixel, so the answer is the scene's one colour and needs no
 * decoder: a one-pixel PNG row reads the same under every filter.
 */
export async function testACaptureBeforeTheFirstFrameWaitsForIt(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('first frame capture regression skipped (Godot not found)');
    return;
  }
  const refused = windowedRunRefused();
  if (refused !== null) {
    console.log(`first frame capture regression skipped (${refused})`);
    return;
  }
  const held: { game: ChildProcess | null } = { game: null };
  const said: string[] = [];
  await withAPlayingEditor(
    ({ adapter, project, runtimeDir }) =>
      (tool) => {
        if (tool === 'play_scene') {
          held.game = spawnShown(engine, ['--path', project, '--rendering-method', 'gl_compatibility'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              GDHARNESS_RUNTIME_DIR: runtimeDir,
              GDHARNESS_EDITOR_PID: String(FAKE_EDITOR_PID),
            },
          });
          held.game.stdout?.on('data', (chunk: Buffer) => {
            said.push(String(chunk));
          });
          held.game.stderr?.on('data', (chunk: Buffer) => {
            said.push(String(chunk));
          });
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          return {
            ok: true,
            playing: held.game?.exitCode === null,
            scenePath: 'res://main.tscn',
            debugPort: adapter,
          };
        }
        if (tool === 'stop_playing') {
          held.game?.kill();
          return { ok: true };
        }
        return { ok: true };
      },
    async ({ server, project, start }) => {
      writeFileSync(
        join(project, 'main.gd'),
        'extends ColorRect\n\n\nfunc _ready() -> void:\n\tOS.delay_msec(3000)\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="ColorRect"]\nanchors_preset = 15\nanchor_right = 1.0\n' +
          'anchor_bottom = 1.0\ncolor = Color(0.2, 0.4, 0.8, 1)\nscript = ExtResource("1")\n',
      );
      try {
        const started = await start(WINDOWED_BOOT_MS);
        assert.equal(
          get(started.answer, 'runtime', 'listening'),
          true,
          `${JSON.stringify(started.answer)}\nthe engine said:\n${said.join('')}`,
        );
        const answered = await server.request(
          'tools/call',
          { name: 'runtime_capture', arguments: { op: 'screenshot', width: 1, height: 1 } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const image = asArray(get(answered, 'result', 'content')).find(
          (chunk) => get(chunk, 'type') === 'image',
        );
        assert.ok(image !== undefined, `the capture should answer an image: ${JSON.stringify(answered)}`);
        const png = Buffer.from(String(get(image, 'data')), 'base64');
        const pixel = [...onePixelOf(png)];
        const expected = [51, 102, 204];
        assert.ok(
          expected.every((channel, index) => Math.abs((pixel[index] ?? -1) - channel) <= 3),
          `the capture should be the scene's colour ${expected.join(',')}, not ${pixel.join(',')}`,
        );
      } finally {
        await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop' } },
          ENGINE_CALL_TIMEOUT_MS,
        );
      }
    },
    { realAddon: true, engine, held },
  );
}

/**
 * A capture of a SubViewport the game no longer redraws is the viewport now, not its last frame.
 *
 * A SubViewport set to update once, disabled, or updating only while a hidden container shows it
 * keeps the texture it last drew. The capture read that texture and answered it as the viewport as
 * it is. The game here draws its SubViewport red once and then turns the rectangle in it blue
 * without drawing again, so an answer of red is the stale frame.
 *
 * Windowed, since nothing is drawn without a window. On Windows the server starts it on a desktop
 * of its own, where it renders and shows nothing, so it runs here as well as on CI.
 *
 * Run again in low-processor mode, where the engine draws a frame only when something has changed.
 * A still game there draws none, so a capture waiting for the next drawn frame waited for good.
 */
export async function testASubViewportCaptureIsDrawnNow(): Promise<void> {
  await aSubViewportCaptureIsDrawnNow(false);
  await aSubViewportCaptureIsDrawnNow(true);
}

async function aSubViewportCaptureIsDrawnNow(lowProcessor: boolean): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('subviewport capture regression skipped (Godot not found)');
    return;
  }
  const refused = process.platform === 'win32' ? null : windowedRunRefused();
  if (refused !== null) {
    console.log(`subviewport capture regression skipped (${refused})`);
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-subviewport-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-subviewport-rt-'));
  writeTheSubViewportGame(project, lowProcessor);
  await captureTheSubViewportAsItIsNow(engine, project, runtimeDir, lowProcessor);
}

/** A game whose SubViewport turns blue after a second, and then draws nothing while it waits if the project is low-processor. */
function writeTheSubViewportGame(project: string, lowProcessor: boolean): void {
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  writeFileSync(
    join(project, 'project.godot'),
    `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Sub"\nrun/main_scene="res://main.tscn"\n${lowProcessor ? 'run/low_processor_mode=true\n' : ''}\n` +
      '[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
      '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    'extends Node\n\n\nfunc _ready() -> void:\n\tawait get_tree().create_timer(1.0).timeout\n' +
      '\t($Sub/Colour as ColorRect).color = Color(0, 0, 1)\n' +
      '\tprint("low processor ", OS.low_processor_usage_mode)\n\tprint("turned blue")\n' +
      '\tawait get_tree().create_timer(1.0).timeout\n\tvar before: int = Engine.get_frames_drawn()\n' +
      '\tawait get_tree().create_timer(1.0).timeout\n' +
      '\tprint("drawn while still: ", Engine.get_frames_drawn() - before)\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n\n' +
      '[node name="Sub" type="SubViewport" parent="."]\nsize = Vector2i(4, 4)\nrender_target_update_mode = 1\n\n' +
      '[node name="Colour" type="ColorRect" parent="Sub"]\noffset_right = 4.0\noffset_bottom = 4.0\ncolor = Color(1, 0, 0, 1)\n',
  );
}

/** Plays the game and holds the capture of the SubViewport to the blue it has now, not the red it last drew. */
async function captureTheSubViewportAsItIsNow(
  engine: string,
  project: string,
  runtimeDir: string,
  lowProcessor: boolean,
): Promise<void> {
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  let stopped = false;
  try {
    await server.initialize('regression-test');
    const started = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: { projectPath: project, op: 'start', headless: false, runtimeWaitMs: WINDOWED_BOOT_MS },
        },
        WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
    let printed = '';
    for (let waited = 0; waited < 30_000 && !printed.includes('drawn while still'); waited += 250) {
      await delay(250);
      printed = textOf(await server.request('tools/call', { name: 'editor_output', arguments: {} })) ?? '';
    }
    assert.match(printed, /turned blue/, `the game should turn the rectangle blue: ${printed}`);
    const how = lowProcessor ? 'in low-processor mode' : 'redrawn every frame';
    assert.match(printed, new RegExp(`low processor ${String(lowProcessor)}`), `${how}: ${printed}`);
    if (lowProcessor) {
      // The fault needs a game that draws nothing while it waits.
      assert.match(printed, /drawn while still: 0\b/, `${how}: the game is still: ${printed}`);
    }

    const answered = await server.request(
      'tools/call',
      {
        name: 'runtime_capture',
        arguments: { op: 'viewport', viewportPath: '/root/Main/Sub', width: 1, height: 1 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const image = asArray(get(answered, 'result', 'content')).find((chunk) => get(chunk, 'type') === 'image');
    assert.ok(image !== undefined, `${how}: the capture should answer an image: ${JSON.stringify(answered)}`);
    const pixel = [...onePixelOf(Buffer.from(String(get(image, 'data')), 'base64'))];
    assert.ok(
      (pixel[2] ?? 0) > 200 && (pixel[0] ?? 255) < 50,
      `${how}: the SubViewport as it is now, blue, not the red it last drew: ${pixel.join(',')}`,
    );
    await stopItsRun(server);
    stopped = true;
  } finally {
    if (!stopped) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * A start on a project holding a runtime addon other than this server's is refused, naming the
 * upgrade, and once the upgrade's addon is in place the game starts and says nothing of the kind.
 *
 * No runtime_* call is sent to such a game. Started anyway, the answer said so only when the game
 * announced inside the start's wait, so a caller learned it from the refusal of the first call they
 * made. The project here holds the runtime addon of this release with one script changed and markers
 * naming that build, which is a different build of the same version, as a project set up before a
 * rebuild has. A changed script without markers is a copy that cannot say, which is not called stale.
 */
export async function testAStartRefusesAnotherBuildOfItsRuntimeAddon(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('stale runtime start regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-stale-start-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-stale-start-rt-'));
  const addon = join(project, 'addons', 'gdharness_runtime');
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), addon, { recursive: true });
  const autoload = join(addon, 'runtime_autoload.gd');
  const shipped = readFileSync(autoload, 'utf8');
  const another = `${shipped}\n# Another build of the same version.\n`;
  writeFileSync(autoload, another);
  writeFileSync(join(addon, '.gdharness-version'), `${SERVER_VERSION}\n`);
  writeFileSync(join(addon, '.gdharness-digest'), `${createHash('sha256').update(another).digest('hex')}\n`);
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Stale"\nrun/main_scene="res://main.tscn"\n\n' +
      '[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  assert.notEqual(installedRuntimeDigest(project), shippedRuntimeDigest(), 'the project holds another build');
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const start = async (): Promise<unknown> =>
    parseTextContent(
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: project, op: 'start', headless: true } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
  const stop = async (): Promise<void> => {
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  };
  try {
    await server.initialize('regression-test');
    const behind =
      textOf(
        await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { projectPath: project, op: 'start', headless: true } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      ) ?? '';
    assert.match(
      behind,
      new RegExp(
        `holds a different build of the runtime addon from the one this ${SERVER_VERSION.replaceAll('.', '\\.')} server ships, so a game started on it would be asked nothing\\.`,
      ),
      behind,
    );
    const upgraded = new RegExp(
      `Run {2}${runnerPrefix()} gdharness@${SERVER_VERSION.replaceAll('.', '\\.')} upgrade "([^"]+)" {2}in a shell`,
    ).exec(behind);
    assert.ok(upgraded, `and names the upgrade, since the project's own addon is the other build: ${behind}`);
    assert.equal(realpathSync(upgraded[1] ?? ''), realpathSync(project), `of this project: ${behind}`);
    assert.deepEqual(discoverRuntimes([runtimeDir]), [], 'and started no game');

    writeFileSync(autoload, shipped);
    writeFileSync(join(addon, '.gdharness-digest'), `${shippedRuntimeDigest()}\n`);
    const current = await start();
    try {
      const said = JSON.stringify(current);
      assert.deepEqual(
        [
          get(current, 'runtime', 'listening'),
          get(current, 'runtime', 'addonIsStale'),
          get(current, 'runtime', 'staleNote'),
        ],
        [true, undefined, undefined],
        `on the shipped addon the start says nothing of it: ${said}`,
      );
    } finally {
      await stop();
    }
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * A screenshot holds the game's windows that the root viewport does not draw.
 *
 * With subwindows not embedded, a dialog or a popup is an operating-system window with a render
 * target of its own, and the capture of the root viewport showed the screen without it. The game
 * here fills its screen blue and opens a borderless red window over the right half of it, so a
 * picture brought down to one pixel is half red only when the window is in it, where it sits.
 *
 * Windowed, since nothing is drawn without a window. On Windows it runs on a desktop of its own.
 */
export async function testAScreenshotHoldsTheGamesOwnWindows(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('native window capture regression skipped (Godot not found)');
    return;
  }
  const refused = process.platform === 'win32' ? null : windowedRunRefused();
  if (refused !== null) {
    console.log(`native window capture regression skipped (${refused})`);
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-native-window-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-native-window-rt-'));
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Native"\nrun/main_scene="res://main.tscn"\n\n' +
      '[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
      '[display]\n\nwindow/size/viewport_width=200\nwindow/size/viewport_height=200\n' +
      'window/subwindows/embed_subwindows=false\n\n' +
      '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    'extends Node\n\n\nfunc _ready() -> void:\n\tvar over: Window = $Over\n' +
      '\tover.position = get_window().position + Vector2i(100, 0)\n\tover.show()\n\tprint("window open")\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n\n' +
      '[node name="Screen" type="ColorRect" parent="."]\noffset_right = 200.0\noffset_bottom = 200.0\ncolor = Color(0, 0, 1, 1)\n\n' +
      '[node name="Over" type="Window" parent="."]\nsize = Vector2i(100, 200)\nvisible = false\nborderless = true\nunfocusable = true\n\n' +
      '[node name="Red" type="ColorRect" parent="Over"]\noffset_right = 100.0\noffset_bottom = 200.0\ncolor = Color(1, 0, 0, 1)\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const run = { stopped: false };
  try {
    await server.initialize('regression-test');
    await captureTheScreenWithTheGamesOwnWindowOverIt(server, project);
    await captureTheOwnWindowShownAndThenHidden(server);
    await captureTheScreenWithTheOwnWindowMinimised(server);
    await stopTheGameWithItsOwnWindowCleanly(server, run);
  } finally {
    if (!run.stopped) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/** The screenshot, brought down to one pixel, is half red where the game's own window lies over the right half. */
async function captureTheScreenWithTheGamesOwnWindowOverIt(
  server: ServerProcess,
  project: string,
): Promise<void> {
  const started = parseTextContent(
    await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: false, runtimeWaitMs: WINDOWED_BOOT_MS },
      },
      WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
    ),
  );
  assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
  let printed = '';
  for (let waited = 0; waited < 30_000 && !printed.includes('window open'); waited += 250) {
    await delay(250);
    printed = textOf(await server.request('tools/call', { name: 'editor_output', arguments: {} })) ?? '';
  }
  assert.match(printed, /window open/, `the game should open its window: ${printed}`);
  await server.request('tools/call', { name: 'runtime_wait', arguments: { op: 'frames', frames: 5 } });

  const answered = await server.request(
    'tools/call',
    { name: 'runtime_capture', arguments: { op: 'screenshot', width: 1, height: 1 } },
    ENGINE_CALL_TIMEOUT_MS,
  );
  const image = asArray(get(answered, 'result', 'content')).find((chunk) => get(chunk, 'type') === 'image');
  assert.ok(image !== undefined, `the capture should answer an image: ${JSON.stringify(answered)}`);
  const pixel = [...onePixelOf(Buffer.from(String(get(image, 'data')), 'base64'))];
  // Half and half, because the window lies over the right half: all blue is the window left out,
  // and anything else is it laid in the wrong place.
  const even = (value: number | undefined): boolean => value !== undefined && value > 100 && value < 160;
  assert.ok(
    even(pixel[0]) && even(pixel[2]),
    `the screen with the game's red window over its right half: ${pixel.join(',')}`,
  );
}

/** A capture of the window over the screen, brought down to one pixel. */
async function captureTheOverWindow(server: ServerProcess): Promise<JsonRpcMessage> {
  return await server.request(
    'tools/call',
    {
      name: 'runtime_capture',
      arguments: { op: 'viewport', viewportPath: '/root/Main/Over', width: 1, height: 1 },
    },
    ENGINE_CALL_TIMEOUT_MS,
  );
}

/** The window on its own is captured as the red it draws while shown, and refused once hidden. */
async function captureTheOwnWindowShownAndThenHidden(server: ServerProcess): Promise<void> {
  // The window on its own, shown and then hidden. Hidden it holds no frame, and asking it for its
  // image made the engine log an error into the game's output, so the run stopped unclean for the
  // capture's doing rather than the game's.
  const ofTheWindow = (): Promise<JsonRpcMessage> => captureTheOverWindow(server);
  const shown = await ofTheWindow();
  const shownImage = asArray(get(shown, 'result', 'content')).find((chunk) => get(chunk, 'type') === 'image');
  assert.ok(shownImage !== undefined, `a shown window is captured: ${JSON.stringify(shown)}`);
  const red = [...onePixelOf(Buffer.from(String(get(shownImage, 'data')), 'base64'))];
  assert.ok((red[0] ?? 0) > 200 && (red[2] ?? 255) < 60, `as the red it draws: ${red.join(',')}`);
  await server.request('tools/call', {
    name: 'runtime_invoke',
    arguments: { op: 'set', nodePath: '/root/Main/Over', property: 'visible', value: false },
  });
  const hidden = textOf(await ofTheWindow()) ?? '';
  assert.match(
    hidden,
    /The Window at \/root\/Main\/Over is hidden, so nothing is drawn to it\. Show it \(its visible property\) and ask again\./,
    hidden,
  );
  for (const [property, value] of [
    ['visible', true],
    ['mode', 1],
  ] as const) {
    await server.request('tools/call', {
      name: 'runtime_invoke',
      arguments: { op: 'set', nodePath: '/root/Main/Over', property, value },
    });
  }
}

/** A minimised window is refused where the platform minimises it, and is not laid over the screen. */
async function captureTheScreenWithTheOwnWindowMinimised(server: ServerProcess): Promise<void> {
  const ofTheWindow = (): Promise<JsonRpcMessage> => captureTheOverWindow(server);
  // Windows minimises the window on its desktop by itself. An X server with no window manager
  // has nobody to take the request, so there the window says whether it went.
  const mode = get(
    parseTextContent(
      await server.request('tools/call', {
        name: 'runtime_inspect',
        arguments: { op: 'property', nodePath: '/root/Main/Over', property: 'mode' },
      }),
    ),
    'value',
  );
  if (process.platform === 'win32' || mode === 1) {
    const minimised = textOf(await ofTheWindow()) ?? '';
    assert.match(
      minimised,
      /Nothing is being drawn to the Window at \/root\/Main\/Over, which is minimised\. Restore it and ask again\./,
      `${minimised} (mode ${String(mode)})`,
    );
    // Nor is it laid over the screen: it is not on it, and its texture still holds the red it
    // last drew over the right half.
    const without = await server.request(
      'tools/call',
      { name: 'runtime_capture', arguments: { op: 'screenshot', width: 1, height: 1 } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const withoutImage = asArray(get(without, 'result', 'content')).find(
      (chunk) => get(chunk, 'type') === 'image',
    );
    assert.ok(withoutImage !== undefined, `the screen is still captured: ${JSON.stringify(without)}`);
    const blue = [...onePixelOf(Buffer.from(String(get(withoutImage, 'data')), 'base64'))];
    assert.ok(
      (blue[0] ?? 255) < 60 && (blue[2] ?? 0) > 200,
      `the screen without the minimised window: ${blue.join(',')}`,
    );
  } else {
    console.log(`minimised window capture step skipped: the window manager left it in mode ${String(mode)}`);
  }
}

/** The run stops clean, the refusals having asked the engine nothing. Notes in [run] whether it stopped. */
async function stopTheGameWithItsOwnWindowCleanly(
  server: ServerProcess,
  run: { stopped: boolean },
): Promise<void> {
  const ended = parseTextContent(
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { op: 'stop' } },
      ENGINE_CALL_TIMEOUT_MS,
    ),
  );
  run.stopped = get(ended, 'stopped') === true;
  assert.deepEqual(
    [get(ended, 'stopped'), get(ended, 'errors'), get(ended, 'clean')],
    [true, 0, true],
    `and the run stops clean, the refusal having asked the engine nothing: ${JSON.stringify(ended)}`,
  );
}

/**
 * A windowed game on the hidden desktop reads its vsync as off and its frames as capped. That
 * desktop has no display, and a Vulkan game waiting on a refresh there drew two frames a second,
 * which only the command line can prevent, since the boot splash presents before any script runs.
 * Read inside the game, since its own reading is the effect the flags are for. Off Windows the
 * window has a display and is given neither.
 */
export async function testAGameOnTheHiddenDesktopIsNotHeldToARefresh(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('hidden desktop pacing regression skipped (Godot not found)');
    return;
  }
  const refused = process.platform === 'win32' ? null : windowedRunRefused();
  if (refused !== null) {
    console.log(`hidden desktop pacing regression skipped (${refused})`);
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-paced-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-paced-rt-'));
  // The game's user data, which would otherwise go in the user's own application data.
  const saves = mkdtempSync(join(tmpdir(), 'gdharness-paced-saves-'));
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  const settings = (application: string): string =>
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Paced"\n' +
    `run/main_scene="res://main.tscn"\n${application}\n` +
    '[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n';
  writeFileSync(join(project, 'project.godot'), settings(''));
  writeFileSync(
    join(project, 'main.gd'),
    'extends Node\n\n\nfunc _ready() -> void:\n' +
      '\tprint("paced vsync=%d max_fps=%d" % [DisplayServer.window_get_vsync_mode(), Engine.max_fps])\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  // What the start put on the command line, and what the game read of its pacing.
  const runWith = async (extra: Record<string, unknown>): Promise<{ arguments: unknown; paced: string }> => {
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: {
          projectPath: project,
          op: 'start',
          headless: false,
          savesIn: saves,
          runtimeWaitMs: WINDOWED_BOOT_MS,
          ...extra,
        },
      },
      WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
    );
    const answer = parseTextContent(started);
    assert.equal(
      get(answer, 'runtime', 'listening'),
      true,
      `${JSON.stringify(extra)} starts a game: ${textOf(started) ?? JSON.stringify(started)}`,
    );
    // Read until the scene has said it. The runtime is an autoload and announces before the main
    // scene's _ready prints, so on a slow runner a single read straight after found only the banner.
    const deadline = Date.now() + 30_000;
    let printed = '';
    let paced: string | undefined;
    while (paced === undefined && Date.now() < deadline) {
      printed = textOf(await server.request('tools/call', { name: 'editor_output', arguments: {} })) ?? '';
      paced = /paced (vsync=\d+ max_fps=\d+)/.exec(printed)?.[1];
      if (paced === undefined) {
        await delay(250);
      }
    }
    await stopItsRun(server);
    return { arguments: get(answer, 'arguments'), paced: paced ?? `nothing said: ${printed}` };
  };
  let stopped = true;
  try {
    await server.initialize('regression-test');
    stopped = false;
    const hidden = process.platform === 'win32';
    const own = await runWith({});
    assert.equal(
      own.paced,
      hidden ? `vsync=0 max_fps=${String(HIDDEN_WINDOW_FPS)}` : 'vsync=1 max_fps=0',
      `the game reads its pacing as the desktop it is on sets it: ${JSON.stringify(own.arguments)}`,
    );
    const asked = await runWith({ engineArgs: ['--max-fps', '30'] });
    assert.equal(asked.paced, hidden ? 'vsync=0 max_fps=30' : 'vsync=1 max_fps=30', "the caller's cap holds");
    writeFileSync(join(project, 'project.godot'), settings('run/max_fps=24\n'));
    const capped = await runWith({});
    assert.equal(
      capped.paced,
      hidden ? 'vsync=0 max_fps=24' : 'vsync=1 max_fps=24',
      "the project's cap holds",
    );
    if (hidden && windowedRunRefused() === null) {
      // On the desktop in use the display has a refresh to wait on, so nothing is turned off.
      const shown = await runWith({ visible: true });
      assert.equal(
        shown.paced,
        'vsync=1 max_fps=24',
        `a visible window keeps its vsync: ${JSON.stringify(shown.arguments)}`,
      );
    }
    await server.stop();
    stopped = true;
  } finally {
    if (!stopped) {
      await server.stop();
    }
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
    rmSync(saves, { recursive: true, force: true });
  }
}

/**
 * Input that names nothing, or reaches nothing, says what would have worked.
 *
 * Found by probe 117:
 * - a misspelt key was refused as "Invalid key_label: Spaec", naming a field nobody passes and no
 *   key
 * - a wait on a signal the node lacks named none of the ones it has
 * - a click outside the window answered exactly as one that landed.
 */
export async function testInputThatReachesNothingSaysWhatWould(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('input refusal regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-input-refused-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-input-refused-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Input refused"\n' +
      'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
      'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    'extends Node\n\nsignal reached(total: int)\n\nvar last_key: int = 0\n\n\n' +
      'func _input(event: InputEvent) -> void:\n\tif event is InputEventKey and event.pressed:\n' +
      '\t\tlast_key = (event as InputEventKey).keycode\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    const said = textOf(answered) ?? JSON.stringify(answered);
    return { said, answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered) };
  };
  let started = false;
  try {
    await server.initialize('regression-test');
    const start = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    started = get(start.answer, 'started') === true;
    assert.ok(started, start.said);

    const space = await call('runtime_input', { op: 'key', keycode: 'Space' });
    assert.ok(space.answer !== null, space.said);
    const misspelt = await call('runtime_input', { op: 'key', keycode: 'Spaec' });
    assert.equal(misspelt.answer, null, misspelt.said);
    assert.match(
      misspelt.said,
      /^No key is called Spaec\. The nearest key names? (?:is|are) [^.]*\bSpace\b[^.]*\. A key is named as Godot names it/,
      `a misspelt key is offered the key it was meant to be: ${misspelt.said}`,
    );
    // Finding those names asks the engine to spell every code, and it prints an error for each code
    // that has no name: 136 of them, which on a loaded Windows runner took the refusal past its
    // ten-second wait, and which the game's log counted as errors the game made.
    const output = await call('editor_output', { op: 'run' });
    assert.deepEqual(
      [get(output.answer, 'errors'), output.said.includes('Unicode parsing error')],
      [0, false],
      `the refusal leaves the game's log as it was: ${output.said}`,
    );
    const pressed = await call('runtime_invoke', {
      op: 'call',
      nodePath: '/root/Main',
      method: 'get',
      args: ['last_key'],
    });
    assert.equal(get(pressed.answer, 'result'), 32, `and only the key that was one arrived: ${pressed.said}`);

    const unknown = await call('runtime_wait', {
      op: 'signal',
      nodePath: '/root/Main',
      signal: 'reachd',
      timeoutMs: 500,
    });
    assert.match(
      unknown.said,
      /\/root\/Main has no signal reachd\. The nearest it has (?:is|are) reached\b/,
      `a signal the node lacks is offered the nearest it has: ${unknown.said}`,
    );

    const inside = await call('runtime_input', { op: 'mouse_click', x: 10, y: 10 });
    assert.equal(
      get(inside.answer, 'outside_viewport'),
      undefined,
      `a click inside says nothing more: ${inside.said}`,
    );
    const outside = await call('runtime_input', { op: 'mouse_click', x: -40, y: 10 });
    assert.match(
      text(get(outside.answer, 'outside_viewport')),
      /^\(-40(?:\.0)?, 10(?:\.0)?\) is outside the window's viewport, .*so no control there receives it/,
      `a click outside the window says it reached no control: ${outside.said}`,
    );
  } finally {
    if (started) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * An operation that refuses answers with its refusal, once.
 *
 * It answered "set_import_options failed (exit code 1): " and then the sentence, and the same
 * sentence again under engine_messages: the name is the operations script's own, which no caller
 * uses, and the exit status read as a crash. The contrast is an engine error in the same call, which
 * is not the refusal and stays under engine_messages.
 */
export async function testARefusalIsSaidOnce(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('refusal regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-refusal-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Refusal"\n\n' +
      '[autoload]\n\nBroken="*res://broken.gd"\n',
  );
  // An autoload that fails to load, so the engine reports an error of its own in the same call.
  writeFileSync(join(project, 'broken.gd'), 'extends Node\n\nfunc _ready() -> void:\n\tthis is not code\n');
  const server = new ServerProcess({ env: { GODOT_PATH: engine, GDHARNESS_PROJECT: project } });
  try {
    await server.initialize('regression-test');
    const answered = await server.request(
      'tools/call',
      {
        name: 'project_settings',
        arguments: {
          projectPath: project,
          op: 'set',
          setting: 'debug/file_logging/max_log_files',
          value: 50.5,
        },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const blocks = asArray(get(answered, 'result', 'content')).map((block) => text(get(block, 'text')));
    const shown = JSON.stringify(blocks);
    assert.equal(get(answered, 'result', 'isError'), true, shown);
    assert.equal(
      blocks[0],
      'debug/file_logging/max_log_files is declared as int, which holds whole numbers, and 50.5 would be cut to fit. Setting it would save a different value than the one asked for.',
      `the refusal is the answer: ${shown}`,
    );
    const messages = asArray(get(JSON.parse(blocks[1] ?? '{}'), 'engine_messages')).map((entry) =>
      text(get(entry, 'text')),
    );
    assert.ok(
      messages.some((message) => message.includes('broken.gd')),
      `the engine's own error stays under engine_messages: ${shown}`,
    );
    assert.ok(
      !messages.some((message) => message.includes('would be cut to fit')),
      `and the refusal is not among them: ${shown}`,
    );
  } finally {
    await server.stop();
    sweep(project);
  }
}

/**
 * What a running game tells a screen reader is read back as a tree.
 *
 * The engine builds the tree only when something asks for it, and nothing on gdharness's desktop
 * did, so a game's NOTIFICATION_ACCESSIBILITY_UPDATE never came. The page here makes three lines
 * of static text in that notification, two with words and a click and one with neither, beside a
 * Label, so the answer has to carry each line's words, role, place and action, and the note has to
 * count the one a screen reader would read as nothing. The same game started without the flag is
 * the contrast: it builds no tree, and the answer says how to make it build one.
 *
 * Windowed, since a headless run has no window to read. UI Automation is Windows' own, so on Linux
 * and macOS the case holds the refusal naming the platform instead.
 */
export async function testWhatTheGameTellsAScreenReaderIsRead(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('accessibility regression skipped (Godot not found)');
    return;
  }
  const refused = process.platform === 'win32' ? null : windowedRunRefused();
  if (refused !== null) {
    console.log(`accessibility regression skipped (${refused})`);
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-accessibility-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-accessibility-rt-'));
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Accessible"\nrun/main_scene="res://main.tscn"\n\n' +
      '[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
      '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    'extends Node\n\n\nfunc _ready() -> void:\n\t($Page as Control).grab_focus()\n',
  );
  writeFileSync(
    join(project, 'page.gd'),
    [
      'extends Control',
      '',
      'var lines: Array[RID] = []',
      '',
      '',
      'func _notification(what: int) -> void:',
      '\tif what != NOTIFICATION_ACCESSIBILITY_UPDATE:',
      '\t\treturn',
      '\tfor line: RID in lines:',
      '\t\tDisplayServer.accessibility_free_element(line)',
      '\tlines.clear()',
      '\tfor at: int in 3:',
      '\t\tvar line: RID = DisplayServer.accessibility_create_sub_element(',
      '\t\t\tget_accessibility_element(), DisplayServer.ROLE_STATIC_TEXT',
      '\t\t)',
      '\t\tDisplayServer.accessibility_update_set_bounds(line, Rect2(0, at * 20, 100, 20))',
      '\t\tif at < 2:',
      '\t\t\tDisplayServer.accessibility_update_set_value(line, ["One", "Two"][at])',
      '\t\t\tDisplayServer.accessibility_update_add_action(line, DisplayServer.ACTION_CLICK, _clicked)',
      '\t\tlines.append(line)',
      '',
      '',
      'func _clicked(_data: Variant) -> void:',
      '\tpass',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=4 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n' +
      '[ext_resource type="Script" path="res://page.gd" id="2"]\n' +
      '[ext_resource type="Script" path="res://volume.gd" id="3"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n\n' +
      '[node name="Page" type="Control" parent="."]\noffset_right = 200.0\noffset_bottom = 100.0\n' +
      'focus_mode = 2\naccessibility_name = "Page"\nscript = ExtResource("2")\n\n' +
      '[node name="Three" type="Label" parent="."]\noffset_top = 120.0\noffset_right = 200.0\noffset_bottom = 143.0\n' +
      'tooltip_text = "Hover words"\naccessibility_description = "The third line"\ntext = "Three"\n\n' +
      // A log line drawn as a RichTextLabel with a link, in plain containers, all of which
      // AccessKit leaves out, so its text surfaces under the window.
      '[node name="Log" type="VBoxContainer" parent="."]\noffset_top = 160.0\noffset_right = 400.0\noffset_bottom = 200.0\n\n' +
      '[node name="Row" type="HBoxContainer" parent="Log"]\nlayout_mode = 2\n\n' +
      '[node name="Line" type="RichTextLabel" parent="Log/Row"]\nlayout_mode = 2\nsize_flags_horizontal = 3\n' +
      'bbcode_enabled = true\nfit_content = true\ntext = "[url=ticket]Rena[/url] gave up waiting on ticket 235"\n\n' +
      // Two drawn on one rectangle, which only their words tell apart.
      '[node name="Under" type="RichTextLabel" parent="."]\noffset_top = 220.0\noffset_right = 300.0\noffset_bottom = 250.0\n' +
      'text = "Beneath words"\n\n' +
      '[node name="Over" type="RichTextLabel" parent="."]\noffset_top = 220.0\noffset_right = 300.0\noffset_bottom = 250.0\n' +
      'text = "Above words"\n\n' +
      // A Label over both that holds their words too: UI Automation shows it, so its own parts
      // would be under it, and it is no candidate for a part found elsewhere.
      '[node name="Caption" type="Label" parent="."]\noffset_top = 220.0\noffset_right = 300.0\noffset_bottom = 250.0\n' +
      'text = "Beneath words, Above words"\n\n' +
      // Named so its path begins with the log's, which a narrowing to the log must not take.
      '[node name="Logbook" type="Label" parent="."]\noffset_top = 270.0\noffset_right = 300.0\noffset_bottom = 293.0\n' +
      'text = "Logbook words"\n\n' +
      // A slider whose game says its value in words.
      '[node name="Volume" type="HSlider" parent="."]\noffset_top = 310.0\noffset_right = 200.0\noffset_bottom = 330.0\n' +
      'value = 75.0\nscript = ExtResource("3")\n',
  );
  writeFileSync(
    join(project, 'volume.gd'),
    [
      'extends HSlider',
      '',
      '',
      'func _notification(what: int) -> void:',
      '\tif what == NOTIFICATION_ACCESSIBILITY_UPDATE:',
      '\t\tDisplayServer.accessibility_update_set_value(get_accessibility_element(), "%d%%" % roundi(value))',
      '',
    ].join('\n'),
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  // What the game answered, read once it has drawn a frame or two.
  // Narrowed reads of the same game, asked after the whole one and before it stops.
  const narrowed: JsonRpcMessage[] = [];
  const readWith = async (
    engineArgs: string[],
    alsoAsk: Record<string, unknown>[] = [],
  ): Promise<JsonRpcMessage> => {
    const started = await server.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: {
          projectPath: project,
          op: 'start',
          headless: false,
          runtimeWaitMs: WINDOWED_BOOT_MS,
          engineArgs,
        },
      },
      WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
    );
    assert.equal(
      get(parseTextContent(started), 'runtime', 'listening'),
      true,
      `${JSON.stringify(engineArgs)} starts a game: ${textOf(started) ?? JSON.stringify(started)}`,
    );
    await server.request(
      'tools/call',
      { name: 'runtime_wait', arguments: { op: 'frames', frames: 10 } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const answered = await server.request(
      'tools/call',
      { name: 'runtime_inspect', arguments: { op: 'accessibility' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    for (const asked of alsoAsk) {
      narrowed.push(
        await server.request(
          'tools/call',
          { name: 'runtime_inspect', arguments: { op: 'accessibility', ...asked } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
    }
    await stopItsRun(server);
    return answered;
  };
  let stopped = true;
  try {
    await server.initialize('regression-test');
    stopped = false;
    if (process.platform !== 'win32') {
      const elsewhere = textOf(await readWith(['--accessibility', 'always'])) ?? '';
      stopped = true;
      assert.match(
        elsewhere,
        /The tree is read through UI Automation, the interface a Windows screen reader uses, and this game runs on (Linux|macOS)/,
        elsewhere,
      );
      return;
    }
    // The first read starts PowerShell cold. A Windows runner once took it past the client's whole
    // deadline, so the time it took is printed beside the stages a slow one says it reached.
    const coldAt = Date.now();
    const unbuilt = textOf(await readWith([])) ?? '';
    console.log(
      `accessibility: the cold read, game start and stop included, took ${String(Date.now() - coldAt)} ms`,
    );
    assert.match(
      unbuilt,
      /UI Automation found nothing in the game's windows: .*this project's is auto\. Start the run with engineArgs \["--accessibility", "always"\]/,
      `a game started without the flag builds no tree, and the answer says how to make it: ${unbuilt}`,
    );
    const asked = await readWith(
      ['--accessibility', 'always'],
      [
        { nodePath: '/root/Main/Log' },
        { says: 'Above words' },
        { nodePath: '/root/Main/Page', properties: ['role', 'name'], limit: 2 },
        { says: '75%', properties: ['node', 'value_text'] },
      ],
    );
    stopped = true;
    const tree = parseTextContent(asked);
    const shown = textOf(asked) ?? JSON.stringify(asked);
    const split = ['start', 'load', 'walk'].map((stage) => get(tree, 'tookMsBy', stage));
    console.log(`accessibility: the built read took ${JSON.stringify(get(tree, 'tookMsBy'))} ms by stage`);
    assert.ok(
      split.every((ms) => typeof ms === 'number' && ms >= 0),
      `the read says where its time went: ${shown}`,
    );
    const window = get(tree, 'windows', 0);
    assert.deepEqual(
      [get(window, 'role'), get(window, 'window_id'), get(window, 'bounds', 'x'), get(window, 'bounds', 'y')],
      ['window', 0, 0, 0],
      `one window, placed at its own corner: ${shown}`,
    );
    assert.match(text(get(window, 'name')), /^Accessible/, `named by its title: ${shown}`);
    const children = asArray(get(window, 'children'));
    const page = children.find((child) => get(child, 'name') === 'Page');
    assert.deepEqual(
      [get(page, 'role'), get(page, 'focused')],
      ['group', true],
      `the page holding the lines, with the focus: ${shown}`,
    );
    const lines = asArray(get(page, 'children')).map((line) => [
      get(line, 'role'),
      get(line, 'name'),
      get(line, 'bounds', 'y'),
      get(line, 'actions'),
    ]);
    assert.deepEqual(
      lines,
      [
        ['text', 'One', 0, ['click']],
        ['text', 'Two', 20, ['click']],
        ['text', '', 40, []],
      ],
      `each line with its words, its place and its action: ${shown}`,
    );
    const label = children.find((child) => get(child, 'name') === 'Three');
    assert.deepEqual(
      [get(label, 'role'), get(label, 'bounds', 'y')],
      ['text', 120],
      `the Label as static text, where it is drawn: ${shown}`,
    );
    assert.match(
      text(get(tree, '_note')),
      /^1 text element\(s\) on screen have no name, so a screen reader reads them as nothing/,
      `the line with no words is counted: ${shown}`,
    );

    // Each element traced to the node that made it, and the parts a node made of itself to it.
    assert.equal(get(window, 'node'), '/root', `the window is the root's: ${shown}`);
    assert.deepEqual(
      [get(page, 'node'), get(label, 'node'), get(label, 'part_of')],
      ['/root/Main/Page', '/root/Main/Three', undefined],
      `the page and the Label by their paths: ${shown}`,
    );
    assert.deepEqual(
      asArray(get(page, 'children')).map((line) => [
        get(line, 'node'),
        get(line, 'part_of'),
        get(line, 'part'),
      ]),
      [
        [undefined, '/root/Main/Page', undefined],
        [undefined, '/root/Main/Page', undefined],
        [undefined, '/root/Main/Page', undefined],
      ],
      `the lines the page made as parts of it: ${shown}`,
    );
    const everything = (element: unknown): unknown[] => [
      element,
      ...asArray(get(element, 'children') ?? []).flatMap(everything),
    ];
    const all = everything(window);
    const announcing = all.filter((child) => get(child, 'part') === 'announcement');
    assert.deepEqual(
      announcing.map((child) => [
        get(child, 'role'),
        get(child, 'name'),
        get(child, 'part_of'),
        get(child, 'bounds'),
      ]),
      [['text', '', '/root', undefined]],
      `the window's own nameless text is its announcement element, and nothing else is: ${shown}`,
    );
    const saying = (words: string): unknown[] =>
      all.filter((child) => text(get(child, 'name') ?? '').includes(words));
    const logLine = saying('gave up waiting on ticket 235');
    assert.ok(logLine.length > 0, `the log line is in the tree: ${shown}`);
    assert.deepEqual(
      logLine.map((child) => [get(child, 'part_of'), get(child, 'part'), get(child, 'part_of_candidates')]),
      logLine.map(() => ['/root/Main/Log/Row/Line', undefined, undefined]),
      `a RichTextLabel's text in plain containers is the label's, not the window's: ${shown}`,
    );
    const parts = (words: string): unknown[] =>
      saying(words).filter((child) => get(child, 'node') === undefined);
    assert.deepEqual(
      [...parts('Beneath words'), ...parts('Above words')].map((child) => [
        get(child, 'part_of'),
        get(child, 'part_of_candidates'),
      ]),
      [
        ['/root/Main/Under', undefined],
        ['/root/Main/Over', undefined],
      ],
      `two labels on one rectangle are told apart by their words, and the Label shown over them is not taken: ${shown}`,
    );
    assert.equal(
      saying('Beneath words, Above words').map((child) => get(child, 'node'))[0],
      '/root/Main/Caption',
      `the Label over them is its own element: ${shown}`,
    );
    const volume = children.find((child) => get(child, 'node') === '/root/Main/Volume');
    assert.deepEqual(
      [get(volume, 'role'), get(volume, 'value'), get(volume, 'value_text'), get(volume, 'range')],
      ['slider', 75, '75%', [0, 100]],
      `the slider's number, and beside it the words a reader speaks for it: ${shown}`,
    );
    assert.equal(get(tree, 'node_note'), undefined, shown);
    assert.equal(get(tree, 'description_note'), undefined, shown);
    assert.deepEqual(
      [get(label, 'description'), get(page, 'description'), get(label, 'tooltip')],
      ['The third line', undefined, 'Hover words'],
      `the description a reader is told, and the tooltip it is not: ${shown}`,
    );
    assert.match(
      text(get(tree, 'tooltip_note')),
      /^tooltip is the node's tooltip_text, .* has no property that carries it/,
      shown,
    );

    // Narrowed: one node's elements, one element by its words, and the fields and count cut.
    const [underLog, sayingAbove, cutPage, sayingVolume] = narrowed.map((answer) => parseTextContent(answer));
    const keptUnder = (answer: unknown): unknown[] => asArray(get(answer, 'windows', 0, 'children'));
    const logParts = keptUnder(underLog);
    assert.ok(logParts.length > 0, `the log's elements are kept: ${JSON.stringify(underLog)}`);
    assert.deepEqual(
      logParts.map((element) => {
        const path = text(get(element, 'node') ?? get(element, 'part_of'));
        return path === '/root/Main/Log' || path.startsWith('/root/Main/Log/');
      }),
      logParts.map(() => true),
      `and nothing made outside it, Logbook included: ${JSON.stringify(underLog)}`,
    );
    assert.ok(
      logParts.some((element) => text(get(element, 'name') ?? '').includes('ticket 235')),
      JSON.stringify(underLog),
    );
    assert.equal(get(underLog, 'matched'), logParts.length, JSON.stringify(underLog));
    assert.deepEqual(
      keptUnder(sayingAbove)
        .map((element) => text(get(element, 'name')).replace('​', ''))
        .toSorted(),
      ['Above words', 'Beneath words, Above words'],
      `the elements saying the words, by name: ${JSON.stringify(sayingAbove)}`,
    );
    assert.deepEqual(
      keptUnder(cutPage),
      [{ role: 'group', name: 'Page', children: [{ role: 'text', name: 'One', children: [] }] }],
      `the page with its fields cut to two and its elements to two: ${JSON.stringify(cutPage)}`,
    );
    assert.deepEqual(
      [get(cutPage, 'omitted'), get(cutPage, 'elements'), get(cutPage, 'matched')],
      [2, 3, 1],
      `two lines cut, the window and two elements left, one match: ${JSON.stringify(cutPage)}`,
    );
    assert.deepEqual(
      keptUnder(sayingVolume),
      [{ node: '/root/Main/Volume', value_text: '75%', children: [] }],
      `the slider is found by the words a reader speaks for it: ${JSON.stringify(sayingVolume)}`,
    );
  } finally {
    if (!stopped) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * A capture of part of the window says which part, in the window pixels it was asked in, and how it
 * was enlarged, so a picture 60 pixels wide is not read as the whole screen. Each branch rendered,
 * including the ones a whole-window capture never reaches.
 */
export function testACaptureSaysWhatPartOfTheWindowItIs(): void {
  assert.equal(captureDetail({ type: 'screenshot_file', width: 1152, height: 648 }), '');
  const region = { x: 40, y: 30, width: 20, height: 10 };
  assert.equal(captureDetail({ region }), ', of the window region at 40,30, 20x10 window pixels');
  assert.equal(
    captureDetail({ region, clipped: true, zoom: 3 }),
    ', of the window region at 40,30, 20x10 window pixels, clipped to the window, enlarged 3 times',
  );
  assert.equal(
    captureDetail({
      region: { x: 40, y: 30.333333, width: 20, height: 10 },
      drawnAt: { width: 576, height: 324 },
    }),
    ", of the window region at 40,30.33, 20x10 window pixels, at the game's own pixels: it draws at 576x324 and stretches that to its window",
  );
  assert.equal(
    captureDetail({ region, note: '/root/Panel is hidden, so this is what is drawn where it would be' }),
    ', of the window region at 40,30, 20x10 window pixels. /root/Panel is hidden, so this is what is drawn where it would be',
  );
  assert.equal(captureDetail({ zoom: 2 }), ', enlarged 2 times', 'a zoom of the whole screen says so too');
}

/**
 * A capture of one node or one region is that part of the window at the game's own pixels, and zoom
 * enlarges it with every pixel kept square.
 *
 * Width and height scale the whole picture, so a question about a 3-pixel ring in a 1600-pixel
 * window was answered by capturing the window, saving it and cropping it with a script of the
 * caller's own, three calls for every look (#831). The scene has a red 20x10 panel at 40,30 with a
 * green 2x2 square in its corner on a blue window: the capture's size says what was cut, the corner
 * says where, and the pixels either side of the green square's edge at zoom 3 say whether the
 * enlargement blended them.
 */
export async function testACaptureOfOneNodeIsThatNodeAtItsOwnPixels(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('region capture regression skipped (Godot not found)');
    return;
  }
  const refused = windowedRunRefused();
  if (refused !== null) {
    console.log(`region capture regression skipped (${refused})`);
    return;
  }
  const held: { game: ChildProcess | null } = { game: null };
  const said: string[] = [];
  await withAPlayingEditor(
    ({ adapter, project, runtimeDir }) =>
      (tool) => {
        if (tool === 'play_scene') {
          held.game = spawnShown(engine, ['--path', project, '--rendering-method', 'gl_compatibility'], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              GDHARNESS_RUNTIME_DIR: runtimeDir,
              GDHARNESS_EDITOR_PID: String(FAKE_EDITOR_PID),
            },
          });
          held.game.stdout?.on('data', (chunk: Buffer) => {
            said.push(String(chunk));
          });
          held.game.stderr?.on('data', (chunk: Buffer) => {
            said.push(String(chunk));
          });
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          return {
            ok: true,
            playing: held.game?.exitCode === null,
            scenePath: 'res://main.tscn',
            debugPort: adapter,
          };
        }
        if (tool === 'stop_playing') {
          held.game?.kill();
          return { ok: true };
        }
        return { ok: true };
      },
    async ({ server, project, start }) => {
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene format=3]\n\n' +
          '[node name="Main" type="ColorRect"]\nanchors_preset = 15\nanchor_right = 1.0\n' +
          'anchor_bottom = 1.0\ncolor = Color(0, 0, 1, 1)\n\n' +
          '[node name="Target" type="ColorRect" parent="."]\noffset_left = 40.0\noffset_top = 30.0\n' +
          'offset_right = 60.0\noffset_bottom = 40.0\ncolor = Color(1, 0, 0, 1)\n\n' +
          '[node name="Corner" type="ColorRect" parent="Target"]\noffset_right = 2.0\noffset_bottom = 2.0\n' +
          'color = Color(0, 1, 0, 1)\n',
      );
      // Read from the PNG each capture saves, which is lossless whatever the answer sends: the answer
      // carries a JPEG when that is smaller, and a JPEG's pixels are not the game's.
      const saved = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-region-saved-'));
      let captures = 0;
      const capture = async (
        args: Record<string, unknown>,
      ): Promise<{ text: string; png: PngPixels | null }> => {
        captures += 1;
        const outputPath = join(saved, `capture-${String(captures)}.png`);
        const answered = await server.request(
          'tools/call',
          { name: 'runtime_capture', arguments: { op: 'screenshot', outputPath, ...args } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const answerText = textOf(answered) ?? '';
        const image = asArray(get(answered, 'result', 'content')).find(
          (chunk) => get(chunk, 'type') === 'image',
        );
        assert.equal(
          image !== undefined,
          existsSync(outputPath),
          `an image sent is an image saved: ${answerText}`,
        );
        return { text: answerText, png: existsSync(outputPath) ? pngPixels(readFileSync(outputPath)) : null };
      };
      const near = (actual: readonly number[], wanted: readonly number[]): boolean =>
        wanted.every((channel, index) => Math.abs((actual[index] ?? -1) - channel) <= 3);
      const [red, green, blue] = [
        [255, 0, 0],
        [0, 255, 0],
        [0, 0, 255],
      ] as const;
      try {
        const started = await start(WINDOWED_BOOT_MS);
        assert.equal(
          get(started.answer, 'runtime', 'listening'),
          true,
          `${JSON.stringify(started.answer)}\nthe engine said:\n${said.join('')}`,
        );

        const node = await capture({ nodePath: '/root/Main/Target' });
        assert.ok(node.png !== null, `a node capture should answer an image: ${node.text}`);
        assert.deepEqual([node.png.width, node.png.height], [20, 10], `the panel's own size: ${node.text}`);
        assert.ok(
          near(node.png.rgb(0, 0), green),
          `its corner is the green square: ${node.png.rgb(0, 0).join(',')}`,
        );
        assert.ok(
          near(node.png.rgb(10, 5), red),
          `and the rest is the panel: ${node.png.rgb(10, 5).join(',')}`,
        );
        assert.match(node.text, /of the window region at 40,30, 20x10 window pixels/, node.text);

        // The rectangle runtime_inspect rect answers, passed back as it came.
        const rect = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'runtime_inspect', arguments: { op: 'rect', nodePath: '/root/Main/Target' } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        const region = await capture({ region: get(rect, 'window') });
        assert.ok(region.png !== null, `a region capture should answer an image: ${region.text}`);
        assert.deepEqual([region.png.width, region.png.height], [20, 10], region.text);
        assert.ok(near(region.png.rgb(0, 0), green), `the same corner: ${region.png.rgb(0, 0).join(',')}`);

        const zoomed = await capture({ nodePath: '/root/Main/Target', zoom: 3 });
        assert.ok(zoomed.png !== null, zoomed.text);
        assert.deepEqual([zoomed.png.width, zoomed.png.height], [60, 30], zoomed.text);
        assert.ok(
          near(zoomed.png.rgb(5, 5), green),
          `green up to the seam: ${zoomed.png.rgb(5, 5).join(',')}`,
        );
        assert.ok(near(zoomed.png.rgb(6, 6), red), `red from the seam: ${zoomed.png.rgb(6, 6).join(',')}`);
        assert.match(zoomed.text, /enlarged 3 times/, zoomed.text);

        const window = parseTextContent(
          await server.request(
            'tools/call',
            { name: 'runtime_inspect', arguments: { op: 'rect', nodePath: '/root/Main' } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        const across = Math.round(Number(get(window, 'window', 'size', 'x')));
        const clipped = await capture({ region: { x: across - 5, y: 0, width: 20, height: 4 } });
        assert.ok(clipped.png !== null, clipped.text);
        assert.deepEqual([clipped.png.width, clipped.png.height], [5, 4], clipped.text);
        assert.ok(
          near(clipped.png.rgb(4, 3), blue),
          `what is in the window: ${clipped.png.rgb(4, 3).join(',')}`,
        );
        assert.match(clipped.text, /clipped to the window/, clipped.text);

        const outside = await capture({ region: { x: across + 10, y: 0, width: 20, height: 4 } });
        assert.equal(outside.png, null, outside.text);
        assert.match(outside.text, /is outside the window/, outside.text);
      } finally {
        await server.request(
          'tools/call',
          { name: 'editor_run', arguments: { op: 'stop' } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        rmSync(saved, { recursive: true, force: true });
      }
    },
    { realAddon: true, engine, held },
  );
}

interface PngPixels {
  readonly width: number;
  readonly height: number;
  rgb(x: number, y: number): number[];
}

/**
 * The pixels of an 8-bit RGB or RGBA PNG, which is what the engine saves. Every row filter is undone,
 * so a reading does not depend on which filter the encoder chose for a row.
 */
function pngPixels(png: Buffer): PngPixels {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const colourType = png[25];
  assert.ok(
    png[24] === 8 && (colourType === 2 || colourType === 6),
    `an 8-bit RGB or RGBA PNG, not ${png[24]}/${colourType}`,
  );
  const step = colourType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(imageDataChunksOf(png)));
  const stride = width * step;
  const pixels = Buffer.alloc(stride * height);
  for (let row = 0; row < height; row += 1) {
    const filter = raw[row * (stride + 1)];
    for (let index = 0; index < stride; index += 1) {
      const value = raw[row * (stride + 1) + 1 + index] ?? 0;
      const [left, up, corner] = neighboursOfAPngByte(pixels, row, index, stride, step);
      const predicted =
        [0, left, up, Math.floor((left + up) / 2), paethNeighbour(left, up, corner)][filter ?? 0] ?? 0;
      pixels[row * stride + index] = (value + predicted) & 0xff;
    }
  }
  return {
    width,
    height,
    rgb: (x, y) => [...pixels.subarray((y * width + x) * step, (y * width + x) * step + 3)],
  };
}

/** The data of every IDAT chunk of a PNG, in order. */
function imageDataChunksOf(png: Buffer): Buffer[] {
  const chunks: Buffer[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    if (png.toString('ascii', at + 4, at + 8) === 'IDAT') {
      chunks.push(png.subarray(at + 8, at + 8 + length));
    }
    at += 12 + length;
  }
  return chunks;
}

/** Of the pixel to the left, above and diagonally above-left, the one nearest their sum less the corner, as the Paeth filter picks. */
function paethNeighbour(left: number, up: number, corner: number): number {
  const guess = left + up - corner;
  if (Math.abs(guess - left) <= Math.abs(guess - up) && Math.abs(guess - left) <= Math.abs(guess - corner)) {
    return left;
  }
  return Math.abs(guess - up) <= Math.abs(guess - corner) ? up : corner;
}

/** The decoded bytes to the left of, above and diagonally above-left of a byte of a row, each 0 off the edge. */
function neighboursOfAPngByte(
  pixels: Buffer,
  row: number,
  index: number,
  stride: number,
  step: number,
): [number, number, number] {
  const left = index >= step ? (pixels[row * stride + index - step] ?? 0) : 0;
  const up = row > 0 ? (pixels[(row - 1) * stride + index] ?? 0) : 0;
  const corner = row > 0 && index >= step ? (pixels[(row - 1) * stride + index - step] ?? 0) : 0;
  return [left, up, corner];
}

/** The red, green and blue of a one-pixel PNG. */
function onePixelOf(png: Buffer): Buffer {
  const chunks: Buffer[] = [];
  for (let at = 8; at < png.length; ) {
    const length = png.readUInt32BE(at);
    const type = png.toString('ascii', at + 4, at + 8);
    if (type === 'IDAT') {
      chunks.push(png.subarray(at + 8, at + 8 + length));
    }
    at += 12 + length;
  }
  // The filter byte, then the pixel: with no neighbours every filter leaves the bytes as they are.
  return inflateSync(Buffer.concat(chunks)).subarray(1, 4);
}

/**
 * Every place a capture may not be saved is refused, and the place it may is accepted.
 *
 * Each refusal is taken on its own input, with everything else about the path right, so a check
 * that stopped firing is seen as the one path it let through.
 */
export function testACaptureIsSavedOnlyWhereItMayBe(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-capture-place-'));
  const project = join(root, 'project');
  const outside = join(root, 'outside');
  mkdirSync(project);
  mkdirSync(outside);
  writeFileSync(join(outside, 'taken.png'), 'x');
  try {
    const refused = (path: string): string => captureDestinationRefusal(path, [project]) ?? 'accepted';
    assert.equal(refused(join(outside, 'screen.png')), 'accepted', 'a new PNG outside the project');
    assert.match(refused('res://screen.png'), /is a Godot path/);
    assert.match(refused('user://screen.png'), /is a Godot path/);
    assert.match(refused('screen.png'), /is not absolute/);
    assert.match(refused(join(outside, 'screen.jpg')), /does not end in \.png/);
    assert.match(
      refused(join(outside, 'missing', 'screen.png')),
      /does not exist\. A capture creates no directories/,
    );
    assert.match(refused(join(project, 'screen.png')), /is inside the project/);
    assert.match(refused(join(outside, 'taken.png')), /already exists/);
    assert.match(
      refused(join(outside, 'taken.png', 'screen.png')),
      /is a file, not a directory/,
      'a path under a file',
    );
  } finally {
    sweep(root);
  }
}

/**
 * A windowed run given --write-movie writes the movie, in both of Movie Maker's forms.
 *
 * Issue #1067: a trailer rendered from the game itself, which the engine does at a fixed timestep
 * whatever the machine's speed. Windowed, because a headless engine has no renderer for Movie Maker
 * to read and crashed when asked. The compatibility renderer, as the other windowed cases use.
 */
export async function testAWindowedRunWritesItsMovie(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('movie regression skipped (Godot not found)');
    return;
  }
  const refused = windowedRunRefused();
  if (refused !== null) {
    console.log(`movie regression skipped (${refused})`);
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-movie-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-movie-rt-'));
  const out = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-movie-out-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Movie"\nrun/main_scene="res://main.tscn"\n\n' +
        '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node2D\n\nvar frames := 0\n\n\nfunc _process(_delta: float) -> void:\n\tframes += 1\n\tqueue_redraw()\n' +
        '\tif frames >= 30:\n\t\tget_tree().quit()\n\n\nfunc _draw() -> void:\n\tdraw_rect(Rect2(frames * 4, 40, 60, 60), Color.ORANGE)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node2D"]\nscript = ExtResource("1")\n',
    );
    await withStdioServer(
      async (call) => {
        const filmed = async (file: string): Promise<unknown> => {
          const started: unknown = JSON.parse(
            await call(
              'editor_run',
              {
                projectPath: project,
                op: 'start',
                headless: false,
                engineArgs: ['--write-movie', join(out, file), '--fixed-fps', '30'],
              },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          );
          assert.equal(get(started, 'started'), true, JSON.stringify(started));
          const ended: unknown = JSON.parse(
            await call('editor_run', { op: 'wait', timeoutMs: 120_000 }, ENGINE_CALL_TIMEOUT_MS),
          );
          assert.equal(get(ended, 'running'), false, JSON.stringify(ended));
          return ended;
        };
        const avi = await filmed('clip.avi');
        assert.ok(
          existsSync(join(out, 'clip.avi')) && statSync(join(out, 'clip.avi')).size > 1000,
          `the AVI is written: ${readdirSync(out).join(', ')} ${JSON.stringify(avi)}`,
        );
        const png = await filmed('shot.png');
        assert.ok(
          existsSync(join(out, 'shot00000000.png')) && existsSync(join(out, 'shot.wav')),
          `the PNG sequence and its sound are written: ${readdirSync(out).join(', ')} ${JSON.stringify(png)}`,
        );
      },
      { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir },
    );
  } finally {
    sweep(project);
    sweep(runtimeDir);
    sweep(out);
  }
}

/**
 * A movie is written only where a capture could be, and only from a run that draws.
 *
 * Issue #1067: a trailer rendered with Movie Maker writes a file at the caller's word, so it is held
 * to the capture's rules, with two of its own. A PNG movie is a sequence named from the path with a
 * WAV beside it, so a first frame or a WAV already there is a file written over. And a headless run
 * has no renderer to read frames from, which crashed Godot 4.7.2 on the first frame when asked.
 */
export function testAMovieIsWrittenOnlyWhereACaptureCouldBe(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-movie-place-'));
  const project = join(root, 'project');
  const outside = join(root, 'outside');
  mkdirSync(project);
  mkdirSync(outside);
  try {
    const refused = (path: string, headless = false): string =>
      movieRefusal(['--verbose', '--write-movie', path], [project], headless) ?? 'accepted';
    assert.equal(
      movieRefusal(['--verbose'], [project], true),
      null,
      'no movie asked for is nothing to refuse',
    );
    assert.equal(refused(join(outside, 'trailer.avi')), 'accepted', 'a new AVI outside the project');
    assert.equal(refused(join(outside, 'frame.png')), 'accepted', 'a new PNG sequence outside the project');
    assert.match(
      refused(join(outside, 'trailer.avi'), true),
      /needs a run that draws, and this one is headless/,
    );
    assert.match(
      refused(join(outside, 'trailer.mp4')),
      /--write-movie .* does not end in \.avi or \.png, which is what a movie is/,
    );
    assert.match(refused('trailer.avi'), /is not absolute/);
    assert.match(refused('res://trailer.avi'), /is a Godot path/);
    assert.match(refused(join(project, 'trailer.avi')), /is inside the project/);
    assert.match(
      refused(join(outside, 'gone', 'trailer.avi')),
      /does not exist\. A movie creates no directories/,
    );
    writeFileSync(join(outside, 'kept.avi'), 'x');
    assert.match(refused(join(outside, 'kept.avi')), /already exists\. A movie is not written over a file/);
    assert.match(refused(join(outside, 'kept.avi', 'trailer.avi')), /is a file, not a directory/);
    // The sequence's own files, not the name given, are what a PNG movie would write over.
    writeFileSync(join(outside, 'shot00000000.png'), 'x');
    assert.match(refused(join(outside, 'shot.png')), /would write .*shot00000000\.png, which already exists/);
    writeFileSync(join(outside, 'scene.wav'), 'x');
    assert.match(refused(join(outside, 'scene.png')), /would write .*scene\.wav, which already exists/);
  } finally {
    sweep(root);
  }
}
