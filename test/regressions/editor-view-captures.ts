import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../../src/headless.js';
import { installAddons } from '../../src/setup.js';
import { endEnginesUnder } from '../support/engines.js';
import { asArray, get } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { pixelPng, readPng } from '../support/png.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';

// A headless editor draws nothing and runtime_capture skips the editor-only branch, so on Windows a hidden editor is used.
export async function testTheEditorsViewShowsWhatToolScriptsDrawThere(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('editor capture regression skipped (Godot not found)');
    return;
  }
  const decoded = readPng(pixelPng(2, 1, (x) => (x === 0 ? [255, 0, 0, 255] : [0, 0, 255, 128])));
  assert.deepEqual(
    [decoded.pixel(0, 0), decoded.pixel(1, 0)],
    [
      [255, 0, 0, 255],
      [0, 0, 255, 128],
    ],
  );
  const project = realpathSync.native(mkdtempSync(join(tmpdir(), 'gdharness-editor-view-')));
  const home = join(project, 'home');
  mkdirSync(home);
  // Kept out of the editor's scans, which would import its own settings and caches as it writes them.
  writeFileSync(join(home, '.gdignore'), '');
  const saved = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-view-out-'));
  installAddons(project);
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="EditorView"\n\n[editor_plugins]\n\n' +
      'enabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  writeFileSync(
    join(project, 'sample.gd'),
    '@tool\nextends Node2D\n\n\nfunc _draw() -> void:\n\tif Engine.is_editor_hint():\n' +
      '\t\tdraw_rect(Rect2(0, 0, 400, 400), Color(1, 0, 0))\n',
  );
  writeFileSync(
    join(project, 'sample.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://sample.gd" id="1_sample"]\n\n' +
      '[node name="Sample" type="Node2D"]\nscript = ExtResource("1_sample")\n',
  );
  // The editor answers a scene of broken text with a dialog that stays up.
  writeFileSync(
    join(project, 'broken.tscn'),
    '[gd_scene format=3]\n\n[node name="Broken" type="Node"\nthis line is no scene text\n',
  );
  writeFileSync(join(project, 'other.tscn'), '[gd_scene format=3]\n\n[node name="Other" type="Node3D"]\n');
  writeFileSync(join(project, 'third.tscn'), '[gd_scene format=3]\n\n[node name="Third" type="Node3D"]\n');
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_DAP_PORT: String(await reservePort()),
      HOME: home,
      USERPROFILE: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      XDG_CONFIG_HOME: home,
      XDG_DATA_HOME: home,
      XDG_CACHE_HOME: home,
      GDHARNESS_RUNTIME_DIR: join(home, 'runtime'),
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name, arguments: args }, 240_000);
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    mkdirSync(join(project, '.godot', 'editor'), { recursive: true });
    writeFileSync(
      join(project, '.godot', 'editor', 'editor_layout.cfg'),
      '[EditorNode]\n\nopen_scenes=PackedStringArray("res://other.tscn", "res://third.tscn")\n' +
        'current_scene="res://other.tscn"\n',
    );
    await server.initialize('editor-view');
    const opened = await call('editor_launch', {
      op: 'open',
      projectPath: project,
      hidden: true,
      draws: true,
    });
    assert.notEqual(get(opened.result, 'isError'), true, textOf(opened) ?? '');
    let status: unknown = null;
    for (let waited = 0; waited < 180_000; waited += 500) {
      status = parseTextContent(await call('editor_status', {}));
      if (get(status, 'editor', 'connected') === true) {
        break;
      }
      await delay(500);
    }
    assert.equal(
      get(status, 'editor', 'connected'),
      true,
      `the hidden editor connected: ${JSON.stringify(status)}`,
    );
    assert.equal(get(status, 'editor', 'hidden'), true, `and says it is hidden: ${JSON.stringify(status)}`);
    const shown = (said: unknown): unknown[] => [
      get(said, 'editor', 'editedScene'),
      get(said, 'editor', 'openScenes'),
    ];
    for (let waited = 0; waited < 60_000 && get(status, 'editor', 'editedScene') === null; waited += 500) {
      await delay(500);
      status = parseTextContent(await call('editor_status', {}));
    }
    assert.deepEqual(
      shown(status),
      ['res://other.tscn', ['res://other.tscn', 'res://third.tscn']],
      `the editor shows the other scene: ${JSON.stringify(status)}`,
    );

    await theEditorsViewRefusesABrokenScene({ call, project, saved });
    const picture = join(saved, 'view.png');
    const captured = await call('editor_capture', {
      projectPath: project,
      scenePath: 'sample.tscn',
      outputPath: picture,
    });
    if (process.platform !== 'win32') {
      assert.equal(get(captured.result, 'isError'), true, textOf(captured) ?? '');
      assert.match(
        textOf(captured) ?? '',
        /^The editor answered editor_capture with an error: editor_capture needs an editor that draws, and this one runs headless\. Use a visible editor\.$/,
        textOf(captured) ?? '',
      );
      return;
    }
    await theEditorsViewHoldsWhatTheScriptDrawsThere({ call, captured, picture, shown });
    await theEditorsViewIsScaledAndAWrongFolderNamesTheScene({ call, project, saved });
    await aSceneIsPicturedFromAnglesAsOneSheet({ call, project, saved });
  } finally {
    await call('editor_launch', { op: 'close' }).catch(() => undefined);
    await server.stop();
    for (const { pid } of await endEnginesUnder(project)) {
      console.log(`ended engine ${pid}, which was still holding the editor view fixture`);
    }
    rmSync(project, { recursive: true, force: true });
    rmSync(saved, { recursive: true, force: true });
  }
}

