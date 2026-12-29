import assert from 'node:assert/strict';
import { withStdioServer } from '../support/regression/stdio-server.js';

export async function testTheEditorsSelectionWithoutAnEditorSaysHowToGetOne(): Promise<void> {
  await withStdioServer(async (call) => {
    const said = await call('editor_launch', { op: 'selection', projectPath: process.cwd() });
    assert.match(said, /^Editor not connected/);
    assert.match(said, /editor_launch/);
    const setting = await call('project_settings', {
      op: 'get',
      projectPath: process.cwd(),
      scope: 'editor',
      setting: 'interface/editor/display_scale',
    });
    assert.match(setting, /^Editor not connected/);
  });
}
