import assert from 'node:assert/strict';
import { hook } from '../support/editor/hook.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, get, text } from '../support/json.js';

export async function testTheOpenSceneIsReadWithItsUnsavedChanges({ call, project }: Editor): Promise<void> {
  const scenePath = 'res://reading/open.tscn';
  const scene = { projectPath: project, scenePath };
  await call('scene_create', { ...scene, rootNodeType: 'Node2D' });
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Node2D', nodeName: 'Saved' });
  await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Saved',
    properties: { position: { x: 30, y: 40 } },
  });
  await hook(project, { op: 'edit', path: scenePath, node: 'Late' });
  await hook(project, { op: 'edit', path: scenePath, node: 'Loose', loose: true });
  const names = (answer: unknown): unknown[] =>
    asArray(get(answer, 'tree', 'children')).map((child) => get(child, 'name'));

  const held = await call('scene_tree', { ...scene, from: 'editor' });
  assert.equal(get(held, 'readFrom'), 'editor', text(held));
  assert.equal(get(held, 'unsavedInEditor'), true, text(held));
  assert.deepEqual(names(held), ['Saved', 'Late'], text(held));
  assert.deepEqual(get(held, 'notSaved'), [{ path: 'Loose', type: 'Node' }], text(held));
  const saved = await call('scene_tree', scene);
  assert.equal(get(saved, 'readFrom'), 'file', text(saved));
  assert.deepEqual(names(saved), ['Saved'], text(saved));

  const late = await call('scene_node', { ...scene, op: 'get', nodePath: 'Late', from: 'editor' });
  assert.equal(get(late, 'readFrom'), 'editor', text(late));
  const measured = await call('scene_node', {
    ...scene,
    op: 'measure',
    nodePath: '.',
    toNodePath: 'Saved',
    from: 'editor',
  });
  assert.equal(get(measured, 'distance'), 50, text(measured));
  const counted = { ...scene, op: 'run', code: 'return scene.get_children().map(func(n): return n.name)' };
  const ran = await call('scene_node', { ...counted, from: 'editor' });
  assert.equal(get(ran, 'readFrom'), 'editor', text(ran));
  assert.deepEqual(get(ran, 'result'), ['Saved', 'Late'], text(ran));
  await hook(project, { op: 'close_all' });
}