async function theEditorsViewRefusesABrokenScene(fixture: {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  project: string;
  saved: string;
}): Promise<void> {
  const { call, project, saved } = fixture;
  const refused = await call('editor_capture', {
    projectPath: project,
    scenePath: 'broken.tscn',
    outputPath: join(saved, 'broken.png'),
  });
  assert.equal(get(refused.result, 'isError'), true, textOf(refused) ?? '');
  assert.match(
    textOf(refused) ?? '',
    /^The editor answered editor_capture with an error: Failed to load res:\/\/broken\.tscn as a scene$/,
    textOf(refused) ?? '',
  );
}

async function aSceneIsPicturedFromAnglesAsOneSheet(fixture: {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  project: string;
  saved: string;
}): Promise<void> {
  const { call, project, saved } = fixture;
  writeFileSync(
    join(project, 'cube.tscn'),
    '[gd_scene format=3]\n\n[sub_resource type="StandardMaterial3D" id="red"]\nshading_mode = 0\n' +
      'albedo_color = Color(1, 0, 0, 1)\n\n[sub_resource type="BoxMesh" id="box"]\n' +
      'material = SubResource("red")\n\n[node name="Cube" type="Node3D"]\n\n' +
      '[node name="Box" type="MeshInstance3D" parent="."]\nmesh = SubResource("box")\n',
  );
  const picture = join(saved, 'sheet.png');
  const answered = await call('editor_capture', {
    projectPath: project,
    scenePath: 'cube.tscn',
    angles: ['front', 'top', 'corner'],
    frame: 'Box',
    width: 128,
    outputPath: picture,
  });
  assert.match(
    textOf(answered) ?? '',
    /^res:\/\/cube\.tscn from front, top, corner, one labelled sheet: 268x268 png/,
    textOf(answered) ?? '',
  );
  const sheet = readPng(readFileSync(picture));
  for (const [x, y] of [
    [68, 68],
    [200, 68],
    [68, 200],
  ] as const) {
    assert.deepEqual(
      sheet.pixel(x, y),
      [255, 0, 0, 255],
      `the cube fills the cell at ${String(x)},${String(y)}`,
    );
  }
}

interface EditorViewCapture {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  captured: JsonRpcMessage;
  picture: string;
  shown: (said: unknown) => unknown[];
}

async function theEditorsViewHoldsWhatTheScriptDrawsThere(fixture: EditorViewCapture): Promise<void> {
  const { call, captured, picture, shown } = fixture;
  assert.match(
    textOf(captured) ?? '',
    /^The editor's 2D view of res:\/\/sample\.tscn: \d+x\d+ png\. Saved to /,
    textOf(captured) ?? '',
  );
  const images = asArray(get(captured.result, 'content')).filter((block) => get(block, 'type') === 'image');
  assert.equal(images.length, 1, 'the picture comes back in the answer');
  const view = readPng(readFileSync(picture));
  let red = 0;
  for (let y = 0; y < view.height; y += 4) {
    for (let x = 0; x < view.width; x += 4) {
      const [r, g, b] = view.pixel(x, y);
      if (r > 200 && g < 60 && b < 60) {
        red += 1;
      }
    }
  }
  assert.ok(
    red > 100,
    `what the script draws in the editor is in the view: ${String(red)} red samples of ${view.width}x${view.height}`,
  );
  const after = parseTextContent(await call('editor_status', {}));
  assert.deepEqual(
    shown(after),
    ['res://other.tscn', ['res://other.tscn', 'res://third.tscn']],
    `the editor shows the other scene again, with the captured one closed: ${JSON.stringify(after)}`,
  );
}

async function theEditorsViewIsScaledAndAWrongFolderNamesTheScene(fixture: {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  project: string;
  saved: string;
}): Promise<void> {
  const { call, project, saved } = fixture;
  const scaled = await call('editor_capture', {
    projectPath: project,
    scenePath: 'sample.tscn',
    width: 120,
    inline: false,
    outputPath: join(saved, 'small.png'),
  });
  assert.match(
    textOf(scaled) ?? '',
    /: 120x\d+ png, scaled from \d+x\d+\. Saved to .*\. Not sent, as inline: false asked$/,
    textOf(scaled) ?? '',
  );
  assert.equal(readPng(readFileSync(join(saved, 'small.png'))).width, 120);

  const misplaced = textOf(
    await call('editor_capture', {
      projectPath: project,
      scenePath: 'scenes/sample.tscn',
      outputPath: join(saved, 'none.png'),
    }),
  );
  assert.match(
    misplaced ?? '',
    /Scene not found: res:\/\/scenes\/sample\.tscn\. The nearest \.tscn file is res:\/\/sample\.tscn\.$/,
    `a scene asked for in the wrong folder names where it is: ${misplaced ?? ''}`,
  );
}
