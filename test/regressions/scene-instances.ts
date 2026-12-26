import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asArray, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { resolveGodotPath, withAKinProject } from '../support/regression/scene-projects.js';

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

export async function testEditableChildrenAreOpenedAndClosedWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('editable children without an editor regression skipped (Godot not found)');
    return;
  }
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
