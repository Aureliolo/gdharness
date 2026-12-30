import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withoutLooksElsewhere } from '../../src/editor-log.js';
import { hook } from '../support/editor/hook.js';
import { SCENE } from '../support/editor/project.js';
import { fileText, nodeBody, nodePaths } from '../support/editor/scene-reads.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, get, text } from '../support/json.js';

export async function testAWriteBesideAViewportTextureSaysNothingOfItsPath({
  call,
  project,
  printed,
}: Editor): Promise<void> {
  mkdirSync(join(project, 'viewport_texture'), { recursive: true });
  writeFileSync(
    join(project, 'viewport_texture', 'view.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n' +
      '[sub_resource type="ViewportTexture" id="1"]\nresource_local_to_scene = true\nviewport_path = NodePath("Ground")\n\n' +
      '[node name="Root" type="Node2D"]\n\n' +
      '[node name="Ground" type="SubViewport" parent="."]\n\n' +
      '[node name="Picture" type="Sprite2D" parent="."]\ntexture = SubResource("1")\n',
  );
  const scene = { projectPath: project, scenePath: 'res://viewport_texture/view.tscn' };
  await call('editor_rescan', { projectPath: project });
  const before = printed().length;
  await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Picture',
    properties: { position: { x: 12, y: 34 } },
  });
  await delay(1000);
  assert.deepEqual(
    get(await call('scene_node', { ...scene, op: 'get', nodePath: 'Picture' }), 'properties', 'position'),
    { _type: 'Vector2', x: 12, y: 34 },
    'the write went through',
  );
  assert.match(
    fileText(project, 'viewport_texture/view.tscn'),
    /viewport_path = NodePath\("Ground"\)/,
    'and the texture still names its viewport',
  );
  const said = printed().slice(before);
  assert.doesNotMatch(withoutLooksElsewhere(said), /Path to node is invalid/, said.slice(-3000));
  const theirs = said.replaceAll('res://addons/gdharness_editor/', 'res://game/');
  assert.equal(withoutLooksElsewhere(theirs), theirs, "a game's own load of such a scene is left as printed");
}

// Godot's socket takes 64 KiB a message unless told otherwise and drops a larger answer.
export async function testALargeValueCrossesTheEditorsSocket({ call, project }: Editor): Promise<void> {
  mkdirSync(join(project, 'large'), { recursive: true });
  writeFileSync(
    join(project, 'large', 'note.tscn'),
    '[gd_scene format=3]\n\n[node name="Root" type="Node"]\n',
  );
  const scene = { projectPath: project, scenePath: 'res://large/note.tscn' };
  await call('editor_rescan', { projectPath: project });
  const note = 'abcdefgh'.repeat(128 * 1024);
  await call('scene_node', { ...scene, op: 'set', nodePath: '.', properties: { editor_description: note } });
  const read = get(await call('scene_node', { ...scene, op: 'get', nodePath: '.' }), 'properties');
  assert.equal(get(read, 'editor_description'), note, 'the mebibyte comes back whole');
}

export async function testABatchIsWrittenToAnOpenSceneWholeOrNotAtAll({
  call,
  refusal,
  project,
}: Editor): Promise<void> {
  mkdirSync(join(project, 'batched'), { recursive: true });
  writeFileSync(
    join(project, 'batched', 'open.tscn'),
    '[gd_scene format=3]\n\n[node name="Root" type="Node2D"]\n',
  );
  const scene = { projectPath: project, scenePath: 'res://batched/open.tscn', op: 'batch' };
  await call('editor_rescan', { projectPath: project });
  await hook(project, { op: 'open', path: scene.scenePath });
  const built = [
    { op: 'add', nodeName: 'Pips', nodeType: 'Node2D' },
    { op: 'add', parentNodePath: 'Pips', nodeName: 'Pip1', nodeType: 'Sprite2D' },
    { op: 'set', match: { group: 'none_yet', name: 'Pip*' }, properties: { visible: false } },
  ];
  const before = fileText(project, 'batched/open.tscn');
  const refused = await refusal('scene_node', { ...scene, operations: built });
  assert.match(refused, /Nothing was written: operations\[2\] \(set\): No node/);
  assert.equal(fileText(project, 'batched/open.tscn'), before);

  const written = await call('scene_node', { ...scene, operations: built.slice(0, 2) });
  assert.equal(get(written, 'writtenBy'), 'the editor', text(written));
  const tree = get(await call('scene_tree', { projectPath: project, scenePath: scene.scenePath }), 'tree');
  assert.ok(nodePaths(tree).includes('Pips/Pip1'), text(tree));
}

