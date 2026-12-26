import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hook } from '../support/editor/hook.js';
import { fileText } from '../support/editor/scene-reads.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, get, text } from '../support/json.js';

export async function testAScenesInstancedAndPlaced({ call, refusal, project }: Editor): Promise<void> {
  mkdirSync(join(project, 'bits'), { recursive: true });
  writeFileSync(
    join(project, 'bits', 'badge.tscn'),
    [
      '[gd_scene format=3]',
      '',
      '[node name="Badge" type="PanelContainer"]',
      '',
      '[node name="Caption" type="Label" parent="."]',
      'text = "Hello"',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'bits', 'host.tscn'),
    [
      '[gd_scene format=3]',
      '',
      '[node name="Host" type="VBoxContainer"]',
      '',
      '[node name="First" type="Label" parent="."]',
      '',
      '[node name="Second" type="Label" parent="."]',
      '',
    ].join('\n'),
  );
  const host = { projectPath: project, scenePath: 'res://bits/host.tscn' };
  const order = (): string[] =>
    [...fileText(project, 'bits/host.tscn').matchAll(/^\[node name="([^"]+)"/gm)].map(
      (found) => found[1] ?? '',
    );
  try {
    await call('editor_rescan', { projectPath: project });
    const added = await call('scene_node', {
      ...host,
      op: 'add',
      instancePath: 'bits/badge.tscn',
      nodeName: 'Badge',
      index: 1,
      properties: { visible: false },
    });
    assert.deepEqual(
      {
        instanceOf: get(added, 'instanceOf'),
        nodeType: get(added, 'nodeType'),
        index: get(added, 'index'),
      },
      { instanceOf: 'res://bits/badge.tscn', nodeType: 'PanelContainer', index: 1 },
      text(added),
    );
    const saved = fileText(project, 'bits/host.tscn');
    assert.match(
      saved,
      /\[node name="Badge" parent="\."[^\]\n]* instance=ExtResource\("[^"]+"\)\]\nvisible = false/,
      saved,
    );
    assert.match(saved, /\[ext_resource type="PackedScene"[^\]]* path="res:\/\/bits\/badge\.tscn"/, saved);
    assert.doesNotMatch(saved, /name="Caption"/, `the instance's own nodes stay in its file: ${saved}`);
    assert.deepEqual(order(), ['Host', 'First', 'Badge', 'Second'], 'and it went where it was put');

    const moved = await call('scene_node', {
      ...host,
      op: 'reparent',
      nodePath: 'Second',
      newParentPath: '.',
      index: 0,
    });
    assert.equal(get(moved, 'index'), 0, text(moved));
    assert.deepEqual(order(), ['Host', 'Second', 'First', 'Badge'], 'a move among siblings is saved');

    const tree = await call('scene_tree', host);
    const instancing = (node: unknown): Array<[string, unknown]> => [
      [String(get(node, 'path')), get(node, 'instanceOf')],
      ...asArray(get(node, 'children')).flatMap(instancing),
    ];
    assert.deepEqual(
      instancing(get(tree, 'tree')),
      [
        ['.', undefined],
        ['Second', undefined],
        ['First', undefined],
        ['Badge', 'res://bits/badge.tscn'],
        ['Badge/Caption', undefined],
      ],
      text(tree),
    );

    const before = fileText(project, 'bits/host.tscn');
    const badge = { projectPath: project, scenePath: 'res://bits/badge.tscn' };
    for (const [args, reason] of [
      [
        { ...badge, instancePath: 'bits/host.tscn', nodeName: 'Loop' },
        /host\.tscn cannot be instanced into res:\/\/bits\/badge\.tscn: it instances it/,
      ],
      [
        { ...host, instancePath: 'bits/host.tscn', nodeName: 'Self' },
        /cannot be instanced into res:\/\/bits\/host\.tscn: it is that scene/,
      ],
      [
        { ...host, nodeType: 'res://bits/badge.tscn', nodeName: 'Typed' },
        /is a scene: pass it as instancePath to instance it/,
      ],
      [
        { ...host, nodeType: 'Label', instancePath: 'bits/badge.tscn', nodeName: 'Both' },
        /and one of them only/,
      ],
      [
        { ...host, nodeType: 'Label', nodeName: 'Far', index: 9 },
        /index 9 is not a place among the 3 other children of Host: give 0 to 3/,
      ],
    ] as const) {
      assert.match(await refusal('scene_node', { ...args, op: 'add' }), reason);
    }
    assert.equal(fileText(project, 'bits/host.tscn'), before, 'and none of the refusals changed the file');
  } finally {
    rmSync(join(project, 'bits'), { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

export async function testASceneKeepsItsOwnValuesInTheEditor({ call, project }: Editor): Promise<void> {
  mkdirSync(join(project, 'kin'), { recursive: true });
  writeFileSync(
    join(project, 'kin', 'crate.tscn'),
    '[gd_scene format=3]\n\n[node name="Crate" type="Node2D"]\n\n[node name="Look" type="Sprite2D" parent="."]\n',
  );
  writeFileSync(
    join(project, 'kin', 'host.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://kin/crate.tscn" id="1_crate"]\n\n' +
      '[node name="Host" type="Node2D"]\n\n[node name="Crate1" parent="." instance=ExtResource("1_crate")]\n',
  );
  writeFileSync(
    join(project, 'kin', 'aside.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://kin/crate.tscn" id="1_crate"]\n\n' +
      '[node name="Aside" type="Node2D"]\n\n[node name="Crate9" parent="." instance=ExtResource("1_crate")]\n\n' +
      '[node name="Look" parent="Crate9"]\nscale = Vector2(5, 5)\n\n[editable path="Crate9"]\n',
  );
  const host = { projectPath: project, scenePath: 'res://kin/host.tscn' };
  try {
    await call('editor_rescan', { projectPath: project });
    const made = await call('scene_create', {
      projectPath: project,
      op: 'create',
      inherits: 'kin/crate.tscn',
      scenePath: 'kin/big.tscn',
    });
    assert.deepEqual(
      [get(made, 'inherits'), get(made, 'rootNodeType')],
      ['res://kin/crate.tscn', 'Node2D'],
      text(made),
    );
    assert.match(fileText(project, 'kin/big.tscn'), /\[node name="Crate" instance=ExtResource\("1_base"\)\]/);
    await call('scene_node', {
      projectPath: project,
      scenePath: 'res://kin/big.tscn',
      op: 'set',
      nodePath: 'Look',
      properties: { scale: [2, 2] },
    });
    const big = fileText(project, 'kin/big.tscn');
    assert.match(big, /\[node name="Look" parent="\."[^\]]*\]\nscale = Vector2\(2, 2\)\n/, big);

    await hook(project, { op: 'open', path: host.scenePath });
    const opened = await call('scene_node', {
      ...host,
      op: 'set',
      nodePath: 'Crate1',
      editableChildren: true,
    });
    assert.equal(get(opened, 'editableChildren'), true, text(opened));
    await call('scene_node', { ...host, op: 'set', nodePath: 'Crate1/Look', properties: { scale: [3, 3] } });
    const kept = fileText(project, 'kin/host.tscn');
    assert.match(kept, /\n\[editable path="Crate1"\]\n/, kept);
    assert.match(kept, /\[node name="Look" parent="Crate1"[^\]]*\]\nscale = Vector2\(3, 3\)\n/, kept);
    const read = await call('scene_tree', { ...host, depth: 1 });
    const children: unknown = get(read, 'tree', 'children');
    assert.ok(Array.isArray(children), text(read));
    assert.ok(
      children.some((child) => get(child, 'name') === 'Crate1' && get(child, 'editableChildren') === true),
      `the editor's scene_tree says Crate1 is editable: ${text(read)}`,
    );
    const asked = await call('scene_node', { ...host, op: 'get', nodePath: 'Crate1' });
    assert.equal(get(asked, 'editableChildren'), true, text(asked));

    await hook(project, { op: 'edit', path: 'res://kin/aside.tscn', node: 'ByHand' });
    const renamed = await call('scene_node', {
      projectPath: project,
      scenePath: 'res://kin/crate.tscn',
      op: 'set',
      nodePath: 'Look',
      properties: { name: 'Face' },
    });
    const followed: unknown = get(renamed, 'followed');
    assert.ok(Array.isArray(followed), text(renamed));
    assert.deepEqual(
      followed.map(String).toSorted(),
      ['res://kin/big.tscn', 'res://kin/host.tscn'],
      text(renamed),
    );
    const left: unknown = get(renamed, 'notFollowed');
    assert.ok(Array.isArray(left) && left.length === 1, text(renamed));
    assert.equal(get(left[0], 'scenePath'), 'res://kin/aside.tscn', text(renamed));
    assert.match(text(get(left[0], 'reason')), /^res:\/\/kin\/aside\.tscn has unsaved changes in the editor/);
    assert.match(fileText(project, 'kin/aside.tscn'), /\[node name="Look" parent="Crate9"\]/);
    await call('scene_node', { ...host, op: 'set', nodePath: 'Crate1', properties: { position: [1, 1] } });
    const after = fileText(project, 'kin/host.tscn');
    assert.match(after, /\[node name="Face" parent="Crate1"[^\]]*\]\nscale = Vector2\(3, 3\)\n/, after);
    assert.match(after, /\n\[editable path="Crate1"\]\n/, after);
    await call('scene_create', { projectPath: project, scenePath: 'res://kin/aside.tscn', op: 'save' });

    await call('scene_node', { ...host, op: 'set', nodePath: 'Crate1', editableChildren: false });
    const closed = fileText(project, 'kin/host.tscn');
    assert.doesNotMatch(closed, /\[editable|parent="Crate1"/, `closing them drops what was kept: ${closed}`);

    const marked = await call('scene_node', { ...host, op: 'set', nodePath: 'Crate1', placeholder: true });
    assert.equal(get(marked, 'placeholder'), true, text(marked));
    const held = fileText(project, 'kin/host.tscn');
    assert.match(
      held,
      /\[node name="Crate1" parent="\."[^\]]* instance_placeholder="res:\/\/kin\/crate\.tscn"\]/,
      held,
    );
    const markedRead = await call('scene_node', { ...host, op: 'get', nodePath: 'Crate1' });
    assert.deepEqual(
      [get(markedRead, 'instanceOf'), get(markedRead, 'placeholder')],
      ['res://kin/crate.tscn', true],
      text(markedRead),
    );
    await call('scene_node', { ...host, op: 'set', nodePath: 'Crate1', placeholder: false });
    const unheld = fileText(project, 'kin/host.tscn');
    assert.doesNotMatch(unheld, /instance_placeholder/, unheld);

    writeFileSync(join(project, 'kin', 'box.tscn'), fileText(project, 'kin/crate.tscn'));
    await call('editor_rescan', { projectPath: project });
    writeFileSync(
      join(project, 'kin', 'box.tscn'),
      '[gd_scene format=3 uid="uid://bkincrate1"]\n\n[node name="Crate" type="Node2D"]\n\n[node name="Look" type="Sprite2D" parent="."]\n',
    );
    writeFileSync(
      join(project, 'kin', 'box_copy.tscn'),
      `${fileText(project, 'kin/box.tscn')}\n[node name="Lid" type="Sprite2D" parent="."]\n`,
    );
    await call('editor_rescan', { projectPath: project });
    for (const [base, childNames] of [
      ['kin/box.tscn', ['Look']],
      ['kin/box_copy.tscn', ['Look', 'Lid']],
    ] as const) {
      const scenePath = `kin/from_${base.slice(4)}`;
      await call('scene_create', { projectPath: project, op: 'create', inherits: base, scenePath });
      const tree = get(await call('scene_tree', { projectPath: project, scenePath }), 'tree');
      assert.deepEqual(
        asArray(get(tree, 'children')).map((child) => get(child, 'name')),
        childNames,
        `${scenePath} inherits ${base}: ${fileText(project, scenePath)}`,
      );
    }
  } finally {
    await hook(project, { op: 'open', path: 'res://main.tscn' });
    rmSync(join(project, 'kin'), { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

export async function testAMovedNodeKeepsItsPathsInTheEditor({
  call,
  refusal,
  project,
}: Editor): Promise<void> {
  mkdirSync(join(project, 'crane'), { recursive: true });
  const track = (path: string): string =>
    `tracks/0/type = "value"\ntracks/0/imported = false\ntracks/0/enabled = true\ntracks/0/path = NodePath("${path}")\n` +
    'tracks/0/interp = 1\ntracks/0/loop_wrap = true\n' +
    'tracks/0/keys = {"times": PackedFloat32Array(0, 1), "transitions": PackedFloat32Array(1, 1), "update": 0, "values": [Vector2(1, 1), Vector2(2, 2)]}\n';
  writeFileSync(
    join(project, 'crane', 'lifts.tres'),
    `[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_lift"]\nresource_name = "lift"\nlength = 1.0\n${track('Arm:scale')}\n` +
      '[resource]\n_data = {\n&"lift": SubResource("Animation_lift")\n}\n',
  );
  writeFileSync(
    join(project, 'crane', 'crane.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://crane/lifts.tres" id="1_lifts"]\n\n' +
      '[node name="Crane" type="Node2D"]\n\n[node name="Arm" type="Sprite2D" parent="."]\n\n' +
      '[node name="Follow" type="RemoteTransform2D" parent="."]\nremote_path = NodePath("../Arm")\n\n' +
      '[node name="Anim" type="AnimationPlayer" parent="."]\nlibraries = {\n&"lifts": ExtResource("1_lifts")\n}\n',
  );
  const crane = { projectPath: project, scenePath: 'res://crane/crane.tscn' };
  const lifted = async (): Promise<unknown> =>
    get(
      await call('scene_animation', {
        ...crane,
        op: 'read',
        playerNodePath: 'Anim',
        animationName: 'lifts/lift',
      }),
      'tracks',
    );
  try {
    await call('editor_rescan', { projectPath: project });
    await hook(project, { op: 'open', path: crane.scenePath });
    const asWritten = await lifted();
    assert.match(JSON.stringify(asWritten), /"Arm"/, JSON.stringify(asWritten));

    const refused = await refusal('scene_node', {
      ...crane,
      op: 'set',
      nodePath: 'Arm',
      properties: { name: 'Boom', scene_file_path: 'res://crane/elsewhere.tscn' },
    });
    assert.match(refused, /Failed to pack res:\/\/crane\/crane\.tscn/, refused);
    assert.deepEqual(await lifted(), asWritten, "the editor's copy of the library is as it was");
    assert.match(fileText(project, 'crane/lifts.tres'), /NodePath\("Arm:scale"\)/);

    const renamed = await call('scene_node', {
      ...crane,
      op: 'set',
      nodePath: 'Arm',
      properties: { name: 'Boom' },
    });
    const retargeted: unknown = get(renamed, 'retargeted');
    assert.ok(Array.isArray(retargeted), text(renamed));
    assert.deepEqual(
      retargeted.map((entry) => `${String(get(entry, 'nodePath'))} ${String(get(entry, 'to'))}`).toSorted(),
      ['Anim Boom:scale', 'Follow ../Boom'],
      text(renamed),
    );
    assert.match(fileText(project, 'crane/lifts.tres'), /NodePath\("Boom:scale"\)/);
    assert.match(fileText(project, 'crane/crane.tscn'), /remote_path = NodePath\("\.\.\/Boom"\)/);
    assert.match(JSON.stringify(await lifted()), /"Boom"/);
  } finally {
    await hook(project, { op: 'open', path: 'res://main.tscn' });
    rmSync(join(project, 'crane'), { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

export async function testASceneIsEditedAsSavedInTheEditor({
  call,
  refusal,
  project,
}: Editor): Promise<void> {
  mkdirSync(join(project, 'page'), { recursive: true });
  const moving = (tool: string): string =>
    tool +
    'extends Node2D\n\n\nfunc _ready() -> void:\n\tvar holder := Node2D.new()\n\tholder.name = "Holder"\n\tadd_child(holder)\n' +
    '\tvar facing: Node = get_node("Facing")\n\tremove_child(facing)\n\tholder.add_child(facing)\n';
  const dropping =
    '@tool\nextends Node2D\n\n@export var drop: bool = false:\n\tset(value):\n\t\tdrop = value\n' +
    '\t\tif value and has_node("Facing"):\n\t\t\tget_node("Facing").free()\n';
  const scene = (script: string): string =>
    '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://page/' +
    script +
    '" id="1_s"]\n\n' +
    '[node name="Page" type="Node2D"]\nscript = ExtResource("1_s")\n\n[node name="Facing" type="Node2D" parent="."]\n';
  writeFileSync(join(project, 'page', 'plain.gd'), moving(''));
  writeFileSync(join(project, 'page', 'tooled.gd'), moving('@tool\n'));
  writeFileSync(
    join(project, 'page', 'notified.gd'),
    'extends Node2D\n\n\nfunc _notification(what: int) -> void:\n\tif what != NOTIFICATION_SCENE_INSTANTIATED:\n\t\treturn\n\tvar holder := Node2D.new()\n\tholder.name = "Holder"\n\tadd_child(holder)\n\tvar facing: Node = get_node("Facing")\n\tremove_child(facing)\n\tholder.add_child(facing)\n',
  );
  writeFileSync(join(project, 'page', 'dropper.gd'), dropping);
  for (const name of ['plain', 'tooled', 'notified', 'dropper']) {
    writeFileSync(join(project, 'page', `${name}.tscn`), scene(`${name}.gd`));
  }
  try {
    await call('editor_rescan', { projectPath: project });
    for (const name of ['plain', 'tooled', 'notified']) {
      const page = { projectPath: project, scenePath: `res://page/${name}.tscn` };
      await call('scene_node', {
        ...page,
        op: 'add',
        nodeType: 'Node2D',
        nodeName: 'Eye',
        parentNodePath: 'Facing',
      });
      await call('scene_node', { ...page, op: 'set', nodePath: '.', properties: { position: [3, 4] } });
      await call('scene_node', { ...page, op: 'set', nodePath: '.', properties: { script: null } });
      const saved = fileText(project, `page/${name}.tscn`);
      assert.doesNotMatch(saved, /Holder/, saved);
      assert.match(saved, /\[node name="Facing" type="Node2D" parent="\."/, saved);
      assert.match(saved, /\[node name="Eye" type="Node2D" parent="Facing"/, saved);
    }
    const before = fileText(project, 'page/dropper.tscn');
    const refused = await refusal('scene_node', {
      projectPath: project,
      scenePath: 'res://page/dropper.tscn',
      op: 'set',
      nodePath: '.',
      properties: { drop: true },
    });
    assert.match(
      refused,
      /Nothing was written: .*would hold fewer nodes than .* when it was read.*Missing: Facing/s,
      refused,
    );
    assert.equal(fileText(project, 'page/dropper.tscn'), before, 'and the file is as it was');
  } finally {
    rmSync(join(project, 'page'), { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}
