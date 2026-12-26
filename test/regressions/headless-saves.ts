import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../../src/headless.js';
import { get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';

// The saver omits a parameter at the renderer's default and a headless renderer gives none, so an unset ShaderMaterial parameter must not be written as null.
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
    // A headless engine runs a script's _init that builds a child, and the editor does not.
    'shaded.gd':
      'class_name Shaded\nextends Node\n\n\nfunc _init() -> void:\n\tvar shade := Panel.new()\n\tshade.name = "Shade"\n\tadd_child(shade)\n',
    'layer.tscn': '[gd_scene format=3]\n\n[node name="Layer" type="CanvasLayer"]\n',
    'hall.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://shaded.gd" id="1_shaded"]\n\n' +
      '[node name="Hall" type="Node"]\n\n[node name="Held" type="Node" parent="."]\nscript = ExtResource("1_shaded")\n\n' +
      '[node name="Shelf" type="Node" parent="."]\n\n[node name="Book" type="Node" parent="Shelf"]\n',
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

    // A class declared after the class cache was written must be added to it before the engine loads the scene, or the script does not compile.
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
