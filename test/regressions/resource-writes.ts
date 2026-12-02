import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nearest as nearestNames, withNearestFiles } from '../../src/nearest.js';
import { asArray, asNumber, asObject, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * An element of a packed list, and a value of a typed map, is refused with how its type is sent and
 * the field its type has not, as a single value is. A Gradient colour carrying a z was told only that
 * it was a Dictionary and not a Color, beside an item 0 with the same keys but that one, which was
 * taken.
 */
export async function testAnElementIsToldWhatItsTypeTakes(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('element values regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-element-values-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-element-values-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Elements"\n',
  );
  writeFileSync(
    join(project, 'bag.gd'),
    'extends Resource\n\n@export var marks: Dictionary[String, Vector2] = {}\n',
  );
  writeFileSync(
    join(project, 'bag.tres'),
    '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Script" path="res://bag.gd" id="1_bag"]\n\n' +
      '[resource]\nscript = ExtResource("1_bag")\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const edit = async (args: Record<string, unknown>): Promise<{ answer: unknown; said: string }> => {
    const response = await server.request(
      'tools/call',
      { name: 'resource_edit', arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    return { answer: parseTextContent(response), said: textOf(response) ?? JSON.stringify(response) };
  };
  const file = (name: string): string => readFileSync(join(project, name), 'utf8');
  try {
    await server.initialize('regression-test');
    const made = await edit({ op: 'create', resourcePath: 'res://shade.tres', resourceType: 'Gradient' });
    assert.ok(made.answer !== null, `the gradient is made: ${made.said}`);
    const before = file('shade.tres');
    const red = { r: 1, g: 0, b: 0, a: 1 };
    const colours = await edit({
      op: 'modify',
      resourcePath: 'res://shade.tres',
      properties: { colors: [red, { r: 0, g: 1, b: 0, a: 1, z: 3 }] },
    });
    assert.equal(
      colours.said,
      'Gradient.colors is PackedColorArray and item 1 of the list given is Dictionary, not Color. A Color has no field called "z", so the value is not read as one. A Color is sent as {"r": ..., "g": ..., "b": ..., "a": ...} or as its html code, "#ff8000". Setting it would save a different value than the one asked for.',
    );
    assert.equal(file('shade.tres'), before, 'and the file is as it was');
    const taken = await edit({
      op: 'modify',
      resourcePath: 'res://shade.tres',
      properties: { colors: [red, { r: 0, g: 1, b: 0, a: 1 }] },
    });
    assert.ok(taken.answer !== null, `while the list without it is written: ${taken.said}`);
    assert.match(
      file('shade.tres'),
      /colors = PackedColorArray\(1, 0, 0, 1, 0, 1, 0, 1\)/,
      file('shade.tres'),
    );

    const marks = await edit({
      op: 'modify',
      resourcePath: 'res://bag.tres',
      properties: { marks: { home: { x: 1, y: 2, z: 3 } } },
    });
    assert.match(
      marks.said,
      /\.marks holds Vector2 values, and the one given for "home" is .*\. A Vector2 has no field called "z", so the value is not read as one\. A Vector2 is sent as \{"x": \.\.\., "y": \.\.\.\}\. Setting it would save/,
      marks.said,
    );
    const marked = await edit({
      op: 'modify',
      resourcePath: 'res://bag.tres',
      properties: { marks: { home: { x: 1, y: 2 } } },
    });
    assert.ok(marked.answer !== null, `while a map of points is written: ${marked.said}`);
    assert.match(
      file('bag.tres'),
      /marks = Dictionary\[String, Vector2\]\(\{\s*"home": Vector2\(1, 2\)/,
      file('bag.tres'),
    );
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * A write names what else the engine changed. A setter keeps other properties in step with the one
 * it is given: a Gradient given a third colour gave that point an offset of 0, and the answer named
 * only the colours, so the caller learnt of the offset by reading the file.
 */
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
  // A setter that adds to a list it holds rather than replacing it, so the list read before the write
  // is the list read after it unless it was copied.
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
    // A scene's root out of a tree keeps the Position mode it was made with, which ignores a preset.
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

    // A centred menu as a hand would write it (probe 183): anchors_preset gives it both grow
    // directions as it loads, so a save names them on a node the call never touched, and a root
    // Control written with no layout is saved with the one the engine gives it.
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

    // A set on the menu itself: the grow directions are gained on the node the call names, and the
    // set did not move them, so they are under alsoSaved rather than alsoChanged.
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

    // A player's libraries as one dictionary, which the engine saves as one line per library.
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

    // A node inside an editable instance that the file keeps no entry for gains one as it is saved.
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

    // A path into a surface's material, whose slot name holds a slash itself.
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

/**
 * A write reads what the property declares. A probe of a project resource found the declaration
 * unread four ways: an enum refused its value's name as text that could not become an int, 1 and 2
 * for an Array[String] were saved as "1.0" and "2.0" and answered as written, 12 went past
 * @export_range(0, 10) without a word, and a picture never imported was "No resource at" a path
 * that held one.
 */
/**
 * What stops a resource write with no editor is named for what it is (probe 158):
 * - a setter of a script that is not a tool, which runs here and not in an editor
 * - two properties the engine keeps in step
 * - a resource given its own file
 * - a shader that does not compile.
 *
 * And a resource built into
 * a file reads by its script's class, a create names the script it attached, and the engine's report
 * of a script it never frees is not put down to the autoloads. A value the file keeps that the
 * script changes as the file loads is written and answered under loadsAs (probe 396), and one left
 * out at its default under notStored.
 */
export async function testAResourceWriteWithNoEditorSaysWhatStoppedIt(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('resource refusals regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-refusals-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-refusals-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Refusals"\n',
  );
  writeFileSync(
    join(project, 'item.gd'),
    'class_name Item\nextends Resource\n\n@export var title: String = ""\n@export var parts: Array[Item] = []\n' +
      '@export var stock: int = 0:\n\tset(value):\n\t\tstock = maxi(value, 0)\n',
  );
  writeFileSync(
    join(project, 'shop.gd'),
    'class_name Shop\nextends Resource\n\n@export var items: Array[Item] = []\n@export var counts: Dictionary[String, int] = {}\n',
  );
  writeFileSync(
    join(project, 'stats.gd'),
    'class_name Stats\nextends Resource\n\n@export var health: int = 10:\n\tset(value):\n\t\thealth = value\n' +
      '\t\tlabel = "hp %d" % value\n\n@export var label: String = ""\n@export var tags: Array[String] = []\n\n\n' +
      'func _init() -> void:\n\ttags = ["base"]\n',
  );
  writeFileSync(
    join(project, 'bag.gd'),
    'class_name Bag\nextends Resource\n\n@export var counts: Dictionary[StringName, int] = {}\n' +
      '@export var tags: Array[StringName] = []\n@export var spots: Dictionary[NodePath, int] = {}\n',
  );
  // Saved after marks, level's setter adds to marks as the file loads.
  writeFileSync(
    join(project, 'rolls.gd'),
    'class_name Rolls\nextends Resource\n\n@export var marks: Array = [3, 3.0]\n' +
      '@export var level: int = 0:\n\tset(value):\n\t\tlevel = value\n\t\tmarks.append(float(value))\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const request = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'resource_edit', arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const answered = async (args: Record<string, unknown>): Promise<unknown> => {
    const response = await request(args);
    const answer = parseTextContent(response);
    assert.ok(answer !== null, `${JSON.stringify(args)}: ${textOf(response) ?? JSON.stringify(response)}`);
    return answer;
  };
  // The refusal itself, without the engine's messages after it: every engine that loads item.gd
  // reports at exit the script it never frees.
  let lastRefusal = '';
  const refused = async (args: Record<string, unknown>): Promise<string> => {
    const response = await request(args);
    assert.equal(get(response, 'result', 'isError'), true, `${JSON.stringify(args)} is refused`);
    lastRefusal = textOf(response) ?? '';
    return lastRefusal.split(/\{\n\s+"engine_messages"/)[0] ?? '';
  };
  try {
    await server.initialize('regression-test');
    await server.request('tools/call', {
      name: 'project_import',
      arguments: { projectPath: project, op: 'refresh_classes' },
    });

    // The setter clamps -5 to 0 here, where an editor runs no script that is not a tool and saves -5.
    const clamped = await refused({
      op: 'create',
      resourcePath: 'res://sword.tres',
      resourceType: 'Item',
      properties: { title: 'Sword', stock: -5 },
    });
    assert.match(
      clamped,
      /^Item\.stock was given -5 and holds 0 after it was set: the engine changed or refused the value, so nothing was written\. res:\/\/item\.gd is not a tool script, so its setter ran in the headless engine writing this as it runs in the game\. An editor runs none and would have saved the value given\. Open the project's editor \(editor_launch with hidden: true\) and ask again/,
      clamped,
    );
    // editor_launch refuses a project without the editor addon, so the advice says that comes first.
    assert.ok(
      lastRefusal.includes(
        `editor_launch opens no editor here yet: the gdharness editor addon is not installed in ${project}. No gdharness tool installs the addon: run  `,
      ),
      lastRefusal,
    );
    assert.equal(existsSync(join(project, 'sword.tres')), false, 'and nothing was written');
    const made = await answered({
      op: 'create',
      resourcePath: 'res://sword.tres',
      resourceType: 'Item',
      properties: { title: 'Sword', stock: 4 },
    });
    assert.deepEqual(
      [get(made, 'resourceType'), get(made, 'script'), get(made, 'scriptClass')],
      ['Resource', 'res://item.gd', 'Item'],
      `a create names the engine class and the script it attached, as a read does: ${JSON.stringify(made)}`,
    );
    const madeRead = await answered({ op: 'read', resourcePath: 'res://sword.tres' });
    assert.deepEqual(
      [get(madeRead, 'resourceType'), get(madeRead, 'scriptClass')],
      [get(made, 'resourceType'), get(made, 'scriptClass')],
      `a read of the file names the class the create named: ${JSON.stringify(madeRead)}`,
    );
    // Godot never frees item.gd, which exports a list of its own class, and says so at exit.
    assert.match(
      text(get(made, 'engine_messages_after_answer_note')),
      / Godot never frees a script exporting an array or dictionary typed with its own class once a run has loaded it, and reports it as leaked at exit: res:\/\/item\.gd \(Item\.parts\) does, so a run loading it ends with this report whatever else it frees\./,
      JSON.stringify(made),
    );
    const plain = await answered({
      op: 'create',
      resourcePath: 'res://plain.tres',
      resourceType: 'Resource',
      script: 'res://item.gd',
      properties: { title: 'Plain' },
    });
    assert.deepEqual(
      [get(plain, 'resourceType'), get(plain, 'script'), get(plain, 'scriptClass')],
      ['Resource', 'res://item.gd', 'Item'],
      `given by its script, the class is named too: ${JSON.stringify(plain)}`,
    );
    // JSON has no StringName or NodePath, so text stands for them. Left as text, the keys kept a
    // map untyped, and the engine refused the whole map.
    const bag = await answered({
      op: 'create',
      resourcePath: 'res://bag.tres',
      resourceType: 'Bag',
      properties: { counts: { sword: 1, potion: 3 }, tags: ['rare'], spots: { 'Shelf/Top': 2 } },
    });
    assert.deepEqual(
      get(bag, 'properties'),
      {
        counts: { sword: 1, potion: 3 },
        tags: ['rare'],
        spots: { _type: 'Dictionary', entries: [[{ _type: 'NodePath', path: 'Shelf/Top' }, 2]] },
      },
      JSON.stringify(bag),
    );
    const bagFile = readFileSync(join(project, 'bag.tres'), 'utf8');
    for (const line of [
      'counts = Dictionary[StringName, int]({',
      '&"potion": 3,',
      'tags = Array[StringName]([&"rare"])',
      'spots = Dictionary[NodePath, int]({',
      'NodePath("Shelf/Top"): 2',
    ]) {
      assert.ok(bagFile.includes(line), `${line} in ${bagFile}`);
    }
    const retagged = await answered({
      op: 'modify',
      resourcePath: 'res://bag.tres',
      properties: { counts: { _type: 'Dictionary', entries: [['shield', 2]] } },
    });
    assert.deepEqual(get(retagged, 'properties'), { counts: { shield: 2 } }, JSON.stringify(retagged));
    const untagged = await refused({
      op: 'modify',
      resourcePath: 'res://bag.tres',
      properties: { counts: { _type: 'Dictionary', shield: 2 } },
    });
    assert.match(
      untagged,
      /^The value given is tagged \{"_type": "Dictionary"\} with no "entries" list of \[key, value\] pairs/,
    );
    assert.ok(
      !lastRefusal.includes('opens no editor here yet'),
      `a refusal not advising an editor: ${lastRefusal}`,
    );
    assert.ok(
      readFileSync(join(project, 'bag.tres'), 'utf8').includes('&"shield": 2'),
      'the refused write left the file as the last write saved it',
    );
    // What stats.gd's setter and _init set is put back before the save, so neither a write's answer
    // nor a read gives it as something the file holds.
    const setNote =
      "res://grunt.tres's script is not a tool, so it ran in the headless engine that wrote the file, and set label as it did. The file does not hold it, as a save from the editor, where the script does not run, would not. The script sets it again when it runs in the game.";
    for (const args of [
      { op: 'create', resourcePath: 'res://grunt.tres', resourceType: 'Stats', properties: { health: 5 } },
      { op: 'modify', resourcePath: 'res://grunt.tres', properties: { health: 9 } },
    ]) {
      const wrote = await answered(args);
      assert.deepEqual(
        [
          get(wrote, 'alsoChanged'),
          Object.keys(asObject(get(wrote, 'setByScript') ?? {})),
          get(wrote, 'setByScriptNote'),
        ],
        [undefined, ['label'], setNote],
        `${args.op}: ${JSON.stringify(wrote)}`,
      );
    }
    assert.doesNotMatch(readFileSync(join(project, 'grunt.tres'), 'utf8'), /label|tags/);
    const grunt = await answered({ op: 'read', resourcePath: 'res://grunt.tres' });
    assert.deepEqual(
      get(grunt, 'properties'),
      { health: 9 },
      `a read gives what the file sets: ${JSON.stringify(grunt)}`,
    );

    // A value given at its default is left out of the file, and the answer says so.
    const float = (value: number): unknown => ({ _type: 'float', value });
    const rolled = await answered({
      op: 'create',
      resourcePath: 'res://rolls.tres',
      resourceType: 'Rolls',
      properties: { marks: [3, float(3)] },
    });
    assert.deepEqual(
      [get(rolled, 'notStored'), get(rolled, 'notStoredNote'), get(rolled, 'loadsAs')],
      [['marks'], 'marks now holds the default, so the file does not store it.', undefined],
      JSON.stringify(rolled),
    );
    assert.doesNotMatch(readFileSync(join(project, 'rolls.tres'), 'utf8'), /marks/);
    await answered({ op: 'modify', resourcePath: 'res://rolls.tres', properties: { level: 4 } });
    // The file keeps marks as given, and level's setter, run after it, adds to it as the file loads.
    const loadsAs = await answered({
      op: 'modify',
      resourcePath: 'res://rolls.tres',
      properties: { marks: [5, float(5)] },
    });
    assert.deepEqual(
      [
        get(loadsAs, 'properties'),
        get(loadsAs, 'loadsAs'),
        get(loadsAs, 'loadsAsNote'),
        get(loadsAs, 'notStored'),
      ],
      [
        { marks: [5, float(5)] },
        { marks: [5, float(5), float(4)] },
        "The file gives marks the value asked for, which the editor shows. res://rolls.tres's script is not a tool, so in the game it runs as the file loads and changes it to what loadsAs gives.",
        undefined,
      ],
      JSON.stringify(loadsAs),
    );
    assert.match(readFileSync(join(project, 'rolls.tres'), 'utf8'), /^marks = \[5, 5\.0\]$/m);
    // At its default, marks is left out, and the setter still adds to it as the file loads.
    const both = await answered({
      op: 'modify',
      resourcePath: 'res://rolls.tres',
      properties: { marks: [3, float(3)] },
    });
    assert.deepEqual(
      [get(both, 'notStored'), get(both, 'loadsAs')],
      [['marks'], { marks: [3, float(3), float(4)] }],
      JSON.stringify(both),
    );
    assert.doesNotMatch(readFileSync(join(project, 'rolls.tres'), 'utf8'), /marks/);

    writeFileSync(
      join(project, 'camp.tres'),
      '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Script" path="res://stats.gd" id="1_stats"]\n\n' +
        '[sub_resource type="Resource" id="Stats_guard"]\nscript = ExtResource("1_stats")\nhealth = 3\n\n' +
        '[resource]\nmetadata/guard = SubResource("Stats_guard")\n',
    );
    const guard = await answered({ op: 'read', resourcePath: 'res://camp.tres::Stats_guard' });
    assert.deepEqual(
      get(guard, 'properties'),
      { health: 3 },
      `and so does a read of one kept inside a file: ${JSON.stringify(guard)}`,
    );
    const physics = await answered({
      op: 'create',
      resourcePath: 'res://bounce.tres',
      resourceType: 'PhysicsMaterial',
      properties: { bounce: 0.5 },
    });
    assert.deepEqual(
      [get(physics, 'script'), get(physics, 'engine_messages_after_answer')],
      [undefined, undefined],
      `a resource with no script names none, and the engine reports nothing held: ${JSON.stringify(physics)}`,
    );

    // A file cannot hold itself: Godot saves the reference as null.
    const before = readFileSync(join(project, 'sword.tres'), 'utf8');
    assert.equal(
      await refused({
        op: 'modify',
        resourcePath: 'res://sword.tres',
        properties: { parts: ['res://sword.tres'] },
      }),
      'Item.parts would hold res://sword.tres itself, and a resource cannot hold the file it is saved as: Godot saves the reference as null. Nothing was written.',
    );
    assert.equal(readFileSync(join(project, 'sword.tres'), 'utf8'), before, 'and the file is as it was');
    assert.match(
      text(get(JSON.parse(lastRefusal.slice(lastRefusal.indexOf('{\n'))), 'engine_messages_note')),
      /res:\/\/item\.gd \(Item\.parts\) does/,
      `a refusal names the script beside the engine's report among its own messages: ${lastRefusal}`,
    );
    await answered({
      op: 'modify',
      resourcePath: 'res://plain.tres',
      properties: { parts: ['res://sword.tres'] },
    });
    assert.match(readFileSync(join(project, 'plain.tres'), 'utf8'), /path="res:\/\/sword\.tres"/);
    assert.equal(
      await refused({ op: 'modify', resourcePath: 'res://nowhere.tres', properties: { title: 'x' } }),
      'No resource at res://nowhere.tres. op=create makes one there.',
    );

    // A Gradient keeps one offset for each colour, so two offsets given after three colours cut the
    // colours back to two, and the refusal names the property that did it.
    const stepped = await refused({
      op: 'create',
      resourcePath: 'res://ramp.tres',
      resourceType: 'Gradient',
      properties: {
        colors: [
          { _type: 'Color', r: 1, g: 0, b: 0, a: 1 },
          { _type: 'Color', r: 0, g: 1, b: 0, a: 1 },
          { _type: 'Color', r: 0, g: 0, b: 1, a: 1 },
        ],
        offsets: [0, 1],
      },
    });
    assert.equal(
      stepped,
      'Gradient.colors was given [{"r":1.0,"g":0.0,"b":0.0,"a":1.0,"_type":"Color"},{"r":0.0,"g":1.0,"b":0.0,"a":1.0,"_type":"Color"},{"r":0.0,"g":0.0,"b":1.0,"a":1.0,"_type":"Color"}] and holds [{"r":1.0,"g":0.0,"b":0.0,"a":1.0,"_type":"Color"},{"r":0.0,"g":1.0,"b":0.0,"a":1.0,"_type":"Color"}] once offsets was set as well: the engine keeps the two in step, so they cannot hold these values together. Nothing was written.',
    );
    assert.equal(existsSync(join(project, 'ramp.tres')), false);
    const agreeing = await answered({
      op: 'create',
      resourcePath: 'res://ramp.tres',
      resourceType: 'Gradient',
      properties: {
        offsets: [0, 0.5, 1],
        colors: [
          { _type: 'Color', r: 1, g: 0, b: 0, a: 1 },
          { _type: 'Color', r: 0, g: 1, b: 0, a: 1 },
          { _type: 'Color', r: 0, g: 0, b: 1, a: 1 },
        ],
      },
    });
    assert.deepEqual(get(agreeing, 'properties', 'offsets'), [0, 0.5, 1], JSON.stringify(agreeing));

    // A resource built into a file reads by the class its script declares, the _type a write takes.
    await answered({
      op: 'create',
      resourcePath: 'res://shop.tres',
      resourceType: 'Shop',
      properties: { items: ['res://sword.tres', { _type: 'Item', title: 'Shield' }] },
    });
    const shop = await answered({ op: 'read', resourcePath: 'res://shop.tres' });
    const items = asArray(get(shop, 'properties', 'items'));
    assert.deepEqual(
      [get(items[0], 'scriptClass'), items[1]],
      ['Item', { _type: 'Item', title: 'Shield' }],
      JSON.stringify(shop),
    );
    await answered({ op: 'modify', resourcePath: 'res://shop.tres', properties: { items: [items[1]] } });
    assert.match(
      readFileSync(join(project, 'shop.tres'), 'utf8'),
      /^title = "Shield"$/m,
      'and the read form writes back',
    );

    // A list of new built-in resources replacing the file's. Every headless engine hands out the ids
    // of one sequence, so the third new item is saved under the id the file had kept for the first
    // old one. Read as the same resource, it was taken for that one changed by its script and given
    // the old title back.
    const titled = (...titles: string[]): Record<string, unknown> => ({
      items: titles.map((title) => ({ _type: 'Item', title })),
    });
    await answered({
      op: 'create',
      resourcePath: 'res://stall.tres',
      resourceType: 'Shop',
      properties: titled('a', 'b', 'c'),
    });
    const rewritten = await answered({
      op: 'modify',
      resourcePath: 'res://stall.tres',
      properties: titled('a', 'B', 'c'),
    });
    const titlesOf = (answer: unknown): unknown[] =>
      asArray(get(answer, 'properties', 'items')).map((item) => get(item, 'title'));
    assert.deepEqual(titlesOf(rewritten), ['a', 'B', 'c'], JSON.stringify(rewritten));
    assert.deepEqual(
      titlesOf(await answered({ op: 'read', resourcePath: 'res://stall.tres' })),
      ['a', 'B', 'c'],
      readFileSync(join(project, 'stall.tres'), 'utf8'),
    );
    // A scene is settled the same way after its save.
    writeFileSync(join(project, 'holder.gd'), 'extends Node\n\n@export var items: Array[Item] = []\n');
    writeFileSync(
      join(project, 'stall.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://holder.gd" id="1_holder"]\n\n' +
        '[node name="Stall" type="Node"]\nscript = ExtResource("1_holder")\n',
    );
    const onTheStall = async (args: Record<string, unknown>): Promise<unknown> => {
      const response = await server.request(
        'tools/call',
        {
          name: 'scene_node',
          arguments: { projectPath: project, scenePath: 'res://stall.tscn', nodePath: '.', ...args },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const answer = parseTextContent(response);
      assert.ok(answer !== null, `${JSON.stringify(args)}: ${textOf(response) ?? JSON.stringify(response)}`);
      return answer;
    };
    await onTheStall({ op: 'set', properties: titled('a', 'b', 'c') });
    await onTheStall({ op: 'set', properties: titled('a', 'B', 'c') });
    assert.deepEqual(
      titlesOf(await onTheStall({ op: 'get' })),
      ['a', 'B', 'c'],
      readFileSync(join(project, 'stall.tscn'), 'utf8'),
    );

    // One element of a list of built-in resources, by its index after a slash, in a resource and in a
    // scene, the others left as they were.
    const third = await answered({
      op: 'modify',
      resourcePath: 'res://stall.tres',
      properties: { 'items/2/title': 'C' },
    });
    assert.deepEqual(get(third, 'properties'), { 'items/2/title': 'C' }, JSON.stringify(third));
    assert.deepEqual(
      titlesOf(await answered({ op: 'read', resourcePath: 'res://stall.tres' })),
      ['a', 'B', 'C'],
      readFileSync(join(project, 'stall.tres'), 'utf8'),
    );
    await onTheStall({ op: 'set', properties: { 'items/0/title': 'A' } });
    assert.deepEqual(
      titlesOf(await onTheStall({ op: 'get' })),
      ['A', 'B', 'c'],
      readFileSync(join(project, 'stall.tscn'), 'utf8'),
    );
    const stallRefusal = async (properties: Record<string, unknown>): Promise<string> =>
      textOf(
        await server.request(
          'tools/call',
          {
            name: 'resource_edit',
            arguments: { projectPath: project, op: 'modify', resourcePath: 'res://stall.tres', properties },
          },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      ) ?? '';
    assert.match(
      await stallRefusal({ 'items/3/title': 'D' }),
      /Shop\.items holds 3 elements, so items\/3\/title names none: an index goes from 0 to 2\. To add an element, give items whole with it at the end\./,
    );
    const pastNext = await stallRefusal({ 'items/5/title': 'D' });
    assert.match(pastNext, /so items\/5\/title names none: an index goes from 0 to 2\./, pastNext);
    assert.doesNotMatch(pastNext, /To add/, 'an index past the next one is not offered as an addition');
    assert.match(
      await stallRefusal({ 'items/first/title': 'D' }),
      /Shop\.items is a list, so the step after it is the index of one of its elements, from 0 to 2, not first\./,
    );
    assert.match(
      await stallRefusal({ 'items:1:title': 'D' }),
      /A property of a resource in it is reached with slashes and the element's index: items\/1\/title\./,
    );
    assert.match(
      await stallRefusal({ 'items/1': 'D' }),
      /items\/1 is an element of Shop\.items, which a path does not replace alone: give items a whole list, or write a property of the element, as items\/1\/<property>\./,
    );
    // A default given to an element's property, by its path or inside the whole list, is left out of
    // the element's section and named.
    const cleared = await answered({
      op: 'modify',
      resourcePath: 'res://stall.tres',
      properties: { 'items/1/title': '' },
    });
    assert.deepEqual(get(cleared, 'notStored'), ['items/1/title'], JSON.stringify(cleared));
    const relisted = await answered({
      op: 'modify',
      resourcePath: 'res://stall.tres',
      properties: titled('', 'x'),
    });
    assert.deepEqual(get(relisted, 'notStored'), ['items/0/title'], JSON.stringify(relisted));
    assert.equal(
      readFileSync(join(project, 'stall.tres'), 'utf8').match(/title = /g)?.length,
      1,
      readFileSync(join(project, 'stall.tres'), 'utf8'),
    );
    const intoCounts = await stallRefusal({ 'counts/keys': 2 });
    assert.match(
      intoCounts,
      /Shop\.counts is a dictionary, which a path does not reach into: give counts whole, with every entry it keeps\./,
    );
    assert.doesNotMatch(intoCounts, /nearest/, 'and offers no name as a misspelling');
    assert.match(
      await stallRefusal({ items: [5] }),
      /Shop\.items holds Item, and item 0 of the list given is 5\.(?!\d)/,
      'a whole number given is quoted as it was sent',
    );
    // An element kept in a file of its own is written there.
    await answered({
      op: 'modify',
      resourcePath: 'res://stall.tres',
      properties: { items: ['res://sword.tres'] },
    });
    assert.match(
      await stallRefusal({ 'items/0/title': 'D' }),
      /Shop\.items\/0 is res:\/\/sword\.tres, a file of its own, so title is written there, with resource_edit modify on res:\/\/sword\.tres\./,
    );
    assert.doesNotMatch(
      readFileSync(join(project, 'sword.tres'), 'utf8'),
      /"D"/,
      'and nothing was written to it',
    );

    const broken = await answered({
      op: 'create_shader',
      resourcePath: 'res://broken.gdshader',
      shaderType: 'canvas_item',
      code: 'shader_type canvas_item;\n\nvoid fragment() {\n\tCOLOR = vec4(1.0, 0.0, 0.0, 1.0)\n}\n',
    });
    assert.deepEqual(
      [get(broken, 'compiles'), get(broken, 'compileErrors')],
      [false, [{ line: 5, message: "Expected a ';'." }]],
      JSON.stringify(broken),
    );
    assert.equal(get(broken, 'engine_messages'), undefined, 'and only there');
    assert.ok(existsSync(join(project, 'broken.gdshader')), 'the shader is written as given');
    const empty = await answered({
      op: 'create_shader',
      resourcePath: 'res://plain.gdshader',
      shaderType: 'spatial',
    });
    assert.deepEqual(
      [get(empty, 'compiles'), get(empty, 'compileErrors')],
      [true, undefined],
      JSON.stringify(empty),
    );
    // A shader edited by hand has no create to answer for it, so its read says the same.
    const reread = await answered({ op: 'read', resourcePath: 'res://broken.gdshader' });
    assert.deepEqual(
      [get(reread, 'resourceType'), get(reread, 'compiles'), get(reread, 'compileErrors')],
      ['Shader', false, [{ line: 5, message: "Expected a ';'." }]],
      JSON.stringify(reread),
    );
    assert.equal(get(reread, 'engine_messages'), undefined, 'and only there');
    const plainRead = await answered({ op: 'read', resourcePath: 'res://plain.gdshader' });
    assert.deepEqual(
      [get(plainRead, 'compiles'), get(plainRead, 'compileErrors')],
      [true, undefined],
      JSON.stringify(plainRead),
    );
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * A headless server for a project holding [param files], handed to [param body] with a way to read
 * a resource and a way to write a file under the project. Skips where there is no engine.
 */
async function withAShaderProject(
  files: Record<string, string>,
  body: (
    read: (resourcePath: string) => Promise<unknown>,
    write: (name: string, text: string) => void,
  ) => Promise<void>,
): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('shader include regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-shader-inc-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-shader-inc-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="ShaderInclude"\n',
  );
  const write = (name: string, contents: string): void => {
    writeFileSync(join(project, name), contents);
  };
  for (const [name, contents] of Object.entries(files)) {
    write(name, contents);
  }
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  try {
    await server.initialize('regression-test');
    await body(async (resourcePath) => {
      const response = await server.request(
        'tools/call',
        { name: 'resource_edit', arguments: { projectPath: project, op: 'read', resourcePath } },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const answer = parseTextContent(response);
      assert.ok(answer !== null, `${resourcePath}: ${textOf(response) ?? JSON.stringify(response)}`);
      return answer;
    }, write);
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/** What a read of the shader says of its compile, as `[compiles, messages]`. */
function compileOf(answer: unknown): [unknown, unknown[]] {
  return [
    get(answer, 'compiles'),
    asArray(get(answer, 'compileErrors') ?? []).map((error) => String(get(error, 'message'))),
  ];
}

/** An include that is not there is answered as the engine answers it. */
export async function testAShaderReadWithAMissingIncludeSaysWhatTheEngineSays(): Promise<void> {
  await withAShaderProject(
    {
      'gone.gdshader':
        'shader_type canvas_item;\n#include "res://nowhere.gdshaderinc"\n\nvoid fragment() {\n\tCOLOR = vec4(1.0);\n}\n',
    },
    async (read) => {
      const answer = compileOf(await read('res://gone.gdshader'));
      assert.equal(answer[0], false, JSON.stringify(answer));
      assert.match(answer[1].join('\n'), /Tokenizer: Unknown character #35: '#'/);
    },
  );
}

/** A shader with no include reads as it did: its own errors, and a clean compile. */
export async function testAShaderReadWithNoIncludeIsUnchanged(): Promise<void> {
  await withAShaderProject(
    {
      'plain.gdshader': 'shader_type canvas_item;\n\nvoid fragment() {\n\tCOLOR = vec4(1.0);\n}\n',
      'bad.gdshader': 'shader_type canvas_item;\n\nvoid fragment() {\n\tCOLOR = vec4(1.0)\n}\n',
    },
    async (read) => {
      assert.deepEqual(compileOf(await read('res://plain.gdshader')), [true, []]);
      assert.deepEqual(compileOf(await read('res://bad.gdshader')), [false, ["Expected a ';'."]]);
    },
  );
}

/**
 * With no editor, text that is no shader does not read as compiling, and a translation is stored
 * with the messages it was given.
 */
export async function testAShaderWithNoTypeAndATranslationWithNoEditor(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('untyped shader and translation regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-stored-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-stored-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Stored"\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const answered = async (args: Record<string, unknown>): Promise<unknown> => {
    const response = await server.request(
      'tools/call',
      { name: 'resource_edit', arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const answer = parseTextContent(response);
    assert.ok(answer !== null, `${JSON.stringify(args)}: ${textOf(response) ?? JSON.stringify(response)}`);
    return answer;
  };
  try {
    await server.initialize('regression-test');
    // A headless engine compiles nothing without a shader type, and text that is no shader at all
    // read as compiling. Comments may come before the type, as the compiler allows.
    const untyped = await answered({
      op: 'create_shader',
      resourcePath: 'res://strings.gdshader',
      shaderType: 'canvas_item',
      code: 'key,en,de\nGREETING,Hello,Hallo\n',
    });
    assert.deepEqual(
      [get(untyped, 'compiles'), get(untyped, 'compileErrors')],
      [
        false,
        [
          {
            line: 1,
            message:
              "Expected 'shader_type' at the beginning of shader. Valid types are: spatial, canvas_item, particles, sky, fog.",
          },
        ],
      ],
      JSON.stringify(untyped),
    );
    const commented = await answered({
      op: 'create_shader',
      resourcePath: 'res://commented.gdshader',
      shaderType: 'canvas_item',
      code: '// A tint.\n/* Kept red. */\nshader_type canvas_item;\n\nvoid fragment() {\n\tCOLOR = vec4(1.0);\n}\n',
    });
    assert.deepEqual(
      [get(commented, 'compiles'), get(commented, 'compileErrors')],
      [true, undefined],
      JSON.stringify(commented),
    );

    // The engine keeps each message under a context and its plural forms, so a translation's
    // messages read back in another shape than they were given and were refused as changed.
    const translated = await answered({
      op: 'create',
      resourcePath: 'res://strings.de.res',
      resourceType: 'Translation',
      properties: { locale: 'de', messages: { GREETING: 'Hallo', QUIT: 'Beenden' } },
    });
    assert.equal(get(translated, 'resourcePath'), 'res://strings.de.res', JSON.stringify(translated));
    const translation = JSON.stringify(await answered({ op: 'read', resourcePath: 'res://strings.de.res' }));
    assert.match(translation, /GREETING[\s\S]*Hallo[\s\S]*QUIT[\s\S]*Beenden/, translation);
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

export async function testAWriteReadsWhatThePropertyDeclares(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('declared values regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-declared-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-declared-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Declared"\n',
  );
  writeFileSync(
    join(project, 'item_data.gd'),
    'class_name ItemData\nextends Resource\n\nenum Kind { SWORD, SHIELD, POTION }\n\n' +
      '@export var title: String = ""\n@export var kind: Kind = Kind.SWORD\n@export var tags: Array[String] = []\n' +
      '@export var icon: Texture2D\n@export_range(0, 10) var rarity: int = 0\n@export_range(0, 10, 1, "or_greater") var level: int = 0\n' +
      '@export var growth: Curve\n@export_range(0, 10, 0.5) var reach: float = 0.0\n' +
      '@export_file("*.png", "*.jpg") var art_path: String = ""\n@export_color_no_alpha var tint: Color = Color.WHITE\n',
  );
  writeFileSync(
    join(project, 'icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#3366ff"/></svg>\n',
  );
  writeFileSync(join(project, 'speaker.tscn'), '[gd_scene format=3]\n\n[node name="Speaker" type="Node"]\n');
  writeFileSync(join(project, 'broken.gd'), 'extends Node\n\nfunc _ready() -> void:\n\tvar x: int = (1 +\n');
  writeFileSync(
    join(project, 'default_bus_layout.tres'),
    '[gd_resource type="AudioBusLayout" format=3]\n\n[resource]\nbus/1/name = &"Music"\nbus/1/solo = false\n' +
      'bus/1/mute = false\nbus/1/bypass_fx = false\nbus/1/volume_db = 0.0\nbus/1/send = &"Master"\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const request = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const modify = async (properties: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await request('resource_edit', { op: 'modify', resourcePath: 'res://sword.tres', properties });
  const written = async (properties: Record<string, unknown>): Promise<unknown> => {
    const response = await modify(properties);
    const answer = parseTextContent(response);
    assert.ok(
      answer !== null,
      `${JSON.stringify(properties)}: ${textOf(response) ?? JSON.stringify(response)}`,
    );
    return answer;
  };
  const refused = async (properties: Record<string, unknown>): Promise<string> => {
    const response = await modify(properties);
    assert.equal(get(response, 'result', 'isError'), true, `${JSON.stringify(properties)} is refused`);
    return textOf(response) ?? '';
  };
  const file = (): string => readFileSync(join(project, 'sword.tres'), 'utf8');
  try {
    await server.initialize('regression-test');
    const made = parseTextContent(
      await request('resource_edit', {
        op: 'create',
        resourcePath: 'res://sword.tres',
        resourceType: 'Resource',
        script: 'res://item_data.gd',
      }),
    );
    assert.equal(get(made, 'resourcePath'), 'res://sword.tres', JSON.stringify(made));

    // A text property that lists its names holds only one of them, and a player's bus lists the
    // project's buses: any other name reads back as Master, which was refused as a value the engine
    // "changed or refused", with nothing to say the bus did not exist.
    const speaker = async (bus: string): Promise<JsonRpcMessage> =>
      await request('scene_node', {
        op: 'add',
        scenePath: 'res://speaker.tscn',
        parentNodePath: '.',
        nodeType: 'AudioStreamPlayer',
        nodeName: `Bus${bus}`,
        properties: { bus },
      });
    const music = await speaker('Music');
    assert.equal(get(music, 'result', 'isError'), undefined, textOf(music) ?? '');
    assert.deepEqual(
      get(parseTextContent(music), 'properties'),
      { bus: 'Music' },
      `an add says what it wrote: ${textOf(music) ?? ''}`,
    );
    assert.match(readFileSync(join(project, 'speaker.tscn'), 'utf8'), /^bus = &"Music"$/m);
    assert.equal(
      textOf(await speaker('Musik')),
      'AudioStreamPlayer.bus takes the name of one of the project\'s audio buses, and "Musik" is none of them, so it would play on Master. The nearest is Music. project_info include audio_buses lists them, and project_settings add_audio_bus adds one. Nothing was written.',
    );
    assert.match(
      textOf(await speaker('Drums')) ?? '',
      /and "Drums" is none of them, so it would play on Master\. The buses are Master, Music\. project_info/,
    );
    // A script that does not compile is attached as nothing, and was refused as a value the engine
    // changed.
    const speakerFile = readFileSync(join(project, 'speaker.tscn'), 'utf8');
    const broken = await request('scene_node', {
      op: 'add',
      scenePath: 'res://speaker.tscn',
      parentNodePath: '.',
      nodeType: 'Node',
      nodeName: 'Broken',
      properties: { script: 'res://broken.gd' },
    });
    assert.equal(get(broken, 'result', 'isError'), true, textOf(broken) ?? '');
    assert.match(
      textOf(broken) ?? '',
      /res:\/\/broken\.gd does not compile, or a script it uses does not, so it cannot be given to script\. script_diagnostics names its errors\./,
    );
    assert.equal(readFileSync(join(project, 'speaker.tscn'), 'utf8'), speakerFile, 'and nothing was written');

    // A property the resource lacks is refused with the ones it has nearest it, alone, beside
    // another, and as the start of a path. When none is near, it is refused with its script's own,
    // since the engine's run to dozens.
    const rarity = 'ItemData has no property rarety. The nearest it has is rarity.';
    assert.equal(await refused({ rarety: 1 }), rarity);
    assert.equal(
      await refused({ title: 'Blade', rarety: 1 }),
      `${rarity} None of the 2 properties given was written.`,
    );
    assert.equal(await refused({ 'rarety:x': 1 }), rarity);
    assert.equal(
      await refused({ zzz: 1 }),
      'ItemData has no property zzz. Its script declares art_path, growth, icon, kind, level, rarity, reach, tags, tint, title.',
    );
    assert.equal(
      await refused({ 'title:x': 1 }),
      'ItemData.title is a String, which a path does not step into: a path reaches the components of a vector, a colour, a rectangle or a transform.',
    );
    const axis = async (properties: Record<string, unknown>): Promise<string> =>
      textOf(
        await request('scene_node', {
          op: 'add',
          scenePath: 'res://speaker.tscn',
          parentNodePath: '.',
          nodeType: 'Node2D',
          nodeName: 'Spot',
          properties,
        }),
      ) ?? '';
    assert.equal(
      await axis({ 'position:z': 1 }),
      'Node2D.position is a Vector2, so it has no z. It has x, y.',
    );
    // With no script and nothing near, the refusal alone left nothing to try.
    assert.equal(
      await axis({ zzz: 1 }),
      'Node2D has no property zzz. editor_classes info with className Node2D and includeInherited true lists the ones it has.',
    );
    // A property the class lacks and a class under it declares is a node of the wrong class.
    const plain = async (properties: Record<string, unknown>): Promise<string> =>
      textOf(
        await request('scene_node', {
          op: 'add',
          scenePath: 'res://speaker.tscn',
          parentNodePath: '.',
          nodeType: 'Node',
          nodeName: 'Plain',
          properties,
        }),
      ) ?? '';
    assert.equal(
      await plain({ anchor_left: 0.5 }),
      'Node has no property anchor_left. Control declares it, and the classes under it have it too, such as BaseButton or ColorRect.',
    );
    assert.match(
      await plain({ modulate: { _type: 'Color', r: 1, g: 0, b: 0, a: 1 } }),
      /^Node has no property modulate\. CanvasItem, \w+, \w+ and \d+ more declare it\.$/,
    );
    assert.equal(
      await axis({ 'position:z': 1, visible: false }),
      'Node2D.position is a Vector2, so it has no z. It has x, y. None of the 2 properties given was written.',
    );

    // A list the engine numbers, such as an OptionButton's items, has no property by its name, only
    // a count and each entry's fields under a prefix, so the refusal names those. They are read from
    // a fresh one when the node has no entries yet, and from the node once it has. Following it
    // writes them.
    const choice = async (op: 'add' | 'set', properties: Record<string, unknown>): Promise<JsonRpcMessage> =>
      await request('scene_node', {
        op,
        scenePath: 'res://speaker.tscn',
        ...(op === 'add'
          ? { parentNodePath: '.', nodeType: 'OptionButton', nodeName: 'Quality' }
          : { nodePath: 'Quality' }),
        properties,
      });
    const keptAs = (count: string, label: string, prefix: string): string =>
      `It keeps its ${label} as ${count}, how many there are, and each one's text, icon, id, disabled, separator under ${prefix}0/ for the first, ${prefix}1/ for the second and so on: give ${count} before the fields of the entries it makes.`;
    assert.equal(
      textOf(await choice('add', { items: ['Low', 'High'], selected: 1 })),
      `OptionButton has no property items. ${keptAs('item_count', 'items', 'popup/item_')} None of the 2 properties given was written.`,
    );
    const chosen = await choice('add', {
      item_count: 2,
      'popup/item_0/text': 'Low',
      'popup/item_1/text': 'High',
      'popup/item_1/id': 1,
      selected: 1,
    });
    assert.equal(get(chosen, 'result', 'isError'), undefined, textOf(chosen) ?? '');
    const options = readFileSync(join(project, 'speaker.tscn'), 'utf8');
    for (const line of [/^item_count = 2$/m, /^popup\/item_1\/text = "High"$/m, /^selected = 1$/m]) {
      assert.match(options, line, options);
    }
    assert.equal(
      textOf(await choice('set', { Items: [] })),
      `OptionButton has no property Items. ${keptAs('item_count', 'items', 'popup/item_')}`,
    );

    const fixture: DeclaredValuesFixture = { request, modify, written, refused, file, project };
    await declaredEnumsNumbersAndRanges(fixture);
    await declaredPicturesAndShaderParameters(fixture);
    const grown = await declaredResourcesBuiltIntoAFile(fixture);
    const hero = await declaredClassNamesOnNodesAndResources(fixture, grown);
    await declaredTypedListsOnNodesOfALoadedScene(fixture, hero);
    await declaredBusesRenamedAndResent(fixture);
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/** What the declared values case shares once the engine is up. */
interface DeclaredValuesFixture {
  request: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  modify: (properties: Record<string, unknown>) => Promise<JsonRpcMessage>;
  written: (properties: Record<string, unknown>) => Promise<unknown>;
  refused: (properties: Record<string, unknown>) => Promise<string>;
  file: () => string;
  project: string;
}

/** An enum by the name of a value or its number, text refused for a number, and values past a range. */
async function declaredEnumsNumbersAndRanges(fixture: DeclaredValuesFixture): Promise<void> {
  const { written, refused, file } = fixture;
  // An enum by the name of a value, as written and in another case, and by its number.
  const potion = await written({ kind: 'POTION' });
  assert.deepEqual(
    get(potion, 'properties'),
    { kind: 2 },
    `the answer has what the engine kept: ${JSON.stringify(potion)}`,
  );
  assert.match(file(), /^kind = 2$/m, file());
  await written({ kind: 'shield' });
  assert.match(file(), /^kind = 1$/m, file());
  const unknown = await refused({ kind: 'AXE' });
  assert.match(
    unknown,
    /ItemData\.kind is an enum, and AXE is none of its values: send SWORD \(0\), SHIELD \(1\), POTION \(2\) by name or by number\.$/m,
    unknown,
  );
  const misspelt = await refused({ kind: 'SHIELDS' });
  assert.match(misspelt, /by name or by number\. The nearest is SHIELD\./, misspelt);
  assert.match(file(), /^kind = 1$/m, 'a refused name leaves the file as it was');
  const beyond = await written({ kind: 7 });
  assert.deepEqual(
    get(beyond, 'outsideDeclared'),
    { kind: '7 is none of the values kind declares: SWORD (0), SHIELD (1), POTION (2).' },
    JSON.stringify(beyond),
  );
  assert.match(file(), /^kind = 7$/m, 'a number outside the enum is still written as given');

  // A number for text is refused rather than saved as the text of a double.
  const listed = await refused({ tags: [1, 2] });
  assert.match(
    listed,
    /ItemData\.tags is Array and item 0 of the list given is a number, not String\. Send text as a JSON string, "1", with no quote marks inside it\. Setting it would save a different value/,
    listed,
  );
  const titled = await refused({ title: 5 });
  assert.match(
    titled,
    /ItemData\.title is String and the value given is a number, which cannot become one\. Send text as a JSON string, "5", with no quote marks inside it\./,
    titled,
  );
  await written({ tags: ['1', '2'] });
  assert.match(file(), /^tags = Array\[String\]\(\["1", "2"\]\)$/m, file());

  // A refusal of one of several says the others were not written either, and they were not.
  const together = await refused({ title: 'Sword', kind: 'AXE' });
  assert.match(together, / None of the 2 properties given was written\.$/m, together);
  assert.doesNotMatch(file(), /^title = /m, file());
  assert.doesNotMatch(
    await refused({ kind: 'AXE' }),
    /None of the/,
    'one property refused alone says nothing of others',
  );

  // Past a range closed on that side is named. Past one open on it, or inside it, is not.
  const ranged = await written({ rarity: 12, level: 40 });
  assert.deepEqual(
    get(ranged, 'outsideDeclared'),
    {
      rarity:
        '12 is outside the range rarity declares, 0 to 10, which the inspector holds it to. The engine stores it as given.',
    },
    JSON.stringify(ranged),
  );
  assert.match(file(), /^rarity = 12$/m, file());
  assert.equal(get(await written({ rarity: 4 }), 'outsideDeclared'), undefined);
  // The inspector also rounds to a range's step, offers only the files a filter takes, and shows
  // no alpha for a colour declared without one.
  const besides = await written({
    reach: 0.3,
    art_path: 'res://sound.wav',
    tint: { r: 1, g: 0.5, b: 0, a: 0.5 },
  });
  assert.deepEqual(
    get(besides, 'outsideDeclared'),
    {
      reach:
        '0.3 is not a step of 0.5 from 0, as reach declares, which the inspector rounds it to. The engine stores it as given.',
      art_path:
        '"res://sound.wav" is none of the files art_path takes, *.png, *.jpg, which the inspector\'s file dialog holds it to. The engine stores it as given.',
      tint: 'tint is declared with no alpha, so the inspector neither shows nor sets one, and the colour given has alpha 0.5. The engine stores it as given.',
    },
    JSON.stringify(besides),
  );
  assert.equal(
    get(
      await written({ reach: 7.5, art_path: 'res://Art.PNG', tint: { r: 1, g: 0.5, b: 0, a: 1 } }),
      'outsideDeclared',
    ),
    undefined,
    'a step, a matching file and an opaque colour are noted for nothing',
  );
}

/** A picture never imported is told apart from one that is not there, and a shader's parameters are its uniforms. */
async function declaredPicturesAndShaderParameters(fixture: DeclaredValuesFixture): Promise<void> {
  const { request, written, refused, file, project } = fixture;
  // A picture that is there and never imported is told apart from one that is not there, and the
  // remedy given makes the write go through.
  const raw = await refused({ icon: 'res://icon.svg' });
  assert.match(
    raw,
    /res:\/\/icon\.svg is there, but it has never been imported, so the engine has no resource to load from it for icon\. project_import reimport with resourcePath res:\/\/icon\.svg imports it\./,
    raw,
  );
  assert.match(await refused({ icon: 'res://nowhere.svg' }), /No resource at res:\/\/nowhere\.svg for icon/);
  const imported = await request('project_import', { op: 'reimport', resourcePath: 'res://icon.svg' });
  assert.ok(existsSync(join(project, 'icon.svg.import')), textOf(imported) ?? JSON.stringify(imported));
  await written({ icon: 'res://icon.svg' });
  assert.match(file(), /path="res:\/\/icon\.svg"/, file());

  const read = parseTextContent(
    await request('resource_edit', { op: 'read', resourcePath: 'res://sword.tres' }),
  );
  assert.deepEqual(
    [get(read, 'resourceType'), get(read, 'scriptClass'), get(read, 'script')],
    ['Resource', 'ItemData', 'res://item_data.gd'],
    JSON.stringify(read),
  );

  // A ShaderMaterial's parameters are its shader's uniforms, so a name the shader does not
  // declare is the shader's lack, and the refusal had said the material had no such property.
  writeFileSync(
    join(project, 'glow.gdshader'),
    'shader_type canvas_item;\n\nuniform float glow_power : hint_range(0.0, 2.0) = 1.0;\nuniform vec4 tint : source_color;\n',
  );
  const material = async (
    resourcePath: string,
    properties: Record<string, unknown>,
  ): Promise<JsonRpcMessage> => await request('resource_edit', { op: 'modify', resourcePath, properties });
  for (const [resourcePath, shader] of [
    ['res://glow.tres', { shader: 'res://glow.gdshader' }],
    ['res://bare.tres', {}],
  ] as const) {
    const created = await request('resource_edit', {
      op: 'create',
      resourcePath,
      resourceType: 'ShaderMaterial',
      properties: shader,
    });
    assert.ok(parseTextContent(created) !== null, textOf(created) ?? JSON.stringify(created));
  }
  assert.equal(
    textOf(await material('res://glow.tres', { 'shader_parameter/glow_powr': 1.5 })),
    'res://glow.gdshader declares no uniform glow_powr, which shader_parameter/glow_powr would set. The nearest it has is glow_power.',
  );
  assert.equal(
    textOf(await material('res://glow.tres', { 'shader_parameter/speed': 1.5 })),
    'res://glow.gdshader declares no uniform speed, which shader_parameter/speed would set. It has glow_power, tint.',
  );
  assert.equal(
    textOf(await material('res://bare.tres', { 'shader_parameter/glow_power': 1.5 })),
    'The ShaderMaterial has no shader, so it has no parameter glow_power yet. Set shader first.',
  );
  const lit = await material('res://glow.tres', { 'shader_parameter/glow_power': 1.5 });
  assert.ok(parseTextContent(lit) !== null, textOf(lit) ?? JSON.stringify(lit));
  assert.match(readFileSync(join(project, 'glow.tres'), 'utf8'), /^shader_parameter\/glow_power = 1\.5$/m);
  assert.equal(get(parseTextContent(lit), 'alsoSaved'), undefined, textOf(lit) ?? '');
  // The engine loads only the uniforms the shader declares, so a renamed one's value is in the
  // file and nowhere else, and the next save drops it.
  writeFileSync(
    join(project, 'glow.gdshader'),
    'shader_type canvas_item;\n\nuniform float glow_strength : hint_range(0.0, 2.0) = 1.0;\nuniform vec4 tint : source_color;\n',
  );
  const stale = parseTextContent(
    await request('resource_edit', { op: 'read', resourcePath: 'res://glow.tres' }),
  );
  assert.deepEqual(get(stale, 'notLoaded'), ['shader_parameter/glow_power'], JSON.stringify(stale));
  // A uniform's bare name was refused as a property the class lacks, with the class's list to
  // read, which holds no shader parameter.
  assert.equal(
    textOf(await material('res://glow.tres', { tint: { _type: 'Color', r: 1, g: 0, b: 0, a: 1 } })),
    'ShaderMaterial has no property tint. Its shader declares the uniform tint, which shader_parameter/tint sets.',
  );
  // A string's later lines are not lines the file sets, though one can read like one.
  writeFileSync(
    join(project, 'note.tres'),
    '[gd_resource type="Resource" format=3]\n\n[resource]\nresource_name = "first \\"\nhidden = 1"\n',
  );
  const note = parseTextContent(
    await request('resource_edit', { op: 'read', resourcePath: 'res://note.tres' }),
  );
  assert.deepEqual(
    [get(note, 'notLoaded'), get(note, 'properties', 'resource_name')],
    [undefined, 'first "\nhidden = 1'],
    JSON.stringify(note),
  );
  const tinted = await material('res://glow.tres', {
    'shader_parameter/tint': { _type: 'Color', r: 1, g: 0, b: 0, a: 1 },
  });
  assert.deepEqual(
    get(parseTextContent(tinted), 'alsoSaved'),
    [{ property: 'shader_parameter/glow_power', was: '1.5' }],
    textOf(tinted) ?? JSON.stringify(tinted),
  );
  assert.match(
    readFileSync(join(project, 'glow.tres'), 'utf8'),
    /^shader_parameter\/tint = Color\(1, 0, 0, 1\)$/m,
  );
}

/** A resource built into a file is a new object each time the file loads. */
async function declaredResourcesBuiltIntoAFile(fixture: DeclaredValuesFixture): Promise<unknown> {
  const { request, written, file, project } = fixture;
  // A resource built into a file is a new object each time the file loads, and the check that a
  // save kept what was set compared objects, so every one written into a resource file was
  // refused as a property the file does not keep.
  const point = { _type: 'Vector2', x: 0.5, y: 20 };
  await written({ growth: { _type: 'Curve', max_value: 50, point_count: 1, 'point_0/position': point } });
  assert.match(file(), /^growth = SubResource\("[^"]+"\)$/m);
  assert.match(file(), /^_limits = \[0\.0, 50\.0, 0\.0, 1\.0\]$/m);
  const grown = parseTextContent(
    await request('resource_edit', { op: 'read', resourcePath: 'res://sword.tres' }),
  );
  // In the inspector's names, which the write took, rather than the _limits and _data it stores.
  const growth = {
    _type: 'Curve',
    max_value: 50,
    point_count: 1,
    'point_0/position': point,
    'point_0/right_tangent': 0,
    'point_0/right_mode': 0,
  };
  assert.deepEqual(get(grown, 'properties', 'growth'), growth, JSON.stringify(grown));
  await written({ growth: { _type: 'Curve' } });
  await written({ growth: get(grown, 'properties', 'growth') });
  assert.deepEqual(
    get(
      parseTextContent(await request('resource_edit', { op: 'read', resourcePath: 'res://sword.tres' })),
      'properties',
      'growth',
    ),
    growth,
    'and what was read writes back as it was',
  );
  const withDefaults = parseTextContent(
    await request('resource_edit', { op: 'read', resourcePath: 'res://sword.tres', includeDefaults: true }),
  );
  assert.deepEqual(
    [
      get(withDefaults, 'properties', 'growth', 'min_value'),
      get(withDefaults, 'properties', 'growth', 'bake_resolution'),
    ],
    [0, 100],
    `includeDefaults reaches into the Curve the file builds in: ${JSON.stringify(withDefaults)}`,
  );
  // So is a Curve read as a file of its own.
  writeFileSync(
    join(project, 'ease.tres'),
    '[gd_resource type="Curve" format=3]\n\n[resource]\n_data = [Vector2(0, 0), 0.0, 0.0, 0, 0, Vector2(1, 1), 0.0, 0.0, 0, 0]\npoint_count = 2\n',
  );
  assert.deepEqual(
    get(
      parseTextContent(await request('resource_edit', { op: 'read', resourcePath: 'res://ease.tres' })),
      'properties',
    ),
    {
      point_count: 2,
      'point_0/position': { x: 0, y: 0, _type: 'Vector2' },
      'point_0/right_tangent': 0,
      'point_0/right_mode': 0,
      'point_1/position': { x: 1, y: 1, _type: 'Vector2' },
      'point_1/left_tangent': 0,
      'point_1/left_mode': 0,
    },
    'a Curve file reads in the names a write takes',
  );
  rmSync(join(project, 'ease.tres'));
  // What else a write changed is answered in those names too, and a point added changes only the
  // list the file stores them in.
  writeFileSync(
    join(project, 'ramp.tres'),
    '[gd_resource type="Curve" format=3]\n\n[resource]\n_data = [Vector2(0, 0), 0.0, 0.0, 0, 0, Vector2(0.5, 1), 0.0, 0.0, 0, 0]\npoint_count = 2\n',
  );
  const pointAdded = await request('resource_edit', {
    op: 'modify',
    resourcePath: 'res://ramp.tres',
    properties: { point_count: 3, 'point_2/position': { x: 1, y: 0.2 } },
  });
  assert.deepEqual(
    [
      get(parseTextContent(pointAdded), 'alsoChanged'),
      readFileSync(join(project, 'ramp.tres'), 'utf8').split('[resource]\n')[1],
    ],
    [
      undefined,
      '_data = [Vector2(0, 0), 0.0, 0.0, 0, 0, Vector2(0.5, 1), 0.0, 0.0, 0, 0, Vector2(1, 0.2), 0.0, 0.0, 0, 0]\npoint_count = 3\n',
    ],
    textOf(pointAdded) ?? JSON.stringify(pointAdded),
  );
  rmSync(join(project, 'ramp.tres'));
  // Comparing built-in resources by what they hold meets one that holds itself, and has to end.
  // The check after the save compares the one set with the one the file loads, two objects that
  // each hold themselves, which only a script can make: this one's setter links the ring to
  // itself.
  writeFileSync(join(project, 'link.gd'), 'extends Resource\n\n@export var next: Resource\n');
  writeFileSync(
    join(project, 'ring.gd'),
    'extends Resource\n\n@export var label: String = "":\n\tset(value):\n\t\tlabel = value\n\t\tnext = self\n' +
      '@export var next: Resource\n',
  );
  writeFileSync(
    join(project, 'chain.tres'),
    '[gd_resource type="Resource" load_steps=2 format=3]\n\n' +
      '[ext_resource type="Script" path="res://link.gd" id="1_link"]\n\n' +
      '[resource]\nscript = ExtResource("1_link")\n',
  );
  const ringed = await request('resource_edit', {
    op: 'modify',
    resourcePath: 'res://chain.tres',
    properties: { next: { _type: 'Resource', script: 'res://ring.gd', label: 'ring' } },
  });
  assert.ok(parseTextContent(ringed) !== null, textOf(ringed) ?? JSON.stringify(ringed));
  const chain = readFileSync(join(project, 'chain.tres'), 'utf8');
  const ring = /^\[sub_resource type="Resource" id="([^"]+)"\]$/m.exec(chain)?.[1];
  assert.ok(ring, chain);
  assert.equal(chain.split(`next = SubResource("${ring}")`).length, 3, chain);

  return grown;
}

/** Only a file resource with a script that declares a class names one, and an engine enum is written by its class's constant. */
async function declaredClassNamesOnNodesAndResources(
  fixture: DeclaredValuesFixture,
  grown: unknown,
): Promise<{ scenePath: string; nodePath: string; op: string }> {
  const { request, project } = fixture;
  // Only a file resource with a script that declares a class names one. ItemData is below.
  assert.deepEqual(get(grown, 'properties', 'icon'), {
    path: 'res://icon.svg',
    class: 'CompressedTexture2D',
    _type: 'Resource',
  });

  // A refused value on a node whose script declares a class_name says only what was wrong with
  // the value. The check for a script that does not compile compiled a copy of it, and a copy of
  // a script with a class_name hides the global class the original declares, so every such
  // script was said not to compile.
  writeFileSync(
    join(project, 'player.gd'),
    'class_name Player\nextends CharacterBody2D\n\n@export var speed: float = 120.0\n@export var item: Resource\n' +
      '@export var pack: Array[ItemData]\n@export var named: Dictionary[String, ItemData]\n' +
      '@export var mates: Array[Node]\n@export_enum("Day", "Night") var shift: String = "Day"\n' +
      '@export var lives: int = 3:\n\tset(value):\n\t\tlives = clampi(value, 0, 9)\n',
  );
  writeFileSync(
    join(project, 'hero.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://player.gd" id="1_player"]\n\n' +
      '[node name="Hero" type="CharacterBody2D"]\nscript = ExtResource("1_player")\n\n' +
      '[node name="Buddy" type="Node2D" parent="."]\n',
  );
  const classes = await request('project_import', { op: 'refresh_classes' });
  assert.match(
    readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8'),
    /"class": &"Player"/,
    textOf(classes) ?? JSON.stringify(classes),
  );
  const hero = { scenePath: 'res://hero.tscn', nodePath: '.', op: 'set' };
  assert.equal(
    textOf(await request('scene_node', { ...hero, properties: { speed: 'fast' } })),
    'Player.speed is float and the value given is String, which cannot become one. Setting it would save a different value than the one asked for.',
  );
  const fast = await request('scene_node', { ...hero, properties: { speed: 300 } });
  assert.ok(parseTextContent(fast) !== null, textOf(fast) ?? JSON.stringify(fast));
  assert.match(readFileSync(join(project, 'hero.tscn'), 'utf8'), /^speed = 300\.0$/m);

  // An engine enum is written in scripts by its class's constant, which the hint does not give.
  const floating = await request('scene_node', {
    ...hero,
    properties: { motion_mode: 'MOTION_MODE_FLOATING' },
  });
  assert.ok(parseTextContent(floating) !== null, textOf(floating) ?? JSON.stringify(floating));
  assert.match(readFileSync(join(project, 'hero.tscn'), 'utf8'), /^motion_mode = 1$/m);
  const glowing = await request('scene_node', {
    ...hero,
    properties: { material: { _type: 'CanvasItemMaterial', blend_mode: 'BLEND_MODE_ADD' } },
  });
  assert.ok(parseTextContent(glowing) !== null, textOf(glowing) ?? JSON.stringify(glowing));
  assert.match(readFileSync(join(project, 'hero.tscn'), 'utf8'), /^blend_mode = 1$/m);
  // A global enum's constants belong to no class, and VERTICAL_ALIGNMENT_BOTTOM was refused.
  const bottom = await request('scene_node', {
    scenePath: 'res://hero.tscn',
    op: 'add',
    nodeType: 'Label',
    nodeName: 'Words',
    properties: { vertical_alignment: 'VERTICAL_ALIGNMENT_BOTTOM' },
  });
  assert.ok(parseTextContent(bottom) !== null, textOf(bottom) ?? JSON.stringify(bottom));
  assert.match(readFileSync(join(project, 'hero.tscn'), 'utf8'), /^vertical_alignment = 2$/m);
  // In a project that makes untyped declarations errors, as strict games do, the line compiled to
  // read the constant has to pass them too: HORIZONTAL_ALIGNMENT_CENTER was refused there.
  const unstrict = readFileSync(join(project, 'project.godot'), 'utf8');
  writeFileSync(
    join(project, 'project.godot'),
    `${unstrict}\n[debug]\n\ngdscript/warnings/untyped_declaration=2\ngdscript/warnings/inferred_declaration=2\n`,
  );
  const centred = await request('scene_node', {
    scenePath: 'res://hero.tscn',
    op: 'add',
    nodeType: 'Label',
    nodeName: 'Centred',
    properties: { horizontal_alignment: 'HORIZONTAL_ALIGNMENT_CENTER' },
  });
  writeFileSync(join(project, 'project.godot'), unstrict);
  assert.ok(parseTextContent(centred) !== null, textOf(centred) ?? JSON.stringify(centred));
  assert.match(readFileSync(join(project, 'hero.tscn'), 'utf8'), /^horizontal_alignment = 1$/m);
  await request('scene_node', { ...hero, op: 'delete', nodePath: 'Centred' });
  assert.equal(
    textOf(
      await request('scene_node', {
        ...hero,
        nodePath: 'Words',
        properties: { vertical_alignment: 'VERTICAL_ALIGNMENT_BOTOM' },
      }),
    ),
    'Label.vertical_alignment is an enum, and VERTICAL_ALIGNMENT_BOTOM is none of its values: send Top (0), Center (1), Bottom (2), Fill (3) by name or by number.',
  );
  await request('scene_node', { ...hero, op: 'delete', nodePath: 'Words' });
  assert.equal(
    textOf(await request('scene_node', { ...hero, properties: { motion_mode: 'MOTION_MODE_FLYING' } })),
    "Player.motion_mode is an enum, and MOTION_MODE_FLYING is none of its values: send Grounded (0), Floating (1) by name, by number or by the engine's constant, such as MOTION_MODE_GROUNDED. The nearest are MOTION_MODE_FLOATING, MOTION_MODE_GROUNDED.",
  );
  // A file resource says the class its script declares, which its own class, Resource, does not.
  const held = parseTextContent(
    await request('scene_node', { ...hero, properties: { item: 'res://sword.tres' } }),
  );
  assert.deepEqual(get(held, 'properties', 'item'), {
    path: 'res://sword.tres',
    class: 'Resource',
    _type: 'Resource',
    scriptClass: 'ItemData',
  });

  return hero;
}

/** A typed list or map of a script's class, and a list of nodes, on a node of a loaded scene. */
async function declaredTypedListsOnNodesOfALoadedScene(
  fixture: DeclaredValuesFixture,
  hero: { scenePath: string; nodePath: string; op: string },
): Promise<void> {
  const { request, project } = fixture;
  // A typed list or map of a script's class, and a list of nodes, on a node of a loaded scene,
  // which holds an untyped list as empty. Each item may be a path, and a built one may name its
  // script's class as its _type.
  const packed = await request('scene_node', {
    ...hero,
    properties: {
      pack: ['res://sword.tres', { _type: 'ItemData', title: 'Shield' }],
      named: {
        best: 'res://sword.tres',
        spare: { _type: 'Resource', script: 'res://item_data.gd', title: 'Spare' },
      },
      mates: ['Buddy'],
    },
  });
  assert.ok(parseTextContent(packed) !== null, textOf(packed) ?? JSON.stringify(packed));
  const heroListed = readFileSync(join(project, 'hero.tscn'), 'utf8');
  for (const line of [
    /^pack = Array\[ExtResource\("[^"]+"\)\]\(\[ExtResource\("[^"]+"\), SubResource\("[^"]+"\)\]\)$/m,
    /^named = Dictionary\[String, ExtResource\("[^"]+"\)\]\(\{\n"best": ExtResource\("[^"]+"\),\n"spare": SubResource\("[^"]+"\)\n\}\)$/m,
    /^mates = \[NodePath\("Buddy"\)\]$/m,
    /node_paths=PackedStringArray\("mates"\)/,
    /^title = "Shield"$/m,
    /^title = "Spare"$/m,
  ]) {
    assert.match(heroListed, line);
  }
  for (const [properties, refusal] of [
    [{ pack: [{ _type: 'Curve' }] }, 'Player.pack holds ItemData, and item 0 of the list given is Curve.'],
    [
      { pack: ['res://nothing.tres'] },
      "No resource at res://nothing.tres for item 0 of pack. The project's .tres files are res://bare.tres, res://chain.tres, res://default_bus_layout.tres, res://glow.tres, res://note.tres, res://sword.tres.",
    ],
    [{ named: { best: 'sword' } }, 'named["best"] takes a res:// or uid:// path, not sword'],
    [{ mates: ['Nobody'] }, 'item 0 of mates names Nobody, and there is no node at that path from Hero.'],
  ] as const) {
    assert.equal(textOf(await request('scene_node', { ...hero, properties })), refusal);
  }
  assert.equal(
    readFileSync(join(project, 'hero.tscn'), 'utf8'),
    heroListed,
    'and the refusals change nothing',
  );
  const night = parseTextContent(await request('scene_node', { ...hero, properties: { shift: 'Evening' } }));
  assert.deepEqual(get(night, 'outsideDeclared'), {
    shift:
      '"Evening" is none of the names shift lists: Day, Night, which the inspector holds it to. The engine stores it as given.',
  });
  const lived = textOf(await request('scene_node', { ...hero, properties: { lives: 20 } })) ?? '';
  const blocker = `editor_launch opens no editor here yet: the gdharness editor addon is not installed in ${project}.`;
  assert.ok(lived.includes(blocker), lived);
  assert.equal(
    lived.split(blocker)[0],
    "Player.lives was given 20 and holds 9 after it was set: the engine changed or refused the value, so nothing was written. res://player.gd is not a tool script, so its setter ran in the headless engine writing this as it runs in the game. An editor runs none and would have saved the value given. Open the project's editor (editor_launch with hidden: true) and ask again: the write then goes through it, and the editor runs no script that is not a tool.",
  );
}

/** A bus renamed takes its sends and the scenes naming it along, and a send goes only to a bus before it. */
async function declaredBusesRenamedAndResent(fixture: DeclaredValuesFixture): Promise<void> {
  const { request, project } = fixture;
  // A bus renamed takes its sends and the scenes naming it along, and a script naming it in a
  // string is named. A player left on a bus the layout lacks says so instead of reading as Master.
  const settings = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await request('project_settings', args);
  writeFileSync(join(project, 'jukebox.gd'), 'extends Node\n\nconst BUS := "Music"\n');
  // Written by hand on a checkout with Windows line ends, with the bus as a plain string, both of
  // which a scene loads as it would the engine's own spelling.
  writeFileSync(
    join(project, 'crlf.tscn'),
    '[gd_scene format=3]\r\n\r\n[node name="Hand" type="AudioStreamPlayer"]\r\nbus = "Music"\r\n',
  );
  const imported = '[gd_scene format=3]\n\n[node name="Hand" type="AudioStreamPlayer3D"]\nbus = "Music"\n';
  writeFileSync(join(project, 'imported.escn'), imported);
  await settings({ op: 'add_audio_bus', busName: 'Drums', parentBusIndex: 1 });
  const renamed = parseTextContent(
    await settings({ op: 'rename_audio_bus', busName: 'Music', newBusName: 'Score' }),
  );
  assert.deepEqual(get(renamed, 'renamed'), { from: 'Music', to: 'Score' }, JSON.stringify(renamed));
  assert.deepEqual(get(renamed, 'resent'), ['Drums'], JSON.stringify(renamed));
  assert.match(readFileSync(join(project, 'default_bus_layout.tres'), 'utf8'), /^bus\/2\/send = &"Score"$/m);
  assert.deepEqual(
    get(renamed, 'rewritten'),
    [
      { file: 'res://crlf.tscn', lines: [4] },
      { file: 'res://imported.escn', lines: [4] },
      { file: 'res://speaker.tscn', lines: [6] },
    ],
    JSON.stringify(renamed),
  );
  assert.equal(
    readFileSync(join(project, 'imported.escn'), 'utf8'),
    imported.replace('bus = "Music"', 'bus = &"Score"'),
    'an .escn names its bus too',
  );
  assert.equal(
    readFileSync(join(project, 'crlf.tscn'), 'utf8'),
    '[gd_scene format=3]\r\n\r\n[node name="Hand" type="AudioStreamPlayer"]\r\nbus = &"Score"\r\n',
  );
  assert.deepEqual(
    get(renamed, 'namedInScripts'),
    [{ file: 'res://jukebox.gd', line: 3, text: 'const BUS := "Music"' }],
    JSON.stringify(renamed),
  );
  assert.match(readFileSync(join(project, 'speaker.tscn'), 'utf8'), /^bus = &"Score"$/m);
  assert.doesNotMatch(readFileSync(join(project, 'speaker.tscn'), 'utf8'), /&"Music"/);
  assert.match(readFileSync(join(project, 'default_bus_layout.tres'), 'utf8'), /^bus\/1\/name = &"Score"$/m);
  const kept = parseTextContent(
    await request('scene_node', { op: 'get', scenePath: 'res://speaker.tscn', nodePath: 'BusMusic' }),
  );
  assert.equal(get(kept, 'properties', 'bus'), 'Score', JSON.stringify(kept));
  assert.equal(get(kept, 'busNote'), undefined, JSON.stringify(kept));
  for (const [args, said] of [
    [
      { busName: 'Master', newBusName: 'Main' },
      'Master is the bus every other ends in, which the editor keeps under its name.',
    ],
    [{ busName: 'Score', newBusName: 'Master' }, 'A bus named Master already exists, at index 0'],
    [{ busName: 'Musik', newBusName: 'Tunes' }, 'No bus named Musik. The buses are Master, Score, Drums.'],
  ] as const) {
    assert.equal(textOf(await settings({ op: 'rename_audio_bus', ...args })), said, JSON.stringify(args));
  }

  writeFileSync(
    join(project, 'lost.tscn'),
    '[gd_scene format=3]\n\n[node name="Lost" type="AudioStreamPlayer2D"]\nbus = &"Gone"\n',
  );
  const lost = parseTextContent(
    await request('scene_node', { op: 'get', scenePath: 'res://lost.tscn', nodePath: '.' }),
  );
  assert.equal(get(lost, 'properties', 'bus'), 'Gone', JSON.stringify(lost));
  assert.equal(
    get(lost, 'busNote'),
    "Lost names the bus Gone, which the project's bus layout does not have, so it plays on Master. The buses are Master, Score, Drums.",
    JSON.stringify(lost),
  );

  // A send goes only to a bus before it.
  const send = async (busIndex: number, sendTo: string): Promise<JsonRpcMessage> =>
    await settings({ op: 'set_audio_bus_send', busIndex, sendTo });
  for (const [busIndex, sendTo, said] of [
    [
      1,
      'Drums',
      'Score is bus 1 and Drums is bus 2: a bus sends only to one before it, which keeps sound from going round in a loop, so Score can send to Master.',
    ],
    [2, 'Drums', 'Drums cannot send to itself. It can send to Master, Score.'],
    [2, 'Nope', 'No bus named Nope. The buses are Master, Score, Drums.'],
    [0, 'Score', 'Master sends nowhere: it is the bus every other ends in.'],
    [9, 'Master', 'No bus at index 9. The buses are 0 Master, 1 Score, 2 Drums.'],
  ] as const) {
    assert.equal(textOf(await send(busIndex, sendTo)), said, `${busIndex} to ${sendTo}`);
  }
  const sent = parseTextContent(await send(2, 'Master'));
  assert.equal(get(sent, 'bus', 'send'), 'Master', JSON.stringify(sent));
  assert.match(readFileSync(join(project, 'default_bus_layout.tres'), 'utf8'), /^bus\/2\/send = &"Master"$/m);
}

/**
 * A project setting takes a value the way a property write does.
 *
 * Settings were built from the value alone, so a vector written as its fields without a tag was a
 * dictionary to them and refused, while scene_node set took it, and a colour given as its html code
 * was refused by both. A value carrying a field its type has not is refused here too, by name.
 */
export async function testASettingTakesWhatAPropertyTakes(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('setting values regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-setting-values-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-setting-values-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Values"\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const set = async (setting: string, value: unknown): Promise<{ answer: unknown; said: string }> => {
    const response = await server.request(
      'tools/call',
      { name: 'project_settings', arguments: { projectPath: project, op: 'set', setting, value } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    return { answer: parseTextContent(response), said: textOf(response) ?? JSON.stringify(response) };
  };
  const file = (): string => readFileSync(join(project, 'project.godot'), 'utf8');
  try {
    await server.initialize('regression-test');
    const gravity = 'physics/2d/default_gravity_vector';
    const fields = await set(gravity, { x: 0, y: 2 });
    assert.equal(get(fields.answer, 'saved'), true, `a vector written as its fields: ${fields.said}`);
    assert.match(file(), /default_gravity_vector=Vector2\(0, 2\)/, `is saved as one: ${file()}`);
    const deep = await set(gravity, { x: 0, y: 3, z: 1 });
    assert.match(
      deep.said,
      /declared as Vector2, .* cannot become one\. A Vector2 has no field called "z", so the value is not read as one\. A Vector2 is sent as \{"x": \.\.\., "y": \.\.\.\}\./,
      'one carrying a field it has not is refused naming it',
    );
    assert.match(
      file(),
      /default_gravity_vector=Vector2\(0, 2\)/,
      `and the file keeps what it held: ${file()}`,
    );

    const clear = 'rendering/environment/defaults/default_clear_color';
    const coded = await set(clear, '#336699');
    assert.equal(get(coded.answer, 'saved'), true, `a colour given as its html code: ${coded.said}`);
    assert.deepEqual(
      ['r', 'g', 'b', 'a'].map((channel) =>
        Math.round(asNumber(get(coded.answer, 'new_value', channel)) * 255),
      ),
      [0x33, 0x66, 0x99, 255],
      `is that colour: ${coded.said}`,
    );
    const alpha = await set(clear, { r: 1, g: 0, b: 0, alpha: 0.5 });
    assert.ok(
      alpha.said.includes(
        'A Color has no field called "alpha", so the value is not read as one. A Color is sent as {"r": ..., "g": ..., "b": ..., "a": ...} or as its html code, "#ff8000".',
      ),
      `a colour naming its alpha otherwise is told the key it goes under: ${alpha.said}`,
    );
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * A settings write changes the line of the setting it names and no other, and a setting the engine
 * does not declare takes a packed array by its tag.
 *
 * The engine's save leaves out every key at its default, so a project holding
 * `unsafe_call_argument=0` on purpose lost the line to a write of another key. And with no declared
 * type to fit a tagged PackedStringArray to, the tag was written into the file as a dictionary.
 */
/**
 * The server's half of the nearest-file offer words it as the engine's does. A misspelt extension has
 * no file of its own extension to be near, so a file of the same name beside it comes first, unless
 * the refusal is about that file.
 */
export function testAMisspeltExtensionIsOfferedTheFileOfThatName(): void {
  const scripts = ['res://ai/brain.gd', 'res://ai/brawn.gd'];
  const beside = ['res://ai/brain.gd', 'res://ai/brain.tscn', 'res://ai/brawn.gd'];
  assert.equal(
    withNearestFiles('Script file does not exist: res://ai/brain.gdd', 'res://ai/brain.gdd', scripts, beside),
    'Script file does not exist: res://ai/brain.gdd. res://ai/brain.gd, res://ai/brain.tscn have that name with other extensions.',
  );
  assert.equal(
    withNearestFiles('res://ai/brain.tscn is not a script', 'res://ai/brain.gd2', scripts, beside),
    'res://ai/brain.tscn is not a script. res://ai/brain.gd has that name with another extension.',
    'a file the refusal names is not offered back',
  );
  assert.equal(
    withNearestFiles('Script file does not exist: res://ai/brainn.gd', 'res://ai/brainn.gd', scripts, beside),
    'Script file does not exist: res://ai/brainn.gd. The nearest .gd file is res://ai/brain.gd.',
    'with none of that name, the nearest of its extension',
  );
}

/**
 * The names a refusal offers are three of the closest, and every further one that only adds to the
 * word, as the engine's `GdhRead.nearest` keeps them.
 */
export function testTheNearestNamesKeepEveryOneThatOnlyAddsToTheWord(): void {
  const corners = [
    'corner_radius_top_left',
    'corner_radius_top_right',
    'corner_radius_bottom_left',
    'corner_radius_bottom_right',
  ];
  assert.deepEqual(
    nearestNames('corner_radius', corners).toSorted(),
    corners.toSorted(),
    'four names that only add to the word are all offered',
  );
  const unrelated = ['menu_a', 'menu_b', 'menu_c', 'menu_d', 'menu'];
  assert.deepEqual(
    nearestNames('menux', unrelated),
    ['menu', 'menu_a', 'menu_b'],
    'names that do not begin with the word are cut at three',
  );
  assert.deepEqual(
    nearestNames('Corner_Radius', ['CORNER_RADIUS_A', 'zzz']),
    ['CORNER_RADIUS_A'],
    'case is ignored and a name too far off is left out',
  );
  assert.deepEqual(nearestNames('a', ['a', 'ab']), ['a'], 'a one-letter word matches only itself');
  assert.deepEqual(nearestNames('menu', []), [], 'no names offer none');
  // The picks the engine's GdhRead.nearest is held to, so both halves offer the same names.
  const attacks = Array.from({ length: 300 }, (_, at) => `attack_${String(at).padStart(3, '0')}`);
  assert.deepEqual(nearestNames('attack', attacks), attacks.slice(0, 12), 'at most twelve are offered');
  const ties = 'abcdefghijklmnopqrstuvwyz'.split('').map((letter) => `${letter}ab`);
  assert.deepEqual(nearestNames('xab', ties), ['aab', 'bab', 'cab'], 'equally near names keep their order');
  assert.deepEqual(nearestNames('xab', ties.toReversed()), ['zab', 'yab', 'wab'], 'whichever it is');
  assert.equal(
    withNearestFiles(
      'Script file does not exist: res://ui/menu.gd',
      'res://ui/menu.gd',
      ['res://ui/menu_a.gd', 'res://ui/menu_b.gd', 'res://ui/menu_c.gd', 'res://ui/menu_d.gd'],
      [],
    ),
    'Script file does not exist: res://ui/menu.gd. The nearest .gd files are res://ui/menu_a.gd, res://ui/menu_b.gd, res://ui/menu_c.gd, res://ui/menu_d.gd.',
    'a refusal names all four files that add to the word',
  );
}

export async function testASettingsWriteKeepsEveryOtherLine(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('settings lines regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-setting-lines-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-setting-lines-rt-'));
  // The last line is not a default, so the engine keeps the section and leaves out only the others.
  // The [rendering] section holds only a default, so the engine leaves the whole of it out.
  const warning =
    'gdscript/warnings/unsafe_call_argument=0\ngdscript/warnings/unused_variable=1\n' +
    'gdscript/warnings/untyped_declaration=1\n';
  const filter = 'textures/canvas_textures/default_texture_filter=1\n';
  // The engine writes a dictionary with its keys sorted, and gdUnit4 runs session hooks in the order
  // listed, so these two are listed the other way round.
  const hooks =
    'hooks/session_hooks={\n"res://tests/headless_hook.gd": true,\n"res://addons/kit/warm_hook.gd": true\n}\n';
  // What an override file lays over the project is what the engine holds and saves. A game keeps a
  // player's window there, in user://. One under res:// is laid over the same way and stays in the
  // fixture's directory.
  const override = 'config/project_settings_override="res://player.cfg"\n';
  writeFileSync(join(project, 'player.cfg'), '[display]\n\nwindow/size/mode=3\n');
  writeFileSync(
    join(project, 'project.godot'),
    `config_version=5\n\n[application]\n\nconfig/name="Lines"\n${override}\n` +
      `[debug]\n\n${warning}\n[gdunit4]\n\n${hooks}\n[rendering]\n\n${filter}`,
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const settings = async (args: Record<string, unknown>): Promise<{ answer: unknown; said: string }> => {
    const response = await server.request(
      'tools/call',
      { name: 'project_settings', arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    return { answer: parseTextContent(response), said: textOf(response) ?? JSON.stringify(response) };
  };
  const file = (): string => readFileSync(join(project, 'project.godot'), 'utf8');
  try {
    await server.initialize('regression-test');
    const other = await settings({ op: 'set', setting: 'application/config/description', value: 'kept' });
    assert.equal(get(other.answer, 'saved'), true, `another setting is written: ${other.said}`);
    assert.match(file(), /config\/description="kept"/, `and is in the file: ${file()}`);
    assert.ok(
      file().includes(`[debug]\n\n${warning}`),
      `a line holding a default stays where it was: ${file()}`,
    );
    assert.ok(
      file().includes(`[rendering]\n\n${filter}`),
      `and so does a section holding only one: ${file()}`,
    );
    assert.ok(
      file().includes(`[gdunit4]\n\n${hooks}`),
      `a dictionary keeps its keys in the order the file had them: ${file()}`,
    );
    assert.ok(
      !file().includes('window/size/mode') && !file().includes('[display]'),
      `and what the override file laid over the project stays out of it: ${file()}`,
    );

    const tagged = await settings({
      op: 'set',
      setting: 'gdharness/tests/not_searched',
      value: { _type: 'PackedStringArray', value: ['res://test/bench/'] },
    });
    assert.equal(get(tagged.answer, 'saved'), true, `a tagged packed array is written: ${tagged.said}`);
    assert.match(
      file(),
      /\[gdharness\]\n\ntests\/not_searched=PackedStringArray\("res:\/\/test\/bench\/"\)\n/,
      `as that packed array: ${file()}`,
    );

    // A setting the file does not hold yet, as one it holds has a type to be refused by.
    const before = file();
    const unfit = await settings({
      op: 'set',
      setting: 'gdharness/fresh_list',
      value: { _type: 'PackedStringArray', value: ['res://a/', 7] },
    });
    assert.ok(
      unfit.said.includes(
        'The value for gdharness/fresh_list is tagged "PackedStringArray" and could not be read as one, so nothing was written. One is written as {"_type": "PackedStringArray", "value": [...]}.',
      ),
      `a tag whose list does not fit is refused: ${unfit.said}`,
    );
    const callable = await settings({ op: 'set', setting: 'gdharness/probe', value: { _type: 'Callable' } });
    assert.ok(
      callable.said.includes('A setting cannot hold a Callable written as a tag.'),
      `as is a tag no value can be built from: ${callable.said}`,
    );
    assert.equal(file(), before, 'and neither touches the file');

    // The file holds the default, so the setting is not new to it, whatever its value.
    const warned = 'debug/gdscript/warnings/unsafe_call_argument';
    const raised = await settings({ op: 'set', setting: warned, value: 1 });
    assert.equal(get(raised.answer, 'was_new'), false, `a setting the file holds is not new: ${raised.said}`);
    assert.ok(
      file().includes('[debug]\n\ngdscript/warnings/unsafe_call_argument=1\n'),
      `and its line changes in place: ${file()}`,
    );
    const lowered = await settings({ op: 'set', setting: warned, value: 0 });
    assert.equal(get(lowered.answer, 'saved'), true, `set back to its default: ${lowered.said}`);
    const unset = await settings({ op: 'unset', setting: warned });
    assert.equal(
      get(unset.answer, 'removed'),
      false,
      `which the engine leaves out of the file, so unset finds no line: ${unset.said}`,
    );
    assert.ok(!file().includes('unsafe_call_argument'), `the line went with the write: ${file()}`);
    const kept = await settings({ op: 'unset', setting: 'debug/gdscript/warnings/unused_variable' });
    assert.equal(get(kept.answer, 'removed'), true, `a line holding a default can be unset: ${kept.said}`);
    assert.ok(!file().includes('unused_variable'), `which takes it out: ${file()}`);
    assert.ok(file().includes(`[rendering]\n\n${filter}`), `and leaves the other: ${file()}`);
    const misspelt = await settings({ op: 'unset', setting: 'debug/gdscript/warnings/unused_variabel' });
    assert.equal(
      get(misspelt.answer, 'note'),
      'project.godot does not set debug/gdscript/warnings/unused_variabel, so there was nothing to take out. Nor does the engine declare it. The nearest settings are debug/gdscript/warnings/unused_variable, debug/gdscript/warnings/unused_private_class_variable, debug/gdscript/warnings/unassigned_variable.',
      `a misspelt unset is offered the name it likely meant: ${misspelt.said}`,
    );
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}
