import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, asNumber, asString, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS, stopItsRun } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAWatchRecordsAPropertyEveryFrame(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('property watch regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-trace-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-trace-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Trace"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Control\n\nvar clock: float = 0.0\nvar jolting: bool = false\nvar found: Array[int] = []\n\n\n' +
        'func _process(delta: float) -> void:\n\tclock += delta\n' +
        '\tif jolting:\n\t\tEngine.time_scale = 3.0 if Engine.time_scale == 1.0 else 1.0\n\n\n' +
        'func slide() -> void:\n\tcreate_tween().tween_property($Toast, "position:x", 700.0, 1.0)\n\n\n' +
        'func drop() -> void:\n\t$Gone.queue_free()\n\n\n' +
        'func find_one() -> void:\n\tfound.append(found.size() + 1)\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Control"]\nscript = ExtResource("1")\n\n' +
        '[node name="Toast" type="Panel" parent="."]\noffset_left = 980.0\noffset_right = 1220.0\noffset_bottom = 40.0\n\n' +
        '[node name="Gone" type="Node2D" parent="."]\n',
    );
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      { recursive: true },
    );
    await server.initialize('regression-test');
    const call = async (
      name: string,
      args: Record<string, unknown>,
    ): Promise<{ parsed: unknown; said: string }> => {
      const response = await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
      return { parsed: parseTextContent(response), said: textOf(response) ?? '' };
    };
    const started = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
      engineArgs: ['--max-fps', '60'],
    });
    assert.equal(get(started.parsed, 'runtime', 'listening'), true, started.said);
    const watch = async (nodePath: string, property: string): Promise<number> => {
      const armed = await call('runtime_wait', { op: 'watch', nodePath, property });
      assert.equal(get(armed.parsed, 'type'), 'watching', armed.said);
      return asNumber(get(armed.parsed, 'watch'));
    };
    const recorded = async (id: number): Promise<{ parsed: unknown; said: string }> =>
      await call('runtime_wait', { op: 'recorded', watch: id });
    const changesOf = (answer: unknown): { frame: number; game_time: number; value: unknown }[] =>
      asArray(get(answer, 'changes')).map((one) => ({
        frame: asNumber(get(one, 'frame')),
        game_time: asNumber(get(one, 'game_time')),
        value: get(one, 'value'),
      }));

    const slid = await watch('/root/Main/Toast', 'position:x');
    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'slide' });
    const arrived = await call('runtime_wait', {
      op: 'until',
      nodePath: '/root/Main/Toast',
      property: 'position:x',
      value: 700,
    });
    assert.equal(get(arrived.parsed, 'met'), true, arrived.said);
    const slide = await recorded(slid);
    const along = changesOf(slide.parsed).map((one) => asNumber(one.value));
    assert.equal(along[0], 980, `the reading at arming comes first: ${slide.said}`);
    assert.equal(along.at(-1), 700, slide.said);
    const moving = changesOf(slide.parsed).slice(1);
    assert.ok(
      moving.filter((one) => asNumber(one.value) > 700).length >= 3,
      `the slide is seen partway: ${slide.said}`,
    );
    assert.deepEqual(
      moving.map((one) => one.frame - asNumber(moving[0]?.frame)),
      moving.map((_, index) => index),
      `one reading a frame, none skipped: ${slide.said}`,
    );
    for (const [index, one] of moving.entries()) {
      const before = moving[index - 1];
      if (before === undefined || asNumber(one.value) === 700) {
        continue;
      }
      const took = one.game_time - before.game_time;
      const rate = (asNumber(one.value) - asNumber(before.value)) / took;
      const most = 0.5 + 2 ** -14 / took;
      assert.ok(
        Math.abs(rate + 280) < most,
        `frame ${one.frame} moved at ${rate} a second over ${took} s: ${slide.said}`,
      );
    }
    assert.deepEqual(
      asArray(get(slide.parsed, 'calls')).map((one) => [
        get(one, 'call'),
        get(one, 'path'),
        get(one, 'method'),
      ]),
      [['runtime_invoke call', '/root/Main', 'slide']],
      slide.said,
    );
    assert.equal(
      asNumber(get(slide.parsed, 'calls', 0, 'frame')) + 1,
      moving[0]?.frame,
      `the slide moves on the reading after the call: ${slide.said}`,
    );
    const again = await recorded(slid);
    assert.match(
      again.said,
      new RegExp(`No property watch ${slid} is armed in this game: it was collected already`),
    );

    await call('runtime_invoke', { op: 'set', nodePath: '/root/Main', property: 'jolting', value: true });
    const clocked = await watch('/root/Main', 'clock');
    await call('runtime_wait', { op: 'frames', frames: 20 });
    await call('runtime_invoke', { op: 'set', nodePath: '/root/Main', property: 'jolting', value: false });
    await call('runtime_invoke', { op: 'set', nodePath: 'Engine', property: 'time_scale', value: 1 });
    const wrongWay = await call('runtime_wait', { op: 'signal', watch: clocked });
    assert.match(
      wrongWay.said,
      new RegExp(
        `Watch ${clocked} records /root/Main:clock, a property, and is collected with runtime_wait recorded`,
      ),
    );
    const clockAnswer = await recorded(clocked);
    const clock = changesOf(clockAnswer.parsed);
    assert.ok(clock.length >= 20, JSON.stringify(clock));
    const sets = asArray(get(clockAnswer.parsed, 'calls')).map((one) => ({
      call: get(one, 'call'),
      path: get(one, 'path'),
      property: get(one, 'property'),
      frame: asNumber(get(one, 'frame')),
    }));
    assert.deepEqual(
      sets.map(({ call: made, path, property }) => [made, path, property]),
      [
        ['runtime_invoke set', '/root/Main', 'jolting'],
        ['runtime_invoke set', 'Engine', 'time_scale'],
      ],
      clockAnswer.said,
    );
    assert.ok(
      (sets[0]?.frame ?? 0) >= 20 && (sets[1]?.frame ?? 0) >= (sets[0]?.frame ?? Number.POSITIVE_INFINITY),
      clockAnswer.said,
    );
    const atArming = asNumber(clock[0]?.value);
    for (const one of clock) {
      assert.ok(
        Math.abs(asNumber(one.value) - atArming - one.game_time) < 0.0002,
        `frame ${one.frame} was read at ${one.game_time}s of game time, and the game had been given ${asNumber(one.value) - atArming}s: ${JSON.stringify(clock)}`,
      );
    }
    assert.deepEqual(
      clock.map((one) => one.frame),
      clock.map((_, index) => index),
      'a clock changes every frame, so every frame is a change',
    );

    const gone = await watch('/root/Main/Gone', 'position');
    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'drop' });
    await call('runtime_wait', { op: 'frames', frames: 3 });
    const freed = await recorded(gone);
    assert.match(
      asString(get(freed.parsed, 'ended')),
      /^\/root\/Main\/Gone was freed \d+ frames after the watch was armed$/,
      freed.said,
    );
    assert.equal(
      changesOf(freed.parsed).length,
      1,
      `a node that never moved has its reading at arming: ${freed.said}`,
    );

    const finds = await watch('/root/Main', 'found');
    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'find_one' });
    await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'find_one' });
    await call('runtime_wait', { op: 'frames', frames: 2 });
    const found = await recorded(finds);
    assert.deepEqual(
      changesOf(found.parsed).map((one) => one.value),
      [[], [1], [1, 2]],
      found.said,
    );

    await call('runtime_invoke', { op: 'set', nodePath: 'Engine', property: 'max_fps', value: 0 });
    const flood = await watch('/root/Main', 'clock');
    await call('runtime_wait', { op: 'frames', frames: 600 });
    await call('runtime_wait', { op: 'frames', frames: 600 });
    const flooded = await recorded(flood);
    const kept = changesOf(flooded.parsed);
    assert.equal(kept.length, 1000, flooded.said.slice(0, 400));
    assert.match(
      asString(get(flooded.parsed, 'dropped')),
      /^\d+ changes are left out: past 1000, each new one took the last place, so the list ends on the latest$/,
    );
    assert.equal(kept.at(-1)?.frame, asNumber(get(flooded.parsed, 'frames')), 'the last kept is the latest');
    await stopItsRun(server);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}
