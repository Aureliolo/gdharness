import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../../src/headless.js';
import { asArray, asObject, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';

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
        'Loud Node2D Loud <res://loud.tscn (LoudThing)',
      ],
      JSON.stringify(tree),
    );
    assert.match(text(get(tree, 'readBy')), /headless engine, since no editor serves this project/);
    assert.equal(get(tree, 'unsavedInEditor'), undefined, 'only an editor can say what it holds unsaved');
    const answerKeys = (answer: unknown): string[] =>
      Object.keys(asObject(answer))
        .filter((key) => !key.startsWith('engine_'))
        .toSorted();
    assert.deepEqual(answerKeys(tree), ['readBy', 'readFrom', 'tree'], JSON.stringify(tree));
    assert.ok(!existsSync(join(project, 'init_ran.txt')), 'the read ran a node script of the scene');

    const shown = get(
      parseTextContent(await call('scene_tree', { scenePath: 'world.tscn', includeProperties: true })),
      'tree',
    );
    assert.deepEqual(get(at(shown, 'Pet'), 'properties', 'position'), { x: 9, y: 9, _type: 'Vector2' });
    assert.equal(get(at(shown, 'Pet/Body'), 'properties', 'visible'), false, 'the inherited scene hides it');
    assert.equal(get(at(shown, 'Loud'), 'properties', 'speed'), 9, 'a script property the file sets');
    assert.equal(get(at(shown, '.'), 'properties', 'grow_horizontal'), 2, 'what the anchors preset set');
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
    assert.deepEqual(
      ['.', 'First', 'Pet', 'Pet/Body', 'Pet/Body/Added', 'Loud'].map((path) =>
        get(at(shown, path), 'setHere'),
      ),
      [undefined, undefined, ['position'], [], undefined, []],
      JSON.stringify(shown),
    );
    assert.ok(!existsSync(join(project, 'init_ran.txt')), 'reading the properties ran a node script');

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

interface ReadFromTheFileFixture {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  project: string;
  answerKeys: (answer: unknown) => string[];
}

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

  // Godot's JSON writer sorts keys unless told not to, which would reorder a map.
  const ledger = parseTextContent(
    await call('resource_edit', { op: 'read', resourcePath: 'res://ledger.tres' }),
  );
  const entries = get(asObject(get(ledger, 'properties')), 'entries');
  assert.deepEqual(Object.keys(asObject(entries)), ['zeta', 'alpha', 'mid'], JSON.stringify(ledger));

  const notAScene = textOf(await call('scene_tree', { scenePath: 'res://panel.tres' })) ?? '';
  assert.match(
    notAScene,
    /res:\/\/panel\.tres is a StyleBoxFlat, not a scene: resource_edit read/,
    notAScene,
  );
  assert.doesNotMatch(notAScene, /No loader found/, notAScene);
  const notAResource = textOf(await call('resource_edit', { op: 'read', resourcePath: 'world.tscn' })) ?? '';
  assert.match(notAResource, /res:\/\/world\.tscn is a scene: scene_tree reads its nodes/, notAResource);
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

async function animationsAndKeptResourcesReadWithNoEditor(fixture: ReadFromTheFileFixture): Promise<void> {
  const { call, project, answerKeys } = fixture;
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
