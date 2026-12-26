import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, asObject, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import {
  busyScript,
  resolveGodotPath,
  setsOf,
  withASceneProject,
} from '../support/regression/scene-projects.js';
import { sweep } from '../support/sweep.js';

export function testSceneToolsVectorRegression(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('scene tools vector regression skipped (Godot not found)');
    return;
  }

  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-scene-vectors-'));
  try {
    mkdirSync(join(projectDir, 'scenes'), { recursive: true });
    cpSync('src/godot/addons/gdharness_editor', join(projectDir, 'addons', 'gdharness_editor'), {
      recursive: true,
    });

    writeFileSync(
      join(projectDir, 'project.godot'),
      `; Engine configuration file.\n; It's best edited using the editor.\nconfig_version=5\n\n[application]\nconfig/name="SceneVectors"\n`,
    );

    writeFileSync(
      join(projectDir, 'runner.gd'),
      `extends SceneTree\n\nfunc _fail(message: String) -> void:\n\tprinterr(message)\n\tquit(1)\n\nfunc _init() -> void:\n\tvar root := Node2D.new()\n\troot.name = "Root"\n\tvar packed := PackedScene.new()\n\tif packed.pack(root) != OK:\n\t\t_fail("failed to pack root scene")\n\t\treturn\n\tif ResourceSaver.save(packed, "res://scenes/Test.tscn") != OK:\n\t\t_fail("failed to save root scene")\n\t\treturn\n\troot.queue_free()\n\n\tvar additions = load("res://addons/gdharness_editor/tools/scene_additions.gd").new()\n\tvar writes = load("res://addons/gdharness_editor/tools/scene_property_writes.gd").new()\n\tvar project_path := ProjectSettings.globalize_path("res://")\n\n\tvar add_result: Dictionary = additions.add_node({\n\t\t"projectPath": project_path,\n\t\t"scenePath": "res://scenes/Test.tscn",\n\t\t"nodeType": "Node2D",\n\t\t"nodeName": "TestNode",\n\t\t"parentNodePath": ".",\n\t\t"properties": {\n\t\t\t"position": {"x": 100, "y": 200},\n\t\t\t"scale": {"_type": "Vector2", "x": 2, "y": 2}\n\t\t}\n\t})\n\tif not add_result.get("ok", false):\n\t\t_fail("add_node failed: %s" % JSON.stringify(add_result))\n\t\treturn\n\n\tvar set_result: Dictionary = writes.set_node_properties({\n\t\t"projectPath": project_path,\n\t\t"scenePath": "res://scenes/Test.tscn",\n\t\t"nodePath": "TestNode",\n\t\t"properties": {\n\t\t\t"position": [300, 400]\n\t\t}\n\t})\n\tif not set_result.get("ok", false):\n\t\t_fail("set_node_properties failed: %s" % JSON.stringify(set_result))\n\t\treturn\n\n\t# A tagged Resource class is built on the spot, which is how a region gets its polygon and a\n\t# tree its root without a wrapper tool per node class.\n\tvar nav_result: Dictionary = additions.add_node({\n\t\t"projectPath": project_path,\n\t\t"scenePath": "res://scenes/Test.tscn",\n\t\t"nodeType": "NavigationRegion2D",\n\t\t"nodeName": "Walkable",\n\t\t"parentNodePath": ".",\n\t\t"properties": {"navigation_polygon": {"_type": "NavigationPolygon"}}\n\t})\n\tif not nav_result.get("ok", false):\n\t\t_fail("add_node NavigationRegion2D failed: %s" % JSON.stringify(nav_result))\n\t\treturn\n\tvar tree_result: Dictionary = additions.add_node({\n\t\t"projectPath": project_path,\n\t\t"scenePath": "res://scenes/Test.tscn",\n\t\t"nodeType": "AnimationTree",\n\t\t"nodeName": "Tree",\n\t\t"parentNodePath": ".",\n\t\t"properties": {\n\t\t\t"anim_player": {"_type": "NodePath", "path": "../TestNode"},\n\t\t\t"tree_root": {"_type": "AnimationNodeStateMachine"}\n\t\t}\n\t})\n\tif not tree_result.get("ok", false):\n\t\t_fail("add_node AnimationTree failed: %s" % JSON.stringify(tree_result))\n\t\treturn\n\n\tvar loaded := load("res://scenes/Test.tscn") as PackedScene\n\tif loaded == null:\n\t\t_fail("failed to reload saved scene")\n\t\treturn\n\n\tvar instance := loaded.instantiate()\n\tvar node := instance.get_node_or_null("TestNode") as Node2D\n\tif node == null:\n\t\t_fail("saved node missing")\n\t\treturn\n\n\tif node.position != Vector2(300, 400):\n\t\t_fail("position mismatch: %s" % node.position)\n\t\treturn\n\tif node.scale != Vector2(2, 2):\n\t\t_fail("scale mismatch: %s" % node.scale)\n\t\treturn\n\tvar walkable := instance.get_node_or_null("Walkable") as NavigationRegion2D\n\tif walkable == null or walkable.navigation_polygon == null:\n\t\t_fail("the tagged NavigationPolygon should be built and saved")\n\t\treturn\n\tvar tree := instance.get_node_or_null("Tree") as AnimationTree\n\tif tree == null or not (tree.tree_root is AnimationNodeStateMachine) or tree.anim_player != NodePath("../TestNode"):\n\t\t_fail("the tagged AnimationNodeStateMachine and NodePath should be built and saved")\n\t\treturn\n\n\tprint(JSON.stringify({"ok": true, "position": [node.position.x, node.position.y], "scale": [node.scale.x, node.scale.y]}))\n\tinstance.queue_free()\n\tquit(0)\n`,
    );

    const run = spawnSyncHidden(
      godotPath,
      ['--headless', '--path', projectDir, '--script', join(projectDir, 'runner.gd')],
      {
        encoding: 'utf8',
        timeout: 120000,
      },
    );

    if (run.status !== 0) {
      throw new Error((run.stderr || run.stdout || `godot exited ${run.status}`).trim());
    }

    const output = `${run.stdout}\n${run.stderr}`;
    assert.match(output, /"ok"\s*:\s*true/, 'runner should report success JSON');
  } finally {
    sweep(projectDir);
  }
}

