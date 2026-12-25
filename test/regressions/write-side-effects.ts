import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, asObject, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAWriteSaysWhatElseItChanged(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('side effects regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-side-effects-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-side-effects-rt-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\n\nconfig/name="Side"\n');
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n');
  writeFileSync(
    join(project, 'tally.gd'),
    '@tool\nextends Resource\n\n@export var seen: Array[int] = []\n@export var marks: Array = []\n' +
      '@export var level: int = 0:\n' +
      '\tset(value):\n\t\tlevel = value\n\t\tseen.append(value)\n\t\tmarks.append(float(value))\n',
  );
  writeFileSync(
    join(project, 'tally.tres'),
    '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Script" path="res://tally.gd" id="1_tally"]\n\n' +
      '[resource]\nscript = ExtResource("1_tally")\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    const response = await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const answer = parseTextContent(response);
    assert.ok(
      answer !== null,
      `${name} ${String(args['op'])}: ${textOf(response) ?? JSON.stringify(response)}`,
    );
    return answer;
  };
  const node = async (args: Record<string, unknown>): Promise<unknown> =>
    await call('scene_node', { scenePath: 'res://main.tscn', ...args });
  const colour = (value: number): Record<string, number> => ({ r: value, g: value, b: value, a: 1 });
  try {
    await server.initialize('regression-test');
    await call('resource_edit', { op: 'create', resourcePath: 'res://shade.tres', resourceType: 'Gradient' });
    const grown = await call('resource_edit', {
      op: 'modify',
      resourcePath: 'res://shade.tres',
      properties: { colors: [colour(0), colour(0.5), colour(1)] },
    });
    assert.deepEqual(
      get(grown, 'alsoChanged'),
      { offsets: { was: [0, 1], now: [0, 1, 0] } },
      `a third colour gives its point an offset, and the answer says so: ${JSON.stringify(grown)}`,
    );
    const placed = await call('resource_edit', {
      op: 'modify',
      resourcePath: 'res://shade.tres',
      properties: { offsets: [0, 0.5, 1], colors: [colour(1), colour(0.5), colour(0)] },
    });
    assert.equal(
      get(placed, 'alsoChanged'),
      undefined,
      `given both, nothing else moved: ${JSON.stringify(placed)}`,
    );
    assert.match(
      readFileSync(join(project, 'shade.tres'), 'utf8'),
      /offsets = PackedFloat32Array\(0, 0\.5, 1\)/,
    );
    const counted = await call('resource_edit', {
      op: 'modify',
      resourcePath: 'res://tally.tres',
      properties: { level: 3 },
    });
    assert.deepEqual(
      get(counted, 'alsoChanged'),
      { seen: { was: [], now: [3] }, marks: { was: [], now: [{ _type: 'float', value: 3 }] } },
      `a list a setter adds to is named with what it held: ${JSON.stringify(counted)}`,
    );

    const sized = await node({
      op: 'add',
      nodeType: 'Control',
      nodeName: 'Panel',
      properties: { size: { x: 200, y: 40 } },
    });
    assert.deepEqual(
      get(sized, 'alsoChanged'),
      { offset_right: { was: 0, now: 200 }, offset_bottom: { was: 0, now: 40 } },
      `a size is kept as offsets: ${JSON.stringify(sized)}`,
    );
    const filled = await node({ op: 'set', nodePath: 'Panel', properties: { anchors_preset: 15 } });
    assert.deepEqual(
      Object.keys(asObject(get(filled, 'alsoChanged'), 'alsoChanged')).toSorted(),
      ['anchor_bottom', 'anchor_right', 'grow_horizontal', 'grow_vertical', 'offset_bottom', 'offset_right'],
      `a preset sets the anchors, offsets and growth: ${JSON.stringify(filled)}`,
    );
    writeFileSync(
      join(project, 'card.tscn'),
      '[gd_scene format=3]\n\n[node name="Card" type="PanelContainer"]\n',
    );
    const rooted = await call('scene_node', {
      scenePath: 'res://card.tscn',
      op: 'set',
      nodePath: '.',
      properties: { anchors_preset: 15 },
    });
    assert.equal(get(rooted, 'properties', 'anchors_preset'), 15, JSON.stringify(rooted));
    assert.match(
      readFileSync(join(project, 'card.tscn'), 'utf8'),
      /\nanchors_preset = 15\nanchor_right = 1\.0\nanchor_bottom = 1\.0\ngrow_horizontal = 2\ngrow_vertical = 2\n/,
      `a root takes the full rect preset: ${readFileSync(join(project, 'card.tscn'), 'utf8')}`,
    );
    const moved = await node({
      op: 'add',
      nodeType: 'Node2D',
      nodeName: 'Mover',
      properties: { position: { x: 3, y: 4 }, rotation: 1.5 },
    });
    assert.equal(get(moved, 'nodePath'), 'Mover', JSON.stringify(moved));
    assert.equal(
      get(moved, 'alsoChanged'),
      undefined,
      `a position moves nothing else: ${JSON.stringify(moved)}`,
    );
    const nudged = await node({ op: 'set', nodePath: 'Mover', properties: { 'position:x': 9 } });
    assert.deepEqual(get(nudged, 'properties', 'position:x'), 9, JSON.stringify(nudged));
    assert.equal(
      get(nudged, 'alsoChanged'),
      undefined,
      `one axis of a property given is that property, not another: ${JSON.stringify(nudged)}`,
    );
    for (const [answer, what] of [
      [sized, 'an add to a file that loads as it reads'],
      [filled, 'a set, whose own changes are under alsoChanged'],
    ] as const) {
      assert.equal(
        get(answer, 'alsoSaved'),
        undefined,
        `${what} saves nothing else: ${JSON.stringify(answer)}`,
      );
    }

    writeFileSync(
      join(project, 'menu.tscn'),
      '[gd_scene format=3]\n\n[node name="Main" type="Control"]\n\n' +
        '[node name="Menu" type="VBoxContainer" parent="."]\nlayout_mode = 1\nanchors_preset = 8\n' +
        'anchor_left = 0.5\nanchor_top = 0.5\nanchor_right = 0.5\nanchor_bottom = 0.5\n' +
        'offset_left = -150.0\noffset_top = -80.0\noffset_right = 150.0\noffset_bottom = 80.0\n\n' +
        '[node name="Title" type="Label" parent="Menu"]\nlayout_mode = 2\ntext = "Settings"\n',
    );
    const row = async (nodeName: string): Promise<unknown> =>
      await call('scene_node', {
        scenePath: 'res://menu.tscn',
        op: 'add',
        parentNodePath: 'Menu',
        nodeType: 'HBoxContainer',
        nodeName,
      });
    const first = await row('VolumeRow');
    assert.equal(get(first, 'nodePath'), 'Menu/VolumeRow', JSON.stringify(first));
    assert.deepEqual(
      get(first, 'alsoSaved'),
      [
        { node: '.', property: 'layout_mode', saved: 3 },
        { node: '.', property: 'anchors_preset', saved: 0 },
        { node: 'Menu', property: 'grow_horizontal', saved: 2 },
        { node: 'Menu', property: 'grow_vertical', saved: 2 },
      ],
      `the grow directions the preset gave the menu are named: ${JSON.stringify(first)}`,
    );
    const menu = readFileSync(join(project, 'menu.tscn'), 'utf8');
    assert.match(
      menu,
      /type="Control"[^[]*layout_mode = 3\nanchors_preset = 0\n/,
      'the file holds the root layout',
    );
    assert.match(menu, /parent="\."[^[]*grow_horizontal = 2\ngrow_vertical = 2\n/, 'and the grow directions');
    const second = await row('SoundRow');
    assert.equal(get(second, 'nodePath'), 'Menu/SoundRow', JSON.stringify(second));
    assert.equal(
      get(second, 'alsoSaved'),
      undefined,
      `once the file says them, a save names nothing else: ${JSON.stringify(second)}`,
    );

    writeFileSync(
      join(project, 'menu_set.tscn'),
      '[gd_scene format=3]\n\n[node name="Main" type="Control"]\nlayout_mode = 3\nanchors_preset = 0\n\n' +
        '[node name="Menu" type="VBoxContainer" parent="."]\nlayout_mode = 1\nanchors_preset = 8\n' +
        'anchor_left = 0.5\nanchor_top = 0.5\nanchor_right = 0.5\nanchor_bottom = 0.5\n' +
        'offset_left = -150.0\noffset_top = -80.0\noffset_right = 150.0\noffset_bottom = 80.0\n',
    );
    const named = await call('scene_node', {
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

    writeFileSync(
      join(project, 'moves.tscn'),
      '[gd_scene format=3]\n\n[sub_resource type="Animation" id="Walk"]\nresource_name = "walk"\n\n' +
        '[sub_resource type="AnimationLibrary" id="Moves"]\n_data = {\n&"walk": SubResource("Walk")\n}\n\n' +
        '[node name="Main" type="Node2D"]\n\n[node name="Anim" type="AnimationPlayer" parent="."]\n' +
        'libraries = {\n&"moves": SubResource("Moves")\n}\n',
    );
    const beside = await call('scene_node', {
      scenePath: 'res://moves.tscn',
      op: 'add',
      nodeType: 'Node2D',
      nodeName: 'Beside',
    });
    assert.equal(get(beside, 'nodePath'), 'Beside', JSON.stringify(beside));
    assert.match(
      readFileSync(join(project, 'moves.tscn'), 'utf8'),
      /\nlibraries\/moves = SubResource\("[^"]+"\)\n/,
      'the engine wrote the library on a line of its own',
    );
    assert.equal(
      get(beside, 'alsoSaved'),
      undefined,
      `the same libraries written another way are not named as lost: ${JSON.stringify(beside)}`,
    );

    writeFileSync(
      join(project, 'panel.tscn'),
      '[gd_scene format=3]\n\n[node name="Panel" type="Control"]\n\n[node name="Press" type="Button" parent="."]\n',
    );
    writeFileSync(
      join(project, 'holder.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://panel.tscn" id="1_panel"]\n\n' +
        '[node name="Holder" type="Node2D"]\n\n[node name="Shop" parent="." instance=ExtResource("1_panel")]\n\n' +
        '[editable path="Shop"]\n',
    );
    const inside = await call('scene_node', {
      scenePath: 'res://holder.tscn',
      op: 'add',
      nodeType: 'Node2D',
      nodeName: 'Beside',
    });
    const holder = readFileSync(join(project, 'holder.tscn'), 'utf8');
    assert.match(holder, /\[node name="Press" parent="Shop"[^\n]*\]\nlayout_mode = 0\n/, holder);
    assert.deepEqual(
      asArray(get(inside, 'alsoSaved')).filter((entry) => get(entry, 'node') === 'Shop/Press'),
      [{ node: 'Shop/Press', property: 'layout_mode', saved: 0 }],
      `the entry it gained is said: ${JSON.stringify(inside)}`,
    );

    writeFileSync(
      join(project, 'crate3d.tscn'),
      '[gd_scene format=3]\n\n[sub_resource type="BoxMesh" id="Box"]\n\n' +
        '[sub_resource type="StandardMaterial3D" id="Blue"]\nalbedo_color = Color(0, 0, 1, 1)\n\n' +
        '[node name="Crate" type="MeshInstance3D"]\nmesh = SubResource("Box")\n' +
        'surface_material_override/0 = SubResource("Blue")\n',
    );
    const rough = await call('scene_node', {
      scenePath: 'res://crate3d.tscn',
      op: 'set',
      nodePath: '.',
      properties: { 'surface_material_override/0/roughness': 0.3 },
    });
    const crate = readFileSync(join(project, 'crate3d.tscn'), 'utf8');
    assert.match(crate, /\nalbedo_color = Color\(0, 0, 1, 1\)\nroughness = 0\.3\n/, crate);
    assert.equal(
      get(rough, 'notStored'),
      undefined,
      `a value the material keeps is not named as left out: ${JSON.stringify(rough)}`,
    );
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}
