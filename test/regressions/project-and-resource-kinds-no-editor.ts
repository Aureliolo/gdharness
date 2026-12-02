import assert from 'node:assert/strict';
import {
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
import { asArray, asNumber, asString, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { pixelPng, solidPng } from '../support/png.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * What a project's settings name, and what its layers are called, with no editor. A CSV of
 * translations and a GLSL shader were refused a reimport as files no importer built into the
 * engine takes, though the engine's own import pass imports both. A .blend file was given the same
 * reason, when the engine imports it through Blender and, with no Blender set, stops its whole pass
 * at it and exits 0. A setting naming a file that does not exist was written without a word, and
 * validation passed the project while the engine complained of the file on every boot. A layer mask
 * read as a bare number, and one given a layer past 32 was refused with only "holds 0".
 */
export async function testAProjectsFilesAndLayersAreNamedWithNoEditor(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('project files and layers regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-named-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-named-rt-'));
  writeTree(project, {
    // A comment naming a file is no setting naming it. Godot drops comments when it saves, so this
    // holds only until the first write.
    'project.godot':
      '; Engine configuration file.\n; The icon was "res://old_icon.png".\nconfig_version=5\n\n[application]\n\nconfig/name="Named"\nrun/main_scene="res://main.tscn"\n',
    'main.tscn':
      '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n\n[node name="Hero" type="CharacterBody2D" parent="."]\n',
    'text/strings.csv': 'keys,en,de\nGREETING,Hello,Hallo\n',
    'shaders/blur.glsl': '#[compute]\n#version 450\nlayout(local_size_x = 1) in;\nvoid main() {}\n',
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const setting = async (name: string, value: unknown): Promise<JsonRpcMessage> =>
    await call('project_settings', { op: 'set', setting: name, value });
  const references = async (): Promise<string[]> => {
    const read = await call('project_info', { include: ['validation'] });
    const issues = asArray(get(parseTextContent(read), 'validation', 'issues'), 'validation issues');
    return issues
      .filter((issue) => get(issue, 'check') === 'references')
      .map((issue) => asString(get(issue, 'message'), 'a validation issue message'));
  };
  const statusOf = async (path: string): Promise<unknown> =>
    get(parseTextContent(await call('project_import', { op: 'status', resourcePath: path })), 'resources', 0);
  try {
    await server.initialize('regression-test');
    assert.deepEqual(await references(), [], 'nothing missing before a setting names anything');

    // A folder is something a setting can name, and it is there.
    const folder = await setting('editor/script/templates_search_path', 'res://shaders');
    assert.equal(get(parseTextContent(folder), 'saved'), true, textOf(folder) ?? '');
    assert.equal(get(parseTextContent(folder), 'missing_files'), undefined, textOf(folder) ?? '');

    const translations = await setting('internationalization/locale/translations', [
      'res://text/strings.en.translation',
      'res://text/strings.de.translation',
    ]);
    assert.deepEqual(
      get(parseTextContent(translations), 'missing_files'),
      ['res://text/strings.en.translation', 'res://text/strings.de.translation'],
      textOf(translations) ?? '',
    );
    assert.equal(
      get(parseTextContent(translations), 'note'),
      'res://text/strings.en.translation, res://text/strings.de.translation do not exist, and the engine reports them on every boot until they do. project_import reimport makes the translation files from res://text/strings.csv.',
    );
    // A .tres translation is one the engine cannot load as the game starts, so the setting says
    // so, and points at .res rather than at making the .tres it names.
    const texts = await setting('internationalization/locale/translations', ['res://text/strings.de.tres']);
    assert.equal(
      get(parseTextContent(texts), 'note'),
      'res://text/strings.de.tres does not exist, and the engine reports it on every boot until it does. The engine cannot load res://text/strings.de.tres as the game starts: it reports "No loader found" for a .tres translation, and the game shows its keys. The same translation saved as .res loads, as does one imported from a .csv or .po. resource_edit create writes a Translation to a .res path.',
      textOf(texts) ?? '',
    );
    const checked = await call('project_info', { include: ['validation', 'health'] });
    const issues = asArray(get(parseTextContent(checked), 'validation', 'issues'), 'validation issues');
    assert.deepEqual(
      issues.filter((issue) => get(issue, 'check') === 'translations').map((issue) => get(issue, 'message')),
      [
        'The engine cannot load res://text/strings.de.tres as the game starts: it reports "No loader found" for a .tres translation, and the game shows its keys. The same translation saved as .res loads, as does one imported from a .csv or .po',
      ],
      textOf(checked) ?? '',
    );
    assert.match(
      textOf(checked) ?? '',
      /"details": \[[^\]]*No loader found/,
      'and health counts it under its configuration',
    );
    await setting('internationalization/locale/translations', [
      'res://text/strings.en.translation',
      'res://text/strings.de.translation',
    ]);
    const ghost = await setting('autoload/Ghost', '*res://ghost.gd');
    assert.equal(
      get(parseTextContent(ghost), 'note'),
      'res://ghost.gd does not exist, and the engine reports it on every boot until it does.',
      textOf(ghost) ?? '',
    );
    // The main scene has a check of its own, which names it once.
    await setting('application/run/main_scene', 'res://gone.tscn');
    assert.deepEqual(await references(), [
      'res://ghost.gd does not exist, and res://project.godot refers to it',
      'res://text/strings.de.translation does not exist, and res://project.godot refers to it',
      'res://text/strings.en.translation does not exist, and res://project.godot refers to it',
    ]);
    await call('project_settings', { op: 'unset', setting: 'autoload/Ghost' });
    await setting('application/run/main_scene', 'res://main.tscn');

    const fixture: ProjectFilesFixture = { call, setting, references, statusOf, project };
    await settingsThatNameFilesNotYetThere(fixture);
    await aBlendFileStopsTheImportPassUntilItIsLeftOut(fixture);
    await layerMasksReadWithTheProjectsLayerNames(fixture);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/** What the project files and layers case shares once the engine is up. */
interface ProjectFilesFixture {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  setting: (name: string, value: unknown) => Promise<JsonRpcMessage>;
  references: () => Promise<string[]>;
  statusOf: (path: string) => Promise<unknown>;
  project: string;
}

/** Settings that name files not there yet, the import that makes the translations, and the one that reads them. */
async function settingsThatNameFilesNotYetThere(fixture: ProjectFilesFixture): Promise<void> {
  const { call, setting, references, statusOf, project } = fixture;
  // A setting the engine never loads at boot names a missing file without a boot report claimed:
  // one only a tool reads, and the icon, which a headless boot leaves unread.
  for (const [name, value, path] of [
    ['gdharness/tests/not_searched', ['res://tests/nightly'], 'res://tests/nightly'],
    ['application/config/icon', 'res://gone_icon.png', 'res://gone_icon.png'],
  ] as const) {
    const unread = await setting(name, value);
    assert.deepEqual(get(parseTextContent(unread), 'missing_files'), [path], textOf(unread) ?? '');
    assert.equal(get(parseTextContent(unread), 'note'), `${path} does not exist.`, textOf(unread) ?? '');
    await call('project_settings', { op: 'unset', setting: name });
  }
  // A resource file not there yet is one resource_edit writes.
  const layout = await setting('audio/buses/default_bus_layout', 'res://buses.tres');
  assert.equal(
    get(parseTextContent(layout), 'note'),
    'res://buses.tres does not exist. resource_edit create makes res://buses.tres.',
    textOf(layout) ?? '',
  );
  await call('project_settings', { op: 'unset', setting: 'audio/buses/default_bus_layout' });

  assert.equal(get(await statusOf('res://text/strings.csv'), 'status'), 'needs_reimport');
  const imported = await call('project_import', { op: 'reimport' });
  assert.deepEqual(
    get(parseTextContent(imported), 'reimported'),
    ['res://shaders/blur.glsl', 'res://text/strings.csv'],
    textOf(imported) ?? '',
  );
  assert.ok(existsSync(join(project, 'text', 'strings.de.translation')), 'the import made the translations');
  assert.deepEqual(await references(), [], 'and once they are made nothing is missing');
  // An imported translation keeps a hash of each key, so a read listed no messages and named no
  // file that holds them.
  const translated = parseTextContent(
    await call('resource_edit', { op: 'read', resourcePath: 'res://text/strings.de.translation' }),
  );
  assert.equal(
    get(translated, 'messagesNote'),
    'An OptimizedTranslation keeps a hash of each key rather than the key, so it lists no messages. res://text/strings.csv, which it was imported from, holds them.',
    JSON.stringify(translated),
  );
}

/** A .blend file with no Blender set stops the import pass, and the setting that leaves it out lets it through. */
async function aBlendFileStopsTheImportPassUntilItIsLeftOut(fixture: ProjectFilesFixture): Promise<void> {
  const { call, setting, statusOf, project } = fixture;
  // One .blend with no Blender set and the engine imports nothing at all, the CSV beside it too.
  rmSync(join(project, 'text', 'strings.csv.import'));
  writeFileSync(join(project, 'model.blend'), 'not really a blend\n');
  assert.equal(
    get(await statusOf('res://model.blend'), 'reason'),
    'the engine imports .blend files through Blender, which it finds through the editor setting filesystem/import/blender/blender_path. An editor with it set imports them on its scan. An import pass with it unset stops at the first one and imports nothing, and setting filesystem/import/blender/enabled to false has the engine leave them unimported',
  );
  const stopped = await call('project_import', { op: 'reimport' });
  assert.ok(
    (textOf(stopped) ?? '').includes(
      'the import pass stopped at a .blend file and imported nothing: the engine imports .blend files through Blender, which the editor setting filesystem/import/blender/blender_path names, and here it names none. Set it in an editor, or set the project setting filesystem/import/blender/enabled to false with project_settings set, which has the engine leave .blend files unimported.',
    ),
    textOf(stopped) ?? '',
  );
  assert.ok(!existsSync(join(project, 'text', 'strings.csv.import')), 'and nothing was imported');
  await setting('filesystem/import/blender/enabled', false);
  const past = await call('project_import', { op: 'reimport' });
  assert.deepEqual(get(parseTextContent(past), 'reimported'), ['res://text/strings.csv'], textOf(past) ?? '');
  assert.equal(
    get(await statusOf('res://model.blend'), 'reason'),
    'the project sets filesystem/import/blender/enabled to false, so the engine leaves them unimported',
  );
}

/** A layer mask read with the names the project gives its layers, and one given a layer past 32. */
async function layerMasksReadWithTheProjectsLayerNames(fixture: ProjectFilesFixture): Promise<void> {
  const { call, setting, project } = fixture;
  await setting('layer_names/2d_physics/layer_1', 'World');
  await setting('layer_names/2d_physics/layer_2', 'Player');
  const node = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await call('scene_node', { scenePath: 'res://main.tscn', nodePath: 'Hero', ...args });
  await node({ op: 'set', properties: { collision_layer: 2, collision_mask: 5 } });
  const read = await node({ op: 'get' });
  assert.deepEqual(
    get(parseTextContent(read), 'layers'),
    {
      collision_layer: [{ layer: 2, name: 'Player' }],
      collision_mask: [{ layer: 1, name: 'World' }, { layer: 3 }],
    },
    textOf(read) ?? '',
  );
  const before = readFileSync(join(project, 'main.tscn'), 'utf8');
  const past32 = await node({ op: 'set', properties: { collision_layer: 2 ** 32 } });
  assert.equal(
    textOf(past32),
    'CharacterBody2D.collision_layer was given 4294967296 and holds 0 after it was set: it is a mask of the 2d_physics layers, one bit each from layer 1 (1) to layer 32 (2147483648), so it takes 0 to 4294967295 and the engine keeps only those bits. Nothing was written.',
  );
  assert.equal(readFileSync(join(project, 'main.tscn'), 'utf8'), before, 'and the scene is as it was');
}

/**
 * A 3D level read back as it was written, with no editor. The faults this holds:
 * - a light turned 45 degrees down read back as its transform alone
 * - a joint given a node that is not there was saved without a word
 * - a resource built into the scene, given to resource_edit modify, was offered remedies for a
 *   path outside the project
 * - a bake read from meshes passed on the engine's warning unexplained.
 */
export async function testA3DLevelIsReadAsItIsWritten(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('3D level regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-level-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-level-rt-'));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Level"\n',
    'arena.tscn': [
      '[gd_scene format=3]\n',
      '[sub_resource type="StandardMaterial3D" id="StandardMaterial3D_g"]\nalbedo_color = Color(0.2, 0.5, 0.3, 1)\n',
      '[sub_resource type="PlaneMesh" id="PlaneMesh_p"]\nmaterial = SubResource("StandardMaterial3D_g")\nsize = Vector2(10, 10)\n',
      '[sub_resource type="NavigationMesh" id="NavigationMesh_s"]\ngeometry_parsed_geometry_type = 1\n',
      '[sub_resource type="BoxShape3D" id="BoxShape3D_b"]\nsize = Vector3(10, 0.2, 10)\n',
      // Read from a group: with its children, and the group's own nodes alone.
      '[sub_resource type="NavigationMesh" id="NavigationMesh_w"]\ngeometry_source_geometry_mode = 1\ngeometry_source_group_name = &"floors"\n',
      '[sub_resource type="NavigationMesh" id="NavigationMesh_e"]\ngeometry_source_geometry_mode = 2\ngeometry_source_group_name = &"floors"\n',
      '[node name="Arena" type="Node3D"]\n',
      '[node name="Sun" type="DirectionalLight3D" parent="."]\n',
      // Its first column leans into its second, which no rotation and scale make.
      '[node name="Leaning" type="Node3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0.5, 1, 0, 0, 0, 1, 0, 0, 0)\n',
      '[node name="Crate" type="RigidBody3D" parent="."]\n',
      '[node name="Post" type="StaticBody3D" parent="."]\n',
      '[node name="Hinge" type="HingeJoint3D" parent="."]\n',
      '[node name="Paths" type="NavigationRegion3D" parent="."]\n',
      '[node name="Ground" type="MeshInstance3D" parent="Paths"]\nmesh = SubResource("PlaneMesh_p")\n',
      '[node name="Solid" type="NavigationRegion3D" parent="."]\nnavigation_mesh = SubResource("NavigationMesh_s")\n',
      '[node name="Slab" type="StaticBody3D" parent="Solid"]\n',
      '[node name="Shape" type="CollisionShape3D" parent="Solid/Slab"]\nshape = SubResource("BoxShape3D_b")\n',
      // Drawn, and not read: this region reads shapes alone.
      '[node name="Look" type="MeshInstance3D" parent="Solid/Slab"]\nmesh = SubResource("PlaneMesh_p")\n',
      '[node name="Floors" type="Node3D" parent="." groups=["floors"]]\n',
      '[node name="Tile" type="MeshInstance3D" parent="Floors"]\nmesh = SubResource("PlaneMesh_p")\n',
      '[node name="Widely" type="NavigationRegion3D" parent="."]\nnavigation_mesh = SubResource("NavigationMesh_w")\n',
      '[node name="Exactly" type="NavigationRegion3D" parent="."]\nnavigation_mesh = SubResource("NavigationMesh_e")\n',
    ].join('\n'),
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const node = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await call('scene_node', { scenePath: 'arena.tscn', ...args });
  try {
    await server.initialize('regression-test');

    await node({ op: 'set', nodePath: 'Sun', properties: { rotation_degrees: { x: -45, y: 0, z: 0 } } });
    const sun = parseTextContent(await node({ op: 'get', nodePath: 'Sun' }));
    const placed = get(sun, 'placement');
    assert.ok(placed !== undefined, JSON.stringify(sun));
    assert.ok(Math.abs(asNumber(get(placed, 'rotation_degrees', 'x')) + 45) < 1e-3, JSON.stringify(placed));
    assert.deepEqual(get(placed, 'scale'), { x: 1, y: 1, z: 1, _type: 'Vector3' }, JSON.stringify(placed));
    // A half turn is stored as a basis, which reads back as -pi for pi, so each is the same turn.
    const halfTurns: [string, Record<string, unknown>][] = [
      ['HalfTurn', { 'rotation:y': Math.PI }],
      ['OtherHalfTurn', { 'rotation:y': -Math.PI }],
      ['HalfTurnInDegrees', { 'rotation_degrees:y': 180 }],
    ];
    for (const [nodeName, properties] of halfTurns) {
      const added = (await node({ op: 'add', parentNodePath: '.', nodeType: 'Node3D', nodeName, properties }))
        .result;
      assert.notEqual(get(added, 'isError'), true, `${nodeName} is added: ${JSON.stringify(added)}`);
      const turned = get(parseTextContent(await node({ op: 'get', nodePath: nodeName })), 'placement');
      assert.ok(
        Math.abs(Math.abs(asNumber(get(turned, 'rotation_degrees', 'y'))) - 180) < 1e-3,
        JSON.stringify(turned),
      );
    }
    const turnedBack = (
      await node({ op: 'set', nodePath: 'HalfTurn', properties: { 'rotation:y': -Math.PI } })
    ).result;
    assert.notEqual(
      get(turnedBack, 'isError'),
      true,
      `a half turn set the other way is written: ${JSON.stringify(turnedBack)}`,
    );
    const leaning = parseTextContent(await node({ op: 'get', nodePath: 'Leaning' }));
    assert.ok(get(leaning, 'properties', 'transform') !== undefined, JSON.stringify(leaning));
    assert.equal(
      get(leaning, 'placement'),
      undefined,
      `a sheared node is left to its transform: ${JSON.stringify(leaning)}`,
    );

    const joined = parseTextContent(
      await node({ op: 'set', nodePath: 'Hinge', properties: { node_a: '../Crate', node_b: '../Nothing' } }),
    );
    assert.deepEqual(
      get(joined, 'namesNoNode'),
      {
        node_b:
          '../Nothing names no node from Hinge. It is written, as the editor writes one, since that node may be added next. Until it is, node_b finds nothing.',
      },
      JSON.stringify(joined),
    );
    assert.match(readFileSync(join(project, 'arena.tscn'), 'utf8'), /node_b = NodePath\("\.\.\/Nothing"\)/);

    const built = textOf(
      await call('resource_edit', {
        op: 'modify',
        resourcePath: 'res://arena.tscn::StandardMaterial3D_g',
        properties: { roughness: 0.8 },
      }),
    );
    assert.equal(
      built,
      'Path \'res://arena.tscn::StandardMaterial3D_g\' names the resource StandardMaterial3D_g kept inside res://arena.tscn, not a file. resource_edit read reads one by that path, and this argument takes a file.Next:\n- Write it through the node holding it, with scene_node set on res://arena.tscn and a path through the property, such as "mesh/material/albedo_color". scene_node get names the property that holds it',
    );
    const through = parseTextContent(
      await node({ op: 'set', nodePath: 'Paths/Ground', properties: { 'mesh/material/roughness': 0.8 } }),
    );
    // Held in 32 bits, which a plain float's answer does not shorten.
    assert.equal(
      get(through, 'properties', 'mesh/material/roughness'),
      Math.fround(0.8),
      JSON.stringify(through),
    );

    const meshes = parseTextContent(await node({ op: 'bake_navigation', nodePath: 'Paths' }));
    assert.ok(asNumber(get(meshes, 'polygons')) > 0, JSON.stringify(meshes));
    assert.match(
      String(get(meshes, 'meshesNote')),
      /^The engine's warning that it had to parse RenderingServer meshes/,
    );
    const colliders = parseTextContent(await node({ op: 'bake_navigation', nodePath: 'Solid' }));
    assert.ok(asNumber(get(colliders, 'polygons')) > 0, JSON.stringify(colliders));
    assert.equal(
      get(colliders, 'meshesNote'),
      undefined,
      `a bake read from shapes reads no mesh: ${JSON.stringify(colliders)}`,
    );
    // The group's node holds no mesh itself, its child does.
    const widely = parseTextContent(await node({ op: 'bake_navigation', nodePath: 'Widely' }));
    assert.ok(asNumber(get(widely, 'polygons')) > 0, JSON.stringify(widely));
    assert.match(String(get(widely, 'meshesNote')), /^The engine's warning/, JSON.stringify(widely));
    const exactly = parseTextContent(await node({ op: 'bake_navigation', nodePath: 'Exactly' }));
    assert.equal(get(exactly, 'polygons'), 0, JSON.stringify(exactly));
    assert.equal(
      get(exactly, 'meshesNote'),
      undefined,
      `only the group's own node is read: ${JSON.stringify(exactly)}`,
    );
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/**
 * A navigation region baked with no editor, and the points it is given read as numbers, through
 * the server and a real engine. The faults this holds:
 * - a point whose field held a word was written as 0, in a vector and in a list of them
 * - the outlines of a NavigationPolygon, a list holding lists, were refused whatever they held
 * - a property of a NavigationAgent2D set on the body it serves was answered with the nearest
 *   physics layer
 * - a region could be baked only by the editor's Bake button.
 */
export async function testANavigationRegionIsBakedWithNoEditor(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('navigation bake regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-bake-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-bake-rt-'));
  const square = (side: number): string =>
    `PackedVector2Array(0, 0, ${side}, 0, ${side}, ${side}, 0, ${side})`;
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Baked"\n',
    // Run, it leaves a file behind. A bake puts the scene in the tree, which would run it.
    'marker.gd':
      'extends Node2D\n\n\nfunc _ready() -> void:\n\tFileAccess.open("res://ran.txt", FileAccess.WRITE).store_string("ran")\n',
    'region.gd': 'extends NavigationRegion2D\n',
    'walled.tscn': [
      '[gd_scene format=3]\n',
      '[ext_resource type="Script" path="res://marker.gd" id="1_m"]\n',
      // A region with a script that is not a tool: what a headless write puts back unless the bake
      // says it changed it.
      '[ext_resource type="Script" path="res://region.gd" id="2_r"]\n',
      `[sub_resource type="NavigationPolygon" id="NavigationPolygon_a"]\noutlines = Array[PackedVector2Array]([${square(512)}])\n`,
      '[sub_resource type="RectangleShape2D" id="RectangleShape2D_b"]\nsize = Vector2(64, 64)\n',
      // An obstacle wider than the outline leaves nothing to walk.
      `[sub_resource type="NavigationPolygon" id="NavigationPolygon_c"]\noutlines = Array[PackedVector2Array]([${square(100)}])\n`,
      '[sub_resource type="RectangleShape2D" id="RectangleShape2D_d"]\nsize = Vector2(400, 400)\n',
      '[node name="Level" type="Node2D"]\nscript = ExtResource("1_m")\n',
      '[node name="Region" type="NavigationRegion2D" parent="."]\nscript = ExtResource("2_r")\nnavigation_polygon = SubResource("NavigationPolygon_a")\n',
      '[node name="Wall" type="StaticBody2D" parent="Region"]\nposition = Vector2(256, 256)\n',
      '[node name="Shape" type="CollisionShape2D" parent="Region/Wall"]\nshape = SubResource("RectangleShape2D_b")\n',
      '[node name="Covered" type="NavigationRegion2D" parent="."]\nnavigation_polygon = SubResource("NavigationPolygon_c")\n',
      '[node name="Slab" type="StaticBody2D" parent="Covered"]\nposition = Vector2(50, 50)\n',
      '[node name="Shape" type="CollisionShape2D" parent="Covered/Slab"]\nshape = SubResource("RectangleShape2D_d")\n',
      '[node name="Bare" type="NavigationRegion2D" parent="."]\n',
      '[node name="Blank" type="NavigationRegion2D" parent="."]\nscript = ExtResource("2_r")\n',
      '[node name="Sparks" type="GPUParticles2D" parent="."]\n',
      '[node name="Slider" type="HSlider" parent="."]\n',
      '[node name="Walker" type="CharacterBody2D" parent="."]\n',
      '[node name="Agent" type="NavigationAgent2D" parent="Walker"]\n',
      '[node name="Pair" type="CharacterBody2D" parent="."]\n',
      '[node name="Agent" type="NavigationAgent2D" parent="Pair"]\n',
      '[node name="Link" type="NavigationLink2D" parent="Pair"]\n',
      // Beside the regions rather than under one, so no bake here reads it.
      '[node name="Crate" type="StaticBody2D" parent="."]\n',
    ].join('\n'),
    // Its obstacles come from a group, and one is outside the region.
    'outline.tres': `[gd_resource type="NavigationPolygon" format=3]\n\n[resource]\noutlines = Array[PackedVector2Array]([${square(300)}])\nsource_geometry_mode = 1\nsource_geometry_group_name = &"walls"\n`,
    'grouped.tscn': [
      '[gd_scene format=3]\n',
      '[ext_resource type="NavigationPolygon" path="res://outline.tres" id="1_p"]\n',
      '[sub_resource type="CircleShape2D" id="CircleShape2D_c"]\nradius = 30.0\n',
      '[node name="Level" type="Node2D"]\n',
      '[node name="Region" type="NavigationRegion2D" parent="."]\nnavigation_polygon = ExtResource("1_p")\n',
      '[node name="Pillar" type="StaticBody2D" parent="." groups=["walls"]]\nposition = Vector2(150, 150)\n',
      '[node name="Shape" type="CollisionShape2D" parent="Pillar"]\nshape = SubResource("CircleShape2D_c")\n',
    ].join('\n'),
    'room.tscn': [
      '[gd_scene format=3]\n',
      '[sub_resource type="NavigationMesh" id="NavigationMesh_a"]\n',
      '[sub_resource type="PlaneMesh" id="PlaneMesh_b"]\nsize = Vector2(10, 10)\n',
      '[sub_resource type="PlaneMesh" id="PlaneMesh_c"]\nsize = Vector2(0.2, 0.2)\n',
      '[node name="Room" type="Node3D"]\n',
      '[node name="Region" type="NavigationRegion3D" parent="."]\nnavigation_mesh = SubResource("NavigationMesh_a")\n',
      '[node name="Floor" type="MeshInstance3D" parent="Region"]\nmesh = SubResource("PlaneMesh_b")\n',
      '[node name="Ledge" type="NavigationRegion3D" parent="."]\n',
      '[node name="Step" type="MeshInstance3D" parent="Ledge"]\nmesh = SubResource("PlaneMesh_c")\n',
      '[node name="Empty" type="NavigationRegion3D" parent="."]\n',
    ].join('\n'),
    // The region and its polygon come from the scene this one inherits.
    'inherits.tscn': [
      '[gd_scene format=3]\n',
      '[ext_resource type="PackedScene" path="res://walled.tscn" id="1_w"]\n',
      '[node name="Level" instance=ExtResource("1_w")]\n',
    ].join('\n'),
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const node = async (scenePath: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'scene_node', arguments: { projectPath: project, scenePath, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const set = async (nodePath: string, properties: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await node('walled.tscn', { op: 'set', nodePath, properties });
  const bake = async (scenePath: string, nodePath: string): Promise<JsonRpcMessage> =>
    await node(scenePath, { op: 'bake_navigation', nodePath });
  // The polygons a resource's text holds, counted as the file has them.
  const polygonsIn = (saved: string, after: string): number => {
    const from = saved.slice(saved.indexOf(after));
    const line = /^polygons = (.*)$/m.exec(from)?.[1] ?? '';
    return line.split('PackedInt32Array(').length - 1;
  };
  const vector = 'A Vector2 is sent as {"x": ..., "y": ...}.';
  const differs = 'Setting it would save a different value than the one asked for.';
  try {
    await server.initialize('regression-test');

    const before = readFileSync(join(project, 'walled.tscn'), 'utf8');
    assert.equal(
      textOf(await set('Walker', { position: { x: 0, y: 'far' } })),
      `CharacterBody2D.position is Vector2 and the value given is Dictionary, which cannot become one. Its y is "far", which is no number. ${vector} ${differs}`,
    );
    assert.equal(
      textOf(await set('Walker', { position: ['a', 'b'] })),
      `CharacterBody2D.position is Vector2 and the value given is Array, which cannot become one. Read by its places, each item is a number. ${vector} ${differs}`,
    );
    assert.equal(
      textOf(await set('Region', { 'navigation_polygon/vertices': [{ x: 0, y: 'far' }] })),
      `NavigationPolygon.vertices is PackedVector2Array and item 0 of the list given is Dictionary, not Vector2. Its y is "far", which is no number. ${vector} ${differs}`,
    );
    assert.equal(
      textOf(
        await set('Region', {
          'navigation_polygon/outlines': [
            [
              [0, 0],
              ['a', 0],
              [3, 4],
            ],
          ],
        }),
      ),
      `NavigationPolygon.outlines holds lists of Vector2, and item 1 of list 0 given is Array, not Vector2. Read by its places, each item is a number. ${vector} ${differs}`,
    );
    assert.equal(
      textOf(await set('Region', { 'navigation_polygon/outlines': [[{ x: 0, y: 'far' }, [1, 2], [3, 4]]] })),
      `NavigationPolygon.outlines holds lists of Vector2, and item 0 of list 0 given is Dictionary, not Vector2. Its y is "far", which is no number. ${vector} ${differs}`,
    );
    assert.equal(
      textOf(await set('Walker', { navigation_layers: 3 })),
      'CharacterBody2D has no property navigation_layers. The nearest it has is collision_layer. The node at Walker/Agent (a NavigationAgent2D) has it.',
    );
    assert.equal(
      textOf(await set('Pair', { navigation_layers: 3 })),
      'CharacterBody2D has no property navigation_layers. The nearest it has is collision_layer. The nodes at Pair/Agent (a NavigationAgent2D) and Pair/Link (a NavigationLink2D) have it.',
    );
    // The engine refuses the value and says so, once: written again to a node as the first write
    // left it, it was refused again and said so twice.
    const none = textOf(await set('Sparks', { amount: 0 })) ?? '';
    assert.ok(
      none.startsWith(
        'GPUParticles2D.amount was given 0 and holds 8 after it was set: the engine changed or refused the value, so nothing was written.',
      ),
      none,
    );
    assert.equal(none.split('Amount of particles cannot be smaller than 1.').length - 1, 1, none);
    assert.equal(readFileSync(join(project, 'walled.tscn'), 'utf8'), before, 'nothing refused was written');
    // A value its range held down is written again once the range that follows it is wider.
    const slid = await set('Slider', { value: 150, max_value: 200 });
    assert.equal(get(parseTextContent(slid), 'properties', 'value'), 150, textOf(slid) ?? '');

    const fixture: NavigationBakeFixture = { set, bake, polygonsIn, project };
    await bakeOfAWalledRegion(fixture);
    await bakeOfCoveredGroupedAndRoomRegions(fixture);
    await bakeOfAnEmptyRegionAndOfAnInheritedOne(fixture);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

/** What the navigation bake cases share once the engine is up. */
interface NavigationBakeFixture {
  set: (nodePath: string, properties: Record<string, unknown>) => Promise<JsonRpcMessage>;
  bake: (scenePath: string, nodePath: string) => Promise<JsonRpcMessage>;
  polygonsIn: (saved: string, after: string) => number;
  project: string;
}

/** Numbers sent as words, the bake of a walled region, and one baked from outlines given as lists of places. */
async function bakeOfAWalledRegion(fixture: NavigationBakeFixture): Promise<void> {
  const { set, bake, polygonsIn, project } = fixture;
  // Digits in quotes are a number, as everywhere else a float is written.
  const quoted = await set('Walker', { position: ['1', 2] });
  assert.deepEqual(get(parseTextContent(quoted), 'properties', 'position'), {
    x: 1,
    y: 2,
    _type: 'Vector2',
  });
  const spelled = await set('Walker', { position: { x: 3, y: '4' } });
  assert.deepEqual(get(parseTextContent(spelled), 'properties', 'position'), {
    x: 3,
    y: 4,
    _type: 'Vector2',
  });

  const walled = await bake('walled.tscn', 'Region');
  const saved = readFileSync(join(project, 'walled.tscn'), 'utf8');
  assert.equal(get(parseTextContent(walled), 'savedTo'), 'res://walled.tscn', textOf(walled) ?? '');
  const polygons = asNumber(get(parseTextContent(walled), 'polygons'));
  // The square alone bakes to one polygon. The wall inside it splits that up.
  assert.ok(polygons > 1, `the wall is carved out of the square: ${textOf(walled) ?? ''}`);
  assert.equal(polygonsIn(saved, 'id="NavigationPolygon_a"'), polygons, 'the file holds what was answered');
  assert.equal(existsSync(join(project, 'ran.txt')), false, "and the scene's script did not run for it");

  // The outlines given as lists of places, which the property holds as a bare Array of typed ones.
  const outlined = await set('Bare', { navigation_polygon: { _type: 'NavigationPolygon' } });
  assert.equal(get(parseTextContent(outlined), 'nodePath'), 'Bare', textOf(outlined) ?? '');
  const outlines = await set('Bare', {
    'navigation_polygon/outlines': [
      [
        [0, 0],
        [100, 0],
        [100, 100],
        [0, 100],
      ],
    ],
  });
  assert.deepEqual(
    get(parseTextContent(outlines), 'properties', 'navigation_polygon/outlines', 0, 2),
    { x: 100, y: 100, _type: 'Vector2' },
    textOf(outlines) ?? '',
  );
  const plain = await bake('walled.tscn', 'Bare');
  assert.deepEqual(
    [get(parseTextContent(plain), 'polygons'), get(parseTextContent(plain), 'vertices')],
    [1, 4],
    textOf(plain) ?? '',
  );
  // Nothing read leaves the whole square walkable, which the counts alone do not tell from a bake
  // that read the crate. The walls under the other regions are theirs and go unnamed.
  assert.equal(
    get(parseTextContent(plain), 'note'),
    "No obstacle was read from the region's children (source mode SOURCE_GEOMETRY_ROOT_NODE_CHILDREN), so all the outlines enclose is walkable, less the agent_radius 10.0 kept from their edges. Crate (a StaticBody2D) is outside what was read. The bake reads a node elsewhere when it is in the group navigation_polygon_source_geometry_group and navigation_polygon/source_geometry_mode is SOURCE_GEOMETRY_GROUPS_WITH_CHILDREN. It also reads a node moved under the region.",
    textOf(plain) ?? '',
  );
  // The key and value the note names are ones a set takes as written.
  const [, key, mode] =
    / and (\S+) is (\S+)\. It also reads/.exec(String(get(parseTextContent(plain), 'note'))) ?? [];
  assert.ok(key !== undefined && mode !== undefined, textOf(plain) ?? '');
  const grouping = await set('Bare', { [key]: mode });
  assert.notEqual(get(grouping, 'result', 'isError'), true, textOf(grouping) ?? '');
  assert.match(
    readFileSync(join(project, 'walled.tscn'), 'utf8'),
    /^source_geometry_mode = 1$/m,
    `the mode the note names is set: ${textOf(grouping) ?? ''}`,
  );
  assert.equal(get(parseTextContent(walled), 'note'), undefined, textOf(walled) ?? '');
}

/** The bakes that leave nothing to walk, take their obstacles from a group, and bake a 3D region. */
async function bakeOfCoveredGroupedAndRoomRegions(fixture: NavigationBakeFixture): Promise<void> {
  const { bake, polygonsIn, project } = fixture;
  const covered = await bake('walled.tscn', 'Covered');
  assert.equal(
    get(parseTextContent(covered), 'note'),
    "Nothing was left to walk inside the outlines once the obstacles read from the region's children (source mode SOURCE_GEOMETRY_ROOT_NODE_CHILDREN), and the agent_radius 10.0 kept from their edges, were taken out.",
    textOf(covered) ?? '',
  );

  const grouped = await bake('grouped.tscn', 'Region');
  assert.equal(get(parseTextContent(grouped), 'savedTo'), 'res://outline.tres', textOf(grouped) ?? '');
  const kept = readFileSync(join(project, 'outline.tres'), 'utf8');
  // A pillar in the group, outside the region, is carved out of it.
  assert.ok(asNumber(get(parseTextContent(grouped), 'polygons')) > 1, textOf(grouped) ?? '');
  assert.equal(polygonsIn(kept, '[resource]'), get(parseTextContent(grouped), 'polygons'), kept);
  assert.doesNotMatch(
    readFileSync(join(project, 'grouped.tscn'), 'utf8'),
    /polygons/,
    'the scene names the file',
  );

  const room = await bake('room.tscn', 'Region');
  assert.ok(asNumber(get(parseTextContent(room), 'polygons')) > 0, textOf(room) ?? '');
  assert.equal(
    polygonsIn(readFileSync(join(project, 'room.tscn'), 'utf8'), 'id="NavigationMesh_a"'),
    get(parseTextContent(room), 'polygons'),
  );
  const ledge = await bake('room.tscn', 'Ledge');
  assert.deepEqual(
    [get(parseTextContent(ledge), 'made'), get(parseTextContent(ledge), 'note')],
    [
      'Ledge held no navigation_mesh, so one was made and built into the scene, with the defaults.',
      'The geometry read gave no floor an agent of agent_height 1.5 and agent_radius 0.5 can stand on.',
    ],
    textOf(ledge) ?? '',
  );
  const empty = await bake('room.tscn', 'Empty');
  assert.equal(
    get(parseTextContent(empty), 'note'),
    "No geometry was read from the region's children (source mode SOURCE_GEOMETRY_ROOT_NODE_CHILDREN) with geometry_parsed_geometry_type both, so there was nothing to bake: mesh_instances reads MeshInstance3D nodes, static_colliders the shapes of physics bodies on geometry_collision_mask, and both reads both.",
    textOf(empty) ?? '',
  );
  assert.match(
    readFileSync(join(project, 'room.tscn'), 'utf8'),
    /\[node name="Empty"[^[]*navigation_mesh = SubResource/,
  );
}

/** The bakes of a region with no navigation resource, a node that is no region and an inherited one. */
async function bakeOfAnEmptyRegionAndOfAnInheritedOne(fixture: NavigationBakeFixture): Promise<void> {
  const { bake, project } = fixture;
  const blank = await bake('walled.tscn', 'Blank');
  assert.deepEqual(
    [get(parseTextContent(blank), 'made'), get(parseTextContent(blank), 'note')],
    [
      'Blank held no navigation_polygon, so one was made and built into the scene, with the defaults.',
      'The NavigationPolygon has no outlines, and a 2D bake fills only the area its outlines enclose, less what the obstacles inside take. Give it outlines with scene_node set, such as navigation_polygon/outlines [[[0, 0], [512, 0], [512, 512], [0, 512]]], then bake again.',
    ],
    textOf(blank) ?? '',
  );
  assert.equal(
    textOf(await bake('walled.tscn', 'Walker')),
    "Walker is a CharacterBody2D, not a NavigationRegion2D or a NavigationRegion3D. The scene's are at Region, Covered, Bare, Blank.",
  );
  const inheriting = readFileSync(join(project, 'inherits.tscn'), 'utf8');
  const base = readFileSync(join(project, 'walled.tscn'), 'utf8');
  assert.equal(
    textOf(await bake('inherits.tscn', 'Region')),
    'The NavigationPolygon Region holds is built into res://walled.tscn, and a bake here cannot save that file. Bake the region there, or save the NavigationPolygon to a file of its own.',
  );
  assert.deepEqual(
    [
      readFileSync(join(project, 'inherits.tscn'), 'utf8'),
      readFileSync(join(project, 'walled.tscn'), 'utf8'),
    ],
    [inheriting, base],
    'neither scene was written',
  );
}

/**
 * A theme and a tile set with no editor, through the server and a real engine:
 * - a font size Godot would read back as the theme's default is refused
 * - a theme type that is no class is set as the variation it is and said to be one
 * - an image written since the import is named as not yet imported, with the call that imports
 *   it, which this then makes and follows.
 */
/**
 * scene_node save_branch with no editor: the branch, painted cells and all, becomes a scene of its
 * own, and the scene it came from instances that scene in its place and keeps what it named there.
 */
export async function testABranchIsSavedAsItsOwnSceneWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('save_branch without an editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-branch-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-branch-engine-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Branch"\n',
  );
  writeFileSync(
    join(project, 'tiles.png'),
    pixelPng(8, 8, () => [200, 40, 40, 255]),
  );
  writeFileSync(
    join(project, 'main.gd'),
    // A tool script, so a headless write does not put back what the call changed on the root.
    '@tool\nextends Node2D\n\n@export var tiles_path: NodePath\n@export var sprite: Sprite2D\n\n\n' +
      'func hit() -> void:\n\tpass\n\n\nfunc tiles() -> Node:\n\treturn %Tiles\n',
  );
  writeFileSync(
    join(project, 'hand.gd'),
    'extends Node2D\n\n@export var target: NodePath\n@export var player: Node2D\n\n\n' +
      'func poke() -> void:\n\tpass\n\n\nfunc far() -> Node:\n\treturn %After\n',
  );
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
  const host = { scenePath: 'res://main.tscn' };
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  const idOf = (scene: string, header: RegExp): string => {
    const line = scene.split('\n').find((one) => header.test(one)) ?? '';
    return / unique_id=(\d+)/.exec(line)?.[1] ?? `no unique_id on ${line}`;
  };
  const nodeBody = (scene: string, name: string): string => {
    const found = new RegExp(`\\[node name="${name}"[^\\n]*\\n([\\s\\S]*?)(?=\\r?\\n\\[|$)`).exec(scene);
    assert.ok(found, `the scene has no node ${name}:\n${scene}`);
    return (found[1] ?? '').trim();
  };
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('branch-engine');
    await call('resource_edit', {
      op: 'create_tileset',
      resourcePath: 'res://set.tres',
      sources: [{ texture: 'res://tiles.png', tileSize: { x: 4, y: 4 } }],
    });
    writeFileSync(
      join(project, 'leaf.tscn'),
      '[gd_scene format=3]\n\n[node name="Leaf" type="Node2D"]\n\n[node name="Inner" type="Node2D" parent="."]\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=8 format=3]\n\n' +
        '[ext_resource type="Script" path="res://main.gd" id="1"]\n' +
        '[ext_resource type="Script" path="res://hand.gd" id="2"]\n' +
        '[ext_resource type="TileSet" path="res://set.tres" id="3"]\n' +
        '[ext_resource type="PackedScene" path="res://leaf.tscn" id="5"]\n\n' +
        '[sub_resource type="CanvasItemMaterial" id="4"]\nblend_mode = 1\n\n' +
        '[sub_resource type="Animation" id="6"]\nresource_name = &"flash"\ntracks/0/type = "value"\n' +
        'tracks/0/imported = false\ntracks/0/enabled = true\ntracks/0/path = NodePath("%Tiles:modulate")\n' +
        'tracks/0/interp = 1\ntracks/0/loop_wrap = true\n' +
        'tracks/0/keys = {"times": PackedFloat32Array(0), "transitions": PackedFloat32Array(1), "update": 0, "values": [Color(1, 1, 1, 1)]}\n\n' +
        '[sub_resource type="AnimationLibrary" id="7"]\n_data = {&"flash": SubResource("6")}\n\n' +
        '[node name="Main" type="Node2D" node_paths=PackedStringArray("sprite")]\nscript = ExtResource("1")\n' +
        'tiles_path = NodePath("%Tiles")\n' +
        'sprite = NodePath("Branch/Sprite")\n\n' +
        '[node name="Before" type="Node2D" parent="."]\n\n' +
        '[node name="Branch" type="Node2D" parent="." groups=["props"]]\nunique_name_in_owner = true\n' +
        'position = Vector2(30, 40)\nrotation = 0.5\nscale = Vector2(2, 2)\n\n' +
        '[node name="Tiles" type="TileMapLayer" parent="Branch"]\nunique_name_in_owner = true\n' +
        'tile_set = ExtResource("3")\n\n' +
        '[node name="Sprite" type="Sprite2D" parent="Branch"]\nmaterial = SubResource("4")\n\n' +
        '[node name="Hand" type="Node2D" parent="Branch" node_paths=PackedStringArray("player")]\n' +
        'script = ExtResource("2")\n' +
        'target = NodePath("../Sprite")\nplayer = NodePath("../../Before")\n\n' +
        '[node name="Arm" type="Node2D" parent="Branch"]\nscript = ExtResource("2")\ntarget = NodePath("../Tiles")\n\n' +
        '[node name="Leaf" parent="Branch" instance=ExtResource("5")]\n\n' +
        '[node name="Inner" parent="Branch/Leaf"]\nposition = Vector2(5, 6)\n\n' +
        '[node name="After" type="Node2D" parent="."]\nunique_name_in_owner = true\n\n' +
        '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries = {&"": SubResource("7")}\n\n' +
        '[connection signal="visibility_changed" from="Branch/Sprite" to="Branch/Hand" method="poke"]\n' +
        '[connection signal="visibility_changed" from="Branch/Sprite" to="Branch/Hand" method="gone" binds= [1]]\n' +
        '[connection signal="visibility_changed" from="Before" to="Branch/Sprite" method="gone" binds= [2]]\n' +
        '[connection signal="visibility_changed" from="Branch" to="." method="hit"]\n' +
        '[connection signal="visibility_changed" from="Before" to="Branch/Hand" method="poke"]\n' +
        '[connection signal="visibility_changed" from="Branch/Hand" to="." method="hit"]\n\n' +
        '[editable path="Branch/Leaf"]\n',
    );
    // A scene inheriting this one and one instancing it, each keeping a value inside the branch.
    writeFileSync(
      join(project, 'heir.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://main.tscn" id="1"]\n\n' +
        '[node name="Main" instance=ExtResource("1")]\n\n' +
        '[node name="Sprite" parent="Branch"]\nmodulate = Color(1, 0, 0, 1)\n',
    );
    writeFileSync(
      join(project, 'outer.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://main.tscn" id="1"]\n\n' +
        '[node name="Outer" type="Node2D"]\n\n[node name="Main" parent="." instance=ExtResource("1")]\n\n' +
        '[node name="Sprite" parent="Main/Branch"]\nmodulate = Color(0, 1, 0, 1)\n\n[editable path="Main"]\n',
    );
    const painted = await call('scene_node', {
      ...host,
      op: 'set_tilemap_cells',
      nodePath: 'Branch/Tiles',
      cells: [
        { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
        { coords: { x: 3, y: -2 }, sourceId: 0, atlasCoords: { x: 1, y: 1 } },
        { coords: { x: -5, y: 7 }, sourceId: 0, atlasCoords: { x: 1, y: 0 } },
      ],
    });
    assert.equal(get(parseTextContent(painted), 'placed'), 3, textOf(painted) ?? '');
    const tilesOf = async (scene: Record<string, unknown>, nodePath: string): Promise<unknown> => {
      const read = parseTextContent(await call('scene_node', { ...scene, op: 'get', nodePath }));
      return { count: get(read, 'cellCount'), cells: get(read, 'cells') };
    };
    const cells = await tilesOf(host, 'Branch/Tiles');
    assert.equal(get(cells, 'count'), 3, JSON.stringify(cells));
    const branchId = idOf(fileOf('main.tscn'), /^\[node name="Branch"/);
    assert.match(branchId, /^\d+$/, fileOf('main.tscn'));

    const saved = parseTextContent(
      await call('scene_node', {
        ...host,
        op: 'save_branch',
        nodePath: 'Branch',
        newScenePath: 'parts/branch',
      }),
    );
    assert.deepEqual(
      [get(saved, 'nodePath'), get(saved, 'newScenePath'), get(saved, 'index')],
      ['Branch', 'res://parts/branch.tscn', 1],
      JSON.stringify(saved),
    );
    assert.deepEqual(
      get(saved, 'retargeted'),
      [
        {
          scenePath: 'res://main.tscn',
          nodePath: '.',
          property: 'tiles_path',
          from: '%Tiles',
          to: 'Branch/Tiles',
        },
        {
          scenePath: 'res://main.tscn',
          nodePath: 'Player',
          animation: 'flash',
          track: 0,
          from: '%Tiles:modulate',
          to: 'Branch/Tiles:modulate',
        },
      ],
      JSON.stringify(saved),
    );
    assert.deepEqual(
      get(saved, 'scriptsNaming'),
      [
        {
          scenePath: 'res://main.tscn',
          nodePath: '.',
          script: 'res://main.gd',
          line: 13,
          from: '%Tiles',
          to: 'Branch/Tiles',
        },
        // A unique node outside the branch, which the new scene's own nodes cannot reach by name.
        {
          scenePath: 'res://parts/branch.tscn',
          nodePath: 'Hand',
          script: 'res://hand.gd',
          line: 12,
          from: '%After',
        },
        {
          scenePath: 'res://parts/branch.tscn',
          nodePath: 'Arm',
          script: 'res://hand.gd',
          line: 12,
          from: '%After',
        },
      ],
      JSON.stringify(saved),
    );
    assert.deepEqual(get(saved, 'followed'), ['res://heir.tscn', 'res://outer.tscn'], JSON.stringify(saved));
    assert.deepEqual(
      get(saved, 'namesOutside'),
      [{ nodePath: 'Hand', property: 'player', names: 'Before', cleared: true }],
      JSON.stringify(saved),
    );

    // The original instances the new scene where the branch was, as the same node.
    const tree = parseTextContent(await call('scene_tree', host));
    assert.deepEqual(
      asArray(get(tree, 'tree', 'children')).map((child) => [get(child, 'name'), get(child, 'instanceOf')]),
      [
        ['Before', undefined],
        ['Branch', 'res://parts/branch.tscn'],
        ['After', undefined],
        ['Player', undefined],
      ],
      JSON.stringify(tree),
    );
    const written = fileOf('main.tscn');
    assert.ok(written.includes('tracks/0/path = NodePath("Branch/Tiles:modulate")'), written);
    assert.equal(idOf(written, /^\[node name="Branch"/), branchId, written);
    const entry = nodeBody(written, 'Branch');
    // Rotation and scale stay in the new scene, which keeps them as the branch had them.
    assert.deepEqual(
      entry.split('\n'),
      ['unique_name_in_owner = true', 'position = Vector2(30, 40)'],
      written,
    );
    for (const line of [
      '[connection signal="visibility_changed" from="Branch" to="." method="hit"]',
      '[connection signal="visibility_changed" from="Before" to="Branch/Hand" method="poke"]',
      '[connection signal="visibility_changed" from="Before" to="Branch/Sprite" method="gone" binds= [2]]',
    ]) {
      assert.ok(written.includes(line), `the scene keeps ${line}: ${written}\n${JSON.stringify(saved)}`);
    }
    assert.ok(!written.includes('Leaf'), `the instance inside the branch went with it: ${written}`);
    // A connection out of the branch from below its top is either in the file or named as lost.
    const outOf = {
      sourceNodePath: 'Branch/Hand',
      signalName: 'visibility_changed',
      targetNodePath: '.',
      methodName: 'hit',
    };
    const lost = asArray(get(saved, 'connectionsLost') ?? []);
    assert.notEqual(
      lost.some((one) => JSON.stringify(one) === JSON.stringify(outOf)),
      written.includes('[connection signal="visibility_changed" from="Branch/Hand" to="." method="hit"]'),
      `${JSON.stringify(lost)}\n${written}`,
    );
    assert.ok(!written.includes('Branch/Sprite" to'), `the branch's own connection went with it: ${written}`);
    assert.ok(!written.includes('[node name="Tiles"'), `the branch's nodes went with it: ${written}`);

    // The paths that named nodes of the branch still name them.
    const root = parseTextContent(await call('scene_node', { ...host, op: 'get', nodePath: '.' }));
    assert.deepEqual(
      [get(root, 'properties', 'tiles_path'), get(root, 'properties', 'sprite')],
      [
        { _type: 'NodePath', path: 'Branch/Tiles' },
        { _type: 'NodePath', path: 'Branch/Sprite' },
      ],
      JSON.stringify(root),
    );
    assert.deepEqual(await tilesOf(host, 'Branch/Tiles'), cells, 'the instance has the cells');

    // The new scene holds the branch as it was, its root back at the origin.
    const part = { scenePath: 'res://parts/branch.tscn' };
    assert.deepEqual(await tilesOf(part, 'Tiles'), cells, 'the new scene has the cells');
    const made = fileOf('parts/branch.tscn');
    const top = nodeBody(made, 'Branch');
    assert.ok(!top.includes('position') && !top.includes('unique_name_in_owner'), made);
    assert.match(made, /^\[node name="Branch" type="Node2D" unique_id=\d+ groups=\["props"\]\]$/m, made);
    for (const line of [
      'rotation = 0.5',
      'scale = Vector2(2, 2)',
      'blend_mode = 1',
      'target = NodePath("../Sprite")',
      '[connection signal="visibility_changed" from="Sprite" to="Hand" method="poke"]',
      '[connection signal="visibility_changed" from="Sprite" to="Hand" method="gone" binds= [1]]',
      '[editable path="Leaf"]',
    ]) {
      assert.ok(made.includes(line), `the new scene holds ${line}: ${made}`);
    }
    assert.equal(nodeBody(made, 'Inner'), 'position = Vector2(5, 6)', made);
    assert.ok(nodeBody(made, 'Tiles').includes('unique_name_in_owner = true'), made);
    assert.ok(!nodeBody(made, 'Hand').includes('player'), `the node outside is cleared: ${made}`);
    assert.match(
      nodeBody(made, 'Arm'),
      /^script = ExtResource\("[^"]+"\)\ntarget = NodePath\("\.\.\/Tiles"\)$/,
      made,
    );

    // The scenes keeping a value inside the branch keep it through their next write.
    for (const [file, scene, nodePath, colour] of [
      ['heir.tscn', 'res://heir.tscn', 'Before', 'Color(1, 0, 0, 1)'],
      ['outer.tscn', 'res://outer.tscn', '.', 'Color(0, 1, 0, 1)'],
    ] as const) {
      const set = await call('scene_node', {
        scenePath: scene,
        op: 'set',
        nodePath,
        properties: { position: { x: 1, y: 2 } },
      });
      assert.equal(get(parseTextContent(set), 'ok') ?? true, true, textOf(set) ?? '');
      assert.equal(nodeBody(fileOf(file), 'Sprite'), `modulate = ${colour}`, fileOf(file));
    }

    for (const [args, said] of [
      [{ nodePath: '.', newScenePath: 'res://whole.tscn' }, /The root is the whole scene/],
      [{ nodePath: 'Before', newScenePath: 'res://parts/branch.tscn' }, /already exists/],
      [{ nodePath: 'Before', newScenePath: 'res://main.tscn' }, /the scene the branch is in/],
      [
        { nodePath: 'Branch', newScenePath: 'res://again.tscn' },
        /is an instance of res:\/\/parts\/branch\.tscn/,
      ],
      [
        { nodePath: 'Branch/Tiles', newScenePath: 'res://again.tscn' },
        /inside the scene instanced at Branch/,
      ],
    ] as const) {
      const refused = await call('scene_node', { ...host, op: 'save_branch', ...args });
      assert.match(textOf(refused) ?? '', said, JSON.stringify(args));
    }
    assert.ok(!existsSync(join(project, 'again.tscn')) && !existsSync(join(project, 'whole.tscn')));
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

export async function testAThemeAndATilesetWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('theme and tile set without an editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-theme-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-theme-engine-rt-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\n\nconfig/name="Theme"\n');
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
  const theme = { resourcePath: 'res://theme.tres' };
  const fontSize = async (size: unknown): Promise<JsonRpcMessage> =>
    await call('resource_edit', {
      ...theme,
      op: 'set_theme_font_size',
      controlType: 'Label',
      fontSizeName: 'font_size',
      size,
    });
  const colour = async (controlType: string): Promise<unknown> =>
    parseTextContent(
      await call('resource_edit', {
        ...theme,
        op: 'set_theme_color',
        controlType,
        colorName: 'font_color',
        color: { r: 1, g: 0, b: 0, a: 1 },
      }),
    );
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('theme-engine');

    await call('resource_edit', { ...theme, op: 'create', resourceType: 'Theme' });
    const sized = parseTextContent(await fontSize(12));
    // Named as every other resource_edit answer names the file it wrote.
    assert.deepEqual([get(sized, 'size'), get(sized, 'resourcePath')], [12, 'res://theme.tres']);
    for (const [size, said] of [
      [
        -3,
        'size must be 1 or more, not -3: the theme would hold it, and Godot reads a size of 0 or less as unset and draws the default size instead.',
      ],
      [
        0,
        'size must be 1 or more, not 0: the theme would hold it, and Godot reads a size of 0 or less as unset and draws the default size instead.',
      ],
      [12.5, 'size is a whole number of pixels, and 12.5 is not one.'],
    ] as const) {
      assert.equal(textOf(await fontSize(size)), said, `size ${JSON.stringify(size)}`);
    }
    assert.match(fileOf('theme.tres'), /\nLabel\/font_sizes\/font_size = 12\n/, 'and the size set is kept');

    for (const kind of ['Button', 'PopupMenu']) {
      const set = await colour(kind);
      assert.deepEqual([get(set, 'controlType'), get(set, 'resourcePath')], [kind, 'res://theme.tres']);
      assert.equal(get(set, 'note'), undefined, `${kind} is a class a theme styles: ${JSON.stringify(set)}`);
    }
    const variation = await colour('Buton');
    assert.match(
      text(get(variation, 'note')),
      /^Buton is not a Control or Window class, so this is a type variation: it styles only a control whose theme_type_variation is Buton\. If a class was meant, the nearest (?:is|are) Button(?:, [A-Za-z]+)*, and remove_theme_item with controlType Buton takes this out\.$/,
      JSON.stringify(variation),
    );
    assert.match(fileOf('theme.tres'), /\nButon\/colors\/font_color = Color\(1, 0, 0, 1\)\n/);
    // Any name is an item, so one a class never reads is written and answered as set.
    const misspelt = parseTextContent(
      await call('resource_edit', {
        ...theme,
        op: 'set_theme_color',
        controlType: 'Button',
        colorName: 'font_colour',
        color: { r: 0, g: 0, b: 1, a: 1 },
      }),
    );
    assert.match(
      text(get(misspelt, 'note')),
      /^The engine's theme gives Button no colour font_colour, so only a script asking for it by name reads it\. The nearest it has (?:is|are) font_color(?:, [a-z_]+)*\. remove_theme_item with item colors\/font_colour takes it out\.$/,
      JSON.stringify(misspelt),
    );
    const oddSize = parseTextContent(
      await call('resource_edit', {
        ...theme,
        op: 'set_theme_font_size',
        controlType: 'Button',
        fontSizeName: 'font_sise',
        size: 20,
      }),
    );
    assert.match(
      text(get(oddSize, 'note')),
      /^The engine's theme gives Button no font size font_sise, so only a script asking for it by name reads it\. The nearest it has is font_size\. remove_theme_item with item font_sizes\/font_sise takes it out\.$/,
      JSON.stringify(oddSize),
    );
    // A colour as its html code, as scene_node takes one, and a word that is neither form.
    const coded = parseTextContent(
      await call('resource_edit', {
        ...theme,
        op: 'set_theme_color',
        controlType: 'Label',
        colorName: 'font_color',
        color: '#ff8000',
      }),
    );
    assert.deepEqual(
      [
        get(coded, 'color', 'r'),
        Math.round(Number(get(coded, 'color', 'g')) * 255),
        get(coded, 'color', 'b'),
      ],
      [1, 128, 0],
      JSON.stringify(coded),
    );
    assert.equal(
      textOf(
        await call('resource_edit', {
          ...theme,
          op: 'set_theme_color',
          controlType: 'Label',
          colorName: 'font_color',
          color: 'orange',
        }),
      ),
      'color is {"r": .., "g": .., "b": .., "a": ..} from 0 to 1, a optional, or an html code such as "#ff8000" or "#ff800080". "orange" is neither.',
    );
    // The way back from a misspelt type: one item out, or the whole type, and what the theme does
    // not hold is refused with the names it does.
    const remove = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
      await call('resource_edit', { ...theme, op: 'remove_theme_item', ...args });
    const gone = parseTextContent(await remove({ controlType: 'Buton' }));
    assert.deepEqual(get(gone, 'removed'), ['Buton/colors/font_color'], JSON.stringify(gone));
    assert.doesNotMatch(fileOf('theme.tres'), /^Buton\//m, fileOf('theme.tres'));
    assert.match(fileOf('theme.tres'), /\nButton\/colors\/font_color = Color\(1, 0, 0, 1\)\n/);
    const one = parseTextContent(await remove({ controlType: 'Label', item: 'colors/font_color' }));
    assert.deepEqual(get(one, 'removed'), ['Label/colors/font_color'], JSON.stringify(one));
    assert.doesNotMatch(fileOf('theme.tres'), /^Label\/colors\//m, fileOf('theme.tres'));
    assert.match(fileOf('theme.tres'), /\nLabel\/font_sizes\/font_size = 12\n/, 'and its other item stays');
    assert.equal(
      textOf(await remove({ controlType: 'Labl' })),
      'res://theme.tres holds no type Labl. The nearest it has is Label',
    );
    assert.equal(
      textOf(await remove({ controlType: 'Label', item: 'font_sizes/font_szie' })),
      'Label has no item font_sizes/font_szie. The nearest it has is font_sizes/font_size',
    );
    // A variation's base is stored beside its items rather than as one, and goes with the type.
    writeFileSync(
      join(project, 'variant.tres'),
      '[gd_resource type="Theme" format=3]\n\n[resource]\nFancy/base_type = &"Button"\nFancy/colors/font_color = Color(0, 1, 0, 1)\n',
    );
    const variant = { resourcePath: 'res://variant.tres', op: 'remove_theme_item', controlType: 'Fancy' };
    const itemOut = parseTextContent(await call('resource_edit', { ...variant, item: 'colors/font_color' }));
    assert.deepEqual(get(itemOut, 'removed'), ['Fancy/colors/font_color'], JSON.stringify(itemOut));
    assert.match(fileOf('variant.tres'), /^Fancy\/base_type = &"Button"$/m, fileOf('variant.tres'));
    assert.equal(
      textOf(await call('resource_edit', { ...variant, item: 'colors/font_color' })),
      'Fancy holds no items, only the type it varies, Button. Without item, remove_theme_item takes it out.',
    );
    const typeOut = parseTextContent(await call('resource_edit', variant));
    assert.deepEqual(get(typeOut, 'removed'), ['Fancy/base_type'], JSON.stringify(typeOut));
    assert.doesNotMatch(fileOf('variant.tres'), /^Fancy\//m, fileOf('variant.tres'));
    // A name cut at three would leave out a fourth that only adds to the word as the others do.
    await call('resource_edit', {
      op: 'create',
      resourcePath: 'res://box.tres',
      resourceType: 'StyleBoxFlat',
    });
    const corners =
      textOf(
        await call('resource_edit', {
          op: 'modify',
          resourcePath: 'res://box.tres',
          properties: { corner_radius: 6 },
        }),
      ) ?? '';
    for (const corner of ['top_left', 'top_right', 'bottom_right', 'bottom_left']) {
      assert.match(corners, new RegExp(`\\bcorner_radius_${corner}\\b`), corners);
    }

    const fixture: ThemeEngineFixture = { call, fileOf, project };
    const made = await themeEngineTileSets(fixture);
    await themeEngineBlankCells(fixture, made);
    await themeEngineTilemapCells(fixture);
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/** What the theme and tile set cases share once the engine is up. */
interface ThemeEngineFixture {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  fileOf: (file: string) => string;
  project: string;
}

/** The tile set cases: a texture not yet imported, a second source, layers and terrains written by path. */
async function themeEngineTileSets(fixture: ThemeEngineFixture): Promise<unknown> {
  const { call, fileOf, project } = fixture;
  writeFileSync(join(project, 'late.png'), solidPng(200, 60, 60));
  const tileset = {
    op: 'create_tileset',
    resourcePath: 'res://set.tres',
    sources: [{ texture: 'res://late.png', tileSize: { x: 2, y: 2 } }],
  };
  assert.equal(
    textOf(await call('resource_edit', tileset)),
    'sources[0].texture: res://late.png has not been imported, so the engine has no texture for it yet. project_import reimport with resourcePath res://late.png imports it.',
  );
  assert.ok(!existsSync(join(project, 'set.tres')), 'and no tile set is written');
  const reimported = await call('project_import', { op: 'reimport', resourcePath: 'res://late.png' });
  assert.ok(existsSync(join(project, 'late.png.import')), textOf(reimported) ?? JSON.stringify(reimported));
  const made = parseTextContent(await call('resource_edit', tileset));
  assert.equal(asArray(get(made, 'sources')).length, 1, JSON.stringify(made));
  // The file leaves the default 16 by 16 out, so the answer is where the size is said.
  assert.deepEqual(get(made, 'tileSize'), { x: 2, y: 2 }, JSON.stringify(made));
  const wide = parseTextContent(
    await call('resource_edit', {
      ...tileset,
      resourcePath: 'res://wide.tres',
      sources: [{ texture: 'res://late.png', tileSize: { x: 2, y: 1 } }],
    }),
  );
  assert.deepEqual(get(wide, 'tileSize'), { x: 2, y: 1 }, JSON.stringify(wide));
  assert.match(fileOf('set.tres'), /\[gd_resource type="TileSet"/);
  assert.equal(
    textOf(await call('resource_edit', tileset)),
    'res://set.tres already exists, and create_tileset builds a whole new TileSet, which would replace everything in it, the tiles a scene paints with among them. Give resourcePath a path nothing is at.',
  );

  // A layer the TileSet has none of yet is made by writing to it, and so is a tile's polygon on
  // it, reached in the atlas source the TileSet holds. One past the next is refused.
  const set = { op: 'modify', resourcePath: 'res://set.tres' };
  const square = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ];
  assert.equal(
    textOf(await call('resource_edit', { ...set, properties: { 'physics_layer_1/collision_layer': 1 } })),
    'TileSet has 0 physics layers, and a new one goes after the last, so physics_layer_1 cannot be written yet: write physics_layer_0 first.',
  );
  const layered = await call('resource_edit', {
    ...set,
    properties: {
      'physics_layer_0/collision_layer': 2,
      'sources/0/0:0/0/physics_layer_0/polygon_0/points': square,
    },
  });
  assert.equal(get(parseTextContent(layered), 'resourcePath'), 'res://set.tres', textOf(layered) ?? '');
  assert.match(fileOf('set.tres'), /^physics_layer_0\/collision_layer = 2$/m, fileOf('set.tres'));
  assert.match(
    fileOf('set.tres'),
    /^0:0\/0\/physics_layer_0\/polygon_0\/points = PackedVector2Array\(-1, -1, 1, -1, 1, 1, -1, 1\)$/m,
    fileOf('set.tres'),
  );
  // A custom data layer's type by its name, as the inspector lists it, and a tile's value on it.
  await call('resource_edit', {
    ...set,
    properties: { 'custom_data_layer_0/name': 'damage', 'custom_data_layer_0/type': 'int' },
  });
  await call('resource_edit', { ...set, properties: { 'sources/0/1:0/0/custom_data_0': 5 } });
  assert.match(fileOf('set.tres'), /^custom_data_layer_0\/type = 2$/m, fileOf('set.tres'));
  // The atlas source read by its own path keeps what its tiles hold on the TileSet's layers, which
  // went with the TileSet once the read let go of it.
  const atlasId = /\[sub_resource type="TileSetAtlasSource" id="([^"]+)"\]/.exec(fileOf('set.tres'))?.[1];
  const atlasRead = parseTextContent(
    await call('resource_edit', { op: 'read', resourcePath: `res://set.tres::${atlasId}` }),
  );
  assert.deepEqual(
    [
      get(atlasRead, 'properties', '0:0/0/physics_layer_0/polygon_0/points', 0),
      get(atlasRead, 'properties', '1:0/0/custom_data_0'),
    ],
    [{ x: -1, y: -1, _type: 'Vector2' }, 5],
    JSON.stringify(atlasRead),
  );
  // A list inside a list grows through its own add method, given the index of the one around it.
  const terrains = await call('resource_edit', {
    ...set,
    properties: { 'terrain_set_0/mode': 1, 'terrain_set_0/terrain_0/name': 'Grass' },
  });
  assert.equal(get(parseTextContent(terrains), 'resourcePath'), 'res://set.tres', textOf(terrains) ?? '');
  assert.match(fileOf('set.tres'), /^terrain_set_0\/terrain_0\/name = "Grass"$/m, fileOf('set.tres'));
  // A tile's properties are named with the colon of its atlas coordinates, which is no component
  // path, so this was refused as "TileSetAtlasSource has no property 0".
  const peering =
    textOf(
      await call('resource_edit', {
        ...set,
        properties: {
          'sources/0/0:0/0/terrain_set': 0,
          'sources/0/0:0/0/terrain_peering_bits/top_left_corner': 0,
        },
      }),
    ) ?? '';
  assert.match(
    peering,
    /^TileSetAtlasSource has no property 0:0\/0\/terrain_peering_bits\/top_left_corner\. The nearest it has (?:is|are) 0:0\/0\/terrains_peering_bit\/top_left_corner\b/,
    peering,
  );
  assert.equal(
    textOf(
      await call('resource_edit', {
        ...set,
        properties: { 'sources/0/1:0/0/physics_layer_0/polygon_1/points': square },
      }),
    ),
    '1:0/0/physics_layer_0 has 0 polygons, and a new one goes after the last, so 1:0/0/physics_layer_0/polygon_1 cannot be written yet: write 1:0/0/physics_layer_0/polygon_0 first.',
  );
  return made;
}

/** The tile set that leaves a transparent cell blank and names the strip no tile reaches. */
async function themeEngineBlankCells(fixture: ThemeEngineFixture, made: unknown): Promise<void> {
  const { call, project } = fixture;
  // A cell wholly transparent gets no tile, and a strip the tile size does not reach is in none,
  // and the answer names both rather than leaving a count to be worked back.
  writeFileSync(
    join(project, 'atlas.png'),
    pixelPng(10, 4, (x) => (x >= 4 && x < 8 ? [0, 0, 0, 0] : [200, 40, 40, 255])),
  );
  await call('project_import', { op: 'reimport', resourcePath: 'res://atlas.png' });
  const spaced = parseTextContent(
    await call('resource_edit', {
      op: 'create_tileset',
      resourcePath: 'res://spaced.tres',
      sources: [{ texture: 'res://atlas.png', tileSize: { x: 4, y: 4 } }],
    }),
  );
  assert.deepEqual(
    get(spaced, 'sources', 0),
    {
      sourceId: 0,
      texture: 'res://atlas.png',
      tiles: 1,
      leftBlank: [{ x: 1, y: 0 }],
      notInAnyTile: 'res://atlas.png is 10 by 4, so 2 px on the right is in no 4 by 4 tile.',
    },
    JSON.stringify(spaced),
  );
  assert.equal(get(made, 'sources', 0, 'leftBlank'), undefined, 'a picture with no blank cell names none');
  assert.equal(get(made, 'sources', 0, 'notInAnyTile'), undefined, 'and one the tiles divide has no strip');
}

/** The tile map cases of the theme and tile set fixture: cells refused, a tile set in a file and one built in. */
async function themeEngineTilemapCells(fixture: ThemeEngineFixture): Promise<void> {
  const { call, fileOf, project } = fixture;
  // Every cell refused is named by where it is, and -1 erases one, as set_cell takes it.
  writeFileSync(
    join(project, 'map.tscn'),
    '[gd_scene format=3]\n\n[node name="Map" type="Node2D"]\n\n[node name="Ground" type="TileMapLayer" parent="."]\n\n' +
      '[node name="Built" type="TileMapLayer" parent="."]\n\n[node name="Bare" type="TileMapLayer" parent="."]\n',
  );
  const bare = { scenePath: 'res://map.tscn', nodePath: 'Bare' };
  const cell = { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } };
  assert.equal(
    textOf(await call('scene_node', { ...bare, op: 'set_tilemap_cells', cells: [cell] })),
    'Bare has no TileSet, so no cell can name a source. scene_node set with properties {"tile_set": "res://..."} on Bare gives it one, a TileSet file such as resource_edit create_tileset makes.',
  );
  await call('scene_node', { ...bare, op: 'set', properties: { tile_set: 'res://set.tres' } });
  const given = parseTextContent(
    await call('scene_node', { ...bare, op: 'set_tilemap_cells', cells: [cell] }),
  );
  assert.equal(
    get(given, 'placed'),
    1,
    `and the call it names lets the paint through: ${JSON.stringify(given)}`,
  );
  const map = { scenePath: 'res://map.tscn', nodePath: 'Ground' };
  await call('scene_node', { ...map, op: 'set', properties: { tile_set: 'res://set.tres' } });
  // A TileSet kept in its own file is written there, and one built into the scene through it.
  assert.equal(
    textOf(
      await call('scene_node', {
        ...map,
        op: 'set',
        properties: { 'tile_set/physics_layer_1/collision_layer': 4 },
      }),
    ),
    'TileMapLayer.tile_set is res://set.tres, a file of its own, so physics_layer_1/collision_layer is written there, with resource_edit modify on res://set.tres.',
  );
  assert.equal(
    textOf(
      await call('scene_node', {
        ...map,
        op: 'set',
        properties: { 'tile_set:physics_layer_1/collision_layer': 4 },
      }),
    ),
    'TileMapLayer.tile_set is an Object, which a path does not step into: a path reaches the components of a vector, a colour, a rectangle or a transform. A property of the resource it holds is reached with a slash: tile_set/physics_layer_1/collision_layer.',
  );
  const built = { scenePath: 'res://map.tscn', nodePath: 'Built', op: 'set' };
  await call('scene_node', { ...built, properties: { tile_set: { _type: 'TileSet' } } });
  const reachedIn = await call('scene_node', {
    ...built,
    properties: { 'tile_set/physics_layer_0/collision_layer': 8 },
  });
  assert.deepEqual(
    get(parseTextContent(reachedIn), 'properties'),
    { 'tile_set/physics_layer_0/collision_layer': 8 },
    textOf(reachedIn) ?? '',
  );
  assert.match(
    fileOf('map.tscn'),
    /\[sub_resource type="TileSet" id="[^"]+"\]\nphysics_layer_0\/collision_layer = 8\n/,
    fileOf('map.tscn'),
  );
  const paint = async (cells: unknown[]): Promise<JsonRpcMessage> =>
    await call('scene_node', { ...map, op: 'set_tilemap_cells', cells });
  assert.equal(
    textOf(
      await paint([
        { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
        { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 5, y: 5 } },
        { coords: { x: 2, y: -1 }, sourceId: 3, atlasCoords: { x: 0, y: 0 } },
      ]),
    ),
    'cells[1] at (1, 0): source 0 has no tile at (5, 5). It has tiles at (0, 0), (0, 1), (1, 0), (1, 1). cells[2] at (2, -1) names source 3, and the TileSet has source 0. sourceId -1 erases a cell. Nothing was placed.',
  );
  const painted = parseTextContent(
    await paint([
      { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
      { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 1, y: 1 } },
    ]),
  );
  assert.deepEqual([get(painted, 'placed'), get(painted, 'erased')], [2, 0], JSON.stringify(painted));
  const erased = parseTextContent(await paint([{ coords: { x: 0, y: 0 }, sourceId: -1 }]));
  assert.deepEqual([get(erased, 'placed'), get(erased, 'erased')], [0, 1], JSON.stringify(erased));
  // A cell named twice ends as its last entry, which leaves the file as it was.
  const twice = await paint([
    { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
    { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 1, y: 1 } },
    { coords: { x: 2, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
    { coords: { x: 2, y: 0 }, sourceId: -1 },
  ]);
  const ended = parseTextContent(twice);
  assert.deepEqual([get(ended, 'placed'), get(ended, 'erased')], [1, 1], textOf(twice) ?? '');
  // The format version, then the one cell left: (1, 0) from source 0 at (1, 1), alternative 0.
  assert.ok(
    fileOf('map.tscn').includes(
      'tile_map_data = PackedByteArray(0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0)\n',
    ),
    `the erased cell is gone from the file, as the editor saves it: ${fileOf('map.tscn')}`,
  );
  const ground = parseTextContent(await call('scene_node', { ...map, op: 'get' }));
  assert.deepEqual(
    get(ground, 'cells'),
    [{ coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 1, y: 1 }, alternativeTile: 0 }],
    JSON.stringify(ground),
  );
  // The tree counts the cells the file keeps as packed bytes, and names the call that lists them.
  const tree = parseTextContent(
    await call('scene_tree', { scenePath: 'res://map.tscn', includeProperties: true }),
  );
  assert.deepEqual(
    asArray(get(tree, 'tree', 'children')).map((child) => [
      get(child, 'name'),
      get(child, 'cellCount'),
      get(child, 'cellsListedBy'),
    ]),
    [
      ['Ground', 1, 'scene_node get with nodePath Ground, which lists them as set_tilemap_cells takes them'],
      ['Built', undefined, undefined],
      ['Bare', 1, 'scene_node get with nodePath Bare, which lists them as set_tilemap_cells takes them'],
    ],
    JSON.stringify(tree),
  );
  // A TileMap keeps its cells in layers of its own, and drops an erased one only as they update too.
  writeFileSync(
    join(project, 'old.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="TileSet" path="res://set.tres" id="1_set"]\n\n' +
      '[node name="Old" type="TileMap"]\ntile_set = ExtResource("1_set")\n',
  );
  const old = { scenePath: 'res://old.tscn', nodePath: '.', op: 'set_tilemap_cells' };
  await call('scene_node', {
    ...old,
    cells: [
      { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
      { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 1, y: 1 } },
    ],
  });
  const oldErased = parseTextContent(
    await call('scene_node', { ...old, cells: [{ coords: { x: 0, y: 0 }, sourceId: -1 }] }),
  );
  assert.deepEqual([get(oldErased, 'placed'), get(oldErased, 'erased')], [0, 1], JSON.stringify(oldErased));
  // (1, 0), then source 0 with the atlas column above it, then the atlas row with alternative 0.
  assert.ok(
    fileOf('old.tscn').includes('layer_0/tile_data = PackedInt32Array(1, 65536, 1)\n'),
    `the erased cell is gone from the TileMap's file: ${fileOf('old.tscn')}`,
  );
  assert.equal(
    textOf(await call('scene_node', { ...map, op: 'set', properties: { tile_set: 'res://missing.tres' } })),
    "No resource at res://missing.tres for tile_set. The project's .tres files are res://box.tres, res://set.tres, res://spaced.tres, res://theme.tres, res://variant.tres, res://wide.tres.",
  );

  // AudioBusLayout lists bus/1/name only once bus 1 exists, and setting it is what makes the bus.
  // It declares bus/1/send a float and holds the name of the bus it sends to.
  const buses = { resourcePath: 'res://buses.tres', op: 'modify' };
  await call('resource_edit', { ...buses, op: 'create', resourceType: 'AudioBusLayout' });
  const skipped =
    textOf(await call('resource_edit', { ...buses, properties: { 'bus/2/name': 'Music' } })) ?? '';
  assert.match(
    skipped,
    /^Setting bus\/2\/name would also make bus\/1, which nothing was given for: write bus\/1 first\./,
    skipped,
  );
  const sfx =
    textOf(
      await call('resource_edit', {
        ...buses,
        properties: {
          'bus/1/name': 'Sfx',
          'bus/1/send': 'Master',
          'bus/1/effect/0/effect': { _type: 'AudioEffectReverb' },
          'bus/1/effect/0/enabled': true,
        },
      }),
    ) ?? '';
  assert.match(sfx, /^\{/, sfx);
  const layout = fileOf('buses.tres');
  for (const line of [
    /\[sub_resource type="AudioEffectReverb" id="([^"]+)"\]/,
    /\nbus\/1\/name = &"Sfx"\n/,
    /\nbus\/1\/send = &"Master"\n/,
    /\nbus\/1\/effect\/0\/effect = SubResource\("[^"]+"\)\n/,
    /\nbus\/1\/effect\/0\/enabled = true\n/,
  ]) {
    assert.match(layout, line, layout);
  }
  assert.doesNotMatch(layout, /bus\/2\//, `the refused write made no bus 2: ${layout}`);

  // SpriteFrames hands its animations back sorted by name with loop as a number, which read as a
  // write the engine had changed.
  const frames = { resourcePath: 'res://frames.tres', op: 'modify' };
  await call('resource_edit', { ...frames, op: 'create', resourceType: 'SpriteFrames' });
  const animated =
    textOf(
      await call('resource_edit', {
        ...frames,
        properties: {
          animations: [
            {
              name: 'rest',
              speed: 8,
              loop: true,
              frames: [{ texture: { _type: 'Resource', path: 'res://late.png' }, duration: 1 }],
            },
            { name: 'idle', speed: 5, loop: false, frames: [] },
          ],
        },
      }),
    ) ?? '';
  assert.match(animated, /^\{/, animated);
  assert.match(
    fileOf('frames.tres'),
    /"loop": 0,\n"name": &"idle",[\s\S]*"texture": ExtResource\("[^"]+"\)[\s\S]*"loop": 1,\n"name": &"rest",/,
    fileOf('frames.tres'),
  );
  // A picture imported as Keep File has an import file and no resource to load.
  writeFileSync(join(project, 'kept.png'), solidPng(4, 4, 4));
  writeFileSync(join(project, 'kept.png.import'), '[remap]\n\nimporter="keep"\n');
  const kept =
    textOf(
      await call('resource_edit', {
        ...frames,
        properties: {
          animations: [
            {
              name: 'rest',
              speed: 8,
              loop: true,
              frames: [{ texture: { _type: 'Resource', path: 'res://kept.png' } }],
            },
          ],
        },
      }),
    ) ?? '';
  assert.match(
    kept,
    /res:\/\/kept\.png is imported with importer keep, which makes no resource of it for the value\. Set importer in res:\/\/kept\.png\.import to the one wanted, such as texture for an image, then project_import reimport with resourcePath res:\/\/kept\.png imports it\./,
    kept,
  );
}

/**
 * resource_edit move with no editor, through the server and a real engine: a preview writes
 * nothing, and the move of a directory holding a global class leaves the class cache naming it at
 * its new path and every changed script compiling in a fresh engine. Needs no editor, which the
 * other resource_edit ops do.
 */
export async function testAMoveWithNoEditorLeavesTheProjectLoading(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('move without an editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-move-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-move-engine-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Move"\nrun/main_scene="res://main.tscn"\n',
  );
  mkdirSync(join(project, 'lib'));
  writeFileSync(
    join(project, 'lib', 'told.gd'),
    'class_name Told\nextends Node\n\nconst HELPER := preload("helper.gd")\n',
  );
  writeFileSync(join(project, 'lib', 'helper.gd'), 'extends RefCounted\n');
  writeFileSync(
    join(project, 'user.gd'),
    'extends Node\n\nconst SCRIPT := preload("res://lib/told.gd")\n\nvar typed: Told = SCRIPT.new()\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://lib/told.gd" id="1_told"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1_told")\n',
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const move = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'resource_edit', arguments: { op: 'move', projectPath: project, ...args } },
      240_000,
    );
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    const uid = readFileSync(join(project, 'lib', 'told.gd.uid'), 'utf8');
    await server.initialize('move-engine');

    const previewed = parseTextContent(
      await move({ resourcePath: 'res://lib', newPath: 'res://code/lib', preview: true }),
    );
    assert.equal(get(previewed, 'preview'), true, JSON.stringify(previewed));
    assert.deepEqual(get(previewed, 'moved'), {
      from: 'res://lib',
      to: 'res://code/lib',
      files: 4,
      paths: [
        'res://code/lib/helper.gd',
        'res://code/lib/helper.gd.uid',
        'res://code/lib/told.gd',
        'res://code/lib/told.gd.uid',
      ],
    });
    assert.ok(
      existsSync(join(project, 'lib', 'told.gd')) && !existsSync(join(project, 'code')),
      'a preview writes nothing',
    );

    // A script with no uid yet gets one from the import pass, a file in the project nothing named.
    writeFileSync(join(project, 'late.gd'), 'extends Node\n');
    const moved = parseTextContent(await move({ resourcePath: 'res://lib', newPath: 'res://code/lib' }));
    assert.equal(get(moved, 'ok'), true, `the move did not settle: ${JSON.stringify(moved)}`);
    assert.ok(existsSync(join(project, 'late.gd.uid')), 'the import pass wrote one');
    assert.deepEqual(get(moved, 'writtenByImport'), ['res://late.gd.uid'], JSON.stringify(moved));
    assert.equal(get(moved, 'written'), true);
    assert.deepEqual(get(moved, 'compiled', 'failed'), [], JSON.stringify(get(moved, 'compiled')));
    assert.equal(get(moved, 'uidTable'), 'rebuilt by an import pass');
    assert.equal(
      readFileSync(join(project, 'code', 'lib', 'told.gd.uid'), 'utf8'),
      uid,
      'the UID moved with it',
    );
    assert.ok(!existsSync(join(project, 'lib')));
    const cache = readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8');
    assert.match(cache, /"class": &"Told",[\s\S]*?"path": "res:\/\/code\/lib\/told\.gd"/);
    assert.doesNotMatch(cache, /"res:\/\/lib\/told\.gd"/, 'the old path is gone from the cache');
    assert.match(readFileSync(join(project, 'main.tscn'), 'utf8'), /path="res:\/\/code\/lib\/told\.gd"/);
    assert.match(readFileSync(join(project, 'user.gd'), 'utf8'), /preload\("res:\/\/code\/lib\/told\.gd"\)/);

    const outside =
      textOf(await move({ resourcePath: 'res://main.tscn', newPath: join(project, '..', 'main.tscn') })) ??
      '';
    assert.match(outside, /outside the project/, outside);
    // Pointing projectPath elsewhere cannot help a file of this project go outside it.
    assert.match(
      outside,
      /Give newPath inside the project, relative to it, such as "scenes\/main\.tscn" or "res:\/\/scenes\/main\.tscn"\. The file goes only where the project is, so copy it elsewhere by hand afterwards/,
      outside,
    );
    assert.doesNotMatch(outside, /Point projectPath/, outside);
    assert.ok(existsSync(join(project, 'main.tscn')), 'and nothing was moved');
  } finally {
    await server.stop();
    sweep(project);
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
