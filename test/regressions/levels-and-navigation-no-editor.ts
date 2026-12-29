import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asNumber, get } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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
      '[sub_resource type="NavigationMesh" id="NavigationMesh_w"]\ngeometry_source_geometry_mode = 1\ngeometry_source_group_name = &"floors"\n',
      '[sub_resource type="NavigationMesh" id="NavigationMesh_e"]\ngeometry_source_geometry_mode = 2\ngeometry_source_group_name = &"floors"\n',
      '[node name="Arena" type="Node3D"]\n',
      '[node name="Sun" type="DirectionalLight3D" parent="."]\n',
      '[node name="Leaning" type="Node3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0.5, 1, 0, 0, 0, 1, 0, 0, 0)\n',
      '[node name="Crate" type="RigidBody3D" parent="."]\n',
      '[node name="Post" type="StaticBody3D" parent="."]\n',
      '[node name="Hinge" type="HingeJoint3D" parent="."]\n',
      '[node name="Paths" type="NavigationRegion3D" parent="."]\n',
      '[node name="Ground" type="MeshInstance3D" parent="Paths"]\nmesh = SubResource("PlaneMesh_p")\n',
      '[node name="Solid" type="NavigationRegion3D" parent="."]\nnavigation_mesh = SubResource("NavigationMesh_s")\n',
      '[node name="Slab" type="StaticBody3D" parent="Solid"]\n',
      '[node name="Shape" type="CollisionShape3D" parent="Solid/Slab"]\nshape = SubResource("BoxShape3D_b")\n',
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
    'marker.gd':
      'extends Node2D\n\n\nfunc _ready() -> void:\n\tFileAccess.open("res://ran.txt", FileAccess.WRITE).store_string("ran")\n',
    'region.gd': 'extends NavigationRegion2D\n',
    'walled.tscn': [
      '[gd_scene format=3]\n',
      '[ext_resource type="Script" path="res://marker.gd" id="1_m"]\n',
      '[ext_resource type="Script" path="res://region.gd" id="2_r"]\n',
      `[sub_resource type="NavigationPolygon" id="NavigationPolygon_a"]\noutlines = Array[PackedVector2Array]([${square(512)}])\n`,
      '[sub_resource type="RectangleShape2D" id="RectangleShape2D_b"]\nsize = Vector2(64, 64)\n',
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
      '[node name="Crate" type="StaticBody2D" parent="."]\n',
    ].join('\n'),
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
    const none = textOf(await set('Sparks', { amount: 0 })) ?? '';
    assert.ok(
      none.startsWith(
        'GPUParticles2D.amount was given 0 and holds 8 after it was set: the engine changed or refused the value, so nothing was written.',
      ),
      none,
    );
    assert.equal(none.split('Amount of particles cannot be smaller than 1.').length - 1, 1, none);
    assert.equal(readFileSync(join(project, 'walled.tscn'), 'utf8'), before, 'nothing refused was written');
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

interface NavigationBakeFixture {
  set: (nodePath: string, properties: Record<string, unknown>) => Promise<JsonRpcMessage>;
  bake: (scenePath: string, nodePath: string) => Promise<JsonRpcMessage>;
  polygonsIn: (saved: string, after: string) => number;
  project: string;
}

