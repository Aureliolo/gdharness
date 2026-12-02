import assert from 'node:assert/strict';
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
import { captureDestinationRefusal } from '../../src/server/capture.js';
import { movieRefusal } from '../../src/server/project-checks.js';
import { captureDetail } from '../../src/server/runtime-calls.js';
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
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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
