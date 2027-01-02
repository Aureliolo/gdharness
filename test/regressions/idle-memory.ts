import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GameLog } from '../../src/game-log.js';
import { textOf } from '../support/json-rpc.js';
import { CHATTY_A, chattyEngine } from '../support/regression/chatty-engine.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export function testAPackedLogAnswersAsItDidBefore(): void {
  const printed = [
    'first',
    'WARNING: careful',
    '   at: warn (res://a.gd:1)',
    ...Array.from({ length: 25_000 }, (_line, n) => `line ${String(n)} é 𝄞`),
    'SCRIPT ERROR: broke',
    '   at: f (res://a.gd:2)',
    '',
  ].join('\n');
  const log = (): GameLog => {
    const made = new GameLog();
    made.append('stdout', printed);
    made.select({ severity: 'warning', sinceLastCall: false, limit: 1 });
    made.finish();
    return made;
  };
  const kept = log();
  const packed = log();
  assert.equal(packed.pack(), true, 'it held something to pack');
  assert.equal(packed.pack(), false, 'and is not packed twice');
  for (const sinceLastCall of [true, false]) {
    const asked = { severity: 'info', sinceLastCall, limit: 100_000 } as const;
    assert.deepEqual(packed.select(asked), kept.select(asked));
  }
  assert.deepEqual(packed.all, kept.all);
  assert.equal(packed.count('error'), 1);
  assert.equal(packed.pack(), true, 'a log read again can be packed again');
}

export async function testAnIdleServerPacksAnEndedRunAndAnswersForItTheSame(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-idle-memory-'));
  writeTree(project, {
    'project.godot': '; Engine configuration file.\nconfig_version=5\n',
    'main.tscn': '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n',
  });
  const server = new ServerProcess({
    env: {
      GODOT_PATH: chattyEngine(),
      GDH_SUITES: `${CHATTY_A}:20000`,
      GDH_PRINT_TO: 'stdout',
      GDHARNESS_DEBUG: '1',
      GDHARNESS_IDLE_PACK_MS: '3000',
    },
  });
  try {
    await server.initialize('regression-test');
    const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
      textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
    const started = await call('editor_run', {
      op: 'start',
      projectPath: project,
      scene: 'res://main.tscn',
      headless: true,
      runtimeWaitMs: 60_000,
    });
    assert.match(started, /"started":true/);
    let before = await call('editor_output', { projectPath: project });
    for (let tries = 0; !before.includes('"running":false') && tries < 100; tries += 1) {
      await delay(200);
      before = await call('editor_output', { projectPath: project });
    }
    assert.match(before, /"running":false/);
    assert.match(before, /Statistics: 1 test cases/);
    for (let waited = 0; !server.stderr.includes('Packed the logs of 1') && waited < 20_000; waited += 200) {
      await delay(200);
    }
    assert.match(server.stderr, /Packed the logs of 1 ended runs/);
    assert.equal(await call('editor_output', { projectPath: project }), before);
  } finally {
    await server.stop();
    sweep(project);
  }
}
