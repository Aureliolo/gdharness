import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asNumber, get } from '../json.js';
import { parseTextContent, textOf } from '../json-rpc.js';
import { MetProcesses } from '../met.js';
import { ServerProcess } from '../server.js';
import { sweep } from '../sweep.js';
import { ENGINE_CALL_TIMEOUT_MS, stopItsRun } from './played-games.js';
import { resolveGodotPath } from './scene-projects.js';

export async function withAHeadlessProbeGame(
  prefix: string,
  scene: string,
  files: Record<string, string>,
  body: (
    call: (tool: string, args: Record<string, unknown>) => Promise<unknown>,
    said: (tool: string, args: Record<string, unknown>) => Promise<string>,
  ) => Promise<void>,
): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log(`${prefix} regression skipped (Godot not found)`);
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), `gdharness-${prefix}-`));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), `gdharness-${prefix}-rt-`));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  const games = new MetProcesses();
  try {
    writeFileSync(
      join(project, 'project.godot'),
      `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Probe"\n` +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(join(project, 'main.tscn'), scene);
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(project, name), content);
    }
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    await server.initialize('regression-test');
    const started = parseTextContent(
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: project, op: 'start', headless: true } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
    await games.meet(asNumber(get(started, 'runtime', 'pid')));
    await body(
      async (tool, args) =>
        parseTextContent(
          await server.request('tools/call', { name: tool, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        ),
      async (tool, args) =>
        textOf(await server.request('tools/call', { name: tool, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ??
        '',
    );
    await stopItsRun(server);
  } finally {
    await games.end();
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

export const PROBE_SCENE_HEAD =
  '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
  '[node name="Main" type="Control"]\nscript = ExtResource("1")\n\n';
