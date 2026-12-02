import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEngine } from '../../src/engine-run.js';
import { runImport } from '../../src/headless.js';
import { asArray, asObject, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import {
  resolveGodotPath,
  withAKinProject,
  withASceneProject,
} from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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
        for (const child of asArray(get(entry, 'children'))) {
          walk(child);
        }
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
