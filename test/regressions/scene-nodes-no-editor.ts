import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../../src/headless.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { toolSpec } from '../../src/tool-definitions.js';
import { asArray, asObject, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import {
  busyScript,
  resolveGodotPath,
  setsOf,
  withASceneProject,
} from '../support/regression/scene-projects.js';
import { listedText } from '../support/regression/scene-trees.js';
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
