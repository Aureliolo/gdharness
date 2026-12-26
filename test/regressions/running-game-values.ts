import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testARunningGamesEnumIsSetByName(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('running enum regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-running-enum-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-running-enum-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Running enum"\n' +
      'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
      'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
  );
  writeFileSync(
    join(project, 'main.gd'),
    'extends Node\n\nenum Mood { CALM, BUSY, ANGRY }\n\n@export var mood: Mood = Mood.CALM\n' +
      '@export_range(0, 10) var level: int = 3\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  );
  cpSync(join('src', 'godot', 'addons', 'gdharness_runtime'), join(project, 'addons', 'gdharness_runtime'), {
    recursive: true,
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ said: string; answer: unknown }> => {
    const answered = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
    const said = textOf(answered) ?? JSON.stringify(answered);
    return { said, answer: get(answered, 'result', 'isError') === true ? null : parseTextContent(answered) };
  };
  const set = (property: string, value: unknown): Promise<{ said: string; answer: unknown }> =>
    call('runtime_invoke', { op: 'set', nodePath: '/root/Main', property, value });
  let started = false;
  try {
    await server.initialize('regression-test');
    const start = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    started = get(start.answer, 'started') === true;
    assert.ok(started, start.said);

    const angry = await set('mood', 'ANGRY');
    assert.deepEqual(
      [get(angry.answer, 'new_value'), get(angry.answer, 'outside_declared')],
      [2, undefined],
      `an enum takes the name of a value: ${angry.said}`,
    );
    const waited = await call('runtime_wait', {
      op: 'until',
      nodePath: '/root/Main',
      property: 'mood',
      value: 'angry',
      timeoutMs: 2_000,
    });
    assert.equal(get(waited.answer, 'met'), true, `and is waited for by it: ${waited.said}`);
    const furious = await set('mood', 'Furious');
    assert.equal(furious.answer, null, furious.said);
    assert.match(
      furious.said,
      /^\/root\/Main\.mood is an enum, and Furious is none of its values: send CALM \(0\), BUSY \(1\), ANGRY \(2\) by name or by number/,
      `a name none of its values has is refused naming them: ${furious.said}`,
    );
    const unwaited = await call('runtime_wait', {
      op: 'until',
      nodePath: '/root/Main',
      property: 'mood',
      value: 'Furious',
      timeoutMs: 500,
    });
    assert.match(unwaited.said, /Furious is none of its values: send CALM \(0\)/, unwaited.said);

    const within = await set('level', 5);
    assert.deepEqual(
      [get(within.answer, 'new_value'), get(within.answer, 'outside_declared')],
      [5, undefined],
      `a value inside the range says nothing more: ${within.said}`,
    );
    const past = await set('level', 11);
    assert.equal(get(past.answer, 'new_value'), 11, past.said);
    assert.match(
      text(get(past.answer, 'outside_declared')),
      /^11 is outside the range level declares, 0 to 10, which the inspector holds it to\. The engine stores it as given\.$/,
      `a value past the range is written and said to be: ${past.said}`,
    );
    const unnamed = await set('mood', 7);
    assert.match(
      text(get(unnamed.answer, 'outside_declared')),
      /^7 is none of the values mood declares: CALM \(0\), BUSY \(1\), ANGRY \(2\)\.$/,
      `as is a number no value of the enum has: ${unnamed.said}`,
    );
    const until = async (property: string, value: unknown): Promise<{ answer: unknown; said: string }> =>
      await call('runtime_wait', { op: 'until', nodePath: '/root/Main', property, value, timeoutMs: 500 });
    const unnamedWait = await until('mood', 7);
    assert.deepEqual(
      [get(unnamedWait.answer, 'met'), get(unnamedWait.answer, 'outside_declared')],
      [true, '7 is none of the values mood declares: CALM (0), BUSY (1), ANGRY (2).'],
      `a wait for a number no value has says so: ${unnamedWait.said}`,
    );
    const pastWait = await until('level', 11);
    assert.match(
      text(get(pastWait.answer, 'outside_declared')),
      /^11 is outside the range level declares, 0 to 10, which the inspector holds it to\. The engine stores it as given\.$/,
      `as does one past the range: ${pastWait.said}`,
    );
    const namedWait = await until('mood', 'BUSY');
    assert.deepEqual(
      [
        get(namedWait.answer, 'met'),
        get(namedWait.answer, 'value'),
        get(namedWait.answer, 'outside_declared'),
      ],
      [false, 7, undefined],
      `a value of the enum says nothing more: ${namedWait.said}`,
    );
  } finally {
    if (started) {
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { op: 'stop' } },
        ENGINE_CALL_TIMEOUT_MS,
      );
    }
    await server.stop();
    sweep(project, runtimeDir);
  }
}
