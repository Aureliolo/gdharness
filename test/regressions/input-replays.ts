import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get } from '../support/json.js';
import { PROBE_SCENE_HEAD, withAHeadlessProbeGame } from '../support/regression/probe-game.js';
import { sweep } from '../support/sweep.js';

const GAME = [
  'extends Control',
  '',
  'var seen: Array[String] = []',
  'var draws: Array[int] = []',
  'var home: String = ProjectSettings.globalize_path("res://")',
  '@onready var field: LineEdit = $Field',
  '',
  '',
  'func _input(event: InputEvent) -> void:',
  '\tif event is InputEventKey or event is InputEventAction:',
  '\t\tif seen.is_empty():',
  '\t\t\tset_meta("first", Engine.get_process_frames())',
  '\t\tvar since: int = Engine.get_process_frames() - int(get_meta("first"))',
  '\t\tseen.append("%d %s" % [since, event.as_text()])',
  '\t\tdraws.append(randi())',
  '',
].join('\n');

const SCENE = `${PROBE_SCENE_HEAD}[node name="Field" type="LineEdit" parent="."]\noffset_right = 200.0\noffset_bottom = 40.0\n`;

export async function testARecordingReplaysOnTheSameFramesInAFreshRun(): Promise<void> {
  const kept = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-recording-'));
  const file = join(kept, 'bug.jsonl').replaceAll('\\', '/');
  try {
    await withAHeadlessProbeGame('replay', SCENE, { 'main.gd': GAME }, async (call, said) => {
      const read = async (property: string): Promise<unknown> =>
        get(await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property }), 'value');
      const recording = await call('runtime_input', { op: 'record', file, seed: 7 });
      assert.equal(get(recording, 'seed'), 7, JSON.stringify(recording));
      await call('runtime_input', { op: 'click', nodePath: '/root/Main/Field' });
      await call('runtime_input', { op: 'text', text: 'ab' });
      await call('runtime_wait', { op: 'frames', frames: 20 });
      assert.match(await said('runtime_invoke', { op: 'freeze' }), /A recording is running/);
      await call('runtime_input', { op: 'action', action: 'ui_down', holdFrames: 5 });
      const saved = await call('runtime_input', { op: 'save_recording' });
      assert.equal(get(saved, 'type'), 'recording_saved', JSON.stringify(saved));
      assert.ok(existsSync(file), JSON.stringify(saved));
      const seen = await read('seen');
      const draws = await read('draws');
      assert.match(JSON.stringify(seen), /Down/, readFileSync(file, 'utf8'));
      const typed = await read('field:text');
      assert.equal(typed, 'ab');

      const project = await read('home');
      await call('editor_run', { projectPath: project, op: 'stop' });
      await call('editor_run', { projectPath: project, op: 'start', headless: true });
      await call('runtime_invoke', { op: 'freeze' });
      assert.match(await said('runtime_input', { op: 'replay', file }), /runtime_invoke resume first/);
      const counted = { op: 'sequence', steps: [{ frames: 1 }] };
      assert.match(await said('runtime_input', counted), /runtime_invoke resume first/);
      await call('runtime_invoke', { op: 'resume' });
      const replayed = await call('runtime_input', { op: 'replay', file });
      assert.equal(get(replayed, 'events'), get(saved, 'events'), JSON.stringify(replayed));
      assert.deepEqual(await read('seen'), seen, readFileSync(file, 'utf8'));
      assert.deepEqual(await read('draws'), draws);
      assert.equal(await read('field:text'), typed);

      await call('editor_run', { projectPath: project, op: 'stop' });
      await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        env: { GDHARNESS_REPLAY: file },
      });
      await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'field:text',
        value: typed,
      });
      await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'seen:size()',
        value: Array.isArray(seen) ? seen.length : 0,
      });
      assert.deepEqual(await read('seen'), seen);
    });
  } finally {
    sweep(kept);
  }
}
