import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../../src/headless.js';
import { asArray, asObject, get } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';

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
    const panelUid = readFileSync(join(project, 'panel.gd.uid'), 'utf8').trim();
    writeFileSync(
      join(project, 'moved.tscn'),
      `[gd_scene format=3]\n\n[ext_resource type="Script" uid="${panelUid}" path="res://old/panel.gd" id="1_panel"]\n\n[node name="Moved" type="Control"]\nscript = ExtResource("1_panel")\n`,
    );
    await node({ scenePath: 'moved.tscn', op: 'set', nodePath: '.', properties: { visible: false } });
    assert.match(fileOf('moved.tscn'), /^script = ExtResource\("[^"]+"\)$/m, fileOf('moved.tscn'));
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
    const unkept = fileOf('scripted.tscn');
    assert.match(
      await refusal({ scenePath: 'scripted.tscn', op: 'set', nodePath: 'Tally', properties: { kept: 5 } }),
      /Nothing was written: Tally\.kept would load from the file as 0: the scene does not keep it/,
    );
    assert.equal(fileOf('scripted.tscn'), unkept, 'and the file was left as it was');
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
