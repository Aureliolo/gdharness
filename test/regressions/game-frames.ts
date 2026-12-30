import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asNumber, get } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

export async function testARecordedStretchNamesTheSlowFrameAndLeavesOutAFrozenClock(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('frame record regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(
        join(project, 'main.gd'),
        [
          'extends Node',
          '',
          'var _stalling: bool = false',
          '',
          '',
          'func stall() -> void:',
          '\t_stalling = true',
          '',
          '',
          'func _process(_delta: float) -> void:',
          '\tif not _stalling:',
          '\t\treturn',
          '\t_stalling = false',
          '\tfor i: int in 30:',
          '\t\tadd_child(Node2D.new())',
          '\tOS.delay_msec(300)',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        const said =
          textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
        try {
          return JSON.parse(said);
        } catch {
          return said;
        }
      };
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 30_000,
      });
      assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));

      const pending = await call('runtime_inspect', { op: 'metrics', seconds: 3, timeoutMs: 200 });
      const requestId = get(pending, 'requestId');
      assert.equal(typeof requestId, 'number', JSON.stringify(pending));
      await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'stall' });
      await call('runtime_wait', { op: 'seconds', seconds: 3.5 });
      const record = await call('runtime_invoke', { op: 'result', requestId });
      const said = JSON.stringify(record);
      assert.ok(asNumber(get(record, 'frame_time_worst')) >= 0.3, said);
      assert.ok(asNumber(get(record, 'frame_time_median')) < 0.3, said);
      assert.equal(get(record, 'slowest', 0, 'nodes_added'), 30, said);
      assert.equal(get(record, 'slowest', 0, 'added', 'Node2D'), 30, said);
      assert.equal(typeof get(record, 'max_fps'), 'number', said);
      assert.match(String(get(record, 'note')), /Headless run/, said);

      await call('runtime_invoke', { op: 'freeze' });
      const still = await call('runtime_inspect', { op: 'metrics', seconds: 0.5 });
      assert.equal(get(still, 'frames'), 0, JSON.stringify(still));
      assert.equal(get(still, 'frame_time_worst'), null, JSON.stringify(still));
      assert.ok(asNumber(get(still, 'frozen_seconds_left_out')) > 0.3, JSON.stringify(still));
      await call('runtime_invoke', { op: 'resume' });

      const counted = await call('runtime_inspect', { op: 'metrics', frames: 10 });
      assert.equal(get(counted, 'frames'), 10, JSON.stringify(counted));
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}
