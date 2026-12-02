import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { holderOf } from '../../src/file-lock.js';
import { runImport } from '../../src/headless.js';
import { startTimesOf } from '../../src/process-children.js';
import { installAddons } from '../../src/setup.js';
import { spawnHidden } from '../../src/spawn.js';
import { writeWhole } from '../../src/whole-file.js';
import { inTurnFor, writeLockOf } from '../../src/write-turns.js';
import { endEnginesUnder } from '../support/engines.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { pixelPng, readPng } from '../support/png.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * Two headless writes to one scene at once both land, each with its own properties. Each loaded the
 * file and the later save put back what it had read: a game's eight adds to one scene, two of them
 * left running by its client, lost a Line2D and gave its antialiased to a Polygon2D.
 */
export async function testTwoWritesToOneSceneAtOnceBothLand(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('writes at once regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-at-once-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-at-once-rt-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="AtOnce"\n',
    // Every engine loading the scene runs this, which holds each write open long enough to overlap.
    'slow.gd': 'extends Node2D\n\n\nfunc _init() -> void:\n\tOS.delay_msec(3000)\n',
    'floor.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://slow.gd" id="1_slow"]\n\n' +
      '[node name="Floor" type="Node2D"]\nscript = ExtResource("1_slow")\n',
  };
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(project, path), content);
  }
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const add = async (
    nodeName: string,
    nodeType: string,
    properties: Record<string, unknown>,
  ): Promise<unknown> => {
    const result = await server.request(
      'tools/call',
      {
        name: 'scene_node',
        arguments: {
          projectPath: project,
          op: 'add',
          scenePath: 'floor.tscn',
          parentNodePath: '.',
          nodeType,
          nodeName,
          properties,
        },
      },
      240_000,
    );
    const parsed = parseTextContent(result);
    assert.ok(parsed !== null, `scene_node add answered: ${JSON.stringify(result)}`);
    return parsed;
  };
  const scene = (): string => readFileSync(join(project, 'floor.tscn'), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('at-once-engine');

    const [ink, shade] = await Promise.all([
      add('FloorInk', 'Line2D', { width: 1.5, antialiased: true }),
      add('FloorShade', 'Polygon2D', { use_parent_material: true }),
    ]);
    assert.deepEqual([get(ink, 'nodePath'), get(shade, 'nodePath')], ['FloorInk', 'FloorShade']);
    for (const answer of [ink, shade]) {
      assert.equal(
        get(answer, 'alsoSaved'),
        undefined,
        `neither saves the other's node: ${JSON.stringify(answer)}`,
      );
    }
    const sections = scene().split('\n\n');
    const of = (name: string): string => sections.find((one) => one.startsWith(`[node name="${name}"`)) ?? '';
    assert.match(of('FloorInk'), /^width = 1\.5$/m, scene());
    assert.match(of('FloorInk'), /^antialiased = true$/m, scene());
    assert.match(of('FloorShade'), /^use_parent_material = true$/m, scene());
    assert.doesNotMatch(of('FloorShade'), /antialiased/, scene());
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/**
 * A write's turn holds across processes, since two sessions each run a server of their own: a lock
 * another live process holds keeps the write waiting until it goes, and one whose holder has gone is
 * taken over at once.
 */
export async function testAWriteWaitsForAnotherProcesssTurn(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-turns-'));
  const file = join(project, 'floor.tscn');
  const lock = writeLockOf(project, file);
  const other = spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    const pid = other.pid ?? 0;
    const started = (await startTimesOf([pid])).get(pid);
    assert.ok(started !== undefined, `the stand-in's start is read: ${String(pid)}`);
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, JSON.stringify({ pid, started }));
    const write = (): Promise<{ at: number; holder: number | undefined }> =>
      Promise.resolve({ at: Date.now(), holder: holderOf(readFileSync(lock, 'utf8'))?.pid });
    const turn = inTurnFor(project, file, write);
    await delay(1500);
    const given = Date.now();
    rmSync(lock, { force: true });
    const ran = await turn;
    assert.ok(
      ran.at >= given,
      `the write waited for the other process's turn: ran ${String(ran.at)}, given ${String(given)}`,
    );
    assert.equal(ran.holder, process.pid, 'and wrote in a turn of its own');
    assert.equal(existsSync(lock), false, 'which it gave back');

    const exited = new Promise((resolved) => {
      other.once('exit', resolved);
    });
    other.kill();
    await exited;
    writeFileSync(lock, JSON.stringify({ pid, started }));
    const from = Date.now();
    const taken = await inTurnFor(project, file, write);
    assert.ok(
      taken.at - from < 1000,
      `a gone holder's turn is taken over at once: ${String(taken.at - from)} ms`,
    );
    assert.equal(taken.holder, process.pid, 'as a turn of its own');
    assert.equal(existsSync(lock), false, 'and given back');
  } finally {
    other.kill();
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A turn that cannot be given back is reported, since its lock names this live server and every
 * later write to the file would wait on it for good. A give-back that is refused once is tried
 * again, and a write that threw gives its turn back and keeps its own error.
 */
export async function testAWriteReportsATurnItCouldNotGiveBack(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-turns-'));
  const file = join(project, 'floor.tscn');
  const lock = writeLockOf(project, file);
  try {
    // Refused for good: the lock path is a folder, which a removal of a file never takes.
    await assert.rejects(
      inTurnFor(project, file, () => {
        rmSync(lock, { force: true });
        mkdirSync(join(lock, 'held'), { recursive: true });
        return Promise.resolve('written');
      }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(`lock file ${lock} could not be removed`) &&
        error.message.includes(`later writes to ${file}`),
      'a turn that cannot be given back is named, with the lock to remove',
    );
    rmSync(lock, { recursive: true, force: true });

    // Refused once and then free: tried again, and the write's answer is returned.
    const answer = await inTurnFor(project, file, () => {
      rmSync(lock, { force: true });
      mkdirSync(join(lock, 'held'), { recursive: true });
      setTimeout(() => {
        rmSync(lock, { recursive: true, force: true });
      }, 150);
      return Promise.resolve('written');
    });
    assert.equal(answer, 'written', 'a give-back that succeeds on a later try is not an error');
    assert.equal(existsSync(lock), false, 'and the lock is gone');

    // A write that throws keeps its own error, and gives its turn back.
    await assert.rejects(
      inTurnFor(project, file, () => Promise.reject(new Error('the write failed'))),
      /the write failed/,
    );
    assert.equal(existsSync(lock), false, 'a failed write gives its turn back');
    assert.equal(
      await inTurnFor(project, file, () => Promise.resolve('next')),
      'next',
      'and the next one runs',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A whole-file write answers at once for a target that refuses for good, and clears the partial
 * file a dead writer left beside its note in any folder, never one a live process may be writing.
 */
export async function testAWholeFileWriteAnswersAtOnceWhereTheTargetRefusesAndSweepsDeadPartials(): Promise<void> {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-whole-'));
  try {
    // A file that does not exist, and one that does.
    const note = join(folder, 'note.json');
    assert.equal(writeWhole(note, 'first'), true);
    assert.equal(readFileSync(note, 'utf8'), 'first', 'a new file is written');
    assert.equal(writeWhole(note, 'second'), true);
    assert.equal(readFileSync(note, 'utf8'), 'second', 'an existing file is replaced whole');
    assert.deepEqual(readdirSync(folder), ['note.json'], 'with no partial file left');

    // A folder that does not exist, and a target that is a folder or read-only: each answers false
    // without waiting out a reader that is not there, and leaves no partial file.
    const timed = (run: () => boolean): { answer: boolean; ms: number } => {
      const from = Date.now();
      return { answer: run(), ms: Date.now() - from };
    };
    const missing = timed(() => writeWhole(join(folder, 'absent', 'note.json'), 'x'));
    assert.deepEqual([missing.answer, missing.ms < 500], [false, true], 'a missing folder answers false');
    mkdirSync(join(folder, 'a-directory'));
    const asFolder = timed(() => writeWhole(join(folder, 'a-directory'), 'x'));
    assert.deepEqual(
      [asFolder.answer, asFolder.ms < 500],
      [false, true],
      `a folder answers false at once: ${String(asFolder.ms)} ms`,
    );
    // Only Windows refuses a rename over a read-only file, so elsewhere there is nothing to refuse.
    const refusedNames = ['a-directory', 'note.json'];
    if (process.platform === 'win32') {
      const locked = join(folder, 'read-only.json');
      writeFileSync(locked, 'old');
      chmodSync(locked, 0o444);
      const asLocked = timed(() => writeWhole(locked, 'new'));
      chmodSync(locked, 0o666);
      assert.deepEqual(
        [asLocked.answer, asLocked.ms < 500],
        [false, true],
        `a read-only file answers false at once: ${String(asLocked.ms)} ms`,
      );
      assert.equal(readFileSync(locked, 'utf8'), 'old', 'and keeps its text');
      refusedNames.push('read-only.json');
    }
    assert.deepEqual(
      readdirSync(folder).toSorted(),
      refusedNames.toSorted(),
      'no refused write leaves a partial file',
    );

    // A dead writer's partial goes at the next write to that note, a live process's stays.
    const gone = spawnHidden(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const live = spawnHidden(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      const ended = new Promise((resolved) => {
        gone.once('exit', resolved);
      });
      await ended;
      const deadPartial = join(folder, `other.json.${String(gone.pid)}.partial`);
      const livePartial = join(folder, `other.json.${String(live.pid)}.partial`);
      const unrelated = join(folder, `unrelated.json.${String(gone.pid)}.partial`);
      for (const one of [deadPartial, livePartial, unrelated]) writeFileSync(one, 'half');
      assert.equal(writeWhole(join(folder, 'other.json'), 'whole'), true);
      assert.equal(existsSync(deadPartial), false, "a dead writer's partial file is removed");
      assert.equal(existsSync(livePartial), true, "a live process's partial file is kept");
      assert.equal(existsSync(unrelated), true, 'and so is the partial of another note');
    } finally {
      live.kill();
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * editor_capture shows what a scene's @tool script draws only in the editor. A game asked to check
 * such a sample had no way to see it: runtime_capture needs a game, which never runs the editor
 * branch, and a headless editor draws nothing. A hidden editor on Windows is a window on a desktop
 * of its own, which draws without showing. Elsewhere it is headless, and the capture says so.
 */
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
  // Kept out of the editor's scans, which would otherwise import the editor's own settings and
  // caches as it writes them, for seconds at a time.
  writeFileSync(join(home, '.gdignore'), '');
  const saved = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-editor-view-out-'));
  installAddons(project);
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="EditorView"\n\n[editor_plugins]\n\n' +
      'enabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
  );
  // Red in the editor only. A game, or a capture that read the view before the script drew, has none.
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
  // A scene of broken text, which the editor answers with a dialog that stays up.
  writeFileSync(
    join(project, 'broken.tscn'),
    '[gd_scene format=3]\n\n[node name="Broken" type="Node"\nthis line is no scene text\n',
  );
  // The scene the editor shows when the capture is asked for, which it shows again after.
  writeFileSync(join(project, 'other.tscn'), '[gd_scene format=3]\n\n[node name="Other" type="Node3D"]\n');
  // Open beside it, so closing the captured scene's tab alone lands on a scene other than the one shown.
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
    // The editor reopens the scenes its layout names, as it does after a quit.
    mkdirSync(join(project, '.godot', 'editor'), { recursive: true });
    writeFileSync(
      join(project, '.godot', 'editor', 'editor_layout.cfg'),
      '[EditorNode]\n\nopen_scenes=PackedStringArray("res://other.tscn", "res://third.tscn")\n' +
        'current_scene="res://other.tscn"\n',
    );
    await server.initialize('editor-view');
    const opened = await call('editor_launch', { op: 'open', projectPath: project, hidden: true });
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
    // The editor greets before it reopens the scenes of its layout.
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
        /^The editor answered editor_capture with an error: This editor runs headless, so it draws nothing to capture\. Use a visible editor, or a hidden one on Windows\.$/,
        textOf(captured) ?? '',
      );
      return;
    }
    await theEditorsViewHoldsWhatTheScriptDrawsThere({ call, captured, picture, shown });
    await theEditorsViewIsScaledAndAWrongFolderNamesTheScene({ call, project, saved });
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

/** A scene of broken text is refused on every platform, before the editor is asked to open it. */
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

/** What the editor view case hands the checks of the picture it captured. */
interface EditorViewCapture {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  captured: JsonRpcMessage;
  picture: string;
  shown: (said: unknown) => unknown[];
}

/** The capture answers with the picture, which shows the red the script draws, and the editor shows its scene again. */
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

/** A capture asked for a width is scaled and not sent, and a scene in the wrong folder names where it is. */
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

/**
 * A headless write saves what the editor would. A model-driven probe renamed a node in a scene whose
 * ShaderMaterial set none of its parameters, and the save wrote each as null, since the saver leaves
 * out a parameter at the default the renderer gives and a headless renderer gives none. The same
 * probe moved an instanced Control and was told its position was not stored, when its offsets were.
 */
export async function testAHeadlessWriteSavesWhatTheEditorWould(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('headless write regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-as-editor-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-as-editor-rt-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="AsEditor"\n',
    'finish.gdshader':
      'shader_type canvas_item;\n\nuniform float corners = 0.26;\nuniform float grain = 0.025;\nuniform sampler2D tex;\n',
    'panel.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Shader" path="res://finish.gdshader" id="1_finish"]\n\n' +
      '[sub_resource type="ShaderMaterial" id="ShaderMaterial_card"]\nshader = ExtResource("1_finish")\n' +
      'shader_parameter/grain = 0.5\n\n' +
      '[node name="Panel" type="Control"]\n\n' +
      '[node name="Card" type="ColorRect" parent="."]\nmaterial = SubResource("ShaderMaterial_card")\n',
    'room.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://panel.tscn" id="1_panel"]\n\n' +
      '[node name="Room" type="Node2D"]\n\n[node name="PanelA" parent="." instance=ExtResource("1_panel")]\n',
    // A script that builds a child of its own, which a headless engine runs and the editor does not.
    'shaded.gd':
      'class_name Shaded\nextends Node\n\n\nfunc _init() -> void:\n\tvar shade := Panel.new()\n\tshade.name = "Shade"\n\tadd_child(shade)\n',
    'layer.tscn': '[gd_scene format=3]\n\n[node name="Layer" type="CanvasLayer"]\n',
    'hall.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://shaded.gd" id="1_shaded"]\n\n' +
      '[node name="Hall" type="Node"]\n\n[node name="Held" type="Node" parent="."]\nscript = ExtResource("1_shaded")\n\n' +
      '[node name="Shelf" type="Node" parent="."]\n\n[node name="Book" type="Node" parent="Shelf"]\n',
    // An instance of a scene whose root has a script that is not a tool, the instancing scene
    // naming that same script again, which a save leaves out since the instanced scene gives it.
    'inner.gd': 'class_name Inner\nextends Node2D\n',
    'outer.gd': 'extends Control\n',
    'inner.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://inner.gd" id="1_inner"]\n\n' +
      '[node name="Inner" type="Node2D"]\nscript = ExtResource("1_inner")\n',
    'outer.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://outer.gd" id="1_outer"]\n' +
      '[ext_resource type="PackedScene" path="res://inner.tscn" id="2_inner"]\n' +
      '[ext_resource type="Script" path="res://inner.gd" id="3_inner"]\n\n' +
      '[node name="Outer" type="Control"]\nscript = ExtResource("1_outer")\n\n' +
      '[node name="Art" type="Node2D" parent="."]\n\n' +
      '[node name="Inner" type="Node2D" parent="Art" instance=ExtResource("2_inner")]\n' +
      'script = ExtResource("3_inner")\n',
  };
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(project, path), content);
  }
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const set = async (
    scenePath: string,
    nodePath: string,
    properties: Record<string, unknown>,
  ): Promise<unknown> => {
    const result = await server.request(
      'tools/call',
      { name: 'scene_node', arguments: { projectPath: project, op: 'set', scenePath, nodePath, properties } },
      240_000,
    );
    const parsed = parseTextContent(result);
    assert.ok(parsed !== null, `scene_node set answered: ${JSON.stringify(result)}`);
    return parsed;
  };
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('as-editor-engine');

    const coloured = await set('panel.tscn', 'Card', { color: { _type: 'Color', r: 1, g: 0, b: 0, a: 1 } });
    assert.deepEqual(get(coloured, 'properties', 'color', 'r'), 1, JSON.stringify(coloured));
    assert.match(fileOf('panel.tscn'), /^color = Color\(1, 0, 0, 1\)$/m, fileOf('panel.tscn'));
    assert.match(
      fileOf('panel.tscn'),
      /^shader_parameter\/grain = 0\.5$/m,
      `the parameter the material sets is kept: ${fileOf('panel.tscn')}`,
    );
    assert.doesNotMatch(
      fileOf('panel.tscn'),
      /shader_parameter\/(corners|tex)/,
      `and those it never set are not written: ${fileOf('panel.tscn')}`,
    );

    const moved = await set('room.tscn', 'PanelA', { position: { _type: 'Vector2', x: 100, y: 50 } });
    assert.match(fileOf('room.tscn'), /^offset_left = 100\.0$/m, fileOf('room.tscn'));
    assert.equal(get(moved, 'notStored'), undefined, `the offsets hold it: ${JSON.stringify(moved)}`);
    const back = await set('room.tscn', 'PanelA', { position: { _type: 'Vector2', x: 0, y: 0 } });
    assert.doesNotMatch(fileOf('room.tscn'), /offset_/, fileOf('room.tscn'));
    assert.deepEqual(
      get(back, 'notStored'),
      ['position'],
      `and at the default nothing does: ${JSON.stringify(back)}`,
    );

    // The children a script's _init builds are its own, made again at run time, and never saved.
    const node = async (args: Record<string, unknown>): Promise<unknown> => {
      const result = await server.request(
        'tools/call',
        { name: 'scene_node', arguments: { projectPath: project, ...args } },
        240_000,
      );
      const parsed = parseTextContent(result);
      assert.ok(parsed !== null, `scene_node answered: ${JSON.stringify(result)}`);
      return parsed;
    };
    const nodesIn = (file: string): string[] =>
      [...fileOf(file).matchAll(/^\[node name="([^"]+)"/gm)].map((found) => found[1] ?? '');
    const added = await node({
      op: 'add',
      scenePath: 'layer.tscn',
      parentNodePath: '.',
      nodeType: 'Shaded',
      nodeName: 'Pause',
    });
    assert.equal(get(added, 'nodePath'), 'Pause', JSON.stringify(added));
    assert.deepEqual(nodesIn('layer.tscn'), ['Layer', 'Pause'], fileOf('layer.tscn'));
    const moved2 = await node({
      op: 'reparent',
      scenePath: 'hall.tscn',
      nodePath: 'Held',
      newParentPath: 'Shelf',
    });
    assert.equal(get(moved2, 'newNodePath'), 'Shelf/Held', JSON.stringify(moved2));
    assert.deepEqual(nodesIn('hall.tscn'), ['Hall', 'Shelf', 'Book', 'Held'], fileOf('hall.tscn'));
    // A duplicate still owns the children the scene holds, and not those the copy's script builds.
    const copied = await node({
      op: 'duplicate',
      scenePath: 'hall.tscn',
      nodePath: 'Shelf',
      newName: 'Shelf2',
    });
    assert.equal(get(copied, 'newNodePath'), 'Shelf2', JSON.stringify(copied));
    assert.deepEqual(
      nodesIn('hall.tscn'),
      ['Hall', 'Shelf', 'Book', 'Held', 'Shelf2', 'Book', 'Held'],
      fileOf('hall.tscn'),
    );

    const read = await node({ op: 'get', scenePath: 'outer.tscn', nodePath: 'Art/Inner' });
    assert.equal(get(read, 'properties', 'script', 'path'), 'res://inner.gd', JSON.stringify(read));
    const renamed = await set('outer.tscn', 'Art/Inner', { name: 'Other' });
    assert.equal(get(renamed, 'nodePath'), 'Art/Other', JSON.stringify(renamed));
    assert.deepEqual(nodesIn('outer.tscn'), ['Outer', 'Art', 'Other'], fileOf('outer.tscn'));
    assert.doesNotMatch(
      fileOf('outer.tscn'),
      /inner\.gd/,
      `the instance keeps its scene's script without naming it again: ${fileOf('outer.tscn')}`,
    );
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/**
 * A headless write of a node whose script sets its own properties as it is made saves what the
 * editor would, and a scene saved that way can be written again.
 *
 * Reported downstream: an add of a script-class Container child or of a Control setting its anchors
 * in _init was refused, though an add and a set wrote the same node. Metadata a script set was saved
 * as null, which erases it on load and refused every later write. An instance under a Control was
 * saved at layout mode 0 with its offsets at 0. A scene whose script did not compile was written,
 * and a set naming a property at its default was refused.
 */
export async function testAHeadlessWriteOfScriptedNodesSavesWhatTheEditorWould(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('headless scripted write regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-scripted-write-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-scripted-write-rt-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="ScriptedWrite"\n',
    'paper.gd':
      'class_name Paper\nextends PanelContainer\n\n@export var pinned: bool = true\n@export var bound: bool = false\n\n\n' +
      'func _init() -> void:\n\tadd_theme_stylebox_override("panel", StyleBoxFlat.new())\n',
    'letter.tscn':
      '[gd_scene format=3]\n\n[node name="Letter" type="Control"]\n\n' +
      '[node name="Middle" type="CenterContainer" parent="."]\n',
    'full_rect.gd':
      'class_name FullRectButtons\nextends Control\n\n\nfunc _init() -> void:\n' +
      '\tset_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)\n',
    'holder.gd': 'extends Control\n',
    'stage.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://holder.gd" id="1_holder"]\n\n' +
      '[node name="Stage" type="Node2D"]\n\n[node name="Holder" type="Control" parent="."]\n' +
      'script = ExtResource("1_holder")\n',
    'tagged.gd':
      'class_name Tagged\nextends Label\n\n\nfunc _init() -> void:\n\tset_meta("size_given", 12)\n',
    'screen.tscn':
      '[gd_scene format=3]\n\n[node name="Screen" type="Control"]\n\n' +
      '[node name="Box" type="Control" parent="."]\n\n[node name="Other" type="Control" parent="."]\n',
    'side.gd': 'extends Control\n',
    'side.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://side.gd" id="1_side"]\n\n' +
      '[node name="Side" type="Control"]\nlayout_mode = 3\nanchors_preset = 0\n' +
      'offset_left = 670.0\noffset_top = 12.0\noffset_right = 670.0\noffset_bottom = 12.0\n' +
      'script = ExtResource("1_side")\n',
    'base_note.gd':
      'class_name BaseNote\nextends Node\n\n@export var pinned: bool = true\n@export var bound: bool = false\n',
    'note.gd': 'extends BaseNote\n\nvar helper: NoSuchHelper\n',
    'fine_note.gd': 'extends BaseNote\n',
    'note.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://note.gd" id="1_note"]\n\n' +
      '[node name="Note" type="Node"]\nscript = ExtResource("1_note")\n',
    'fine.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://fine_note.gd" id="1_fine"]\n\n' +
      '[node name="Fine" type="Node"]\nscript = ExtResource("1_fine")\npinned = true\nbound = false\n',
  };
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(project, path), content);
  }
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  const node = async (args: Record<string, unknown>): Promise<{ said: string; error: boolean }> => {
    const result = await server.request(
      'tools/call',
      { name: 'scene_node', arguments: { projectPath: project, ...args } },
      240_000,
    );
    return { said: textOf(result) ?? '', error: get(result, 'result', 'isError') === true };
  };
  const written = async (args: Record<string, unknown>, what: string): Promise<string> => {
    const { said, error } = await node(args);
    assert.equal(error, false, `${what}: ${said}`);
    return said;
  };
  const failures: string[] = [];
  const check = async (what: string, body: () => Promise<void>): Promise<void> => {
    try {
      await body();
    } catch (error) {
      failures.push(`${what}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('scripted-write');

    await check('a script-class Container child', async () => {
      await written(
        {
          op: 'add',
          scenePath: 'letter.tscn',
          parentNodePath: 'Middle',
          nodeType: 'Paper',
          nodeName: 'Sheet',
          properties: { pinned: false, bound: true },
        },
        'the add of a Paper under a CenterContainer',
      );
      assert.match(
        fileOf('letter.tscn'),
        /\[node name="Sheet" type="PanelContainer" parent="Middle"/,
        fileOf('letter.tscn'),
      );
      assert.match(fileOf('letter.tscn'), /^pinned = false$/m, fileOf('letter.tscn'));
      assert.match(fileOf('letter.tscn'), /^bound = true$/m, fileOf('letter.tscn'));
      assert.doesNotMatch(fileOf('letter.tscn'), /theme_override_styles/, fileOf('letter.tscn'));
    });

    await check('a Control setting its anchors in _init', async () => {
      await written(
        {
          op: 'add',
          scenePath: 'stage.tscn',
          parentNodePath: 'Holder',
          nodeType: 'FullRectButtons',
          nodeName: 'Buttons',
        },
        'the add of a FullRectButtons under a Control',
      );
      const after = fileOf('stage.tscn');
      assert.match(after, /\[node name="Buttons" type="Control" parent="Holder"/, after);
      await written(
        { op: 'set', scenePath: 'stage.tscn', nodePath: 'Holder', properties: { visible: false } },
        'a later write to the scene',
      );
      assert.match(fileOf('stage.tscn'), /\[node name="Buttons"/, fileOf('stage.tscn'));
    });

    await check('metadata a script sets', async () => {
      await written(
        {
          op: 'add',
          scenePath: 'screen.tscn',
          parentNodePath: 'Box',
          nodeType: 'Tagged',
          nodeName: 'Naming',
        },
        'the add of a Tagged label',
      );
      await written(
        { op: 'set', scenePath: 'screen.tscn', nodePath: 'Other', properties: { visible: false } },
        'a write to a sibling',
      );
      assert.doesNotMatch(fileOf('screen.tscn'), /metadata\/size_given/, fileOf('screen.tscn'));
      writeFileSync(
        join(project, 'screen.tscn'),
        fileOf('screen.tscn').replace(
          /(\[node name="Naming"[^\n]*\n(?:[^\n[]+\n)*)/,
          '$1metadata/size_given = null\n',
        ),
      );
      assert.match(
        fileOf('screen.tscn'),
        /^metadata\/size_given = null$/m,
        'the fixture writes the null line',
      );
      await written(
        { op: 'delete', scenePath: 'screen.tscn', nodePath: 'Box/Naming' },
        'a delete of the label whose file line erases what its script set',
      );
      assert.doesNotMatch(fileOf('screen.tscn'), /Naming/, fileOf('screen.tscn'));
    });

    await check('an instance under a Control', async () => {
      await written(
        {
          op: 'add',
          scenePath: 'screen.tscn',
          parentNodePath: 'Box',
          instancePath: 'res://side.tscn',
          nodeName: 'Side',
        },
        'the add of the instance',
      );
      await written(
        { op: 'set', scenePath: 'screen.tscn', nodePath: 'Other', properties: { visible: true } },
        'a write to another node',
      );
      const loadsAt = async (when: string): Promise<void> => {
        const { said } = await node({ op: 'get', scenePath: 'screen.tscn', nodePath: 'Box/Side' });
        const read = JSON.parse(said) as unknown;
        assert.deepEqual(
          [get(read, 'properties', 'offset_left'), get(read, 'properties', 'offset_top')],
          [670, 12],
          `${when}, the instance loads where its own scene places it: ${fileOf('screen.tscn')}`,
        );
      };
      assert.match(
        fileOf('screen.tscn'),
        /\[node name="Side" parent="Box"[^\n]*instance=/,
        fileOf('screen.tscn'),
      );
      await loadsAt('once added');
      await written(
        { op: 'set', scenePath: 'screen.tscn', nodePath: 'Other', properties: { script: 'res://holder.gd' } },
        "a script set on the instance's sibling",
      );
      await loadsAt("after a sibling's script");
      await written(
        { op: 'set', scenePath: 'screen.tscn', nodePath: 'Box/Side', editableChildren: true },
        "the instance's children made editable",
      );
      await written(
        { op: 'set', scenePath: 'screen.tscn', nodePath: 'Other', properties: { visible: false } },
        'a write after that',
      );
      await loadsAt('after editable children');
    });

    await check('a scene whose script does not compile', async () => {
      const before = fileOf('note.tscn');
      const { said, error } = await node({
        op: 'add',
        scenePath: 'note.tscn',
        parentNodePath: '.',
        nodeType: 'Node',
        nodeName: 'Child',
      });
      assert.equal(error, true, `refused: ${said}`);
      assert.equal(fileOf('note.tscn'), before, 'and nothing written');
    });

    // A class declared since the class cache was written is put in it before the engine loads the
    // scene, so a script needing it, or loading one that does, compiles and the write lands.
    await check('a scene whose script needs a class missing from the class cache', async () => {
      writeFileSync(join(project, 'late_helper.gd'), 'class_name LateHelper\nextends RefCounted\n');
      writeFileSync(join(project, 'late_note.gd'), 'extends BaseNote\n\nvar helper: LateHelper\n');
      writeFileSync(
        join(project, 'late.tscn'),
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://late_note.gd" id="1_late"]\n\n' +
          '[node name="Late" type="Node"]\nscript = ExtResource("1_late")\n',
      );
      const { said, error } = await node({
        op: 'add',
        scenePath: 'late.tscn',
        parentNodePath: '.',
        nodeType: 'Node',
        nodeName: 'Child',
      });
      assert.deepEqual(
        [error, get(JSON.parse(said) as unknown, 'classesRebuiltFirst')],
        [false, ['LateHelper']],
        said,
      );
      assert.match(
        fileOf('late.tscn'),
        /\[node name="Child" type="Node" parent="\."/,
        `and the node written: ${fileOf('late.tscn')}`,
      );
    });

    await check("a script the scene's script loads that needs a class missing from the cache", async () => {
      writeFileSync(
        join(project, 'late_fill.gd'),
        'class_name LateFill\nextends RefCounted\n\n\nstatic func into(_node: Node) -> void:\n\tpass\n',
      );
      writeFileSync(
        join(project, 'swatch.gd'),
        'extends Node\n\n\nfunc fill() -> void:\n\tLateFill.into(self)\n',
      );
      writeFileSync(
        join(project, 'swatch.tscn'),
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://swatch.gd" id="1_swatch"]\n\n' +
          '[node name="Swatch" type="Node"]\nscript = ExtResource("1_swatch")\n',
      );
      writeFileSync(
        join(project, 'deep_note.gd'),
        'extends BaseNote\n\nconst SWATCH: PackedScene = preload("res://swatch.tscn")\n',
      );
      writeFileSync(
        join(project, 'deep.tscn'),
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://deep_note.gd" id="1_deep"]\n\n' +
          '[node name="Deep" type="Node"]\nscript = ExtResource("1_deep")\n',
      );
      const { said, error } = await node({
        op: 'add',
        scenePath: 'deep.tscn',
        parentNodePath: '.',
        nodeType: 'Node',
        nodeName: 'Child',
      });
      assert.deepEqual(
        [error, get(JSON.parse(said) as unknown, 'classesRebuiltFirst')],
        [false, ['LateFill']],
        said,
      );
      assert.match(
        fileOf('deep.tscn'),
        /\[node name="Child" type="Node" parent="\."/,
        `and the node written: ${fileOf('deep.tscn')}`,
      );
    });

    await check('a set naming a property at its default', async () => {
      await written(
        { op: 'set', scenePath: 'fine.tscn', nodePath: '.', properties: { pinned: true, bound: false } },
        'the set of the values the file holds',
      );
    });
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
  assert.deepEqual(failures, [], 'every case writes as the editor would');
}

/**
 * A script that reads a node by its path breaks when the node is renamed, moved or deleted, and code
 * is left as it was, as the editor's own rename leaves it, so each such line is named with the path
 * that reaches the node now. A model-driven probe renamed a label `main.gd` read as `$Status`, got
 * an answer saying nothing, and found out only when the game failed to boot.
 *
 * The lines that name nothing are as much the case as the ones that do: a path in a string or a
 * comment, a `%` that is a division's remainder by a constant named like a unique node, and a
 * get_node called on another node. A script on an instance's root is read in both scenes and named
 * once, and a script the attached one extends is read too.
 */
export async function testAMovedNodeNamesTheScriptLinesReadingIt(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('script lines regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-script-lines-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-script-lines-rt-'));
  const hud = [
    'extends CanvasLayer',
    '',
    'const Day: int = 7',
    '',
    '@onready var gold: Label = $Bar/Gold',
    '@onready var day: Label = get_node("Bar/Day")',
    'var note: String = "costs $Bar/Gold"',
    '# $Bar/Gold in a comment',
    'var week: int = 30 % Day',
    '',
    '',
    'func _ready() -> void:',
    '\tprint($"Bar/Gold".text)',
    '\tprint(self.get_node_or_null(^"Bar/Gold"))',
    '\tprint(other().get_node("Bar/Gold"))',
    '',
    '',
    'func other() -> Node:',
    '\treturn self',
    '',
    '',
    'func today() -> Label:',
    '\treturn %Day',
    '',
    '',
    'func shown() -> String:',
    '\treturn "%s" % $Bar/Gold.text',
    '',
  ];
  const mainScript = [
    'extends "res://base.gd"',
    '',
    '@onready var status: Label = $Status',
    '@onready var gold: Label = $Hud/Bar/Gold',
    '@onready var sign_label: Label = $Sign',
    '',
  ];
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Script lines"\n',
    'hud.gd': hud.join('\n'),
    'main.gd': mainScript.join('\n'),
    'base.gd': 'extends Node\n\n\nfunc toast() -> Node:\n\treturn $Toast\n',
    'hud.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://hud.gd" id="1_hud"]\n\n' +
      // The root's own unique path, which the engine's get_path_to gives only from a node it owns.
      '[node name="Hud" type="CanvasLayer"]\nscript = ExtResource("1_hud")\nmetadata/day = NodePath("%Day")\n\n' +
      '[node name="Bar" type="HBoxContainer" parent="."]\n\n' +
      '[node name="Gold" type="Label" parent="Bar"]\n\n' +
      '[node name="Day" type="Label" parent="Bar"]\nunique_name_in_owner = true\n',
    'main.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1_main"]\n' +
      '[ext_resource type="PackedScene" path="res://hud.tscn" id="2_hud"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1_main")\n\n' +
      '[node name="Status" type="Label" parent="."]\n\n[node name="Toast" type="Label" parent="."]\n\n' +
      '[node name="Sign" type="Label" parent="."]\n\n[node name="Overlay" type="Control" parent="."]\n\n' +
      '[node name="Hud" parent="." instance=ExtResource("2_hud")]\n',
  };
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(project, path), content);
  }
  // The line of a script holding a fragment, counted from 1, so the cases below say what they mean.
  const at = (script: string[], fragment: string): number => {
    const index = script.findIndex((line) => line.includes(fragment));
    assert.ok(index >= 0, fragment);
    return index + 1;
  };
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (args: Record<string, unknown>): Promise<unknown> => {
    const result = await server.request(
      'tools/call',
      { name: 'scene_node', arguments: { projectPath: project, ...args } },
      240_000,
    );
    const parsed = parseTextContent(result);
    assert.ok(parsed !== null, `scene_node ${String(args['op'])} answered: ${JSON.stringify(result)}`);
    return parsed;
  };
  const named = (answer: unknown): string[] =>
    asArray(get(answer, 'scriptsNaming') ?? [])
      .map((entry) => {
        const to = get(entry, 'to');
        return (
          `${text(get(entry, 'scenePath')).replace('res://', '')} ${text(get(entry, 'nodePath'))} ` +
          `${text(get(entry, 'script')).replace('res://', '')}:${asNumber(get(entry, 'line'))} ` +
          `${text(get(entry, 'from'))}${to === undefined ? '' : ` -> ${text(to)}`}`
        );
      })
      .toSorted((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('script-lines');

    const coins = await call({
      op: 'set',
      scenePath: 'hud.tscn',
      nodePath: 'Bar/Gold',
      properties: { name: 'Coins' },
    });
    assert.deepEqual(
      named(coins),
      [
        `hud.tscn . hud.gd:${at(hud, '= $Bar/Gold')} Bar/Gold -> Bar/Coins`,
        `hud.tscn . hud.gd:${at(hud, '$"Bar/Gold"')} Bar/Gold -> Bar/Coins`,
        `hud.tscn . hud.gd:${at(hud, 'self.get_node_or_null')} Bar/Gold -> Bar/Coins`,
        `hud.tscn . hud.gd:${at(hud, '% $Bar/Gold')} Bar/Gold -> Bar/Coins`,
        `main.tscn . main.gd:${at(mainScript, '$Hud/Bar/Gold')} Hud/Bar/Gold -> Hud/Bar/Coins`,
      ],
      JSON.stringify(coins),
    );
    assert.equal(
      readFileSync(join(project, 'hud.gd'), 'utf8'),
      files['hud.gd'],
      'the script is left as it was',
    );

    const date = await call({
      op: 'set',
      scenePath: 'hud.tscn',
      nodePath: 'Bar/Day',
      properties: { name: 'Date' },
    });
    assert.deepEqual(
      named(date),
      [
        `hud.tscn . hud.gd:${at(hud, 'get_node("Bar/Day")')} Bar/Day -> Bar/Date`,
        `hud.tscn . hud.gd:${at(hud, 'return %Day')} %Day -> %Date`,
      ],
      JSON.stringify(date),
    );
    assert.deepEqual(
      asArray(get(date, 'retargeted')).map(
        (entry) => `${text(get(entry, 'from'))} -> ${text(get(entry, 'to'))}`,
      ),
      ['%Day -> %Date'],
      JSON.stringify(date),
    );
    assert.ok(
      readFileSync(join(project, 'hud.tscn'), 'utf8').includes('metadata/day = NodePath("%Date")'),
      readFileSync(join(project, 'hud.tscn'), 'utf8'),
    );

    const goldLabel = await call({
      op: 'set',
      scenePath: 'main.tscn',
      nodePath: 'Status',
      properties: { name: 'GoldLabel' },
    });
    assert.deepEqual(
      named(goldLabel),
      [`main.tscn . main.gd:${at(mainScript, '$Status')} Status -> GoldLabel`],
      JSON.stringify(goldLabel),
    );

    const toast = await call({
      op: 'reparent',
      scenePath: 'main.tscn',
      nodePath: 'Toast',
      newParentPath: 'Overlay',
    });
    assert.deepEqual(named(toast), ['main.tscn . base.gd:5 Toast -> Overlay/Toast'], JSON.stringify(toast));

    const sign = await call({ op: 'delete', scenePath: 'main.tscn', nodePath: 'Sign' });
    assert.deepEqual(
      named(sign),
      [`main.tscn . main.gd:${at(mainScript, '$Sign')} Sign`],
      JSON.stringify(sign),
    );
    assert.equal(readFileSync(join(project, 'main.gd'), 'utf8'), files['main.gd'], 'and so is this one');
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/**
 * A headless write to a file with a resource whose script is not a tool, written by hand: a default
 * set outright, which the saver leaves out, and a value spelt otherwise than the saver spells it, 3
 * for 3.0. Neither is a change the script made, so neither refuses the write, in a resource built
 * into a scene or in a resource file's own.
 */
export async function testAHandWrittenValueIsNoChangeOfAScripts(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('hand-written value regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-spelt-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-spelt-rt-'));
  const note = '[ext_resource type="Script" path="res://note.gd" id="1_note"]';
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Spelt"\n',
    'note.gd': 'extends Resource\n\n@export var reach: float = 2.0\n@export var tag: String = ""\n',
    'note.tres': `[gd_resource type="Resource" format=3]\n\n${note}\n\n[resource]\nscript = ExtResource("1_note")\nreach = 3\nresource_local_to_scene = false\ntag = ""\n`,
    // Only a default set outright, which the saver leaves out.
    'plain.tres': `[gd_resource type="Resource" format=3]\n\n${note}\n\n[resource]\nscript = ExtResource("1_note")\ntag = ""\n`,
    'room.tscn':
      `[gd_scene format=3]\n\n${note}\n\n[sub_resource type="Resource" id="Resource_note"]\nscript = ExtResource("1_note")\nreach = 3\ntag = ""\n\n` +
      '[node name="Room" type="Node2D"]\nmetadata/note = SubResource("Resource_note")\n',
    'hall.tscn':
      `[gd_scene format=3]\n\n${note}\n\n[sub_resource type="Resource" id="Resource_plain"]\nscript = ExtResource("1_note")\ntag = ""\n\n` +
      '[node name="Hall" type="Node2D"]\nmetadata/note = SubResource("Resource_plain")\n',
  };
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(project, path), content);
  }
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const result = await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      240_000,
    );
    assert.equal(
      get(result, 'result', 'isError'),
      undefined,
      `${name} ${String(args['op'])}: ${JSON.stringify(result)}`,
    );
    return JSON.stringify(result);
  };
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('spelt-engine');

    await call('scene_node', {
      op: 'set',
      scenePath: 'room.tscn',
      nodePath: '.',
      properties: { visible: false },
    });
    const room = fileOf('room.tscn');
    assert.ok(room.includes('visible = false'), room);
    assert.ok(/reach = 3(\.0)?\n/.test(room), `the embedded resource keeps its value: ${room}`);

    await call('resource_edit', {
      op: 'modify',
      resourcePath: 'res://note.tres',
      properties: { tag: 'kept' },
    });
    const kept = fileOf('note.tres');
    assert.ok(kept.includes('tag = "kept"'), kept);
    assert.ok(/reach = 3(\.0)?\n/.test(kept), `the resource keeps its value: ${kept}`);

    await call('scene_node', {
      op: 'set',
      scenePath: 'hall.tscn',
      nodePath: '.',
      properties: { visible: false },
    });
    assert.ok(fileOf('hall.tscn').includes('visible = false'), fileOf('hall.tscn'));
    await call('resource_edit', { op: 'modify', resourcePath: 'res://plain.tres', properties: { reach: 5 } });
    assert.ok(fileOf('plain.tres').includes('reach = 5.0'), fileOf('plain.tres'));
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/**
 * A control is laid out as the editor lays it out. An anchor preset on a control in Position mode
 * was refused as a value the engine would not hold, since Godot applies one only in Anchors mode,
 * which picking a preset in the editor switches to. A container's child was refused its position
 * as a property no scene keeps, with nothing naming the container that places it. A size flag
 * with bits no flag has was written without a word.
 */
export async function testAControlIsLaidOutAsTheEditorLaysItOut(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('control layout regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-layout-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-layout-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Layout"\n',
  );
  writeFileSync(
    join(project, 'hud.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://spell.gd" id="1_spell"]\n\n' +
      '[node name="Hud" type="Control"]\nlayout_mode = 3\nanchors_preset = 15\n' +
      'anchor_right = 1.0\nanchor_bottom = 1.0\n\n[node name="Margin" type="MarginContainer" parent="."]\n\n' +
      '[node name="Column" type="VBoxContainer" parent="Margin"]\nlayout_mode = 2\n\n' +
      '[node name="Score" type="Label" parent="Margin/Column"]\nlayout_mode = 2\n\n' +
      '[node name="Corner" type="Panel" parent="."]\n\n[node name="Strip" type="Panel" parent="."]\n\n' +
      '[node name="Spell" type="Node" parent="."]\nscript = ExtResource("1_spell")\n',
  );
  writeFileSync(join(project, 'strip.gd'), 'extends Panel\n\n@export var title: String = ""\n');
  // Flags named without their values take the bit of their place.
  writeFileSync(
    join(project, 'spell.gd'),
    'extends Node\n\n@export_flags("Fire", "Water") var elements: int = 0\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const node = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'scene_node', arguments: { projectPath: project, scenePath: 'res://hud.tscn', ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const set = async (nodePath: string, properties: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await node({ op: 'set', nodePath, properties });
  const hud = (): string => readFileSync(join(project, 'hud.tscn'), 'utf8');
  try {
    await server.initialize('regression-test');

    const filled = await set('Margin', { anchors_preset: 15 });
    assert.deepEqual(
      get(parseTextContent(filled), 'alsoChanged', 'layout_mode'),
      { was: 0, now: 1 },
      textOf(filled) ?? '',
    );
    assert.match(
      hud(),
      /\[node name="Margin"[^\n]*\]\nlayout_mode = 1\nanchors_preset = 15\nanchor_right = 1\.0\n/,
      hud(),
    );

    // Anchors written one by one put the control in Anchors mode too, where they read as a preset.
    await set('Corner', { anchor_left: 1, anchor_top: 1, anchor_right: 1, anchor_bottom: 1 });
    const corner = parseTextContent(await node({ op: 'get', nodePath: 'Corner' }));
    assert.equal(get(corner, 'properties', 'anchors_preset'), 3, JSON.stringify(corner));

    // Given with a script that is not a tool. A headless write puts back what such a script changed
    // and the call did not name, and the Anchors mode the preset needs was taken for its doing: the
    // panel went back to Position mode, where none of its anchors is stored.
    const striped = await set('Strip', { script: 'res://strip.gd', anchors_preset: 12 });
    assert.equal(get(parseTextContent(striped), 'notStored'), undefined, textOf(striped) ?? '');
    assert.match(
      hud(),
      /\[node name="Strip"[^\n]*\]\nlayout_mode = 1\nanchors_preset = 12\nanchor_top = 1\.0\nanchor_right = 1\.0\nanchor_bottom = 1\.0\n/,
      hud(),
    );

    // Added under a container with a script that is not a tool, as an instance and as a node. The
    // engine keeps a container's child in Container mode whatever it is set to, and the editor saves
    // it so. Putting back what the script was taken to have done never settled, and every such add
    // was refused.
    writeFileSync(
      join(project, 'cell.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://strip.gd" id="1_strip"]\n\n' +
        '[node name="Cell" type="Panel"]\nscript = ExtResource("1_strip")\n',
    );
    for (const name of ['CellA', 'CellB']) {
      const added = await node({
        op: 'add',
        parentNodePath: 'Margin/Column',
        nodeName: name,
        instancePath: 'res://cell.tscn',
      });
      assert.equal(get(parseTextContent(added), 'nodePath'), `Margin/Column/${name}`, textOf(added) ?? '');
    }
    const banner = await node({
      op: 'add',
      parentNodePath: 'Margin/Column',
      nodeName: 'Banner',
      nodeType: 'Panel',
      properties: { script: 'res://strip.gd', title: 'Hi' },
    });
    assert.equal(get(parseTextContent(banner), 'nodePath'), 'Margin/Column/Banner', textOf(banner) ?? '');
    for (const placed of [
      /\[node name="CellA" parent="Margin\/Column"[^\n]*instance=ExtResource\("[^"]+"\)\]\nlayout_mode = 2\n/,
      /\[node name="CellB" parent="Margin\/Column"[^\n]*instance=ExtResource\("[^"]+"\)\]\nlayout_mode = 2\n/,
      /\[node name="Banner" type="Panel" parent="Margin\/Column"[^\n]*\]\nlayout_mode = 2\nscript = ExtResource\("[^"]+"\)\ntitle = "Hi"\n/,
    ]) {
      assert.match(hud(), placed, hud());
    }

    assert.equal(
      textOf(await set('Margin/Column/Score', { position: { x: 40, y: 30 } })),
      "Score's parent, Column, is a VBoxContainer, which places and sizes it, so its position is the container's to set and the scene keeps none of it. A child of a container is laid out with size_flags_horizontal, size_flags_vertical and custom_minimum_size.",
    );
    assert.match(
      textOf(await set('Margin/Column', { anchors_preset: 15 })) ?? '',
      /^Column's parent, Margin, is a MarginContainer, which places and sizes it, so its anchors_preset is the container's to set/,
    );
    assert.doesNotMatch(hud(), /\[node name="Column"[^\n]*\]\nlayout_mode = 2\nanchor/, hud());

    const flagged = parseTextContent(await set('Margin/Column/Score', { size_flags_horizontal: 99 }));
    assert.deepEqual(
      get(flagged, 'outsideDeclared'),
      {
        size_flags_horizontal:
          '99 holds bits no flag of size_flags_horizontal has (96): its flags are Fill (1), Expand (2), Shrink Center (4), Shrink End (8). The engine stores it as given.',
      },
      JSON.stringify(flagged),
    );
    const flags = parseTextContent(await set('Margin/Column/Score', { size_flags_horizontal: 8 }));
    assert.equal(get(flags, 'outsideDeclared'), undefined, JSON.stringify(flags));
    assert.match(hud(), /\[node name="Score"[^\n]*\]\nlayout_mode = 2\nsize_flags_horizontal = 8\n/, hud());
    const spelled = parseTextContent(await set('Spell', { elements: 4 }));
    assert.deepEqual(
      get(spelled, 'outsideDeclared'),
      {
        elements:
          '4 holds bits no flag of elements has (4): its flags are Fire (1), Water (2). The engine stores it as given.',
      },
      JSON.stringify(spelled),
    );
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}
