import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alive } from '../../src/alive.js';
import { asNumber, get } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { ENGINE_CALL_TIMEOUT_MS, stopItsRun } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

function everyFile(project: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of readdirSync(project, { recursive: true, withFileTypes: true })) {
    const path = join(name.parentPath, name.name);
    if (name.isFile() && !path.slice(project.length + 1).startsWith('.godot')) {
      files[path.slice(project.length + 1)] = readFileSync(path, 'base64');
    }
  }
  return files;
}

async function withAGameWithoutTheAddon(
  body: (
    call: (tool: string, args: Record<string, unknown>) => Promise<unknown>,
    pid: number,
    server: ServerProcess,
  ) => Promise<void>,
): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('game without the addon regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-bare-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-bare-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  const games = new MetProcesses();
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Bare"\nrun/main_scene="res://main.tscn"\n\n' +
        '[autoload]\n\nGame="*res://game.gd"\n\n[debug]\n\ngdscript/warnings/untyped_declaration=2\n',
    );
    writeFileSync(join(project, 'game.gd'), 'extends Node\n');
    writeFileSync(
      join(project, 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Node\n\nvar pressed: int = 0\n\n\nfunc _input(event: InputEvent) -> void:\n' +
        '\tif event is InputEventKey and event.is_pressed():\n\t\tpressed += 1\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    );
    const before = everyFile(project);
    await server.initialize('regression-test');
    const call = async (tool: string, args: Record<string, unknown>): Promise<unknown> =>
      parseTextContent(
        await server.request('tools/call', { name: tool, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
      );
    const started = await call('editor_run', { projectPath: project, op: 'start', headless: true });
    assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
    const pid = asNumber(get(started, 'runtime', 'pid'));
    await games.meet(pid);
    await body(call, pid, server);
    assert.deepEqual(everyFile(project), before);
  } finally {
    await games.end();
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

export async function testAGameWithoutTheAddonIsReadAndPressedAndLeavesTheProjectAsItWas(): Promise<void> {
  await withAGameWithoutTheAddon(async (call, _pid, server) => {
    const tree = JSON.stringify(await call('runtime_inspect', { op: 'tree', depth: 1 }));
    assert.match(tree, /"Game".*"GdharnessRuntime".*"Main"/s);
    await call('runtime_input', { op: 'key', keycode: 'D', pressed: true });
    const read = await call('runtime_inspect', {
      op: 'property',
      nodePath: '/root/Main',
      property: 'pressed',
    });
    assert.equal(get(read, 'value'), 1, JSON.stringify(read));
    await stopItsRun(server);
  });
}

export async function testAKilledGameWithoutTheAddonLeavesNothingInTheProject(): Promise<void> {
  await withAGameWithoutTheAddon(async (_call, pid) => {
    process.kill(pid);
    const until = Date.now() + 30_000;
    while (alive(pid) && Date.now() < until) {
      await delay(100);
    }
    assert.equal(alive(pid), false);
  });
}
