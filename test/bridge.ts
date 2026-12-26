#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncSharedGdscript } from '../scripts/sync-shared-gd.js';
import { checksClassIntrospection } from './bridge/classes-and-search.js';
import { checksTheEditorBridge } from './bridge/editor-bridge.js';
import { checksGamesThatFailToAnswer } from './bridge/games-that-fail.js';
import { checksThePortOffers } from './bridge/mock-runtime.js';
import { BRIDGE_HOST, type BridgeRig, GODOT_PATH } from './bridge/rig.js';
import { checksNoGameRunning, checksTheMockRuntime } from './bridge/running-game.js';
import { checksTheHandshake, checksTheRefusals, checksTheToolList } from './bridge/server-surface.js';
import { type JsonRpcMessage, parseTextContent } from './support/json-rpc.js';
import { reservePort, ServerProcess } from './support/server.js';
import { sweep } from './support/sweep.js';

function createTestProjectFixture(): string {
  const projectPath = mkdtempSync(join(tmpdir(), 'gdharness-bridge-'));
  writeFileSync(
    join(projectPath, 'project.godot'),
    ['; Engine configuration file.', '', '[application]', 'config/name="Gdharness Bridge Test"', ''].join(
      '\n',
    ),
  );
  writeFileSync(
    join(projectPath, 'player.gd'),
    ['extends CharacterBody2D', '', 'func _ready():', '    pass', ''].join('\n'),
  );
  return projectPath;
}

async function main(): Promise<void> {
  syncSharedGdscript();
  const bridgePort = await reservePort();
  const projectPath = createTestProjectFixture();
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-runtime-'));
  const server = new ServerProcess({
    env: {
      GDHARNESS_DEBUG: '1',
      GDHARNESS_BRIDGE_PORT: String(bridgePort),
      GDHARNESS_BRIDGE_HOST: BRIDGE_HOST,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_RUNTIME_TIMEOUT_MS: '1500',
      ...(GODOT_PATH ? { GODOT_PATH } : {}),
    },
  });

  const call = async (name: string, args: unknown): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name, arguments: args }, 120_000);
  const payload = async (name: string, args: unknown): Promise<unknown> => {
    const response = await call(name, args);
    const parsed = parseTextContent(response);
    assert.ok(parsed !== null, `${name} should answer with JSON text, got ${JSON.stringify(response)}`);
    return parsed;
  };
  const rig: BridgeRig = { server, call, payload, projectPath, bridgePort, runtimeDir };

  try {
    await checksThePortOffers(rig);
    await checksTheHandshake(rig);
    await checksTheToolList(rig);
    await checksTheRefusals(rig);
    await checksClassIntrospection(rig);
    await checksNoGameRunning(rig);
    await checksTheMockRuntime(rig);
    await checksGamesThatFailToAnswer(rig);
    await checksTheEditorBridge(rig);
    console.log('bridge integration tests passed');
  } finally {
    await server.stop();
    sweep(projectPath);
    sweep(runtimeDir);
  }
}

await main();
