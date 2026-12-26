import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processTree, whyTheProcessTreeFailed } from '../../src/process-children.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testACancelledCallEndsTheEngineItStarted(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('cancelled call regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-cancelled-'));
  const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
  const ours = async (): Promise<number[]> => {
    const tree = await processTree();
    assert.ok(
      tree !== undefined,
      `the platform should list its processes for this to prove anything: ${whyTheProcessTreeFailed() ?? 'no reason recorded'}`,
    );
    return [...tree].filter(([, one]) => one.command.includes(project)).map(([pid]) => pid);
  };
  let seen: number[] = [];
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Cancelled"\n' +
        'run/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'hold.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tOS.delay_msec(120000)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://hold.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    await server.initialize('regression-test');

    const id = server.nextRequestId;
    void server
      .request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: project, op: 'check', timeoutMs: 110_000 } },
        130_000,
      )
      .catch(() => {
        // Cancelled, not answered
      });
    for (let waited = 0; waited < 30_000 && seen.length === 0; waited += 500) {
      await delay(500);
      seen = await ours();
    }
    assert.ok(seen.length > 0, 'the check should have started an engine on the fixture project');

    server.notify('notifications/cancelled', { requestId: id, reason: 'the caller stopped waiting' });
    let left = seen;
    for (let waited = 0; waited < 10_000 && left.length > 0; waited += 500) {
      await delay(500);
      left = await ours();
    }
    assert.deepEqual(
      left,
      [],
      `the engine should end with the call, not at its own timeout: pid ${seen.join(', ')}`,
    );
  } finally {
    for (const pid of await ours()) {
      try {
        process.kill(pid);
      } catch {
        // Already gone
      }
    }
    await server.stop();
    sweep(project);
  }
}
