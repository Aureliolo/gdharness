import assert from 'node:assert/strict';
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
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
import { alive } from '../../src/alive.js';
import { runEngine } from '../../src/engine-run.js';
import { holderOf } from '../../src/file-lock.js';
import { runImport } from '../../src/headless.js';
import { startTimesOf } from '../../src/process-children.js';
import { installAddons } from '../../src/setup.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { toolSpec } from '../../src/tool-definitions.js';
import { writeWhole } from '../../src/whole-file.js';
import { inTurnFor, writeLockOf } from '../../src/write-turns.js';
import { endEnginesUnder } from '../support/engines.js';
import { asArray, asNumber, asObject, asString, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { pixelPng, readPng, solidPng } from '../support/png.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import {
  resolveGodotPath,
  withAKinProject,
  withASceneProject,
} from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { listedText } from '../support/regression/tool-list.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export function testSceneToolsVectorRegression(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    // A skip is fine on a machine with no engine and never fine where the job exists to run
    // this: the engine job sets the flag so a missing install reads as a failure, not a pass.
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('scene tools vector regression skipped (Godot not found)');
    return;
  }

  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-scene-vectors-'));
  try {
    mkdirSync(join(projectDir, 'scenes'), { recursive: true });
    // The whole addon rather than the tools file and a list of what it preloads. The list was
    // written by hand, so a helper added beside the others is one the fixture does not copy, and
    // what it fails on is a preload of a file that is not there rather than anything it tests.
    cpSync('src/godot/addons/gdharness_editor', join(projectDir, 'addons', 'gdharness_editor'), {
      recursive: true,
    });

    writeFileSync(
      join(projectDir, 'project.godot'),
      `; Engine configuration file.\n; It's best edited using the editor.\nconfig_version=5\n\n[application]\nconfig/name="SceneVectors"\n`,
    );

    writeFileSync(
      join(projectDir, 'runner.gd'),
      `extends SceneTree\n\nfunc _fail(message: String) -> void:\n\tprinterr(message)\n\tquit(1)\n\nfunc _init() -> void:\n\tvar root := Node2D.new()\n\troot.name = "Root"\n\tvar packed := PackedScene.new()\n\tif packed.pack(root) != OK:\n\t\t_fail("failed to pack root scene")\n\t\treturn\n\tif ResourceSaver.save(packed, "res://scenes/Test.tscn") != OK:\n\t\t_fail("failed to save root scene")\n\t\treturn\n\troot.queue_free()\n\n\tvar scene_tools = load("res://addons/gdharness_editor/tools/scene_tools.gd").new()\n\tvar project_path := ProjectSettings.globalize_path("res://")\n\n\tvar add_result: Dictionary = scene_tools.add_node({\n\t\t"projectPath": project_path,\n\t\t"scenePath": "res://scenes/Test.tscn",\n\t\t"nodeType": "Node2D",\n\t\t"nodeName": "TestNode",\n\t\t"parentNodePath": ".",\n\t\t"properties": {\n\t\t\t"position": {"x": 100, "y": 200},\n\t\t\t"scale": {"_type": "Vector2", "x": 2, "y": 2}\n\t\t}\n\t})\n\tif not add_result.get("ok", false):\n\t\t_fail("add_node failed: %s" % JSON.stringify(add_result))\n\t\treturn\n\n\tvar set_result: Dictionary = scene_tools.set_node_properties({\n\t\t"projectPath": project_path,\n\t\t"scenePath": "res://scenes/Test.tscn",\n\t\t"nodePath": "TestNode",\n\t\t"properties": {\n\t\t\t"position": [300, 400]\n\t\t}\n\t})\n\tif not set_result.get("ok", false):\n\t\t_fail("set_node_properties failed: %s" % JSON.stringify(set_result))\n\t\treturn\n\n\t# A tagged Resource class is built on the spot, which is how a region gets its polygon and a\n\t# tree its root without a wrapper tool per node class.\n\tvar nav_result: Dictionary = scene_tools.add_node({\n\t\t"projectPath": project_path,\n\t\t"scenePath": "res://scenes/Test.tscn",\n\t\t"nodeType": "NavigationRegion2D",\n\t\t"nodeName": "Walkable",\n\t\t"parentNodePath": ".",\n\t\t"properties": {"navigation_polygon": {"_type": "NavigationPolygon"}}\n\t})\n\tif not nav_result.get("ok", false):\n\t\t_fail("add_node NavigationRegion2D failed: %s" % JSON.stringify(nav_result))\n\t\treturn\n\tvar tree_result: Dictionary = scene_tools.add_node({\n\t\t"projectPath": project_path,\n\t\t"scenePath": "res://scenes/Test.tscn",\n\t\t"nodeType": "AnimationTree",\n\t\t"nodeName": "Tree",\n\t\t"parentNodePath": ".",\n\t\t"properties": {\n\t\t\t"anim_player": {"_type": "NodePath", "path": "../TestNode"},\n\t\t\t"tree_root": {"_type": "AnimationNodeStateMachine"}\n\t\t}\n\t})\n\tif not tree_result.get("ok", false):\n\t\t_fail("add_node AnimationTree failed: %s" % JSON.stringify(tree_result))\n\t\treturn\n\n\tvar loaded := load("res://scenes/Test.tscn") as PackedScene\n\tif loaded == null:\n\t\t_fail("failed to reload saved scene")\n\t\treturn\n\n\tvar instance := loaded.instantiate()\n\tvar node := instance.get_node_or_null("TestNode") as Node2D\n\tif node == null:\n\t\t_fail("saved node missing")\n\t\treturn\n\n\tif node.position != Vector2(300, 400):\n\t\t_fail("position mismatch: %s" % node.position)\n\t\treturn\n\tif node.scale != Vector2(2, 2):\n\t\t_fail("scale mismatch: %s" % node.scale)\n\t\treturn\n\tvar walkable := instance.get_node_or_null("Walkable") as NavigationRegion2D\n\tif walkable == null or walkable.navigation_polygon == null:\n\t\t_fail("the tagged NavigationPolygon should be built and saved")\n\t\treturn\n\tvar tree := instance.get_node_or_null("Tree") as AnimationTree\n\tif tree == null or not (tree.tree_root is AnimationNodeStateMachine) or tree.anim_player != NodePath("../TestNode"):\n\t\t_fail("the tagged AnimationNodeStateMachine and NodePath should be built and saved")\n\t\treturn\n\n\tprint(JSON.stringify({"ok": true, "position": [node.position.x, node.position.y], "scale": [node.scale.x, node.scale.y]}))\n\tinstance.queue_free()\n\tquit(0)\n`,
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

/** create_tileset refuses a TileSet path that already exists, which its sources argument names. */
export function testATileSetRefusesAResourcePathThatExists(): void {
  const sources = text(get(toolSpec('resource_edit')?.parameters['sources'], 'description'));
  assert.match(sources, /A resourcePath that already exists is refused\./);
}

/** An effect of the same class in the slot is kept with its settings, and only another class is replaced. */
export function testAnEffectOfTheSameClassKeepsItsSettings(): void {
  assert.match(
    listedText('project_settings', 'effectIndex'),
    /an effect of another class is replaced and one of the same class stays with its settings\./,
  );
}

/**
 * scene_tree and resource_edit read with no editor answer from the file through a headless engine,
 * as the editor would, and run none of the scene's node scripts.
 *
 * The scene is the shape a reading off the file alone gets wrong: an instance of an inherited scene
 * with a node of the base overridden and one added inside it at an index, and a control whose
 * anchors preset sets how it grows. A node script writing a file from _init shows whether the read
 * ran it, beside the read's own answer, which shows the read happened.
 */
export async function testAReadWithNoEditorAnswersFromTheFile(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('read without an editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-read-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-read-engine-rt-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Read"\n',
    'base.tscn':
      '[gd_scene format=3]\n\n[node name="Base" type="Node2D"]\nposition = Vector2(1, 2)\n\n' +
      '[node name="Body" type="Sprite2D" parent="."]\n\n[node name="Tail" type="Node2D" parent="Body"]\n',
    'derived.tscn':
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://base.tscn" id="1_base"]\n\n' +
      '[node name="Derived" instance=ExtResource("1_base")]\nposition = Vector2(5, 6)\n\n' +
      '[node name="Body" parent="." index="0"]\nvisible = false\n\n' +
      '[node name="Extra" type="Label" parent="Body"]\ntext = "hi"\n',
    'loud.gd':
      'class_name LoudThing\nextends Node2D\n\n@export var speed: int = 3\n\n\nfunc _init() -> void:\n' +
      '\tFileAccess.open("res://init_ran.txt", FileAccess.WRITE).store_string("ran")\n',
    'loud.tscn':
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://loud.gd" id="1_loud"]\n\n' +
      '[node name="Loud" type="Node2D"]\nscript = ExtResource("1_loud")\nspeed = 9\n',
    'world.tscn':
      '[gd_scene load_steps=3 format=3]\n\n' +
      '[ext_resource type="PackedScene" path="res://derived.tscn" id="1_derived"]\n' +
      '[ext_resource type="PackedScene" path="res://loud.tscn" id="2_loud"]\n\n' +
      '[node name="World" type="Control"]\nlayout_mode = 3\nanchors_preset = 15\nanchor_right = 1.0\nanchor_bottom = 1.0\n\n' +
      '[node name="First" type="Node2D" parent="."]\n\n' +
      '[node name="Pet" parent="." instance=ExtResource("1_derived")]\nposition = Vector2(9, 9)\n\n' +
      '[node name="Loud" parent="." instance=ExtResource("2_loud")]\n\n' +
      '[node name="Added" type="Node2D" parent="Pet/Body" index="0"]\n\n[editable path="Pet"]\n',
    'panel.tres':
      '[gd_resource type="StyleBoxFlat" format=3]\n\n[resource]\nbg_color = Color(1, 0, 0, 1)\ncorner_radius_top_left = 4\n',
    'ledger.gd': 'extends Resource\n\n@export var entries: Dictionary = {}\n',
    'ledger.tres':
      '[gd_resource type="Resource" script_class="" load_steps=2 format=3]\n\n' +
      '[ext_resource type="Script" path="res://ledger.gd" id="1_ledger"]\n\n' +
      '[resource]\nscript = ExtResource("1_ledger")\nentries = {\n"zeta": 1,\n"alpha": 2,\n"mid": 3\n}\n',
    'loud_player.gd':
      'extends AnimationPlayer\n\n\nfunc _init() -> void:\n' +
      '\tFileAccess.open("res://init_ran.txt", FileAccess.WRITE).store_string("ran")\n',
    // Everything the player and the tree play is kept inside the scene, as the editor saves it.
    'moves.tscn':
      '[gd_scene load_steps=10 format=3]\n\n' +
      '[ext_resource type="Script" path="res://loud_player.gd" id="1_loud"]\n\n' +
      '[sub_resource type="Animation" id="Animation_idle"]\n\n' +
      '[sub_resource type="Animation" id="Animation_jump"]\nlength = 0.5\n' +
      'tracks/0/type = "value"\ntracks/0/imported = false\ntracks/0/enabled = true\n' +
      'tracks/0/path = NodePath("Sprite:position")\ntracks/0/interp = 2\ntracks/0/loop_wrap = false\n' +
      'tracks/0/keys = {\n"times": PackedFloat32Array(0, 0.5),\n"transitions": PackedFloat32Array(1, 1),\n' +
      '"update": 0,\n"values": [Vector2(0, 0), Vector2(0, -40)]\n}\n\n' +
      '[sub_resource type="AnimationLibrary" id="AnimationLibrary_moves"]\n' +
      '_data = {\n&"idle": SubResource("Animation_idle"),\n&"jump": SubResource("Animation_jump")\n}\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="AnimationNodeAnimation_idle"]\nanimation = &"idle"\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="AnimationNodeAnimation_jump"]\nanimation = &"jump"\n\n' +
      '[sub_resource type="AnimationNodeStateMachineTransition" id="AnimationNodeStateMachineTransition_up"]\n' +
      'advance_mode = 2\nadvance_condition = &"jumped"\n\n' +
      // Enabled, the default, which the engine never checks a condition on.
      '[sub_resource type="AnimationNodeStateMachineTransition" id="AnimationNodeStateMachineTransition_down"]\n' +
      'advance_condition = &"landed"\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="AnimationNodeStateMachine_root"]\n' +
      'states/idle/node = SubResource("AnimationNodeAnimation_idle")\n' +
      'states/jump/node = SubResource("AnimationNodeAnimation_jump")\n' +
      'transitions = ["idle", "jump", SubResource("AnimationNodeStateMachineTransition_up"), ' +
      '"jump", "idle", SubResource("AnimationNodeStateMachineTransition_down")]\n\n' +
      '[node name="Hero" type="Node2D"]\n\n[node name="Sprite" type="Sprite2D" parent="."]\n\n' +
      '[node name="Anim" type="AnimationPlayer" parent="."]\nscript = ExtResource("1_loud")\n' +
      'libraries/ = SubResource("AnimationLibrary_moves")\n\n' +
      '[node name="Tree" type="AnimationTree" parent="."]\n' +
      'tree_root = SubResource("AnimationNodeStateMachine_root")\nanim_player = NodePath("../Anim")\n',
    'stage.tscn':
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="PackedScene" path="res://moves.tscn" id="1_moves"]\n\n' +
      '[node name="Stage" type="Node"]\n\n[node name="Pet" parent="." instance=ExtResource("1_moves")]\n',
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
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name, arguments: { projectPath: project, ...args } }, 240_000);
  const flat = (entry: unknown): string[] => [
    `${text(get(entry, 'path'))} ${text(get(entry, 'type'))} ${text(get(entry, 'name'))}${
      get(entry, 'instanceOf') === undefined ? '' : ` <${text(get(entry, 'instanceOf'))}`
    }${get(entry, 'scriptClass') === undefined ? '' : ` (${text(get(entry, 'scriptClass'))})`}`,
    ...asArray(get(entry, 'children')).flatMap(flat),
  ];
  const at = (entry: unknown, path: string): unknown =>
    get(entry, 'path') === path
      ? entry
      : asArray(get(entry, 'children'))
          .map((child) => at(child, path))
          .find((found) => found !== undefined);
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    rmSync(join(project, 'init_ran.txt'), { force: true });
    await server.initialize('read-engine');

    const tree = parseTextContent(await call('scene_tree', { scenePath: 'res://world.tscn' }));
    assert.deepEqual(
      flat(get(tree, 'tree')),
      [
        '. Control World',
        'First Node2D First',
        'Pet Node2D Pet <res://derived.tscn',
        'Pet/Body Sprite2D Body',
        'Pet/Body/Added Node2D Added',
        'Pet/Body/Tail Node2D Tail',
        'Pet/Body/Extra Label Extra',
        // The class its script declares, carried from the file the instance comes from.
        'Loud Node2D Loud <res://loud.tscn (LoudThing)',
      ],
      JSON.stringify(tree),
    );
    assert.match(text(get(tree, 'readBy')), /headless engine, since no editor serves this project/);
    assert.equal(get(tree, 'unsavedInEditor'), undefined, 'only an editor can say what it holds unsaved');
    // The editor's answer is these with unsavedInEditor for readBy. Engine messages come and go.
    const answerKeys = (answer: unknown): string[] =>
      Object.keys(asObject(answer))
        .filter((key) => !key.startsWith('engine_'))
        .toSorted();
    assert.deepEqual(answerKeys(tree), ['readBy', 'tree'], JSON.stringify(tree));
    assert.ok(!existsSync(join(project, 'init_ran.txt')), 'the read ran a node script of the scene');

    const shown = get(
      parseTextContent(await call('scene_tree', { scenePath: 'world.tscn', includeProperties: true })),
      'tree',
    );
    assert.deepEqual(get(at(shown, 'Pet'), 'properties', 'position'), { x: 9, y: 9, _type: 'Vector2' });
    assert.equal(get(at(shown, 'Pet/Body'), 'properties', 'visible'), false, 'the inherited scene hides it');
    assert.equal(get(at(shown, 'Loud'), 'properties', 'speed'), 9, 'a script property the file sets');
    assert.equal(get(at(shown, '.'), 'properties', 'grow_horizontal'), 2, 'what the anchors preset set');
    // A default is counted rather than listed: a Control carries about a hundred, and ten of them
    // ran to fifty-seven thousand characters around the few values a menu scene set.
    const tail = at(shown, 'Pet/Body/Tail');
    assert.equal(
      get(tail, 'properties', 'visible'),
      undefined,
      `a default is left out: ${JSON.stringify(tail)}`,
    );
    assert.ok(Number(get(tail, 'defaultsLeftOut')) > 10, JSON.stringify(tail));
    assert.equal(get(at(shown, '.'), 'properties', 'size_flags_vertical'), undefined, 'a Control default');
    const everything = get(
      parseTextContent(
        await call('scene_tree', { scenePath: 'world.tscn', includeProperties: true, includeDefaults: true }),
      ),
      'tree',
    );
    const tailEverything = at(everything, 'Pet/Body/Tail');
    assert.equal(get(tailEverything, 'properties', 'visible'), true, 'includeDefaults lists a default');
    assert.equal(get(tailEverything, 'defaultsLeftOut'), undefined, 'nothing is left out to count');
    assert.equal(
      Object.keys(asObject(get(tailEverything, 'properties'))).length,
      Object.keys(asObject(get(tail, 'properties'))).length + Number(get(tail, 'defaultsLeftOut')),
      'the count is what was left out',
    );
    // Given alone, includeDefaults can mean only the properties with their defaults: read without
    // them, it answered the bare tree. Beside includeProperties false, it is a contradiction.
    assert.deepEqual(
      get(
        parseTextContent(await call('scene_tree', { scenePath: 'world.tscn', includeDefaults: true })),
        'tree',
      ),
      everything,
      'includeDefaults alone answers what it does with includeProperties',
    );
    assert.equal(
      textOf(
        await call('scene_tree', {
          scenePath: 'world.tscn',
          includeProperties: false,
          includeDefaults: true,
        }),
      ),
      'includeDefaults lists the defaults among the properties, and includeProperties false lists none: leave includeProperties out, or set it true.',
    );
    assert.equal(get(at(everything, 'Loud'), 'properties', 'speed'), 9);
    // Which of those values this file sets, said on the nodes another file makes and on no other:
    // the values alone read the same whether this scene changed them or the instanced one gave them.
    assert.deepEqual(
      ['.', 'First', 'Pet', 'Pet/Body', 'Pet/Body/Added', 'Loud'].map((path) =>
        get(at(shown, path), 'setHere'),
      ),
      [undefined, undefined, ['position'], [], undefined, []],
      JSON.stringify(shown),
    );
    assert.ok(!existsSync(join(project, 'init_ran.txt')), 'reading the properties ran a node script');

    // Read on its own, since inside world.tscn the instancing scene renames the root.
    const derived = get(parseTextContent(await call('scene_tree', { scenePath: 'derived.tscn' })), 'tree');
    assert.deepEqual(flat(derived), [
      '. Node2D Derived',
      'Body Sprite2D Body',
      'Body/Tail Node2D Tail',
      'Body/Extra Label Extra',
    ]);
    const derivedShown = get(
      parseTextContent(await call('scene_tree', { scenePath: 'derived.tscn', includeProperties: true })),
      'tree',
    );
    assert.deepEqual(
      ['.', 'Body', 'Body/Tail', 'Body/Extra'].map((path) => get(at(derivedShown, path), 'setHere')),
      [['position'], ['visible'], [], undefined],
      `an inherited scene sets what it changes on the nodes its base makes: ${JSON.stringify(derivedShown)}`,
    );

    const shallow = get(
      parseTextContent(await call('scene_tree', { scenePath: 'world.tscn', depth: 1 })),
      'tree',
    );
    assert.deepEqual(asArray(get(at(shallow, 'Pet'), 'children')), [], 'depth 1 stops at the root children');

    const fixture: ReadFromTheFileFixture = { call, project, answerKeys };
    await resourcesReadWithNoEditorAndTheOtherKindRefused(fixture);
    await animationsAndKeptResourcesReadWithNoEditor(fixture);
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/** What the read-from-the-file case shares once the engine is up. */
interface ReadFromTheFileFixture {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  project: string;
  answerKeys: (answer: unknown) => string[];
}

/** A resource read from its file, a map kept in its order, and each read refusing the other's file. */
async function resourcesReadWithNoEditorAndTheOtherKindRefused(
  fixture: ReadFromTheFileFixture,
): Promise<void> {
  const { call, project, answerKeys } = fixture;
  const panel = parseTextContent(
    await call('resource_edit', { op: 'read', resourcePath: 'res://panel.tres' }),
  );
  assert.equal(get(panel, 'resourceType'), 'StyleBoxFlat', JSON.stringify(panel));
  assert.deepEqual(Object.keys(asObject(get(panel, 'properties'))).toSorted(), [
    'bg_color',
    'corner_radius_top_left',
  ]);
  assert.match(text(get(panel, 'readBy')), /headless engine/);
  assert.deepEqual(
    answerKeys(panel),
    ['properties', 'readBy', 'resourcePath', 'resourceType'],
    JSON.stringify(panel),
  );

  // The engine's JSON writer sorts keys unless told not to, so a map came back in another order
  // than the file and the game keep it in.
  const ledger = parseTextContent(
    await call('resource_edit', { op: 'read', resourcePath: 'res://ledger.tres' }),
  );
  const entries = get(asObject(get(ledger, 'properties')), 'entries');
  assert.deepEqual(Object.keys(asObject(entries)), ['zeta', 'alpha', 'mid'], JSON.stringify(ledger));

  // Each read handed the other's file says which one reads it, where the scene read printed the
  // loader's error and the resource read answered a scene's packed bundle as its properties.
  const notAScene = textOf(await call('scene_tree', { scenePath: 'res://panel.tres' })) ?? '';
  assert.match(
    notAScene,
    /res:\/\/panel\.tres is a StyleBoxFlat, not a scene: resource_edit read/,
    notAScene,
  );
  assert.doesNotMatch(notAScene, /No loader found/, notAScene);
  const notAResource = textOf(await call('resource_edit', { op: 'read', resourcePath: 'world.tscn' })) ?? '';
  assert.match(notAResource, /res:\/\/world\.tscn is a scene: scene_tree reads its nodes/, notAResource);
  // A property given for a scene is one of its nodes', where the PackedScene has none to set.
  const world = readFileSync(join(project, 'world.tscn'), 'utf8');
  const notModified =
    textOf(
      await call('resource_edit', {
        op: 'modify',
        resourcePath: 'world.tscn',
        properties: { visible: false },
      }),
    ) ?? '';
  assert.equal(
    notModified,
    'res://world.tscn is a scene: scene_node set changes one node\'s properties, the root\'s at nodePath ".".',
    notModified,
  );
  assert.equal(readFileSync(join(project, 'world.tscn'), 'utf8'), world, 'the scene is left as it was');
}

/** Animations, state machines and resources kept inside a file, read from the file, and the refusals of a wrong path. */
async function animationsAndKeptResourcesReadWithNoEditor(fixture: ReadFromTheFileFixture): Promise<void> {
  const { call, project, answerKeys } = fixture;
  // The player's own script would write init_ran.txt when made.
  const animations = parseTextContent(
    await call('scene_animation', { op: 'read', scenePath: 'moves.tscn', playerNodePath: 'Anim' }),
  );
  assert.deepEqual(
    asArray(get(animations, 'animations')).map(
      (entry) =>
        `${text(get(entry, 'animationName'))} ${String(get(entry, 'length'))} ${String(get(entry, 'tracks'))}`,
    ),
    ['idle 1 0', 'jump 0.5 1'],
    JSON.stringify(animations),
  );
  assert.match(text(get(animations, 'readBy')), /headless engine, since no editor serves this project/);
  assert.deepEqual(answerKeys(animations), ['animations', 'readBy'], JSON.stringify(animations));
  const jump = parseTextContent(
    await call('scene_animation', {
      op: 'read',
      scenePath: 'res://moves.tscn',
      playerNodePath: 'Anim',
      animationName: 'jump',
    }),
  );
  assert.deepEqual(
    get(jump, 'tracks'),
    [
      {
        type: 'property',
        nodePath: 'Sprite',
        property: 'position',
        update: 'continuous',
        interpolation: 'cubic',
        loopWrap: false,
        keyframes: [
          { time: 0, value: { x: 0, y: 0, _type: 'Vector2' } },
          { time: 0.5, value: { x: 0, y: -40, _type: 'Vector2' } },
        ],
      },
    ],
    JSON.stringify(jump),
  );
  assert.deepEqual(
    answerKeys(jump),
    ['animationName', 'length', 'loopMode', 'readBy', 'step', 'tracks'],
    JSON.stringify(jump),
  );
  // Laid through the instance, as scene_tree lays it.
  const instanced = parseTextContent(
    await call('scene_animation', { op: 'read', scenePath: 'stage.tscn', playerNodePath: 'Pet/Anim' }),
  );
  assert.deepEqual(
    asArray(get(instanced, 'animations')).map((entry) => get(entry, 'animationName')),
    ['idle', 'jump'],
    JSON.stringify(instanced),
  );
  const noRun =
    textOf(
      await call('scene_animation', {
        op: 'read',
        scenePath: 'moves.tscn',
        playerNodePath: 'Anim',
        animationName: 'run',
      }),
    ) ?? '';
  assert.match(noRun, /Anim has no animation run\. It has: idle, jump\./, noRun);
  const notAPlayer =
    textOf(
      await call('scene_animation', { op: 'read', scenePath: 'moves.tscn', playerNodePath: 'Sprite' }),
    ) ?? '';
  assert.match(notAPlayer, /AnimationPlayer not found at: Sprite/, notAPlayer);
  const machine = parseTextContent(
    await call('scene_animation', { op: 'read_states', scenePath: 'moves.tscn', animTreePath: 'Tree' }),
  );
  assert.deepEqual(
    asArray(get(machine, 'states'))
      .filter((state) => get(state, 'animationName') !== undefined)
      .map((state) => `${text(get(state, 'stateName'))} plays ${text(get(state, 'animationName'))}`),
    ['idle plays idle', 'jump plays jump'],
    JSON.stringify(machine),
  );
  assert.deepEqual(
    get(machine, 'transitions'),
    [
      {
        from: 'idle',
        to: 'jump',
        transitionType: 'immediate',
        advanceMode: 'auto',
        advanceCondition: 'jumped',
      },
      {
        from: 'jump',
        to: 'idle',
        transitionType: 'immediate',
        advanceMode: 'enabled',
        advanceCondition: 'landed',
        conditionNote:
          'advanceMode is enabled, so landed never advances it: the engine checks a condition only on an auto transition, and travel() still takes this one. disconnect_states and connect_states again with the condition write it as auto',
      },
    ],
    JSON.stringify(machine),
  );
  assert.deepEqual(answerKeys(machine), ['readBy', 'states', 'transitions'], JSON.stringify(machine));
  const noMachine =
    textOf(
      await call('scene_animation', {
        op: 'read_states',
        scenePath: 'moves.tscn',
        animTreePath: 'Tree',
        stateMachinePath: 'ground',
      }),
    ) ?? '';
  assert.match(
    noMachine,
    /The root state machine has no state ground\. Its states are: idle, jump\./,
    noMachine,
  );
  assert.ok(!existsSync(join(project, 'init_ran.txt')), 'reading the animations ran the player script');

  // A resource kept inside a file, by the path a read answers a property holding one with.
  const kept = parseTextContent(
    await call('resource_edit', { op: 'read', resourcePath: 'res://moves.tscn::Animation_jump' }),
  );
  assert.equal(get(kept, 'resourceType'), 'Animation', JSON.stringify(kept));
  assert.equal(get(kept, 'resourcePath'), 'res://moves.tscn::Animation_jump', JSON.stringify(kept));
  assert.equal(get(kept, 'properties', 'length'), 0.5, JSON.stringify(kept));
  const transition = parseTextContent(
    await call('resource_edit', {
      op: 'read',
      resourcePath: 'moves.tscn::AnimationNodeStateMachineTransition_up',
    }),
  );
  assert.equal(get(transition, 'properties', 'advance_condition'), 'jumped', JSON.stringify(transition));
  // stage.tscn holds moves.tscn, whose ids are moves.tscn's own and not stage.tscn's.
  const elsewhere =
    textOf(await call('resource_edit', { op: 'read', resourcePath: 'res://stage.tscn::Animation_jump' })) ??
    '';
  assert.match(elsewhere, /res:\/\/stage\.tscn keeps no resource with the id Animation_jump/, elsewhere);
  const notAFile = textOf(await call('scene_tree', { scenePath: 'moves.tscn::Animation_jump' })) ?? '';
  assert.match(
    notAFile,
    /names the resource Animation_jump kept inside moves\.tscn, not a file\. resource_edit read reads one/,
    notAFile,
  );

  const missing = textOf(await call('scene_tree', { scenePath: 'res://nope.tscn' })) ?? '';
  assert.match(missing, /Scene not found: res:\/\/nope\.tscn/, missing);
  const misplaced = textOf(await call('scene_tree', { scenePath: 'res://scenes/moves.tscn' })) ?? '';
  assert.match(
    misplaced,
    /^Scene not found: res:\/\/scenes\/moves\.tscn\. The nearest \.tscn file is res:\/\/moves\.tscn\./,
    `a scene asked for in the wrong folder names where it is: ${misplaced}`,
  );
  const outside =
    textOf(await call('resource_edit', { op: 'read', resourcePath: '../elsewhere.tres' })) ?? '';
  assert.match(outside, /outside|inside the project/i, outside);
}

/**
 * The scripts of the headless write cases are not tool scripts, and the engine runs every script
 * as it loads a file, where the editor runs only tool scripts. So busy.gd's _init (modulate) and
 * the setter of its size (scale), and stats.gd's _init (resource_name) and the setter of its
 * max_hp (hp), would each be saved by a write that never asked for them. Each write is read back
 * from the file, line by line.
 */
const writeProjectFile =
  'config_version=5\n\n[application]\n\nconfig/name="Write"\n\n[autoload]\n\nScore="*res://score.gd"\n';

const scoreScript = 'extends Node\n\nvar total: int = 0\n';

// A class the tools make by its name. _init renames the node and sets speed, whose setter tints
// it, so putting speed back tints it again. And _ready names an autoload, which a script compiled
// before the autoloads start does not know.
const heroScript =
  'class_name Hero\nextends Node2D\n\n@export var speed: float = 100.0:\n\tset(value):\n\t\tspeed = value\n\t\tmodulate = Color(1, 1, value / 200.0)\n\n\n' +
  'func _init() -> void:\n\tname = "RenamedByInit"\n\tspeed = 120.0\n\n\nfunc _ready() -> void:\n\tScore.total += 1\n';

// level has a default, so what _init sets it to is put back rather than left out of the save.
const busyScript =
  'extends Node2D\n\n@export var size: int = 1:\n\tset(value):\n\t\tsize = value\n\t\tscale = Vector2(value, value)\n' +
  '@export var level: int = 1\n\n\nfunc _init() -> void:\n\tmodulate = Color(1, 0, 0)\n\tlevel = 9\n';

const statsReference = '[ext_resource type="Script" path="res://stats.gd" id="1_stats"]\n\n';

const statsScript =
  'class_name Stats\nextends Resource\n\n@export var max_hp: int = 10:\n\tset(value):\n\t\tmax_hp = value\n\t\thp = value\n' +
  '@export var hp: int = 10\n@export var tags: PackedStringArray = PackedStringArray()\n' +
  '@export var spot: Vector2 = Vector2.ZERO\n\n\n' +
  'func _init() -> void:\n\tresource_name = "made by _init"\n';

const holderScene =
  `[gd_scene format=3]\n\n${statsReference}[ext_resource type="Script" path="res://keeps.gd" id="2_keeps"]\n\n` +
  '[sub_resource type="Resource" id="Resource_stats"]\nscript = ExtResource("1_stats")\nmax_hp = 20\n\n' +
  '[node name="Holder" type="Node"]\nscript = ExtResource("2_keeps")\nstats = SubResource("Resource_stats")\n\n' +
  '[node name="Other" type="Node2D" parent="."]\n';

// The same scripted resource kept as a map's value and inside a nested array, which a binary
// save has to see as plainly as one held directly.
const keepsManyScript = 'extends Node\n\n@export var held: Dictionary = {}\n@export var listed: Array = []\n';

const keepsManyScenes: Record<string, string> = Object.fromEntries(
  (
    [
      ['mapped.tscn', 'held = {\n"a": SubResource("Resource_stats")\n}'],
      ['nested.tscn', 'listed = [[SubResource("Resource_stats")]]'],
    ] as const
  ).map(([file, kept]) => [
    file,
    `[gd_scene format=3]\n\n${statsReference}[ext_resource type="Script" path="res://keeps_many.gd" id="2_many"]\n\n` +
      '[sub_resource type="Resource" id="Resource_stats"]\nscript = ExtResource("1_stats")\nmax_hp = 20\n\n' +
      `[node name="Many" type="Node"]\nscript = ExtResource("2_many")\n${kept}\n`,
  ]),
);

const wiredScript =
  'extends Node2D\n\nsignal died(points: int)\n\n\nfunc take(amount: int) -> void:\n\tprint(amount)\n\n\n' +
  'func take_node(node: Node2D) -> void:\n\tprint(node)\n\n\nfunc scale_by(factor: float) -> void:\n\tprint(factor)\n\n\n' +
  'func keep(first: Variant, second: Variant) -> void:\n\tprint(first, second)\n';

// One connection with an argument bound and one with an argument unbound, which fit only once
// the bound one is added and the unbound one dropped.
const wiresScene =
  '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://wired.gd" id="1_wired"]\n\n' +
  '[node name="Wires" type="Node2D"]\n\n[node name="Emitter" type="Node2D" parent="."]\nscript = ExtResource("1_wired")\n\n' +
  '[node name="Taker" type="Node2D" parent="."]\nscript = ExtResource("1_wired")\n\n' +
  '[connection signal="visibility_changed" from="Emitter" to="Taker" method="take" binds= [5]]\n' +
  '[connection signal="child_entered_tree" from="Emitter" to="Taker" method="queue_free" unbinds=1]\n';

const mainWithAPlainNode =
  '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n\n[node name="Plain" type="Node2D" parent="."]\nposition = Vector2(7, 8)\n';

/**
 * What a section of a scene file sets, one line each, with resource ids left out since a save may
 * renumber them.
 */
function setsOf(fileOf: (file: string) => string): (file: string, head: string) => string[] {
  return (file, head) => {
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
}

// _ready moves Facing under a node it makes, which a write must not run: it is edited as saved.
const reparentingScript =
  'extends Node2D\n\n\nfunc _ready() -> void:\n\tvar holder := Node2D.new()\n\tholder.name = "Holder"\n\tadd_child(holder)\n' +
  '\tvar facing: Node = get_node("Facing")\n\tremove_child(facing)\n\tholder.add_child(facing)\n';

// A tool script runs in an editor too, so what it drops is what an editor's save would drop as well.
const notifiedScript =
  'extends Node2D\n\n\nfunc _notification(what: int) -> void:\n\tif what != NOTIFICATION_SCENE_INSTANTIATED:\n\t\treturn\n' +
  '\tvar holder := Node2D.new()\n\tholder.name = "Holder"\n\tadd_child(holder)\n\tvar facing: Node = get_node("Facing")\n\tremove_child(facing)\n\tholder.add_child(facing)\n';

// A script that is not a tool never runs in an editor, so a setter changing a value as the scene
// loads leaves what the file holds.
const setterScript = 'extends Node2D\n\n@export var speed: int = 1:\n\tset(value):\n\t\tspeed = value * 10\n';

// A tool runs in an editor and in a plain engine alike, and notes which one instanced it.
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

/**
 * A write edits the scene as saved: a script that is not a tool never runs, so one that moves a
 * child in _ready leaves it where the file has it. And a save never holds fewer nodes than the
 * file did, bar those the call removed, which is refused with the file as it was.
 */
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

/**
 * A script answering the instantiate never runs in an editor, so Facing is where the file has it
 * and a write under it lands there. The plain engine runs it and refuses, and an engine started as
 * the editor writes.
 */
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

/** A setter that is not a tool never runs in an editor, so the value the file holds is kept. */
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

/**
 * A scene whose scripts change nothing as it loads is written by the plain engine alone, so the
 * try on an editor's engine is for the scenes above and no others.
 */
export async function testASceneWhoseScriptsChangeNothingIsWrittenByOneEngine(): Promise<void> {
  await withASceneProject(
    'marking',
    { 'marking.gd': markingScript, 'marking.tscn': twoNodeScene('marking.gd') },
    async ({ written, fileOf }) => {
      await written('scene_node', { ...addEye, scenePath: 'marking.tscn' });
      assert.match(fileOf('marking.tscn'), /\[node name="Eye"/, fileOf('marking.tscn'));
      // The plain engine instances it more than once, and an editor's engine not at all.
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

/** A write to a scene's root keeps the nodes the scene adds under an instance nested in an instance. */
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
      // Marked editable, the same write keeps every node.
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

/**
 * A shader parameter its shader no longer declares is still in the file and on the material, so an
 * unset takes it off, and a set of it is still refused as a name the shader lacks.
 */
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

/**
 * A write to another node leaves a shader parameter its shader no longer declares in the file, as
 * the file held it, since the engine saves only the parameters a shader declares. An unset of it
 * still takes it out, and a later write does not bring it back.
 */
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

/** scene_node set, add, duplicate, get and scene_signal connect and list on a scene, with no editor. */
export async function testASceneNodeIsWrittenAndReadWithNoEditor(): Promise<void> {
  await withASceneProject(
    'node write',
    {
      // No default the engine can report, since it folds no constructor call, so a headless pack writes
      // it. The editor's runs a stand-in for the script holding no value for it, and writes none.
      'bag.gd': 'extends Node\n\n@export var items: PackedStringArray = PackedStringArray()\n',
      'busy.gd': busyScript,
      'busy.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://busy.gd" id="1_busy"]\n\n' +
        // A scale of its own, which the setter of size replaces on loading, so what an instance of it
        // is put back to is this file's value rather than the class's.
        '[node name="Busy" type="Node2D"]\nscale = Vector2(5, 5)\nscript = ExtResource("1_busy")\nsize = 2\n',
      'main.tscn':
        '[gd_scene format=3 uid="uid://dmainhw2x"]\n\n[ext_resource type="Script" path="res://busy.gd" id="1_busy"]\n' +
        '[ext_resource type="PackedScene" path="res://busy.tscn" id="2_inst"]\n' +
        '[ext_resource type="Script" path="res://bag.gd" id="3_bag"]\n\n[node name="Main" type="Node2D"]\n\n' +
        '[node name="Bag" type="Node" parent="."]\nscript = ExtResource("3_bag")\n\n' +
        '[node name="Busy" type="Node2D" parent="."]\nscript = ExtResource("1_busy")\nsize = 3\n\n' +
        '[node name="Plain" type="Node2D" parent="."]\nposition = Vector2(5, 6)\n\n' +
        '[node name="Inst" parent="." instance=ExtResource("2_inst")]\n\n' +
        // No script, so any pack saves it differently from this, the editor's too: anchors_preset is
        // not stored outside the anchors layout mode, which the file does not set.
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

      // The script after a property only it declares, and a unique name to read the node back by.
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

/**
 * A connection is written whether or not what the signal passes can reach the method, and the
 * answer says when it cannot.
 */
export async function testAConnectionIsWrittenAndJudgedAgainstItsMethodWithNoEditor(): Promise<void> {
  await withASceneProject(
    'connect judged against its method',
    { 'wired.gd': wiredScript, 'wires.tscn': wiresScene },
    async ({ call, written, fileOf }) => {
      const wire = async (signalName: string, methodName: string, flags?: number): Promise<unknown> =>
        await written('scene_signal', {
          op: 'connect',
          scenePath: 'wires.tscn',
          sourceNodePath: 'Emitter',
          signalName,
          targetNodePath: 'Taker',
          methodName,
          ...(flags === undefined ? {} : { flags }),
        });
      const fails = ', so every emission fails to call it.';
      for (const [signalName, methodName, flags, misfit] of [
        ['died', 'take', undefined, undefined],
        ['child_entered_tree', 'take_node', undefined, undefined],
        ['visibility_changed', 'take_node', 16, undefined],
        [
          'child_entered_tree',
          'take',
          undefined,
          `child_entered_tree passes argument 1 as Node, and take takes it as amount: int${fails}`,
        ],
        [
          'visibility_changed',
          'set_scale',
          undefined,
          `visibility_changed passes no arguments, and set_scale needs 1${fails} Connect it with binds holding 1 value, passed after the signal's own.`,
        ],
        [
          'child_entered_tree',
          'hide',
          undefined,
          `child_entered_tree passes 1 argument, and hide takes none${fails} Connect it with unbinds 1 to leave out the last argument the signal passes.`,
        ],
        [
          'child_entered_tree',
          'set_material',
          undefined,
          `child_entered_tree passes argument 1 as Node, and set_material takes it as material: Material${fails}`,
        ],
      ] as const) {
        const made = await wire(signalName, methodName, flags);
        assert.deepEqual(
          [get(made, 'methodFound'), get(made, 'argumentsFit'), get(made, 'misfit')],
          [true, misfit === undefined, misfit],
          `${signalName} to ${methodName}: ${JSON.stringify(made)}`,
        );
        assert.ok(
          fileOf('wires.tscn').includes(
            `[connection signal="${signalName}" from="Emitter" to="Taker" method="${methodName}"`,
          ),
          `and the connection is written all the same:\n${fileOf('wires.tscn')}`,
        );
      }
      // A bound argument the method has no room for is not one unbinding drops, so no unbinds is offered.
      const overBound = await written('scene_signal', {
        op: 'connect',
        scenePath: 'wires.tscn',
        sourceNodePath: 'Emitter',
        signalName: 'visibility_changed',
        targetNodePath: 'Taker',
        methodName: 'hide',
        binds: [1],
      });
      assert.equal(
        get(overBound, 'misfit'),
        `visibility_changed passes no arguments and the connection binds 1, so hide is called with 1 argument, and takes none${fails}`,
        JSON.stringify(overBound),
      );
      // A script's own method can be given room for the bound value, which unbinding would put in
      // place of the signal's last argument.
      const boundOver = await written('scene_signal', {
        op: 'connect',
        scenePath: 'wires.tscn',
        sourceNodePath: 'Emitter',
        signalName: 'died',
        targetNodePath: 'Taker',
        methodName: 'scale_by',
        binds: ['gold'],
      });
      assert.equal(
        get(boundOver, 'misfit'),
        `died passes 1 argument and the connection binds 1, so scale_by is called with 2 arguments, and takes at most 1${fails} Connect it with unbinds 1 to leave out the last argument the signal passes, or give scale_by 1 more parameter.`,
        JSON.stringify(boundOver),
      );
      await written('scene_signal', {
        op: 'disconnect',
        scenePath: 'wires.tscn',
        sourceNodePath: 'Emitter',
        signalName: 'died',
        targetNodePath: 'Taker',
        methodName: 'scale_by',
      });
      // binds replaces what the connection binds, so the remedy counts the bound value already there.
      const boundShort = await written('scene_signal', {
        op: 'connect',
        scenePath: 'wires.tscn',
        sourceNodePath: 'Emitter',
        signalName: 'tree_entered',
        targetNodePath: 'Taker',
        methodName: 'set_meta',
        binds: ['key'],
      });
      assert.equal(
        get(boundShort, 'misfit'),
        `tree_entered passes no arguments and the connection binds 1, so set_meta is called with 1 argument, and needs 2${fails} Connect it with binds holding 2 values, passed after the signal's own.`,
        JSON.stringify(boundShort),
      );
      const boundWrong = await written('scene_signal', {
        op: 'connect',
        scenePath: 'wires.tscn',
        sourceNodePath: 'Emitter',
        signalName: 'tree_entered',
        targetNodePath: 'Taker',
        methodName: 'take_node',
        binds: [1],
      });
      assert.equal(
        get(boundWrong, 'misfit'),
        `the connection binds argument 1 as int, and take_node takes it as node: Node2D${fails}`,
        JSON.stringify(boundWrong),
      );
      const unwritten = await wire('died', 'not_yet_written');
      assert.deepEqual(
        [get(unwritten, 'methodFound'), get(unwritten, 'argumentsFit'), get(unwritten, 'misfit')],
        [false, undefined, undefined],
        `a method not there is not judged: ${JSON.stringify(unwritten)}`,
      );
      const wires = parseTextContent(await call('scene_signal', { op: 'list', scenePath: 'wires.tscn' }));
      const listedFit = Object.fromEntries(
        asArray(get(wires, 'connections')).map((one) => [
          `${text(get(one, 'signalName'))} ${text(get(one, 'methodName'))}`,
          [get(one, 'methodFound'), get(one, 'misfit') ?? 'fits'],
        ]),
      );
      assert.deepEqual(
        [
          listedFit['visibility_changed take'],
          listedFit['child_entered_tree queue_free'],
          listedFit['child_entered_tree take'],
          listedFit['died not_yet_written'],
        ],
        [
          [true, 'fits'],
          [true, 'fits'],
          [true, `child_entered_tree passes argument 1 as Node, and take takes it as amount: int${fails}`],
          [false, 'fits'],
        ],
        `a list judges a bound and an unbound argument as the call meets them: ${JSON.stringify(wires)}`,
      );
      const carried = Object.fromEntries(
        asArray(get(wires, 'connections')).map((one) => [
          `${text(get(one, 'signalName'))} ${text(get(one, 'methodName'))}`,
          [get(one, 'binds'), get(one, 'unbinds')],
        ]),
      );
      assert.deepEqual(
        [carried['visibility_changed take'], carried['child_entered_tree queue_free'], carried['died take']],
        [
          [[5], undefined],
          [undefined, 1],
          [undefined, undefined],
        ],
        `and says what each binds and unbinds: ${JSON.stringify(wires)}`,
      );
    },
  );
}

/**
 * A connection carrying binds is found again by its ends, and keeps them: the engine's own
 * is_connected found it, so it was taken out and a bare one put in its place.
 */
export async function testAReconnectKeepsBindsAndFlagsWithNoEditor(): Promise<void> {
  await withASceneProject(
    'reconnect',
    { 'wired.gd': wiredScript, 'wires.tscn': wiresScene },
    async ({ call, written, fileOf, project }) => {
      const fails = ', so every emission fails to call it.';
      const lineOf = (signalName: string, methodName: string): string =>
        fileOf('wires.tscn')
          .split('\n')
          .find((line) =>
            line.startsWith(
              `[connection signal="${signalName}" from="Emitter" to="Taker" method="${methodName}"`,
            ),
          ) ?? '';
      const rewire = async (
        signalName: string,
        methodName: string,
        more: Record<string, unknown>,
      ): Promise<unknown> =>
        await written('scene_signal', {
          op: 'connect',
          scenePath: 'wires.tscn',
          sourceNodePath: 'Emitter',
          signalName,
          targetNodePath: 'Taker',
          methodName,
          ...more,
        });
      const rewired = await rewire('visibility_changed', 'take', { flags: 4 });
      assert.deepEqual(
        [
          get(rewired, 'alreadyConnected'),
          get(rewired, 'flagsBefore'),
          get(rewired, 'binds'),
          get(rewired, 'bindsBefore'),
          get(rewired, 'argumentsFit'),
        ],
        [true, ['persist'], [5], undefined, true],
        `a reconnect keeps the binds: ${JSON.stringify(rewired)}`,
      );
      assert.equal(
        lineOf('visibility_changed', 'take'),
        '[connection signal="visibility_changed" from="Emitter" to="Taker" method="take" flags=6 binds= [5]]',
      );
      const bare = await rewire('visibility_changed', 'take', { binds: [] });
      assert.deepEqual(
        [get(bare, 'binds'), get(bare, 'bindsBefore'), get(bare, 'argumentsFit'), get(bare, 'flagNames')],
        [undefined, [5], false, ['persist', 'one_shot']],
        `binds [] takes them off, the method then misses its argument, and the flags stay: ${JSON.stringify(bare)}`,
      );
      assert.equal(get(bare, 'flagsBefore'), undefined, JSON.stringify(bare));
      assert.equal(
        lineOf('visibility_changed', 'take'),
        '[connection signal="visibility_changed" from="Emitter" to="Taker" method="take" flags=6]',
      );
      const placed = await rewire('visibility_changed', 'take', { binds: [{ _type: 'int', value: '7' }] });
      assert.deepEqual(
        [get(placed, 'binds'), get(placed, 'bindsBefore'), get(placed, 'argumentsFit')],
        [[7], [], true],
        `binds are read as a read answers them: ${JSON.stringify(placed)}`,
      );
      assert.equal(
        lineOf('visibility_changed', 'take'),
        '[connection signal="visibility_changed" from="Emitter" to="Taker" method="take" flags=6 binds= [7]]',
      );
      const unbound = await rewire('child_entered_tree', 'queue_free', { unbinds: 0 });
      assert.deepEqual(
        [get(unbound, 'unbinds'), get(unbound, 'unbindsBefore'), get(unbound, 'misfit')],
        [
          undefined,
          1,
          `child_entered_tree passes 1 argument, and queue_free takes none${fails} Connect it with unbinds 1 to leave out the last argument the signal passes.`,
        ],
        JSON.stringify(unbound),
      );
      const rebound = await rewire('child_entered_tree', 'queue_free', { unbinds: 1, binds: [3] });
      assert.deepEqual(
        [
          get(rebound, 'unbinds'),
          get(rebound, 'binds'),
          get(rebound, 'unbindsBefore'),
          get(rebound, 'misfit'),
        ],
        [
          1,
          [3],
          0,
          `child_entered_tree passes 1 argument and the connection unbinds 1 and binds 1, so queue_free is called with 1 argument, and takes none${fails}`,
        ],
        JSON.stringify(rebound),
      );
      assert.equal(
        lineOf('child_entered_tree', 'queue_free'),
        '[connection signal="child_entered_tree" from="Emitter" to="Taker" method="queue_free" unbinds=1 binds= [3]]',
      );
      // A number lands as the parameter it reaches declares it, since JSON cannot tell 2 from 2.0.
      const scaled = await rewire('visibility_changed', 'scale_by', { binds: [2] });
      assert.deepEqual(
        [get(scaled, 'binds'), get(scaled, 'argumentsFit')],
        [[{ _type: 'float', value: 2 }], true],
        JSON.stringify(scaled),
      );
      assert.equal(
        lineOf('visibility_changed', 'scale_by'),
        '[connection signal="visibility_changed" from="Emitter" to="Taker" method="scale_by" binds= [2.0]]',
      );
      // A parameter that declares no type takes a bare whole number as an int and a tagged one as the
      // float the tag names, which is how a read of the binds answers it.
      const untyped = await rewire('renamed', 'keep', { binds: [{ _type: 'float', value: 2 }, 3] });
      assert.deepEqual(
        [get(untyped, 'binds'), get(untyped, 'argumentsFit')],
        [[{ _type: 'float', value: 2 }, 3], true],
        JSON.stringify(untyped),
      );
      assert.equal(
        lineOf('renamed', 'keep'),
        '[connection signal="renamed" from="Emitter" to="Taker" method="keep" binds= [2.0, 3]]',
      );
      // Where a bind lands moves with what the signal passes: unbinds drops the node child_entered_tree
      // passes, so the bind reaches factor, and the source an append adds pushes it past the end.
      const dropped = await rewire('child_entered_tree', 'scale_by', { unbinds: 1, binds: [2] });
      assert.equal(get(dropped, 'argumentsFit'), true, JSON.stringify(dropped));
      assert.equal(
        lineOf('child_entered_tree', 'scale_by'),
        '[connection signal="child_entered_tree" from="Emitter" to="Taker" method="scale_by" unbinds=1 binds= [2.0]]',
      );
      await rewire('tree_exited', 'scale_by', { flags: 16, binds: [2] });
      assert.equal(
        lineOf('tree_exited', 'scale_by'),
        '[connection signal="tree_exited" from="Emitter" to="Taker" method="scale_by" flags=18 binds= [2]]',
      );
      // The engine puts the source after what unbinds leaves, so unbinding the node child_entered_tree
      // passes leaves take_node the emitter.
      const sourced = await rewire('child_entered_tree', 'take_node', { flags: 16, unbinds: 1 });
      assert.deepEqual(
        [get(sourced, 'argumentsFit'), get(sourced, 'misfit')],
        [true, undefined],
        JSON.stringify(sourced),
      );
      const overfull = await rewire('visibility_changed', 'take_node', { flags: 16, binds: [3] });
      assert.equal(
        get(overfull, 'misfit'),
        `visibility_changed passes no arguments and the connection appends its source and binds 1, so take_node is called with 2 arguments, and takes at most 1${fails} Give take_node 1 more parameter.`,
        JSON.stringify(overfull),
      );
      const sourceWrong = await rewire('ready', 'take', { flags: 16 });
      assert.equal(
        get(sourceWrong, 'misfit'),
        `the connection appends its source, argument 1, as Node2D, and take takes it as amount: int${fails}`,
        JSON.stringify(sourceWrong),
      );
      // A number past 2^53 stays the float JSON carried, since no int holds it as written.
      await rewire('died', 'take', { binds: [1e20] });
      assert.equal(
        lineOf('died', 'take'),
        '[connection signal="died" from="Emitter" to="Taker" method="take" binds= [1e+20]]',
      );
      const wiresBefore = fileOf('wires.tscn');
      for (const [more, refusal] of [
        [
          { flags: 64 },
          /^flags 64 holds bits no flag a scene connects with has: they are deferred 1, persist 2, one_shot 4, reference_counted 8, append_source_object 16, added together\./,
        ],
        [{ flags: 32 }, /^flags 32 holds bits no flag a scene connects with has/],
        [{ binds: 'x' }, /^scene_signal takes binds as array, not a string\.$/],
        [{ unbinds: 1.5 }, /^scene_signal takes unbinds as /],
        [{ unbinds: -1 }, /^scene_signal takes unbinds of 0 or more, not -1\.$/],
      ] as const) {
        const said =
          textOf(
            await call('scene_signal', {
              op: 'connect',
              scenePath: 'wires.tscn',
              sourceNodePath: 'Emitter',
              signalName: 'died',
              targetNodePath: 'Taker',
              methodName: 'take',
              ...more,
            }),
          ) ?? '';
        assert.match(said, refusal, `${JSON.stringify(more)}: ${said}`);
      }
      assert.equal(fileOf('wires.tscn'), wiresBefore, 'and nothing is written for any of them');
      // A reconnect giving neither keeps both.
      const kept = await rewire('child_entered_tree', 'queue_free', { flags: 1 });
      assert.deepEqual(
        [get(kept, 'unbinds'), get(kept, 'binds'), get(kept, 'unbindsBefore'), get(kept, 'bindsBefore')],
        [1, [3], undefined, undefined],
        JSON.stringify(kept),
      );
      const cut = await written('scene_signal', {
        op: 'disconnect',
        scenePath: 'wires.tscn',
        sourceNodePath: 'Emitter',
        signalName: 'child_entered_tree',
        targetNodePath: 'Taker',
        methodName: 'queue_free',
      });
      assert.deepEqual(
        [get(cut, 'removed'), get(cut, 'binds'), get(cut, 'unbinds')],
        [true, [3], 1],
        `a disconnect says what went: ${JSON.stringify(cut)}`,
      );
      assert.equal(lineOf('child_entered_tree', 'queue_free'), '', fileOf('wires.tscn'));
      assert.notEqual(
        lineOf('visibility_changed', 'take'),
        '',
        `and nothing else went: ${fileOf('wires.tscn')}`,
      );
      // A bit Object.ConnectFlags does not name, in a file written elsewhere, is said as its number.
      writeFileSync(
        join(project, 'odd.tscn'),
        '[gd_scene format=3]\n\n[node name="Odd" type="Node2D"]\n\n' +
          '[connection signal="visibility_changed" from="." to="." method="queue_free" flags=1026]\n',
      );
      const odd = asArray(
        get(
          parseTextContent(await call('scene_signal', { op: 'list', scenePath: 'odd.tscn' })),
          'connections',
        ),
      );
      assert.deepEqual(
        odd.map((one) => get(one, 'flagNames')),
        [['persist', '1024']],
        JSON.stringify(odd),
      );
      // A connection an instanced scene makes inside itself carries the engine's inherited flag.
      writeFileSync(
        join(project, 'nest.tscn'),
        '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://wires.tscn" id="1_wires"]\n\n' +
          '[node name="Nest" type="Node2D"]\n\n[node name="Wires" parent="." instance=ExtResource("1_wires")]\n',
      );
      const nested = asArray(
        get(
          parseTextContent(await call('scene_signal', { op: 'list', scenePath: 'nest.tscn' })),
          'connections',
        ),
      ).find((one) => get(one, 'methodName') === 'take' && get(one, 'signalName') === 'visibility_changed');
      assert.deepEqual(
        [get(nested, 'flagNames'), get(nested, 'editable'), get(nested, 'binds')],
        [['persist', 'one_shot', 'inherited'], false, [7]],
        JSON.stringify(nested),
      );
    },
  );
}

/**
 * A connection an instanced scene makes on its own root sits on a node the scene holding it owns,
 * so the ends alone read it as editable there. Seen from an instance and from a scene inheriting
 * it, beside a connection the holding scene makes itself.
 */
export async function testAConnectionMadeByAnInstancedSceneIsNotEditableWhereItIsInstanced(): Promise<void> {
  await withASceneProject('instanced connection', {}, async ({ call, fileOf, project }) => {
    writeFileSync(
      join(project, 'ring.tscn'),
      '[gd_scene format=3]\n\n[node name="Ring" type="Node2D"]\n\n' +
        '[connection signal="visibility_changed" from="." to="." method="queue_free"]\n',
    );
    writeFileSync(
      join(project, 'rings.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://ring.tscn" id="1_ring"]\n\n' +
        '[node name="Rings" type="Node2D"]\n\n[node name="Ring" parent="." instance=ExtResource("1_ring")]\n\n' +
        '[connection signal="visibility_changed" from="Ring" to="." method="hide"]\n',
    );
    writeFileSync(
      join(project, 'big_ring.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://ring.tscn" id="1_ring"]\n\n' +
        '[node name="BigRing" instance=ExtResource("1_ring")]\n',
    );
    const ringed = (listed: Parameters<typeof parseTextContent>[0]): unknown[] =>
      asArray(get(parseTextContent(listed), 'connections')).map((one) => [
        get(one, 'sourceNodePath'),
        get(one, 'methodName'),
        get(one, 'editable'),
        get(one, 'madeIn'),
      ]);
    assert.deepEqual(ringed(await call('scene_signal', { op: 'list', scenePath: 'rings.tscn' })), [
      ['Ring', 'queue_free', false, 'res://ring.tscn'],
      ['Ring', 'hide', true, undefined],
    ]);
    assert.deepEqual(ringed(await call('scene_signal', { op: 'list', scenePath: 'big_ring.tscn' })), [
      ['.', 'queue_free', false, 'res://ring.tscn'],
    ]);
    const ringBefore = fileOf('ring.tscn');
    assert.equal(
      textOf(
        await call('scene_signal', {
          op: 'disconnect',
          scenePath: 'rings.tscn',
          sourceNodePath: 'Ring',
          signalName: 'visibility_changed',
          targetNodePath: 'Ring',
          methodName: 'queue_free',
        }),
      ),
      'The connection from Ring.visibility_changed to Ring.queue_free is made by res://ring.tscn, and this scene saves nothing about it: disconnect it there, which changes every scene using it.',
    );
    assert.equal(fileOf('ring.tscn'), ringBefore, 'and the scene that makes it is left alone');
  });
}

/**
 * The engine makes a connection that binds or unbinds arguments only to a method its target has,
 * so a connect aimed elsewhere is refused. One a file holds already is loaded without and dropped
 * by a save, so a write puts it back, at its nodes' paths after a rename, until a disconnect takes
 * it out or a connect replaces it.
 */
export async function testAWriteKeepsConnectionsTheEngineCannotMakeWithNoEditor(): Promise<void> {
  await withASceneProject(
    'write keeps unmakeable connections',
    {
      'wired.gd': wiredScript,
      'wires.tscn': wiresScene,
      // Connections binding and unbinding arguments to a method the root lacks, which the engine
      // refuses to make as the scene loads, beside one it makes.
      'quits.tscn':
        '[gd_scene format=3]\n\n[node name="Menu" type="Control"]\n\n[node name="Quit" type="Button" parent="."]\n\n' +
        '[connection signal="pressed" from="Quit" to="." method="_on_quit" binds= [3]]\n' +
        '[connection signal="toggled" from="Quit" to="." method="_on_toggle" unbinds=1]\n' +
        '[connection signal="pressed" from="Quit" to="." method="queue_free"]\n',
    },
    async ({ call, written, fileOf }) => {
      assert.equal(
        textOf(
          await call('scene_signal', {
            op: 'connect',
            scenePath: 'wires.tscn',
            sourceNodePath: 'Emitter',
            signalName: 'died',
            targetNodePath: 'Taker',
            methodName: 'not_there',
            binds: [1],
          }),
        ),
        "Taker has no method not_there, and the engine connects a signal that binds or unbinds arguments only to a method its target has, so the scene would load without the connection. Add the method to the target's script first, or connect without binds and unbinds.",
      );
      const connectionsOf = (file: string): string[] =>
        fileOf(file)
          .split('\n')
          .filter((line) => line.startsWith('[connection'))
          .toSorted();
      const unmadeBefore = connectionsOf('quits.tscn');
      const relabelled = await written('scene_node', {
        op: 'set',
        scenePath: 'quits.tscn',
        nodePath: 'Quit',
        properties: { text: 'Quit' },
      });
      assert.equal(
        get(relabelled, 'unmadeConnections'),
        "res://quits.tscn holds connections the engine cannot make as it loads the scene, Quit.pressed to Menu._on_quit with binds [3]; Quit.toggled to Menu._on_toggle with unbinds 1, since Menu has no method _on_quit, Menu has no method _on_toggle. This write kept them as the file held them, and they do nothing until the method exists. The engine connects a signal that binds or unbinds arguments only to a method its target has: add the method to the target's script, or scene_signal disconnect takes the connection out.",
        JSON.stringify(relabelled),
      );
      assert.deepEqual(connectionsOf('quits.tscn'), unmadeBefore, fileOf('quits.tscn'));
      assert.match(fileOf('quits.tscn'), /text = "Quit"/, 'and the set was written');
      await written('scene_node', {
        op: 'set',
        scenePath: 'quits.tscn',
        nodePath: 'Quit',
        properties: { name: 'Exit' },
      });
      assert.deepEqual(
        connectionsOf('quits.tscn'),
        [
          '[connection signal="pressed" from="Exit" to="." method="_on_quit" binds= [3]]',
          '[connection signal="pressed" from="Exit" to="." method="queue_free"]',
          '[connection signal="toggled" from="Exit" to="." method="_on_toggle" unbinds=1]',
        ],
        fileOf('quits.tscn'),
      );
      const taken = await written('scene_signal', {
        op: 'disconnect',
        scenePath: 'quits.tscn',
        sourceNodePath: 'Exit',
        signalName: 'pressed',
        targetNodePath: '.',
        methodName: '_on_quit',
      });
      assert.deepEqual([get(taken, 'removed'), get(taken, 'binds')], [true, [3]], JSON.stringify(taken));
      const replaced = await written('scene_signal', {
        op: 'connect',
        scenePath: 'quits.tscn',
        sourceNodePath: 'Exit',
        signalName: 'toggled',
        targetNodePath: '.',
        methodName: '_on_toggle',
        unbinds: 0,
      });
      assert.deepEqual(
        [get(replaced, 'methodFound'), get(replaced, 'unmadeConnections')],
        [false, undefined],
        JSON.stringify(replaced),
      );
      assert.deepEqual(
        connectionsOf('quits.tscn'),
        [
          '[connection signal="pressed" from="Exit" to="." method="queue_free"]',
          '[connection signal="toggled" from="Exit" to="." method="_on_toggle"]',
        ],
        fileOf('quits.tscn'),
      );
    },
  );
}

/** A scene made through a headless engine carries its script and a uid, and a class name makes the node. */
export async function testASceneIsCreatedWithAScriptOrAClassWithNoEditor(): Promise<void> {
  await withASceneProject(
    'scene create',
    {
      'project.godot': writeProjectFile,
      'score.gd': scoreScript,
      'hero.gd': heroScript,
      'busy.gd': busyScript,
    },
    async ({ written, fileOf }) => {
      const sets = setsOf(fileOf);
      const scripted = await written('scene_create', {
        op: 'create',
        scenePath: 'made.tscn',
        rootNodeType: 'Node2D',
        script: 'busy.gd',
      });
      assert.equal(
        get(scripted, 'script'),
        'res://busy.gd',
        `the answer names the script: ${JSON.stringify(scripted)}`,
      );
      assert.deepEqual(sets('made.tscn', '[node name="Node2D"'), ['script = ExtResource']);
      assert.match(
        fileOf('made.tscn'),
        /^\[gd_scene format=3 uid="uid:\/\/[a-y0-8]+"\]/,
        'a new scene gets a uid',
      );

      // A node class a script declares, made with that script. What _init did is not saved, its
      // rename included, and the setter putting speed back runs again, so modulate is put back after.
      const hero = await written('scene_create', {
        op: 'create',
        scenePath: 'hero.tscn',
        rootNodeType: 'Hero',
      });
      // Named as a read names the node, since the file holds a Node2D carrying the script and no Hero
      // node.
      assert.deepEqual(
        [get(hero, 'rootNodeType'), get(hero, 'scriptClass'), get(hero, 'rootNodeName')],
        ['Node2D', 'Hero', 'Hero'],
        JSON.stringify(hero),
      );
      assert.deepEqual(sets('hero.tscn', '[node name="Hero" type="Node2D"'), ['script = ExtResource']);
      assert.match(
        fileOf('hero.tscn'),
        /\[ext_resource type="Script" uid="uid:\/\/[a-y0-8]+" path="res:\/\/hero\.gd"/,
        'and names the script by the uid the import gave it',
      );
    },
  );
}

/**
 * A node of a class a script declares is added as the engine class carrying that script, and a
 * name already taken is answered with the free one.
 */
export async function testANodeIsAddedByClassNameWithNoEditor(): Promise<void> {
  await withASceneProject(
    'node add by class',
    {
      'project.godot': writeProjectFile,
      'score.gd': scoreScript,
      'hero.gd': heroScript,
      'made.tscn': '[gd_scene format=3]\n\n[node name="Node2D" type="Node2D"]\n',
    },
    async ({ call, written, fileOf }) => {
      const sets = setsOf(fileOf);
      const boss = await written('scene_node', {
        op: 'add',
        scenePath: 'made.tscn',
        nodeName: 'Boss',
        nodeType: 'Hero',
      });
      assert.deepEqual(sets('made.tscn', '[node name="Boss" type="Node2D"'), ['script = ExtResource']);
      const bossRead = parseTextContent(
        await call('scene_node', { op: 'get', scenePath: 'made.tscn', nodePath: 'Boss' }),
      );
      assert.deepEqual(
        [get(bossRead, 'nodeType'), get(bossRead, 'scriptClass')],
        ['Node2D', 'Hero'],
        `a read names the engine class and the class the script declares: ${JSON.stringify(bossRead)}`,
      );
      assert.deepEqual(
        [get(boss, 'nodeType'), get(boss, 'scriptClass')],
        [get(bossRead, 'nodeType'), get(bossRead, 'scriptClass')],
        `the add names the node as the read does: ${JSON.stringify(boss)}`,
      );
      // The root by its name: its path is ".", and ". already has a child" read as a typo.
      assert.equal(
        textOf(
          await call('scene_node', { op: 'add', scenePath: 'made.tscn', nodeName: 'Boss', nodeType: 'Node' }),
        ),
        'The root, Node2D, already has a child named Boss. Boss2 is free there.',
      );
      // The name offered is free, past a numbered one already taken, and a numbered name counts on.
      await written('scene_node', { op: 'add', scenePath: 'made.tscn', nodeName: 'Boss2', nodeType: 'Node' });
      for (const [inUse, free] of [
        ['Boss', 'Boss3'],
        ['Boss2', 'Boss3'],
      ] as const) {
        assert.equal(
          textOf(
            await call('scene_node', {
              op: 'add',
              scenePath: 'made.tscn',
              nodeName: inUse,
              nodeType: 'Node',
            }),
          ),
          `The root, Node2D, already has a child named ${inUse}. ${free} is free there.`,
        );
      }
      await written('scene_node', { op: 'delete', scenePath: 'made.tscn', nodePath: 'Boss2' });
      // A scene that is not there is refused before anything loads it, so no engine error and
      // backtrace lie beneath the refusal, and the nearest scenes are offered.
      const orc = await call('scene_node', {
        op: 'add',
        scenePath: 'made.tscn',
        nodeName: 'Orc',
        instancePath: 'res://mad.tscn',
      });
      assert.equal(
        textOf(orc),
        'No scene at res://mad.tscn to instance. The nearest .tscn file is res://made.tscn.',
      );
      assert.equal(asArray(get(orc, 'result', 'content')).length, 1, JSON.stringify(orc));
    },
  );
}

/**
 * Writes made one on another, each loading the file the write before it saved. The other cases
 * start from files written by hand, so this is the one where a save meets a headless engine's own
 * output: the uid, the root's script and each earlier write stay, and what _init sets stays out.
 */
export async function testAWriteOnASceneAWriteSavedKeepsWhatItHeldWithNoEditor(): Promise<void> {
  await withASceneProject(
    'chained writes',
    {
      'project.godot': writeProjectFile,
      'score.gd': scoreScript,
      'hero.gd': heroScript,
      'busy.gd': busyScript,
    },
    async ({ written, fileOf }) => {
      const sets = setsOf(fileOf);
      await written('scene_create', {
        op: 'create',
        scenePath: 'chain.tscn',
        rootNodeType: 'Node2D',
        script: 'busy.gd',
      });
      const uid = /^\[gd_scene format=3 uid="(uid:\/\/[a-y0-8]+)"\]/.exec(fileOf('chain.tscn'))?.[1];
      assert.ok(uid !== undefined, `the create gives a uid:\n${fileOf('chain.tscn')}`);
      await written('scene_node', { op: 'add', scenePath: 'chain.tscn', nodeName: 'Boss', nodeType: 'Hero' });
      await written('scene_node', {
        op: 'set',
        scenePath: 'chain.tscn',
        nodePath: 'Boss',
        properties: { position: [3, 4] },
      });
      await written('scene_signal', {
        op: 'connect',
        scenePath: 'chain.tscn',
        sourceNodePath: 'Boss',
        signalName: 'visibility_changed',
        targetNodePath: '.',
        methodName: 'queue_free',
      });
      const file = fileOf('chain.tscn');
      assert.ok(
        file.startsWith(`[gd_scene format=3 uid="${uid}"]`),
        `every later save keeps the uid:\n${file}`,
      );
      assert.deepEqual(
        sets('chain.tscn', '[node name="Node2D"'),
        ['script = ExtResource'],
        `the root keeps its script, and what its _init sets is still left out:\n${file}`,
      );
      assert.deepEqual(
        sets('chain.tscn', '[node name="Boss" type="Node2D"').toSorted(),
        ['position = Vector2(3, 4)', 'script = ExtResource'],
        `the added node keeps its script through the set, and the set through the connect:\n${file}`,
      );
      assert.match(
        file,
        /\[connection signal="visibility_changed" from="Boss" to="\." method="queue_free"\]/,
        `the connection is saved:\n${file}`,
      );
    },
  );
}

/**
 * A scene_create that cannot be done says why before anything loads, and writes nothing. A path
 * with a folder in it makes the folder.
 */
export async function testASceneCreateThatCannotBeDoneIsRefusedWithNoEditor(): Promise<void> {
  await withASceneProject(
    'refused scene create',
    {
      'project.godot': writeProjectFile,
      'score.gd': scoreScript,
      'hero.gd': heroScript,
      'busy.gd': busyScript,
      'hero.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://hero.gd" id="1_hero"]\n\n[node name="Hero" type="Node2D"]\nscript = ExtResource("1_hero")\n',
    },
    async ({ call, written, project }) => {
      assert.equal(
        textOf(await call('scene_create', { op: 'create', scenePath: 'typo.tscn', rootNodeType: 'Node2DD' })),
        "rootNodeType must be a node class or a class_name in the project's class list, and Node2DD is neither. The nearest are Node2D, Node, Node3D.",
      );
      const heroKept = readFileSync(join(project, 'hero.tscn'), 'utf8');
      assert.equal(
        textOf(await call('scene_create', { op: 'create', scenePath: 'hero.tscn', rootNodeType: 'Node3D' })),
        'res://hero.tscn already exists, and scene_create op=create would replace everything in it. Edit it with scene_node (op=change_type changes its root class), or create the scene under another path.',
      );
      assert.equal(readFileSync(join(project, 'hero.tscn'), 'utf8'), heroKept, 'the scene is left as it was');
      // Offered from the classes the editor's Create Node dialog lists, which holds none of the
      // editor's own nodes: Resource was offered EditorResourcePreview and EditorResourcePicker.
      const resourceRoot =
        textOf(
          await call('scene_create', { op: 'create', scenePath: 'resource.tscn', rootNodeType: 'Resource' }),
        ) ?? '';
      assert.match(
        resourceRoot,
        /^rootNodeType must be a node class, and Resource is not one\. The nearest (is|are) [^.]*\bResourcePreloader\b[^.]*\.$/,
        resourceRoot,
      );
      assert.doesNotMatch(resourceRoot, /Editor/, resourceRoot);
      // A script that is not there is refused as one, with no engine load errors beneath it.
      const scriptless = await call('scene_create', {
        op: 'create',
        scenePath: 'scripted.tscn',
        rootNodeType: 'Node2D',
        script: 'res://mad.gd',
      });
      assert.match(
        textOf(scriptless) ?? '',
        /^No script at res:\/\/mad\.gd\. .* script_edit create writes a new one there first\.$/,
        JSON.stringify(scriptless),
      );
      assert.equal(asArray(get(scriptless, 'result', 'content')).length, 1, JSON.stringify(scriptless));
      // A resource given an extension the engine cannot save it as is told the ones it can, before
      // anything is written: an Image at a .png path failed with no more than "File unrecognized".
      const picture =
        textOf(
          await call('resource_edit', { op: 'create', resourcePath: 'picture.png', resourceType: 'Image' }),
        ) ?? '';
      assert.match(
        picture,
        /^The engine saves an Image as (\.\w+, )*\.tres(, \.\w+)*, not \.png\. Give resourcePath one of those\.$/,
        picture,
      );
      assert.ok(!existsSync(join(project, 'picture.png')), 'and nothing is written');
      // A folder the path names is made, and said to be.
      const mapped = await written('scene_create', {
        op: 'create',
        scenePath: 'maps/one.tscn',
        rootNodeType: 'Node2D',
      });
      assert.equal(get(mapped, 'madeFolder'), 'res://maps', JSON.stringify(mapped));
      assert.ok(existsSync(join(project, 'maps', 'one.tscn')));
      const beside = await written('scene_create', {
        op: 'create',
        scenePath: 'maps/two.tscn',
        rootNodeType: 'Node2D',
      });
      assert.equal(get(beside, 'madeFolder'), undefined, JSON.stringify(beside));
      const clash =
        textOf(
          await call('scene_create', {
            op: 'create',
            scenePath: 'clash.tscn',
            rootNodeType: 'Hero',
            script: 'res://busy.gd',
          }),
        ) ?? '';
      assert.match(
        clash,
        /^rootNodeType Hero is the class res:\/\/hero\.gd declares, and script names res:\/\/busy\.gd/,
        clash,
      );

      // A read loads the scene's scripts, so it waits for the autoloads as a write does.
      const tree = parseTextContent(
        await call('scene_tree', { scenePath: 'hero.tscn', includeProperties: true }),
      );
      assert.equal(get(tree, 'tree', 'name'), 'Hero', JSON.stringify(tree));
      assert.doesNotMatch(JSON.stringify(tree), /Identifier not found/, JSON.stringify(tree));
    },
  );
}

/** A move keeps the node owned by the scene without the engine warning that it was not. */
export async function testAMovedNodeStaysOwnedByItsSceneWithNoEditor(): Promise<void> {
  await withASceneProject(
    'node move write',
    {
      'made.tscn':
        '[gd_scene format=3]\n\n[node name="Node2D" type="Node2D"]\n\n[node name="Boss" type="Node2D" parent="."]\n',
    },
    async ({ call, written, fileOf }) => {
      await written('scene_node', {
        op: 'add',
        scenePath: 'made.tscn',
        nodeName: 'Holder',
        nodeType: 'Node2D',
      });
      const into = await written('scene_node', {
        op: 'reparent',
        scenePath: 'made.tscn',
        nodePath: 'Boss',
        newParentPath: 'Holder',
      });
      assert.equal(get(into, 'newNodePath'), 'Holder/Boss', JSON.stringify(into));
      assert.doesNotMatch(JSON.stringify(into), /inconsistent/, JSON.stringify(into));
      assert.match(
        fileOf('made.tscn'),
        /\[node name="Boss" type="Node2D" parent="Holder"/,
        fileOf('made.tscn'),
      );

      const rootless =
        textOf(await call('scene_node', { op: 'delete', scenePath: 'made.tscn', nodePath: '.' })) ?? '';
      assert.match(
        rootless,
        /^The root cannot be deleted, since a scene has exactly one\. Delete the nodes under it/,
        rootless,
      );
    },
  );
}

/**
 * A resource is made and changed through its script's class_name, and a class declared after the
 * import is put in the class cache before the write that names it. The scripts keep their own
 * defaults out of the save.
 */
export async function testAScriptedResourceIsWrittenByClassNameWithNoEditor(): Promise<void> {
  await withASceneProject(
    'write by class name',
    {
      'stats.gd': statsScript,
      'stats.tres': `[gd_resource type="Resource" format=3 uid="uid://cstatshw4"]\n\n${statsReference}[resource]\nscript = ExtResource("1_stats")\nmax_hp = 20\n`,
      'pack.gd': 'extends Resource\n\n@export var inner: Resource\n@export var label: String = ""\n',
      'pack.tres':
        `[gd_resource type="Resource" format=3]\n\n${statsReference}[ext_resource type="Script" path="res://pack.gd" id="2_pack"]\n\n` +
        '[sub_resource type="Resource" id="Resource_inner"]\nscript = ExtResource("1_stats")\nmax_hp = 20\n\n' +
        '[resource]\nscript = ExtResource("2_pack")\ninner = SubResource("Resource_inner")\n',
      'made.tscn': '[gd_scene format=3]\n\n[node name="Node2D" type="Node2D"]\n',
      'main.tscn': '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n',
    },
    async ({ call, written, fileOf, project }) => {
      const sets = setsOf(fileOf);
      await written('resource_edit', {
        op: 'create',
        resourcePath: 'made.tres',
        resourceType: 'Resource',
        script: 'res://stats.gd',
        properties: { max_hp: 30 },
      });
      // tags has no default the engine reports, so a headless save writes it, and is left out as the
      // editor's stand-in for the script leaves it out.
      assert.deepEqual(sets('made.tres', '[resource]'), ['script = ExtResource', 'max_hp = 30']);
      const modified = await written('resource_edit', {
        op: 'modify',
        resourcePath: 'stats.tres',
        properties: { max_hp: 40 },
      });
      assert.deepEqual(
        get(modified, 'properties'),
        { max_hp: 40 },
        `a modify says what it wrote: ${JSON.stringify(modified)}`,
      );
      assert.deepEqual(sets('stats.tres', '[resource]'), ['script = ExtResource', 'max_hp = 40']);
      // Made by its class_name, as the editor's create dialog offers it.
      const made = await written('resource_edit', {
        op: 'create',
        resourcePath: 'named.tres',
        resourceType: 'Stats',
        properties: { max_hp: 50 },
      });
      assert.deepEqual(
        [get(made, 'resourceType'), get(made, 'scriptClass')],
        ['Resource', 'Stats'],
        JSON.stringify(made),
      );
      assert.deepEqual(
        get(made, 'properties'),
        { max_hp: 50 },
        `a create says what it wrote: ${JSON.stringify(made)}`,
      );
      assert.deepEqual(sets('named.tres', '[resource]'), ['script = ExtResource', 'max_hp = 50']);
      assert.match(
        fileOf('named.tres'),
        /\[ext_resource type="Script" uid="uid:\/\/[a-y0-8]+" path="res:\/\/stats\.gd"/,
        fileOf('named.tres'),
      );
      const notAClass =
        textOf(
          await call('resource_edit', { op: 'create', resourcePath: 'none.tres', resourceType: 'Statz' }),
        ) ?? '';
      assert.match(
        notAClass,
        /^Statz is neither an engine class nor a class_name in the project's class list\./,
        notAClass,
      );
      // Declared in scripts written after the import, so the class cache the engine starts from has
      // neither class, and each create has to put it there first.
      const uncachedReason = (type: string, script: string): RegExp =>
        new RegExp(
          `^${type} is declared in res://${script} and \\.godot/global_script_class_cache\\.cfg did not list it, which is where an engine resolves a class name from, so the cache was rebuilt from the declarations on disk before the write\\.$`,
        );
      writeFileSync(
        join(project, 'lamp_note.gd'),
        'class_name LampNote\nextends Resource\n\n@export var lit: bool = false\n',
      );
      const uncachedResource = await written('resource_edit', {
        op: 'create',
        resourcePath: 'lamp.tres',
        resourceType: 'LampNote',
        properties: { lit: true },
      });
      assert.deepEqual(
        [get(uncachedResource, 'scriptClass'), get(uncachedResource, 'properties')],
        ['LampNote', { lit: true }],
        JSON.stringify(uncachedResource),
      );
      assert.match(
        text(get(uncachedResource, 'classCacheRebuilt')),
        uncachedReason('LampNote', 'lamp_note.gd'),
        JSON.stringify(uncachedResource),
      );
      assert.match(fileOf('lamp.tres'), /path="res:\/\/lamp_note\.gd"/, fileOf('lamp.tres'));
      writeFileSync(join(project, 'lamp.gd'), 'class_name Lamp\nextends Node2D\n');
      const uncachedNode = await written('scene_node', {
        op: 'add',
        scenePath: 'made.tscn',
        nodeName: 'Lamp',
        nodeType: 'Lamp',
      });
      assert.match(
        text(get(uncachedNode, 'classCacheRebuilt')),
        uncachedReason('Lamp', 'lamp.gd'),
        JSON.stringify(uncachedNode),
      );
      assert.match(
        fileOf('made.tscn'),
        /path="res:\/\/lamp\.gd" id="([^"]+)"\][\s\S]*\[node name="Lamp" type="Node2D" parent="\."[^\]]*\]\nscript = ExtResource\("\1"\)/,
        fileOf('made.tscn'),
      );
      const cachedNow = await written('resource_edit', {
        op: 'create',
        resourcePath: 'lamp_again.tres',
        resourceType: 'LampNote',
      });
      assert.equal(
        get(cachedNow, 'classCacheRebuilt'),
        undefined,
        `a class the cache lists is made without a rebuild: ${JSON.stringify(cachedNow)}`,
      );
      const notANode =
        textOf(
          await call('scene_node', {
            op: 'add',
            scenePath: 'main.tscn',
            nodeName: 'Wrong',
            nodeType: 'Stats',
          }),
        ) ?? '';
      assert.match(
        notANode,
        /^Stats, declared in res:\/\/stats\.gd, extends Resource, which is not a Node\./,
        notANode,
      );
      assert.match(fileOf('stats.tres'), /^\[gd_resource type="Resource" [^\]\n]*uid="uid:\/\/cstatshw4"\]/);
      await written('resource_edit', {
        op: 'modify',
        resourcePath: 'pack.tres',
        properties: { label: 'kit' },
      });
      assert.deepEqual(sets('pack.tres', '[resource]'), [
        'script = ExtResource',
        'inner = SubResource',
        'label = "kit"',
      ]);
      assert.deepEqual(
        sets('pack.tres', '[sub_resource type="Resource"'),
        ['script = ExtResource', 'max_hp = 20'],
        'an embedded resource of a resource file keeps what it held too',
      );
      // Reached by a slash path, the scripted resource built into the file keeps what was written to
      // it, which the check for what its script changed would otherwise put back.
      const reached = await written('resource_edit', {
        op: 'modify',
        resourcePath: 'pack.tres',
        properties: { 'inner/hp': 7, 'inner/spot:x': 3 },
      });
      assert.deepEqual(
        get(reached, 'properties'),
        { 'inner/hp': 7, 'inner/spot:x': 3 },
        `each path comes back as it was given: ${JSON.stringify(reached)}`,
      );
      assert.deepEqual(
        sets('pack.tres', '[sub_resource type="Resource"'),
        ['script = ExtResource', 'max_hp = 20', 'hp = 7', 'spot = Vector2(3, 0)'],
        fileOf('pack.tres'),
      );
    },
  );
}

/** A scripted resource built into a scene keeps what its file held through a write to the scene. */
export async function testAResourceBuiltIntoASceneKeepsWhatItHeldWithNoEditor(): Promise<void> {
  await withASceneProject(
    'built-in scripted resource write',
    {
      'stats.gd': statsScript,
      'keeps.gd': 'extends Node\n\n@export var stats: Resource\n',
      'holder.tscn': holderScene,
    },
    async ({ call, written, fileOf }) => {
      const sets = setsOf(fileOf);
      await written('scene_node', {
        op: 'set',
        scenePath: 'holder.tscn',
        nodePath: 'Other',
        properties: { position: [1, 2] },
      });
      assert.deepEqual(sets('holder.tscn', '[node name="Other"'), ['position = Vector2(1, 2)']);
      assert.deepEqual(
        sets('holder.tscn', '[sub_resource type="Resource"'),
        ['script = ExtResource', 'max_hp = 20'],
        'an embedded resource keeps what its file held',
      );
      const holderRead = parseTextContent(
        await call('scene_node', { op: 'get', scenePath: 'holder.tscn', nodePath: '.' }),
      );
      const heldStats = get(holderRead, 'properties', 'stats');
      assert.deepEqual(
        [get(heldStats, '_type'), get(heldStats, 'max_hp')],
        ['Stats', 20],
        `a resource built into the scene is read by its script's class, with what it holds: ${JSON.stringify(holderRead)}`,
      );
      assert.deepEqual(
        Object.keys(asObject(heldStats)).toSorted(),
        ['_type', 'hp', 'max_hp'],
        `and only what it holds away from its script's defaults: ${JSON.stringify(heldStats)}`,
      );
      // The class a read names is one a write builds, so the read goes back as the resource it was.
      await written('scene_node', {
        op: 'set',
        scenePath: 'holder.tscn',
        nodePath: '.',
        properties: { stats: heldStats },
      });
      assert.deepEqual(
        sets('holder.tscn', '[sub_resource type="Resource"'),
        // Built by the call, it is written whole, as the engine holds it.
        ['script = ExtResource', 'max_hp = 20', 'hp = 20', 'tags = PackedStringArray()'],
        'what a read gave of a scripted resource writes back as the resource it was',
      );
    },
  );
}

/**
 * A shape or an environment built into a scene is read in the form a write builds one from, so what
 * a read gives can be written to another node or made a file of its own.
 */
export async function testABuiltInResourceIsReadAsAWriteBuildsItWithNoEditor(): Promise<void> {
  await withASceneProject(
    'built-in resource write',
    {
      'shapes.tscn':
        '[gd_scene format=3]\n\n[node name="Shapes" type="Node2D"]\n\n[node name="One" type="CollisionShape2D" parent="."]\n\n' +
        '[node name="Two" type="CollisionShape2D" parent="."]\n',
      'sky.tscn':
        '[gd_scene format=3]\n\n[sub_resource type="ProceduralSkyMaterial" id="Top"]\nsky_top_color = Color(0.5, 0.75, 1, 1)\n\n' +
        '[sub_resource type="Sky" id="Sky"]\nsky_material = SubResource("Top")\n\n' +
        '[sub_resource type="Environment" id="Day"]\nbackground_mode = 2\nsky = SubResource("Sky")\nfog_enabled = true\n\n' +
        '[node name="World" type="WorldEnvironment"]\nenvironment = SubResource("Day")\n',
      'loop.gd': 'extends Resource\n\n@export var next: Resource\n',
      'loop.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://loop.gd" id="1_loop"]\n\n' +
        '[sub_resource type="Resource" id="Resource_loop"]\nscript = ExtResource("1_loop")\nnext = SubResource("Resource_loop")\n\n' +
        '[node name="Loop" type="Node"]\nmetadata/loop = SubResource("Resource_loop")\n',
    },
    async ({ call, written, fileOf }) => {
      // Read in the form a write builds one from, so what a read gives can be written to another node.
      const shaped = await written('scene_node', {
        op: 'set',
        scenePath: 'shapes.tscn',
        nodePath: 'One',
        properties: { shape: { _type: 'CircleShape2D', radius: 8 } },
      });
      assert.deepEqual(
        get(shaped, 'properties', 'shape'),
        { _type: 'CircleShape2D', radius: 8 },
        JSON.stringify(shaped),
      );
      // A resource's name is what it holds, unlike the rest of its resource_ properties.
      await written('scene_node', {
        op: 'add',
        scenePath: 'shapes.tscn',
        nodeName: 'Named',
        nodeType: 'CollisionShape2D',
      });
      const named = await written('scene_node', {
        op: 'set',
        scenePath: 'shapes.tscn',
        nodePath: 'Named',
        properties: { shape: { _type: 'CircleShape2D', radius: 2, resource_name: 'Hit circle' } },
      });
      assert.deepEqual(
        get(named, 'properties', 'shape'),
        { _type: 'CircleShape2D', radius: 2, resource_name: 'Hit circle' },
        JSON.stringify(named),
      );
      const shapeRead = get(
        parseTextContent(await call('scene_node', { op: 'get', scenePath: 'shapes.tscn', nodePath: 'One' })),
        'properties',
        'shape',
      );
      assert.deepEqual(shapeRead, { _type: 'CircleShape2D', radius: 8 }, JSON.stringify(shapeRead));
      // includeDefaults reaches into the resources a scene builds in, in both reads that take it.
      const whole = { _type: 'CircleShape2D', radius: 8, custom_solver_bias: 0, resource_name: '' };
      const node = parseTextContent(
        await call('scene_node', {
          op: 'get',
          scenePath: 'shapes.tscn',
          nodePath: 'One',
          includeDefaults: true,
        }),
      );
      assert.deepEqual(get(node, 'properties', 'shape'), whole, JSON.stringify(node));
      const shapes = parseTextContent(
        await call('scene_tree', {
          scenePath: 'shapes.tscn',
          includeProperties: true,
          includeDefaults: true,
        }),
      );
      const one = asArray(get(shapes, 'tree', 'children')).find((child) => get(child, 'name') === 'One');
      assert.deepEqual(get(one, 'properties', 'shape'), whole, JSON.stringify(shapes));
      // A resource built into a scene becomes a file of its own from what a read answers for it, as
      // resource_edit's create says, with the resources built into it.
      const day = asObject(
        get(
          parseTextContent(await call('scene_node', { op: 'get', scenePath: 'sky.tscn', nodePath: '.' })),
          'properties',
          'environment',
        ),
        'environment',
      );
      const { _type: dayType, ...dayHolds } = day;
      await written('resource_edit', {
        op: 'create',
        resourcePath: 'res://day.tres',
        resourceType: dayType,
        properties: dayHolds,
      });
      await written('scene_node', {
        op: 'set',
        scenePath: 'sky.tscn',
        nodePath: '.',
        properties: { environment: 'res://day.tres' },
      });
      const filed = parseTextContent(
        await call('resource_edit', { op: 'read', resourcePath: 'res://day.tres' }),
      );
      assert.deepEqual(
        [get(filed, 'resourceType'), get(filed, 'properties')],
        ['Environment', dayHolds],
        `day.tres holds what the scene built in: ${JSON.stringify(filed)}`,
      );
      assert.match(fileOf('sky.tscn'), /^environment = ExtResource\("[^"]+"\)$/m, fileOf('sky.tscn'));
      await written('scene_node', {
        op: 'set',
        scenePath: 'shapes.tscn',
        nodePath: 'Two',
        properties: { shape: shapeRead },
      });
      assert.equal(
        fileOf('shapes.tscn').match(/\[sub_resource type="CircleShape2D" id="[^"]+"\]\nradius = 8\.0\n/g)
          ?.length,
        2,
        fileOf('shapes.tscn'),
      );
      const looped = get(
        parseTextContent(await call('scene_node', { op: 'get', scenePath: 'loop.tscn', nodePath: '.' })),
        'properties',
        'metadata/loop',
      );
      assert.deepEqual(
        [get(looped, '_type'), get(looped, 'next')],
        ['Resource', { class: 'Resource', _type: 'Resource' }],
        `a resource holding itself is read once, and named by its class where it recurs: ${JSON.stringify(looped)}`,
      );
    },
  );
}

/**
 * A whole number past 2^53 goes into the file as the digits sent, and sent as a number it is
 * refused, since a JSON number that large may already be a neighbour of the one meant.
 */
export async function testAnIntegerPastTwoToThe53IsWrittenAsSentWithNoEditor(): Promise<void> {
  await withASceneProject(
    'integer write',
    {
      'stats.gd': statsScript,
      'stats.tres': `[gd_resource type="Resource" format=3 uid="uid://cstatshw4"]\n\n${statsReference}[resource]\nscript = ExtResource("1_stats")\nmax_hp = 40\n`,
    },
    async ({ call, written, fileOf }) => {
      const sets = setsOf(fileOf);
      await written('resource_edit', {
        op: 'modify',
        resourcePath: 'stats.tres',
        properties: { hp: { _type: 'int', value: '9007199254740993' } },
      });
      assert.deepEqual(sets('stats.tres', '[resource]'), [
        'script = ExtResource',
        'max_hp = 40',
        'hp = 9007199254740993',
      ]);
      const rounded =
        textOf(
          await call('resource_edit', {
            op: 'modify',
            resourcePath: 'stats.tres',
            properties: { hp: 9007199254740994 },
          }),
        ) ?? '';
      assert.match(rounded, /hp holds int: 9007199254740994 is 2\^53 or more/, rounded);
      assert.match(fileOf('stats.tres'), /\nhp = 9007199254740993\n/, 'and the file is as it was');
    },
  );
}

/** A script that does not compile stops a write that would save its node without it. */
export async function testAScriptThatDoesNotCompileRefusesAWriteWithNoEditor(): Promise<void> {
  await withASceneProject(
    'write beside a broken script',
    {
      // Does not compile, so the engine instances the scene without it, where the editor keeps it.
      'broken.gd': 'extends Node\n\n\nfunc _init() -> void:\n\tnot_declared_anywhere()\n',
      'broken.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://broken.gd" id="1_broken"]\n\n' +
        '[node name="Broken" type="Node"]\nscript = ExtResource("1_broken")\n\n[node name="Child" type="Node2D" parent="."]\n',
    },
    async ({ call, fileOf, project }) => {
      const before = fileOf('broken.tscn');
      const broken =
        textOf(
          await call('scene_node', {
            op: 'set',
            scenePath: 'broken.tscn',
            nodePath: 'Child',
            properties: { position: [1, 2] },
          }),
        ) ?? '';
      assert.match(
        broken,
        /^Nothing was written: the script of Broken did not start when a headless engine instanced res:\/\/broken\.tscn, so the node would be saved without it/,
        broken,
      );
      assert.match(broken, /editor_launch with hidden: true/, broken);
      assert.equal(fileOf('broken.tscn'), before, 'and the file is as it was');
      // A headless engine compiles the script from its file, so no copy of a class can be behind and
      // the editor's remedy for one is not offered.
      const attached =
        textOf(
          await call('scene_create', {
            op: 'create',
            scenePath: 'attached.tscn',
            rootNodeType: 'Node',
            script: 'res://broken.gd',
          }),
        ) ?? '';
      assert.match(
        attached,
        /res:\/\/broken\.gd does not compile, so it cannot be attached\. script_diagnostics on it gives the parser's errors\./,
        attached,
      );
      assert.doesNotMatch(attached, /editor_rescan/, attached);
      assert.ok(!existsSync(join(project, 'attached.tscn')), 'and a refused create leaves no file');
    },
  );
}

/**
 * A binary scene has no text to compare after the save, so one embedding a resource whose script
 * ran is refused.
 */
export async function testABinarySceneEmbeddingARunScriptIsRefusedWithNoEditor(): Promise<void> {
  await withASceneProject(
    'binary scene write',
    {
      'stats.gd': statsScript,
      'keeps.gd': 'extends Node\n\n@export var stats: Resource\n',
      'keeps_many.gd': keepsManyScript,
      'holder.tscn': holderScene,
      'calm.tscn': '[gd_scene format=3]\n\n[node name="Calm" type="Node2D"]\nposition = Vector2(3, 4)\n',
      ...keepsManyScenes,
    },
    async ({ call, written, project }) => {
      // A binary scene has no text to compare after the save, so one embedding a resource whose
      // script ran is refused, wherever in its values that resource is kept.
      const calm = await written('scene_create', {
        op: 'save_as',
        scenePath: 'calm.tscn',
        newPath: 'calm.scn',
      });
      assert.equal(get(calm, 'savedPath'), 'res://calm.scn', JSON.stringify(calm));
      assert.ok(existsSync(join(project, 'calm.scn')), 'a binary scene with no such resource is written');
      const copied = readFileSync(join(project, 'calm.scn'));
      const over =
        textOf(await call('scene_create', { op: 'save_as', scenePath: 'calm.tscn', newPath: 'calm.scn' })) ??
        '';
      assert.match(
        over,
        /^res:\/\/calm\.scn already exists\. save_as writes a new scene only\. Give newPath a path with no file, or change that scene with scene_node\./,
        over,
      );
      assert.deepEqual(readFileSync(join(project, 'calm.scn')), copied, 'and the file there is as it was');
      for (const name of ['holder', 'mapped', 'nested']) {
        const binary =
          textOf(
            await call('scene_create', { op: 'save_as', scenePath: `${name}.tscn`, newPath: `${name}.scn` }),
          ) ?? '';
        assert.match(
          binary,
          new RegExp(
            `^Nothing was written: res://${name}\\.scn is a binary scene holding an embedded resource with a script that is not a tool`,
          ),
          `${name}: ${binary}`,
        );
        assert.ok(!existsSync(join(project, `${name}.scn`)), `and ${name}.scn is not written`);
      }
    },
  );
}

/**
 * An editor of the project that has not reached the server holds its own copy of what it has
 * open, so a write waits for it. A stand-in process with the editor's command line plays it.
 */
export async function testAnEditorNotYetReachedHoldsAWriteWithNoEditor(): Promise<void> {
  await withASceneProject(
    'write held by an editor',
    { 'main.tscn': mainWithAPlainNode },
    async ({ call, written, fileOf, project }) => {
      const sets = setsOf(fileOf);
      let standIn: ChildProcess | null = null;
      try {
        // An editor of the project that has not reached this server holds its own copy of what it has
        // open, so a write waits for it. Once it has gone, the same write goes through.
        const runtime = join(project, `godot-standin${process.platform === 'win32' ? '.exe' : ''}`);
        try {
          linkSync(process.execPath, runtime);
        } catch {
          cpSync(process.execPath, runtime);
        }
        writeFileSync(join(project, 'hold.js'), 'setTimeout(() => {}, 120000);\n');
        standIn = spawnHidden(runtime, [join(project, 'hold.js'), '--path', project, '--editor'], {
          detached: true,
          stdio: 'ignore',
        });
        const held = standIn.pid;
        assert.ok(held !== undefined, 'the stand-in editor starts');
        const move = {
          op: 'set',
          scenePath: 'main.tscn',
          nodePath: 'Plain',
          properties: { position: [9, 9] },
        };
        const waits = textOf(await call('scene_node', move)) ?? '';
        assert.ok(
          waits.startsWith(
            `scene_node set was not run: an editor of this project is running (pid ${held}) and has not reached this server`,
          ),
          waits,
        );
        assert.deepEqual(sets('main.tscn', '[node name="Plain"'), ['position = Vector2(7, 8)']);
        standIn.kill();
        for (let waited = 0; waited < 10_000 && alive(held); waited += 100) {
          await delay(100);
        }
        standIn = null;
        await written('scene_node', move);
        assert.deepEqual(sets('main.tscn', '[node name="Plain"'), ['position = Vector2(9, 9)']);
      } finally {
        standIn?.kill();
      }
    },
  );
}

/**
 * What a node's script that is not a tool changes inside a sub-resource as the scene is instanced
 * is not saved, a tool script's change is, and so is what the call itself writes there.
 */
export async function testWhatAScriptChangesInASubResourceIsNotSaved(): Promise<void> {
  const grower = (tool: boolean): string =>
    `${tool ? '@tool\n' : ''}extends Node2D\n\n\nfunc _notification(what: int) -> void:\n` +
    '\tif what == NOTIFICATION_SCENE_INSTANTIATED:\n' +
    '\t\tvar path: Path2D = get_node(^"Path")\n\t\tpath.curve.add_point(Vector2(10, 0))\n';
  const onePoint = '_data = {\n"points": PackedVector2Array(0, 0, 0, 0, 5, 5)\n}\npoint_count = 1\n';
  const scene = (name: string, script: string, curve: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="Script" path="res://${script}" id="1_s"]\n\n` +
    `[sub_resource type="Curve2D" id="Curve2D_1"]\n${curve}\n` +
    `[node name="${name}" type="Node2D" unique_id=100]\nscript = ExtResource("1_s")\n\n` +
    '[node name="Path" type="Path2D" parent="." unique_id=101]\ncurve = SubResource("Curve2D_1")\n\n' +
    '[node name="Plain" type="Node2D" parent="." unique_id=102]\n';
  const curveOf = (file: string): string =>
    file.split('\n\n').find((part) => part.startsWith('[sub_resource')) ?? '';
  // The point the script adds ends the curve's points.
  const scripted = '10, 0)';
  const filed = '5, 5)';
  await withASceneProject(
    'script change in a sub-resource',
    {
      'grower.gd': grower(false),
      'toolgrower.gd': grower(true),
      'empty.tscn': scene('Empty', 'grower.gd', ''),
      'held.tscn': scene('Held', 'grower.gd', onePoint),
      'asked.tscn': scene('Asked', 'grower.gd', onePoint),
      'tooled.tscn': scene('Tooled', 'toolgrower.gd', ''),
    },
    async (scenes) => {
      const edited = async (file: string, nodePath: string, properties: Record<string, unknown>) => {
        await scenes.written('scene_node', { op: 'set', scenePath: file, nodePath, properties });
        return curveOf(scenes.fileOf(file));
      };
      const failures: string[] = [];
      const expect = (holds: boolean, said: string, curve: string): void => {
        if (!holds) {
          failures.push(`${said}: ${curve}`);
        }
      };
      for (const file of ['empty.tscn', 'held.tscn']) {
        const first = await edited(file, 'Plain', { editor_description: 'edited' });
        const second = await edited(file, 'Plain', { editor_description: 'edited again' });
        expect(!first.includes(scripted), `${file} saved the script's point`, first);
        expect(second === first, `${file} changed between two edits of ${first}`, second);
      }
      const held = curveOf(scenes.fileOf('held.tscn'));
      expect(held.includes(filed), "held.tscn lost the file's point", held);
      const asked = await edited('asked.tscn', 'Path', { 'curve/bake_interval': 7 });
      expect(asked.includes('bake_interval = 7'), 'asked.tscn lost the value asked', asked);
      expect(asked.includes(filed), "asked.tscn lost the file's point", asked);
      expect(!asked.includes(scripted), "asked.tscn saved the script's point", asked);
      const tooled = await edited('tooled.tscn', 'Plain', { editor_description: 'edited' });
      expect(tooled.includes(scripted), 'tooled.tscn lost what its tool script adds', tooled);
      assert.deepEqual(failures, [], failures.join('\n'));
    },
  );
}

const connectionLines = (file: string): string[] =>
  file
    .split('\n')
    .filter((line) => line.startsWith('[connection'))
    .toSorted();

/**
 * A write keeps every connection the file held that the engine could not make, whether for a
 * signal the source lacks or a node the scene lacks, and says so. One the engine makes and a scene
 * with none are untouched.
 */
export async function testAWriteKeepsConnectionsWhoseSignalOrNodeIsMissing(): Promise<void> {
  const header =
    '[gd_scene format=3]\n\n[node name="Root" type="Node"]\n\n[node name="B" type="Button" parent="."]\n\n';
  const lines = {
    signal: '[connection signal="no_such_signal" from="B" to="." method="on_b"]',
    source: '[connection signal="pressed" from="Ghost" to="." method="on_b"]',
    target: '[connection signal="pressed" from="B" to="Vanished" method="on_b"]',
    whole: '[connection signal="pressed" from="B" to="." method="on_b"]',
  };
  await withASceneProject(
    'write keeps unmade connections',
    {
      'lost.tscn': `${header}${Object.values(lines).join('\n')}\n`,
      'whole.tscn': `${header}${lines.whole}\n`,
      'none.tscn': header,
    },
    async ({ written, fileOf }) => {
      const set = (scenePath: string): Promise<unknown> =>
        written('scene_node', { op: 'set', scenePath, nodePath: 'B', properties: { text: 'x' } });
      const lost = await set('lost.tscn');
      assert.deepEqual(
        connectionLines(fileOf('lost.tscn')),
        Object.values(lines).toSorted(),
        `every connection is kept:\n${fileOf('lost.tscn')}`,
      );
      assert.match(fileOf('lost.tscn'), /text = "x"/, 'and the set was written');
      const note = text(get(lost, 'unmadeConnections'));
      for (const said of [
        'B.no_such_signal to Root.on_b',
        'B has no signal no_such_signal',
        'Ghost is not in the scene',
        'Vanished is not in the scene',
      ]) {
        assert.ok(note.includes(said), `the answer names ${said}: ${note}`);
      }
      assert.ok(!note.includes('B.pressed to Root.on_b'), `and not the whole connection: ${note}`);
      assert.ok(note.includes('until what they name exists'), note);
      const whole = await set('whole.tscn');
      assert.deepEqual(connectionLines(fileOf('whole.tscn')), [lines.whole]);
      assert.equal(get(whole, 'unmadeConnections'), undefined, JSON.stringify(whole));
      const none = await set('none.tscn');
      assert.deepEqual(connectionLines(fileOf('none.tscn')), []);
      assert.equal(get(none, 'unmadeConnections'), undefined, JSON.stringify(none));
    },
  );
}

/**
 * A connection a write keeps is written with the escapes the engine's saver uses, so a quote, a
 * backslash and a line break in its names read back as the same names.
 */
export async function testAKeptConnectionIsWrittenWithTheEnginesEscapes(): Promise<void> {
  const kept = [
    '[connection signal="pressed" from="a\\\\b" to="." method="nope" binds= [1]]',
    '[connection signal="no_such" from="Plain" to="." method="q\\"b\\\\c\\nd"]',
  ];
  await withASceneProject(
    'kept connection escapes',
    {
      'escapes.tscn':
        '[gd_scene format=3]\n\n[node name="Root" type="Node"]\n\n[node name="a\\\\b" type="Button" parent="."]\n\n' +
        `[node name="Plain" type="Button" parent="."]\n\n${kept.join('\n')}\n`,
    },
    async ({ written, fileOf }) => {
      await written('scene_node', {
        op: 'set',
        scenePath: 'escapes.tscn',
        nodePath: 'Plain',
        properties: { text: 'x' },
      });
      assert.deepEqual(connectionLines(fileOf('escapes.tscn')), kept.toSorted(), fileOf('escapes.tscn'));
      await written('scene_node', {
        op: 'set',
        scenePath: 'escapes.tscn',
        nodePath: 'Plain',
        properties: { text: 'y' },
      });
      assert.deepEqual(
        connectionLines(fileOf('escapes.tscn')),
        kept.toSorted(),
        `and a second write finds them again:\n${fileOf('escapes.tscn')}`,
      );
    },
  );
}

/**
 * A scene's file reference is judged as the engine loads it: a path with no scheme is read from the
 * scene's own folder, a uid finds a moved file, and only a file that is nowhere refuses the write.
 */
export async function testAWriteJudgesAFileReferenceAsTheEngineLoadsIt(): Promise<void> {
  const scene = (reference: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="Script" ${reference} id="1_ref"]\n\n` +
    '[node name="Root" type="Node2D"]\nscript = ExtResource("1_ref")\n';
  await withASceneProject(
    'write judges a file reference',
    {
      'levels/beside.gd': 'extends Node2D\n',
      'moved.gd': 'extends Node2D\n',
      'moved.gd.uid': 'uid://dmovedrefhw1\n',
      'levels/relative.tscn': scene('path="beside.gd"'),
      'levels/absolute.tscn': scene('path="res://levels/beside.gd"'),
      'levels/by_uid.tscn': scene('path="res://old/gone.gd" uid="uid://dmovedrefhw1"'),
      'levels/lost.tscn': scene('path="nowhere.gd"'),
    },
    async ({ call, written, fileOf }) => {
      for (const kept of ['relative', 'absolute']) {
        await written('scene_node', {
          op: 'set',
          scenePath: `levels/${kept}.tscn`,
          nodePath: '.',
          properties: { position: [1, 2] },
        });
        const saved = fileOf(`levels/${kept}.tscn`);
        assert.match(saved, /position = Vector2\(1, 2\)/, `${kept} was written:\n${saved}`);
        assert.match(saved, /script = ExtResource/, `and kept its script:\n${saved}`);
      }
      await written('scene_node', {
        op: 'set',
        scenePath: 'levels/by_uid.tscn',
        nodePath: '.',
        properties: { position: [1, 2] },
      });
      assert.match(fileOf('levels/by_uid.tscn'), /script = ExtResource/, fileOf('levels/by_uid.tscn'));
      const before = fileOf('levels/lost.tscn');
      const refused =
        textOf(
          await call('scene_node', {
            op: 'set',
            scenePath: 'levels/lost.tscn',
            nodePath: '.',
            properties: { position: [1, 2] },
          }),
        ) ?? '';
      assert.match(
        refused,
        /^Nothing was written: res:\/\/levels\/lost\.tscn names nowhere\.gd, which is not there/,
        refused,
      );
      assert.equal(fileOf('levels/lost.tscn'), before);
    },
  );
}

/**
 * A binary scene naming a file that is gone is refused a write, as its text twin is, since the
 * engine loads it without the file and a save would drop the reference.
 */
export async function testABinarySceneNamingAGoneFileIsRefusedAWrite(): Promise<void> {
  await withASceneProject(
    'binary scene with a gone file',
    {
      'dep.tres': '[gd_resource type="Resource" format=3]\n\n[resource]\n',
      'bin.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Resource" path="res://dep.tres" id="1_dep"]\n\n' +
        '[node name="Root" type="Node2D"]\nmetadata/dep = ExtResource("1_dep")\n',
    },
    async ({ call, written, fileOf, project }) => {
      await written('scene_create', { op: 'save_as', scenePath: 'bin.tscn', newPath: 'bin.scn' });
      assert.ok(existsSync(join(project, 'bin.scn')), 'the binary twin is made');
      const source = fileOf('bin.tscn');
      assert.match(source, /dep\.tres/, source);
      rmSync(join(project, 'dep.tres'));
      const before = readFileSync(join(project, 'bin.scn'));
      const refused =
        textOf(
          await call('scene_node', {
            op: 'set',
            scenePath: 'bin.scn',
            nodePath: '.',
            properties: { position: [1, 2] },
          }),
        ) ?? '';
      assert.match(
        refused,
        /^Nothing was written: res:\/\/bin\.scn names res:\/\/dep\.tres, which is not there/,
        refused,
      );
      assert.ok(readFileSync(join(project, 'bin.scn')).equals(before), 'and the file is as it was');
    },
  );
}

/**
 * Runs [script], a SceneTree script, in a project holding the editor addon and [files], and answers
 * the JSON it prints after RESULT, or null when there is no engine to run it on.
 */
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

/**
 * A write refuses a scene file that someone else changed after it was read, and leaves their change.
 */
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

/**
 * A scene something holds in the cache is brought up to date after the unique ids the file keeps
 * are written back, so the cached copy holds the ids the file does.
 */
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

/**
 * A headless write leaves out what an editor's save leaves out: a property a script that is not a
 * tool initialises through a function, which the file does not set.
 *
 * The engine reports no default for it, so a headless pack writes what the initializer gave. That
 * read as a change the scene's scripts had made, and every scene holding such a node was refused,
 * as was a root made with such a script or given one. The editor runs a stand-in for the script holding no value for it, and writes no line.
 */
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
    // A tool script runs in the editor, whose save writes what the initializer gave as it does here.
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
    // A connection from the tip, which names its entry by its place in the file.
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

/**
 * scene_node's groups, copies, moves and deletes with no editor, through the server and a real
 * engine. A group the instanced coin.tscn puts its root in is read on every instance and can be
 * taken out only there. One this scene adds is saved in its file and read back from it. A copy goes
 * right after the original, as the editor's Duplicate puts it.
 *
 * A move keeps the node where it is drawn, worked out through a scaled parent, a Control keeping
 * only its position, a parent that is no CanvasItem and so places nothing, top-level nodes left
 * alone, and in 3D. The file keeps the move on a node whose script is not a tool, without what that
 * script did as it loaded. A set and an add answer that under setByScript rather than alsoChanged.
 * keepGlobalTransform false leaves the transform as it was.
 * A set through a resource built into the
 * scene names the other places holding it. A delete names the nodes of this scene that went with it,
 * and not those inside its instances.
 */
export async function testANodeKeepsItsGroupsAndItsPlace(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('node groups and places regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-node-place-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-node-place-rt-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Places"\n',
    'coin.tscn':
      '[gd_scene format=3]\n\n[node name="Coin" type="Area2D" groups=["coins"]]\n\n' +
      '[node name="Look" type="Sprite2D" parent="."]\n',
    'level.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://coin.tscn" id="1_coin"]\n\n' +
      '[node name="Level" type="Node2D"]\n\n' +
      '[node name="Items" type="Node2D" parent="."]\nposition = Vector2(100, 50)\nscale = Vector2(2, 2)\n\n' +
      '[node name="Coin1" parent="Items" instance=ExtResource("1_coin")]\nposition = Vector2(10, 0)\n\n' +
      '[node name="Coin2" parent="Items" instance=ExtResource("1_coin")]\nposition = Vector2(20, 0)\n\n' +
      '[node name="Mark" type="Node2D" parent="Items"]\nposition = Vector2(5, 5)\n\n' +
      '[node name="Dot" type="Node2D" parent="Items/Mark"]\n\n' +
      '[node name="Box" type="Control" parent="Items"]\nlayout_mode = 3\noffset_left = 4.0\noffset_top = 4.0\n' +
      'offset_right = 44.0\noffset_bottom = 44.0\n\n' +
      '[node name="Free" type="Node2D" parent="Items"]\ntop_level = true\nposition = Vector2(7, 7)\n\n' +
      '[node name="Raised" type="Node2D" parent="Items"]\ntop_level = true\nposition = Vector2(50, 0)\n\n' +
      '[node name="Tip" type="Node2D" parent="Items/Raised"]\nposition = Vector2(1, 0)\n\n' +
      '[node name="Holder" type="Node" parent="."]\n\n' +
      '[node name="Pin" type="Node2D" parent="Holder"]\nposition = Vector2(3, 3)\n',
    'world.tscn':
      '[gd_scene format=3]\n\n[node name="World" type="Node3D"]\n\n' +
      '[node name="Arm" type="Node3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 2, 3)\n\n' +
      '[node name="Hand" type="Node3D" parent="Arm"]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0)\n\n' +
      '[node name="Loose" type="Node3D" parent="Arm"]\ntop_level = true\n' +
      'transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0)\n\n' +
      '[node name="Lifted" type="Node3D" parent="Arm"]\ntop_level = true\n' +
      'transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 5)\n\n' +
      '[node name="Finger" type="Node3D" parent="Arm/Lifted"]\n' +
      'transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0)\n\n' +
      '[node name="Squash" type="Node3D" parent="."]\ntransform = Transform3D(2, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0)\n\n' +
      '[node name="Turned" type="Node3D" parent="Squash"]\n' +
      'transform = Transform3D(0.70710677, 0, -0.70710677, 0, 1, 0, 0.70710677, 0, 0.70710677, 0, 0, 0)\n\n' +
      '[node name="Leaned" type="Node3D" parent="Squash"]\n' +
      'transform = Transform3D(0.70710677, -0.70710677, 0, 0.70710677, 0.70710677, 0, 0, 0, 1, 0, 0, 0)\n\n' +
      '[node name="Tall" type="Node3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 2, 0, 0, 0, 1, 0, 0, 0)\n\n' +
      '[node name="Tipped" type="Node3D" parent="Tall"]\n' +
      'transform = Transform3D(1, 0, 0, 0, 0.70710677, -0.70710677, 0, 0.70710677, 0.70710677, 0, 0, 0)\n',
    'twice.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://coin.tscn" id="1_coin"]\n\n' +
      '[node name="Twice" type="Node2D"]\n\n' +
      '[node name="Coin" parent="." groups=["coins"] instance=ExtResource("1_coin")]\n',
    'drawn.gd': 'extends CanvasItem\n\n\nfunc _init() -> void:\n\tmodulate = Color.RED\n',
    'spun.gd': 'extends Node3D\n\n\nfunc _init() -> void:\n\tvisible = false\n',
    'scripted.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://drawn.gd" id="1_drawn"]\n' +
      '[ext_resource type="Script" path="res://spun.gd" id="2_spun"]\n' +
      '[ext_resource type="Script" path="res://paced.gd" id="3_paced"]\n' +
      '[ext_resource type="Script" path="res://counted.gd" id="4_counted"]\n' +
      '[ext_resource type="Script" path="res://dialled.gd" id="5_dialled"]\n\n[node name="Scripted" type="Node"]\n\n' +
      '[node name="Flat" type="Node2D" parent="."]\nposition = Vector2(100, 50)\nscale = Vector2(2, 2)\n\n' +
      '[node name="Walker" type="Node2D" parent="Flat"]\nposition = Vector2(5, 5)\nscript = ExtResource("1_drawn")\n\n' +
      '[node name="Card" type="Control" parent="Flat"]\nlayout_mode = 3\noffset_left = 4.0\noffset_top = 4.0\n' +
      'offset_right = 44.0\noffset_bottom = 44.0\nscript = ExtResource("1_drawn")\n\n' +
      '[node name="Deep" type="Node3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 2, 3)\n\n' +
      '[node name="Grip" type="Node3D" parent="Deep"]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0)\n' +
      'script = ExtResource("2_spun")\n\n' +
      '[node name="Pacer" type="Node2D" parent="."]\nscript = ExtResource("3_paced")\n\n' +
      '[node name="Tally" type="Label" parent="."]\ntext = "old"\nscript = ExtResource("4_counted")\ncount = 3\n\n' +
      '[node name="Dial" type="Label" parent="."]\ntext = "old"\nscript = ExtResource("5_dialled")\ncount = 4\n',
    'counted.gd':
      'extends Label\n\nvar kept: int = 0\n\n@export var count: int = 0:\n\tset(value):\n\t\tcount = value\n\t\ttext = "x%d" % value\n',
    'dialled.gd':
      '@tool\nextends Label\n\n@export var count: int = 0:\n\tset(value):\n\t\tcount = value\n\t\ttext = "x%d" % value\n',
    'paced.gd':
      'extends Node2D\n\n@export var speed: float = 100.0:\n\tset(value):\n\t\tspeed = value\n' +
      '\t\tmodulate = Color(1, 0, 1)\n',
    'shared.tscn':
      '[gd_scene format=3]\n\n[sub_resource type="CircleShape2D" id="Round"]\nradius = 10.0\n\n' +
      '[sub_resource type="CircleShape2D" id="Own"]\nradius = 5.0\n\n' +
      '[sub_resource type="CircleShape2D" id="Spare"]\n\n' +
      '[sub_resource type="Gradient" id="Ramp"]\n\n' +
      '[sub_resource type="GradientTexture2D" id="WideRamp"]\ngradient = SubResource("Ramp")\n\n' +
      '[sub_resource type="GradientTexture1D" id="ThinRamp"]\ngradient = SubResource("Ramp")\n\n' +
      '[node name="Shared" type="Node2D"]\n\n' +
      '[node name="Body" type="StaticBody2D" parent="."]\n\n' +
      '[node name="Hit" type="CollisionShape2D" parent="Body"]\nshape = SubResource("Round")\n\n' +
      '[node name="Zone" type="Area2D" parent="."]\nmetadata/rings = [SubResource("Spare"), SubResource("Round")]\n\n' +
      '[node name="Edge" type="CollisionShape2D" parent="Zone"]\nshape = SubResource("Round")\n\n' +
      '[node name="Lone" type="CollisionShape2D" parent="."]\nshape = SubResource("Own")\n\n' +
      '[node name="Wide" type="Sprite2D" parent="."]\ntexture = SubResource("WideRamp")\n\n' +
      '[node name="Thin" type="Sprite2D" parent="."]\ntexture = SubResource("ThinRamp")\n',
    'panel.gd': 'extends Control\n\n\nfunc _on_quit(_code: int) -> void:\n\tpass\n',
    'panel.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://panel.gd" id="1_panel"]\n\n' +
      '[node name="Panel" type="Control"]\nlayout_mode = 3\nanchors_preset = 0\nscript = ExtResource("1_panel")\n\n' +
      '[node name="Rows" type="VBoxContainer" parent="."]\nlayout_mode = 0\n\n' +
      '[node name="Close" type="Button" parent="."]\nlayout_mode = 0\n\n' +
      '[node name="Open" type="Button" parent="."]\nlayout_mode = 0\n\n' +
      '[connection signal="pressed" from="Close" to="." method="_on_quit" flags=6 binds= [3]]\n' +
      '[connection signal="toggled" from="Open" to="Rows" method="queue_sort" unbinds=1]\n' +
      '[connection signal="resized" from="." to="Rows" method="queue_sort"]\n',
    'trail.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Gradient" path="res://gone.tres" id="1_gone"]\n\n' +
      '[node name="Trail" type="Node2D"]\n\n' +
      '[node name="Line" type="Line2D" parent="."]\ngradient = ExtResource("1_gone")\n',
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
  const call = async (tool: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: tool, arguments: { projectPath: project, scenePath: 'level.tscn', ...args } },
      240_000,
    );
  const node = async (args: Record<string, unknown>): Promise<unknown> => {
    const answer = await call('scene_node', args);
    const payload = parseTextContent(answer);
    assert.notEqual(
      get(answer, 'result', 'isError'),
      true,
      `${String(args['op'])}: ${textOf(answer) ?? JSON.stringify(answer)}`,
    );
    return payload;
  };
  const refusal = async (args: Record<string, unknown>): Promise<string> =>
    textOf(await call('scene_node', args)) ?? '';
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  const at = (entry: unknown, path: string): unknown =>
    get(entry, 'path') === path
      ? entry
      : asArray(get(entry, 'children'))
          .map((child) => at(child, path))
          .find((found) => found !== undefined);
  const flat = (x: number, y: number) => ({ _type: 'Vector2', x, y });
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('regression-test');

    const coin = parseTextContent(await call('scene_tree', { scenePath: 'coin.tscn' }));
    assert.deepEqual(get(coin, 'tree', 'groups'), ['coins'], JSON.stringify(coin));
    const twice = parseTextContent(await call('scene_tree', { scenePath: 'twice.tscn' }));
    assert.deepEqual(get(at(get(twice, 'tree'), 'Coin'), 'groups'), ['coins'], JSON.stringify(twice));
    const grouped = await node({ op: 'set', nodePath: 'Items/Coin1', addGroups: ['pickups'] });
    assert.deepEqual(get(grouped, 'groups'), ['coins', 'pickups'], JSON.stringify(grouped));
    assert.match(fileOf('level.tscn'), /\[node name="Coin1"[^\]]*groups=\["pickups"\]/, fileOf('level.tscn'));
    const read = await node({ op: 'get', nodePath: 'Items/Coin1' });
    assert.deepEqual(
      [get(read, 'groups'), get(read, 'groupsHere')],
      [['coins', 'pickups'], ['pickups']],
      JSON.stringify(read),
    );
    const added = await node({
      op: 'add',
      parentNodePath: 'Items',
      instancePath: 'res://coin.tscn',
      nodeName: 'Coin9',
      addGroups: ['pickups', 'pickups'],
    });
    assert.deepEqual(
      [get(added, 'groups'), get(added, 'groupsHere')],
      [['coins', 'pickups'], ['pickups']],
      `an instance added here is in the group put here, beside its own scene's: ${JSON.stringify(added)}`,
    );
    const chest = await node({
      op: 'add',
      parentNodePath: 'Items',
      nodeType: 'Node2D',
      nodeName: 'Chest',
      addGroups: ['loot'],
    });
    assert.deepEqual(get(chest, 'groups'), ['loot'], JSON.stringify(chest));
    assert.equal(
      get(chest, 'groupsHere'),
      undefined,
      `a node made here has only this scene's: ${JSON.stringify(chest)}`,
    );
    await node({ op: 'delete', nodePath: 'Items/Coin9' });
    await node({ op: 'delete', nodePath: 'Items/Chest' });
    const level = parseTextContent(await call('scene_tree', {}));
    assert.deepEqual(
      [
        get(at(get(level, 'tree'), 'Items/Coin1'), 'groups'),
        get(at(get(level, 'tree'), 'Items/Coin2'), 'groups'),
      ],
      [['coins', 'pickups'], ['coins']],
      JSON.stringify(level),
    );
    assert.equal(get(at(get(level, 'tree'), 'Items'), 'groups'), undefined, JSON.stringify(level));
    assert.equal(
      await refusal({ op: 'set', nodePath: 'Items/Coin1', removeGroups: ['coins'] }),
      'Coin1 is in coins because res://coin.tscn puts it there, and no scene using that one can take it out: ' +
        'remove the group in res://coin.tscn, which takes it out in every scene using that one.',
    );
    assert.equal(
      await refusal({ op: 'set', nodePath: 'Items/Coin1', removeGroups: ['loot'] }),
      'Coin1 is in no group loot. It is in coins, pickups.',
    );
    assert.equal(
      await refusal({ op: 'set', nodePath: 'Items/Coin1', addGroups: ['loot'], removeGroups: ['loot'] }),
      'loot is in both addGroups and removeGroups.',
    );
    assert.equal(
      await refusal({ op: 'set', nodePath: 'Items/Coin1', addGroups: 'loot' }),
      'scene_node takes addGroups as array, not a string.',
    );
    assert.equal(
      await refusal({ op: 'set', nodePath: 'Items/Coin1', addGroups: ['loot', ' '] }),
      `" " names no group: a group's name has something in it besides spaces.`,
    );
    assert.match(fileOf('level.tscn'), /groups=\["pickups"\]/, 'a refused change wrote nothing');
    const ungrouped = await node({ op: 'set', nodePath: 'Items/Coin1', removeGroups: ['pickups'] });
    assert.deepEqual(get(ungrouped, 'groups'), ['coins'], JSON.stringify(ungrouped));
    assert.doesNotMatch(fileOf('level.tscn'), /groups=/, fileOf('level.tscn'));
    const spawn = await node({ op: 'add', nodeName: 'Spawn', nodeType: 'Marker2D', addGroups: ['spawns'] });
    assert.deepEqual(get(spawn, 'groups'), ['spawns'], JSON.stringify(spawn));
    assert.match(fileOf('level.tscn'), /\[node name="Spawn"[^\]]*groups=\["spawns"\]/, fileOf('level.tscn'));

    assert.equal(
      await refusal({ op: 'duplicate', nodePath: 'Items/Coin1', newName: 'Far', index: 9 }),
      'index 9 is not a place among the 6 other children of Items: give 0 to 6, 0 for first.',
    );
    const beside = await node({ op: 'duplicate', nodePath: 'Items/Coin1', newName: 'Coin1b' });
    assert.equal(get(beside, 'index'), 1, JSON.stringify(beside));
    const first = await node({ op: 'duplicate', nodePath: 'Items/Coin2', newName: 'Coin2b', index: 0 });
    assert.equal(get(first, 'index'), 0, JSON.stringify(first));
    const elsewhere = await node({
      op: 'duplicate',
      nodePath: 'Items/Coin1',
      newName: 'Spare',
      parentNodePath: '.',
    });
    assert.equal(get(elsewhere, 'index'), 3, JSON.stringify(elsewhere));
    const order = [...fileOf('level.tscn').matchAll(/\[node name="(\w+)"[^\]]*parent="Items"/g)].map(
      (m) => m[1],
    );
    assert.deepEqual(
      order,
      ['Coin2b', 'Coin1', 'Coin1b', 'Coin2', 'Mark', 'Box', 'Free', 'Raised'],
      fileOf('level.tscn'),
    );

    const mark = await node({ op: 'reparent', nodePath: 'Items/Mark', newParentPath: '.' });
    assert.deepEqual(
      get(mark, 'alsoChanged'),
      { position: { was: flat(5, 5), now: flat(110, 60) }, scale: { was: flat(1, 1), now: flat(2, 2) } },
      JSON.stringify(mark),
    );
    assert.match(
      fileOf('level.tscn'),
      /\[node name="Mark" type="Node2D" parent="\."[^\]]*\]\nposition = Vector2\(110, 60\)\nscale = Vector2\(2, 2\)\n/,
      fileOf('level.tscn'),
    );
    assert.match(fileOf('level.tscn'), /\[node name="Dot" type="Node2D" parent="Mark"/, fileOf('level.tscn'));
    const box = await node({ op: 'reparent', nodePath: 'Items/Box', newParentPath: '.' });
    assert.deepEqual(
      get(box, 'alsoChanged'),
      { position: { was: flat(4, 4), now: flat(108, 58) } },
      JSON.stringify(box),
    );
    const free = await node({ op: 'reparent', nodePath: 'Items/Free', newParentPath: '.' });
    assert.deepEqual(
      [get(free, 'newNodePath'), get(free, 'alsoChanged')],
      ['Free', undefined],
      JSON.stringify(free),
    );
    const tip = await node({ op: 'reparent', nodePath: 'Items/Raised/Tip', newParentPath: '.' });
    assert.deepEqual(
      get(tip, 'alsoChanged'),
      { position: { was: flat(1, 0), now: flat(51, 0) } },
      `a top-level parent places its children by itself: ${JSON.stringify(tip)}`,
    );
    const carried = await node({
      op: 'reparent',
      nodePath: 'Items/Coin2',
      newParentPath: '.',
      keepGlobalTransform: false,
    });
    assert.deepEqual(
      [get(carried, 'newNodePath'), get(carried, 'alsoChanged')],
      ['Coin2', undefined],
      JSON.stringify(carried),
    );
    assert.match(
      fileOf('level.tscn'),
      /\[node name="Coin2" parent="\."[^\]]*\]\nposition = Vector2\(20, 0\)\n/,
    );
    const pin = await node({ op: 'reparent', nodePath: 'Holder/Pin', newParentPath: 'Items' });
    assert.deepEqual(
      get(pin, 'alsoChanged'),
      {
        position: { was: flat(3, 3), now: flat(-48.5, -23.5) },
        scale: { was: flat(1, 1), now: flat(0.5, 0.5) },
      },
      JSON.stringify(pin),
    );
    const among = await node({ op: 'reparent', nodePath: 'Items/Coin1b', newParentPath: 'Items', index: 0 });
    assert.deepEqual([get(among, 'index'), get(among, 'alsoChanged')], [0, undefined], JSON.stringify(among));
    const hand = await node({
      op: 'reparent',
      scenePath: 'world.tscn',
      nodePath: 'Arm/Hand',
      newParentPath: '.',
    });
    assert.deepEqual(
      get(hand, 'alsoChanged'),
      {
        position: {
          was: { _type: 'Vector3', x: 0, y: 1, z: 0 },
          now: { _type: 'Vector3', x: 1, y: 3, z: 3 },
        },
      },
      JSON.stringify(hand),
    );
    assert.match(
      fileOf('world.tscn'),
      /\[node name="Hand" type="Node3D" parent="\."[^\]]*\]\ntransform = Transform3D\(1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 3, 3\)\n/,
    );
    assert.equal(
      get(hand, 'sheared'),
      undefined,
      `a move under a square parent shears nothing: ${JSON.stringify(hand)}`,
    );
    // Kept in place out from under a parent scaled along one axis while it is turned about another,
    // two of the node's axes stop being square, which position, rotation and scale cannot say. One
    // node for each pair of axes, since each pair is a check of its own.
    for (const [path, name] of [
      ['Squash/Turned', 'Turned'],
      ['Squash/Leaned', 'Leaned'],
      ['Tall/Tipped', 'Tipped'],
    ]) {
      const moved = await node({
        op: 'reparent',
        scenePath: 'world.tscn',
        nodePath: path,
        newParentPath: '.',
      });
      assert.ok(
        Object.keys(asObject(get(moved, 'alsoChanged'))).includes('transform'),
        `the transform ${name} holds is in the answer: ${JSON.stringify(moved)}`,
      );
      assert.equal(
        get(moved, 'sheared'),
        `${name} keeps where it is drawn under ., which is scaled unevenly across the way it is turned, so its basis is sheared: no position, rotation and scale describe it, and transform is what it holds. keepGlobalTransform false keeps its own transform instead.`,
      );
    }
    const loose = await node({
      op: 'reparent',
      scenePath: 'world.tscn',
      nodePath: 'Arm/Loose',
      newParentPath: '.',
    });
    assert.equal(get(loose, 'alsoChanged'), undefined, JSON.stringify(loose));
    const finger = await node({
      op: 'reparent',
      scenePath: 'world.tscn',
      nodePath: 'Arm/Lifted/Finger',
      newParentPath: '.',
    });
    assert.deepEqual(
      get(finger, 'alsoChanged'),
      {
        position: {
          was: { _type: 'Vector3', x: 0, y: 1, z: 0 },
          now: { _type: 'Vector3', x: 0, y: 1, z: 5 },
        },
      },
      `a top-level parent places its children by itself: ${JSON.stringify(finger)}`,
    );
    // A headless write puts a node whose script is not a tool back as the file held it wherever the
    // call did not ask for the change, so these moved in the answer and not in the file.
    for (const [path, saved] of [
      [
        'Flat/Walker',
        /\[node name="Walker" type="Node2D" parent="\."[^\]]*\]\nposition = Vector2\(110, 60\)\nscale = Vector2\(2, 2\)\nscript/,
      ],
      [
        'Flat/Card',
        /\[node name="Card" type="Control" parent="\."[^\]]*\]\n(layout_mode = 3\n)?offset_left = 108\.0\noffset_top = 58\.0\noffset_right = 148\.0\noffset_bottom = 98\.0\nscript/,
      ],
      [
        'Deep/Grip',
        /\[node name="Grip" type="Node3D" parent="\."[^\]]*\]\ntransform = Transform3D\(1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 3, 3\)\nscript/,
      ],
    ] as const) {
      const moved = await node({
        op: 'reparent',
        scenePath: 'scripted.tscn',
        nodePath: path,
        newParentPath: '.',
      });
      assert.ok(get(moved, 'alsoChanged') !== undefined, JSON.stringify(moved));
      assert.match(fileOf('scripted.tscn'), saved, `${path}: ${fileOf('scripted.tscn')}`);
    }
    assert.doesNotMatch(fileOf('scripted.tscn'), /modulate|visible/, fileOf('scripted.tscn'));
    // A container lays out its children itself, so the engine gives a Control moved under one the
    // container's layout mode, and the file saves it.
    for (const [name, kept] of [
      ['Close', true],
      ['Open', false],
    ] as const) {
      const contained = await node({
        scenePath: 'panel.tscn',
        op: 'reparent',
        nodePath: name,
        newParentPath: 'Rows',
        keepGlobalTransform: kept,
      });
      assert.deepEqual(
        [get(contained, 'alsoChanged'), get(contained, 'alsoSaved')],
        [{ layout_mode: { was: 0, now: 2 } }, undefined],
        JSON.stringify(contained),
      );
      assert.match(
        fileOf('panel.tscn'),
        new RegExp(`\\[node name="${name}" type="Button" parent="Rows"[^\\]]*\\]\\nlayout_mode = 2\\n`),
        fileOf('panel.tscn'),
      );
    }
    // A copy's connections keep the arguments the original's bind and unbind, and one aimed inside
    // the copied nodes is aimed at the copy.
    await node({
      scenePath: 'panel.tscn',
      op: 'set',
      nodePath: 'Rows/Open',
      properties: { unique_name_in_owner: true },
    });
    const shelf = await node({
      scenePath: 'panel.tscn',
      op: 'duplicate',
      nodePath: 'Rows',
      newName: 'Shelf',
    });
    // The answer named neither the connections the copy got nor the unique name the engine kept for
    // the original.
    assert.deepEqual(
      [get(shelf, 'connectionsCopied'), get(shelf, 'notUnique')],
      [
        [
          {
            sourceNodePath: 'Shelf/Close',
            signalName: 'pressed',
            targetNodePath: '.',
            methodName: '_on_quit',
          },
          {
            sourceNodePath: 'Shelf/Open',
            signalName: 'toggled',
            targetNodePath: 'Shelf',
            methodName: 'queue_sort',
          },
        ],
        ['Shelf/Open'],
      ],
      JSON.stringify(shelf),
    );
    assert.deepEqual(
      [
        ...fileOf('panel.tscn').matchAll(
          /\[node name="(\w+)" type="Button" parent="(\w+)"[^\]]*\]\nunique_name_in_owner = true/g,
        ),
      ].map((m) => `${m[2] ?? ''}/${m[1] ?? ''}`),
      ['Rows/Open'],
      fileOf('panel.tscn'),
    );
    const connections = fileOf('panel.tscn')
      .split('\n')
      .filter((line) => line.startsWith('[connection'));
    assert.deepEqual(
      connections,
      [
        '[connection signal="resized" from="." to="Rows" method="queue_sort"]',
        '[connection signal="pressed" from="Rows/Close" to="." method="_on_quit" flags=6 binds= [3]]',
        '[connection signal="toggled" from="Rows/Open" to="Rows" method="queue_sort" unbinds=1]',
        '[connection signal="pressed" from="Shelf/Close" to="." method="_on_quit" flags=6 binds= [3]]',
        '[connection signal="toggled" from="Shelf/Open" to="Shelf" method="queue_sort" unbinds=1]',
      ],
      fileOf('panel.tscn'),
    );
    // A scene naming a file that is gone loads without it, and a save would drop the reference and
    // the value set from it, so a write is refused until the file is back.
    const trailBefore = fileOf('trail.tscn');
    assert.equal(
      await refusal({ scenePath: 'trail.tscn', op: 'set', nodePath: 'Line', properties: { width: 4 } }),
      'Nothing was written: res://trail.tscn names res://gone.tres, which is not there, so the engine loads the scene without it, and a save would drop it and what is set from it: line 8 on Line, gradient = ExtResource("1_gone"). Put the file back at that path, or change the [ext_resource] line in the scene to one that exists.',
    );
    assert.equal(fileOf('trail.tscn'), trailBefore, 'a refused write wrote nothing');
    writeFileSync(join(project, 'gone.tres'), '[gd_resource type="Gradient" format=3]\n\n[resource]\n');
    await node({ scenePath: 'trail.tscn', op: 'set', nodePath: 'Line', properties: { width: 4 } });
    assert.match(fileOf('trail.tscn'), /^gradient = ExtResource\("[^"]+"\)$/m, fileOf('trail.tscn'));
    assert.match(fileOf('trail.tscn'), /^width = 4\.0$/m, fileOf('trail.tscn'));
    // An entry whose uid names a file the project has loads by the uid, whatever its path says.
    const panelUid = readFileSync(join(project, 'panel.gd.uid'), 'utf8').trim();
    writeFileSync(
      join(project, 'moved.tscn'),
      `[gd_scene format=3]\n\n[ext_resource type="Script" uid="${panelUid}" path="res://old/panel.gd" id="1_panel"]\n\n[node name="Moved" type="Control"]\nscript = ExtResource("1_panel")\n`,
    );
    await node({ scenePath: 'moved.tscn', op: 'set', nodePath: '.', properties: { visible: false } });
    assert.match(fileOf('moved.tscn'), /^script = ExtResource\("[^"]+"\)$/m, fileOf('moved.tscn'));
    // A delete names each connection the file loses with the node: from it, from a node under it,
    // and to it from outside.
    const shelved = await node({ scenePath: 'panel.tscn', op: 'delete', nodePath: 'Rows' });
    assert.deepEqual(
      get(shelved, 'connectionsRemoved'),
      [
        { sourceNodePath: '.', signalName: 'resized', targetNodePath: 'Rows', methodName: 'queue_sort' },
        { sourceNodePath: 'Rows/Close', signalName: 'pressed', targetNodePath: '.', methodName: '_on_quit' },
        {
          sourceNodePath: 'Rows/Open',
          signalName: 'toggled',
          targetNodePath: 'Rows',
          methodName: 'queue_sort',
        },
      ],
      JSON.stringify(shelved),
    );
    assert.deepEqual(
      fileOf('panel.tscn')
        .split('\n')
        .filter((line) => line.startsWith('[connection')),
      connections.slice(3),
      fileOf('panel.tscn'),
    );
    // What such a script changes as a write runs is put back before the file is saved, so the
    // answer says so rather than giving it as a change the file holds.
    const paced = await node({
      scenePath: 'scripted.tscn',
      op: 'set',
      nodePath: 'Pacer',
      properties: { speed: 400 },
    });
    assert.deepEqual(
      [get(paced, 'alsoChanged'), Object.keys(asObject(get(paced, 'setByScript') ?? {}))],
      [undefined, ['modulate']],
      JSON.stringify(paced),
    );
    assert.equal(
      get(paced, 'setByScriptNote'),
      "Pacer's script is not a tool, so it ran in the headless engine that wrote the file, and set modulate as it did. The file does not hold it, as a save from the editor, where the script does not run, would not. The script sets it again when it runs in the game.",
    );
    const spawned = await node({
      scenePath: 'scripted.tscn',
      op: 'add',
      nodeType: 'Node2D',
      nodeName: 'Spawned',
      properties: { script: 'res://drawn.gd' },
    });
    assert.deepEqual(
      [get(spawned, 'alsoChanged'), Object.keys(asObject(get(spawned, 'setByScript') ?? {}))],
      [undefined, ['modulate']],
      `what _init set on an added node: ${JSON.stringify(spawned)}`,
    );
    assert.match(fileOf('scripted.tscn'), /\nspeed = 400\.0\n/, fileOf('scripted.tscn'));
    assert.doesNotMatch(fileOf('scripted.tscn'), /modulate/, fileOf('scripted.tscn'));
    // The text is saved before the script and count, so count's setter replaces it as the scene
    // loads: the copy the write checks loads with x3, which the editor, running no such script, saves
    // over just as this does.
    const retitled = await node({
      scenePath: 'scripted.tscn',
      op: 'set',
      nodePath: 'Tally',
      properties: { text: 'new' },
    });
    assert.deepEqual(
      [get(retitled, 'properties'), get(retitled, 'loadsAs'), get(retitled, 'loadsAsNote')],
      [
        { text: 'new' },
        { text: 'x3' },
        "The file holds text as given, which the editor shows. Tally's script is not a tool, so in the game it runs as the scene loads and changes it to what loadsAs gives.",
      ],
      JSON.stringify(retitled),
    );
    assert.match(
      fileOf('scripted.tscn'),
      /\[node name="Tally"[^\]]*\]\ntext = "new"\n/,
      fileOf('scripted.tscn'),
    );
    // What the script declares and the scene does not store is still refused: the file cannot hold it.
    const unkept = fileOf('scripted.tscn');
    assert.match(
      await refusal({ scenePath: 'scripted.tscn', op: 'set', nodePath: 'Tally', properties: { kept: 5 } }),
      /Nothing was written: Tally\.kept would load from the file as 0: the scene does not keep it/,
    );
    assert.equal(fileOf('scripted.tscn'), unkept, 'and the file was left as it was');
    // A tool script runs as the scene loads in the editor too, so the file holds what was given there
    // as well, and both load what the setter makes of it.
    const dialled = await node({
      scenePath: 'scripted.tscn',
      op: 'set',
      nodePath: 'Dial',
      properties: { text: 'new' },
    });
    assert.deepEqual(
      [get(dialled, 'properties'), get(dialled, 'loadsAs'), get(dialled, 'loadsAsNote')],
      [
        { text: 'new' },
        { text: 'x4' },
        "The file holds text as given. Dial's script runs as the scene loads, in the editor and in the game, and changes it to what loadsAs gives.",
      ],
      JSON.stringify(dialled),
    );
    assert.match(
      fileOf('scripted.tscn'),
      /\[node name="Dial"[^\]]*\]\ntext = "new"\n/,
      fileOf('scripted.tscn'),
    );

    const shared = { scenePath: 'shared.tscn' };
    await node({ ...shared, op: 'duplicate', nodePath: 'Body', newName: 'Body2' });
    const widened = await node({
      ...shared,
      op: 'set',
      nodePath: 'Body2/Hit',
      properties: { 'shape/radius': 20 },
    });
    assert.deepEqual(
      get(widened, 'sharedWith'),
      {
        'shape/radius': [
          { node: 'Body/Hit', property: 'shape' },
          { node: 'Zone', property: 'metadata/rings/1' },
          { node: 'Zone/Edge', property: 'shape' },
        ],
      },
      `the copy shares its original's shape, and so do Zone's list and Edge: ${JSON.stringify(widened)}`,
    );
    assert.equal(
      [...fileOf('shared.tscn').matchAll(/radius = 20\.0/g)].length,
      1,
      `one shape holds the radius for all of them: ${fileOf('shared.tscn')}`,
    );
    const own = await node({ ...shared, op: 'set', nodePath: 'Lone', properties: { 'shape/radius': 3 } });
    assert.deepEqual(
      [get(own, 'properties'), get(own, 'sharedWith')],
      [{ 'shape/radius': 3 }, undefined],
      `a shape no other node holds is shared with nothing: ${JSON.stringify(own)}`,
    );
    const ramp = await node({
      ...shared,
      op: 'set',
      nodePath: 'Wide',
      properties: { 'texture/gradient/interpolation_mode': 1 },
    });
    assert.deepEqual(
      get(ramp, 'sharedWith'),
      { 'texture/gradient/interpolation_mode': [{ node: 'Thin', property: 'texture/gradient' }] },
      `a resource held inside another is found there: ${JSON.stringify(ramp)}`,
    );

    const gone = await node({ op: 'delete', nodePath: 'Items' });
    assert.deepEqual(
      get(gone, 'deletedWithIt'),
      ['Items/Coin1b', 'Items/Coin2b', 'Items/Coin1', 'Items/Raised', 'Items/Pin'],
      JSON.stringify(gone),
    );
    const lone = await node({ op: 'delete', nodePath: 'Spawn' });
    assert.deepEqual(
      [get(lone, 'deletedNodePath'), get(lone, 'deletedWithIt'), get(lone, 'connectionsRemoved')],
      ['Spawn', undefined, undefined],
    );
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/** What `withAnAnimationProject` hands a fixture. */
interface AnimationStage {
  readonly server: ServerProcess;
  readonly project: string;
  /** scene_animation on moves.tscn, unless the arguments name another scene. */
  readonly call: (args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  /** The same call, held to have been written by a headless engine, answered with its payload. */
  readonly written: (args: Record<string, unknown>) => Promise<unknown>;
  readonly fileOf: (file: string) => string;
}

/**
 * scene_animation's writes with no editor, through the server and a real engine, as the other scene
 * tools write. The project every animation fixture starts from, with [param files] written over
 * its own, is imported and handed to [param body], and removed after it whatever [param body] did.
 */
async function withAnAnimationProject(
  godotPath: string,
  files: Readonly<Record<string, string>>,
  body: (stage: AnimationStage) => Promise<void>,
): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-animation-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-animation-engine-rt-'));
  const player = (library: string) =>
    `[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://${library}" id="1_library"]\n` +
    '[ext_resource type="Script" path="res://root.gd" id="2_root"]\n\n' +
    '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n\n' +
    '[sub_resource type="Shader" id="Glow"]\ncode = "shader_type canvas_item;\nuniform float flash = 0.0;\n"\n\n' +
    '[sub_resource type="ShaderMaterial" id="Lit"]\nshader = SubResource("Glow")\n\n' +
    '[node name="Root" type="Node2D"]\nscript = ExtResource("2_root")\n\n' +
    '[node name="Body" type="Sprite2D" parent="."]\nmaterial = SubResource("Lit")\n\n' +
    '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries = {\n&"moves": ExtResource("1_library")\n}\n\n' +
    '[node name="Tree" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
    'anim_player = NodePath("../Player")\n\n[node name="Bare" type="AnimationTree" parent="."]\n';
  const own: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Animation"\n',
    'root.gd':
      'extends Node2D\n\n\nfunc _init() -> void:\n\tposition = Vector2(9, 9)\n\n\n' +
      'func cheer(word: String, times: int = 1) -> void:\n\tprint(word.repeat(times))\n\n\n' +
      'func hold(node: Node) -> void:\n\tprint(node)\n\n\nfunc lean(by: float) -> void:\n\tprint(by)\n',
    'library.tres':
      '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_idle"]\n' +
      'resource_name = "idle"\n\n[resource]\n_data = {\n&"idle": SubResource("Animation_idle")\n}\n',
    'moves.tscn': player('library.tres'),
    'stretched.gd': 'extends Animation\n\n\nfunc _init() -> void:\n\tlength = 3.0\n',
    'stretched.tres':
      '[gd_resource type="AnimationLibrary" format=3]\n\n[ext_resource type="Script" path="res://stretched.gd" id="1_stretched"]\n\n' +
      '[sub_resource type="Animation" id="Animation_long"]\nscript = ExtResource("1_stretched")\nresource_name = "long"\n\n' +
      '[resource]\n_data = {\n&"long": SubResource("Animation_long")\n}\n',
    'stretched.tscn': `${player('stretched.tres')}\n[node name="Root" type="Node" parent="."]\n`,
    'lone.tscn': '[gd_scene format=3]\n\n[node name="Lone" type="Node2D"]\n',
    // A tree two levels from a player that is not its sibling, so the path anim_player holds is
    // joined to the tree's own before the player is read from the file.
    'treed.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://library.tres" id="1_library"]\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="Plays_idle"]\nanimation = &"moves/idle"\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="Plays_gone"]\nanimation = &"moves/gone"\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n' +
      'states/Idle/node = SubResource("Plays_idle")\nstates/Idle/position = Vector2(300, 100)\n' +
      'states/Gone/node = SubResource("Plays_gone")\nstates/Gone/position = Vector2(500, 100)\n\n' +
      '[node name="Root" type="Node2D"]\n\n[node name="Body" type="Node2D" parent="."]\n\n' +
      '[node name="Player" type="AnimationPlayer" parent="Body"]\nlibraries = {\n&"moves": ExtResource("1_library")\n}\n\n' +
      '[node name="Rig" type="Node2D" parent="."]\n\n[node name="Tree" type="AnimationTree" parent="Rig"]\n' +
      'tree_root = SubResource("StateMachine_1")\nanim_player = NodePath("../../Body/Player")\n',
    // Says where its machine is before setting the condition and after, as warnings, which a boot
    // check answers with.
    'machine.gd':
      'extends Node2D\n\nvar _frames: int = 0\n\n\nfunc _process(_delta: float) -> void:\n\t_frames += 1\n' +
      '\tvar tree: AnimationTree = $Tree\n' +
      '\tvar playback: AnimationNodeStateMachinePlayback = tree.get("parameters/playback")\n' +
      '\tif _frames == 4:\n\t\tpush_warning("in %s" % playback.get_current_node())\n' +
      '\t\ttree.set("parameters/conditions/jumped", true)\n' +
      '\telif _frames == 8:\n\t\tpush_warning("then in %s" % playback.get_current_node())\n',
    'machine.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://library.tres" id="1_library"]\n' +
      '[ext_resource type="Script" path="res://machine.gd" id="2_machine"]\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n\n' +
      '[node name="Root" type="Node2D"]\nscript = ExtResource("2_machine")\n\n' +
      '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries = {\n&"moves": ExtResource("1_library")\n}\n\n' +
      '[node name="Tree" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
      'anim_player = NodePath("../Player")\n',
    // A tree whose player is the root, which the joined path names as nothing at all.
    'held.tscn':
      '[gd_scene format=3]\n\n[sub_resource type="AnimationNodeAnimation" id="Plays_gone"]\nanimation = &"gone"\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n' +
      'states/Gone/node = SubResource("Plays_gone")\nstates/Gone/position = Vector2(300, 100)\n\n' +
      '[node name="Player" type="AnimationPlayer"]\n\n[node name="Tree" type="AnimationTree" parent="."]\n' +
      'tree_root = SubResource("StateMachine_1")\nanim_player = NodePath("..")\n',
    // Trees whose anim_player reaches nothing, and a node that is no player.
    'astray.tscn':
      '[gd_scene format=3]\n\n[sub_resource type="AnimationNodeAnimation" id="Plays_idle"]\nanimation = &"idle"\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n' +
      'states/Lost/node = SubResource("Plays_idle")\nstates/Lost/position = Vector2(300, 100)\n\n' +
      '[node name="Root" type="Node2D"]\n\n[node name="Body" type="Node2D" parent="."]\n\n' +
      '[node name="Astray" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
      'anim_player = NodePath("../Missing")\n\n' +
      '[node name="Aside" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
      'anim_player = NodePath("../Body")\n',
    'warned.gd': 'extends Node2D\n',
    'warned.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" uid="uid://kwuaqmq5q26f" path="res://warned.gd" id="1_warned"]\n\n' +
      '[node name="Warned" type="Node2D"]\nscript = ExtResource("1_warned")\n',
  };
  for (const [path, content] of Object.entries({ ...own, ...files })) {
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
  const call = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'scene_animation', arguments: { projectPath: project, scenePath: 'moves.tscn', ...args } },
      240_000,
    );
  const written = async (args: Record<string, unknown>): Promise<unknown> => {
    const answer = await call(args);
    const payload = parseTextContent(answer);
    assert.match(
      text(get(payload, 'writtenBy')),
      /^a headless engine, since no editor serves this project$/,
      `${String(args['op'])}: ${textOf(answer) ?? JSON.stringify(answer)}`,
    );
    return payload;
  };
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('animation-engine');
    await body({ server, project, call, written, fileOf });
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/**
 * scene_node change_type makes a node another class as the editor's Change Type does: the root and
 * a child keep their unique_id, children, groups, script, connections and node values. A narrower
 * class answers what it could not keep, and a script, an instance or the same class is refused.
 */
export async function testANodeChangesItsType(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('change_type regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-change-type-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-change-type-rt-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Types"\n',
    'root.gd':
      'extends Node\n\n@export var aim: Node2D\n@export var seen: Node\n@export var crowd: Array[Node2D] = []\n' +
      '@export var chief: Boss\n\n\n' +
      'func _on_shown(_code: int) -> void:\n\tpass\n',
    'mover.gd': 'extends Node2D\n',
    'boss.gd': 'class_name Boss\nextends Node2D\n',
    'coin.tscn': '[gd_scene format=3]\n\n[node name="Coin" type="Area2D"]\n',
    'child.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://main.tscn" id="1_main"]\n\n' +
      '[node name="Child" instance=ExtResource("1_main")]\n',
    'main.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://root.gd" id="1_root"]\n' +
      '[ext_resource type="Script" path="res://mover.gd" id="2_mover"]\n' +
      '[ext_resource type="PackedScene" path="res://coin.tscn" id="3_coin"]\n' +
      '[ext_resource type="Script" path="res://boss.gd" id="4_boss"]\n\n' +
      '[node name="Main" type="Node" unique_id=111 node_paths=PackedStringArray("aim", "seen", "crowd", "chief")]\n' +
      'script = ExtResource("1_root")\n' +
      'aim = NodePath("Body")\nseen = NodePath("Body")\ncrowd = [NodePath("Body")]\nchief = NodePath("Chief")\n\n' +
      '[node name="Body" type="Node2D" parent="." unique_id=222 groups=["solid"]]\nposition = Vector2(4, 5)\n' +
      'metadata/hp = 3\n\n' +
      '[node name="Leg" type="Node2D" parent="Body" unique_id=333]\n\n' +
      '[node name="Main" type="Node2D" parent="Body/Leg" unique_id=666]\n\n' +
      '[node name="Mover" type="Node2D" parent="." unique_id=444]\nscript = ExtResource("2_mover")\n\n' +
      '[node name="Coin" parent="." unique_id=555 instance=ExtResource("3_coin")]\n\n' +
      '[node name="Chief" type="Node2D" parent="." unique_id=777]\nscript = ExtResource("4_boss")\n\n' +
      '[connection signal="visibility_changed" from="Body" to="." method="_on_shown" binds= [3]]\n' +
      '[connection signal="tree_entered" from="." to="Body" method="set_process" binds= [false]]\n' +
      '[connection signal="ready" from="." to="Body" method="queue_redraw"]\n' +
      '[connection signal="tree_exiting" from="Body" to="Body" method="queue_redraw"]\n' +
      '[connection signal="tree_exited" from="Body" to="Body" method="set_physics_process" binds= [true]]\n',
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
  const call = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      {
        name: 'scene_node',
        arguments: { projectPath: project, scenePath: 'main.tscn', op: 'change_type', ...args },
      },
      240_000,
    );
  const changed = async (args: Record<string, unknown>): Promise<unknown> => {
    const answer = await call(args);
    assert.notEqual(get(answer, 'result', 'isError'), true, textOf(answer) ?? JSON.stringify(answer));
    return parseTextContent(answer);
  };
  const refusal = async (args: Record<string, unknown>): Promise<string> => textOf(await call(args)) ?? '';
  const scene = (): string => readFileSync(join(project, 'main.tscn'), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('change-type');

    const rooted = await changed({ nodePath: '.', nodeType: 'Node2D' });
    assert.deepEqual(
      [get(rooted, 'nodePath'), get(rooted, 'nodeType'), get(rooted, 'wasType'), get(rooted, 'dropped')],
      ['.', 'Node2D', 'Node', undefined],
      JSON.stringify(rooted),
    );
    let file = scene();
    assert.match(
      file,
      /^\[node name="Main" type="Node2D" unique_id=111 node_paths=PackedStringArray\("aim", "seen", "crowd", "chief"\)\]\nscript = ExtResource\(/m,
      file,
    );
    assert.match(file, /^aim = NodePath\("Body"\)$/m, file);
    assert.match(file, /^crowd = \[NodePath\("Body"\)\]$/m, file);
    assert.match(file, /^\[node name="Leg" type="Node2D" parent="Body" unique_id=333\]$/m, file);
    assert.match(
      file,
      /^\[node name="Main" type="Node2D" parent="Body\/Leg" unique_id=666\]$/m,
      `a node named and typed as the root keeps its own id: ${file}`,
    );
    const connections = (): string[] => scene().match(/^\[connection .*$/gm) ?? [];
    const filed = [
      '[connection signal="visibility_changed" from="Body" to="." method="_on_shown" binds= [3]]',
      '[connection signal="tree_entered" from="." to="Body" method="set_process" binds= [false]]',
      '[connection signal="ready" from="." to="Body" method="queue_redraw"]',
      '[connection signal="tree_exiting" from="Body" to="Body" method="queue_redraw"]',
      '[connection signal="tree_exited" from="Body" to="Body" method="set_physics_process" binds= [true]]',
    ];
    assert.deepEqual(
      connections().toSorted(),
      filed.toSorted(),
      'the root keeps the connections from and to it',
    );

    const drawn = await changed({ nodePath: 'Body', nodeType: 'Sprite2D' });
    assert.equal(get(drawn, 'connectionsRemoved'), undefined, JSON.stringify(drawn));
    assert.deepEqual(
      connections().toSorted(),
      filed.toSorted(),
      'a node keeps its connections from, to and to itself, with their binds',
    );
    file = scene();
    assert.match(
      file,
      /^\[node name="Body" type="Sprite2D" parent="\." unique_id=222 groups=\["solid"\]\]\nposition = Vector2\(4, 5\)\nmetadata\/hp = 3$/m,
      `the node keeps its id, groups and values: ${file}`,
    );
    assert.match(file, /^\[node name="Leg" type="Node2D" parent="Body" unique_id=333\]$/m, file);
    assert.match(
      file,
      /^aim = NodePath\("Body"\)\nseen = NodePath\("Body"\)\ncrowd = \[NodePath\("Body"\)\]$/m,
      file,
    );

    const plain = await changed({ nodePath: 'Body', nodeType: 'Node' });
    assert.deepEqual(
      [get(plain, 'dropped'), get(plain, 'cleared')],
      [
        ['position'],
        [
          { nodePath: '.', property: 'aim' },
          { nodePath: '.', property: 'crowd' },
        ],
      ],
      JSON.stringify(plain),
    );
    assert.deepEqual(
      asArray(get(plain, 'connectionsRemoved'))
        .map((one) =>
          ['sourceNodePath', 'signalName', 'targetNodePath', 'methodName']
            .map((key) => String(get(one, key)))
            .join(' '),
        )
        .toSorted(),
      [
        '. ready Body queue_redraw',
        'Body tree_exiting Body queue_redraw',
        'Body visibility_changed . _on_shown',
      ],
      `a Node has neither the signal nor the method: ${JSON.stringify(plain)}`,
    );
    assert.deepEqual(connections().toSorted(), [filed[1], filed[4]], 'those a Node can hold are kept');
    file = scene();
    assert.match(
      file,
      /^\[node name="Body" type="Node" parent="\." unique_id=222 groups=\["solid"\]\]$/m,
      file,
    );
    assert.match(file, /^seen = NodePath\("Body"\)$/m, `an untyped node value keeps the node: ${file}`);
    assert.equal(
      get(plain, 'engine_messages'),
      undefined,
      `nothing set raised an error: ${JSON.stringify(plain)}`,
    );
    assert.match(file, /^metadata\/hp = 3$/m, `metadata goes with any node: ${file}`);
    assert.doesNotMatch(file, /^aim = |^crowd = \[NodePath|^position = Vector2\(4, 5\)/m, file);

    const boss = await changed({ nodePath: 'Body/Leg', nodeType: 'Boss' });
    assert.deepEqual(
      [get(boss, 'nodeType'), get(boss, 'scriptClass'), get(boss, 'engine_messages')],
      ['Node2D', 'Boss', undefined],
      `a class_name type raises no engine error: ${JSON.stringify(boss)}`,
    );
    assert.match(
      scene(),
      /^\[node name="Leg" type="Node2D" parent="Body" unique_id=333\]\nscript = ExtResource\(/m,
    );

    const chief = await changed({ nodePath: 'Chief', nodeType: 'Sprite2D' });
    assert.equal(
      get(chief, 'cleared'),
      undefined,
      `a Boss-typed value still holds it: ${JSON.stringify(chief)}`,
    );
    file = scene();
    assert.match(file, /^chief = NodePath\("Chief"\)$/m, file);
    assert.match(
      file,
      /^\[node name="Chief" type="Sprite2D" parent="\." unique_id=777\]\nscript = ExtResource\(/m,
      file,
    );

    assert.match(
      await refusal({ nodePath: 'Mover', nodeType: 'Node' }),
      /^Mover has the script res:\/\/mover\.gd, which extends Node2D\. A Node does not inherit Node2D\. Change the script's extends line to a class Node inherits, or clear the script with .*\. Then change the type\.$/,
    );
    assert.match(
      await refusal({ nodePath: 'Coin', nodeType: 'Node2D' }),
      /^Coin is an instance of res:\/\/coin\.tscn, whose root gives its type\./,
    );
    assert.match(await refusal({ nodePath: 'Body', nodeType: 'Node' }), /^Body is a Node already\./);
    assert.match(await refusal({ nodePath: 'Body/Leg', nodeType: 'Boss' }), /^Body\/Leg is a Boss already\./);
    assert.match(
      await refusal({ nodePath: 'Mover', nodeType: 'Boss' }),
      /^Mover has the script res:\/\/mover\.gd\. The class_name Boss brings its own\. Clear the script/,
    );
    assert.match(await refusal({ nodePath: 'Body', nodeType: 'Node2DD' }), /^nodeType must be a node class/);
    assert.match(
      await refusal({ scenePath: 'scenes/main.tscn', nodePath: 'Body', nodeType: 'Node2D' }),
      /^Scene not found: res:\/\/scenes\/main\.tscn\. The nearest \.tscn file is res:\/\/main\.tscn\./,
    );
    assert.match(
      await refusal({ scenePath: 'child.tscn', nodePath: '.', nodeType: 'Node3D' }),
      /^The root of res:\/\/child\.tscn takes its type from the scene it inherits\. Change the type there\.$/,
    );
    assert.match(
      await refusal({ scenePath: 'child.tscn', nodePath: 'Body', nodeType: 'Node2D' }),
      /^Body is made by res:\/\/main\.tscn, a scene res:\/\/child\.tscn inherits/,
    );

    // A Control holds arrays typed to NodePath, which a node held in an untyped value walks past.
    const panel = await changed({ nodePath: 'Body', nodeType: 'Control' });
    assert.deepEqual(
      [get(panel, 'nodeType'), get(panel, 'engine_messages')],
      ['Control', undefined],
      `nothing walked raised an error: ${JSON.stringify(panel)}`,
    );
    assert.match(scene(), /^seen = NodePath\("Body"\)$/m, 'the untyped value still holds it');
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/**
 * An animation's tracks, keys and length written with no editor: each op lands in the file that
 * keeps it, and root.gd's _init (position) is not saved by a write that never asked for it.
 */
export async function testAnAnimationsKeysAndLengthAreWrittenWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('animation keys and length without an editor regression skipped (Godot not found)');
    return;
  }
  await withAnAnimationProject(godotPath, {}, async ({ call, written, fileOf }) => {
    const created = await written({
      op: 'create',
      playerNodePath: 'Player',
      animationName: 'spin',
      length: 0.5,
    });
    assert.deepEqual(
      { length: get(created, 'length'), loopMode: get(created, 'loopMode'), step: get(created, 'step') },
      { length: 0.5, loopMode: 'none', step: 0.1 },
      `create answers what it made, as set does: ${JSON.stringify(created)}`,
    );
    const track = await written({
      op: 'add_track',
      playerNodePath: 'Player',
      animationName: 'spin',
      track: {
        type: 'property',
        nodePath: 'Body',
        property: 'rotation',
        keyframes: [
          { time: 0, value: 0 },
          { time: 0.5, value: 3.14 },
        ],
      },
    });
    assert.equal(get(track, 'trackIndex'), 0, JSON.stringify(track));
    const scene = fileOf('moves.tscn');
    // Named in the file as the editor names a new one, which the inspector shows.
    assert.match(
      scene,
      /\[sub_resource type="Animation" id="[^"]+"\]\nresource_name = "spin"\nlength = 0\.5\n/,
      scene,
    );
    assert.match(scene, /&"spin": SubResource/, scene);
    assert.match(scene, /tracks\/0\/path = NodePath\("Body:rotation"\)/, scene);
    const spin = parseTextContent(
      await call({ op: 'read', playerNodePath: 'Player', animationName: 'spin' }),
    );
    assert.equal(asArray(get(spin, 'tracks')).length, 1, JSON.stringify(spin));

    await written({ op: 'create', playerNodePath: 'Player', animationName: 'moves/hop' });
    assert.match(fileOf('library.tres'), /&"hop": SubResource/, fileOf('library.tres'));
    assert.doesNotMatch(
      fileOf('moves.tscn'),
      /"hop"/,
      'an animation of a library kept apart goes in its file',
    );

    await written({ op: 'add_state', animTreePath: 'Tree', stateName: 'Spin', animationName: 'spin' });
    await written({ op: 'add_state', animTreePath: 'Tree', stateName: 'Idle', animationName: 'moves/idle' });
    await written({ op: 'connect_states', animTreePath: 'Tree', fromState: 'Spin', toState: 'Idle' });
    const states = parseTextContent(await call({ op: 'read_states', animTreePath: 'Tree' }));
    const named = asArray(get(states, 'states')).map((state) => get(state, 'stateName'));
    for (const name of ['Spin', 'Idle']) {
      assert.ok(named.includes(name), JSON.stringify(states));
      assert.match(fileOf('moves.tscn'), new RegExp(`states/${name}/node = SubResource`));
    }
    assert.equal(asArray(get(states, 'transitions')).length, 1, JSON.stringify(states));
    assert.doesNotMatch(fileOf('moves.tscn'), /position = Vector2\(9, 9\)/, 'what _init set is not saved');

    // A second add_track on the path keys the track that animates it, as the editor keys a property
    // it already animates, rather than laying a second track over the first. A key past the end is
    // written and named, since it never plays.
    assert.equal(get(track, 'pastLength'), undefined, JSON.stringify(track));
    const rotation = (keyframes: unknown[]) => ({
      op: 'add_track',
      playerNodePath: 'Player',
      animationName: 'spin',
      track: { type: 'property', nodePath: 'Body', property: 'rotation', keyframes },
    });
    const more = await written(
      rotation([
        { time: 0.25, value: 1.5 },
        { time: 2, value: 6 },
      ]),
    );
    assert.deepEqual(
      [get(more, 'trackIndex'), get(more, 'existingTrack'), get(more, 'keysAdded'), get(more, 'keys')],
      [0, true, 2, 4],
      JSON.stringify(more),
    );
    assert.equal(
      get(more, 'pastLength'),
      'spin is 0.5 s long, and this key is past its end, where it never plays: Body:rotation at 2 s. It is kept, and scene_animation set with a longer length plays it.',
    );
    assert.doesNotMatch(fileOf('moves.tscn'), /tracks\/1\//, `one track: ${fileOf('moves.tscn')}`);
    assert.equal(
      textOf(await call(rotation([{ time: 0.5, value: 1 }]))),
      'Track 0 already animates Body:rotation and has a key at 0.5 s, which keyframes[0] would replace. Nothing was written. replaceKeys true replaces it.',
    );
    assert.match(
      fileOf('moves.tscn'),
      /"values": \[0\.0, 1\.5, 3\.14, 6\.0\]/,
      'the refused call wrote nothing',
    );
    // A property the node lacks is refused with the ones it has nearest, as a misspelt one usually
    // is among them.
    const rotaton = rotation([{ time: 0.1, value: 1 }]);
    assert.equal(
      textOf(await call({ ...rotaton, track: { ...rotaton.track, property: 'rotaton' } })),
      'Sprite2D has no property rotaton. The nearest it has are rotation, global_rotation.',
    );
    // Godot's own form for a property track's path names the property after a colon. A property
    // given beside it that disagrees is refused, and so is a colon on a method track.
    const colonForm = {
      op: 'add_track',
      playerNodePath: 'Player',
      animationName: 'spin',
      track: { type: 'property', nodePath: 'Body:rotation', keyframes: [{ time: 0.05, value: 0.2 }] },
    };
    const colonKeyed = await written(colonForm);
    assert.deepEqual(
      [get(colonKeyed, 'trackIndex'), get(colonKeyed, 'existingTrack'), get(colonKeyed, 'keys')],
      [0, true, 5],
      JSON.stringify(colonKeyed),
    );
    assert.equal(
      textOf(await call({ ...colonForm, track: { ...colonForm.track, property: 'scale' } })),
      'track.nodePath names the property rotation after its colon and track.property names scale. Give one.',
    );
    assert.equal(
      textOf(
        await call({
          ...colonForm,
          track: { type: 'method', nodePath: 'Body:rotation', method: 'hide', keyframes: [{ time: 0.3 }] },
        }),
      ),
      'track.nodePath names rotation after its colon, and only a property track has a property.',
    );
    // Only the keys a call writes are judged against the length: the key at 2 s was named again on
    // every later call to the track, as though the one just written were past the end.
    const inside = await written(rotation([{ time: 0.1, value: 0.5 }]));
    assert.deepEqual(
      [get(inside, 'keys'), get(inside, 'pastLength')],
      [6, undefined],
      JSON.stringify(inside),
    );
    // replaceKeys is how one key's value changes: it takes the old key's place, which is named with
    // what it held, beside a key at a new time.
    const replacedKey = await written({
      ...rotation([
        { time: 0.5, value: 1 },
        { time: 0.2, value: 2 },
      ]),
      replaceKeys: true,
    });
    assert.deepEqual(
      [
        get(replacedKey, 'keysReplaced'),
        get(replacedKey, 'keysAdded'),
        get(replacedKey, 'keys'),
        get(replacedKey, 'existingTrack'),
      ],
      [[{ time: 0.5, was: 3.14 }], 1, 7, true],
      JSON.stringify(replacedKey),
    );
    assert.match(
      fileOf('moves.tscn'),
      /"times": PackedFloat32Array\(0, 0\.05, 0\.1, 0\.2, 0\.25, 0\.5, 2\),[\s\S]*?"values": \[0\.0, 0\.2, 0\.5, 2\.0, 1\.5, 1\.0, 6\.0\]/,
      fileOf('moves.tscn'),
    );

    const shorter = await written({
      op: 'set',
      playerNodePath: 'Player',
      animationName: 'spin',
      length: 0.25,
      loopMode: 'linear',
    });
    assert.deepEqual(
      [get(shorter, 'length'), get(shorter, 'loopMode')],
      [0.25, 'linear'],
      JSON.stringify(shorter),
    );
    assert.equal(get(shorter, 'step'), 0.1, 'and the step it was made with stays, as it was written');
    assert.equal(
      get(shorter, 'pastLength'),
      'spin is 0.25 s long, and these keys are past its end, where they never play: Body:rotation at 0.5 s, Body:rotation at 2 s. They are kept, and scene_animation set with a longer length plays them.',
      'set judges every key, the earlier ones too',
    );
    assert.match(fileOf('moves.tscn'), /\nlength = 0\.25\nloop_mode = 1\n/, fileOf('moves.tscn'));
    const longer = await written({ op: 'set', playerNodePath: 'Player', animationName: 'spin', length: 2 });
    assert.equal(get(longer, 'pastLength'), undefined, 'a key at the very end plays');
    assert.equal(get(longer, 'loopMode'), 'linear', 'what set was not given stays');
    for (const [args, refusal] of [
      [{}, 'set changes length, loopMode or step, and was given none of them.'],
      [{ length: 0 }, "length is the animation's length in seconds, more than 0, and 0 is not."],
      [{ step: -0.5 }, 'step is the keyframe snap in seconds, 0 or more, and -0.5 is not.'],
    ] as const) {
      assert.equal(
        textOf(await call({ op: 'set', playerNodePath: 'Player', animationName: 'spin', ...args })),
        refusal,
      );
    }
    // An animation keeps its length and step as 32-bit floats, as it keeps key times, so each is
    // answered as the decimal it was written as rather than the nearest double to the float:
    // neither 0.7 nor 0.3 is one.
    const beat = await written({
      op: 'create',
      playerNodePath: 'Player',
      animationName: 'beat',
      length: 0.7,
    });
    assert.equal(get(beat, 'length'), 0.7, JSON.stringify(beat));
    const stepped = await written({ op: 'set', playerNodePath: 'Player', animationName: 'beat', step: 0.3 });
    assert.deepEqual([get(stepped, 'length'), get(stepped, 'step')], [0.7, 0.3], JSON.stringify(stepped));
    const beatRead = parseTextContent(
      await call({ op: 'read', playerNodePath: 'Player', animationName: 'beat' }),
    );
    assert.deepEqual([get(beatRead, 'length'), get(beatRead, 'step')], [0.7, 0.3], JSON.stringify(beatRead));
    const listed = asArray(
      get(parseTextContent(await call({ op: 'read', playerNodePath: 'Player' })), 'animations'),
    );
    assert.deepEqual(
      listed
        .filter((entry) => get(entry, 'animationName') === 'beat')
        .map((entry) => [get(entry, 'length'), get(entry, 'step')]),
      [[0.7, 0.3]],
      JSON.stringify(listed),
    );
    await written({ op: 'remove', playerNodePath: 'Player', animationName: 'beat' });

    // A new track is made as the editor makes one: discrete unless the editor blends the declared
    // type of the property's last name, so a bool changes at its key rather than halfway to it, and
    // as the RESET animation's track for the same property when there is one.
    await written({ op: 'create', playerNodePath: 'Player', animationName: 'show', length: 1.5 });
    const keyed = async (
      property: string,
      value: unknown,
      extra: Record<string, unknown> = {},
      animationName = 'show',
    ): Promise<unknown> =>
      await written({
        op: 'add_track',
        playerNodePath: 'Player',
        animationName,
        track: { type: 'property', nodePath: 'Body', property, keyframes: [{ time: 0, value }], ...extra },
      });
    await written({ op: 'create', playerNodePath: 'Player', animationName: 'RESET' });
    assert.equal(
      get(await keyed('flip_h', false, { update: 'continuous' }, 'RESET'), 'update'),
      'continuous',
    );
    const made = [
      await keyed('visible', false),
      await keyed('modulate', { _type: 'Color', r: 1, g: 1, b: 1, a: 0 }),
      await keyed('position:x', 0),
      await keyed('frame', 0),
      await keyed('z_index', 0, { update: 'continuous' }),
      await keyed('flip_h', false),
      // A shader parameter's float read as no declared type, since the engine's walk of the path
      // took the parameter into the material it reached.
      await keyed('material:shader_parameter/flash', 1),
      await keyed('material:resource_local_to_scene', true),
    ];
    assert.deepEqual(
      made.map((answer) => get(answer, 'update')),
      [
        'discrete',
        'continuous',
        'discrete',
        'discrete',
        'continuous',
        'continuous',
        'continuous',
        'discrete',
      ],
      JSON.stringify(made),
    );
    const show = parseTextContent(
      await call({ op: 'read', playerNodePath: 'Player', animationName: 'show' }),
    );
    assert.deepEqual(
      asArray(get(show, 'tracks')).map((each) => [get(each, 'property'), get(each, 'update')]),
      [
        ['visible', 'discrete'],
        ['modulate', 'continuous'],
        ['position:x', 'discrete'],
        ['frame', 'discrete'],
        ['z_index', 'continuous'],
        ['flip_h', 'continuous'],
        ['material:shader_parameter/flash', 'continuous'],
        ['material:resource_local_to_scene', 'discrete'],
      ],
      JSON.stringify(show),
    );
    assert.match(
      fileOf('moves.tscn'),
      /tracks\/0\/path = NodePath\("Body:visible"\)[\s\S]*?"update": 1,/,
      fileOf('moves.tscn'),
    );
    assert.equal(
      textOf(
        await call({
          op: 'add_track',
          playerNodePath: 'Player',
          animationName: 'show',
          track: { type: 'property', nodePath: 'Body', property: 'scale', update: 'smooth', keyframes: [] },
        }),
      ),
      'scene_animation takes track.update as one of continuous, discrete, capture, not "smooth".',
    );
  });
}

/**
 * An animation renamed and removed with no editor, in the player's own library and in one kept
 * apart, and a library made for an animation named into it. A library in its own file whose
 * animation carries a script that is not a tool is refused, since that file is saved without being
 * compared with its text.
 */
export async function testAnAnimationIsRenamedAndRemovedWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('animation rename and removal without an editor regression skipped (Godot not found)');
    return;
  }
  // The player's own library holds spin, which Tree's Spin state plays, and the library kept apart
  // holds idle and hop, so a rename has an autoplay, a state and a second library to keep in step.
  const files = {
    'moves.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://library.tres" id="1_library"]\n' +
      '[ext_resource type="Script" path="res://root.gd" id="2_root"]\n\n' +
      '[sub_resource type="Animation" id="Animation_1"]\nresource_name = "spin"\nlength = 2.0\n\n' +
      '[sub_resource type="AnimationLibrary" id="AnimationLibrary_1"]\n_data = {\n&"spin": SubResource("Animation_1")\n}\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="Plays_1"]\nanimation = &"spin"\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n' +
      'states/Spin/node = SubResource("Plays_1")\nstates/Spin/position = Vector2(300, 100)\n\n' +
      '[node name="Root" type="Node2D"]\nscript = ExtResource("2_root")\n\n' +
      '[node name="Body" type="Sprite2D" parent="."]\n\n' +
      '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries = {\n&"": SubResource("AnimationLibrary_1"),\n' +
      '&"moves": ExtResource("1_library")\n}\n\n' +
      '[node name="Tree" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
      'anim_player = NodePath("../Player")\n\n[node name="Bare" type="AnimationTree" parent="."]\n',
    'library.tres':
      '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_idle"]\n' +
      'resource_name = "idle"\n\n[sub_resource type="Animation" id="Animation_hop"]\nresource_name = "hop"\n\n' +
      '[resource]\n_data = {\n&"hop": SubResource("Animation_hop"),\n&"idle": SubResource("Animation_idle")\n}\n',
  };
  await withAnAnimationProject(godotPath, files, async ({ server, project, call, written, fileOf }) => {
    // A rename takes the player's autoplay and the state that plays it along: a state naming an
    // animation the player lacks plays nothing.
    const autoplay = await server.request(
      'tools/call',
      {
        name: 'scene_node',
        arguments: {
          projectPath: project,
          scenePath: 'moves.tscn',
          op: 'set',
          nodePath: 'Player',
          properties: { autoplay: 'spin' },
        },
      },
      240_000,
    );
    assert.match(fileOf('moves.tscn'), /autoplay = &"spin"/, textOf(autoplay) ?? '');
    const renamed = await written({
      op: 'rename',
      playerNodePath: 'Player',
      animationName: 'spin',
      newName: 'turn',
    });
    assert.deepEqual(
      [
        get(renamed, 'animationName'),
        get(renamed, 'was'),
        get(renamed, 'autoplay'),
        get(renamed, 'statesFollowed'),
      ],
      ['turn', 'spin', 'turn', [{ animTreePath: 'Tree', state: 'Spin' }]],
      JSON.stringify(renamed),
    );
    const afterRename = fileOf('moves.tscn');
    assert.match(afterRename, /&"turn": SubResource/, afterRename);
    assert.match(afterRename, /autoplay = &"turn"/, afterRename);
    assert.match(afterRename, /animation = &"turn"/, afterRename);
    // The animation's own name too, as the editor's rename sets it: the library's key alone left
    // resource_name on the old name.
    assert.match(afterRename, /resource_name = "turn"/, afterRename);
    assert.doesNotMatch(afterRename, /"spin"/, afterRename);
    for (const [args, refusal] of [
      [
        { animationName: 'turn', newName: 'moves/turn' },
        'rename keeps an animation in its library (the default one), so newName is its name there, with no library before a slash.',
      ],
      [{ animationName: 'turn', newName: 'a:b' }, "An animation's name cannot hold : , or [, and a:b does."],
      [{ animationName: 'moves/hop', newName: 'idle' }, 'Player already has an animation moves/idle.'],
      [
        { animationName: 'spin', newName: 'twirl' },
        'Player has no animation spin. It has: moves/hop, moves/idle, turn.',
      ],
    ] as const) {
      assert.equal(textOf(await call({ op: 'rename', playerNodePath: 'Player', ...args })), refusal);
    }
    // In a library kept apart, the rename is saved in its file, and the library may be named.
    await written({
      op: 'rename',
      playerNodePath: 'Player',
      animationName: 'moves/hop',
      newName: 'moves/leap',
    });
    assert.match(fileOf('library.tres'), /&"leap": SubResource/, fileOf('library.tres'));

    const removed = await written({ op: 'remove', playerNodePath: 'Player', animationName: 'turn' });
    assert.deepEqual(
      [get(removed, 'removed'), get(removed, 'autoplayCleared'), get(removed, 'statesPlayingNothing')],
      ['turn', true, [{ animTreePath: 'Tree', state: 'Spin' }]],
      JSON.stringify(removed),
    );
    const afterRemove = fileOf('moves.tscn');
    assert.doesNotMatch(afterRemove, /&"turn": SubResource|autoplay = /, afterRemove);
    assert.equal(
      textOf(await call({ op: 'remove', playerNodePath: 'Player', animationName: 'turn' })),
      'Player has no animation turn. It has: moves/idle, moves/leap.',
    );
    // A library named before the slash that the player lacks is made, since no op makes one.
    const kit = await written({ op: 'create', playerNodePath: 'Player', animationName: 'kit/walk' });
    assert.deepEqual(
      [get(kit, 'animationName'), get(kit, 'libraryMade')],
      ['kit/walk', 'kit'],
      JSON.stringify(kit),
    );
    // The library is the call's own change, so it is not among the lines it did not ask for.
    assert.equal(get(kit, 'alsoSaved'), undefined, JSON.stringify(kit));
    assert.match(
      fileOf('moves.tscn'),
      /\nlibraries\/kit = SubResource\("AnimationLibrary_/,
      fileOf('moves.tscn'),
    );
    assert.match(fileOf('moves.tscn'), /&"walk": SubResource\("Animation_/, fileOf('moves.tscn'));
    const again = await written({ op: 'create', playerNodePath: 'Player', animationName: 'kit/run' });
    assert.equal(get(again, 'libraryMade'), undefined, JSON.stringify(again));
    assert.equal(
      get(await written({ op: 'create', playerNodePath: 'Player', animationName: 'stand' }), 'libraryMade'),
      undefined,
      'the default library the player already has is not made again',
    );
    for (const [animationName, refusal] of [
      [
        'kit/a/b',
        'kit/a/b names a library and an animation in it with one slash, as moves/walk. A library holds no libraries.',
      ],
      ['kit/a:b', "An animation's name cannot hold : , or [, and kit/a:b does."],
      ['/walk', "/walk leaves the library's or the animation's name empty."],
      ['kit/', "kit/ leaves the library's or the animation's name empty."],
    ] as const) {
      assert.equal(textOf(await call({ op: 'create', playerNodePath: 'Player', animationName })), refusal);
    }
    assert.doesNotMatch(fileOf('moves.tscn'), /libraries\/a |&"a"|&"b"/, 'and nothing of them is written');

    const before = fileOf('stretched.tres');
    const scripted =
      textOf(
        await call({
          op: 'create',
          scenePath: 'stretched.tscn',
          playerNodePath: 'Player',
          animationName: 'moves/new',
        }),
      ) ?? '';
    assert.match(
      scripted,
      /^Nothing was written: res:\/\/stretched\.tres holds a resource with a script that is not a tool/,
      scripted,
    );
    assert.equal(fileOf('stretched.tres'), before, 'and the library file is as it was');
  });
}

/**
 * A scene_animation call whose player or tree is not where its path leads, with no editor, is told
 * how paths are read, where the path left the scene, and where the scene keeps the node it wanted.
 */
export async function testAnAnimationNodeNotFoundIsToldWhereToLook(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('animation node not found without an editor regression skipped (Godot not found)');
    return;
  }
  await withAnAnimationProject(godotPath, {}, async ({ server, project, call }) => {
    // A path from the root's own name, as a tree lists the root, is answered with how paths are read:
    // by a write, by a read with no editor, and by the scene tools, which share the sentence.
    const fromRoot =
      'AnimationPlayer not found at: Root/Player. Paths go from the root, Root, whose own path is ".", so this one is "Player". The scene\'s AnimationPlayer is at "Player".';
    for (const op of ['create', 'read']) {
      assert.equal(
        textOf(await call({ op, playerNodePath: 'Root/Player', animationName: 'more' })),
        fromRoot,
        `${op} from the root's name`,
      );
    }
    assert.equal(
      textOf(await call({ op: 'read', playerNodePath: 'Nowhere/Player' })),
      'AnimationPlayer not found at: Nowhere/Player. The root, Root, has no Nowhere. Its children are Body, Player, Tree, Bare. The scene\'s AnimationPlayer is at "Player".',
      'and a path that is simply wrong is told where it leaves the scene, with no word of the root',
    );
    // A root with a child of its own name: there the path names that child, which has no player.
    for (const op of ['create', 'read']) {
      assert.equal(
        textOf(
          await call({
            op,
            scenePath: 'stretched.tscn',
            playerNodePath: 'Root/Player',
            animationName: 'more',
          }),
        ),
        'AnimationPlayer not found at: Root/Player. Root has no Player. It has no children. The scene\'s AnimationPlayer is at "Player".',
        `${op} under a child named like the root`,
      );
    }
    // A path that reaches a node of another class is told what is there and where the scene keeps
    // the kind asked for, by a write and by a read with no editor, which find the node apart.
    for (const op of ['create', 'read']) {
      assert.equal(
        textOf(await call({ op, playerNodePath: 'Body', animationName: 'more' })),
        'AnimationPlayer not found at: Body. The node at "Body" is a Sprite2D, not an AnimationPlayer. The scene\'s AnimationPlayer is at "Player".',
        `${op} at a node of another class`,
      );
      assert.equal(
        textOf(await call({ op, scenePath: 'lone.tscn', playerNodePath: '.', animationName: 'more' })),
        'AnimationPlayer not found at: . The node at "." is a Node2D, not an AnimationPlayer. The scene holds no AnimationPlayer. scene_node add with nodeType AnimationPlayer puts one in it.',
        `${op} in a scene with no player`,
      );
    }
    for (const args of [
      { op: 'add_state', stateName: 'More', animationName: 'spin' },
      { op: 'read_states' },
    ]) {
      const op = args.op;
      assert.equal(
        textOf(await call({ ...args, animTreePath: 'Player' })),
        'AnimationTree not found at: Player. The node at "Player" is an AnimationPlayer, not an AnimationTree. The scene\'s AnimationTrees are at "Tree", "Bare".',
        `${op} at a player, where a tree was asked for`,
      );
    }
    // Each load of a scene prints the engine's warnings about the file again, so a read that loaded
    // it four times repeated a stale uid four times beneath its answer.
    const warned = await call({ op: 'read', scenePath: 'warned.tscn', playerNodePath: '.' });
    const warnedContent = asArray(get(warned, 'result', 'content'));
    assert.equal(
      text(get(warnedContent[0], 'text')),
      'AnimationPlayer not found at: . The node at "." is a Node2D, not an AnimationPlayer. The scene holds no AnimationPlayer. scene_node add with nodeType AnimationPlayer puts one in it.',
      JSON.stringify(warned),
    );
    const extras: unknown = JSON.parse(text(get(warnedContent[1], 'text')));
    const warnings = asArray(get(extras, 'engine_messages')).filter((entry) =>
      text(get(entry, 'text')).includes('invalid UID: uid://kwuaqmq5q26f'),
    );
    assert.equal(warnings.length, 1, `the stale uid is told once: ${JSON.stringify(warnedContent)}`);
    const asParent = await server.request(
      'tools/call',
      {
        name: 'scene_node',
        arguments: {
          projectPath: project,
          scenePath: 'moves.tscn',
          op: 'add',
          nodeType: 'Node',
          nodeName: 'Late',
          parentNodePath: 'Root',
        },
      },
      240_000,
    );
    assert.equal(
      textOf(asParent),
      'Parent node not found: Root. Paths go from the root, Root, whose own path is ".".',
      JSON.stringify(asParent),
    );
  });
}

/**
 * A state machine written with no editor: states and transitions in and out, each state saying
 * whether the player its tree points at has the animation it plays, and a tree with no root or no
 * player told what it lacks.
 */
export async function testAStateMachineIsWrittenWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('state machine without an editor regression skipped (Godot not found)');
    return;
  }
  // Tree as a rename and a removal leave it: Spin plays turn, which the player no longer has, Idle
  // plays moves/idle, and Spin goes to Idle. The library kept apart holds idle and leap.
  const files = {
    'moves.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://library.tres" id="1_library"]\n' +
      '[ext_resource type="Script" path="res://root.gd" id="2_root"]\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="Plays_1"]\nanimation = &"turn"\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="Plays_2"]\nanimation = &"moves/idle"\n\n' +
      '[sub_resource type="AnimationNodeStateMachineTransition" id="Transition_1"]\nadvance_mode = 2\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n' +
      'states/Spin/node = SubResource("Plays_1")\nstates/Spin/position = Vector2(300, 100)\n' +
      'states/Idle/node = SubResource("Plays_2")\nstates/Idle/position = Vector2(500, 100)\n' +
      'transitions = ["Spin", "Idle", SubResource("Transition_1")]\n\n' +
      '[node name="Root" type="Node2D"]\nscript = ExtResource("2_root")\n\n' +
      '[node name="Body" type="Sprite2D" parent="."]\n\n' +
      '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries = {\n&"moves": ExtResource("1_library")\n}\n\n' +
      '[node name="Tree" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
      'anim_player = NodePath("../Player")\n\n[node name="Bare" type="AnimationTree" parent="."]\n',
    'library.tres':
      '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_idle"]\n' +
      'resource_name = "idle"\n\n[sub_resource type="Animation" id="Animation_leap"]\nresource_name = "leap"\n\n' +
      '[resource]\n_data = {\n&"idle": SubResource("Animation_idle"),\n&"leap": SubResource("Animation_leap")\n}\n',
  };
  await withAnAnimationProject(godotPath, files, async ({ server, project, call, written, fileOf }) => {
    const bare = textOf(await call({ op: 'read_states', animTreePath: 'Bare' })) ?? '';
    assert.match(
      bare,
      /^The AnimationTree has no tree_root\. Give it one with scene_node set: tree_root \{"_type": "AnimationNodeStateMachine"\} builds one into the scene, and the res:\/\/ path of one made with resource_edit create keeps it in a file of its own\./,
      bare,
    );
    // The first remedy the refusal offers, taken as it is written.
    const rooted = await server.request(
      'tools/call',
      {
        name: 'scene_node',
        arguments: {
          projectPath: project,
          scenePath: 'moves.tscn',
          nodePath: 'Bare',
          op: 'set',
          properties: { tree_root: { _type: 'AnimationNodeStateMachine' } },
        },
      },
      240_000,
    );
    assert.ok(parseTextContent(rooted) !== null, textOf(rooted) ?? JSON.stringify(rooted));
    const lone = await written({
      op: 'add_state',
      animTreePath: 'Bare',
      stateName: 'Lone',
      animationName: 'moves/idle',
    });
    const playerless =
      'The AnimationTree has no anim_player, so no state plays anything until scene_node set points anim_player at one.';
    assert.deepEqual([get(lone, 'animationFound'), get(lone, 'animationMissing')], [false, playerless]);

    // A state whose animation the player lacks is written, as the editor writes one, and says so.
    const early = await written({
      op: 'add_state',
      animTreePath: 'Tree',
      stateName: 'Early',
      animationName: 'moves/idel',
    });
    assert.equal(get(early, 'animationFound'), false, JSON.stringify(early));
    assert.equal(
      get(early, 'animationMissing'),
      'The AnimationPlayer at Player has no animation moves/idel yet, so the state plays nothing until it has one. The nearest it has are moves/idle, moves/leap.',
    );
    const laidOut = parseTextContent(await call({ op: 'read_states', animTreePath: 'Tree' }));
    const stateOf = (read: unknown, name: string): unknown =>
      asArray(get(read, 'states')).find((state) => get(state, 'stateName') === name);
    // Read says what add_state said, as a state naming an animation the player lacks plays nothing.
    assert.deepEqual(
      stateOf(laidOut, 'Early'),
      {
        stateName: 'Early',
        type: 'AnimationNodeAnimation',
        animationName: 'moves/idel',
        animationFound: false,
        animationMissing: get(early, 'animationMissing'),
      },
      JSON.stringify(laidOut),
    );
    assert.deepEqual(
      stateOf(laidOut, 'Idle'),
      {
        stateName: 'Idle',
        type: 'AnimationNodeAnimation',
        animationName: 'moves/idle',
        animationFound: true,
      },
      JSON.stringify(laidOut),
    );
    assert.equal(get(stateOf(laidOut, 'Spin'), 'animationFound'), false, 'turn was removed');
    const loneRead = parseTextContent(await call({ op: 'read_states', animTreePath: 'Bare' }));
    assert.deepEqual(
      [get(stateOf(loneRead, 'Lone'), 'animationFound'), get(stateOf(loneRead, 'Lone'), 'animationMissing')],
      [false, playerless],
      `a tree with no player says so: ${JSON.stringify(loneRead)}`,
    );
    const until = 'so no state plays anything until scene_node set points anim_player at one.';
    for (const [tree, said] of [
      ['Astray', `The AnimationTree's anim_player ../Missing reaches no node, ${until}`],
      [
        'Aside',
        `The AnimationTree's anim_player ../Body reaches Body, a Node2D rather than an AnimationPlayer, ${until}`,
      ],
    ] as const) {
      const astray = parseTextContent(
        await call({ op: 'read_states', scenePath: 'astray.tscn', animTreePath: tree }),
      );
      assert.deepEqual(
        [get(stateOf(astray, 'Lost'), 'animationFound'), get(stateOf(astray, 'Lost'), 'animationMissing')],
        [false, said],
        JSON.stringify(astray),
      );
    }
    const treed = parseTextContent(
      await call({ op: 'read_states', scenePath: 'treed.tscn', animTreePath: 'Rig/Tree' }),
    );
    assert.deepEqual(
      [get(stateOf(treed, 'Idle'), 'animationFound'), get(stateOf(treed, 'Idle'), 'animationMissing')],
      [true, undefined],
      JSON.stringify(treed),
    );
    assert.equal(get(stateOf(treed, 'Gone'), 'animationFound'), false, JSON.stringify(treed));
    const held = parseTextContent(
      await call({ op: 'read_states', scenePath: 'held.tscn', animTreePath: 'Tree' }),
    );
    assert.equal(
      get(stateOf(held, 'Gone'), 'animationMissing'),
      'The AnimationPlayer at . has no animation gone yet, so the state plays nothing until it has one.',
      JSON.stringify(held),
    );
    assert.match(
      text(get(stateOf(treed, 'Gone'), 'animationMissing')),
      /^The AnimationPlayer at Body\/Player has no animation moves\/gone yet, so the state plays nothing until it has one\./,
      JSON.stringify(treed),
    );
    const found = await written({
      op: 'add_state',
      animTreePath: 'Tree',
      stateName: 'Rest',
      animationName: 'moves/idle',
    });
    assert.deepEqual([get(found, 'animationFound'), get(found, 'animationMissing')], [true, undefined]);
    assert.match(readFileSync(join(project, 'moves.tscn'), 'utf8'), /^states\/Lone\/node = SubResource\(/m);

    // A transition and a state come out as they went in, a state with every transition leaving or
    // reaching it, which the engine drops with it and the answer names.
    for (const [fromState, toState] of [
      ['Idle', 'Rest'],
      ['Rest', 'Idle'],
      ['Start', 'Rest'],
    ]) {
      await written({ op: 'connect_states', animTreePath: 'Tree', fromState, toState });
    }
    for (const [args, refusal] of [
      [
        { op: 'disconnect_states', fromState: 'Idle', toState: 'Early' },
        'There is no transition from Idle to Early. The ones leaving Idle go to Rest.',
      ],
      [
        { op: 'disconnect_states', fromState: 'Early', toState: 'Idle' },
        'There is no transition from Early to Idle. None leaves Early.',
      ],
      [
        { op: 'remove_state', stateName: 'Start' },
        'Start is part of every state machine, so it cannot be removed.',
      ],
      [
        { op: 'remove_state', stateName: 'End' },
        'End is part of every state machine, so it cannot be removed.',
      ],
      [
        { op: 'remove_state', stateName: 'Rets' },
        'The state machine has no state named Rets. Its states are Early, End, Idle, Rest, Spin, Start.',
      ],
    ] as const) {
      assert.equal(textOf(await call({ ...args, animTreePath: 'Tree' })), refusal, JSON.stringify(args));
    }
    const disconnected = await written({
      op: 'disconnect_states',
      animTreePath: 'Tree',
      fromState: 'Spin',
      toState: 'Idle',
    });
    assert.deepEqual(
      get(disconnected, 'removed'),
      { from: 'Spin', to: 'Idle' },
      JSON.stringify(disconnected),
    );
    assert.doesNotMatch(fileOf('moves.tscn'), /"Spin", "Idle"/, fileOf('moves.tscn'));
    assert.match(fileOf('moves.tscn'), /"Idle", "Rest"/, 'and the transitions not named stay');
    const gone = await written({ op: 'remove_state', animTreePath: 'Tree', stateName: 'Rest' });
    assert.deepEqual(
      [get(gone, 'removed'), get(gone, 'transitionsRemoved')],
      [
        'Rest',
        [
          { from: 'Idle', to: 'Rest' },
          { from: 'Rest', to: 'Idle' },
          { from: 'Start', to: 'Rest' },
        ],
      ],
      JSON.stringify(gone),
    );
    assert.doesNotMatch(fileOf('moves.tscn'), /"Rest"|states\/Rest\//, fileOf('moves.tscn'));
    const left = parseTextContent(await call({ op: 'read_states', animTreePath: 'Tree' }));
    assert.deepEqual(
      [
        asArray(get(left, 'states'))
          .map((state) => get(state, 'stateName'))
          .includes('Rest'),
        asArray(get(left, 'transitions')).length,
      ],
      [false, 0],
      JSON.stringify(left),
    );
    assert.ok(
      asArray(get(left, 'states'))
        .map((state) => get(state, 'stateName'))
        .includes('Spin'),
      'and the states not named stay',
    );
  });
}

/**
 * A track, or keys out of one, removed with no editor: by its type, node and property as read
 * gives them, the other tracks and keys kept.
 */
export async function testATrackAndItsKeysComeOutWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('track removal without an editor regression skipped (Godot not found)');
    return;
  }
  await withAnAnimationProject(godotPath, {}, async ({ call, written, fileOf }) => {
    // A track comes out by its type, node and property as read gives them, so a track read back is
    // passed as it stands. The others stay.
    await written({ op: 'create', playerNodePath: 'Player', animationName: 'sway' });
    for (const [property, keyframes] of [
      [
        'rotation',
        [
          { time: 0, value: 0 },
          { time: 0.5, value: 1 },
        ],
      ],
      ['position', [{ time: 0, value: { x: 1, y: 2 } }]],
    ] as const) {
      await written({
        op: 'add_track',
        playerNodePath: 'Player',
        animationName: 'sway',
        track: { type: 'property', nodePath: 'Body', property, keyframes },
      });
    }
    assert.equal(
      textOf(
        await call({
          op: 'add_track',
          playerNodePath: 'Player',
          animationName: 'sway',
          track: { type: 'property', nodePath: 'Body', property: 'scale' },
        }),
      ),
      'Missing track.keyframes',
    );
    assert.equal(
      textOf(
        await call({
          op: 'add_track',
          playerNodePath: 'Player',
          animationName: 'sway',
          track: { type: 'bezier', nodePath: 'Body', keyframes: [{ time: 0, value: 1 }] },
        }),
      ),
      'add_track makes property and method tracks, and track.type is bezier. remove_track takes any.',
    );
    // How a track blends is written as asked and read back as written, and a track read with it is
    // still taken out as it stands.
    const stepped = await written({
      op: 'add_track',
      playerNodePath: 'Player',
      animationName: 'sway',
      track: {
        type: 'property',
        nodePath: 'Body',
        property: 'skew',
        update: 'continuous',
        interpolation: 'nearest',
        loopWrap: false,
        keyframes: [{ time: 0, value: 0.5 }],
      },
    });
    assert.deepEqual(
      [get(stepped, 'interpolation'), get(stepped, 'loopWrap')],
      ['nearest', false],
      JSON.stringify(stepped),
    );
    assert.match(
      fileOf('moves.tscn'),
      /NodePath\("Body:skew"\)\ntracks\/\d+\/interp = 0\ntracks\/\d+\/loop_wrap = false\n/,
      fileOf('moves.tscn'),
    );
    const skewed = asArray(
      get(
        parseTextContent(await call({ op: 'read', playerNodePath: 'Player', animationName: 'sway' })),
        'tracks',
      ),
    ).find((track) => get(track, 'property') === 'skew');
    assert.deepEqual(
      [get(skewed, 'interpolation'), get(skewed, 'loopWrap')],
      ['nearest', false],
      JSON.stringify(skewed),
    );
    assert.equal(
      get(
        await written({ op: 'remove_track', playerNodePath: 'Player', animationName: 'sway', track: skewed }),
        'tracksRemoved',
      ),
      1,
    );
    assert.equal(
      textOf(
        await call({
          op: 'add_track',
          playerNodePath: 'Player',
          animationName: 'sway',
          track: {
            type: 'method',
            nodePath: 'Body',
            method: 'hide',
            loopWrap: false,
            keyframes: [{ time: 0 }],
          },
        }),
      ),
      'track.loopWrap is for property tracks. A method key is not blended.',
    );
    const sway = parseTextContent(
      await call({ op: 'read', playerNodePath: 'Player', animationName: 'sway' }),
    );
    const turning = asArray(get(sway, 'tracks'))[0];
    assert.equal(get(turning, 'property'), 'rotation', JSON.stringify(sway));
    const untracked = await written({
      op: 'remove_track',
      playerNodePath: 'Player',
      animationName: 'sway',
      track: turning,
    });
    assert.deepEqual(
      [
        get(untracked, 'removed'),
        get(untracked, 'tracksRemoved'),
        get(untracked, 'keysRemoved'),
        get(untracked, 'tracks'),
      ],
      [{ type: 'property', nodePath: 'Body', property: 'rotation' }, 1, 2, 1],
      JSON.stringify(untracked),
    );
    assert.doesNotMatch(fileOf('moves.tscn'), /NodePath\("Body:rotation"\)/, fileOf('moves.tscn'));
    assert.match(fileOf('moves.tscn'), /NodePath\("Body:position"\)/, 'and the other track stays');
    for (const [track, refusal] of [
      [turning, 'sway has no property track on Body:rotation. Its tracks are Body:position (property).'],
      [
        { type: 'method', nodePath: 'Body' },
        'sway has no method track on Body. Its tracks are Body:position (property).',
      ],
      [
        { type: 'colour', nodePath: 'Body' },
        'scene_animation takes track.type as one of property, method, position_3d, rotation_3d, scale_3d, blend_shape, bezier, audio, animation, not "colour".',
      ],
    ] as const) {
      assert.equal(
        textOf(await call({ op: 'remove_track', playerNodePath: 'Player', animationName: 'sway', track })),
        refusal,
        JSON.stringify(track),
      );
    }
    assert.equal(
      textOf(
        await call({
          op: 'remove_track',
          playerNodePath: 'Player',
          animationName: 'moves/idle',
          track: { type: 'property', nodePath: 'Body', property: 'rotation' },
        }),
      ),
      'moves/idle has no property track on Body:rotation. It has no tracks.',
    );

    // One key out of a track, the others kept: a key moved in time took removing the whole track.
    // Times read back as given, though the scene keeps them as 32-bit floats.
    const turnTrack = { type: 'property', nodePath: 'Body', property: 'rotation' };
    await written({
      op: 'add_track',
      playerNodePath: 'Player',
      animationName: 'sway',
      track: {
        ...turnTrack,
        keyframes: [
          { time: 0, value: 0 },
          { time: 0.2, value: 0.1 },
          { time: 0.6, value: -0.1 },
        ],
      },
    });
    const keyTimes = async (): Promise<unknown[]> => {
      const read = parseTextContent(
        await call({ op: 'read', playerNodePath: 'Player', animationName: 'sway' }),
      );
      const turned = asArray(get(read, 'tracks')).find((track) => get(track, 'property') === 'rotation');
      return asArray(get(turned, 'keyframes')).map((key) => get(key, 'time'));
    };
    assert.deepEqual(await keyTimes(), [0, 0.2, 0.6], 'the times as they were given');
    const unkeyed = await written({
      op: 'remove_track',
      playerNodePath: 'Player',
      animationName: 'sway',
      track: turnTrack,
      times: [0.6],
    });
    assert.deepEqual(
      [get(unkeyed, 'tracksRemoved'), get(unkeyed, 'keysRemoved'), get(unkeyed, 'tracks')],
      [0, 1, 2],
      JSON.stringify(unkeyed),
    );
    await written({
      op: 'add_track',
      playerNodePath: 'Player',
      animationName: 'sway',
      track: { ...turnTrack, keyframes: [{ time: 0.7, value: -0.1 }] },
    });
    assert.deepEqual(await keyTimes(), [0, 0.2, 0.7], 'the key moved and the others kept');
    for (const [times, refusal] of [
      [
        [0.5, 0.7],
        "sway's property track on Body:rotation has no key at 0.5 s. Its keys are at 0.0, 0.2, 0.7 s. Nothing was removed.",
      ],
      [[], 'times is a list of the key times to remove, in seconds'],
    ] as const) {
      assert.equal(
        textOf(
          await call({
            op: 'remove_track',
            playerNodePath: 'Player',
            animationName: 'sway',
            track: turnTrack,
            times: [...times],
          }),
        ),
        refusal,
        JSON.stringify(times),
      );
    }
    const unturned = await written({
      op: 'remove_track',
      playerNodePath: 'Player',
      animationName: 'sway',
      track: turnTrack,
      times: [0, 0.2, 0.7],
    });
    assert.deepEqual(
      [get(unturned, 'tracksRemoved'), get(unturned, 'keysRemoved'), get(unturned, 'tracks')],
      [1, 3, 1],
      `the track goes with its last key: ${JSON.stringify(unturned)}`,
    );
  });
}

/**
 * A method track written with no editor: each key judged against the method root.gd declares, and
 * its keys removed by the method they call.
 */
export async function testAMethodKeyIsJudgedAgainstItsMethodWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('method track without an editor regression skipped (Godot not found)');
    return;
  }
  await withAnAnimationProject(godotPath, {}, async ({ call, written, fileOf }) => {
    // A method key whose arguments the method cannot take is written, as one calling a missing
    // method is, and says why. add_track puts every method called on a node in one track.
    await written({ op: 'create', playerNodePath: 'Player', animationName: 'calls', length: 2 });
    const calling = (keyframes: unknown[], method = 'cheer') => ({
      op: 'add_track',
      playerNodePath: 'Player',
      animationName: 'calls',
      track: { type: 'method', nodePath: '.', method, keyframes },
    });
    const fits = await written(calling([{ time: 0.1, args: ['hi'] }]));
    assert.deepEqual(
      [get(fits, 'methodFound'), get(fits, 'argumentsFit'), get(fits, 'misfit')],
      [true, true, undefined],
      `a default fills what is not given: ${JSON.stringify(fits)}`,
    );
    const recalled = await written({ ...calling([{ time: 0.1, args: ['bye'] }]), replaceKeys: true });
    assert.deepEqual(
      [get(recalled, 'keysReplaced'), get(recalled, 'keysAdded'), get(recalled, 'keys')],
      [[{ time: 0.1, was: { method: 'cheer', args: ['hi'] } }], 0, 1],
      `a method key replaced is named with its call: ${JSON.stringify(recalled)}`,
    );
    assert.match(fileOf('moves.tscn'), /"args": \["bye"\]/, fileOf('moves.tscn'));
    for (const [keyframes, method, misfit] of [
      [
        [
          { time: 0.2, args: ['ok', 2] },
          { time: 0.3, args: [] },
          { time: 0.35, args: ['fine'] },
        ],
        'cheer',
        'keyframes[1] calls cheer with no arguments, and it needs 1, so the call fails each time the key plays.',
      ],
      [
        [{ time: 0.4, args: ['a', 2, 3] }],
        'cheer',
        'keyframes[0] calls cheer with 3 arguments, and it takes at most 2, so the call fails each time the key plays.',
      ],
      [
        [{ time: 0.5, args: [3] }],
        'hold',
        'keyframes[0] passes argument 1 as int, and hold takes node as Object, so the call fails each time the key plays.',
      ],
    ] as const) {
      const misfitting = await written(calling([...keyframes], method));
      assert.deepEqual(
        [get(misfitting, 'methodFound'), get(misfitting, 'argumentsFit'), get(misfitting, 'misfit')],
        [true, false, misfit],
        JSON.stringify(misfitting),
      );
    }
    // JSON gives every number as a float. A whole one is saved as the int the method takes.
    assert.match(fileOf('moves.tscn'), /"args": \["ok", 2\]/, fileOf('moves.tscn'));
    const missing = await written(calling([{ time: 0.6, args: [1] }], 'gone'));
    assert.deepEqual(
      [
        get(missing, 'methodFound'),
        get(missing, 'argumentsFit'),
        get(missing, 'misfit'),
        get(missing, 'keys'),
      ],
      [false, undefined, undefined, 7],
      `a method that is not there has nothing to judge against: ${JSON.stringify(missing)}`,
    );
    const method = (name: string) => ({
      op: 'remove_track',
      playerNodePath: 'Player',
      animationName: 'calls',
      track: { type: 'method', nodePath: '.', method: name },
    });
    const goneKeys = await written(method('gone'));
    assert.deepEqual(
      [
        get(goneKeys, 'removed'),
        get(goneKeys, 'tracksRemoved'),
        get(goneKeys, 'keysRemoved'),
        get(goneKeys, 'tracks'),
      ],
      [{ type: 'method', nodePath: '.', method: 'gone' }, 0, 1, 1],
      JSON.stringify(goneKeys),
    );
    assert.doesNotMatch(fileOf('moves.tscn'), /&"gone"/, fileOf('moves.tscn'));
    assert.match(fileOf('moves.tscn'), /&"hold"/, 'and the keys calling the others stay');
    assert.equal(
      textOf(await call(method('gone'))),
      "calls's method track on . has no key calling gone. Its keys call cheer, hold.",
    );
    const cheers = await written(method('cheer'));
    assert.deepEqual(
      [get(cheers, 'tracksRemoved'), get(cheers, 'keysRemoved'), get(cheers, 'tracks')],
      [0, 5, 1],
      JSON.stringify(cheers),
    );
    const last = await written(method('hold'));
    assert.deepEqual(
      [get(last, 'tracksRemoved'), get(last, 'keysRemoved'), get(last, 'tracks')],
      [1, 1, 0],
      `the track goes with its last key: ${JSON.stringify(last)}`,
    );
    await written(calling([{ time: 0.1, args: [1] }], 'lean'));
    assert.match(
      fileOf('moves.tscn'),
      /"args": \[1\.0\]/,
      `unless it takes a float: ${fileOf('moves.tscn')}`,
    );
  });
}

/** A state machine written with no editor moves as it was written when the engine runs it. */
export async function testAStateMachineWrittenWithNoEditorRunsAsWritten(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('state machine run without an editor regression skipped (Godot not found)');
    return;
  }
  await withAnAnimationProject(godotPath, {}, async ({ server, project, call, written, fileOf }) => {
    // A machine written here is run, since the mode the engine reads is what decides whether it
    // moves: written as the default enabled, it sat in Start with its condition true.
    const machine = { scenePath: 'machine.tscn', animTreePath: 'Tree' };
    for (const stateName of ['Idle', 'Hop']) {
      await written({ ...machine, op: 'add_state', stateName, animationName: 'moves/idle' });
    }
    const started = await written({ ...machine, op: 'connect_states', fromState: 'Start', toState: 'Idle' });
    assert.equal(get(started, 'advanceMode'), 'auto', JSON.stringify(started));
    const conditioned = await written({
      ...machine,
      op: 'connect_states',
      fromState: 'Idle',
      toState: 'Hop',
      advanceCondition: 'jumped',
    });
    assert.deepEqual(
      ['transitionType', 'advanceMode', 'advanceCondition'].map((key) => get(conditioned, key)),
      ['immediate', 'auto', 'jumped'],
      `the answer says what was written: ${JSON.stringify(conditioned)}`,
    );
    // The tree lists a parameter for each condition, and the write that made the condition holds it.
    assert.match(
      fileOf('machine.tscn'),
      /^parameters\/conditions\/jumped = false$/m,
      `the condition's parameter is written with the transition: ${fileOf('machine.tscn')}`,
    );
    const kept = await written({
      ...machine,
      op: 'connect_states',
      fromState: 'Hop',
      toState: 'Idle',
      advanceMode: 'disabled',
    });
    assert.equal(get(kept, 'advanceMode'), 'disabled', JSON.stringify(kept));
    assert.equal(
      textOf(
        await call({
          ...machine,
          op: 'connect_states',
          fromState: 'Hop',
          toState: 'Idle',
          advanceMode: 'often',
        }),
      ),
      'scene_animation takes advanceMode as one of auto, enabled, disabled, not "often".',
    );
    assert.equal(
      textOf(
        await call({
          ...machine,
          op: 'connect_states',
          fromState: 'Idle',
          toState: 'Hop',
          advanceCondition: 'jumped',
          advanceMode: 'enabled',
        }),
      ),
      'advanceCondition jumped would never advance a transition whose advanceMode is enabled: the engine checks a condition only on an auto one. Leave advanceMode out, or give auto',
    );
    const modes = parseTextContent(await call({ ...machine, op: 'read_states' }));
    assert.deepEqual(
      asArray(get(modes, 'transitions')).map(
        (one) => `${text(get(one, 'from'))} to ${text(get(one, 'to'))} ${text(get(one, 'advanceMode'))}`,
      ),
      ['Start to Idle auto', 'Idle to Hop auto', 'Hop to Idle disabled'],
      JSON.stringify(modes),
    );
    const ran = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: { projectPath: project, op: 'check', scene: 'machine.tscn', frames: 12 },
        },
        240_000,
      ),
    );
    const said = JSON.stringify(get(ran, 'entries'));
    assert.match(said, /in Idle.*then in Hop/, JSON.stringify(ran));

    const cut = await written({ ...machine, op: 'disconnect_states', fromState: 'Idle', toState: 'Hop' });
    assert.deepEqual(get(cut, 'removed'), { from: 'Idle', to: 'Hop' }, JSON.stringify(cut));
    assert.doesNotMatch(
      fileOf('machine.tscn'),
      /parameters\/conditions\/jumped/,
      `and goes with the last transition reading it: ${fileOf('machine.tscn')}`,
    );
  });
}

/**
 * An inherited scene made with no editor names the scene it inherits as the uid cache allows, takes
 * a script of its own, and sends a write about a node another scene makes to the scene that makes
 * it, past a base that only sets values on it.
 */
export async function testAnInheritedSceneIsMadeWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('inherited scene without an editor regression skipped (Godot not found)');
    return;
  }
  const inheriting = { op: 'create', inherits: 'parts/crate.tscn' };
  const crateByUid =
    /\[ext_resource type="PackedScene" uid="uid:\/\/dcratehw2x" path="res:\/\/parts\/crate\.tscn" id="[^"]+"\]/;
  await withAKinProject(godotPath, {}, async ({ project, call, written, fileOf }) => {
    const made = await written('scene_create', { ...inheriting, scenePath: 'parts/big_crate.tscn' });
    assert.deepEqual(
      [get(made, 'inherits'), get(made, 'rootNodeType'), get(made, 'rootNodeName')],
      ['res://parts/crate.tscn', 'StaticBody2D', 'Crate'],
      JSON.stringify(made),
    );
    const big = fileOf('parts/big_crate.tscn');
    assert.match(big, crateByUid, big);
    assert.match(big, /\[node name="Crate" instance=ExtResource\("1_base"\)\]/, big);
    const tree = get(
      parseTextContent(await call('scene_tree', { scenePath: 'parts/big_crate.tscn' })),
      'tree',
    );
    assert.deepEqual(
      asArray(get(tree, 'children')).map((child) => get(child, 'name')),
      ['Look', 'Hit', 'Bolt', 'Mark'],
      JSON.stringify(tree),
    );
    const further = await written('scene_create', {
      op: 'create',
      inherits: 'parts/big_crate.tscn',
      scenePath: 'parts/bigger_crate.tscn',
    });
    assert.deepEqual(
      [get(further, 'inherits'), get(further, 'rootNodeType'), get(further, 'rootNodeName')],
      ['res://parts/big_crate.tscn', 'StaticBody2D', 'Crate'],
      `a scene inheriting an inherited one: ${JSON.stringify(further)}`,
    );
    const bigger = fileOf('parts/bigger_crate.tscn');
    const bigUid = /uid="(uid:\/\/[a-y0-8]+)"/.exec(fileOf('parts/big_crate.tscn'))?.[1] ?? 'no header uid';
    // The engine start before this write set the cache right, which gave big_crate.tscn, made since
    // the import, an entry. Naming it by path now happens only for a file made and referred to
    // inside one engine run, which no tool call does.
    assert.ok(
      bigger.includes(`[ext_resource type="PackedScene" uid="${bigUid}" path="res://parts/big_crate.tscn"`),
      `big_crate.tscn is named by its own uid: ${bigger}`,
    );
    assert.equal(get(further, 'namedByPath'), undefined, JSON.stringify(further));
    assert.equal(get(made, 'namedByPath'), undefined, `crate.tscn was imported: ${JSON.stringify(made)}`);
    const refreshed = parseTextContent(await call('project_import', { op: 'refresh_uids' }));
    assert.ok(Array.isArray(get(refreshed, 'uidsCreated')), JSON.stringify(refreshed));
    const cached = asArray(get(refreshed, 'uidsCached')).map(String);
    assert.deepEqual(
      cached,
      ['res://parts/bigger_crate.tscn'],
      `only the scene made by the last write is newly taken: the starts before it gave the others their entry: ${JSON.stringify(refreshed)}`,
    );
    const after = await written('scene_node', {
      op: 'set',
      scenePath: 'parts/bigger_crate.tscn',
      nodePath: '.',
      properties: { position: [1, 1] },
    });
    assert.equal(get(after, 'namedByPath'), undefined, JSON.stringify(after));
    assert.ok(
      fileOf('parts/bigger_crate.tscn').includes(
        `[ext_resource type="PackedScene" uid="${bigUid}" path="res://parts/big_crate.tscn"`,
      ),
      `after the scan the reference names big_crate.tscn by its uid: ${fileOf('parts/bigger_crate.tscn')}`,
    );
    await written('scene_node', {
      op: 'set',
      scenePath: 'parts/big_crate.tscn',
      nodePath: 'Look',
      properties: { scale: [2, 2] },
    });
    const overridden = fileOf('parts/big_crate.tscn');
    assert.match(overridden, /\[node name="Look" parent="\."[^\]]*\]\nscale = Vector2\(2, 2\)\n/, overridden);
    assert.doesNotMatch(overridden, /modulate/, 'what the base root script set in _init is not saved');
    assert.match(overridden, crateByUid, `a headless save keeps the uid of what it names: ${overridden}`);
    assert.equal(
      textOf(
        await call('scene_node', { op: 'delete', scenePath: 'parts/bigger_crate.tscn', nodePath: 'Look' }),
      ),
      'Look is made by res://parts/crate.tscn, a scene res://parts/bigger_crate.tscn inherits, which creates it again on load. No scene can delete a node another scene makes: set its visible to false here to hide it in this scene alone, or delete it in res://parts/crate.tscn, which removes it from every scene using that one.',
      'the refusal names the scene that makes the node, past the base that only sets values on it',
    );
    assert.equal(
      textOf(
        await call('scene_node', { op: 'delete', scenePath: 'parts/tally_kin.tscn', nodePath: 'Count' }),
      ),
      'Count is made by res://parts/tally.tscn, a scene res://parts/tally_kin.tscn inherits, which creates it again on load. No scene can delete a node another scene makes: delete it in res://parts/tally.tscn, which removes it from every scene using that one.',
      'a node with nothing to hide it by is offered only the delete in its own scene',
    );
    assert.equal(
      textOf(
        await call('scene_node', {
          op: 'set',
          scenePath: 'parts/bigger_crate.tscn',
          nodePath: 'Look',
          properties: { name: 'Peek' },
        }),
      ),
      'Look is made by res://parts/crate.tscn, a scene res://parts/bigger_crate.tscn inherits, which creates it again on load. Edit that scene instead.',
      'a rename, which the scene that makes the node can do, is sent there',
    );

    const scripted = await written('scene_create', {
      ...inheriting,
      scenePath: 'parts/heavy_crate.tscn',
      rootNodeName: 'Heavy',
      script: 'heavy.gd',
    });
    assert.equal(get(scripted, 'rootNodeName'), 'Heavy', JSON.stringify(scripted));
    assert.deepEqual(
      [get(scripted, 'script'), get(scripted, 'scriptClass')],
      ['res://heavy.gd', 'HeavyCrate'],
      `the answer names the script and the class it declares: ${JSON.stringify(scripted)}`,
    );
    assert.deepEqual(
      [get(made, 'script'), get(made, 'scriptClass')],
      ['res://crate.gd', undefined],
      `and with none given, the one the root carries from the scene it inherits: ${JSON.stringify(made)}`,
    );
    assert.equal(
      get(further, 'script'),
      'res://crate.gd',
      `through an inherited scene in between: ${JSON.stringify(further)}`,
    );
    assert.match(
      fileOf('parts/heavy_crate.tscn'),
      /\[node name="Heavy" instance=ExtResource\("1_base"\)\]\nscript = ExtResource\("2_script"\)\n/,
    );
    for (const [args, refusal] of [
      [
        { rootNodeType: 'Node2D' },
        "inherits takes the root's class from res://parts/crate.tscn, so rootNodeType is not given with it.",
      ],
      [
        { inherits: 'parts/none.tscn' },
        "inherits: Scene not found: res://parts/none.tscn. The project's .tscn files are res://main.tscn, " +
          'res://parts/big_crate.tscn, res://parts/bigger_crate.tscn, res://parts/bolt.tscn, ' +
          'res://parts/crate.tscn, res://parts/heavy_crate.tscn, res://parts/peg.tscn, res://parts/plank.tscn, ' +
          'res://parts/tally.tscn, res://parts/tally_kin.tscn, res://wide_plank.tscn.',
      ],
      [
        { inherits: 'gloss.tres' },
        'inherits: res://gloss.tres is an AnimationNodeStateMachine, not a scene: resource_edit read reads its properties.',
      ],
      [
        { script: 'panel.gd' },
        'res://panel.gd extends Control, so it cannot be on the StaticBody2D root res://parts/crate.tscn inherits.',
      ],
    ] as const) {
      assert.equal(
        textOf(await call('scene_create', { ...inheriting, scenePath: 'parts/refused.tscn', ...args })),
        refusal,
      );
      assert.ok(!existsSync(join(project, 'parts', 'refused.tscn')), `and nothing is written for ${refusal}`);
    }

    // Each node an inherited scene is given names the file that makes it, past a base that only
    // sets values on it, and a node of the scene's own names none.
    await written('scene_node', {
      op: 'add',
      scenePath: 'parts/big_crate.tscn',
      nodeType: 'Node2D',
      nodeName: 'Tag',
    });
    await written('scene_node', {
      op: 'add',
      scenePath: 'parts/bigger_crate.tscn',
      nodeType: 'Node2D',
      nodeName: 'Own',
    });
    const sources = (root: unknown): unknown[] =>
      asArray(get(root, 'children')).map((child) => [
        get(child, 'name'),
        get(child, 'inheritedFrom') ?? null,
      ]);
    const biggerTree = get(
      parseTextContent(await call('scene_tree', { scenePath: 'parts/bigger_crate.tscn' })),
      'tree',
    );
    assert.deepEqual(
      [get(biggerTree, 'inherits'), get(biggerTree, 'inheritedFrom'), sources(biggerTree)],
      [
        'res://parts/big_crate.tscn',
        undefined,
        [
          ['Look', 'res://parts/crate.tscn'],
          ['Hit', 'res://parts/crate.tscn'],
          ['Bolt', 'res://parts/crate.tscn'],
          ['Mark', 'res://parts/crate.tscn'],
          ['Tag', 'res://parts/big_crate.tscn'],
          ['Own', null],
        ],
      ],
      JSON.stringify(biggerTree),
    );
    const mainTree = get(parseTextContent(await call('scene_tree', { scenePath: 'main.tscn' })), 'tree');
    assert.deepEqual(
      [get(mainTree, 'inherits'), sources(mainTree)],
      [
        undefined,
        [
          ['Floor', null],
          ['Crate1', null],
          ['Crate2', null],
        ],
      ],
      `a scene inheriting nothing says so by leaving both out: ${JSON.stringify(mainTree)}`,
    );
    assert.equal(
      get(asArray(get(asArray(get(mainTree, 'children'))[1], 'children'))[0], 'inheritedFrom'),
      undefined,
      `and the nodes an instance brings are named by instanceOf alone: ${JSON.stringify(mainTree)}`,
    );

    // A node inside an instance is sent to the file that makes it, which for an inherited scene can
    // be a scene it inherits. Editable children would let this scene keep values and no more.
    writeFileSync(
      join(project, 'yard.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://parts/bigger_crate.tscn" id="1_bigger"]\n\n' +
        '[node name="Yard" type="Node2D"]\n\n' +
        '[node name="Open" parent="." instance=ExtResource("1_bigger")]\n\n' +
        '[node name="Shut" parent="." instance=ExtResource("1_bigger")]\n\n[editable path="Open"]\n',
    );
    const yard = { scenePath: 'yard.tscn' };
    const deleting = [
      ['Open/Look', 'Open', 'res://parts/crate.tscn'],
      ['Open/Tag', 'Open', 'res://parts/big_crate.tscn'],
      ['Open/Own', 'Open', 'res://parts/bigger_crate.tscn'],
      ['Shut/Look', 'Shut', 'res://parts/crate.tscn'],
    ] as const;
    for (const [nodePath, instance, maker] of deleting) {
      assert.equal(
        textOf(await call('scene_node', { ...yard, op: 'delete', nodePath })),
        `${nodePath} is inside the scene instanced at ${instance} (res://parts/bigger_crate.tscn), which creates it again on load. No scene can delete a node another scene makes: set its visible to false here to hide it in this scene alone, or delete it in ${maker}, which removes it from every scene using that one.`,
      );
    }
    assert.equal(
      textOf(
        await call('scene_node', { ...yard, op: 'set', nodePath: 'Shut/Tag', properties: { name: 'Label' } }),
      ),
      'Shut/Tag is inside the scene instanced at Shut (res://parts/bigger_crate.tscn), which creates it again on load. Edit res://parts/big_crate.tscn instead.',
      'a rename inside an instance whose children are not editable is not offered editable children',
    );
    assert.equal(
      textOf(
        await call('scene_node', { ...yard, op: 'reparent', nodePath: 'Open/Bolt/Head', newParentPath: '.' }),
      ),
      'Open/Bolt/Head is inside the scene instanced at Open/Bolt (res://parts/bolt.tscn), which creates it again on load. Edit res://parts/bolt.tscn instead.',
      'a node of an instance nested in one is sent to the nested scene',
    );
  });
}

/**
 * An instance whose children are made editable with no editor keeps values of its own for them,
 * which a value built into the scene it instances cannot take, and a value set back to what the node
 * has without it is left out of the file.
 */
export async function testAnInstanceKeepsItsOwnValuesWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('instance values without an editor regression skipped (Godot not found)');
    return;
  }
  const crateByUid =
    /\[ext_resource type="PackedScene" uid="uid:\/\/dcratehw2x" path="res:\/\/parts\/crate\.tscn" id="[^"]+"\]/;
  await withAKinProject(godotPath, {}, async ({ call, written, fileOf }) => {
    const inside = {
      op: 'set',
      scenePath: 'main.tscn',
      nodePath: 'Crate2/Look',
      properties: { scale: [3, 3] },
    };
    assert.equal(
      textOf(await call('scene_node', inside)),
      'Crate2/Look belongs to the scene instanced at Crate2 (res://parts/crate.tscn), and this scene saves nothing about it. Edit that scene instead, which changes every instance of it, or have this scene keep its own values for this instance with scene_node set nodePath Crate2 editableChildren true.',
    );
    const opened = await written('scene_node', {
      op: 'set',
      scenePath: 'main.tscn',
      nodePath: 'Crate2',
      editableChildren: true,
    });
    assert.equal(get(opened, 'editableChildren'), true, JSON.stringify(opened));
    assert.match(fileOf('main.tscn'), /\n\[editable path="Crate2"\]\n/, fileOf('main.tscn'));
    assert.match(
      fileOf('main.tscn'),
      crateByUid,
      'a reference the file made by path gains the uid the cache holds',
    );
    await written('scene_node', inside);
    const kept = fileOf('main.tscn');
    assert.match(kept, /\[node name="Look" parent="Crate2"[^\]]*\]\nscale = Vector2\(3, 3\)\n/, kept);
    assert.doesNotMatch(kept, /parent="Crate1"/, 'the other instance keeps nothing of its own');
    assert.doesNotMatch(kept, /modulate/, 'and nothing the root script set is saved');
    const lookRead = parseTextContent(
      await call('scene_node', { op: 'get', scenePath: 'main.tscn', nodePath: 'Crate2/Look' }),
    );
    assert.deepEqual(
      [get(lookRead, 'setHere'), get(lookRead, 'valuesFrom')],
      [['scale'], 'res://parts/crate.tscn'],
      `a read says what this scene sets and where the rest comes from: ${JSON.stringify(lookRead)}`,
    );

    // The shape and the mesh are built into crate.tscn, and main.tscn would be saved without them.
    const crateBefore = fileOf('parts/crate.tscn');
    const intoTheirs = [
      [
        'Crate2/Hit',
        { 'shape/radius': 9 },
        'CollisionShape2D.shape is built into res://parts/crate.tscn, so radius is written there, with scene_node set on Hit in res://parts/crate.tscn, which changes it wherever that scene is used. To change it here alone, give shape a CircleShape2D of its own: a value with "_type" set to its class and its properties beside it.',
      ],
      [
        'Crate2/Mark',
        { 'mesh/material/albedo_color': '#0000ff' },
        'MeshInstance3D.mesh is built into res://parts/crate.tscn, so material/albedo_color is written there, with scene_node set on Mark in res://parts/crate.tscn, which changes it wherever that scene is used. To change it here alone, give mesh a BoxMesh of its own: a value with "_type" set to its class and its properties beside it. A material for this instance alone goes in material_override.',
      ],
    ] as const;
    for (const [nodePath, properties, refusal] of intoTheirs) {
      assert.equal(
        textOf(await call('scene_node', { op: 'set', scenePath: 'main.tscn', nodePath, properties })),
        refusal,
      );
      assert.equal(fileOf('main.tscn'), kept, `main.tscn is left as it was after ${refusal}`);
    }
    await written('scene_node', {
      ...inside,
      nodePath: 'Crate2/Hit',
      properties: { shape: { _type: 'CircleShape2D', radius: 9 } },
    });
    const radius = await written('scene_node', {
      ...inside,
      nodePath: 'Crate2/Hit',
      properties: { 'shape/radius': 11 },
    });
    assert.equal(
      get(radius, 'notStored'),
      undefined,
      `a write into a resource is no property of the node: ${JSON.stringify(radius)}`,
    );
    const ownShape = fileOf('main.tscn');
    assert.match(
      ownShape,
      /\[sub_resource type="CircleShape2D" id="([^"]+)"\]\nradius = 11\.0\n[\s\S]*\[node name="Hit" parent="Crate2"[^\]]*\]\nshape = SubResource\("\1"\)\n/,
      `a shape of this scene's own takes a write through its slash path: ${ownShape}`,
    );
    assert.equal(fileOf('parts/crate.tscn'), crateBefore, 'and crate.tscn keeps its own shape');
    assert.equal(
      textOf(await call('scene_node', { op: 'delete', scenePath: 'main.tscn', nodePath: 'Crate2/Look' })),
      'Crate2/Look is inside the scene instanced at Crate2 (res://parts/crate.tscn), which creates it again on load. No scene can delete a node another scene makes: set its visible to false here to hide it in this scene alone, or delete it in res://parts/crate.tscn, which removes it from every scene using that one.',
    );

    // A value set back to what the node has without it is left out of the file, and the answer
    // says so, with what the node follows from then on.
    const moved = await written('scene_node', {
      op: 'set',
      scenePath: 'main.tscn',
      nodePath: 'Crate2',
      properties: { position: [7, 0] },
    });
    assert.equal(get(moved, 'notStored'), undefined, JSON.stringify(moved));
    assert.match(fileOf('main.tscn'), /\[node name="Crate2"[^\]]*\]\nposition = Vector2\(7, 0\)\n/);
    const back = await written('scene_node', {
      op: 'set',
      scenePath: 'main.tscn',
      nodePath: 'Crate2',
      properties: { position: [0, 0], 'scale:x': 1, 'scale:y': 1 },
    });
    assert.deepEqual(
      [get(back, 'notStored'), get(back, 'notStoredNote')],
      [
        ['position', 'scale'],
        'position, scale now hold what res://parts/crate.tscn gives this node, so the file does not store them, and a change there reaches this node.',
      ],
      JSON.stringify(back),
    );
    assert.doesNotMatch(fileOf('main.tscn'), /\[node name="Crate2"[^\]]*\]\n(?:[a-z_]+ = .*\n)*position = /);
    const floor = await written('scene_node', {
      op: 'set',
      scenePath: 'main.tscn',
      nodePath: 'Floor',
      properties: { rotation: 0, z_index: 2 },
    });
    assert.deepEqual(
      [get(floor, 'notStored'), get(floor, 'notStoredNote')],
      [['rotation'], 'rotation now holds the default, so the file does not store it.'],
      `a node this scene makes follows its defaults, and a value kept is not named: ${JSON.stringify(floor)}`,
    );
    assert.match(fileOf('main.tscn'), /\[node name="Floor"[^\]]*\]\nz_index = 2\n/);
  });
}

/** The lines of the section of [file] whose header starts with [head], up to the next header. */
const linesUnder = (file: string, head: string): string[] => {
  const lines = file.split('\n');
  const at = lines.findIndex((line) => line.startsWith(head));
  assert.ok(at >= 0, `no section starts with ${head} in:\n${file}`);
  const end = lines.findIndex((line, index) => index > at && line.startsWith('['));
  return lines.slice(at + 1, end < 0 ? undefined : end).filter((line) => line !== '');
};

/** A shader whose two uniforms declare defaults, for the unset cases. */
const FROST_SHADER =
  'shader_type canvas_item;\n\nuniform vec4 tint : source_color = vec4(0.86, 0.92, 0.98, 1.0);\nuniform float amount = 0.5;\n';

/**
 * scene_node set unset drops a stored line as the inspector's revert arrow does, so the value is
 * what the scene the node comes from, its script, class or shader declares. A shader parameter
 * stored as null could not be written away, and writing the default stored it as a value.
 */
export async function testASceneNodeUnsetDropsTheStoredLine(): Promise<void> {
  const files = {
    'frost.gdshader': FROST_SHADER,
    'crate.gd': 'extends Sprite2D\n\n@export var speed: float = 4.0\n@export var label: String = "crate"\n',
    'base.tscn':
      '[gd_scene format=3]\n\n[node name="Base" type="Node2D"]\nrotation = 1.0\nmodulate = Color(1, 0, 0, 1)\n',
    'main.tscn':
      '[gd_scene format=3]\n\n' +
      '[ext_resource type="Shader" path="res://frost.gdshader" id="1_shader"]\n' +
      '[ext_resource type="PackedScene" path="res://base.tscn" id="3_base"]\n\n' +
      '[sub_resource type="ShaderMaterial" id="ShaderMaterial_1"]\nshader = ExtResource("1_shader")\n' +
      'shader_parameter/tint = null\nshader_parameter/amount = 0.25\n\n' +
      '[node name="Main" type="Node2D"]\n\n' +
      '[node name="Frost" type="Sprite2D" parent="."]\nmodulate = Color(0, 1, 0, 1)\nmaterial = SubResource("ShaderMaterial_1")\n\n' +
      '[node name="Crate" parent="." instance=ExtResource("3_base")]\nmodulate = Color(0, 0, 1, 1)\n',
    // Apart, since any write saves the whole scene as the packer does, which drops a line holding
    // the default or a null shader parameter.
    'scripted.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://crate.gd" id="1_script"]\n\n' +
      '[node name="Scripted" type="Sprite2D"]\nscript = ExtResource("1_script")\nspeed = 4.0\nlabel = "moved"\n',
  };
  await withASceneProject('scene node unset', files, async ({ call, written, fileOf }) => {
    const set = (nodePath: string, unset: string[], scenePath = 'main.tscn'): Record<string, unknown> => ({
      op: 'set',
      scenePath,
      nodePath,
      unset,
    });
    const read = async (nodePath: string, scenePath = 'main.tscn'): Promise<unknown> =>
      parseTextContent(await call('scene_node', { op: 'get', scenePath, nodePath, includeDefaults: true }));

    // A script variable stored at its default and one stored away from it.
    const scripted = await written('scene_node', set('.', ['speed', 'label'], 'scripted.tscn'));
    assert.deepEqual(get(scripted, 'unset'), { speed: 4, label: 'crate' }, JSON.stringify(scripted));
    assert.equal(get(scripted, 'unsetNote'), undefined, 'a node this scene makes follows no other scene');
    assert.deepEqual(
      linesUnder(fileOf('scripted.tscn'), '[node name="Scripted"').map((line) => line.split(' = ')[0]),
      ['script'],
      fileOf('scripted.tscn'),
    );
    const scriptedRead = await read('.', 'scripted.tscn');
    assert.deepEqual(
      [get(scriptedRead, 'properties', 'speed'), get(scriptedRead, 'properties', 'label')],
      [4, 'crate'],
      JSON.stringify(scriptedRead),
    );

    // The shader parameter stored as null, the one stored at a value, and a plain engine property.
    const frost = await written(
      'scene_node',
      set('Frost', ['material/shader_parameter/tint', 'material/shader_parameter/amount', 'modulate']),
    );
    assert.deepEqual(
      get(frost, 'unset'),
      {
        'material/shader_parameter/tint': null,
        'material/shader_parameter/amount': null,
        modulate: { _type: 'Color', r: 1, g: 1, b: 1, a: 1 },
      },
      `each is answered as the node reads it now: ${JSON.stringify(frost)}`,
    );
    const after = fileOf('main.tscn');
    assert.deepEqual(
      linesUnder(after, '[sub_resource type="ShaderMaterial"').filter(
        (line) => !line.startsWith('shader = '),
      ),
      [],
      `the material keeps its shader and no parameter line: ${after}`,
    );
    assert.match(after, /\[sub_resource type="ShaderMaterial" id="[^"]+"\]\nshader = ExtResource\(/);
    assert.deepEqual(
      linesUnder(after, '[node name="Frost"').map((line) => line.split(' = ')[0]),
      ['material'],
      `Frost keeps only its material: ${after}`,
    );
    const frostRead = await read('Frost');
    // A headless engine's renderer gives a uniform no default, so the shader's own reads as null.
    assert.deepEqual(
      [get(frostRead, 'setHere'), get(frostRead, 'properties', 'modulate')],
      [['material'], { _type: 'Color', r: 1, g: 1, b: 1, a: 1 }],
      JSON.stringify(frostRead),
    );

    // A value this scene keeps on an instance goes back to what the instanced scene gives.
    const crate = await written('scene_node', set('Crate', ['modulate']));
    const red = { _type: 'Color', r: 1, g: 0, b: 0, a: 1 };
    assert.deepEqual(
      [get(crate, 'unset'), get(crate, 'unsetNote')],
      [
        { modulate: red },
        'modulate now holds what res://base.tscn gives this node, and a change there reaches it.',
      ],
      JSON.stringify(crate),
    );
    assert.deepEqual(linesUnder(fileOf('main.tscn'), '[node name="Crate"'), [], fileOf('main.tscn'));
    const crateRead = await read('Crate');
    assert.deepEqual(
      [get(crateRead, 'properties', 'modulate'), get(crateRead, 'valuesFrom')],
      [red, 'res://base.tscn'],
      JSON.stringify(crateRead),
    );

    // A path naming no line is refused with the lines there are, and the file is left as it was.
    const kept = fileOf('main.tscn');
    assert.equal(
      textOf(await call('scene_node', set('Frost', ['material/shader_parameter/tint']))),
      'res://main.tscn holds no line for material/shader_parameter/tint, so there is nothing to unset. It sets material/shader.',
    );
    assert.equal(
      textOf(await call('scene_node', set('Frost', ['modulate']))),
      'res://main.tscn holds no line for modulate, so there is nothing to unset. It sets material.',
    );
    // A value another scene gives is that scene's to unset.
    assert.equal(
      textOf(await call('scene_node', set('Crate', ['rotation']))),
      'res://main.tscn holds no line for rotation on Crate: its value comes from res://base.tscn, so it is unset there, with scene_node set on that scene.',
    );
    assert.equal(fileOf('main.tscn'), kept, 'and no refusal changed the file');
  });
}

/**
 * A set that renames its node still reads the file where it holds the node. The rename ran first,
 * and the lines and groups were then looked up under the new name, which the file does not hold
 * yet, so an unset or a removed group beside a rename was refused.
 */
export async function testASetThatRenamesItsNodeReadsTheFileUnderTheOldName(): Promise<void> {
  const files = {
    'base.tscn': '[gd_scene format=3]\n\n[node name="Base" type="Node2D"]\nrotation = 1.0\n',
    'main.tscn':
      '[gd_scene format=3]\n\n' +
      '[ext_resource type="PackedScene" path="res://base.tscn" id="1_base"]\n\n' +
      '[node name="Root" type="Node2D"]\n\n' +
      '[node name="Old" type="Sprite2D" parent="."]\nposition = Vector2(1, 2)\nflip_h = true\n\n' +
      '[node name="Coin" type="Area2D" parent="." groups=["coins", "loot"]]\n\n' +
      '[node name="Crate" parent="." instance=ExtResource("1_base")]\nmodulate = Color(0, 0, 1, 1)\n',
  };
  await withASceneProject('unset beside a rename', files, async ({ call, written, fileOf }) => {
    const set = (nodePath: string, name: string, rest: Record<string, unknown>): Record<string, unknown> => ({
      op: 'set',
      scenePath: 'main.tscn',
      nodePath,
      properties: { name },
      ...rest,
    });

    const renamed = await written('scene_node', set('Old', 'New', { unset: ['flip_h'] }));
    assert.deepEqual(
      [get(renamed, 'nodePath'), get(renamed, 'unset')],
      ['New', { flip_h: false }],
      JSON.stringify(renamed),
    );
    assert.deepEqual(
      linesUnder(fileOf('main.tscn'), '[node name="New" type="Sprite2D" parent="."'),
      ['position = Vector2(1, 2)'],
      fileOf('main.tscn'),
    );

    const grouped = await written('scene_node', set('Coin', 'Gem', { removeGroups: ['coins'] }));
    assert.deepEqual(
      [get(grouped, 'nodePath'), get(grouped, 'groups')],
      ['Gem', ['loot']],
      JSON.stringify(grouped),
    );
    assert.match(
      fileOf('main.tscn'),
      /\[node name="Gem" type="Area2D" parent="\."[^\]]* groups=\["loot"\]\]/,
    );

    // A value the instanced scene gives is refused under the name the file holds.
    const kept = fileOf('main.tscn');
    assert.equal(
      textOf(await call('scene_node', set('Crate', 'Box', { unset: ['rotation'] }))),
      'res://main.tscn holds no line for rotation on Crate: its value comes from res://base.tscn, so it is unset there, with scene_node set on that scene.',
    );
    assert.equal(fileOf('main.tscn'), kept, 'and the refusal changed nothing');

    const boxed = await written('scene_node', set('Crate', 'Box', { unset: ['modulate'] }));
    assert.deepEqual(
      [get(boxed, 'nodePath'), get(boxed, 'unset')],
      ['Box', { modulate: { _type: 'Color', r: 1, g: 1, b: 1, a: 1 } }],
      JSON.stringify(boxed),
    );
    assert.deepEqual(linesUnder(fileOf('main.tscn'), '[node name="Box"'), [], fileOf('main.tscn'));
  });
}

/**
 * A set that renames a node and changes its groups, and is refused over a group, names the node by
 * the name it has: the refusal writes nothing, so the rename did not happen. The same engine code
 * answers headless and through an editor.
 */
export async function testAGroupRefusalBesideARenameNamesTheNodeItHas(): Promise<void> {
  const files = {
    'base.tscn': '[gd_scene format=3]\n\n[node name="Base" type="Node2D" groups=["coins"]]\n',
    'main.tscn':
      '[gd_scene format=3]\n\n' +
      '[ext_resource type="PackedScene" path="res://base.tscn" id="1_base"]\n\n' +
      '[node name="Root" type="Node2D"]\n\n' +
      '[node name="Holder" type="Node" parent="." groups=["keep"]]\n\n' +
      '[node name="Coin" parent="." instance=ExtResource("1_base")]\n',
  };
  await withASceneProject('group refusal beside a rename', files, async ({ call, fileOf }) => {
    const before = fileOf('main.tscn');
    assert.equal(
      textOf(
        await call('scene_node', {
          op: 'set',
          scenePath: 'main.tscn',
          nodePath: 'Holder',
          properties: { name: 'Crate' },
          removeGroups: ['nothere'],
        }),
      ),
      'Holder is in no group nothere. It is in keep.',
    );
    assert.equal(
      textOf(
        await call('scene_node', {
          op: 'set',
          scenePath: 'main.tscn',
          nodePath: 'Coin',
          properties: { name: 'Gem' },
          removeGroups: ['coins'],
        }),
      ),
      'Coin is in coins because res://base.tscn puts it there, and no scene using that one can take it out: remove the group in res://base.tscn, which takes it out in every scene using that one.',
    );
    assert.equal(fileOf('main.tscn'), before, 'and the refusals changed nothing');
  });
}

/**
 * resource_edit modify unset drops a stored line of a .tres file, so the value is what the shader,
 * the script or the class declares.
 */
export async function testAResourceUnsetDropsTheStoredLine(): Promise<void> {
  const files = {
    'frost.gdshader': FROST_SHADER,
    'item.gd': 'extends Resource\n\n@export var hp: int = 10\n',
    'frost.tres':
      '[gd_resource type="ShaderMaterial" format=3]\n\n' +
      '[ext_resource type="Shader" path="res://frost.gdshader" id="1_shader"]\n\n' +
      '[resource]\nresource_name = "Frost"\nshader = ExtResource("1_shader")\n' +
      'shader_parameter/tint = null\nshader_parameter/amount = 0.25\n',
    'item.tres':
      '[gd_resource type="Resource" script_class="" format=3]\n\n' +
      '[ext_resource type="Script" path="res://item.gd" id="1_script"]\n\n' +
      '[resource]\nscript = ExtResource("1_script")\nhp = 3\n',
  };
  await withASceneProject('resource unset', files, async ({ call, written, fileOf }) => {
    const modify = (resourcePath: string, unset: string[]): Record<string, unknown> => ({
      op: 'modify',
      resourcePath,
      unset,
    });
    const read = async (resourcePath: string): Promise<unknown> =>
      parseTextContent(await call('resource_edit', { op: 'read', resourcePath, includeDefaults: true }));

    const frost = await written(
      'resource_edit',
      modify('res://frost.tres', ['shader_parameter/tint', 'shader_parameter/amount', 'resource_name']),
    );
    assert.deepEqual(
      [get(frost, 'unset'), get(frost, 'notStored'), get(frost, 'alsoSaved')],
      [
        { 'shader_parameter/tint': null, 'shader_parameter/amount': null, resource_name: '' },
        undefined,
        undefined,
      ],
      JSON.stringify(frost),
    );
    assert.deepEqual(
      linesUnder(fileOf('frost.tres'), '[resource]').map((line) => line.split(' = ')[0]),
      ['shader'],
      fileOf('frost.tres'),
    );
    const frostRead = await read('res://frost.tres');
    // A headless engine's renderer gives a uniform no default, so the shader's own reads as null.
    assert.deepEqual(
      [
        get(frostRead, 'properties', 'resource_name'),
        get(frostRead, 'properties', 'shader_parameter/tint'),
        get(frostRead, 'properties', 'shader_parameter/amount'),
      ],
      ['', null, null],
      JSON.stringify(frostRead),
    );

    const item = await written('resource_edit', modify('res://item.tres', ['hp']));
    assert.deepEqual(get(item, 'unset'), { hp: 10 }, JSON.stringify(item));
    assert.deepEqual(
      linesUnder(fileOf('item.tres'), '[resource]').map((line) => line.split(' = ')[0]),
      ['script'],
      fileOf('item.tres'),
    );
    assert.equal(get(await read('res://item.tres'), 'properties', 'hp'), 10);

    const kept = fileOf('frost.tres');
    assert.equal(
      textOf(await call('resource_edit', modify('res://frost.tres', ['resource_name']))),
      'res://frost.tres holds no line for resource_name, so there is nothing to unset. It sets shader.',
    );
    assert.equal(
      textOf(await call('resource_edit', { op: 'modify', resourcePath: 'res://frost.tres' })),
      'modify takes properties, unset or both.',
    );
    assert.equal(fileOf('frost.tres'), kept, 'and no refusal changed the file');
  });
}

/**
 * Editable children opened and closed with no editor: an instance nested in an editable one opened
 * in turn, which instances are editable read back through an inherited scene and an instancing one,
 * the refusals for nodes no editable children reach, and closing them dropping what they kept.
 */
export async function testEditableChildrenAreOpenedAndClosedWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('editable children without an editor regression skipped (Godot not found)');
    return;
  }
  // main.tscn as the writes giving Crate2 values of its own leave it: its children editable, Look
  // scaled, and Hit given a shape of this scene's own, all of which closing them drops.
  const files = {
    'main.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" uid="uid://dcratehw2x" path="res://parts/crate.tscn" id="1_crate"]\n\n' +
      '[sub_resource type="CircleShape2D" id="CircleShape2D_own"]\nradius = 11.0\n\n' +
      '[node name="Main" type="Node2D"]\n\n[node name="Floor" type="Node2D" parent="."]\n\n' +
      '[node name="Crate1" parent="." instance=ExtResource("1_crate")]\n\n' +
      '[node name="Crate2" parent="." instance=ExtResource("1_crate")]\nposition = Vector2(30, 0)\n\n' +
      '[node name="Look" parent="Crate2"]\nscale = Vector2(3, 3)\n\n' +
      '[node name="Hit" parent="Crate2"]\nshape = SubResource("CircleShape2D_own")\n\n' +
      '[editable path="Crate2"]\n',
  };
  const inside = { op: 'set', scenePath: 'main.tscn' };
  await withAKinProject(godotPath, files, async ({ call, written, fileOf }) => {
    const head = { ...inside, nodePath: 'Crate2/Bolt/Head', properties: { scale: [4, 4] } };
    assert.equal(
      textOf(await call('scene_node', head)),
      'Crate2/Bolt/Head belongs to the scene instanced at Crate2/Bolt (res://parts/bolt.tscn), and this scene saves nothing about it. Edit that scene instead, which changes every instance of it, or have this scene keep its own values for this instance with scene_node set nodePath Crate2/Bolt editableChildren true.',
      'with Crate2 editable, only the instance nested in it is named',
    );
    await written('scene_node', {
      ...inside,
      nodePath: 'Crate2/Bolt',
      properties: {},
      editableChildren: true,
    });
    await written('scene_node', head);
    const nested = fileOf('main.tscn');
    assert.match(nested, /\n\[editable path="Crate2\/Bolt"\]\n/, nested);
    assert.match(
      nested,
      /\[node name="Head" parent="Crate2\/Bolt"[^\]]*\]\nscale = Vector2\(4, 4\)\n/,
      nested,
    );
    const editableIn = async (scenePath: string): Promise<Record<string, unknown>> => {
      const found: Record<string, unknown> = {};
      const walk = (entry: unknown): void => {
        if (get(entry, 'instanceOf') !== undefined) {
          found[String(get(entry, 'path'))] = get(entry, 'editableChildren');
        }
        asArray(get(entry, 'children')).forEach(walk);
      };
      walk(get(parseTextContent(await call('scene_tree', { scenePath })), 'tree'));
      return found;
    };
    const opening = { Crate1: false, 'Crate1/Bolt': false, Crate2: true, 'Crate2/Bolt': true };
    assert.deepEqual(await editableIn('main.tscn'), opening, 'scene_tree says which instances are editable');
    const asked = parseTextContent(
      await call('scene_node', { op: 'get', scenePath: 'main.tscn', nodePath: 'Crate2/Bolt' }),
    );
    assert.deepEqual(
      [get(asked, 'instanceOf'), get(asked, 'editableChildren')],
      ['res://parts/bolt.tscn', true],
      JSON.stringify(asked),
    );
    await written('scene_create', { op: 'create', inherits: 'main.tscn', scenePath: 'main_kin.tscn' });
    assert.deepEqual(
      await editableIn('main_kin.tscn'),
      opening,
      'a scene inheriting main.tscn shares its root',
    );
    const kinAsked = parseTextContent(
      await call('scene_node', { op: 'get', scenePath: 'main_kin.tscn', nodePath: 'Crate2' }),
    );
    assert.equal(get(kinAsked, 'editableChildren'), true, JSON.stringify(kinAsked));
    await written('scene_create', { op: 'create', scenePath: 'hall.tscn', rootNodeType: 'Node2D' });
    await written('scene_node', {
      op: 'add',
      scenePath: 'hall.tscn',
      instancePath: 'main.tscn',
      nodeName: 'Main',
    });
    assert.deepEqual(
      await editableIn('hall.tscn'),
      {
        Main: false,
        'Main/Crate1': false,
        'Main/Crate1/Bolt': false,
        'Main/Crate2': false,
        'Main/Crate2/Bolt': false,
      },
      "main.tscn's editable instances are its own root's: a scene instancing it keeps nothing for them",
    );
    assert.equal(
      textOf(await call('scene_node', { ...head, nodePath: 'Crate1/Bolt/Head' })),
      'Crate1/Bolt/Head belongs to the scene instanced at Crate1/Bolt (res://parts/bolt.tscn), and this scene saves nothing about it. Edit that scene instead, which changes every instance of it, or have this scene keep its own values for this instance with scene_node set nodePath Crate1 editableChildren true, then nodePath Crate1/Bolt editableChildren true.',
      'with neither instance around it editable, both are named, outermost first',
    );
    assert.equal(
      textOf(await call('scene_node', { ...head, nodePath: 'Crate2/Spare' })),
      'Crate2/Spare is made by a script as the scene is instanced, and no scene file saves anything about it.',
    );
    assert.equal(
      textOf(await call('scene_node', { op: 'delete', scenePath: 'main.tscn', nodePath: 'Crate2/Spare' })),
      'Crate2/Spare is made by a script as the scene is instanced, and no scene file saves anything about it.',
      'a delete says so too, with no scene to send it to',
    );
    assert.equal(
      textOf(await call('scene_node', { ...head, nodePath: 'Crate2/Spare/Head' })),
      'Crate2/Spare/Head belongs to the scene instanced at Crate2/Spare (res://parts/bolt.tscn), and this scene saves nothing about it. Edit that scene instead, which changes every instance of it.',
      'no editable children reach an instance a script makes',
    );
    for (const [parentNodePath, nodeName] of [
      ['Crate2/Look', 'Tag'],
      ['Crate2', 'Badge'],
    ]) {
      await written('scene_node', {
        op: 'add',
        scenePath: 'main.tscn',
        parentNodePath,
        nodeType: 'Node2D',
        nodeName,
      });
    }
    const shut = await written('scene_node', {
      op: 'set',
      scenePath: 'main.tscn',
      nodePath: 'Crate2',
      editableChildren: false,
    });
    assert.deepEqual(
      [get(shut, 'droppedValues'), get(shut, 'droppedNodes')],
      [['Crate2/Look', 'Crate2/Hit', 'Crate2/Bolt/Head'], ['Crate2/Look/Tag']],
      JSON.stringify(shut),
    );
    const closed = fileOf('main.tscn');
    assert.doesNotMatch(
      closed,
      /\[editable|name="(Look|Hit|Head|Tag)" |CircleShape2D/,
      `closing them drops what was kept, and what was added below a node of the instance: ${closed}`,
    );
    assert.match(
      closed,
      /\[node name="Badge" type="Node2D" parent="Crate2"/,
      `and keeps the node added straight under the instance: ${closed}`,
    );
    assert.match(closed, /\[node name="Crate2" parent="\." [^\]]*\]\nposition = Vector2\(30, 0\)\n/, closed);
    assert.deepEqual(
      await editableIn('main.tscn'),
      { Crate1: false, 'Crate1/Bolt': false, Crate2: false, 'Crate2/Bolt': false },
      'and the read says so',
    );

    for (const nodePath of ['.', 'Floor']) {
      assert.equal(
        textOf(
          await call('scene_node', { op: 'set', scenePath: 'main.tscn', nodePath, editableChildren: true }),
        ),
        `editableChildren is a setting of an instance in this scene, and ${nodePath} is not one.`,
      );
    }
    assert.equal(
      textOf(await call('scene_node', { op: 'set', scenePath: 'main.tscn', nodePath: 'Crate1' })),
      'set takes properties, unset, editableChildren, placeholder, addGroups or removeGroups.',
    );

    const shallow = get(
      parseTextContent(await call('scene_tree', { scenePath: 'main.tscn', depth: 1 })),
      'tree',
    );
    assert.deepEqual(
      asArray(get(shallow, 'children')).map((child) => [get(child, 'name'), get(child, 'childrenNotListed')]),
      [
        ['Floor', undefined],
        ['Crate1', 4],
        ['Crate2', 5],
      ],
      `a node cut off by depth says how many children it has: ${JSON.stringify(shallow)}`,
    );
  });
}

/**
 * The node paths a scene holds after one of its nodes is renamed, moved or deleted with no editor:
 * NodePath values in properties, in arrays, dictionaries and a resource built into the scene, under a
 * unique name, and the tracks of animations built into the scene or kept in a library of their own.
 * They are carried as the editor's rename carries them, into the scenes instancing this one too,
 * whether or not those scenes had anything else to rewrite. A track kept in another scene's file is
 * named and left. A delete names what is left pointing at nothing. Each scene is then loaded by an
 * engine, which lists every path that names no node.
 */
/**
 * A delete drops what a scene instancing this one kept for the node or below it: values, a node it
 * added, a connection and an editable mark. The engine skips each with a warning on every load.
 *
 * Found by a probe: a value an outer scene set on a button inside a deleted container stayed, and
 * the outer scene printed three warnings each time it loaded. What it keeps beside the node stays.
 */
export async function testADeleteDropsWhatOtherScenesKeptBelowIt(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('delete across scenes regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-delete-kin-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-delete-kin-rt-'));
  const kept =
    '[node name="Keep" parent="Hall"]\ntext = "Kept"\n\n' +
    '[connection signal="pressed" from="Hall/Keep" to="." method="on_pressed"]\n';
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="DeleteKin"\n',
    'outer.gd': 'extends Node2D\n\n\nfunc on_pressed() -> void:\n\tpass\n',
    'inner.tscn':
      '[gd_scene format=3]\n\n[node name="Inner" type="Node"]\n\n[node name="Leaf" type="Label" parent="."]\n',
    'hall.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://inner.tscn" id="1_inner"]\n\n' +
      '[node name="Hall" type="Control"]\n\n[node name="List" type="VBoxContainer" parent="."]\n\n' +
      '[node name="Middle" type="Button" parent="List"]\ntext = "Two"\n\n' +
      '[node name="Inner" parent="List" instance=ExtResource("1_inner")]\n\n' +
      '[node name="Keep" type="Button" parent="."]\n',
    'outer.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://hall.tscn" id="1_hall"]\n' +
      '[ext_resource type="Script" path="res://outer.gd" id="2_outer"]\n\n' +
      '[node name="Outer" type="Node2D"]\nscript = ExtResource("2_outer")\n\n' +
      '[node name="Hall" parent="." instance=ExtResource("1_hall")]\n\n' +
      '[node name="Middle" parent="Hall/List"]\ntext = "Changed"\n\n' +
      '[node name="Leaf" parent="Hall/List/Inner"]\ntext = "Leaf"\n\n' +
      '[node name="Extra" type="Node" parent="Hall/List"]\n\n' +
      kept +
      '[connection signal="pressed" from="Hall/List/Middle" to="." method="on_pressed"]\n\n' +
      '[editable path="Hall"]\n[editable path="Hall/List/Inner"]\n',
    'check.gd':
      'extends SceneTree\n\n\nfunc _initialize() -> void:\n' +
      '\tvar made: Node = (load("res://outer.tscn") as PackedScene).instantiate()\n' +
      '\tprint("checked %d" % made.get_node("Hall").get_child_count())\n\tmade.free()\n\tquit(0)\n',
  };
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(project, path), content);
  }
  const loads = async (): Promise<string[]> => {
    const ran = await runEngine(godotPath, ['--headless', '--path', project, '-s', 'res://check.gd']);
    const said = ran.log.all.map((entry) => entry.text);
    assert.ok(
      said.some((line) => line.startsWith('checked ')),
      `the check ran: ${said.join(' | ')}`,
    );
    return said.filter((line) => /vanished|recovery process/.test(line));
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
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    assert.deepEqual(await loads(), [], 'the fixture loads clean before the delete');
    await server.initialize('delete-kin');
    const deleted = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'scene_node',
          arguments: { projectPath: project, op: 'delete', scenePath: 'hall.tscn', nodePath: 'List' },
        },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    const said = JSON.stringify(deleted);
    const at = 'res://outer.tscn';
    assert.deepEqual(
      [get(deleted, 'deletedNodePath'), get(deleted, 'followed'), get(deleted, 'dropped')],
      [
        'List',
        [at],
        [
          { nodePath: 'Hall/List/Middle', entry: 'values', scenePath: at },
          { nodePath: 'Hall/List/Inner/Leaf', entry: 'values', scenePath: at },
          { nodePath: 'Hall/List/Extra', entry: 'node', scenePath: at },
          {
            nodePath: 'Hall/List/Middle',
            entry: 'connection',
            signal: 'pressed',
            method: 'on_pressed',
            scenePath: at,
          },
          { nodePath: 'Hall/List/Inner', entry: 'editable', scenePath: at },
        ],
      ],
      said,
    );
    const outer = readFileSync(join(project, 'outer.tscn'), 'utf8');
    assert.ok(outer.includes(kept), `what outer.tscn keeps beside List stays: ${outer}`);
    assert.ok(outer.includes('[editable path="Hall"]'), `and so does the mark on the instance: ${outer}`);
    assert.doesNotMatch(outer, /Hall\/List/, outer);
    assert.deepEqual(await loads(), [], 'and it loads with nothing the delete took');
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

export async function testAMovedNodeKeepsThePathsNamingIt(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('carried paths regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-paths-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-paths-rt-'));
  const track = (at: number, path: string, values: string, update = 0): string =>
    `tracks/${at}/type = "value"\ntracks/${at}/imported = false\ntracks/${at}/enabled = true\n` +
    `tracks/${at}/path = NodePath("${path}")\ntracks/${at}/interp = 1\ntracks/${at}/loop_wrap = true\n` +
    `tracks/${at}/keys = {"times": PackedFloat32Array(0, 1), "transitions": PackedFloat32Array(1, 1), "update": ${update}, "values": ${values}}\n`;
  const well = '[ext_resource type="PackedScene" path="res://well.tscn" id="1_well"]';
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Paths"\n',
    'kept.tres':
      '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_dip"]\n' +
      `resource_name = "dip"\nlength = 1.0\n${track(0, 'Bucket:scale', '[Vector2(1, 1), Vector2(2, 2)]')}\n` +
      '[resource]\n_data = {\n&"dip": SubResource("Animation_dip")\n}\n',
    // Its track leads out of the node that moves from a root inside it, so the copy square.tscn
    // reaches is in the new terms already and is not carried twice.
    'aim.gd': 'extends Resource\n',
    'swing.gd': 'extends Animation\n',
    'hand.tres':
      '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_tug"]\n' +
      `resource_name = "tug"\nlength = 1.0\n${track(0, '../Post:position', '[Vector2(0, 0), Vector2(2, 2)]')}\n` +
      '[resource]\n_data = {\n&"tug": SubResource("Animation_tug")\n}\n',
    'well.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://kept.tres" id="1_kept"]\n' +
      '[ext_resource type="AnimationLibrary" path="res://hand.tres" id="2_hand"]\n' +
      '[ext_resource type="Script" path="res://aim.gd" id="3_aim"]\n' +
      '[ext_resource type="Script" path="res://swing.gd" id="4_swing"]\n\n' +
      '[sub_resource type="Animation" id="Animation_swing"]\nscript = ExtResource("4_swing")\nresource_name = "swing"\nlength = 1.0\n' +
      track(0, 'Bucket:rotation', '[0.0, 0.5]') +
      track(1, 'Bucket/Rope:position', '[Vector2(0, 0), Vector2(0, 4)]') +
      track(2, 'Post:position', '[Vector2(0, 0), Vector2(1, 1)]') +
      // A node square.tscn adds inside its instance, which this scene does not have.
      track(3, 'Bucket/Bell:visible', '[true, false]', 1) +
      '\n[sub_resource type="AnimationLibrary" id="AnimationLibrary_well"]\n_data = {\n&"swing": SubResource("Animation_swing")\n}\n\n' +
      // With a script that is not a tool, whose changes a headless save puts back unless told otherwise.
      '[sub_resource type="Resource" id="Resource_aim"]\nscript = ExtResource("3_aim")\nmetadata/aim = NodePath("../Bucket/Rope")\n\n' +
      // Played from inside Bucket: Hand's and Grip's tracks start at Bucket, Crank's at the root above it.
      `[sub_resource type="Animation" id="Animation_pull"]\nresource_name = "pull"\nlength = 1.0\n${track(0, '../Post:position', '[Vector2(0, 0), Vector2(3, 3)]')}\n` +
      '[sub_resource type="AnimationLibrary" id="AnimationLibrary_grip"]\n_data = {\n&"pull": SubResource("Animation_pull")\n}\n\n' +
      `[sub_resource type="Animation" id="Animation_turn"]\nresource_name = "turn"\nlength = 1.0\n${track(0, 'Post:rotation', '[0.0, 1.0]')}\n` +
      '[sub_resource type="AnimationLibrary" id="AnimationLibrary_crank"]\n_data = {\n&"turn": SubResource("Animation_turn")\n}\n\n' +
      // Names a node square.tscn adds, as the track below does, from the root an instance takes over.
      '[node name="Well" type="Node2D"]\nmetadata/bell = NodePath("Bucket/Bell")\n\n' +
      '[node name="Bucket" type="Sprite2D" parent="."]\nunique_name_in_owner = true\n\n' +
      '[node name="Rope" type="Node2D" parent="Bucket"]\nmetadata/post = NodePath("../../Post")\n\n' +
      '[node name="Hand" type="AnimationPlayer" parent="Bucket"]\nlibraries = {\n&"": ExtResource("2_hand")\n}\n\n' +
      '[node name="Grip" type="AnimationPlayer" parent="Bucket"]\nlibraries = {\n&"": SubResource("AnimationLibrary_grip")\n}\n\n' +
      '[node name="Crank" type="AnimationPlayer" parent="Bucket"]\nroot_node = NodePath("../..")\n' +
      'libraries = {\n&"": SubResource("AnimationLibrary_crank")\n}\n\n' +
      '[node name="Post" type="Node2D" parent="."]\n' +
      'metadata/marks = [NodePath("../Bucket"), NodePath("../Bucket/Rope:position"), 4]\n' +
      'metadata/named = {"rope": NodePath("../Bucket/Rope")}\nmetadata/aimer = SubResource("Resource_aim")\n' +
      'metadata/unique = NodePath("%Bucket/Rope")\n\n' +
      '[node name="Follow" type="RemoteTransform2D" parent="."]\nremote_path = NodePath("../Bucket")\n\n' +
      '[node name="Anim" type="AnimationPlayer" parent="."]\nlibraries = {\n&"": SubResource("AnimationLibrary_well"),\n&"kept": ExtResource("1_kept")\n}\n',
    'square.tscn':
      `[gd_scene format=3]\n\n${well}\n\n[sub_resource type="Animation" id="Animation_look"]\nresource_name = "look"\nlength = 1.0\n` +
      track(0, 'Well1/Bucket:visible', '[true, false]', 1) +
      '\n[sub_resource type="AnimationLibrary" id="AnimationLibrary_square"]\n_data = {\n&"look": SubResource("Animation_look")\n}\n\n' +
      '[node name="Square" type="Node2D"]\n\n[node name="Well1" parent="." instance=ExtResource("1_well")]\n\n' +
      '[node name="Bell" type="Node2D" parent="Well1/Bucket"]\nmetadata/post = NodePath("../../Post")\n\n' +
      // A value of square.tscn's own for a node of the instance, in square.tscn's terms.
      '[node name="Follow" parent="Well1"]\nremote_path = NodePath("../Bucket/Rope")\n\n' +
      '[node name="Tie" type="RemoteTransform2D" parent="."]\nremote_path = NodePath("../Well1/Bucket/Rope")\n\n' +
      '[node name="Show" type="AnimationPlayer" parent="."]\nlibraries = {\n&"": SubResource("AnimationLibrary_square")\n}\n\n' +
      '[editable path="Well1"]\n',
    // Holds nothing a move rewrites but a node path, so only the paths bring it into the follow.
    'plaza.tscn':
      `[gd_scene format=3]\n\n${well}\n\n[node name="Plaza" type="Node2D"]\n\n` +
      '[node name="W" parent="." instance=ExtResource("1_well")]\n\n' +
      '[node name="Tie" type="RemoteTransform2D" parent="."]\nremote_path = NodePath("../W/Bucket")\n',
    // Every node path and track each scene holds that names no node, as an engine loads the scene.
    'check.gd': [
      'extends SceneTree',
      '',
      '',
      'func _init() -> void:',
      '\tfor scene_path: String in ["res://well.tscn", "res://square.tscn", "res://plaza.tscn"]:',
      '\t\tvar root: Node = (load(scene_path) as PackedScene).instantiate()',
      '\t\tvar nodes: Array[Node] = [root]',
      '\t\twhile not nodes.is_empty():',
      '\t\t\tvar node: Node = nodes.pop_back()',
      '\t\t\tnodes.append_array(node.get_children())',
      '\t\t\tvar at: String = "%s %s" % [scene_path, root.get_path_to(node)]',
      '\t\t\tfor property: Dictionary in node.get_property_list():',
      '\t\t\t\t_check(at + " " + str(property["name"]), node, node.get(str(property["name"])))',
      '\t\t\tif node is AnimationPlayer:',
      '\t\t\t\tvar player: AnimationPlayer = node',
      '\t\t\t\tfor name: StringName in player.get_animation_list():',
      '\t\t\t\t\tvar animation: Animation = player.get_animation(name)',
      '\t\t\t\t\tfor track: int in animation.get_track_count():',
      '\t\t\t\t\t\tvar path: NodePath = animation.track_get_path(track)',
      '\t\t\t\t\t\tif player.get_node(player.root_node).get_node_or_null(path) == null:',
      '\t\t\t\t\t\t\tprint("unresolved %s %s/%d %s" % [at, name, track, path])',
      '\t\troot.free()',
      '\tprint("checked")',
      '\tquit()',
      '',
      '',
      'func _check(at: String, node: Node, value: Variant) -> void:',
      '\tif value is NodePath:',
      '\t\tif not (value as NodePath).is_empty() and node.get_node_or_null(value) == null:',
      '\t\t\tprint("unresolved %s %s" % [at, value])',
      '\telif value is Array:',
      '\t\tfor item: Variant in value:',
      '\t\t\t_check(at, node, item)',
      '\telif value is Dictionary:',
      '\t\tfor key: Variant in value:',
      '\t\t\t_check(at, node, value[key])',
      '\telif value is Resource and (value as Resource).get_class() == "Resource":',
      '\t\tfor property: Dictionary in (value as Resource).get_property_list():',
      '\t\t\t_check(at, node, (value as Resource).get(str(property["name"])))',
      '',
    ].join('\n'),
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
  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const result = await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      240_000,
    );
    const parsed = parseTextContent(result);
    assert.ok(parsed !== null, `${name} ${String(args['op'])} answered: ${JSON.stringify(result)}`);
    return parsed;
  };
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  const unresolved = async (): Promise<string[]> => {
    const ran = await runEngine(godotPath, ['--headless', '--path', project, '-s', 'res://check.gd']);
    const said = ran.log.all.map((entry) => entry.text);
    assert.ok(said.includes('checked'), `the check ran: ${said.join(' | ')}`);
    return said.filter((line) => line.startsWith('unresolved ')).toSorted();
  };
  // Each entry an answer lists, in one line: where, what, and the path from and to.
  const lines = (answer: unknown, field: string): string[] => {
    const listed = get(answer, field);
    assert.ok(Array.isArray(listed), `${field} in ${JSON.stringify(answer)}`);
    const said = (value: unknown): string =>
      typeof value === 'string' || typeof value === 'number' ? String(value) : JSON.stringify(value);
    return listed
      .map((entry) => {
        const e = asObject(entry, `an entry of ${field}`);
        const what =
          e['property'] === undefined ? `${said(e['animation'])}/${said(e['track'])}` : said(e['property']);
        const tail =
          e['to'] !== undefined
            ? ` -> ${said(e['to'])}`
            : e['reason'] !== undefined
              ? ` (${said(e['reason'])})`
              : '';
        return `${said(e['scenePath']).replace('res://', '')} ${said(e['nodePath'])} ${what} ${said(e['from'])}${tail}`;
      })
      .toSorted();
  };
  const kept = 'The animation is kept in res://well.tscn, and an edit here would not be saved there.';
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('paths-engine');
    // Only the track naming a node square.tscn adds is unresolved where it is not added, as written.
    const asWritten = [
      'unresolved res://plaza.tscn W metadata/bell Bucket/Bell',
      'unresolved res://plaza.tscn W/Anim swing/3 Bucket/Bell:visible',
      'unresolved res://well.tscn . metadata/bell Bucket/Bell',
      'unresolved res://well.tscn Anim swing/3 Bucket/Bell:visible',
    ];
    assert.deepEqual(await unresolved(), asWritten, 'the fixture resolves before anything moves');

    const renamed = await call('scene_node', {
      op: 'set',
      scenePath: 'well.tscn',
      nodePath: 'Bucket',
      properties: { name: 'Pail' },
    });
    assert.deepEqual(
      lines(renamed, 'retargeted'),
      [
        'plaza.tscn Tie remote_path ../W/Bucket -> ../W/Pail',
        'square.tscn Show look/0 Well1/Bucket:visible -> Well1/Pail:visible',
        'square.tscn Tie remote_path ../Well1/Bucket/Rope -> ../Well1/Pail/Rope',
        'square.tscn Well1/Follow remote_path ../Bucket/Rope -> ../Pail/Rope',
        'well.tscn Anim kept/dip/0 Bucket:scale -> Pail:scale',
        'well.tscn Anim swing/0 Bucket:rotation -> Pail:rotation',
        'well.tscn Anim swing/1 Bucket/Rope:position -> Pail/Rope:position',
        'well.tscn Follow remote_path ../Bucket -> ../Pail',
        'well.tscn Post metadata/aimer ../Bucket/Rope -> ../Pail/Rope',
        'well.tscn Post metadata/marks ../Bucket -> ../Pail',
        'well.tscn Post metadata/marks ../Bucket/Rope:position -> ../Pail/Rope:position',
        'well.tscn Post metadata/named ../Bucket/Rope -> ../Pail/Rope',
        'well.tscn Post metadata/unique %Bucket/Rope -> %Pail/Rope',
      ],
      JSON.stringify(renamed),
    );
    assert.deepEqual(
      lines(renamed, 'notRetargeted'),
      [
        'square.tscn Well1 metadata/bell Bucket/Bell (The value is set in res://well.tscn, and an edit here would not be saved there.)',
        `square.tscn Well1/Anim swing/3 Bucket/Bell:visible (${kept})`,
      ],
      JSON.stringify(renamed),
    );
    assert.deepEqual(
      asArray(get(renamed, 'followed')).map(String).toSorted(),
      ['res://plaza.tscn', 'res://square.tscn'],
      JSON.stringify(renamed),
    );
    assert.equal(get(renamed, 'stillNaming'), undefined, JSON.stringify(renamed));
    assert.ok(fileOf('kept.tres').includes('tracks/0/path = NodePath("Pail:scale")'), fileOf('kept.tres'));
    assert.ok(
      fileOf('well.tscn').includes('metadata/post = NodePath("../../Post")'),
      `a path that moved with its holder and its target is left alone: ${fileOf('well.tscn')}`,
    );
    assert.ok(fileOf('well.tscn').includes('tracks/2/path = NodePath("Post:position")'), fileOf('well.tscn'));
    const lostInSquare = [
      ...asWritten,
      'unresolved res://square.tscn Well1 metadata/bell Bucket/Bell',
      'unresolved res://square.tscn Well1/Anim swing/3 Bucket/Bell:visible',
    ].toSorted();
    assert.deepEqual(
      await unresolved(),
      lostInSquare,
      'after the rename only the track notRetargeted names is lost',
    );

    // Pail goes under Post: paths from inside it to outside change, and the unique name still holds.
    const moved = await call('scene_node', {
      op: 'reparent',
      scenePath: 'well.tscn',
      nodePath: 'Pail',
      newParentPath: 'Post',
    });
    assert.deepEqual(
      lines(moved, 'retargeted'),
      [
        'plaza.tscn Tie remote_path ../W/Pail -> ../W/Post/Pail',
        'square.tscn Show look/0 Well1/Pail:visible -> Well1/Post/Pail:visible',
        'square.tscn Tie remote_path ../Well1/Pail/Rope -> ../Well1/Post/Pail/Rope',
        'square.tscn Well1/Follow remote_path ../Pail/Rope -> ../Post/Pail/Rope',
        'square.tscn Well1/Post/Pail/Bell metadata/post ../../Post -> ../..',
        'well.tscn Anim kept/dip/0 Pail:scale -> Post/Pail:scale',
        'well.tscn Anim swing/0 Pail:rotation -> Post/Pail:rotation',
        'well.tscn Anim swing/1 Pail/Rope:position -> Post/Pail/Rope:position',
        'well.tscn Follow remote_path ../Pail -> ../Post/Pail',
        'well.tscn Post metadata/aimer ../Pail/Rope -> Pail/Rope',
        'well.tscn Post metadata/marks ../Pail -> Pail',
        'well.tscn Post metadata/marks ../Pail/Rope:position -> Pail/Rope:position',
        'well.tscn Post metadata/named ../Pail/Rope -> Pail/Rope',
        'well.tscn Post/Pail/Crank root_node ../.. -> ../../..',
        'well.tscn Post/Pail/Grip pull/0 ../Post:position -> ..:position',
        'well.tscn Post/Pail/Hand tug/0 ../Post:position -> ..:position',
        'well.tscn Post/Pail/Rope metadata/post ../../Post -> ../..',
      ],
      JSON.stringify(moved),
    );
    assert.equal(get(moved, 'notRetargeted'), undefined, JSON.stringify(moved));
    assert.ok(fileOf('well.tscn').includes('metadata/unique = NodePath("%Pail/Rope")'), fileOf('well.tscn'));
    assert.deepEqual(await unresolved(), lostInSquare, 'after the reparent');

    // A delete names every path left pointing at nothing and drops what another scene kept below it.
    const square = fileOf('square.tscn');
    const plaza = fileOf('plaza.tscn');
    const deleted = await call('scene_node', { op: 'delete', scenePath: 'well.tscn', nodePath: 'Post/Pail' });
    assert.deepEqual(
      lines(deleted, 'stillNaming'),
      [
        'plaza.tscn Tie remote_path ../W/Post/Pail',
        'square.tscn Show look/0 Well1/Post/Pail:visible',
        'square.tscn Tie remote_path ../Well1/Post/Pail/Rope',
        'square.tscn Well1/Follow remote_path ../Post/Pail/Rope',
        'well.tscn Anim kept/dip/0 Post/Pail:scale',
        'well.tscn Anim swing/0 Post/Pail:rotation',
        'well.tscn Anim swing/1 Post/Pail/Rope:position',
        'well.tscn Follow remote_path ../Post/Pail',
        'well.tscn Post metadata/aimer Pail/Rope',
        'well.tscn Post metadata/marks Pail',
        'well.tscn Post metadata/marks Pail/Rope:position',
        'well.tscn Post metadata/named Pail/Rope',
        'well.tscn Post metadata/unique %Pail/Rope',
      ],
      JSON.stringify(deleted),
    );
    assert.equal(get(deleted, 'retargeted'), undefined, JSON.stringify(deleted));
    // The node square.tscn added under Pail goes with it, since the engine skips it with a warning
    // on every load. Every other entry square.tscn keeps stays as it was.
    const bell = /\[node name="Bell"[^\n]*\]\n[^\n]*\n\n/;
    assert.match(square, bell, 'square.tscn adds Bell under Pail before the delete');
    assert.deepEqual(
      [get(deleted, 'followed'), get(deleted, 'dropped'), fileOf('square.tscn')],
      [
        ['res://square.tscn'],
        [{ nodePath: 'Well1/Post/Pail/Bell', entry: 'node', scenePath: 'res://square.tscn' }],
        square.replace(bell, ''),
      ],
      JSON.stringify(deleted),
    );
    assert.equal(fileOf('plaza.tscn'), plaza, 'a scene keeping nothing below the node is not rewritten');
    const loaded = await runEngine(godotPath, ['--headless', '--path', project, '-s', 'res://check.gd']);
    const loadSaid = loaded.log.all.map((entry) => entry.text);
    assert.ok(loadSaid.includes('checked'), `the check ran: ${loadSaid.join(' | ')}`);
    assert.deepEqual(
      loadSaid.filter((line) => /vanished|recovery process/.test(line)),
      [],
      'and every scene loads with nothing the delete took',
    );
    assert.ok(
      fileOf('well.tscn').includes('tracks/0/path = NodePath("Post/Pail:rotation")'),
      fileOf('well.tscn'),
    );

    // A scene a headless engine cannot write, since a script replaces a resource it names: its paths
    // are named as left, and the library it plays is put back rather than saved without it.
    const lane = {
      'swap.gd':
        'extends Resource\n\n@export var other: Resource:\n\tset(value):\n\t\tother = Resource.new()\n',
      'lane_lib.tres':
        '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_wave"]\n' +
        `resource_name = "wave"\nlength = 1.0\n${track(0, 'W/Post:position', '[Vector2(0, 0), Vector2(1, 1)]')}\n` +
        '[resource]\n_data = {\n&"wave": SubResource("Animation_wave")\n}\n',
      'lane.tscn':
        `[gd_scene format=3]\n\n${well}\n[ext_resource type="Script" path="res://swap.gd" id="2_swap"]\n` +
        '[ext_resource type="AnimationLibrary" path="res://lane_lib.tres" id="3_lib"]\n\n' +
        '[sub_resource type="Resource" id="Resource_inner"]\n\n' +
        '[sub_resource type="Resource" id="Resource_swap"]\nscript = ExtResource("2_swap")\nother = SubResource("Resource_inner")\n\n' +
        '[node name="Lane" type="Node2D"]\nmetadata/swap = SubResource("Resource_swap")\n\n' +
        '[node name="W" parent="." instance=ExtResource("1_well")]\n\n' +
        '[node name="Tie" type="RemoteTransform2D" parent="."]\nremote_path = NodePath("../W/Post")\n\n' +
        '[node name="Show" type="AnimationPlayer" parent="."]\nlibraries = {\n&"": ExtResource("3_lib")\n}\n',
    };
    for (const [path, content] of Object.entries(lane)) {
      writeFileSync(join(project, path), content);
    }
    const unwritable = await call('scene_node', {
      op: 'set',
      scenePath: 'well.tscn',
      nodePath: 'Post',
      properties: { name: 'Pole' },
    });
    const why = asArray(get(unwritable, 'notFollowed'))
      .filter((entry) => get(entry, 'scenePath') === 'res://lane.tscn')
      .map((entry) => String(get(entry, 'reason')));
    assert.equal(why.length, 1, JSON.stringify(unwritable));
    const reason = String(why[0]);
    assert.match(reason, /^Nothing was written: The embedded resource Resource_swap\.other /, reason);
    const listed = ['notRetargeted', 'retargeted'].flatMap((field) =>
      get(unwritable, field) === undefined ? [] : lines(unwritable, field),
    );
    assert.deepEqual(
      listed.filter((line) => line.startsWith('lane.tscn ')),
      [
        `lane.tscn Show wave/0 W/Post:position (${reason})`,
        `lane.tscn Tie remote_path ../W/Post (${reason})`,
      ],
      JSON.stringify(unwritable),
    );
    assert.equal(fileOf('lane.tscn'), lane['lane.tscn'], 'the scene is as it was');
    assert.equal(fileOf('lane_lib.tres'), lane['lane_lib.tres'], 'and so is the library it plays');
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/**
 * A script's export typed as a node holds the node itself, and the pack writes the path to it as it
 * saves, so a rename hands the file a path the tool never set. A model-driven probe renamed a node
 * a menu script exported as a Control, and the write was refused as a change made by the script.
 * Deleting the node it held logged errors from a freed instance.
 */
export async function testAPropertyHoldingANodeFollowsIt(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('node property regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-node-prop-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-node-prop-rt-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Held"\n',
    'shelf.gd':
      'extends Node2D\n\n@export var aim: Node2D\n@export var marks: Array[Node] = []\n' +
      '@export var named: Dictionary[String, Node] = {}\n',
    'shelf.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://shelf.gd" id="1_shelf"]\n\n' +
      '[node name="Shelf" type="Node2D" node_paths=PackedStringArray("aim", "marks", "named")]\n' +
      'script = ExtResource("1_shelf")\naim = NodePath("Box/Title")\n' +
      'marks = [NodePath("Box/Title"), NodePath("Box")]\nnamed = {\n"title": NodePath("Box/Title")\n}\n\n' +
      '[node name="Box" type="Node2D" parent="."]\n\n[node name="Title" type="Node2D" parent="Box"]\n\n' +
      '[node name="Side" type="Node2D" parent="."]\n\n' +
      // A NodePath, which a delete leaves naming the node rather than clears.
      '[node name="Pointer" type="RemoteTransform2D" parent="."]\nremote_path = NodePath("../Box/Title")\n',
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
  const call = async (args: Record<string, unknown>): Promise<unknown> => {
    const result = await server.request(
      'tools/call',
      { name: 'scene_node', arguments: { projectPath: project, scenePath: 'shelf.tscn', ...args } },
      240_000,
    );
    const parsed = parseTextContent(result);
    assert.ok(parsed !== null, `scene_node ${String(args['op'])} answered: ${JSON.stringify(result)}`);
    return parsed;
  };
  const fileOf = (): string => readFileSync(join(project, 'shelf.tscn'), 'utf8');
  const lines = (answer: unknown, field: string): string[] => {
    const listed = get(answer, field);
    assert.ok(Array.isArray(listed), `${field} in ${JSON.stringify(answer)}`);
    return listed
      .map((entry) => {
        const e = asObject(entry, `an entry of ${field}`);
        const to = e['to'] === undefined ? '' : ` -> ${text(e['to'])}`;
        const cleared = e['cleared'] === undefined ? '' : ` cleared ${text(e['cleared'])}`;
        return `${String(e['nodePath'])} ${String(e['property'])} ${String(e['from'])}${to}${cleared}`;
      })
      .toSorted();
  };
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('node-prop-engine');

    const renamed = await call({ op: 'set', nodePath: 'Box/Title', properties: { name: 'Heading' } });
    assert.deepEqual(
      lines(renamed, 'retargeted'),
      [
        '. aim Box/Title -> Box/Heading',
        '. marks Box/Title -> Box/Heading',
        '. named Box/Title -> Box/Heading',
        'Pointer remote_path ../Box/Title -> ../Box/Heading',
      ],
      JSON.stringify(renamed),
    );
    assert.ok(fileOf().includes('aim = NodePath("Box/Heading")'), fileOf());
    assert.ok(fileOf().includes('NodePath("Box/Heading"), NodePath("Box")]'), fileOf());

    const moved = await call({ op: 'reparent', nodePath: 'Box/Heading', newParentPath: 'Side' });
    assert.deepEqual(
      lines(moved, 'retargeted'),
      [
        '. aim Box/Heading -> Side/Heading',
        '. marks Box/Heading -> Side/Heading',
        '. named Box/Heading -> Side/Heading',
        'Pointer remote_path ../Box/Heading -> ../Side/Heading',
      ],
      JSON.stringify(moved),
    );
    assert.ok(fileOf().includes('aim = NodePath("Side/Heading")'), fileOf());
    assert.ok(fileOf().includes('"title": NodePath("Side/Heading")'), fileOf());

    const deleted = await call({ op: 'delete', nodePath: 'Side/Heading' });
    assert.deepEqual(
      lines(deleted, 'stillNaming'),
      [
        '. aim Side/Heading cleared true',
        '. marks Side/Heading cleared true',
        '. named Side/Heading cleared true',
        'Pointer remote_path ../Side/Heading',
      ],
      JSON.stringify(deleted),
    );
    assert.equal(get(deleted, 'engine_messages'), undefined, JSON.stringify(deleted));
    assert.ok(!fileOf().includes('aim ='), `the node is gone, so nothing names it: ${fileOf()}`);
    assert.ok(fileOf().includes('marks = [null, NodePath("Box")]'), fileOf());
    assert.ok(fileOf().includes('"title": null'), fileOf());
    assert.ok(fileOf().includes('remote_path = NodePath("../Side/Heading")'), fileOf());
    assert.equal(fileOf().split('Heading').length, 2, `only the NodePath still names the node: ${fileOf()}`);
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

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

    const exited = new Promise((resolved) => other.once('exit', resolved));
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
      const ended = new Promise((resolved) => gone.once('exit', resolved));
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

/**
 * What a project's settings name, and what its layers are called, with no editor. A CSV of
 * translations and a GLSL shader were refused a reimport as files no importer built into the
 * engine takes, though the engine's own import pass imports both. A .blend file was given the same
 * reason, when the engine imports it through Blender and, with no Blender set, stops its whole pass
 * at it and exits 0. A setting naming a file that does not exist was written without a word, and
 * validation passed the project while the engine complained of the file on every boot. A layer mask
 * read as a bare number, and one given a layer past 32 was refused with only "holds 0".
 */
export async function testAProjectsFilesAndLayersAreNamedWithNoEditor(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('project files and layers regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-named-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-named-rt-'));
  writeTree(project, {
    // A comment naming a file is no setting naming it. Godot drops comments when it saves, so this
    // holds only until the first write.
    'project.godot':
      '; Engine configuration file.\n; The icon was "res://old_icon.png".\nconfig_version=5\n\n[application]\n\nconfig/name="Named"\nrun/main_scene="res://main.tscn"\n',
    'main.tscn':
      '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n\n[node name="Hero" type="CharacterBody2D" parent="."]\n',
    'text/strings.csv': 'keys,en,de\nGREETING,Hello,Hallo\n',
    'shaders/blur.glsl': '#[compute]\n#version 450\nlayout(local_size_x = 1) in;\nvoid main() {}\n',
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const setting = async (name: string, value: unknown): Promise<JsonRpcMessage> =>
    await call('project_settings', { op: 'set', setting: name, value });
  const references = async (): Promise<string[]> => {
    const read = await call('project_info', { include: ['validation'] });
    const issues = asArray(get(parseTextContent(read), 'validation', 'issues'), 'validation issues');
    return issues
      .filter((issue) => get(issue, 'check') === 'references')
      .map((issue) => asString(get(issue, 'message'), 'a validation issue message'));
  };
  const statusOf = async (path: string): Promise<unknown> =>
    get(parseTextContent(await call('project_import', { op: 'status', resourcePath: path })), 'resources', 0);
  try {
    await server.initialize('regression-test');
    assert.deepEqual(await references(), [], 'nothing missing before a setting names anything');

    // A folder is something a setting can name, and it is there.
    const folder = await setting('editor/script/templates_search_path', 'res://shaders');
    assert.equal(get(parseTextContent(folder), 'saved'), true, textOf(folder) ?? '');
    assert.equal(get(parseTextContent(folder), 'missing_files'), undefined, textOf(folder) ?? '');

    const translations = await setting('internationalization/locale/translations', [
      'res://text/strings.en.translation',
      'res://text/strings.de.translation',
    ]);
    assert.deepEqual(
      get(parseTextContent(translations), 'missing_files'),
      ['res://text/strings.en.translation', 'res://text/strings.de.translation'],
      textOf(translations) ?? '',
    );
    assert.equal(
      get(parseTextContent(translations), 'note'),
      'res://text/strings.en.translation, res://text/strings.de.translation do not exist, and the engine reports them on every boot until they do. project_import reimport makes the translation files from res://text/strings.csv.',
    );
    // A .tres translation is one the engine cannot load as the game starts, so the setting says
    // so, and points at .res rather than at making the .tres it names.
    const texts = await setting('internationalization/locale/translations', ['res://text/strings.de.tres']);
    assert.equal(
      get(parseTextContent(texts), 'note'),
      'res://text/strings.de.tres does not exist, and the engine reports it on every boot until it does. The engine cannot load res://text/strings.de.tres as the game starts: it reports "No loader found" for a .tres translation, and the game shows its keys. The same translation saved as .res loads, as does one imported from a .csv or .po. resource_edit create writes a Translation to a .res path.',
      textOf(texts) ?? '',
    );
    const checked = await call('project_info', { include: ['validation', 'health'] });
    const issues = asArray(get(parseTextContent(checked), 'validation', 'issues'), 'validation issues');
    assert.deepEqual(
      issues.filter((issue) => get(issue, 'check') === 'translations').map((issue) => get(issue, 'message')),
      [
        'The engine cannot load res://text/strings.de.tres as the game starts: it reports "No loader found" for a .tres translation, and the game shows its keys. The same translation saved as .res loads, as does one imported from a .csv or .po',
      ],
      textOf(checked) ?? '',
    );
    assert.match(
      textOf(checked) ?? '',
      /"details": \[[^\]]*No loader found/,
      'and health counts it under its configuration',
    );
    await setting('internationalization/locale/translations', [
      'res://text/strings.en.translation',
      'res://text/strings.de.translation',
    ]);
    const ghost = await setting('autoload/Ghost', '*res://ghost.gd');
    assert.equal(
      get(parseTextContent(ghost), 'note'),
      'res://ghost.gd does not exist, and the engine reports it on every boot until it does.',
      textOf(ghost) ?? '',
    );
    // The main scene has a check of its own, which names it once.
    await setting('application/run/main_scene', 'res://gone.tscn');
    assert.deepEqual(await references(), [
      'res://ghost.gd does not exist, and res://project.godot refers to it',
      'res://text/strings.de.translation does not exist, and res://project.godot refers to it',
      'res://text/strings.en.translation does not exist, and res://project.godot refers to it',
    ]);
    await call('project_settings', { op: 'unset', setting: 'autoload/Ghost' });
    await setting('application/run/main_scene', 'res://main.tscn');

    const fixture: ProjectFilesFixture = { call, setting, references, statusOf, project };
    await settingsThatNameFilesNotYetThere(fixture);
    await aBlendFileStopsTheImportPassUntilItIsLeftOut(fixture);
    await layerMasksReadWithTheProjectsLayerNames(fixture);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/** What the project files and layers case shares once the engine is up. */
interface ProjectFilesFixture {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  setting: (name: string, value: unknown) => Promise<JsonRpcMessage>;
  references: () => Promise<string[]>;
  statusOf: (path: string) => Promise<unknown>;
  project: string;
}

/** Settings that name files not there yet, the import that makes the translations, and the one that reads them. */
async function settingsThatNameFilesNotYetThere(fixture: ProjectFilesFixture): Promise<void> {
  const { call, setting, references, statusOf, project } = fixture;
  // A setting the engine never loads at boot names a missing file without a boot report claimed:
  // one only a tool reads, and the icon, which a headless boot leaves unread.
  for (const [name, value, path] of [
    ['gdharness/tests/not_searched', ['res://tests/nightly'], 'res://tests/nightly'],
    ['application/config/icon', 'res://gone_icon.png', 'res://gone_icon.png'],
  ] as const) {
    const unread = await setting(name, value);
    assert.deepEqual(get(parseTextContent(unread), 'missing_files'), [path], textOf(unread) ?? '');
    assert.equal(get(parseTextContent(unread), 'note'), `${path} does not exist.`, textOf(unread) ?? '');
    await call('project_settings', { op: 'unset', setting: name });
  }
  // A resource file not there yet is one resource_edit writes.
  const layout = await setting('audio/buses/default_bus_layout', 'res://buses.tres');
  assert.equal(
    get(parseTextContent(layout), 'note'),
    'res://buses.tres does not exist. resource_edit create makes res://buses.tres.',
    textOf(layout) ?? '',
  );
  await call('project_settings', { op: 'unset', setting: 'audio/buses/default_bus_layout' });

  assert.equal(get(await statusOf('res://text/strings.csv'), 'status'), 'needs_reimport');
  const imported = await call('project_import', { op: 'reimport' });
  assert.deepEqual(
    get(parseTextContent(imported), 'reimported'),
    ['res://shaders/blur.glsl', 'res://text/strings.csv'],
    textOf(imported) ?? '',
  );
  assert.ok(existsSync(join(project, 'text', 'strings.de.translation')), 'the import made the translations');
  assert.deepEqual(await references(), [], 'and once they are made nothing is missing');
  // An imported translation keeps a hash of each key, so a read listed no messages and named no
  // file that holds them.
  const translated = parseTextContent(
    await call('resource_edit', { op: 'read', resourcePath: 'res://text/strings.de.translation' }),
  );
  assert.equal(
    get(translated, 'messagesNote'),
    'An OptimizedTranslation keeps a hash of each key rather than the key, so it lists no messages. res://text/strings.csv, which it was imported from, holds them.',
    JSON.stringify(translated),
  );
}

/** A .blend file with no Blender set stops the import pass, and the setting that leaves it out lets it through. */
async function aBlendFileStopsTheImportPassUntilItIsLeftOut(fixture: ProjectFilesFixture): Promise<void> {
  const { call, setting, statusOf, project } = fixture;
  // One .blend with no Blender set and the engine imports nothing at all, the CSV beside it too.
  rmSync(join(project, 'text', 'strings.csv.import'));
  writeFileSync(join(project, 'model.blend'), 'not really a blend\n');
  assert.equal(
    get(await statusOf('res://model.blend'), 'reason'),
    'the engine imports .blend files through Blender, which it finds through the editor setting filesystem/import/blender/blender_path. An editor with it set imports them on its scan. An import pass with it unset stops at the first one and imports nothing, and setting filesystem/import/blender/enabled to false has the engine leave them unimported',
  );
  const stopped = await call('project_import', { op: 'reimport' });
  assert.ok(
    (textOf(stopped) ?? '').includes(
      'the import pass stopped at a .blend file and imported nothing: the engine imports .blend files through Blender, which the editor setting filesystem/import/blender/blender_path names, and here it names none. Set it in an editor, or set the project setting filesystem/import/blender/enabled to false with project_settings set, which has the engine leave .blend files unimported.',
    ),
    textOf(stopped) ?? '',
  );
  assert.ok(!existsSync(join(project, 'text', 'strings.csv.import')), 'and nothing was imported');
  await setting('filesystem/import/blender/enabled', false);
  const past = await call('project_import', { op: 'reimport' });
  assert.deepEqual(get(parseTextContent(past), 'reimported'), ['res://text/strings.csv'], textOf(past) ?? '');
  assert.equal(
    get(await statusOf('res://model.blend'), 'reason'),
    'the project sets filesystem/import/blender/enabled to false, so the engine leaves them unimported',
  );
}

/** A layer mask read with the names the project gives its layers, and one given a layer past 32. */
async function layerMasksReadWithTheProjectsLayerNames(fixture: ProjectFilesFixture): Promise<void> {
  const { call, setting, project } = fixture;
  await setting('layer_names/2d_physics/layer_1', 'World');
  await setting('layer_names/2d_physics/layer_2', 'Player');
  const node = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await call('scene_node', { scenePath: 'res://main.tscn', nodePath: 'Hero', ...args });
  await node({ op: 'set', properties: { collision_layer: 2, collision_mask: 5 } });
  const read = await node({ op: 'get' });
  assert.deepEqual(
    get(parseTextContent(read), 'layers'),
    {
      collision_layer: [{ layer: 2, name: 'Player' }],
      collision_mask: [{ layer: 1, name: 'World' }, { layer: 3 }],
    },
    textOf(read) ?? '',
  );
  const before = readFileSync(join(project, 'main.tscn'), 'utf8');
  const past32 = await node({ op: 'set', properties: { collision_layer: 2 ** 32 } });
  assert.equal(
    textOf(past32),
    'CharacterBody2D.collision_layer was given 4294967296 and holds 0 after it was set: it is a mask of the 2d_physics layers, one bit each from layer 1 (1) to layer 32 (2147483648), so it takes 0 to 4294967295 and the engine keeps only those bits. Nothing was written.',
  );
  assert.equal(readFileSync(join(project, 'main.tscn'), 'utf8'), before, 'and the scene is as it was');
}

/**
 * A 3D level read back as it was written, with no editor. The faults this holds:
 * - a light turned 45 degrees down read back as its transform alone
 * - a joint given a node that is not there was saved without a word
 * - a resource built into the scene, given to resource_edit modify, was offered remedies for a
 *   path outside the project
 * - a bake read from meshes passed on the engine's warning unexplained.
 */
export async function testA3DLevelIsReadAsItIsWritten(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('3D level regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-level-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-level-rt-'));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Level"\n',
    'arena.tscn': [
      '[gd_scene format=3]\n',
      '[sub_resource type="StandardMaterial3D" id="StandardMaterial3D_g"]\nalbedo_color = Color(0.2, 0.5, 0.3, 1)\n',
      '[sub_resource type="PlaneMesh" id="PlaneMesh_p"]\nmaterial = SubResource("StandardMaterial3D_g")\nsize = Vector2(10, 10)\n',
      '[sub_resource type="NavigationMesh" id="NavigationMesh_s"]\ngeometry_parsed_geometry_type = 1\n',
      '[sub_resource type="BoxShape3D" id="BoxShape3D_b"]\nsize = Vector3(10, 0.2, 10)\n',
      // Read from a group: with its children, and the group's own nodes alone.
      '[sub_resource type="NavigationMesh" id="NavigationMesh_w"]\ngeometry_source_geometry_mode = 1\ngeometry_source_group_name = &"floors"\n',
      '[sub_resource type="NavigationMesh" id="NavigationMesh_e"]\ngeometry_source_geometry_mode = 2\ngeometry_source_group_name = &"floors"\n',
      '[node name="Arena" type="Node3D"]\n',
      '[node name="Sun" type="DirectionalLight3D" parent="."]\n',
      // Its first column leans into its second, which no rotation and scale make.
      '[node name="Leaning" type="Node3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0.5, 1, 0, 0, 0, 1, 0, 0, 0)\n',
      '[node name="Crate" type="RigidBody3D" parent="."]\n',
      '[node name="Post" type="StaticBody3D" parent="."]\n',
      '[node name="Hinge" type="HingeJoint3D" parent="."]\n',
      '[node name="Paths" type="NavigationRegion3D" parent="."]\n',
      '[node name="Ground" type="MeshInstance3D" parent="Paths"]\nmesh = SubResource("PlaneMesh_p")\n',
      '[node name="Solid" type="NavigationRegion3D" parent="."]\nnavigation_mesh = SubResource("NavigationMesh_s")\n',
      '[node name="Slab" type="StaticBody3D" parent="Solid"]\n',
      '[node name="Shape" type="CollisionShape3D" parent="Solid/Slab"]\nshape = SubResource("BoxShape3D_b")\n',
      // Drawn, and not read: this region reads shapes alone.
      '[node name="Look" type="MeshInstance3D" parent="Solid/Slab"]\nmesh = SubResource("PlaneMesh_p")\n',
      '[node name="Floors" type="Node3D" parent="." groups=["floors"]]\n',
      '[node name="Tile" type="MeshInstance3D" parent="Floors"]\nmesh = SubResource("PlaneMesh_p")\n',
      '[node name="Widely" type="NavigationRegion3D" parent="."]\nnavigation_mesh = SubResource("NavigationMesh_w")\n',
      '[node name="Exactly" type="NavigationRegion3D" parent="."]\nnavigation_mesh = SubResource("NavigationMesh_e")\n',
    ].join('\n'),
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const node = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await call('scene_node', { scenePath: 'arena.tscn', ...args });
  try {
    await server.initialize('regression-test');

    await node({ op: 'set', nodePath: 'Sun', properties: { rotation_degrees: { x: -45, y: 0, z: 0 } } });
    const sun = parseTextContent(await node({ op: 'get', nodePath: 'Sun' }));
    const placed = get(sun, 'placement');
    assert.ok(placed !== undefined, JSON.stringify(sun));
    assert.ok(Math.abs(asNumber(get(placed, 'rotation_degrees', 'x')) + 45) < 1e-3, JSON.stringify(placed));
    assert.deepEqual(get(placed, 'scale'), { x: 1, y: 1, z: 1, _type: 'Vector3' }, JSON.stringify(placed));
    // A half turn is stored as a basis, which reads back as -pi for pi, so each is the same turn.
    const halfTurns: [string, Record<string, unknown>][] = [
      ['HalfTurn', { 'rotation:y': Math.PI }],
      ['OtherHalfTurn', { 'rotation:y': -Math.PI }],
      ['HalfTurnInDegrees', { 'rotation_degrees:y': 180 }],
    ];
    for (const [nodeName, properties] of halfTurns) {
      const added = (await node({ op: 'add', parentNodePath: '.', nodeType: 'Node3D', nodeName, properties }))
        .result;
      assert.notEqual(get(added, 'isError'), true, `${nodeName} is added: ${JSON.stringify(added)}`);
      const turned = get(parseTextContent(await node({ op: 'get', nodePath: nodeName })), 'placement');
      assert.ok(
        Math.abs(Math.abs(asNumber(get(turned, 'rotation_degrees', 'y'))) - 180) < 1e-3,
        JSON.stringify(turned),
      );
    }
    const turnedBack = (
      await node({ op: 'set', nodePath: 'HalfTurn', properties: { 'rotation:y': -Math.PI } })
    ).result;
    assert.notEqual(
      get(turnedBack, 'isError'),
      true,
      `a half turn set the other way is written: ${JSON.stringify(turnedBack)}`,
    );
    const leaning = parseTextContent(await node({ op: 'get', nodePath: 'Leaning' }));
    assert.ok(get(leaning, 'properties', 'transform') !== undefined, JSON.stringify(leaning));
    assert.equal(
      get(leaning, 'placement'),
      undefined,
      `a sheared node is left to its transform: ${JSON.stringify(leaning)}`,
    );

    const joined = parseTextContent(
      await node({ op: 'set', nodePath: 'Hinge', properties: { node_a: '../Crate', node_b: '../Nothing' } }),
    );
    assert.deepEqual(
      get(joined, 'namesNoNode'),
      {
        node_b:
          '../Nothing names no node from Hinge. It is written, as the editor writes one, since that node may be added next. Until it is, node_b finds nothing.',
      },
      JSON.stringify(joined),
    );
    assert.match(readFileSync(join(project, 'arena.tscn'), 'utf8'), /node_b = NodePath\("\.\.\/Nothing"\)/);

    const built = textOf(
      await call('resource_edit', {
        op: 'modify',
        resourcePath: 'res://arena.tscn::StandardMaterial3D_g',
        properties: { roughness: 0.8 },
      }),
    );
    assert.equal(
      built,
      'Path \'res://arena.tscn::StandardMaterial3D_g\' names the resource StandardMaterial3D_g kept inside res://arena.tscn, not a file. resource_edit read reads one by that path, and this argument takes a file.Next:\n- Write it through the node holding it, with scene_node set on res://arena.tscn and a path through the property, such as "mesh/material/albedo_color". scene_node get names the property that holds it',
    );
    const through = parseTextContent(
      await node({ op: 'set', nodePath: 'Paths/Ground', properties: { 'mesh/material/roughness': 0.8 } }),
    );
    // Held in 32 bits, which a plain float's answer does not shorten.
    assert.equal(
      get(through, 'properties', 'mesh/material/roughness'),
      Math.fround(0.8),
      JSON.stringify(through),
    );

    const meshes = parseTextContent(await node({ op: 'bake_navigation', nodePath: 'Paths' }));
    assert.ok(asNumber(get(meshes, 'polygons')) > 0, JSON.stringify(meshes));
    assert.match(
      String(get(meshes, 'meshesNote')),
      /^The engine's warning that it had to parse RenderingServer meshes/,
    );
    const colliders = parseTextContent(await node({ op: 'bake_navigation', nodePath: 'Solid' }));
    assert.ok(asNumber(get(colliders, 'polygons')) > 0, JSON.stringify(colliders));
    assert.equal(
      get(colliders, 'meshesNote'),
      undefined,
      `a bake read from shapes reads no mesh: ${JSON.stringify(colliders)}`,
    );
    // The group's node holds no mesh itself, its child does.
    const widely = parseTextContent(await node({ op: 'bake_navigation', nodePath: 'Widely' }));
    assert.ok(asNumber(get(widely, 'polygons')) > 0, JSON.stringify(widely));
    assert.match(String(get(widely, 'meshesNote')), /^The engine's warning/, JSON.stringify(widely));
    const exactly = parseTextContent(await node({ op: 'bake_navigation', nodePath: 'Exactly' }));
    assert.equal(get(exactly, 'polygons'), 0, JSON.stringify(exactly));
    assert.equal(
      get(exactly, 'meshesNote'),
      undefined,
      `only the group's own node is read: ${JSON.stringify(exactly)}`,
    );
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * A navigation region baked with no editor, and the points it is given read as numbers, through
 * the server and a real engine. The faults this holds:
 * - a point whose field held a word was written as 0, in a vector and in a list of them
 * - the outlines of a NavigationPolygon, a list holding lists, were refused whatever they held
 * - a property of a NavigationAgent2D set on the body it serves was answered with the nearest
 *   physics layer
 * - a region could be baked only by the editor's Bake button.
 */
export async function testANavigationRegionIsBakedWithNoEditor(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('navigation bake regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-bake-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-bake-rt-'));
  const square = (side: number): string =>
    `PackedVector2Array(0, 0, ${side}, 0, ${side}, ${side}, 0, ${side})`;
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Baked"\n',
    // Run, it leaves a file behind. A bake puts the scene in the tree, which would run it.
    'marker.gd':
      'extends Node2D\n\n\nfunc _ready() -> void:\n\tFileAccess.open("res://ran.txt", FileAccess.WRITE).store_string("ran")\n',
    'region.gd': 'extends NavigationRegion2D\n',
    'walled.tscn': [
      '[gd_scene format=3]\n',
      '[ext_resource type="Script" path="res://marker.gd" id="1_m"]\n',
      // A region with a script that is not a tool: what a headless write puts back unless the bake
      // says it changed it.
      '[ext_resource type="Script" path="res://region.gd" id="2_r"]\n',
      `[sub_resource type="NavigationPolygon" id="NavigationPolygon_a"]\noutlines = Array[PackedVector2Array]([${square(512)}])\n`,
      '[sub_resource type="RectangleShape2D" id="RectangleShape2D_b"]\nsize = Vector2(64, 64)\n',
      // An obstacle wider than the outline leaves nothing to walk.
      `[sub_resource type="NavigationPolygon" id="NavigationPolygon_c"]\noutlines = Array[PackedVector2Array]([${square(100)}])\n`,
      '[sub_resource type="RectangleShape2D" id="RectangleShape2D_d"]\nsize = Vector2(400, 400)\n',
      '[node name="Level" type="Node2D"]\nscript = ExtResource("1_m")\n',
      '[node name="Region" type="NavigationRegion2D" parent="."]\nscript = ExtResource("2_r")\nnavigation_polygon = SubResource("NavigationPolygon_a")\n',
      '[node name="Wall" type="StaticBody2D" parent="Region"]\nposition = Vector2(256, 256)\n',
      '[node name="Shape" type="CollisionShape2D" parent="Region/Wall"]\nshape = SubResource("RectangleShape2D_b")\n',
      '[node name="Covered" type="NavigationRegion2D" parent="."]\nnavigation_polygon = SubResource("NavigationPolygon_c")\n',
      '[node name="Slab" type="StaticBody2D" parent="Covered"]\nposition = Vector2(50, 50)\n',
      '[node name="Shape" type="CollisionShape2D" parent="Covered/Slab"]\nshape = SubResource("RectangleShape2D_d")\n',
      '[node name="Bare" type="NavigationRegion2D" parent="."]\n',
      '[node name="Blank" type="NavigationRegion2D" parent="."]\nscript = ExtResource("2_r")\n',
      '[node name="Sparks" type="GPUParticles2D" parent="."]\n',
      '[node name="Slider" type="HSlider" parent="."]\n',
      '[node name="Walker" type="CharacterBody2D" parent="."]\n',
      '[node name="Agent" type="NavigationAgent2D" parent="Walker"]\n',
      '[node name="Pair" type="CharacterBody2D" parent="."]\n',
      '[node name="Agent" type="NavigationAgent2D" parent="Pair"]\n',
      '[node name="Link" type="NavigationLink2D" parent="Pair"]\n',
      // Beside the regions rather than under one, so no bake here reads it.
      '[node name="Crate" type="StaticBody2D" parent="."]\n',
    ].join('\n'),
    // Its obstacles come from a group, and one is outside the region.
    'outline.tres': `[gd_resource type="NavigationPolygon" format=3]\n\n[resource]\noutlines = Array[PackedVector2Array]([${square(300)}])\nsource_geometry_mode = 1\nsource_geometry_group_name = &"walls"\n`,
    'grouped.tscn': [
      '[gd_scene format=3]\n',
      '[ext_resource type="NavigationPolygon" path="res://outline.tres" id="1_p"]\n',
      '[sub_resource type="CircleShape2D" id="CircleShape2D_c"]\nradius = 30.0\n',
      '[node name="Level" type="Node2D"]\n',
      '[node name="Region" type="NavigationRegion2D" parent="."]\nnavigation_polygon = ExtResource("1_p")\n',
      '[node name="Pillar" type="StaticBody2D" parent="." groups=["walls"]]\nposition = Vector2(150, 150)\n',
      '[node name="Shape" type="CollisionShape2D" parent="Pillar"]\nshape = SubResource("CircleShape2D_c")\n',
    ].join('\n'),
    'room.tscn': [
      '[gd_scene format=3]\n',
      '[sub_resource type="NavigationMesh" id="NavigationMesh_a"]\n',
      '[sub_resource type="PlaneMesh" id="PlaneMesh_b"]\nsize = Vector2(10, 10)\n',
      '[sub_resource type="PlaneMesh" id="PlaneMesh_c"]\nsize = Vector2(0.2, 0.2)\n',
      '[node name="Room" type="Node3D"]\n',
      '[node name="Region" type="NavigationRegion3D" parent="."]\nnavigation_mesh = SubResource("NavigationMesh_a")\n',
      '[node name="Floor" type="MeshInstance3D" parent="Region"]\nmesh = SubResource("PlaneMesh_b")\n',
      '[node name="Ledge" type="NavigationRegion3D" parent="."]\n',
      '[node name="Step" type="MeshInstance3D" parent="Ledge"]\nmesh = SubResource("PlaneMesh_c")\n',
      '[node name="Empty" type="NavigationRegion3D" parent="."]\n',
    ].join('\n'),
    // The region and its polygon come from the scene this one inherits.
    'inherits.tscn': [
      '[gd_scene format=3]\n',
      '[ext_resource type="PackedScene" path="res://walled.tscn" id="1_w"]\n',
      '[node name="Level" instance=ExtResource("1_w")]\n',
    ].join('\n'),
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const node = async (scenePath: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'scene_node', arguments: { projectPath: project, scenePath, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const set = async (nodePath: string, properties: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await node('walled.tscn', { op: 'set', nodePath, properties });
  const bake = async (scenePath: string, nodePath: string): Promise<JsonRpcMessage> =>
    await node(scenePath, { op: 'bake_navigation', nodePath });
  // The polygons a resource's text holds, counted as the file has them.
  const polygonsIn = (saved: string, after: string): number => {
    const from = saved.slice(saved.indexOf(after));
    const line = /^polygons = (.*)$/m.exec(from)?.[1] ?? '';
    return line.split('PackedInt32Array(').length - 1;
  };
  const vector = 'A Vector2 is sent as {"x": ..., "y": ...}.';
  const differs = 'Setting it would save a different value than the one asked for.';
  try {
    await server.initialize('regression-test');

    const before = readFileSync(join(project, 'walled.tscn'), 'utf8');
    assert.equal(
      textOf(await set('Walker', { position: { x: 0, y: 'far' } })),
      `CharacterBody2D.position is Vector2 and the value given is Dictionary, which cannot become one. Its y is "far", which is no number. ${vector} ${differs}`,
    );
    assert.equal(
      textOf(await set('Walker', { position: ['a', 'b'] })),
      `CharacterBody2D.position is Vector2 and the value given is Array, which cannot become one. Read by its places, each item is a number. ${vector} ${differs}`,
    );
    assert.equal(
      textOf(await set('Region', { 'navigation_polygon/vertices': [{ x: 0, y: 'far' }] })),
      `NavigationPolygon.vertices is PackedVector2Array and item 0 of the list given is Dictionary, not Vector2. Its y is "far", which is no number. ${vector} ${differs}`,
    );
    assert.equal(
      textOf(
        await set('Region', {
          'navigation_polygon/outlines': [
            [
              [0, 0],
              ['a', 0],
              [3, 4],
            ],
          ],
        }),
      ),
      `NavigationPolygon.outlines holds lists of Vector2, and item 1 of list 0 given is Array, not Vector2. Read by its places, each item is a number. ${vector} ${differs}`,
    );
    assert.equal(
      textOf(await set('Region', { 'navigation_polygon/outlines': [[{ x: 0, y: 'far' }, [1, 2], [3, 4]]] })),
      `NavigationPolygon.outlines holds lists of Vector2, and item 0 of list 0 given is Dictionary, not Vector2. Its y is "far", which is no number. ${vector} ${differs}`,
    );
    assert.equal(
      textOf(await set('Walker', { navigation_layers: 3 })),
      'CharacterBody2D has no property navigation_layers. The nearest it has is collision_layer. The node at Walker/Agent (a NavigationAgent2D) has it.',
    );
    assert.equal(
      textOf(await set('Pair', { navigation_layers: 3 })),
      'CharacterBody2D has no property navigation_layers. The nearest it has is collision_layer. The nodes at Pair/Agent (a NavigationAgent2D) and Pair/Link (a NavigationLink2D) have it.',
    );
    // The engine refuses the value and says so, once: written again to a node as the first write
    // left it, it was refused again and said so twice.
    const none = textOf(await set('Sparks', { amount: 0 })) ?? '';
    assert.ok(
      none.startsWith(
        'GPUParticles2D.amount was given 0 and holds 8 after it was set: the engine changed or refused the value, so nothing was written.',
      ),
      none,
    );
    assert.equal(none.split('Amount of particles cannot be smaller than 1.').length - 1, 1, none);
    assert.equal(readFileSync(join(project, 'walled.tscn'), 'utf8'), before, 'nothing refused was written');
    // A value its range held down is written again once the range that follows it is wider.
    const slid = await set('Slider', { value: 150, max_value: 200 });
    assert.equal(get(parseTextContent(slid), 'properties', 'value'), 150, textOf(slid) ?? '');

    const fixture: NavigationBakeFixture = { set, bake, polygonsIn, project };
    await bakeOfAWalledRegion(fixture);
    await bakeOfCoveredGroupedAndRoomRegions(fixture);
    await bakeOfAnEmptyRegionAndOfAnInheritedOne(fixture);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/** What the navigation bake cases share once the engine is up. */
interface NavigationBakeFixture {
  set: (nodePath: string, properties: Record<string, unknown>) => Promise<JsonRpcMessage>;
  bake: (scenePath: string, nodePath: string) => Promise<JsonRpcMessage>;
  polygonsIn: (saved: string, after: string) => number;
  project: string;
}

/** Numbers sent as words, the bake of a walled region, and one baked from outlines given as lists of places. */
async function bakeOfAWalledRegion(fixture: NavigationBakeFixture): Promise<void> {
  const { set, bake, polygonsIn, project } = fixture;
  // Digits in quotes are a number, as everywhere else a float is written.
  const quoted = await set('Walker', { position: ['1', 2] });
  assert.deepEqual(get(parseTextContent(quoted), 'properties', 'position'), {
    x: 1,
    y: 2,
    _type: 'Vector2',
  });
  const spelled = await set('Walker', { position: { x: 3, y: '4' } });
  assert.deepEqual(get(parseTextContent(spelled), 'properties', 'position'), {
    x: 3,
    y: 4,
    _type: 'Vector2',
  });

  const walled = await bake('walled.tscn', 'Region');
  const saved = readFileSync(join(project, 'walled.tscn'), 'utf8');
  assert.equal(get(parseTextContent(walled), 'savedTo'), 'res://walled.tscn', textOf(walled) ?? '');
  const polygons = asNumber(get(parseTextContent(walled), 'polygons'));
  // The square alone bakes to one polygon. The wall inside it splits that up.
  assert.ok(polygons > 1, `the wall is carved out of the square: ${textOf(walled) ?? ''}`);
  assert.equal(polygonsIn(saved, 'id="NavigationPolygon_a"'), polygons, 'the file holds what was answered');
  assert.equal(existsSync(join(project, 'ran.txt')), false, "and the scene's script did not run for it");

  // The outlines given as lists of places, which the property holds as a bare Array of typed ones.
  const outlined = await set('Bare', { navigation_polygon: { _type: 'NavigationPolygon' } });
  assert.equal(get(parseTextContent(outlined), 'nodePath'), 'Bare', textOf(outlined) ?? '');
  const outlines = await set('Bare', {
    'navigation_polygon/outlines': [
      [
        [0, 0],
        [100, 0],
        [100, 100],
        [0, 100],
      ],
    ],
  });
  assert.deepEqual(
    get(parseTextContent(outlines), 'properties', 'navigation_polygon/outlines', 0, 2),
    { x: 100, y: 100, _type: 'Vector2' },
    textOf(outlines) ?? '',
  );
  const plain = await bake('walled.tscn', 'Bare');
  assert.deepEqual(
    [get(parseTextContent(plain), 'polygons'), get(parseTextContent(plain), 'vertices')],
    [1, 4],
    textOf(plain) ?? '',
  );
  // Nothing read leaves the whole square walkable, which the counts alone do not tell from a bake
  // that read the crate. The walls under the other regions are theirs and go unnamed.
  assert.equal(
    get(parseTextContent(plain), 'note'),
    "No obstacle was read from the region's children (source mode SOURCE_GEOMETRY_ROOT_NODE_CHILDREN), so all the outlines enclose is walkable, less the agent_radius 10.0 kept from their edges. Crate (a StaticBody2D) is outside what was read. The bake reads a node elsewhere when it is in the group navigation_polygon_source_geometry_group and navigation_polygon/source_geometry_mode is SOURCE_GEOMETRY_GROUPS_WITH_CHILDREN. It also reads a node moved under the region.",
    textOf(plain) ?? '',
  );
  // The key and value the note names are ones a set takes as written.
  const [, key, mode] =
    / and (\S+) is (\S+)\. It also reads/.exec(String(get(parseTextContent(plain), 'note'))) ?? [];
  assert.ok(key !== undefined && mode !== undefined, textOf(plain) ?? '');
  const grouping = await set('Bare', { [key]: mode });
  assert.notEqual(get(grouping, 'result', 'isError'), true, textOf(grouping) ?? '');
  assert.match(
    readFileSync(join(project, 'walled.tscn'), 'utf8'),
    /^source_geometry_mode = 1$/m,
    `the mode the note names is set: ${textOf(grouping) ?? ''}`,
  );
  assert.equal(get(parseTextContent(walled), 'note'), undefined, textOf(walled) ?? '');
}

/** The bakes that leave nothing to walk, take their obstacles from a group, and bake a 3D region. */
async function bakeOfCoveredGroupedAndRoomRegions(fixture: NavigationBakeFixture): Promise<void> {
  const { bake, polygonsIn, project } = fixture;
  const covered = await bake('walled.tscn', 'Covered');
  assert.equal(
    get(parseTextContent(covered), 'note'),
    "Nothing was left to walk inside the outlines once the obstacles read from the region's children (source mode SOURCE_GEOMETRY_ROOT_NODE_CHILDREN), and the agent_radius 10.0 kept from their edges, were taken out.",
    textOf(covered) ?? '',
  );

  const grouped = await bake('grouped.tscn', 'Region');
  assert.equal(get(parseTextContent(grouped), 'savedTo'), 'res://outline.tres', textOf(grouped) ?? '');
  const kept = readFileSync(join(project, 'outline.tres'), 'utf8');
  // A pillar in the group, outside the region, is carved out of it.
  assert.ok(asNumber(get(parseTextContent(grouped), 'polygons')) > 1, textOf(grouped) ?? '');
  assert.equal(polygonsIn(kept, '[resource]'), get(parseTextContent(grouped), 'polygons'), kept);
  assert.doesNotMatch(
    readFileSync(join(project, 'grouped.tscn'), 'utf8'),
    /polygons/,
    'the scene names the file',
  );

  const room = await bake('room.tscn', 'Region');
  assert.ok(asNumber(get(parseTextContent(room), 'polygons')) > 0, textOf(room) ?? '');
  assert.equal(
    polygonsIn(readFileSync(join(project, 'room.tscn'), 'utf8'), 'id="NavigationMesh_a"'),
    get(parseTextContent(room), 'polygons'),
  );
  const ledge = await bake('room.tscn', 'Ledge');
  assert.deepEqual(
    [get(parseTextContent(ledge), 'made'), get(parseTextContent(ledge), 'note')],
    [
      'Ledge held no navigation_mesh, so one was made and built into the scene, with the defaults.',
      'The geometry read gave no floor an agent of agent_height 1.5 and agent_radius 0.5 can stand on.',
    ],
    textOf(ledge) ?? '',
  );
  const empty = await bake('room.tscn', 'Empty');
  assert.equal(
    get(parseTextContent(empty), 'note'),
    "No geometry was read from the region's children (source mode SOURCE_GEOMETRY_ROOT_NODE_CHILDREN) with geometry_parsed_geometry_type both, so there was nothing to bake: mesh_instances reads MeshInstance3D nodes, static_colliders the shapes of physics bodies on geometry_collision_mask, and both reads both.",
    textOf(empty) ?? '',
  );
  assert.match(
    readFileSync(join(project, 'room.tscn'), 'utf8'),
    /\[node name="Empty"[^[]*navigation_mesh = SubResource/,
  );
}

/** The bakes of a region with no navigation resource, a node that is no region and an inherited one. */
async function bakeOfAnEmptyRegionAndOfAnInheritedOne(fixture: NavigationBakeFixture): Promise<void> {
  const { bake, project } = fixture;
  const blank = await bake('walled.tscn', 'Blank');
  assert.deepEqual(
    [get(parseTextContent(blank), 'made'), get(parseTextContent(blank), 'note')],
    [
      'Blank held no navigation_polygon, so one was made and built into the scene, with the defaults.',
      'The NavigationPolygon has no outlines, and a 2D bake fills only the area its outlines enclose, less what the obstacles inside take. Give it outlines with scene_node set, such as navigation_polygon/outlines [[[0, 0], [512, 0], [512, 512], [0, 512]]], then bake again.',
    ],
    textOf(blank) ?? '',
  );
  assert.equal(
    textOf(await bake('walled.tscn', 'Walker')),
    "Walker is a CharacterBody2D, not a NavigationRegion2D or a NavigationRegion3D. The scene's are at Region, Covered, Bare, Blank.",
  );
  const inheriting = readFileSync(join(project, 'inherits.tscn'), 'utf8');
  const base = readFileSync(join(project, 'walled.tscn'), 'utf8');
  assert.equal(
    textOf(await bake('inherits.tscn', 'Region')),
    'The NavigationPolygon Region holds is built into res://walled.tscn, and a bake here cannot save that file. Bake the region there, or save the NavigationPolygon to a file of its own.',
  );
  assert.deepEqual(
    [
      readFileSync(join(project, 'inherits.tscn'), 'utf8'),
      readFileSync(join(project, 'walled.tscn'), 'utf8'),
    ],
    [inheriting, base],
    'neither scene was written',
  );
}

/**
 * A theme and a tile set with no editor, through the server and a real engine:
 * - a font size Godot would read back as the theme's default is refused
 * - a theme type that is no class is set as the variation it is and said to be one
 * - an image written since the import is named as not yet imported, with the call that imports
 *   it, which this then makes and follows.
 */
/**
 * scene_node save_branch with no editor: the branch, painted cells and all, becomes a scene of its
 * own, and the scene it came from instances that scene in its place and keeps what it named there.
 */
export async function testABranchIsSavedAsItsOwnSceneWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('save_branch without an editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-branch-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-branch-engine-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Branch"\n',
  );
  writeFileSync(
    join(project, 'tiles.png'),
    pixelPng(8, 8, () => [200, 40, 40, 255]),
  );
  writeFileSync(
    join(project, 'main.gd'),
    // A tool script, so a headless write does not put back what the call changed on the root.
    '@tool\nextends Node2D\n\n@export var tiles_path: NodePath\n@export var sprite: Sprite2D\n\n\n' +
      'func hit() -> void:\n\tpass\n\n\nfunc tiles() -> Node:\n\treturn %Tiles\n',
  );
  writeFileSync(
    join(project, 'hand.gd'),
    'extends Node2D\n\n@export var target: NodePath\n@export var player: Node2D\n\n\n' +
      'func poke() -> void:\n\tpass\n\n\nfunc far() -> Node:\n\treturn %After\n',
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name, arguments: { projectPath: project, ...args } }, 240_000);
  const host = { scenePath: 'res://main.tscn' };
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  const idOf = (scene: string, header: RegExp): string => {
    const line = scene.split('\n').find((one) => header.test(one)) ?? '';
    return / unique_id=(\d+)/.exec(line)?.[1] ?? `no unique_id on ${line}`;
  };
  const nodeBody = (scene: string, name: string): string => {
    const found = new RegExp(`\\[node name="${name}"[^\\n]*\\n([\\s\\S]*?)(?=\\r?\\n\\[|$)`).exec(scene);
    assert.ok(found, `the scene has no node ${name}:\n${scene}`);
    return (found[1] ?? '').trim();
  };
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('branch-engine');
    await call('resource_edit', {
      op: 'create_tileset',
      resourcePath: 'res://set.tres',
      sources: [{ texture: 'res://tiles.png', tileSize: { x: 4, y: 4 } }],
    });
    writeFileSync(
      join(project, 'leaf.tscn'),
      '[gd_scene format=3]\n\n[node name="Leaf" type="Node2D"]\n\n[node name="Inner" type="Node2D" parent="."]\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=8 format=3]\n\n' +
        '[ext_resource type="Script" path="res://main.gd" id="1"]\n' +
        '[ext_resource type="Script" path="res://hand.gd" id="2"]\n' +
        '[ext_resource type="TileSet" path="res://set.tres" id="3"]\n' +
        '[ext_resource type="PackedScene" path="res://leaf.tscn" id="5"]\n\n' +
        '[sub_resource type="CanvasItemMaterial" id="4"]\nblend_mode = 1\n\n' +
        '[sub_resource type="Animation" id="6"]\nresource_name = &"flash"\ntracks/0/type = "value"\n' +
        'tracks/0/imported = false\ntracks/0/enabled = true\ntracks/0/path = NodePath("%Tiles:modulate")\n' +
        'tracks/0/interp = 1\ntracks/0/loop_wrap = true\n' +
        'tracks/0/keys = {"times": PackedFloat32Array(0), "transitions": PackedFloat32Array(1), "update": 0, "values": [Color(1, 1, 1, 1)]}\n\n' +
        '[sub_resource type="AnimationLibrary" id="7"]\n_data = {&"flash": SubResource("6")}\n\n' +
        '[node name="Main" type="Node2D" node_paths=PackedStringArray("sprite")]\nscript = ExtResource("1")\n' +
        'tiles_path = NodePath("%Tiles")\n' +
        'sprite = NodePath("Branch/Sprite")\n\n' +
        '[node name="Before" type="Node2D" parent="."]\n\n' +
        '[node name="Branch" type="Node2D" parent="." groups=["props"]]\nunique_name_in_owner = true\n' +
        'position = Vector2(30, 40)\nrotation = 0.5\nscale = Vector2(2, 2)\n\n' +
        '[node name="Tiles" type="TileMapLayer" parent="Branch"]\nunique_name_in_owner = true\n' +
        'tile_set = ExtResource("3")\n\n' +
        '[node name="Sprite" type="Sprite2D" parent="Branch"]\nmaterial = SubResource("4")\n\n' +
        '[node name="Hand" type="Node2D" parent="Branch" node_paths=PackedStringArray("player")]\n' +
        'script = ExtResource("2")\n' +
        'target = NodePath("../Sprite")\nplayer = NodePath("../../Before")\n\n' +
        '[node name="Arm" type="Node2D" parent="Branch"]\nscript = ExtResource("2")\ntarget = NodePath("../Tiles")\n\n' +
        '[node name="Leaf" parent="Branch" instance=ExtResource("5")]\n\n' +
        '[node name="Inner" parent="Branch/Leaf"]\nposition = Vector2(5, 6)\n\n' +
        '[node name="After" type="Node2D" parent="."]\nunique_name_in_owner = true\n\n' +
        '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries = {&"": SubResource("7")}\n\n' +
        '[connection signal="visibility_changed" from="Branch/Sprite" to="Branch/Hand" method="poke"]\n' +
        '[connection signal="visibility_changed" from="Branch/Sprite" to="Branch/Hand" method="gone" binds= [1]]\n' +
        '[connection signal="visibility_changed" from="Before" to="Branch/Sprite" method="gone" binds= [2]]\n' +
        '[connection signal="visibility_changed" from="Branch" to="." method="hit"]\n' +
        '[connection signal="visibility_changed" from="Before" to="Branch/Hand" method="poke"]\n' +
        '[connection signal="visibility_changed" from="Branch/Hand" to="." method="hit"]\n\n' +
        '[editable path="Branch/Leaf"]\n',
    );
    // A scene inheriting this one and one instancing it, each keeping a value inside the branch.
    writeFileSync(
      join(project, 'heir.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://main.tscn" id="1"]\n\n' +
        '[node name="Main" instance=ExtResource("1")]\n\n' +
        '[node name="Sprite" parent="Branch"]\nmodulate = Color(1, 0, 0, 1)\n',
    );
    writeFileSync(
      join(project, 'outer.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://main.tscn" id="1"]\n\n' +
        '[node name="Outer" type="Node2D"]\n\n[node name="Main" parent="." instance=ExtResource("1")]\n\n' +
        '[node name="Sprite" parent="Main/Branch"]\nmodulate = Color(0, 1, 0, 1)\n\n[editable path="Main"]\n',
    );
    const painted = await call('scene_node', {
      ...host,
      op: 'set_tilemap_cells',
      nodePath: 'Branch/Tiles',
      cells: [
        { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
        { coords: { x: 3, y: -2 }, sourceId: 0, atlasCoords: { x: 1, y: 1 } },
        { coords: { x: -5, y: 7 }, sourceId: 0, atlasCoords: { x: 1, y: 0 } },
      ],
    });
    assert.equal(get(parseTextContent(painted), 'placed'), 3, textOf(painted) ?? '');
    const tilesOf = async (scene: Record<string, unknown>, nodePath: string): Promise<unknown> => {
      const read = parseTextContent(await call('scene_node', { ...scene, op: 'get', nodePath }));
      return { count: get(read, 'cellCount'), cells: get(read, 'cells') };
    };
    const cells = await tilesOf(host, 'Branch/Tiles');
    assert.equal(get(cells, 'count'), 3, JSON.stringify(cells));
    const branchId = idOf(fileOf('main.tscn'), /^\[node name="Branch"/);
    assert.match(branchId, /^\d+$/, fileOf('main.tscn'));

    const saved = parseTextContent(
      await call('scene_node', {
        ...host,
        op: 'save_branch',
        nodePath: 'Branch',
        newScenePath: 'parts/branch',
      }),
    );
    assert.deepEqual(
      [get(saved, 'nodePath'), get(saved, 'newScenePath'), get(saved, 'index')],
      ['Branch', 'res://parts/branch.tscn', 1],
      JSON.stringify(saved),
    );
    assert.deepEqual(
      get(saved, 'retargeted'),
      [
        {
          scenePath: 'res://main.tscn',
          nodePath: '.',
          property: 'tiles_path',
          from: '%Tiles',
          to: 'Branch/Tiles',
        },
        {
          scenePath: 'res://main.tscn',
          nodePath: 'Player',
          animation: 'flash',
          track: 0,
          from: '%Tiles:modulate',
          to: 'Branch/Tiles:modulate',
        },
      ],
      JSON.stringify(saved),
    );
    assert.deepEqual(
      get(saved, 'scriptsNaming'),
      [
        {
          scenePath: 'res://main.tscn',
          nodePath: '.',
          script: 'res://main.gd',
          line: 13,
          from: '%Tiles',
          to: 'Branch/Tiles',
        },
        // A unique node outside the branch, which the new scene's own nodes cannot reach by name.
        {
          scenePath: 'res://parts/branch.tscn',
          nodePath: 'Hand',
          script: 'res://hand.gd',
          line: 12,
          from: '%After',
        },
        {
          scenePath: 'res://parts/branch.tscn',
          nodePath: 'Arm',
          script: 'res://hand.gd',
          line: 12,
          from: '%After',
        },
      ],
      JSON.stringify(saved),
    );
    assert.deepEqual(get(saved, 'followed'), ['res://heir.tscn', 'res://outer.tscn'], JSON.stringify(saved));
    assert.deepEqual(
      get(saved, 'namesOutside'),
      [{ nodePath: 'Hand', property: 'player', names: 'Before', cleared: true }],
      JSON.stringify(saved),
    );

    // The original instances the new scene where the branch was, as the same node.
    const tree = parseTextContent(await call('scene_tree', host));
    assert.deepEqual(
      asArray(get(tree, 'tree', 'children')).map((child) => [get(child, 'name'), get(child, 'instanceOf')]),
      [
        ['Before', undefined],
        ['Branch', 'res://parts/branch.tscn'],
        ['After', undefined],
        ['Player', undefined],
      ],
      JSON.stringify(tree),
    );
    const written = fileOf('main.tscn');
    assert.ok(written.includes('tracks/0/path = NodePath("Branch/Tiles:modulate")'), written);
    assert.equal(idOf(written, /^\[node name="Branch"/), branchId, written);
    const entry = nodeBody(written, 'Branch');
    // Rotation and scale stay in the new scene, which keeps them as the branch had them.
    assert.deepEqual(
      entry.split('\n'),
      ['unique_name_in_owner = true', 'position = Vector2(30, 40)'],
      written,
    );
    for (const line of [
      '[connection signal="visibility_changed" from="Branch" to="." method="hit"]',
      '[connection signal="visibility_changed" from="Before" to="Branch/Hand" method="poke"]',
      '[connection signal="visibility_changed" from="Before" to="Branch/Sprite" method="gone" binds= [2]]',
    ]) {
      assert.ok(written.includes(line), `the scene keeps ${line}: ${written}\n${JSON.stringify(saved)}`);
    }
    assert.ok(!written.includes('Leaf'), `the instance inside the branch went with it: ${written}`);
    // A connection out of the branch from below its top is either in the file or named as lost.
    const outOf = {
      sourceNodePath: 'Branch/Hand',
      signalName: 'visibility_changed',
      targetNodePath: '.',
      methodName: 'hit',
    };
    const lost = asArray(get(saved, 'connectionsLost') ?? []);
    assert.notEqual(
      lost.some((one) => JSON.stringify(one) === JSON.stringify(outOf)),
      written.includes('[connection signal="visibility_changed" from="Branch/Hand" to="." method="hit"]'),
      `${JSON.stringify(lost)}\n${written}`,
    );
    assert.ok(!written.includes('Branch/Sprite" to'), `the branch's own connection went with it: ${written}`);
    assert.ok(!written.includes('[node name="Tiles"'), `the branch's nodes went with it: ${written}`);

    // The paths that named nodes of the branch still name them.
    const root = parseTextContent(await call('scene_node', { ...host, op: 'get', nodePath: '.' }));
    assert.deepEqual(
      [get(root, 'properties', 'tiles_path'), get(root, 'properties', 'sprite')],
      [
        { _type: 'NodePath', path: 'Branch/Tiles' },
        { _type: 'NodePath', path: 'Branch/Sprite' },
      ],
      JSON.stringify(root),
    );
    assert.deepEqual(await tilesOf(host, 'Branch/Tiles'), cells, 'the instance has the cells');

    // The new scene holds the branch as it was, its root back at the origin.
    const part = { scenePath: 'res://parts/branch.tscn' };
    assert.deepEqual(await tilesOf(part, 'Tiles'), cells, 'the new scene has the cells');
    const made = fileOf('parts/branch.tscn');
    const top = nodeBody(made, 'Branch');
    assert.ok(!top.includes('position') && !top.includes('unique_name_in_owner'), made);
    assert.match(made, /^\[node name="Branch" type="Node2D" unique_id=\d+ groups=\["props"\]\]$/m, made);
    for (const line of [
      'rotation = 0.5',
      'scale = Vector2(2, 2)',
      'blend_mode = 1',
      'target = NodePath("../Sprite")',
      '[connection signal="visibility_changed" from="Sprite" to="Hand" method="poke"]',
      '[connection signal="visibility_changed" from="Sprite" to="Hand" method="gone" binds= [1]]',
      '[editable path="Leaf"]',
    ]) {
      assert.ok(made.includes(line), `the new scene holds ${line}: ${made}`);
    }
    assert.equal(nodeBody(made, 'Inner'), 'position = Vector2(5, 6)', made);
    assert.ok(nodeBody(made, 'Tiles').includes('unique_name_in_owner = true'), made);
    assert.ok(!nodeBody(made, 'Hand').includes('player'), `the node outside is cleared: ${made}`);
    assert.match(
      nodeBody(made, 'Arm'),
      /^script = ExtResource\("[^"]+"\)\ntarget = NodePath\("\.\.\/Tiles"\)$/,
      made,
    );

    // The scenes keeping a value inside the branch keep it through their next write.
    for (const [file, scene, nodePath, colour] of [
      ['heir.tscn', 'res://heir.tscn', 'Before', 'Color(1, 0, 0, 1)'],
      ['outer.tscn', 'res://outer.tscn', '.', 'Color(0, 1, 0, 1)'],
    ] as const) {
      const set = await call('scene_node', {
        scenePath: scene,
        op: 'set',
        nodePath,
        properties: { position: { x: 1, y: 2 } },
      });
      assert.equal(get(parseTextContent(set), 'ok') ?? true, true, textOf(set) ?? '');
      assert.equal(nodeBody(fileOf(file), 'Sprite'), `modulate = ${colour}`, fileOf(file));
    }

    for (const [args, said] of [
      [{ nodePath: '.', newScenePath: 'res://whole.tscn' }, /The root is the whole scene/],
      [{ nodePath: 'Before', newScenePath: 'res://parts/branch.tscn' }, /already exists/],
      [{ nodePath: 'Before', newScenePath: 'res://main.tscn' }, /the scene the branch is in/],
      [
        { nodePath: 'Branch', newScenePath: 'res://again.tscn' },
        /is an instance of res:\/\/parts\/branch\.tscn/,
      ],
      [
        { nodePath: 'Branch/Tiles', newScenePath: 'res://again.tscn' },
        /inside the scene instanced at Branch/,
      ],
    ] as const) {
      const refused = await call('scene_node', { ...host, op: 'save_branch', ...args });
      assert.match(textOf(refused) ?? '', said, JSON.stringify(args));
    }
    assert.ok(!existsSync(join(project, 'again.tscn')) && !existsSync(join(project, 'whole.tscn')));
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

export async function testAThemeAndATilesetWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('theme and tile set without an editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-theme-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-theme-engine-rt-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\n\nconfig/name="Theme"\n');
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name, arguments: { projectPath: project, ...args } }, 240_000);
  const theme = { resourcePath: 'res://theme.tres' };
  const fontSize = async (size: unknown): Promise<JsonRpcMessage> =>
    await call('resource_edit', {
      ...theme,
      op: 'set_theme_font_size',
      controlType: 'Label',
      fontSizeName: 'font_size',
      size,
    });
  const colour = async (controlType: string): Promise<unknown> =>
    parseTextContent(
      await call('resource_edit', {
        ...theme,
        op: 'set_theme_color',
        controlType,
        colorName: 'font_color',
        color: { r: 1, g: 0, b: 0, a: 1 },
      }),
    );
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('theme-engine');

    await call('resource_edit', { ...theme, op: 'create', resourceType: 'Theme' });
    const sized = parseTextContent(await fontSize(12));
    // Named as every other resource_edit answer names the file it wrote.
    assert.deepEqual([get(sized, 'size'), get(sized, 'resourcePath')], [12, 'res://theme.tres']);
    for (const [size, said] of [
      [
        -3,
        'size must be 1 or more, not -3: the theme would hold it, and Godot reads a size of 0 or less as unset and draws the default size instead.',
      ],
      [
        0,
        'size must be 1 or more, not 0: the theme would hold it, and Godot reads a size of 0 or less as unset and draws the default size instead.',
      ],
      [12.5, 'size is a whole number of pixels, and 12.5 is not one.'],
    ] as const) {
      assert.equal(textOf(await fontSize(size)), said, `size ${JSON.stringify(size)}`);
    }
    assert.match(fileOf('theme.tres'), /\nLabel\/font_sizes\/font_size = 12\n/, 'and the size set is kept');

    for (const kind of ['Button', 'PopupMenu']) {
      const set = await colour(kind);
      assert.deepEqual([get(set, 'controlType'), get(set, 'resourcePath')], [kind, 'res://theme.tres']);
      assert.equal(get(set, 'note'), undefined, `${kind} is a class a theme styles: ${JSON.stringify(set)}`);
    }
    const variation = await colour('Buton');
    assert.match(
      text(get(variation, 'note')),
      /^Buton is not a Control or Window class, so this is a type variation: it styles only a control whose theme_type_variation is Buton\. If a class was meant, the nearest (?:is|are) Button(?:, [A-Za-z]+)*, and remove_theme_item with controlType Buton takes this out\.$/,
      JSON.stringify(variation),
    );
    assert.match(fileOf('theme.tres'), /\nButon\/colors\/font_color = Color\(1, 0, 0, 1\)\n/);
    // Any name is an item, so one a class never reads is written and answered as set.
    const misspelt = parseTextContent(
      await call('resource_edit', {
        ...theme,
        op: 'set_theme_color',
        controlType: 'Button',
        colorName: 'font_colour',
        color: { r: 0, g: 0, b: 1, a: 1 },
      }),
    );
    assert.match(
      text(get(misspelt, 'note')),
      /^The engine's theme gives Button no colour font_colour, so only a script asking for it by name reads it\. The nearest it has (?:is|are) font_color(?:, [a-z_]+)*\. remove_theme_item with item colors\/font_colour takes it out\.$/,
      JSON.stringify(misspelt),
    );
    const oddSize = parseTextContent(
      await call('resource_edit', {
        ...theme,
        op: 'set_theme_font_size',
        controlType: 'Button',
        fontSizeName: 'font_sise',
        size: 20,
      }),
    );
    assert.match(
      text(get(oddSize, 'note')),
      /^The engine's theme gives Button no font size font_sise, so only a script asking for it by name reads it\. The nearest it has is font_size\. remove_theme_item with item font_sizes\/font_sise takes it out\.$/,
      JSON.stringify(oddSize),
    );
    // A colour as its html code, as scene_node takes one, and a word that is neither form.
    const coded = parseTextContent(
      await call('resource_edit', {
        ...theme,
        op: 'set_theme_color',
        controlType: 'Label',
        colorName: 'font_color',
        color: '#ff8000',
      }),
    );
    assert.deepEqual(
      [
        get(coded, 'color', 'r'),
        Math.round(Number(get(coded, 'color', 'g')) * 255),
        get(coded, 'color', 'b'),
      ],
      [1, 128, 0],
      JSON.stringify(coded),
    );
    assert.equal(
      textOf(
        await call('resource_edit', {
          ...theme,
          op: 'set_theme_color',
          controlType: 'Label',
          colorName: 'font_color',
          color: 'orange',
        }),
      ),
      'color is {"r": .., "g": .., "b": .., "a": ..} from 0 to 1, a optional, or an html code such as "#ff8000" or "#ff800080". "orange" is neither.',
    );
    // The way back from a misspelt type: one item out, or the whole type, and what the theme does
    // not hold is refused with the names it does.
    const remove = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
      await call('resource_edit', { ...theme, op: 'remove_theme_item', ...args });
    const gone = parseTextContent(await remove({ controlType: 'Buton' }));
    assert.deepEqual(get(gone, 'removed'), ['Buton/colors/font_color'], JSON.stringify(gone));
    assert.doesNotMatch(fileOf('theme.tres'), /^Buton\//m, fileOf('theme.tres'));
    assert.match(fileOf('theme.tres'), /\nButton\/colors\/font_color = Color\(1, 0, 0, 1\)\n/);
    const one = parseTextContent(await remove({ controlType: 'Label', item: 'colors/font_color' }));
    assert.deepEqual(get(one, 'removed'), ['Label/colors/font_color'], JSON.stringify(one));
    assert.doesNotMatch(fileOf('theme.tres'), /^Label\/colors\//m, fileOf('theme.tres'));
    assert.match(fileOf('theme.tres'), /\nLabel\/font_sizes\/font_size = 12\n/, 'and its other item stays');
    assert.equal(
      textOf(await remove({ controlType: 'Labl' })),
      'res://theme.tres holds no type Labl. The nearest it has is Label',
    );
    assert.equal(
      textOf(await remove({ controlType: 'Label', item: 'font_sizes/font_szie' })),
      'Label has no item font_sizes/font_szie. The nearest it has is font_sizes/font_size',
    );
    // A variation's base is stored beside its items rather than as one, and goes with the type.
    writeFileSync(
      join(project, 'variant.tres'),
      '[gd_resource type="Theme" format=3]\n\n[resource]\nFancy/base_type = &"Button"\nFancy/colors/font_color = Color(0, 1, 0, 1)\n',
    );
    const variant = { resourcePath: 'res://variant.tres', op: 'remove_theme_item', controlType: 'Fancy' };
    const itemOut = parseTextContent(await call('resource_edit', { ...variant, item: 'colors/font_color' }));
    assert.deepEqual(get(itemOut, 'removed'), ['Fancy/colors/font_color'], JSON.stringify(itemOut));
    assert.match(fileOf('variant.tres'), /^Fancy\/base_type = &"Button"$/m, fileOf('variant.tres'));
    assert.equal(
      textOf(await call('resource_edit', { ...variant, item: 'colors/font_color' })),
      'Fancy holds no items, only the type it varies, Button. Without item, remove_theme_item takes it out.',
    );
    const typeOut = parseTextContent(await call('resource_edit', variant));
    assert.deepEqual(get(typeOut, 'removed'), ['Fancy/base_type'], JSON.stringify(typeOut));
    assert.doesNotMatch(fileOf('variant.tres'), /^Fancy\//m, fileOf('variant.tres'));
    // A name cut at three would leave out a fourth that only adds to the word as the others do.
    await call('resource_edit', {
      op: 'create',
      resourcePath: 'res://box.tres',
      resourceType: 'StyleBoxFlat',
    });
    const corners =
      textOf(
        await call('resource_edit', {
          op: 'modify',
          resourcePath: 'res://box.tres',
          properties: { corner_radius: 6 },
        }),
      ) ?? '';
    for (const corner of ['top_left', 'top_right', 'bottom_right', 'bottom_left']) {
      assert.match(corners, new RegExp(`\\bcorner_radius_${corner}\\b`), corners);
    }

    const fixture: ThemeEngineFixture = { call, fileOf, project };
    const made = await themeEngineTileSets(fixture);
    await themeEngineBlankCells(fixture, made);
    await themeEngineTilemapCells(fixture);
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/** What the theme and tile set cases share once the engine is up. */
interface ThemeEngineFixture {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  fileOf: (file: string) => string;
  project: string;
}

/** The tile set cases: a texture not yet imported, a second source, layers and terrains written by path. */
async function themeEngineTileSets(fixture: ThemeEngineFixture): Promise<unknown> {
  const { call, fileOf, project } = fixture;
  writeFileSync(join(project, 'late.png'), solidPng(200, 60, 60));
  const tileset = {
    op: 'create_tileset',
    resourcePath: 'res://set.tres',
    sources: [{ texture: 'res://late.png', tileSize: { x: 2, y: 2 } }],
  };
  assert.equal(
    textOf(await call('resource_edit', tileset)),
    'sources[0].texture: res://late.png has not been imported, so the engine has no texture for it yet. project_import reimport with resourcePath res://late.png imports it.',
  );
  assert.ok(!existsSync(join(project, 'set.tres')), 'and no tile set is written');
  const reimported = await call('project_import', { op: 'reimport', resourcePath: 'res://late.png' });
  assert.ok(existsSync(join(project, 'late.png.import')), textOf(reimported) ?? JSON.stringify(reimported));
  const made = parseTextContent(await call('resource_edit', tileset));
  assert.equal(asArray(get(made, 'sources')).length, 1, JSON.stringify(made));
  // The file leaves the default 16 by 16 out, so the answer is where the size is said.
  assert.deepEqual(get(made, 'tileSize'), { x: 2, y: 2 }, JSON.stringify(made));
  const wide = parseTextContent(
    await call('resource_edit', {
      ...tileset,
      resourcePath: 'res://wide.tres',
      sources: [{ texture: 'res://late.png', tileSize: { x: 2, y: 1 } }],
    }),
  );
  assert.deepEqual(get(wide, 'tileSize'), { x: 2, y: 1 }, JSON.stringify(wide));
  assert.match(fileOf('set.tres'), /\[gd_resource type="TileSet"/);
  assert.equal(
    textOf(await call('resource_edit', tileset)),
    'res://set.tres already exists, and create_tileset builds a whole new TileSet, which would replace everything in it, the tiles a scene paints with among them. Give resourcePath a path nothing is at.',
  );

  // A layer the TileSet has none of yet is made by writing to it, and so is a tile's polygon on
  // it, reached in the atlas source the TileSet holds. One past the next is refused.
  const set = { op: 'modify', resourcePath: 'res://set.tres' };
  const square = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ];
  assert.equal(
    textOf(await call('resource_edit', { ...set, properties: { 'physics_layer_1/collision_layer': 1 } })),
    'TileSet has 0 physics layers, and a new one goes after the last, so physics_layer_1 cannot be written yet: write physics_layer_0 first.',
  );
  const layered = await call('resource_edit', {
    ...set,
    properties: {
      'physics_layer_0/collision_layer': 2,
      'sources/0/0:0/0/physics_layer_0/polygon_0/points': square,
    },
  });
  assert.equal(get(parseTextContent(layered), 'resourcePath'), 'res://set.tres', textOf(layered) ?? '');
  assert.match(fileOf('set.tres'), /^physics_layer_0\/collision_layer = 2$/m, fileOf('set.tres'));
  assert.match(
    fileOf('set.tres'),
    /^0:0\/0\/physics_layer_0\/polygon_0\/points = PackedVector2Array\(-1, -1, 1, -1, 1, 1, -1, 1\)$/m,
    fileOf('set.tres'),
  );
  // A custom data layer's type by its name, as the inspector lists it, and a tile's value on it.
  await call('resource_edit', {
    ...set,
    properties: { 'custom_data_layer_0/name': 'damage', 'custom_data_layer_0/type': 'int' },
  });
  await call('resource_edit', { ...set, properties: { 'sources/0/1:0/0/custom_data_0': 5 } });
  assert.match(fileOf('set.tres'), /^custom_data_layer_0\/type = 2$/m, fileOf('set.tres'));
  // The atlas source read by its own path keeps what its tiles hold on the TileSet's layers, which
  // went with the TileSet once the read let go of it.
  const atlasId = /\[sub_resource type="TileSetAtlasSource" id="([^"]+)"\]/.exec(fileOf('set.tres'))?.[1];
  const atlasRead = parseTextContent(
    await call('resource_edit', { op: 'read', resourcePath: `res://set.tres::${atlasId}` }),
  );
  assert.deepEqual(
    [
      get(atlasRead, 'properties', '0:0/0/physics_layer_0/polygon_0/points', 0),
      get(atlasRead, 'properties', '1:0/0/custom_data_0'),
    ],
    [{ x: -1, y: -1, _type: 'Vector2' }, 5],
    JSON.stringify(atlasRead),
  );
  // A list inside a list grows through its own add method, given the index of the one around it.
  const terrains = await call('resource_edit', {
    ...set,
    properties: { 'terrain_set_0/mode': 1, 'terrain_set_0/terrain_0/name': 'Grass' },
  });
  assert.equal(get(parseTextContent(terrains), 'resourcePath'), 'res://set.tres', textOf(terrains) ?? '');
  assert.match(fileOf('set.tres'), /^terrain_set_0\/terrain_0\/name = "Grass"$/m, fileOf('set.tres'));
  // A tile's properties are named with the colon of its atlas coordinates, which is no component
  // path, so this was refused as "TileSetAtlasSource has no property 0".
  const peering =
    textOf(
      await call('resource_edit', {
        ...set,
        properties: {
          'sources/0/0:0/0/terrain_set': 0,
          'sources/0/0:0/0/terrain_peering_bits/top_left_corner': 0,
        },
      }),
    ) ?? '';
  assert.match(
    peering,
    /^TileSetAtlasSource has no property 0:0\/0\/terrain_peering_bits\/top_left_corner\. The nearest it has (?:is|are) 0:0\/0\/terrains_peering_bit\/top_left_corner\b/,
    peering,
  );
  assert.equal(
    textOf(
      await call('resource_edit', {
        ...set,
        properties: { 'sources/0/1:0/0/physics_layer_0/polygon_1/points': square },
      }),
    ),
    '1:0/0/physics_layer_0 has 0 polygons, and a new one goes after the last, so 1:0/0/physics_layer_0/polygon_1 cannot be written yet: write 1:0/0/physics_layer_0/polygon_0 first.',
  );
  return made;
}

/** The tile set that leaves a transparent cell blank and names the strip no tile reaches. */
async function themeEngineBlankCells(fixture: ThemeEngineFixture, made: unknown): Promise<void> {
  const { call, project } = fixture;
  // A cell wholly transparent gets no tile, and a strip the tile size does not reach is in none,
  // and the answer names both rather than leaving a count to be worked back.
  writeFileSync(
    join(project, 'atlas.png'),
    pixelPng(10, 4, (x) => (x >= 4 && x < 8 ? [0, 0, 0, 0] : [200, 40, 40, 255])),
  );
  await call('project_import', { op: 'reimport', resourcePath: 'res://atlas.png' });
  const spaced = parseTextContent(
    await call('resource_edit', {
      op: 'create_tileset',
      resourcePath: 'res://spaced.tres',
      sources: [{ texture: 'res://atlas.png', tileSize: { x: 4, y: 4 } }],
    }),
  );
  assert.deepEqual(
    get(spaced, 'sources', 0),
    {
      sourceId: 0,
      texture: 'res://atlas.png',
      tiles: 1,
      leftBlank: [{ x: 1, y: 0 }],
      notInAnyTile: 'res://atlas.png is 10 by 4, so 2 px on the right is in no 4 by 4 tile.',
    },
    JSON.stringify(spaced),
  );
  assert.equal(get(made, 'sources', 0, 'leftBlank'), undefined, 'a picture with no blank cell names none');
  assert.equal(get(made, 'sources', 0, 'notInAnyTile'), undefined, 'and one the tiles divide has no strip');
}

/** The tile map cases of the theme and tile set fixture: cells refused, a tile set in a file and one built in. */
async function themeEngineTilemapCells(fixture: ThemeEngineFixture): Promise<void> {
  const { call, fileOf, project } = fixture;
  // Every cell refused is named by where it is, and -1 erases one, as set_cell takes it.
  writeFileSync(
    join(project, 'map.tscn'),
    '[gd_scene format=3]\n\n[node name="Map" type="Node2D"]\n\n[node name="Ground" type="TileMapLayer" parent="."]\n\n' +
      '[node name="Built" type="TileMapLayer" parent="."]\n\n[node name="Bare" type="TileMapLayer" parent="."]\n',
  );
  const bare = { scenePath: 'res://map.tscn', nodePath: 'Bare' };
  const cell = { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } };
  assert.equal(
    textOf(await call('scene_node', { ...bare, op: 'set_tilemap_cells', cells: [cell] })),
    'Bare has no TileSet, so no cell can name a source. scene_node set with properties {"tile_set": "res://..."} on Bare gives it one, a TileSet file such as resource_edit create_tileset makes.',
  );
  await call('scene_node', { ...bare, op: 'set', properties: { tile_set: 'res://set.tres' } });
  const given = parseTextContent(
    await call('scene_node', { ...bare, op: 'set_tilemap_cells', cells: [cell] }),
  );
  assert.equal(
    get(given, 'placed'),
    1,
    `and the call it names lets the paint through: ${JSON.stringify(given)}`,
  );
  const map = { scenePath: 'res://map.tscn', nodePath: 'Ground' };
  await call('scene_node', { ...map, op: 'set', properties: { tile_set: 'res://set.tres' } });
  // A TileSet kept in its own file is written there, and one built into the scene through it.
  assert.equal(
    textOf(
      await call('scene_node', {
        ...map,
        op: 'set',
        properties: { 'tile_set/physics_layer_1/collision_layer': 4 },
      }),
    ),
    'TileMapLayer.tile_set is res://set.tres, a file of its own, so physics_layer_1/collision_layer is written there, with resource_edit modify on res://set.tres.',
  );
  assert.equal(
    textOf(
      await call('scene_node', {
        ...map,
        op: 'set',
        properties: { 'tile_set:physics_layer_1/collision_layer': 4 },
      }),
    ),
    'TileMapLayer.tile_set is an Object, which a path does not step into: a path reaches the components of a vector, a colour, a rectangle or a transform. A property of the resource it holds is reached with a slash: tile_set/physics_layer_1/collision_layer.',
  );
  const built = { scenePath: 'res://map.tscn', nodePath: 'Built', op: 'set' };
  await call('scene_node', { ...built, properties: { tile_set: { _type: 'TileSet' } } });
  const reachedIn = await call('scene_node', {
    ...built,
    properties: { 'tile_set/physics_layer_0/collision_layer': 8 },
  });
  assert.deepEqual(
    get(parseTextContent(reachedIn), 'properties'),
    { 'tile_set/physics_layer_0/collision_layer': 8 },
    textOf(reachedIn) ?? '',
  );
  assert.match(
    fileOf('map.tscn'),
    /\[sub_resource type="TileSet" id="[^"]+"\]\nphysics_layer_0\/collision_layer = 8\n/,
    fileOf('map.tscn'),
  );
  const paint = async (cells: unknown[]): Promise<JsonRpcMessage> =>
    await call('scene_node', { ...map, op: 'set_tilemap_cells', cells });
  assert.equal(
    textOf(
      await paint([
        { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
        { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 5, y: 5 } },
        { coords: { x: 2, y: -1 }, sourceId: 3, atlasCoords: { x: 0, y: 0 } },
      ]),
    ),
    'cells[1] at (1, 0): source 0 has no tile at (5, 5). It has tiles at (0, 0), (0, 1), (1, 0), (1, 1). cells[2] at (2, -1) names source 3, and the TileSet has source 0. sourceId -1 erases a cell. Nothing was placed.',
  );
  const painted = parseTextContent(
    await paint([
      { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
      { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 1, y: 1 } },
    ]),
  );
  assert.deepEqual([get(painted, 'placed'), get(painted, 'erased')], [2, 0], JSON.stringify(painted));
  const erased = parseTextContent(await paint([{ coords: { x: 0, y: 0 }, sourceId: -1 }]));
  assert.deepEqual([get(erased, 'placed'), get(erased, 'erased')], [0, 1], JSON.stringify(erased));
  // A cell named twice ends as its last entry, which leaves the file as it was.
  const twice = await paint([
    { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
    { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 1, y: 1 } },
    { coords: { x: 2, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
    { coords: { x: 2, y: 0 }, sourceId: -1 },
  ]);
  const ended = parseTextContent(twice);
  assert.deepEqual([get(ended, 'placed'), get(ended, 'erased')], [1, 1], textOf(twice) ?? '');
  // The format version, then the one cell left: (1, 0) from source 0 at (1, 1), alternative 0.
  assert.ok(
    fileOf('map.tscn').includes(
      'tile_map_data = PackedByteArray(0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0)\n',
    ),
    `the erased cell is gone from the file, as the editor saves it: ${fileOf('map.tscn')}`,
  );
  const ground = parseTextContent(await call('scene_node', { ...map, op: 'get' }));
  assert.deepEqual(
    get(ground, 'cells'),
    [{ coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 1, y: 1 }, alternativeTile: 0 }],
    JSON.stringify(ground),
  );
  // The tree counts the cells the file keeps as packed bytes, and names the call that lists them.
  const tree = parseTextContent(
    await call('scene_tree', { scenePath: 'res://map.tscn', includeProperties: true }),
  );
  assert.deepEqual(
    asArray(get(tree, 'tree', 'children')).map((child) => [
      get(child, 'name'),
      get(child, 'cellCount'),
      get(child, 'cellsListedBy'),
    ]),
    [
      ['Ground', 1, 'scene_node get with nodePath Ground, which lists them as set_tilemap_cells takes them'],
      ['Built', undefined, undefined],
      ['Bare', 1, 'scene_node get with nodePath Bare, which lists them as set_tilemap_cells takes them'],
    ],
    JSON.stringify(tree),
  );
  // A TileMap keeps its cells in layers of its own, and drops an erased one only as they update too.
  writeFileSync(
    join(project, 'old.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="TileSet" path="res://set.tres" id="1_set"]\n\n' +
      '[node name="Old" type="TileMap"]\ntile_set = ExtResource("1_set")\n',
  );
  const old = { scenePath: 'res://old.tscn', nodePath: '.', op: 'set_tilemap_cells' };
  await call('scene_node', {
    ...old,
    cells: [
      { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
      { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 1, y: 1 } },
    ],
  });
  const oldErased = parseTextContent(
    await call('scene_node', { ...old, cells: [{ coords: { x: 0, y: 0 }, sourceId: -1 }] }),
  );
  assert.deepEqual([get(oldErased, 'placed'), get(oldErased, 'erased')], [0, 1], JSON.stringify(oldErased));
  // (1, 0), then source 0 with the atlas column above it, then the atlas row with alternative 0.
  assert.ok(
    fileOf('old.tscn').includes('layer_0/tile_data = PackedInt32Array(1, 65536, 1)\n'),
    `the erased cell is gone from the TileMap's file: ${fileOf('old.tscn')}`,
  );
  assert.equal(
    textOf(await call('scene_node', { ...map, op: 'set', properties: { tile_set: 'res://missing.tres' } })),
    "No resource at res://missing.tres for tile_set. The project's .tres files are res://box.tres, res://set.tres, res://spaced.tres, res://theme.tres, res://variant.tres, res://wide.tres.",
  );

  // AudioBusLayout lists bus/1/name only once bus 1 exists, and setting it is what makes the bus.
  // It declares bus/1/send a float and holds the name of the bus it sends to.
  const buses = { resourcePath: 'res://buses.tres', op: 'modify' };
  await call('resource_edit', { ...buses, op: 'create', resourceType: 'AudioBusLayout' });
  const skipped =
    textOf(await call('resource_edit', { ...buses, properties: { 'bus/2/name': 'Music' } })) ?? '';
  assert.match(
    skipped,
    /^Setting bus\/2\/name would also make bus\/1, which nothing was given for: write bus\/1 first\./,
    skipped,
  );
  const sfx =
    textOf(
      await call('resource_edit', {
        ...buses,
        properties: {
          'bus/1/name': 'Sfx',
          'bus/1/send': 'Master',
          'bus/1/effect/0/effect': { _type: 'AudioEffectReverb' },
          'bus/1/effect/0/enabled': true,
        },
      }),
    ) ?? '';
  assert.match(sfx, /^\{/, sfx);
  const layout = fileOf('buses.tres');
  for (const line of [
    /\[sub_resource type="AudioEffectReverb" id="([^"]+)"\]/,
    /\nbus\/1\/name = &"Sfx"\n/,
    /\nbus\/1\/send = &"Master"\n/,
    /\nbus\/1\/effect\/0\/effect = SubResource\("[^"]+"\)\n/,
    /\nbus\/1\/effect\/0\/enabled = true\n/,
  ]) {
    assert.match(layout, line, layout);
  }
  assert.doesNotMatch(layout, /bus\/2\//, `the refused write made no bus 2: ${layout}`);

  // SpriteFrames hands its animations back sorted by name with loop as a number, which read as a
  // write the engine had changed.
  const frames = { resourcePath: 'res://frames.tres', op: 'modify' };
  await call('resource_edit', { ...frames, op: 'create', resourceType: 'SpriteFrames' });
  const animated =
    textOf(
      await call('resource_edit', {
        ...frames,
        properties: {
          animations: [
            {
              name: 'rest',
              speed: 8,
              loop: true,
              frames: [{ texture: { _type: 'Resource', path: 'res://late.png' }, duration: 1 }],
            },
            { name: 'idle', speed: 5, loop: false, frames: [] },
          ],
        },
      }),
    ) ?? '';
  assert.match(animated, /^\{/, animated);
  assert.match(
    fileOf('frames.tres'),
    /"loop": 0,\n"name": &"idle",[\s\S]*"texture": ExtResource\("[^"]+"\)[\s\S]*"loop": 1,\n"name": &"rest",/,
    fileOf('frames.tres'),
  );
  // A picture imported as Keep File has an import file and no resource to load.
  writeFileSync(join(project, 'kept.png'), solidPng(4, 4, 4));
  writeFileSync(join(project, 'kept.png.import'), '[remap]\n\nimporter="keep"\n');
  const kept =
    textOf(
      await call('resource_edit', {
        ...frames,
        properties: {
          animations: [
            {
              name: 'rest',
              speed: 8,
              loop: true,
              frames: [{ texture: { _type: 'Resource', path: 'res://kept.png' } }],
            },
          ],
        },
      }),
    ) ?? '';
  assert.match(
    kept,
    /res:\/\/kept\.png is imported with importer keep, which makes no resource of it for the value\. Set importer in res:\/\/kept\.png\.import to the one wanted, such as texture for an image, then project_import reimport with resourcePath res:\/\/kept\.png imports it\./,
    kept,
  );
}

/**
 * resource_edit move with no editor, through the server and a real engine: a preview writes
 * nothing, and the move of a directory holding a global class leaves the class cache naming it at
 * its new path and every changed script compiling in a fresh engine. Needs no editor, which the
 * other resource_edit ops do.
 */
export async function testAMoveWithNoEditorLeavesTheProjectLoading(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('move without an editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-move-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-move-engine-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Move"\nrun/main_scene="res://main.tscn"\n',
  );
  mkdirSync(join(project, 'lib'));
  writeFileSync(
    join(project, 'lib', 'told.gd'),
    'class_name Told\nextends Node\n\nconst HELPER := preload("helper.gd")\n',
  );
  writeFileSync(join(project, 'lib', 'helper.gd'), 'extends RefCounted\n');
  writeFileSync(
    join(project, 'user.gd'),
    'extends Node\n\nconst SCRIPT := preload("res://lib/told.gd")\n\nvar typed: Told = SCRIPT.new()\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://lib/told.gd" id="1_told"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1_told")\n',
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const move = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'resource_edit', arguments: { op: 'move', projectPath: project, ...args } },
      240_000,
    );
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    const uid = readFileSync(join(project, 'lib', 'told.gd.uid'), 'utf8');
    await server.initialize('move-engine');

    const previewed = parseTextContent(
      await move({ resourcePath: 'res://lib', newPath: 'res://code/lib', preview: true }),
    );
    assert.equal(get(previewed, 'preview'), true, JSON.stringify(previewed));
    assert.deepEqual(get(previewed, 'moved'), {
      from: 'res://lib',
      to: 'res://code/lib',
      files: 4,
      paths: [
        'res://code/lib/helper.gd',
        'res://code/lib/helper.gd.uid',
        'res://code/lib/told.gd',
        'res://code/lib/told.gd.uid',
      ],
    });
    assert.ok(
      existsSync(join(project, 'lib', 'told.gd')) && !existsSync(join(project, 'code')),
      'a preview writes nothing',
    );

    // A script with no uid yet gets one from the import pass, a file in the project nothing named.
    writeFileSync(join(project, 'late.gd'), 'extends Node\n');
    const moved = parseTextContent(await move({ resourcePath: 'res://lib', newPath: 'res://code/lib' }));
    assert.equal(get(moved, 'ok'), true, `the move did not settle: ${JSON.stringify(moved)}`);
    assert.ok(existsSync(join(project, 'late.gd.uid')), 'the import pass wrote one');
    assert.deepEqual(get(moved, 'writtenByImport'), ['res://late.gd.uid'], JSON.stringify(moved));
    assert.equal(get(moved, 'written'), true);
    assert.deepEqual(get(moved, 'compiled', 'failed'), [], JSON.stringify(get(moved, 'compiled')));
    assert.equal(get(moved, 'uidTable'), 'rebuilt by an import pass');
    assert.equal(
      readFileSync(join(project, 'code', 'lib', 'told.gd.uid'), 'utf8'),
      uid,
      'the UID moved with it',
    );
    assert.ok(!existsSync(join(project, 'lib')));
    const cache = readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8');
    assert.match(cache, /"class": &"Told",[\s\S]*?"path": "res:\/\/code\/lib\/told\.gd"/);
    assert.doesNotMatch(cache, /"res:\/\/lib\/told\.gd"/, 'the old path is gone from the cache');
    assert.match(readFileSync(join(project, 'main.tscn'), 'utf8'), /path="res:\/\/code\/lib\/told\.gd"/);
    assert.match(readFileSync(join(project, 'user.gd'), 'utf8'), /preload\("res:\/\/code\/lib\/told\.gd"\)/);

    const outside =
      textOf(await move({ resourcePath: 'res://main.tscn', newPath: join(project, '..', 'main.tscn') })) ??
      '';
    assert.match(outside, /outside the project/, outside);
    // Pointing projectPath elsewhere cannot help a file of this project go outside it.
    assert.match(
      outside,
      /Give newPath inside the project, relative to it, such as "scenes\/main\.tscn" or "res:\/\/scenes\/main\.tscn"\. The file goes only where the project is, so copy it elsewhere by hand afterwards/,
      outside,
    );
    assert.doesNotMatch(outside, /Point projectPath/, outside);
    assert.ok(existsSync(join(project, 'main.tscn')), 'and nothing was moved');
  } finally {
    await server.stop();
    sweep(project);
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
