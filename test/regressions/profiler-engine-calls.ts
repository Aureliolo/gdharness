import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, asNumber, get } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testACallThroughAnEngineMethodLeavesTheCallersSelfTime(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('engine method profile regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-profiled-native-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-profiled-native-rt-'));
  try {
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Native"\n' +
        '\n[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(
      join(project, 'dispatch.gd'),
      [
        'extends Node',
        '',
        '',
        'func inner() -> int:',
        '\tvar sum := 0',
        '\tfor i in 400000:',
        '\t\tsum += i % 7',
        '\treturn sum',
        '',
        '',
        // Typed, so the compiler calls callv by its method bind. On self it would be a dynamic call,
        // which the engine times whatever it profiles.
        'func outer() -> int:',
        '\tvar target: Object = self',
        '\treturn target.callv(&"inner", [])',
        '',
        '',
        'func _ready() -> void:',
        '\tvar sum := 0',
        '\tfor round in 10:',
        '\t\tsum += outer()',
        '\tprint(sum)',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'dispatch.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://dispatch.gd" id="1"]\n\n' +
        '[node name="Dispatch" type="Node"]\nscript = ExtResource("1")\n',
    );
    writeFileSync(
      join(project, 'looped.gd'),
      [
        'extends "res://dispatch.gd"',
        '',
        '',
        'func _ready() -> void:',
        '\tpass',
        '',
        '',
        'func _process(_delta: float) -> void:',
        '\touter()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'looped.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://looped.gd" id="1"]\n\n' +
        '[node name="Looped" type="Node"]\nscript = ExtResource("1")\n',
    );
    writeFileSync(
      join(project, 'relayed.gd'),
      [
        'extends "res://dispatch.gd"',
        '',
        '',
        'func relay() -> Variant:',
        '\tvar target: Object = self',
        '\treturn target.callv(&"outer", [])',
        '',
        '',
        'func _ready() -> void:',
        '\tfor round in 5:',
        '\t\trelay()',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'relayed.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://relayed.gd" id="1"]\n\n' +
        '[node name="Relayed" type="Node"]\nscript = ExtResource("1")\n',
    );
    const judged = (answered: string, outerCalls: number | null): void => {
      const profile: unknown = JSON.parse(answered);
      const rows = asArray(get(profile, 'functions'));
      const row = (name: string): unknown => rows.find((one) => get(one, 'function') === name);
      const inner = row('inner');
      const outer = row('outer');
      if (outerCalls !== null) {
        assert.deepEqual([get(inner, 'calls'), get(outer, 'calls')], [outerCalls, outerCalls], answered);
      }
      const innerSelf = asNumber(get(inner, 'selfMs'), `inner has a self time: ${answered}`);
      const outerSelf = asNumber(get(outer, 'selfMs'), `outer has a self time: ${answered}`);
      const outerEngine = asNumber(get(outer, 'engineMs'), `outer has engine time: ${answered}`);
      assert.ok(innerSelf > 20, `inner did the work: ${answered}`);
      assert.ok(
        outerSelf < innerSelf / 5,
        `outer's self time is its own, without the call through callv: ${answered}`,
      );
      assert.ok(
        outerEngine >= innerSelf * 0.9,
        `outer's call through callv is its engine time, inner's work included: ${answered}`,
      );
      assert.equal(get(inner, 'engineMs'), undefined, `inner calls no engine method: ${answered}`);
      assert.deepEqual(
        rows.map((one) => String(get(one, 'function'))).filter((name) => /callv|get_tree|quit/.test(name)),
        [],
        `no engine method is a row: ${answered}`,
      );
      const scriptMs = asNumber(get(profile, 'scriptMs'), `the profile sums its script time: ${answered}`);
      const startersSelf = rows
        .filter((one) => !['inner', 'outer'].includes(String(get(one, 'function'))))
        .map((one) => asNumber(get(one, 'selfMs'), `every row has a self time: ${answered}`))
        .reduce((sum, self) => sum + self, 0);
      assert.ok(scriptMs - startersSelf < innerSelf * 1.5, `scriptMs counts inner's work once: ${answered}`);
    };
    const server = new ServerProcess({
      env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    });
    try {
      await server.initialize('regression-test');
      const call = async (args: Record<string, unknown>): Promise<string> =>
        textOf(
          await server.request('tools/call', { name: 'editor_run', arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        ) ?? '';
      const started = await call({
        op: 'start',
        projectPath: project,
        scene: 'dispatch.tscn',
        headless: true,
        profile: true,
        engineCalls: true,
        runtimeWaitMs: 0,
      });
      assert.match(started, /"started": true/, started);
      const waited = await call({ op: 'wait', timeoutMs: 60_000 });
      assert.match(waited, /"running": false/, `the run ended: ${waited}`);
      const answered = await call({ op: 'profile', limit: 100 });
      assert.equal(get(JSON.parse(answered), 'complete'), true, answered);
      judged(answered, 10);

      const looped = await call({
        op: 'start',
        projectPath: project,
        scene: 'looped.tscn',
        headless: true,
        profile: true,
        engineCalls: true,
        runtimeWaitMs: 60_000,
      });
      assert.match(looped, /"started": true/, looped);
      let playing = '';
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        playing = await call({ op: 'profile', limit: 100 });
        if (Number(get(JSON.parse(playing), 'frames')) >= 20) {
          break;
        }
        await delay(250);
      }
      assert.equal(get(JSON.parse(playing), 'complete'), false, `read while it plays: ${playing}`);
      judged(playing, null);
      const stopped = await call({ op: 'stop' });
      assert.match(stopped, /"stopped": true/, stopped);

      const relayedStart = await call({
        op: 'start',
        projectPath: project,
        scene: 'relayed.tscn',
        headless: true,
        profile: true,
        engineCalls: true,
        runtimeWaitMs: 0,
      });
      assert.match(relayedStart, /"started": true/, relayedStart);
      const relayedWait = await call({ op: 'wait', timeoutMs: 60_000 });
      assert.match(relayedWait, /"running": false/, `the run ended: ${relayedWait}`);
      const relayed = await call({ op: 'profile', limit: 100 });
      const relayedRows = asArray(get(JSON.parse(relayed), 'functions'));
      const relayedInner = asNumber(
        get(
          relayedRows.find((one) => get(one, 'function') === 'inner'),
          'selfMs',
        ),
        `inner did the work: ${relayed}`,
      );
      const overstated = relayedRows.filter(
        (one) =>
          Number(get(one, 'engineMs') ?? 0) > Number(get(one, 'totalMs')) - Number(get(one, 'selfMs')) + 0.01,
      );
      assert.deepEqual(overstated, [], `no engine time beyond what the calls took: ${relayed}`);
      assert.ok(
        relayedRows.every((one) => Number(get(one, 'engineMs') ?? 0) < relayedInner * 1.5),
        `inner's work is in no row's engine time twice: ${relayed}`,
      );
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(runtimeDir);
  }
}

export async function testAProfiledRunTimesNoNativeCallsUnlessAsked(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('native call opt-in regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-profiled-optin-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-profiled-optin-rt-'));
  try {
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="OptIn"\n' +
        '\n[autoload]\n\nGdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    const scene = (name: string, body: string[]): void => {
      writeFileSync(join(project, `${name}.gd`), ['extends Node', '', '', ...body, ''].join('\n'));
      writeFileSync(
        join(project, `${name}.tscn`),
        `[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://${name}.gd" id="1"]\n\n[node name="Run" type="Node"]\nscript = ExtResource("1")\n`,
      );
    };
    scene('dispatch', [
      'func inner() -> int:',
      '\tvar sum := 0',
      '\tfor i in 400000:',
      '\t\tsum += i % 7',
      '\treturn sum',
      '',
      '',
      // Typed, so the compiler calls callv by its method bind, which only a native-timing profiler
      // takes out of the caller's self time.
      'func outer() -> int:',
      '\tvar target: Object = self',
      '\treturn int(target.callv(&"inner", []))',
      '',
      '',
      'func _ready() -> void:',
      '\tfor round in 5:',
      '\t\touter()',
      '\tget_tree().quit()',
    ]);
    scene('freeing', [
      'func _ready() -> void:',
      '\tfor i in 2000:',
      '\t\tvar o: Variant = Node.new()',
      '\t\to.free()',
      '\tprint("freed")',
      '\tget_tree().quit()',
    ]);
    const server = new ServerProcess({
      env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
    });
    try {
      await server.initialize('regression-test');
      const ask = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
        await server.request('tools/call', { name: 'editor_run', arguments: args }, ENGINE_CALL_TIMEOUT_MS);
      const call = async (args: Record<string, unknown>): Promise<string> => textOf(await ask(args)) ?? '';

      const refused = await ask({
        op: 'start',
        projectPath: project,
        scene: 'dispatch.tscn',
        headless: true,
        engineCalls: true,
      });
      const refusal = textOf(refused) ?? '';
      assert.equal(get(refused.result, 'isError'), true, `engineCalls alone is refused: ${refusal}`);
      assert.match(refusal, /profile: true/, `the refusal names what makes it work: ${refusal}`);

      const started = await call({
        op: 'start',
        projectPath: project,
        scene: 'dispatch.tscn',
        headless: true,
        profile: true,
        runtimeWaitMs: 0,
      });
      assert.match(started, /"started": true/, started);
      const waited = await call({ op: 'wait', timeoutMs: 60_000 });
      assert.match(waited, /"running": false/, `the run ended: ${waited}`);
      const answered = await call({ op: 'profile', limit: 100 });
      const profile: unknown = JSON.parse(answered);
      assert.equal(get(profile, 'complete'), true, answered);
      const rows = asArray(get(profile, 'functions'));
      assert.ok(rows.length > 0, `the run has rows: ${answered}`);
      assert.deepEqual(
        rows.filter((one) => get(one, 'engineMs') !== undefined),
        [],
        `no row carries engineMs without engineCalls: ${answered}`,
      );
      assert.match(
        String(get(profile, 'note')),
        /callv, stay in the caller's selfMs.*engineCalls: true/,
        `the note names engineCalls: ${answered}`,
      );

      const freed = await call({
        op: 'start',
        projectPath: project,
        scene: 'freeing.tscn',
        headless: true,
        profile: true,
        runtimeWaitMs: 0,
      });
      assert.match(freed, /"started": true/, freed);
      const freedWait = await call({ op: 'wait', timeoutMs: 60_000 });
      assert.match(freedWait, /"running": false/, `the run ended: ${freedWait}`);
      assert.equal(get(JSON.parse(freedWait), 'exitCode'), 0, `it ended cleanly: ${freedWait}`);
      assert.match(freedWait, /freed/, `the script reached its end: ${freedWait}`);
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
    sweep(runtimeDir);
  }
}
