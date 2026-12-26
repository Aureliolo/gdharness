import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { captureDetail } from '../../src/server/runtime-pictures.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnShown } from '../../src/spawn.js';
import { asArray, get } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import {
  ENGINE_CALL_TIMEOUT_MS,
  stopItsRun,
  WINDOWED_BOOT_MS,
  windowedRunRefused,
} from '../support/regression/played-games.js';
import { FAKE_EDITOR_PID, withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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

// A SubViewport set to update once, disabled or hidden keeps its last texture, so a capture must show it as now.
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

// With subwindows not embedded, a dialog is an OS window with its own render target, which a root capture misses.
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
  const even = (value: number | undefined): boolean => value !== undefined && value > 100 && value < 160;
  assert.ok(
    even(pixel[0]) && even(pixel[2]),
    `the screen with the game's red window over its right half: ${pixel.join(',')}`,
  );
}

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

async function captureTheOwnWindowShownAndThenHidden(server: ServerProcess): Promise<void> {
  // A hidden window holds no frame, and asking for its image logs an engine error.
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

async function captureTheScreenWithTheOwnWindowMinimised(server: ServerProcess): Promise<void> {
  const ofTheWindow = (): Promise<JsonRpcMessage> => captureTheOverWindow(server);
  // Windows minimises the window itself. An X server with no window manager does not, so the window says whether it went.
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
  return inflateSync(Buffer.concat(chunks)).subarray(1, 4);
}
