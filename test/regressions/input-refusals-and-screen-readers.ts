import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HIDDEN_WINDOW_FPS } from '../../src/launch.js';
import { discoverRuntimes } from '../../src/runtime-client.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { installedRuntimeDigest, shippedRuntimeDigest } from '../../src/setup.js';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import {
  ENGINE_CALL_TIMEOUT_MS,
  runnerPrefix,
  stopItsRun,
  WINDOWED_BOOT_MS,
  windowedRunRefused,
} from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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