export async function testABranchIsSavedAsItsOwnScene({ call, refusal, project }: Editor): Promise<void> {
  mkdirSync(join(project, 'branch'), { recursive: true });
  await call('editor_rescan', { projectPath: project });
  await call('resource_edit', {
    projectPath: project,
    resourcePath: 'res://branch/set.tres',
    op: 'create_tileset',
    sources: [{ texture: 'res://tiles/atlas.png', tileSize: { x: 4, y: 4 } }],
  });
  writeFileSync(
    join(project, 'branch', 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n' +
      '[ext_resource type="TileSet" path="res://branch/set.tres" id="1"]\n\n' +
      '[node name="Main" type="Node2D"]\n\n' +
      '[node name="Follow" type="RemoteTransform2D" parent="."]\nremote_path = NodePath("%Tiles")\n\n' +
      '[node name="Branch" type="Node2D" parent="."]\nposition = Vector2(8, 9)\n\n' +
      '[node name="Tiles" type="TileMapLayer" parent="Branch"]\nunique_name_in_owner = true\n' +
      'tile_set = ExtResource("1")\n\n' +
      '[node name="Sprite" type="Sprite2D" parent="Branch"]\n\n' +
      '[connection signal="visibility_changed" from="Follow" to="Branch/Sprite" method="hide"]\n',
  );
  await call('editor_rescan', { projectPath: project });
  const host = { projectPath: project, scenePath: 'res://branch/main.tscn' };
  await call('scene_node', {
    ...host,
    op: 'set_tilemap_cells',
    nodePath: 'Branch/Tiles',
    cells: [
      { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
      { coords: { x: 2, y: 3 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
    ],
  });
  const tilesOf = async (scenePath: string, nodePath: string): Promise<unknown> => {
    const read = await call('scene_node', { projectPath: project, scenePath, op: 'get', nodePath });
    return { count: get(read, 'cellCount'), cells: get(read, 'cells') };
  };
  const cells = await tilesOf(host.scenePath, 'Branch/Tiles');
  assert.equal(get(cells, 'count'), 2, JSON.stringify(cells));
  const idOf = (scene: string): string =>
    / unique_id=(\d+)/.exec(
      scene.split('\n').find((line) => line.startsWith('[node name="Branch"')) ?? '',
    )?.[1] ?? 'none';
  const branchId = idOf(fileText(project, 'branch/main.tscn'));
  assert.match(branchId, /^\d+$/, fileText(project, 'branch/main.tscn'));

  const saved = await call('scene_node', {
    ...host,
    op: 'save_branch',
    nodePath: 'Branch',
    newScenePath: 'res://branch/part.tscn',
  });
  assert.deepEqual(
    get(saved, 'retargeted'),
    [
      {
        scenePath: 'res://branch/main.tscn',
        nodePath: 'Follow',
        property: 'remote_path',
        from: '%Tiles',
        to: '../Branch/Tiles',
      },
    ],
    text(saved),
  );
  const tree = await call('scene_tree', host);
  assert.deepEqual(
    asArray(get(tree, 'tree', 'children'), 'children').map((child) => [
      get(child, 'name'),
      get(child, 'instanceOf'),
    ]),
    [
      ['Follow', undefined],
      ['Branch', 'res://branch/part.tscn'],
    ],
    text(tree),
  );
  const held = fileText(project, 'branch/main.tscn');
  assert.equal(idOf(held), branchId, held);
  assert.equal(nodeBody(held, 'Branch'), 'position = Vector2(8, 9)', held);
  assert.ok(
    held.includes('[connection signal="visibility_changed" from="Follow" to="Branch/Sprite" method="hide"]'),
    held,
  );
  assert.deepEqual(await tilesOf(host.scenePath, 'Branch/Tiles'), cells, 'the instance has the cells');
  assert.deepEqual(await tilesOf('res://branch/part.tscn', 'Tiles'), cells, 'the new scene has the cells');
  assert.ok(!nodeBody(fileText(project, 'branch/part.tscn'), 'Branch').includes('position'));
  assert.match(
    await refusal('scene_node', {
      ...host,
      op: 'save_branch',
      nodePath: 'Branch',
      newScenePath: 'res://branch/again.tscn',
    }),
    /is an instance of res:\/\/branch\/part\.tscn/,
  );
}

export async function testSceneNodes({ call, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };

  await call('scene_create', { ...scene, rootNodeType: 'Node2D' });
  assert.ok(existsSync(join(project, 'fixture.tscn')), 'scene_create should write the scene file');

  await call('scene_node', { ...scene, op: 'add', nodeType: 'Button', nodeName: 'Press' });
  const worded = await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Press',
    properties: { text: 'Go' },
  });
  assert.equal(get(worded, 'alsoChanged'), undefined, `a text moves nothing else: ${JSON.stringify(worded)}`);
  const sized = await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Press',
    properties: { size: { x: 120, y: 40 } },
  });
  assert.deepEqual(
    get(sized, 'alsoChanged'),
    { offset_right: { was: 0, now: 120 }, offset_bottom: { was: 0, now: 40 } },
    `the editor names the offsets a size set: ${JSON.stringify(sized)}`,
  );

  const read = await call('scene_node', { ...scene, op: 'get', nodePath: 'Press' });
  assert.equal(get(read, 'properties', 'text'), 'Go', 'the property should read back off the node');
  assert.equal(get(read, 'note'), undefined, 'a node with something set needs no note');
  assert.match(fileText(project, 'fixture.tscn'), /text = "Go"/, 'and be in the saved scene');

  const bare = await call('scene_node', { ...scene, op: 'get', nodePath: '.' });
  assert.deepEqual(get(bare, 'properties'), {}, JSON.stringify(bare));
  assert.match(
    String(get(bare, 'note')),
    /at its default.*includeDefaults: true lists them/,
    JSON.stringify(bare),
  );
  const whole = await call('scene_node', { ...scene, op: 'get', nodePath: '.', includeDefaults: true });
  assert.ok(get(whole, 'properties', 'position') !== undefined, JSON.stringify(whole));
  assert.equal(get(whole, 'note'), undefined, 'and a read that lists them needs no note');
  await call('scene_node', { ...scene, op: 'add', nodeType: 'CollisionShape2D', nodeName: 'Hit' });
  await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Hit',
    properties: { shape: { _type: 'CircleShape2D', radius: 8 } },
  });
  const hit = await call('scene_node', { ...scene, op: 'get', nodePath: 'Hit', includeDefaults: true });
  assert.deepEqual(
    get(hit, 'properties', 'shape'),
    { _type: 'CircleShape2D', radius: 8, custom_solver_bias: 0, resource_name: '' },
    JSON.stringify(hit),
  );
  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Hit' });

  await call('scene_node', { ...scene, op: 'add', nodeType: 'Node2D', nodeName: 'Panel' });
  await call('scene_node', { ...scene, op: 'duplicate', nodePath: 'Press', newName: 'Copy' });
  await call('scene_node', { ...scene, op: 'reparent', nodePath: 'Copy', newParentPath: 'Panel' });

  assert.deepEqual(
    nodePaths(get(await call('scene_tree', scene), 'tree')),
    ['.', 'Panel', 'Panel/Copy', 'Press'],
    'the duplicate should be under its new parent',
  );
  assert.match(fileText(project, 'fixture.tscn'), /\[node name="Copy" type="Button" parent="Panel"/);

  const panelId = /^\[node name="Panel" type="Node2D" parent="\." unique_id=(\d+)\]$/m.exec(
    fileText(project, 'fixture.tscn'),
  )?.[1];
  assert.ok(panelId !== undefined, fileText(project, 'fixture.tscn'));
  const retyped = await call('scene_node', {
    ...scene,
    op: 'change_type',
    nodePath: 'Panel',
    nodeType: 'Marker2D',
  });
  assert.equal(get(retyped, 'wasType'), 'Node2D', JSON.stringify(retyped));
  assert.match(
    fileText(project, 'fixture.tscn'),
    new RegExp(String.raw`^\[node name="Panel" type="Marker2D" parent="\." unique_id=${panelId}\]$`, 'm'),
  );
  assert.match(fileText(project, 'fixture.tscn'), /\[node name="Copy" type="Button" parent="Panel"/);
  await call('scene_node', { ...scene, op: 'change_type', nodePath: 'Panel', nodeType: 'Node2D' });
  assert.match(
    fileText(project, 'fixture.tscn'),
    new RegExp(String.raw`^\[node name="Panel" type="Node2D" parent="\." unique_id=${panelId}\]$`, 'm'),
  );

  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Panel/Copy' });
  assert.deepEqual(nodePaths(get(await call('scene_tree', scene), 'tree')), ['.', 'Panel', 'Press']);
  assert.doesNotMatch(fileText(project, 'fixture.tscn'), /name="Copy"/, 'and be gone from the file');

  await call('scene_node', { ...scene, op: 'set', nodePath: 'Panel', properties: { name: 'Shelf' } });
  assert.deepEqual(
    nodePaths(get(await call('scene_tree', scene), 'tree')),
    ['.', 'Press', 'Shelf'],
    'a set of name should rename the node',
  );
  assert.match(fileText(project, 'fixture.tscn'), /\[node name="Shelf" type="Node2D" parent="\."[ \]]/);
  await call('scene_node', { ...scene, op: 'set', nodePath: 'Shelf', properties: { name: 'Panel' } });

  const saved = await call('scene_create', { ...scene, op: 'save' });
  assert.equal(get(saved, 'savedPath'), SCENE, 'a save should answer with where it went');
  const copy = 'res://made/copy.tscn';
  await call('scene_create', { ...scene, op: 'save_as', newPath: copy });
  assert.deepEqual(
    nodePaths(get(await call('scene_tree', { projectPath: project, scenePath: copy }), 'tree')),
    ['.', 'Panel', 'Press'],
    'and a copy should hold the same nodes, in a directory the save made',
  );

  writeFileSync(
    join(project, 'menu.tscn'),
    '[gd_scene format=3]\n\n[node name="Main" type="Control"]\nlayout_mode = 3\nanchors_preset = 0\n\n' +
      '[node name="Menu" type="VBoxContainer" parent="."]\nlayout_mode = 1\nanchors_preset = 8\n' +
      'anchor_left = 0.5\nanchor_top = 0.5\nanchor_right = 0.5\nanchor_bottom = 0.5\n' +
      'offset_left = -150.0\noffset_top = -80.0\noffset_right = 150.0\noffset_bottom = 80.0\n',
  );
  const menu = { projectPath: project, scenePath: 'res://menu.tscn' };
  const row = await call('scene_node', {
    ...menu,
    op: 'add',
    parentNodePath: 'Menu',
    nodeType: 'HBoxContainer',
    nodeName: 'Row',
  });
  assert.deepEqual(
    get(row, 'alsoSaved'),
    [
      { node: 'Menu', property: 'grow_horizontal', saved: 2 },
      { node: 'Menu', property: 'grow_vertical', saved: 2 },
    ],
    `the editor names the grow directions it saved on the menu: ${JSON.stringify(row)}`,
  );
  const again = await call('scene_node', {
    ...menu,
    op: 'add',
    parentNodePath: 'Menu',
    nodeType: 'HBoxContainer',
    nodeName: 'Other',
  });
  assert.equal(
    get(again, 'alsoSaved'),
    undefined,
    `and nothing once the file says them: ${JSON.stringify(again)}`,
  );

  writeFileSync(
    join(project, 'menu_set.tscn'),
    '[gd_scene format=3]\n\n[node name="Main" type="Control"]\nlayout_mode = 3\nanchors_preset = 0\n\n' +
      '[node name="Menu" type="VBoxContainer" parent="."]\nlayout_mode = 1\nanchors_preset = 8\n' +
      'anchor_left = 0.5\nanchor_top = 0.5\nanchor_right = 0.5\nanchor_bottom = 0.5\n' +
      'offset_left = -150.0\noffset_top = -80.0\noffset_right = 150.0\noffset_bottom = 80.0\n',
  );
  const named = await call('scene_node', {
    projectPath: project,
    scenePath: 'res://menu_set.tscn',
    op: 'set',
    nodePath: 'Menu',
    properties: { tooltip_text: 'Settings' },
  });
  assert.deepEqual(
    [get(named, 'alsoSaved'), get(named, 'alsoChanged')],
    [
      [
        { node: 'Menu', property: 'grow_horizontal', saved: 2 },
        { node: 'Menu', property: 'grow_vertical', saved: 2 },
      ],
      undefined,
    ],
    `the lines the named node gained are said: ${JSON.stringify(named)}`,
  );
}

export async function testACreateMakesWhatWasAsked({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: 'res://once.tscn' };
  await call('scene_create', { ...scene, rootNodeType: 'Node2D' });
  assert.match(
    await refusal('scene_create', { ...scene, rootNodeType: 'Node' }),
    /res:\/\/once\.tscn already exists/,
  );
  assert.match(fileText(project, 'once.tscn'), /type="Node2D"/, 'and the scene there is the one made first');
  assert.match(
    await refusal('scene_create', {
      projectPath: project,
      scenePath: 'res://twice.tscn',
      rootNodeType: 'Resource',
    }),
    /rootNodeType must be a node class, and Resource is not one/,
  );
  const named = { projectPath: project, scenePath: 'res://arena.tscn' };
  const made = await call('scene_create', {
    ...named,
    rootNodeType: 'Node2D',
    rootNodeName: 'Arena',
    script: 'res://layers/tool_node.gd',
  });
  assert.equal(get(made, 'rootNodeName'), 'Arena', JSON.stringify(made));
  assert.equal(
    get(made, 'script'),
    'res://layers/tool_node.gd',
    `the answer names the script: ${JSON.stringify(made)}`,
  );
  assert.match(
    nodeBody(fileText(project, 'arena.tscn'), 'Arena'),
    /script = ExtResource/,
    'the root is saved under its name, carrying the script',
  );
  const clapped = await call('scene_create', {
    projectPath: project,
    scenePath: 'res://clapped.tscn',
    rootNodeType: 'Clapper',
  });
  assert.deepEqual(
    [get(clapped, 'rootNodeType'), get(clapped, 'scriptClass'), get(clapped, 'rootNodeName')],
    ['Node', 'Clapper', 'Clapper'],
    JSON.stringify(clapped),
  );
  assert.match(
    fileText(project, 'clapped.tscn'),
    /\[node name="Clapper" type="Node"/,
    fileText(project, 'clapped.tscn'),
  );
  assert.match(
    fileText(project, 'clapped.tscn'),
    /path="res:\/\/clapper\.gd"/,
    fileText(project, 'clapped.tscn'),
  );
  const added = await call('scene_node', {
    projectPath: project,
    scenePath: 'res://clapped.tscn',
    op: 'add',
    nodeName: 'Second',
    nodeType: 'Clapper',
  });
  assert.deepEqual(
    [get(added, 'nodeType'), get(added, 'scriptClass')],
    ['Node', 'Clapper'],
    JSON.stringify(added),
  );
  assert.match(nodeBody(fileText(project, 'clapped.tscn'), 'Second'), /script = ExtResource/);
  assert.match(
    await refusal('scene_create', {
      projectPath: project,
      scenePath: 'res://slash.tscn',
      rootNodeName: 'A/B',
    }),
    /A\/B is not a name a node can have/,
  );
  assert.match(
    await refusal('scene_create', {
      projectPath: project,
      scenePath: 'res://wrong.tscn',
      script: 'res://layers/tool_resource.gd',
    }),
    /extends Resource, so it cannot be on a Node root/,
  );
  assert.ok(
    !existsSync(join(project, 'slash.tscn')) && !existsSync(join(project, 'wrong.tscn')),
    'and a refused create leaves no file',
  );
  writeFileSync(
    join(project, 'layers', 'uncompiled.gd'),
    'extends Control\n\n\nfunc _ready() -> void:\n\tNowhereClass.call_me()\n',
  );
  for (const [tool, args] of [
    ['scene_create', { projectPath: project, scenePath: 'res://uncompiled.tscn', rootNodeType: 'Control' }],
    [
      'resource_edit',
      { projectPath: project, resourcePath: 'res://uncompiled.tres', op: 'create', resourceType: 'Resource' },
    ],
  ] as const) {
    const refused = await refusal(tool, { ...args, script: 'res://layers/uncompiled.gd' });
    assert.match(refused, /res:\/\/layers\/uncompiled\.gd does not compile in the editor/, refused);
    assert.match(refused, /script_diagnostics on it gives the parser's errors/, refused);
    assert.doesNotMatch(refused, /extends ,/, `${tool} does not blame an extends the script has: ${refused}`);
  }
  assert.match(
    await refusal('scene_create', { ...named, op: 'save', rootNodeType: 'Node' }),
    /scene_create save does not take rootNodeType/,
  );
  assert.match(
    await refusal('scene_node', { ...scene, op: 'add', nodeType: 'Timer2', nodeName: 'Late' }),
    /nodeType must be a node class or a class_name in the project's class list, and Timer2 is neither\. The nearest (is|are) [^.]*\bTimer\b/,
  );
  assert.match(
    await refusal('scene_node', { ...scene, op: 'duplicate', nodePath: '.', newName: 'Again' }),
    /cannot be copied into its own scene/,
  );

  const resource = {
    projectPath: project,
    resourcePath: 'res://once.tres',
    op: 'create',
    resourceType: 'Resource',
  };
  assert.match(
    await refusal('resource_edit', { ...resource, script: 'res://nothing.gd' }),
    /: No script at res:\/\/nothing\.gd\. /,
  );
  await call('resource_edit', resource);
  assert.match(await refusal('resource_edit', resource), /res:\/\/once\.tres already exists/);

  const tooled = { projectPath: project, resourcePath: 'res://tooled.tres' };
  await call('resource_edit', { ...resource, ...tooled, script: 'res://layers/tool_resource.gd' });
  assert.equal(
    get(await call('resource_edit', { ...tooled, op: 'read' }), 'script'),
    'res://layers/tool_resource.gd',
    'a read names the script the resource carries',
  );
  const kept = fileText(project, 'tooled.tres');
  assert.match(
    await refusal('resource_edit', {
      ...tooled,
      op: 'modify',
      properties: { resource_name: 'renamed', hidden: 3 },
    }),
    /res:\/\/tooled\.tres\.hidden would load from the file as 0: it is not a property the file keeps/,
  );
  assert.equal(fileText(project, 'tooled.tres'), kept, 'and the file is put back as it was');

  await call('editor_rescan', { projectPath: project });
  assert.match(
    await refusal('resource_edit', {
      projectPath: project,
      resourcePath: 'res://tiles/atlas.png',
      op: 'modify',
      properties: { resource_name: 'renamed' },
    }),
    /res:\/\/tiles\/atlas\.png is imported/,
  );

  writeFileSync(
    join(project, 'clamped_stock.gd'),
    'extends Resource\n\n@export var stock: int = 0:\n\tset(value):\n\t\tstock = maxi(value, 0)\n',
  );
  const clamped = await call('resource_edit', {
    projectPath: project,
    op: 'create',
    resourcePath: 'res://clamped.tres',
    resourceType: 'Resource',
    script: 'res://clamped_stock.gd',
    properties: { stock: -5 },
  });
  assert.deepEqual(
    [get(clamped, 'properties'), get(clamped, 'script')],
    [{ stock: -5 }, 'res://clamped_stock.gd'],
    JSON.stringify(clamped),
  );
  assert.match(fileText(project, 'clamped.tres'), /^stock = -5$/m, 'the file holds the value given');
}
