import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { hook } from '../support/editor/hook.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, get } from '../support/json.js';

const PRESS_PAUSE = [
  'var dock = EditorInterface.get_base_control().get_tree().root.find_child("GdharnessStatusDock", true, false)',
  'var pause = dock.find_children("*", "CheckButton", true, false)[0]',
  'var folder = EditorInterface.get_resource_filesystem().get_filesystem().get_path()',
  'pause.button_pressed = true',
  'return [folder, pause.text, pause.button_pressed]',
].join('\n');

export async function testCodeWithNoSceneReachesTheEditorAndItsPauseSwitch({
  call,
  refusal,
  project,
}: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: 'res://pause-run.tscn' };
  await call('scene_create', { ...scene, rootNodeType: 'Node2D' });
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Button', nodeName: 'Press' });
  const marker = join(project, '.godot', 'gdharness', 'paused');
  const run = { projectPath: project, op: 'run', code: PRESS_PAUSE };
  const note = {
    projectPath: project,
    op: 'write_text',
    resourcePath: 'res://pause-note.md',
    content: 'a\n',
  };
  try {
    const pressed = await call('scene_node', run);
    assert.deepEqual(get(pressed, 'result'), ['res://', 'Pause agent', true], JSON.stringify(pressed));
    assert.ok(existsSync(marker), 'the switch leaves its file');

    for (const [tool, args] of [
      ['resource_edit', note],
      ['scene_node', run],
    ] as const) {
      assert.match(await refusal(tool, args), /the user paused the agent in the editor/);
    }
    const read = await call('scene_node', { ...scene, op: 'get', nodePath: 'Press' });
    assert.equal(get(read, 'nodeType'), 'Button', JSON.stringify(read));

    const released = await hook(project, { op: 'unpause' });
    assert.equal(get(released, 'paused'), false, JSON.stringify(released));
    assert.ok(!existsSync(marker), 'turning the switch off takes its file away');
    assert.equal(get(await call('resource_edit', note), 'ok'), true);
  } finally {
    if (existsSync(marker)) {
      await hook(project, { op: 'unpause' }).finally(() => {
        rmSync(marker, { force: true });
      });
    }
  }

  const player = { ...scene, playerNodePath: 'Broken' };
  await call('scene_node', { ...scene, op: 'add', nodeType: 'AnimationPlayer', nodeName: 'Broken' });
  await call('scene_animation', { ...player, op: 'create', animationName: 'lost', length: 1 });
  await call('scene_node', { ...scene, op: 'add', nodeType: 'Node2D', nodeName: 'Gone' });
  for (const nodePath of ['Press', 'Gone']) {
    await call('scene_animation', {
      ...player,
      op: 'add_track',
      animationName: 'lost',
      track: { type: 'property', nodePath, property: 'modulate', keyframes: [] },
    });
  }
  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Gone' });
  await hook(project, { op: 'open', path: scene.scenePath });
  const lost = await call('scene_animation', { ...player, op: 'read', animationName: 'lost' });
  assert.equal(get(lost, 'readBy'), 'the editor', 'the open editor read it');
  assert.deepEqual(
    asArray(get(lost, 'tracks')).map((track) => get(track, 'missing')),
    [undefined, 'node Gone'],
    JSON.stringify(lost),
  );
}
