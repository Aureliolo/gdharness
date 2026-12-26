import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { asNumber, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { killTheTree } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay, isAlive } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testARunOutlivesItsServersTree(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('run outlives its server regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-outlives-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-outlives-runtime-'));
  const env = { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime };
  const first = new ServerProcess({ env });
  let second: ServerProcess | null = null;
  let game: number;
  const met = new MetProcesses();
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Outlives"\n' +
        'run/main_scene="res://main.tscn"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\n\nfunc _process(_delta: float) -> void:\n\tif FileAccess.file_exists("res://quit_now"):\n\t\tget_tree().quit(7)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    await first.initialize('regression-test');
    const started = await first.request(
      'tools/call',
      {
        name: 'editor_run',
        arguments: { projectPath: project, op: 'start', headless: true, runtimeWaitMs: 0 },
      },
      ENGINE_CALL_TIMEOUT_MS,
    );
    game = asNumber(get(parseTextContent(started), 'pid'));
    await met.meet(game);
    assert.ok(isAlive(game), `the run should be going: ${textOf(started)}`);

    const serverPid = first.child.pid;
    assert.ok(serverPid !== undefined, 'the server should have a pid');
    await killTheTree(serverPid);
    await delay(1_000);
    assert.equal(isAlive(serverPid), false, 'the tree kill should have ended the server');
    assert.ok(isAlive(game), `and left its run going: pid ${game}`);

    second = new ServerProcess({ env });
    await second.initialize('regression-test');
    writeFileSync(join(project, 'quit_now'), '');
    let answer: unknown = null;
    let said = '';
    for (let waited = 0; waited < 30_000; waited += 500) {
      const read = await second.request('tools/call', { name: 'editor_output', arguments: {} });
      said = textOf(read) ?? '';
      answer = parseTextContent(read);
      if (get(answer, 'running') === false) {
        break;
      }
      await delay(500);
    }
    assert.equal(get(answer, 'running'), false, `the run should have ended: ${said}`);
    assert.equal(
      get(answer, 'exitCode'),
      7,
      `and the next server should read the code its keeper wrote: ${said}`,
    );
  } finally {
    await met.end();
    await first.stop().catch(() => undefined);
    await second?.stop();
    sweep(project);
    sweep(runtime);
  }
}