const reparentingScript =
  'extends Node2D\n\n\nfunc _ready() -> void:\n\tvar holder := Node2D.new()\n\tholder.name = "Holder"\n\tadd_child(holder)\n' +
  '\tvar facing: Node = get_node("Facing")\n\tremove_child(facing)\n\tholder.add_child(facing)\n';

const notifiedScript =
  'extends Node2D\n\n\nfunc _notification(what: int) -> void:\n\tif what != NOTIFICATION_SCENE_INSTANTIATED:\n\t\treturn\n' +
  '\tvar holder := Node2D.new()\n\tholder.name = "Holder"\n\tadd_child(holder)\n\tvar facing: Node = get_node("Facing")\n\tremove_child(facing)\n\tholder.add_child(facing)\n';

const setterScript = 'extends Node2D\n\n@export var speed: int = 1:\n\tset(value):\n\t\tspeed = value * 10\n';

const markingScript =
  '@tool\nextends Node2D\n\n\nfunc _init() -> void:\n\tvar at: String = "res://runs.txt"\n' +
  '\tvar held: String = FileAccess.get_file_as_string(at) if FileAccess.file_exists(at) else ""\n' +
  '\tvar out: FileAccess = FileAccess.open(at, FileAccess.WRITE)\n' +
  '\tout.store_string(held + ("editor" if Engine.is_editor_hint() else "plain") + "\\n")\n';

const droppingScript =
  '@tool\nextends Node2D\n\n@export var drop: bool = false:\n\tset(value):\n\t\tdrop = value\n' +
  '\t\tif value and has_node("Facing"):\n\t\t\tget_node("Facing").free()\n';

const twoNodeScene = (script: string): string =>
  '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://' +
  script +
  '" id="1_s"]\n\n' +
  '[node name="Page" type="Node2D"]\nscript = ExtResource("1_s")\n\n[node name="Facing" type="Node2D" parent="."]\n';

