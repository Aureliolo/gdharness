import assert from 'node:assert/strict';
import { asArray, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { withASceneProject } from '../support/regression/scene-projects.js';

const ARENA =
  '[gd_scene load_steps=2 format=3]\n\n[sub_resource type="BoxMesh" id="1"]\nsize = Vector3(2, 4, 6)\n\n[node name="Arena" type="Node2D"]\nposition = Vector2(100, 50)\n\n' +
  '[node name="Wave" type="Node2D" parent="."]\nposition = Vector2(10, 0)\nscale = Vector2(2, 2)\n\n' +
  '[node name="EnemyA" type="Marker2D" parent="Wave" groups=["foes"]]\nposition = Vector2(5, 5)\n\n' +
  '[node name="EnemyB" type="Marker2D" parent="Wave" groups=["foes"]]\nposition = Vector2(35, 45)\n\n' +
  '[node name="Panel" type="Panel" parent="."]\noffset_left = 20.0\noffset_top = 30.0\n' +
  'offset_right = 60.0\noffset_bottom = 90.0\n\n' +
  '[node name="Lamp" type="Node3D" parent="."]\n\n' +
  '[node name="Crate" type="MeshInstance3D" parent="Lamp"]\nmesh = SubResource("1")\n';

export async function testASceneIsSearchedAndMeasured(): Promise<void> {
  await withASceneProject('scene find and measure', { 'arena.tscn': ARENA }, async ({ call }) => {
    const scenePath = 'res://arena.tscn';
    const read = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
      parseTextContent(await call(name, { scenePath, ...args }));
    const refused = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const answer = await call(name, { scenePath, ...args });
      return textOf(answer) ?? JSON.stringify(answer);
    };
    const paths = (answer: unknown): string[] =>
      asArray(get(answer, 'matches')).map((entry) => text(get(entry, 'path')));

    const foes = await read('scene_tree', { group: 'foes' });
    assert.deepEqual(paths(foes), ['Wave/EnemyA', 'Wave/EnemyB'], JSON.stringify(foes));
    assert.equal(get(foes, 'matchCount'), 2);
    assert.equal(get(foes, 'readFrom'), 'file');
    const named = await read('scene_tree', { namePattern: '*B', className: 'Node2D' });
    assert.deepEqual(paths(named), ['Wave/EnemyB'], JSON.stringify(named));

    const enemy = await read('scene_node', { op: 'get', nodePath: 'Wave/EnemyA', global: true });
    assert.deepEqual(get(enemy, 'global', 'position'), { _type: 'Vector2', x: 120, y: 60 });
    const panel = await read('scene_node', { op: 'get', nodePath: 'Panel', bounds: true });
    assert.deepEqual(get(panel, 'bounds', 'position'), { _type: 'Vector2', x: 120, y: 80 });
    assert.deepEqual(get(panel, 'bounds', 'size'), { _type: 'Vector2', x: 40, y: 60 });

    const measured = await read('scene_node', {
      op: 'measure',
      nodePath: 'Wave/EnemyA',
      toNodePath: 'Wave/EnemyB',
    });
    assert.equal(get(measured, 'distance'), 100, JSON.stringify(measured));
    assert.deepEqual(get(measured, 'offset'), { _type: 'Vector2', x: 60, y: 80 });

    const box = await read('scene_node', { op: 'get', nodePath: 'Lamp', bounds: true });
    assert.deepEqual(get(box, 'bounds', 'size'), { _type: 'Vector3', x: 2, y: 4, z: 6 }, JSON.stringify(box));

    const mixed = await refused('scene_node', { op: 'measure', nodePath: 'Lamp', toNodePath: 'Panel' });
    assert.match(mixed, /3D/, mixed);
    const unsaved = await refused('scene_tree', { from: 'editor' });
    assert.match(unsaved, /leave from out/, unsaved);
  });
}
