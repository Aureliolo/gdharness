import assert from 'node:assert/strict';
import { get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { resolveGodotPath, withAKinProject } from '../support/regression/scene-projects.js';

export async function testABatchOfSceneEditsIsWrittenWholeOrNotAtAll(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('scene batch regression skipped (Godot not found)');
    return;
  }
  await withAKinProject(godotPath, {}, async ({ files, call, written, fileOf }) => {
    const unchanged = (...paths: string[]): void => {
      for (const path of paths) {
        assert.equal(fileOf(path), files[path], `${path} is as it was`);
      }
    };
    const built = [
      { op: 'add', nodeName: 'Pips', nodeType: 'Node2D' },
      { op: 'add', parentNodePath: 'Pips', nodeName: 'Pip1', nodeType: 'Sprite2D' },
      { op: 'add', parentNodePath: 'Pips', nodeName: 'Pip2', nodeType: 'Sprite2D' },
      { op: 'set', match: { type: 'Sprite2D', name: 'Pip*' }, properties: { position: { x: 4, y: 0 } } },
    ];
    const batch = { op: 'batch', scenePath: 'main.tscn' };

    const refused = await call('scene_node', {
      ...batch,
      operations: [...built, { op: 'set', nodePath: 'Pips/Pip3', properties: { visible: false } }],
    });
    assert.match(
      textOf(refused) ?? '',
      /Nothing was written: operations\[4\] \(set\): .*Pips\/Pip3/,
      JSON.stringify(refused),
    );
    unchanged('main.tscn');

    const previewed = parseTextContent(
      await call('scene_node', { ...batch, operations: built, preview: true }),
    );
    assert.equal(get(previewed, 'preview'), true, JSON.stringify(previewed));
    assert.deepEqual(
      [0, 1].map((at) => get(previewed, 'results', 3, 'matched', at, 'nodePath')),
      ['Pips/Pip1', 'Pips/Pip2'],
      JSON.stringify(previewed),
    );
    unchanged('main.tscn');

    await written('scene_node', { ...batch, operations: built });
    assert.equal(
      fileOf('main.tscn').match(
        /name="Pip\d" type="Sprite2D" parent="Pips"[^\n]*\nposition = Vector2\(4, 0\)/g,
      )?.length,
      2,
      fileOf('main.tscn'),
    );

    const rename = { op: 'set', nodePath: 'Grain', properties: { name: 'Knot' } };
    const plank = { op: 'batch', scenePath: 'parts/plank.tscn' };
    await call('scene_node', { ...plank, operations: [rename, { op: 'delete', nodePath: 'Grain' }] });
    unchanged('parts/plank.tscn', 'wide_plank.tscn');
    const renamed = await written('scene_node', { ...plank, operations: [rename] });
    assert.ok(get(renamed, 'results', 0, 'followed'), JSON.stringify(renamed));
    assert.match(fileOf('wide_plank.tscn'), /\[node name="Knot" parent="\."/);
  });
}