export async function testASceneIsEditedAsSavedWithNoEditor(): Promise<void> {
  await withASceneProject(
    'edit as saved',
    {
      'page.gd': reparentingScript,
      'page.tscn': twoNodeScene('page.gd'),
      'dropper.gd': droppingScript,
      'dropper.tscn': twoNodeScene('dropper.gd'),
    },
    async ({ call, written, fileOf }) => {
      await written('scene_node', {
        op: 'add',
        scenePath: 'page.tscn',
        nodeType: 'Node2D',
        nodeName: 'Eye',
        parentNodePath: 'Facing',
      });
      assert.match(
        fileOf('page.tscn'),
        /\[node name="Eye" type="Node2D" parent="Facing"/,
        fileOf('page.tscn'),
      );
      assert.doesNotMatch(fileOf('page.tscn'), /Holder/, 'the script never ran');
      await written('scene_node', {
        op: 'set',
        scenePath: 'page.tscn',
        nodePath: '.',
        properties: { position: [3, 4] },
      });
      await written('scene_node', {
        op: 'set',
        scenePath: 'page.tscn',
        nodePath: '.',
        properties: { script: null },
      });
      const saved = fileOf('page.tscn');
      assert.match(saved, /\[node name="Facing" type="Node2D" parent="\."/, saved);
      assert.match(saved, /\[node name="Eye" type="Node2D" parent="Facing"/, saved);

      const before = fileOf('dropper.tscn');
      const refused =
        textOf(
          await call('scene_node', {
            op: 'set',
            scenePath: 'dropper.tscn',
            nodePath: '.',
            properties: { drop: true },
          }),
        ) ?? '';
      assert.match(
        refused,
        /^Nothing was written: .*would hold fewer nodes than .* when it was read.*Missing: Facing/s,
        refused,
      );
      assert.equal(fileOf('dropper.tscn'), before, 'and the file is as it was');
    },
  );
}

const addEye = {
  op: 'add',
  nodeType: 'Node2D',
  nodeName: 'Eye',
  parentNodePath: 'Facing',
};

export async function testASceneMovedByANotifiedScriptIsWrittenAsFiledWithNoEditor(): Promise<void> {
  await withASceneProject(
    'notified',
    { 'notified.gd': notifiedScript, 'notified.tscn': twoNodeScene('notified.gd') },
    async ({ written, fileOf }) => {
      await written('scene_node', { ...addEye, scenePath: 'notified.tscn' });
      await written('scene_node', {
        op: 'set',
        scenePath: 'notified.tscn',
        nodePath: '.',
        properties: { position: [3, 4] },
      });
      const notified = fileOf('notified.tscn');
      assert.match(notified, /\[node name="Eye" type="Node2D" parent="Facing"/, notified);
      assert.match(notified, /position = Vector2\(3, 4\)/, notified);
      assert.doesNotMatch(notified, /Holder/, 'the script never ran');
    },
  );
}

export async function testASceneWithASetterIsWrittenAsFiledWithNoEditor(): Promise<void> {
  await withASceneProject(
    'setter',
    {
      'setter.gd': setterScript,
      'setter.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://setter.gd" id="1_s"]\n\n' +
        '[node name="Page" type="Node2D"]\nscript = ExtResource("1_s")\nspeed = 3\n\n' +
        '[node name="Facing" type="Node2D" parent="."]\n',
    },
    async ({ written, fileOf }) => {
      await written('scene_node', { ...addEye, scenePath: 'setter.tscn' });
      const setter = fileOf('setter.tscn');
      assert.match(setter, /\nspeed = 3\n/, setter);
      assert.doesNotMatch(setter, /speed = 30/, setter);
      assert.match(setter, /\[node name="Eye" type="Node2D" parent="Facing"/, setter);
    },
  );
}

export async function testASceneWhoseScriptsChangeNothingIsWrittenByOneEngine(): Promise<void> {
  await withASceneProject(
    'marking',
    { 'marking.gd': markingScript, 'marking.tscn': twoNodeScene('marking.gd') },
    async ({ written, fileOf }) => {
      await written('scene_node', { ...addEye, scenePath: 'marking.tscn' });
      assert.match(fileOf('marking.tscn'), /\[node name="Eye"/, fileOf('marking.tscn'));
      assert.match(fileOf('runs.txt'), /^(plain\n)+$/, fileOf('runs.txt'));
    },
  );
}

const sheetScene =
  '[gd_scene format=3]\n\n[node name="Sheet" type="Control" unique_id=500]\n\n' +
  '[node name="Scroll" type="Control" parent="." unique_id=501]\n\n' +
  '[node name="Column" type="Control" parent="Scroll" unique_id=502]\n\n' +
  '[node name="Lead" type="Control" parent="Scroll/Column" unique_id=503]\n';

const itemScene = '[gd_scene format=3]\n\n[node name="Item" type="Label" unique_id=600]\n';

const pageFrameScene =
  '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://sheet.tscn" id="1_s"]\n\n' +
  '[node name="Frame" type="Control" unique_id=100]\n\n' +
  '[node name="Stack" type="Control" parent="." unique_id=101]\n\n' +
  '[node name="Sheet" parent="Stack" unique_id=102 instance=ExtResource("1_s")]\n\n' +
  '[node name="Body" type="VBoxContainer" parent="Stack/Sheet/Scroll/Column/Lead" unique_id=700]\n';

const quietScript =
  'extends Control\n\n\nfunc _notification(what: int) -> void:\n\tif what == NOTIFICATION_SCENE_INSTANTIATED:\n\t\tpass\n';

const dossierScene =
  '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://quiet.gd" id="1_q"]\n' +
  '[ext_resource type="PackedScene" path="res://page_frame.tscn" id="2_f"]\n' +
  '[ext_resource type="PackedScene" path="res://item.tscn" id="3_i"]\n\n' +
  '[node name="Dossier" type="Control" unique_id=1]\nscript = ExtResource("1_q")\n\n' +
  '[node name="Ground" parent="." unique_id=200 instance=ExtResource("2_f")]\n\n' +
  '[node name="Parts" type="VBoxContainer" parent="Ground/Stack/Sheet/Scroll/Column/Lead/Body" unique_id=300 parent_id_path=PackedInt32Array(200, 700)]\n\n' +
  [1, 2, 3, 4, 5]
    .map(
      (n) =>
        `[node name="Item${n}" parent="Ground/Stack/Sheet/Scroll/Column/Lead/Body/Parts" unique_id=${310 + n} parent_id_path=PackedInt32Array(200, 700, 300) instance=ExtResource("3_i")]\n`,
    )
    .join('\n') +
  '\n[editable path="Ground"]\n';

export async function testNodesAddedUnderANestedInstanceSurviveAWriteWithNoEditor(): Promise<void> {
  await withASceneProject(
    'under-instance',
    {
      'sheet.tscn': sheetScene,
      'item.tscn': itemScene,
      'page_frame.tscn': pageFrameScene,
      'quiet.gd': quietScript,
      'dossier.tscn': dossierScene,
    },
    async ({ call, fileOf }) => {
      const before = fileOf('dossier.tscn');
      const said = textOf(
        await call('scene_node', {
          op: 'set',
          scenePath: 'dossier.tscn',
          nodePath: '.',
          addGroups: ['turned'],
        }),
      );
      const after = fileOf('dossier.tscn');
      assert.match(
        said ?? '',
        /^Nothing was written: saving would leave out Ground\/Stack\/Sheet\/Scroll\/Column\/Lead\/Body\/Parts, .*Item5, which res:\/\/dossier\.tscn added under Ground\/Stack\/Sheet,.*Set editableChildren to true on Ground\/Stack\/Sheet first/s,
        said ?? '',
      );
      assert.equal(after, before, 'the file is as it was');
      await call('scene_node', {
        op: 'set',
        scenePath: 'dossier.tscn',
        nodePath: 'Ground/Stack/Sheet',
        editableChildren: true,
      });
      const marked = await call('scene_node', {
        op: 'set',
        scenePath: 'dossier.tscn',
        nodePath: '.',
        addGroups: ['turned'],
      });
      const kept = fileOf('dossier.tscn');
      assert.match(kept, /groups=\["turned"\]/, textOf(marked) ?? kept);
      assert.match(kept, /\[editable path="Ground\/Stack\/Sheet"\]/, kept);
      for (const name of ['Parts', 'Item1', 'Item2', 'Item3', 'Item4', 'Item5']) {
        assert.match(kept, new RegExp(`\\[node name="${name}"`), kept);
      }
    },
  );
}

const staleShaderScene =
  '[gd_scene format=3]\n\n[ext_resource type="Shader" path="res://s.gdshader" id="1_s"]\n\n' +
  '[sub_resource type="ShaderMaterial" id="ShaderMaterial_a"]\nshader = ExtResource("1_s")\n' +
  'shader_parameter/early = 1.0\nshader_parameter/kept = 2.0\nshader_parameter/stale = 3.0\n\n' +
  '[node name="Main" type="Node3D" unique_id=1]\n\n' +
  '[node name="Mesh" type="MeshInstance3D" parent="." unique_id=2]\nmaterial_override = SubResource("ShaderMaterial_a")\n\n' +
  '[node name="Other" type="Node3D" parent="." unique_id=4]\n';

export async function testAStaleShaderParameterIsUnset(): Promise<void> {
  await withASceneProject(
    'stale shader parameter',
    {
      's.gdshader': 'shader_type spatial;\nuniform float kept = 1.0;\nuniform float other = 1.0;\n',
      'view.tscn': staleShaderScene,
    },
    async ({ call, written, fileOf }) => {
      const mesh = { op: 'set', scenePath: 'view.tscn', nodePath: 'Mesh' };
      const refusedSet =
        textOf(
          await call('scene_node', {
            ...mesh,
            properties: { 'material_override/shader_parameter/stale': 4 },
          }),
        ) ?? '';
      assert.match(refusedSet, /declares no uniform stale/, refusedSet);
      const absent =
        textOf(await call('scene_node', { ...mesh, unset: ['material_override/shader_parameter/gone'] })) ??
        '';
      assert.match(absent, /declares no uniform gone/, absent);
      await written('scene_node', { ...mesh, unset: ['material_override/shader_parameter/stale'] });
      const saved = fileOf('view.tscn');
      assert.doesNotMatch(saved, /shader_parameter\/stale/, saved);
      assert.match(saved, /shader_parameter\/kept = 2\.0/, saved);
    },
  );
}

// The engine saves only the shader parameters its shader declares, so a write must keep an undeclared one itself.
export async function testAWriteKeepsAShaderParameterTheShaderLacks(): Promise<void> {
  await withASceneProject(
    'stale shader parameter kept',
    {
      's.gdshader': 'shader_type spatial;\nuniform float kept = 1.0;\nuniform float other = 1.0;\n',
      'view.tscn': staleShaderScene,
    },
    async ({ written, fileOf }) => {
      const other = { op: 'set', scenePath: 'view.tscn', nodePath: 'Other' };
      await written('scene_node', { ...other, properties: { position: [3, 4, 5] } });
      const kept = fileOf('view.tscn');
      assert.match(
        kept,
        /shader = ExtResource\("[^"]+"\)\nshader_parameter\/early = 1\.0\nshader_parameter\/kept = 2\.0\nshader_parameter\/stale = 3\.0\n/,
        kept,
      );
      await written('scene_node', {
        op: 'set',
        scenePath: 'view.tscn',
        nodePath: 'Mesh',
        unset: ['material_override/shader_parameter/stale'],
      });
      await written('scene_node', { ...other, properties: { position: [5, 4, 3] } });
      const taken = fileOf('view.tscn');
      assert.doesNotMatch(taken, /shader_parameter\/stale/, taken);
      assert.match(taken, /shader_parameter\/kept = 2\.0/, taken);
    },
  );
}

export async function testASceneNodeIsWrittenAndReadWithNoEditor(): Promise<void> {
  await withASceneProject(
    'node write',
    {
      // The engine folds no constructor call into a default, so a headless pack writes it and the editor's does not.
      'bag.gd': 'extends Node\n\n@export var items: PackedStringArray = PackedStringArray()\n',
      'busy.gd': busyScript,
      'busy.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://busy.gd" id="1_busy"]\n\n' +
        '[node name="Busy" type="Node2D"]\nscale = Vector2(5, 5)\nscript = ExtResource("1_busy")\nsize = 2\n',
      'main.tscn':
        '[gd_scene format=3 uid="uid://dmainhw2x"]\n\n[ext_resource type="Script" path="res://busy.gd" id="1_busy"]\n' +
        '[ext_resource type="PackedScene" path="res://busy.tscn" id="2_inst"]\n' +
        '[ext_resource type="Script" path="res://bag.gd" id="3_bag"]\n\n[node name="Main" type="Node2D"]\n\n' +
        '[node name="Bag" type="Node" parent="."]\nscript = ExtResource("3_bag")\n\n' +
        '[node name="Busy" type="Node2D" parent="."]\nscript = ExtResource("1_busy")\nsize = 3\n\n' +
        '[node name="Plain" type="Node2D" parent="."]\nposition = Vector2(5, 6)\n\n' +
        '[node name="Inst" parent="." instance=ExtResource("2_inst")]\n\n' +
        // anchors_preset is not stored outside the anchors layout mode, so any pack leaves it out.
        '[node name="Panel" type="Control" parent="."]\nanchors_preset = 15\nanchor_right = 1.0\nanchor_bottom = 1.0\n',
    },
    async ({ call, written, fileOf }) => {
      const sets = setsOf(fileOf);
      await written('scene_node', {
        op: 'set',
        scenePath: 'main.tscn',
        nodePath: 'Plain',
        properties: { position: [7, 8] },
      });
      assert.deepEqual(sets('main.tscn', '[node name="Plain"'), ['position = Vector2(7, 8)']);
      assert.deepEqual(
        sets('main.tscn', '[node name="Bag"'),
        ['script = ExtResource'],
        'a property with no default the engine reports is left out, as the editor leaves it out',
      );
      assert.deepEqual(
        sets('main.tscn', '[node name="Busy"'),
        ['script = ExtResource', 'size = 3'],
        'neither what _init set nor what the setter set on loading is saved',
      );
      assert.deepEqual(
        sets('main.tscn', '[node name="Inst"'),
        [],
        'nor inside the instance, against its own file',
      );
      assert.ok(
        fileOf('main.tscn').startsWith('[gd_scene format=3 uid="uid://dmainhw2x"]'),
        fileOf('main.tscn'),
      );

      await written('scene_node', {
        op: 'set',
        scenePath: 'main.tscn',
        nodePath: 'Busy',
        properties: { size: 4 },
      });
      assert.deepEqual(
        sets('main.tscn', '[node name="Busy"'),
        ['script = ExtResource', 'size = 4'],
        'the setter the write ran is not saved either',
      );
      await written('scene_node', {
        op: 'add',
        scenePath: 'main.tscn',
        nodeName: 'Second',
        instancePath: 'res://busy.tscn',
      });
      assert.deepEqual(sets('main.tscn', '[node name="Second"'), []);
      await written('scene_node', {
        op: 'duplicate',
        scenePath: 'main.tscn',
        nodePath: 'Busy',
        newName: 'Copy',
      });
      assert.deepEqual(sets('main.tscn', '[node name="Copy"'), ['script = ExtResource', 'size = 4']);
      await written('scene_signal', {
        op: 'connect',
        scenePath: 'main.tscn',
        sourceNodePath: 'Plain',
        signalName: 'visibility_changed',
        targetNodePath: 'Busy',
        methodName: 'queue_free',
      });
      assert.match(
        fileOf('main.tscn'),
        /\[connection signal="visibility_changed" from="Plain" to="Busy" method="queue_free"/,
      );

      const read = parseTextContent(
        await call('scene_node', { op: 'get', scenePath: 'main.tscn', nodePath: 'Busy' }),
      );
      assert.match(
        text(get(read, 'readBy')),
        /^a headless engine, since no editor serves this project/,
        JSON.stringify(read),
      );
      assert.deepEqual(
        Object.keys(asObject(get(read, 'properties'))).toSorted(),
        ['script', 'size'],
        `a read answers what the file holds, not what the scripts set: ${JSON.stringify(read)}`,
      );
      assert.deepEqual(
        [
          get(read, 'nodeType'),
          get(read, 'nodePath'),
          get(read, 'scriptClass'),
          get(read, 'setHere'),
          get(read, 'valuesFrom'),
        ],
        ['Node2D', 'Busy', undefined, ['script', 'size'], undefined],
        `a read names the node's class, and no declared class for a script without one: ${JSON.stringify(read)}`,
      );
      assert.equal(get(read, 'unsavedInEditor'), undefined, 'only an editor can say what it holds unsaved');

      await written('scene_node', {
        op: 'add',
        scenePath: 'main.tscn',
        nodeName: 'Packed',
        nodeType: 'Node',
        properties: { items: ['a'], unique_name_in_owner: true, script: 'res://bag.gd' },
      });
      assert.deepEqual(
        sets('main.tscn', '[node name="Packed"').toSorted(),
        ['items = PackedStringArray("a")', 'script = ExtResource', 'unique_name_in_owner = true'],
        fileOf('main.tscn'),
      );
      const packed = parseTextContent(
        await call('scene_node', { op: 'get', scenePath: 'main.tscn', nodePath: '%Packed' }),
      );
      assert.deepEqual(
        [get(packed, 'nodePath'), get(packed, 'nodeType'), get(packed, 'properties', 'items')],
        ['Packed', 'Node', ['a']],
        `a node read by its unique name answers the path it has: ${JSON.stringify(packed)}`,
      );
      const connections = parseTextContent(
        await call('scene_signal', { op: 'list', scenePath: 'main.tscn' }),
      );
      assert.deepEqual(
        asArray(get(connections, 'connections')).map(
          (one) =>
            `${text(get(one, 'sourceNodePath'))} ${text(get(one, 'signalName'))} ${text(get(one, 'methodName'))}`,
        ),
        ['Plain visibility_changed queue_free'],
        JSON.stringify(connections),
      );
      assert.equal(get(connections, 'unsavedInEditor'), undefined, JSON.stringify(connections));
    },
  );
}
