import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hook } from '../support/editor/hook.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, get } from '../support/json.js';

export async function testTheOpenEditorIsReadAndDriven({ call, refusal, project }: Editor): Promise<void> {
  const room = 'res://workspace/room.tscn';
  const main = 'res://main.tscn';
  mkdirSync(join(project, 'workspace'));
  const file = join(project, 'workspace', 'room.tscn');
  writeFileSync(
    file,
    '[gd_scene format=3]\n\n[node name="Room" type="Node2D"]\n\n[node name="Door" type="Sprite2D" parent="."]\n',
  );
  writeFileSync(join(project, 'workspace', 'noted.gd'), 'extends Node\n\n\nfunc noted() -> void:\n\tpass\n');
  const editor = async (op: string, more: Record<string, unknown> = {}): Promise<unknown> =>
    await call('editor_launch', { projectPath: project, op, ...more });
  const refused = async (op: string, more: Record<string, unknown> = {}): Promise<string> =>
    await refusal('editor_launch', { projectPath: project, op, ...more });
  const tab = async (path: string): Promise<unknown> =>
    asArray(get(await editor('scenes'), 'scenes')).find((one) => get(one, 'scenePath') === path);

  await editor('open_scene', { scenePath: main });
  assert.equal(get(await editor('open_scene', { scenePath: room }), 'wasOpen'), false);
  assert.deepEqual(await tab(room), { scenePath: room, current: true, unsaved: false });

  await editor('open_scene', { scenePath: main });
  await editor('select', { scenePath: room, nodePaths: ['Door'] });
  const selection = await editor('selection');
  assert.equal(get(selection, 'scenePath'), room, 'select brought its scene to the front');
  assert.deepEqual(get(selection, 'nodes'), [{ nodePath: 'Door', type: 'Sprite2D' }]);
  assert.match(
    await refused('select', { nodePaths: ['Window'] }),
    /No node Window in .*scene_tree lists them/,
  );

  await hook(project, { op: 'edit', path: room, node: 'ByHand' });
  await editor('open_scene', { scenePath: main });
  assert.deepEqual(await tab(room), { scenePath: room, current: false, unsaved: true });
  assert.match(await refused('close_scene', { scenePath: room }), /pass discardUnsaved: true/);
  assert.notEqual(await tab(room), undefined, 'a refused close leaves the tab');

  const closed = await editor('close_scene', { scenePath: room, discardUnsaved: true });
  assert.equal(get(closed, 'discardedChanges'), true);
  assert.equal(get(closed, 'currentScene'), main, 'and the tab in front stays');
  assert.equal(await tab(room), undefined);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /ByHand/);

  const scriptPath = 'res://workspace/noted.gd';
  await editor('open_script', { scriptPath, line: 4, column: 6 });
  const shown = await editor('script');
  assert.deepEqual(
    [get(shown, 'scriptPath'), get(shown, 'line'), get(shown, 'column'), get(shown, 'lineText')],
    [scriptPath, 4, 6, 'func noted() -> void:'],
  );
  assert.ok(asArray(get(shown, 'openScripts')).includes(scriptPath), 'the script is among the open ones');
  assert.match(await refused('open_script', { scriptPath, line: 40 }), /so there is no line 40/);
}
