import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS, stopItsRun } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

export async function testAHeadlessAccessibilityReadNamesWhatItNeeds(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('headless accessibility regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(join(project, 'main.gd'), 'extends Node\n');
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const asked = async (): Promise<string> => {
        const started = await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: {
              projectPath: project,
              op: 'start',
              headless: true,
              args: ['--stay'],
              runtimeWaitMs: 30_000,
            },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.equal(get(parseTextContent(started), 'runtime', 'listening'), true, textOf(started) ?? '');
        const said =
          textOf(
            await server.request(
              'tools/call',
              { name: 'runtime_inspect', arguments: { op: 'accessibility' } },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          ) ?? '';
        await stopItsRun(server);
        return said;
      };

      const atAuto = await asked();
      assert.match(
        atAuto,
        /^A headless run has no window, so a screen reader is told nothing: start the run with headless: false and engineArgs \["--accessibility", "always"\], since this project's accessibility\/general\/accessibility_support is auto/,
        atAuto,
      );
      const settings = join(project, 'project.godot');
      writeFileSync(
        settings,
        `${readFileSync(settings, 'utf8')}\n[accessibility]\n\ngeneral/accessibility_support=1\n`,
      );
      const atAlways = await asked();
      assert.match(
        atAlways,
        /^A headless run has no window, so a screen reader is told nothing: start the run with headless: false\.$/m,
        atAlways,
      );
    },
    { realAddon: true, engine },
  );
}
