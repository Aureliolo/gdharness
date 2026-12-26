import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEngine } from '../../src/engine-run.js';
import { runImport } from '../../src/headless.js';
import { asArray, asObject, get, text } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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
      track(3, 'Bucket/Bell:visible', '[true, false]', 1) +
      '\n[sub_resource type="AnimationLibrary" id="AnimationLibrary_well"]\n_data = {\n&"swing": SubResource("Animation_swing")\n}\n\n' +
      '[sub_resource type="Resource" id="Resource_aim"]\nscript = ExtResource("3_aim")\nmetadata/aim = NodePath("../Bucket/Rope")\n\n' +
      `[sub_resource type="Animation" id="Animation_pull"]\nresource_name = "pull"\nlength = 1.0\n${track(0, '../Post:position', '[Vector2(0, 0), Vector2(3, 3)]')}\n` +
      '[sub_resource type="AnimationLibrary" id="AnimationLibrary_grip"]\n_data = {\n&"pull": SubResource("Animation_pull")\n}\n\n' +
      `[sub_resource type="Animation" id="Animation_turn"]\nresource_name = "turn"\nlength = 1.0\n${track(0, 'Post:rotation', '[0.0, 1.0]')}\n` +
      '[sub_resource type="AnimationLibrary" id="AnimationLibrary_crank"]\n_data = {\n&"turn": SubResource("Animation_turn")\n}\n\n' +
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
      '[node name="Follow" parent="Well1"]\nremote_path = NodePath("../Bucket/Rope")\n\n' +
      '[node name="Tie" type="RemoteTransform2D" parent="."]\nremote_path = NodePath("../Well1/Bucket/Rope")\n\n' +
      '[node name="Show" type="AnimationPlayer" parent="."]\nlibraries = {\n&"": SubResource("AnimationLibrary_square")\n}\n\n' +
      '[editable path="Well1"]\n',
    'plaza.tscn':
      `[gd_scene format=3]\n\n${well}\n\n[node name="Plaza" type="Node2D"]\n\n` +
      '[node name="W" parent="." instance=ExtResource("1_well")]\n\n' +
      '[node name="Tie" type="RemoteTransform2D" parent="."]\nremote_path = NodePath("../W/Bucket")\n',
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
