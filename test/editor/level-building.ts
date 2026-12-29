import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileText, nodeBody } from '../support/editor/scene-reads.js';
import type { Editor } from '../support/editor/session.js';
import { asNumber, get } from '../support/json.js';

export async function testA3DLevelIsBuiltInTheEditor({ call, project }: Editor): Promise<void> {
  mkdirSync(join(project, 'level'), { recursive: true });
  writeFileSync(
    join(project, 'level', 'kit.tscn'),
    [
      '[gd_scene format=3]\n',
      '[sub_resource type="BoxMesh" id="BoxMesh_a"]\n',
      '[node name="Kit" type="Node3D"]\n',
      '[node name="Wall" type="MeshInstance3D" parent="."]\nmesh = SubResource("BoxMesh_a")\n',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'level', 'level.tscn'),
    [
      '[gd_scene format=3]\n',
      '[sub_resource type="PlaneMesh" id="PlaneMesh_g"]\nsize = Vector2(8, 8)\n',
      '[node name="Level" type="Node3D"]\n',
      '[node name="Grid" type="GridMap" parent="."]\n',
      '[node name="Ground" type="MeshInstance3D" parent="."]\nmesh = SubResource("PlaneMesh_g")\n',
      '[node name="Rocks" type="MultiMeshInstance3D" parent="."]\n',
      '[node name="Block" type="CSGBox3D" parent="."]\n',
    ].join('\n'),
  );
  await call('editor_rescan', { projectPath: project });
  await call('resource_edit', {
    projectPath: project,
    op: 'create_mesh_library',
    resourcePath: 'res://level/kit.tres',
    scenePath: 'res://level/kit.tscn',
  });
  const node = async (args: Record<string, unknown>): Promise<unknown> =>
    await call('scene_node', { projectPath: project, scenePath: 'res://level/level.tscn', ...args });
  await node({ op: 'set', nodePath: 'Grid', properties: { mesh_library: 'res://level/kit.tres' } });
  const painted = await node({
    op: 'set_gridmap_cells',
    nodePath: 'Grid',
    gridCells: [{ coords: { x: 0, y: 0, z: 0 }, to: { x: 1, y: 0, z: 1 }, item: 0 }],
  });
  assert.equal(get(painted, 'cellCount'), 4, JSON.stringify(painted));
  assert.equal(get(await node({ op: 'get', nodePath: 'Grid' }), 'cellCount'), 4);
  await node({ op: 'add_collision', nodePath: 'Ground', shape: 'box' });
  await node({
    op: 'set_multimesh',
    nodePath: 'Rocks',
    mesh: 'Ground',
    scatter: { count: 3, min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 1 } },
  });
  const baked = await node({ op: 'bake_csg', nodePath: 'Block' });
  assert.equal(asNumber(get(baked, 'mesh', 'surfaces', 0, 'triangles')), 12, JSON.stringify(baked));

  const saved = fileText(project, 'level/level.tscn');
  assert.match(nodeBody(saved, 'Grid'), /"cells": PackedInt32Array\(/);
  assert.match(nodeBody(saved, 'GroundShape'), /shape = SubResource\("BoxShape3D_/);
  assert.match(saved, /buffer = PackedFloat32Array\(/);
  assert.match(nodeBody(saved, 'BlockMesh'), /mesh = SubResource\("ArrayMesh_/);
}
