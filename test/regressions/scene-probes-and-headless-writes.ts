import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../../src/headless.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';

function runASceneProbe(label: string, files: Record<string, string>, script: string): unknown {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error(`${label}: GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.`);
    }
    console.log(`${label} regression skipped (Godot not found)`);
    return null;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-scene-probe-'));
  try {
    cpSync('src/godot/addons/gdharness_editor', join(project, 'addons', 'gdharness_editor'), {
      recursive: true,
    });
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\n\nconfig/name="SceneProbe"\n',
    );
    writeFileSync(join(project, 'probe.gd'), script);
    for (const [file, content] of Object.entries(files)) {
      writeFileSync(join(project, file), content);
    }
    const run = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://probe.gd'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
    });
    const printed = /^RESULT (.+)$/m.exec(run.stdout)?.[1];
    assert.ok(printed, `${label}: the probe printed no result:\n${run.stdout}\n${run.stderr}`);
    const parsed: unknown = JSON.parse(printed);
    return parsed;
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAWriteRefusesAFileChangedSinceItWasRead(): void {
  const result = runASceneProbe(
    'file changed since read',
    {
      'late.tscn':
        '[gd_scene format=3]\n\n[node name="Root" type="Node" unique_id=11]\n\n[node name="Kid" type="Node2D" parent="." unique_id=22]\n',
    },
    [
      'extends SceneTree',
      '',
      'const GdhSceneFile = preload("res://addons/gdharness_editor/scene_file.gd")',
      '',
      '',
      'func _initialize() -> void:',
      '\tvar scene: GdhSceneFile = GdhSceneFile.new()',
      '\tvar opened: Dictionary = scene.open("res://late.tscn", true)',
      '\tvar current: String = FileAccess.get_file_as_string("res://late.tscn")',
      '\tvar file: FileAccess = FileAccess.open("res://late.tscn", FileAccess.WRITE)',
      '\tvar _stored: bool = file.store_string(current + "\\n[node name=\\"Late\\" type=\\"Node\\" parent=\\".\\"]\\n")',
      '\tfile.close()',
      '\tvar kid: Node2D = scene.root.get_node("Kid")',
      '\tscene.asked(kid, ["position"])',
      '\tkid.position = Vector2(7, 8)',
      '\tvar answer: Dictionary = scene.write()',
      '\tvar after: String = FileAccess.get_file_as_string("res://late.tscn")',
      '\tprint("RESULT " + JSON.stringify({ "opened": opened, "answer": answer, "after": after }))',
      '\tquit()',
      '',
    ].join('\n'),
  );
  if (result === null) {
    return;
  }
  assert.deepEqual(get(result, 'opened'), {}, JSON.stringify(result));
  assert.equal(get(result, 'answer', 'ok'), false, JSON.stringify(result));
  assert.match(
    text(get(result, 'answer', 'error')),
    /^Nothing was written: res:\/\/late\.tscn changed on disk after it was read/,
    JSON.stringify(result),
  );
  const after = text(get(result, 'after'));
  assert.ok(after.includes('name="Late"'), `their change is still in the file:\n${after}`);
  assert.ok(!after.includes('position = Vector2(7, 8)'), `and ours is not written:\n${after}`);
}

export function testTheCachedSceneHoldsTheUniqueIdsTheFileKeeps(): void {
  const result = runASceneProbe(
    'cache after kept ids',
    {
      'retype.tscn':
        '[gd_scene format=3]\n\n[node name="Root" type="Node" unique_id=1111]\n\n[node name="Kid" type="Node2D" parent="." unique_id=2222]\n',
    },
    [
      'extends SceneTree',
      '',
      'const GdhSceneFile = preload("res://addons/gdharness_editor/scene_file.gd")',
      '',
      '',
      'func _initialize() -> void:',
      '\tvar held: PackedScene = load("res://retype.tscn")',
      '\tvar scene: GdhSceneFile = GdhSceneFile.new()',
      '\tvar opened: Dictionary = scene.open("res://retype.tscn", true)',
      '\tvar was: Node = scene.root.get_node("Kid")',
      '\tvar now: Sprite2D = Sprite2D.new()',
      '\tnow.name = was.name',
      '\tvar _unheld: Array[Dictionary] = scene.replace(was, now)',
      '\tvar answer: Dictionary = scene.write()',
      '\tvar cached: PackedScene = load("res://retype.tscn")',
      '\tvar fresh: PackedScene = ResourceLoader.load("res://retype.tscn", "PackedScene", ResourceLoader.CACHE_MODE_IGNORE)',
      '\tvar cached_ids: Variant = (cached.get("_bundled") as Dictionary).get("node_ids")',
      '\tvar file_ids: Variant = (fresh.get("_bundled") as Dictionary).get("node_ids")',
      '\tprint("RESULT " + JSON.stringify({ "opened": opened, "answer": answer, "cached": cached_ids, "file": file_ids, "same": cached == held }))',
      '\tquit()',
      '',
    ].join('\n'),
  );
  if (result === null) {
    return;
  }
  assert.deepEqual([get(result, 'opened'), get(result, 'answer')], [{}, {}], JSON.stringify(result));
  assert.deepEqual(
    get(result, 'file'),
    [1111, 2222],
    `the file keeps the id of the node it replaced: ${JSON.stringify(result)}`,
  );
  assert.deepEqual(
    get(result, 'cached'),
    get(result, 'file'),
    `and the cached copy holds the same: ${JSON.stringify(result)}`,
  );
  assert.equal(get(result, 'same'), true, 'in the object that was held');
}

