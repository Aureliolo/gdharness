import assert from 'node:assert/strict';
import { hook } from '../support/editor/hook.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, get } from '../support/json.js';

export async function testEditorSettingsMessagesAndThePanel({
  call,
  refusal,
  project,
}: Editor): Promise<void> {
  const settings = async (op: string, more: Record<string, unknown>): Promise<unknown> =>
    await call('project_settings', { projectPath: project, scope: 'editor', op, ...more });

  const size = 'text_editor/behavior/indent/size';
  const was = get(await settings('get', { setting: size }), 'value');
  const wrote = await settings('set', { setting: size, value: 7 });
  assert.deepEqual([get(wrote, 'old_value'), get(wrote, 'new_value')], [was, 7]);
  assert.match(String(get(wrote, 'note')), /every project/);
  assert.equal(get(await settings('get', { setting: size }), 'value'), 7);
  await settings('set', { setting: size, value: was });

  const kind = 'text_editor/behavior/indent/type';
  const named = await settings('set', { setting: kind, value: 'Spaces' });
  assert.equal(get(named, 'new_value'), 1, 'a choice is set by its name');
  await settings('set', { setting: kind, value: get(named, 'old_value') });

  const listed = asArray(get(await settings('get', { prefix: 'text_editor/behavior/indent/' }), 'settings'));
  assert.ok(listed.some((one) => get(one, 'setting') === size));
  assert.match(
    await refusal('project_settings', {
      projectPath: project,
      scope: 'editor',
      op: 'set',
      setting: 'text_editor/nothing',
      value: 1,
    }),
    /no setting text_editor\/nothing.*a prefix, such as text_editor\//,
  );

  const shown = await call('editor_launch', {
    projectPath: project,
    op: 'message',
    message: 'Checked',
    severity: 'warning',
  });
  assert.deepEqual([get(shown, 'shown'), get(shown, 'severity')], ['Checked', 'warning']);
  for (const screen of ['3D', 'Script', '2D']) {
    assert.equal(
      get(await call('editor_launch', { projectPath: project, op: 'main_screen', screen }), 'screen'),
      screen,
    );
  }

  const panel = await hook(project, {
    op: 'panel',
    project: 'C:/Users/Some One/game/',
    home: 'C:/Users/Some One',
    text: 'at C:\\Users\\Some One\\game\\a.gd, C:/Users/Some One/x and /opt/my tools/godot from res://a.gd ws://127.0.0.1:1',
  });
  assert.equal(
    get(panel, 'scrubbed'),
    'at <project>/a.gd, <home>/x and <path> from res://a.gd ws://127.0.0.1:1',
  );
  const report = String(get(panel, 'report'));
  assert.match(report, /^gdharness editor report\nServer: \d+\.\d+\.\d+\n/);
  assert.match(report, /- failed project_settings set: The editor has no setting text_editor\/nothing/);
  assert.match(report, /- ok editor_launch message/);
  assert.equal(report.match(/- ok editor_launch main_screen/g)?.length, 3, report);
  assert.ok(!report.includes(project.replaceAll('\\', '/')), 'no project folder');
}
