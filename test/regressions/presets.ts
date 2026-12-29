import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE_PRESET_NAMES, RESOURCE_PRESET_NAMES, TRACK_PRESET_NAMES } from '../../src/presets.js';
import { get } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

// Every preset is applied by a real engine, which refuses a property or a value the class does not take.
export async function testEveryPresetIsWrittenByTheEngine(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('presets regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-presets-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-presets-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Presets"\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n\n[node name="Player" type="AnimationPlayer" parent="."]\n\n[node name="Logo" type="Sprite2D" parent="."]\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const node = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await call('scene_node', { scenePath: 'res://main.tscn', ...args });
  const answered = (message: JsonRpcMessage, field: string): void => {
    assert.ok(get(parseTextContent(message), field) !== undefined, textOf(message) ?? '');
  };
  try {
    await server.initialize('regression-test');

    for (const preset of NODE_PRESET_NAMES) {
      answered(await node({ op: 'add', nodeName: preset, preset }), 'properties');
    }
    const own = await node({ op: 'set', nodePath: 'fire_2d', preset: 'smoke_2d', properties: { amount: 7 } });
    assert.equal(get(parseTextContent(own), 'properties', 'amount'), 7, textOf(own) ?? '');
    assert.equal(get(parseTextContent(own), 'properties', 'lifetime'), 3, textOf(own) ?? '');

    const batched = await node({
      op: 'batch',
      preview: true,
      operations: [
        { op: 'add', nodeName: 'Smoke', preset: 'smoke_2d' },
        { op: 'set', nodePath: 'Smoke', preset: 'fire_2d', properties: { amount: 9 } },
      ],
    });
    assert.equal(
      get(parseTextContent(batched), 'results', 0, 'properties', 'lifetime'),
      3,
      textOf(batched) ?? '',
    );
    assert.equal(
      get(parseTextContent(batched), 'results', 1, 'properties', 'amount'),
      9,
      textOf(batched) ?? '',
    );

    for (const preset of RESOURCE_PRESET_NAMES) {
      answered(
        await call('resource_edit', { op: 'create', resourcePath: `res://${preset}.tres`, preset }),
        'properties',
      );
    }
    assert.match(readFileSync(join(project, 'flash.tres'), 'utf8'), /uniform float flash_amount/);

    const animation = { scenePath: 'res://main.tscn', playerNodePath: 'Player', animationName: 'in' };
    await call('scene_animation', { op: 'create', ...animation });
    for (const preset of TRACK_PRESET_NAMES) {
      answered(
        await call('scene_animation', {
          op: 'add_track',
          ...animation,
          animationName: 'in',
          preset,
          replaceKeys: true,
          track: { type: 'property', nodePath: 'Logo' },
        }),
        'keys',
      );
    }
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}