export async function testAHeadlessWriteLeavesOutWhatAnEditorWould(): Promise<void> {
  const godotPath = process.env['GODOT_PATH'];
  if (godotPath === undefined || !existsSync(godotPath)) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('headless leave-out regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-leave-out-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-leave-out-rt-'));
  const delayed = '@export var delay: float = _delay()\n\n\nstatic func _delay() -> float:\n\treturn 0.5\n';
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="LeaveOut"\n',
    'page.gd': 'extends Window\n\n@export var least: Vector2i = Vector2i.ZERO\n',
    'tip.gd': `extends Control\n\n${delayed}`,
    'tool_tip.gd': `@tool\nextends Control\n\n${delayed}`,
    'page.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://page.gd" id="1_page"]\n' +
      '[ext_resource type="Script" path="res://tip.gd" id="2_tip"]\n' +
      '[ext_resource type="Script" path="res://tool_tip.gd" id="3_tool"]\n\n[node name="Page" type="Window"]\n' +
      'script = ExtResource("1_page")\n\n[node name="Tip" type="Control" parent="."]\nlayout_mode = 3\n' +
      'anchors_preset = 0\nscript = ExtResource("2_tip")\n\n[node name="ToolTip" type="Control" parent="."]\n' +
      'layout_mode = 3\nanchors_preset = 0\nscript = ExtResource("3_tool")\n',
    'page_child.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://page.tscn" id="1_page"]\n\n' +
      '[node name="Page" instance=ExtResource("1_page")]\n',
    'page_wired.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://page.tscn" id="1_page"]\n\n' +
      '[node name="Page" instance=ExtResource("1_page")]\n\n' +
      '[connection signal="resized" from="Tip" to="." method="hide"]\n',
    'paced.gd': `extends Resource\n\n@export var hp: int = 1\n${delayed}`,
    'paced.tres':
      '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Script" path="res://paced.gd" id="1_paced"]\n\n' +
      '[resource]\nscript = ExtResource("1_paced")\nhp = 2\n',
    'keeps.gd': 'extends Node\n\n@export var pace: Resource\n',
    'keeps.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://keeps.gd" id="1_keeps"]\n' +
      '[ext_resource type="Script" path="res://paced.gd" id="2_paced"]\n\n' +
      '[sub_resource type="Resource" id="Resource_paced"]\nscript = ExtResource("2_paced")\nhp = 3\n\n' +
      '[node name="Keeps" type="Node"]\nscript = ExtResource("1_keeps")\npace = SubResource("Resource_paced")\n\n' +
      '[node name="Other" type="Node2D" parent="."]\n',
    'room.gd': `extends Node2D\n\n@export var hp: int = 3\n${delayed}`,
    'bare.tscn': '[gd_scene format=3]\n\n[node name="Bare" type="Node2D"]\n',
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
  const written = async (name: string, args: Record<string, unknown>): Promise<void> => {
    const answer = await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      240_000,
    );
    assert.match(
      text(get(parseTextContent(answer), 'writtenBy')),
      /^a headless engine, since no editor serves this project$/,
      `${name} ${String(args['op'])}: ${textOf(answer) ?? JSON.stringify(answer)}`,
    );
  };
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  const sets = (file: string, head: string): string[] => {
    const whole = fileOf(file);
    const start = whole.indexOf(head);
    assert.ok(start >= 0, `${file} has ${head}:\n${whole}`);
    const next = whole.indexOf('\n[', start + 1);
    return whole
      .slice(start, next === -1 ? undefined : next)
      .split('\n')
      .slice(1)
      .filter((line) => line !== '')
      .map((line) => line.replace(/(Ext|Sub)Resource\("[^"]+"\)/, '$1Resource'));
  };
  const least = (x: number, y: number): Record<string, unknown> => ({
    least: { _type: 'Vector2i', x, y },
  });
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('leave-out');

    const child = { op: 'set', scenePath: 'page_child.tscn' };
    await written('scene_node', { ...child, nodePath: '.', properties: least(320, 100) });
    assert.deepEqual(sets('page_child.tscn', '[node name="Page"'), ['least = Vector2i(320, 100)']);
    assert.deepEqual(sets('page_child.tscn', '[node name="ToolTip"'), ['delay = 0.5']);
    assert.doesNotMatch(
      fileOf('page_child.tscn'),
      /\[node name="Tip"/,
      `Tip gains no entry for what was left out of it:\n${fileOf('page_child.tscn')}`,
    );
    await written('scene_node', { ...child, nodePath: 'Tip', properties: { tooltip_text: 'Opens' } });
    assert.deepEqual(
      sets('page_child.tscn', '[node name="Tip"'),
      ['tooltip_text = "Opens"'],
      'nor on the node the call set',
    );
    await written('scene_node', { ...child, nodePath: 'Tip', properties: { delay: 0.75 } });
    assert.deepEqual(sets('page_child.tscn', '[node name="Tip"'), ['tooltip_text = "Opens"', 'delay = 0.75']);
    await written('scene_node', { ...child, nodePath: '.', properties: least(640, 200) });
    assert.deepEqual(
      sets('page_child.tscn', '[node name="Tip"'),
      ['tooltip_text = "Opens"', 'delay = 0.75'],
      'what the file holds stays',
    );

    await written('scene_node', {
      op: 'set',
      scenePath: 'page_wired.tscn',
      nodePath: '.',
      properties: least(64, 48),
    });
    assert.match(
      fileOf('page_wired.tscn'),
      /^\[connection signal="resized" from="Tip" to="\." method="hide"\]$/m,
      fileOf('page_wired.tscn'),
    );
    assert.deepEqual(
      sets('page_wired.tscn', '[node name="Tip"'),
      [],
      'an entry the connection names by its place stays, with nothing in it',
    );

    await written('resource_edit', { op: 'modify', resourcePath: 'paced.tres', properties: { hp: 4 } });
    assert.deepEqual(sets('paced.tres', '[resource]'), ['script = ExtResource', 'hp = 4']);
    await written('resource_edit', { op: 'modify', resourcePath: 'paced.tres', properties: { delay: 0.25 } });
    await written('resource_edit', { op: 'modify', resourcePath: 'paced.tres', properties: { hp: 5 } });
    assert.deepEqual(
      sets('paced.tres', '[resource]'),
      ['script = ExtResource', 'hp = 5', 'delay = 0.25'],
      'a resource keeps what the call and the file set',
    );

    await written('scene_node', {
      op: 'set',
      scenePath: 'keeps.tscn',
      nodePath: 'Other',
      properties: { position: [1, 2] },
    });
    assert.deepEqual(
      sets('keeps.tscn', '[sub_resource type="Resource"'),
      ['script = ExtResource', 'hp = 3'],
      'nor in a resource built into the scene',
    );

    await written('scene_create', {
      op: 'create',
      scenePath: 'room.tscn',
      rootNodeType: 'Node2D',
      rootNodeName: 'Room',
      script: 'res://room.gd',
    });
    assert.deepEqual(sets('room.tscn', '[node name="Room"'), ['script = ExtResource'], 'nor on a new root');
    const attach = { op: 'set', scenePath: 'bare.tscn', nodePath: '.' };
    await written('scene_node', {
      ...attach,
      properties: { script: { _type: 'Resource', path: 'res://room.gd' } },
    });
    assert.deepEqual(
      sets('bare.tscn', '[node name="Bare"'),
      ['script = ExtResource'],
      'nor on a script attached',
    );
    await written('scene_node', { ...attach, properties: { hp: 7, delay: 0.25 } });
    assert.deepEqual(sets('bare.tscn', '[node name="Bare"'), [
      'script = ExtResource',
      'hp = 7',
      'delay = 0.25',
    ]);
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