async function bakeOfAWalledRegion(fixture: NavigationBakeFixture): Promise<void> {
  const { set, bake, polygonsIn, project } = fixture;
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
  assert.ok(polygons > 1, `the wall is carved out of the square: ${textOf(walled) ?? ''}`);
  assert.equal(polygonsIn(saved, 'id="NavigationPolygon_a"'), polygons, 'the file holds what was answered');
  assert.equal(existsSync(join(project, 'ran.txt')), false, "and the scene's script did not run for it");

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
  assert.equal(
    get(parseTextContent(plain), 'note'),
    "No obstacle was read from the region's children (source mode SOURCE_GEOMETRY_ROOT_NODE_CHILDREN), so all the outlines enclose is walkable, less the agent_radius 10.0 kept from their edges. Crate (a StaticBody2D) is outside what was read. The bake reads a node elsewhere when it is in the group navigation_polygon_source_geometry_group and navigation_polygon/source_geometry_mode is SOURCE_GEOMETRY_GROUPS_WITH_CHILDREN. It also reads a node moved under the region.",
    textOf(plain) ?? '',
  );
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

export async function testA3DLevelIsBuiltWithNoEditor(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('3D level building regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-build-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-build-rt-'));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Built"\n',
    'kit.tscn': [
      '[gd_scene format=3]\n',
      '[sub_resource type="BoxMesh" id="BoxMesh_a"]\nsize = Vector3(2, 2, 2)\n',
      '[sub_resource type="BoxShape3D" id="BoxShape3D_a"]\nsize = Vector3(2, 2, 2)\n',
      '[node name="Kit" type="Node3D"]\n',
      '[node name="Wall" type="MeshInstance3D" parent="."]\nmesh = SubResource("BoxMesh_a")\n',
      '[node name="Body" type="StaticBody3D" parent="Wall"]\n',
      '[node name="Shape" type="CollisionShape3D" parent="Wall/Body"]\nshape = SubResource("BoxShape3D_a")\n',
      '[node name="Spawn" type="Marker3D" parent="."]\n',
    ].join('\n'),
    'level.tscn': [
      '[gd_scene format=3]\n',
      '[sub_resource type="PlaneMesh" id="PlaneMesh_g"]\nsize = Vector2(8, 8)\n',
      '[node name="Level" type="Node3D"]\n',
      '[node name="Grid" type="GridMap" parent="."]\n',
      '[node name="Ground" type="MeshInstance3D" parent="."]\nmesh = SubResource("PlaneMesh_g")\n',
      '[node name="Rocks" type="MultiMeshInstance3D" parent="."]\n',
      '[node name="Block" type="CSGBox3D" parent="."]\n',
      '[node name="Hole" type="CSGSphere3D" parent="Block"]\noperation = 2\n',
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
    await call('scene_node', { scenePath: 'level.tscn', ...args });
  const answer = (message: JsonRpcMessage): unknown => {
    said.push(textOf(message) ?? '');
    return parseTextContent(message);
  };
  const said: string[] = [];
  const cell = (x: number): Record<string, number> => ({ x, y: 0, z: 0 });
  try {
    await server.initialize('regression-test');

    assert.match(
      textOf(
        await node({ op: 'set_gridmap_cells', nodePath: 'Grid', gridCells: [{ coords: cell(0), item: 0 }] }),
      ) ?? '',
      /Grid has no MeshLibrary.*create_mesh_library.*Nothing was written/,
    );
    const library = answer(
      await call('resource_edit', {
        op: 'create_mesh_library',
        resourcePath: 'res://kit.meshlib.tres',
        scenePath: 'res://kit.tscn',
      }),
    );
    assert.deepEqual(get(library, 'items'), [{ item: 0, name: 'Wall', mesh: 'BoxMesh', shapes: 1 }]);
    assert.deepEqual(get(library, 'skipped'), ['Spawn']);

    answer(
      await node({ op: 'set', nodePath: 'Grid', properties: { mesh_library: 'res://kit.meshlib.tres' } }),
    );
    const painted = answer(
      await node({
        op: 'set_gridmap_cells',
        nodePath: 'Grid',
        gridCells: [
          { coords: cell(0), to: cell(3), item: 0 },
          { coords: cell(1), item: -1 },
          { coords: cell(2), item: 0, yaw: 90 },
        ],
      }),
    );
    assert.deepEqual(
      [get(painted, 'placed'), get(painted, 'erased'), get(painted, 'cellCount')],
      [3, 1, 3],
      said.at(-1),
    );
    const grid = answer(await node({ op: 'get', nodePath: 'Grid' }));
    assert.equal(get(grid, 'cellCount'), 3, said.at(-1));
    assert.match(said.at(-1) ?? '', /"name":\s*"Wall"/);
    assert.match(
      textOf(
        await node({ op: 'set_gridmap_cells', nodePath: 'Grid', gridCells: [{ coords: cell(9), item: 7 }] }),
      ) ?? '',
      /no item 7\. It has 0 Wall/,
    );

    for (const refreshed of [false, true]) {
      const solid = answer(await node({ op: 'add_collision', nodePath: 'Ground' }));
      assert.deepEqual(
        [get(solid, 'collisionPath'), get(solid, 'shapeType'), get(solid, 'refreshed')],
        ['Ground/GroundBody/GroundShape', 'ConcavePolygonShape3D', refreshed],
        said.at(-1),
      );
    }

    const scattered = answer(
      await node({
        op: 'set_multimesh',
        nodePath: 'Rocks',
        mesh: 'Ground',
        scatter: { count: 20, seed: 4, onNodePath: 'Ground', alignToNormal: true },
      }),
    );
    assert.equal(get(scattered, 'instanceCount'), 20, said.at(-1));
    const size = (axis: string): number => asNumber(get(scattered, 'originBounds', 'size', axis));
    assert.ok(size('x') > 1 && size('x') <= 8 && size('y') === 0, said.at(-1));
    assert.equal(get(answer(await node({ op: 'get', nodePath: 'Rocks' })), 'instanceCount'), 20);
    assert.match(readFileSync(join(project, 'level.tscn'), 'utf8'), /buffer = PackedFloat32Array\(/);

    const baked = answer(await node({ op: 'bake_csg', nodePath: 'Block' }));
    assert.equal(get(baked, 'meshPath'), 'BlockMesh', said.at(-1));
    assert.ok(asNumber(get(baked, 'mesh', 'surfaces', 0, 'triangles')) > 12, said.at(-1));

    const facts = answer(await node({ op: 'get', nodePath: 'Ground' }));
    assert.deepEqual(get(facts, 'meshFacts', 'aabb', 'size'), { x: 8, y: 0, z: 8 }, said.at(-1));
    assert.deepEqual(get(facts, 'meshFacts', 'problems'), ['surface 0 has no material'], said.at(-1));
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}
