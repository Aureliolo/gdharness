import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asNumber, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { ENGINE_CALL_TIMEOUT_MS, stopItsRun, WINDOWED_BOOT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAHeadlessGameSaysItHasNoWindow(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('headless window regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-window-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-no-window-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="NoWindow"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        '[display]\n\nwindow/size/viewport_width=800\nwindow/size/viewport_height=600\n',
    );
    writeFileSync(
      join(project, 'main.gd'),
      'extends Control\n\nvar lives: int = 3\n@export var speed: float = 1.5\nvar _hidden: int = 7\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Control"]\nscript = ExtResource("1")\n\n' +
        '[node name="Near" type="Button" parent="."]\noffset_right = 30.0\noffset_bottom = 20.0\ntext = "Near"\n\n' +
        '[node name="Far" type="Button" parent="."]\nunique_name_in_owner = true\noffset_left = 100.0\noffset_top = 20.0\noffset_right = 160.0\noffset_bottom = 50.0\ntext = "Far"\n\n' +
        '[node name="Beyond" type="Button" parent="."]\noffset_left = 900.0\noffset_top = 20.0\noffset_right = 960.0\noffset_bottom = 50.0\ntext = "Beyond"\n',
    );
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await server.initialize('regression-test');
    const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
      textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
    const started = await call('editor_run', {
      projectPath: project,
      op: 'start',
      headless: true,
      runtimeWaitMs: 30_000,
    });
    assert.match(started, /"listening": true/, started);

    const tree: unknown = JSON.parse(
      await call('runtime_inspect', {
        op: 'tree',
        nodePath: '/root/Main',
        depth: 0,
        includeProperties: true,
      }),
    );
    const held = get(tree, 'root', 'properties');
    assert.deepEqual(
      [get(held, 'lives'), get(held, 'speed'), get(held, '_hidden')],
      [3, 1.5, undefined],
      JSON.stringify(held),
    );
    const inside: unknown = JSON.parse(
      await call('runtime_inspect', { op: 'tree', nodePath: '/root/Main/Near', depth: 0 }),
    );
    assert.deepEqual(
      get(inside, 'current_scene'),
      { path: '/root/Main', file: 'res://main.tscn' },
      JSON.stringify(inside),
    );

    const size = await call('runtime_inspect', { op: 'property', nodePath: '/root', property: 'size' });
    assert.match(size, /"x": 800,\s*"y": 600/, `the root has the project's window size: ${size}`);
    assert.match(await call('runtime_input', { op: 'click', says: 'Near' }), /"type": "clicked"/);
    assert.match(
      await call('runtime_input', { op: 'click', says: 'Far' }),
      /"type": "clicked"/,
      'a button a hundred pixels in, outside the engine 64 by 64, is clicked',
    );
    const beyond = await call('runtime_input', { op: 'click', says: 'Beyond' });
    assert.match(
      beyond,
      /no control on screen says "Beyond", so nothing was clicked\. 1 control says it outside what the screen shows\. This game has no window, and its viewport is 800 by 600/,
      beyond,
    );
    assert.doesNotMatch(beyond, /run it with a window|64 by 64/, beyond);
    const captured = await call('runtime_capture', { op: 'screenshot' });
    assert.match(
      captured,
      /This game runs headless, so it has no window and draws nothing to capture/,
      captured,
    );
    assert.doesNotMatch(captured, /Restore the window/, captured);

    const armed = await call('runtime_wait', { op: 'watch', nodePath: '/root/Main/Near', signal: 'pressed' });
    const watch = /"watch": (\d+)/.exec(armed)?.[1];
    assert.ok(watch !== undefined, armed);
    assert.match(await call('runtime_input', { op: 'click', says: 'Near' }), /"type": "clicked"/);
    const collected = await call('runtime_wait', { op: 'signal', watch: Number(watch), timeoutMs: 2000 });
    assert.match(collected, /"fired": true/, collected);
    assert.match(collected, /"fired_before_wait": true/, collected);
    assert.match(collected, /"times": 1/, collected);
    assert.doesNotMatch(collected, /hears the signal only from when it was armed/, collected);
    const late = await call('runtime_wait', { op: 'watch', nodePath: '/root/Main/Near', signal: 'pressed' });
    const lateWatch = /"watch": (\d+)/.exec(late)?.[1];
    assert.ok(lateWatch !== undefined, late);
    const missed = await call('runtime_wait', { op: 'signal', watch: Number(lateWatch), timeoutMs: 200 });
    assert.match(missed, /"fired": false/, missed);
    assert.match(
      missed,
      /A watch hears the signal only from when it was armed, so one that fired before, such as in the game's first frames, is not counted\. Put back the state that sends it/,
      missed,
    );

    const renamed = await call('runtime_invoke', {
      op: 'set',
      nodePath: '%Far',
      property: 'text',
      value: 'Farther',
    });
    assert.doesNotMatch(renamed, /"type": "error"|Node not found/, renamed);
    assert.match(
      await call('runtime_inspect', { op: 'property', nodePath: '/root/Main/Far', property: 'text' }),
      /"value": "Farther"/,
    );
    assert.match(
      await call('runtime_invoke', { op: 'set', nodePath: '%Gone', property: 'text', value: 'x' }),
      /Node not found: %Gone\. A unique name is looked up in the current scene, \/root\/Main, whose unique names are %Far\./,
    );
    assert.match(
      await call('runtime_wait', { op: 'signal', timeoutMs: 100 }),
      /runtime_wait signal needs nodePath and signal, or the watch an earlier runtime_wait watch answered\./,
    );

    const pidOf = /"pid": (\d+)/.exec(started)?.[1];
    assert.ok(pidOf !== undefined, started);
    assert.match(await call('editor_run', { op: 'stop' }), /"stopped": true/);
    const after = await call('runtime_inspect', { op: 'tree', nodePath: '/root' });
    assert.match(
      after,
      new RegExp(
        `No game with the runtime addon is running: the game this server started \\(pid ${pidOf}\\) ended \\d+s ago, and this server (asked it to close|ended it through the keeper holding it|signalled it)\\. editor_output has what it printed, and editor_run start runs it again\\.`,
      ),
      after,
    );
    assert.doesNotMatch(after, /play the project from the editor/, after);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}

export async function testAPointerOnTheHiddenDesktopIsNoted(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('pointer note regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-pointer-note-'));
  const runtime = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-pointer-note-rt-'));
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtime },
  });
  const games = new MetProcesses();
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Pointer"\n' +
        'run/main_scene="res://main.tscn"\n\n[autoload]\n\n' +
        'GdharnessRuntime="*res://addons/gdharness_runtime/runtime_autoload.gd"\n\n' +
        '[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n',
    );
    writeFileSync(
      join(project, 'main.tscn'),
      '[gd_scene load_steps=2 format=3]\n\n[sub_resource type="BoxMesh" id="box"]\n\n' +
        '[node name="Main" type="Control"]\n\n' +
        '[node name="Go" type="Button" parent="."]\noffset_right = 30.0\noffset_bottom = 20.0\ntext = "Go"\n\n' +
        '[node name="Camera" type="Camera3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 4)\ncurrent = true\n\n' +
        '[node name="Box" type="MeshInstance3D" parent="."]\nmesh = SubResource("box")\n',
    );
    cpSync(
      join('src', 'godot', 'addons', 'gdharness_runtime'),
      join(project, 'addons', 'gdharness_runtime'),
      {
        recursive: true,
      },
    );
    await server.initialize('regression-test');
    const pointed = async (): Promise<unknown[]> => {
      const answers: unknown[] = [];
      for (const args of [
        { op: 'mouse_motion', x: 20, y: 10 },
        { op: 'mouse_click', x: 20, y: 10 },
        { op: 'click', nodePath: '/root/Main/Go' },
        { op: 'click', nodePath: '/root/Main/Box' },
      ]) {
        const answer = parseTextContent(
          await server.request('tools/call', { name: 'runtime_input', arguments: args }),
        );
        assert.ok(
          ['input_injected', 'clicked'].includes(String(get(answer, 'type'))),
          `${args.op}: ${JSON.stringify(answer)}`,
        );
        answers.push(answer);
      }
      return answers;
    };
    const moved = async (headless: boolean): Promise<unknown[]> => {
      const started = parseTextContent(
        await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: { projectPath: project, op: 'start', headless, runtimeWaitMs: WINDOWED_BOOT_MS },
          },
          WINDOWED_BOOT_MS + ENGINE_CALL_TIMEOUT_MS,
        ),
      );
      assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
      await games.meet(asNumber(get(started, 'runtime', 'pid')));
      const answers = await pointed();
      await stopItsRun(server);
      return answers;
    };
    for (const answer of await moved(true)) {
      assert.deepEqual(
        [get(answer, 'pointer_note'), get(answer, 'pointer_on_hidden_desktop')],
        [undefined, undefined],
        `a headless run is on no desktop: ${JSON.stringify(answer)}`,
      );
    }
    if (process.platform !== 'win32') {
      console.log('pointer note regression: the desktop half runs on Windows alone, where desktops are');
      return;
    }
    const windowed = await moved(false);
    for (const [index, answer] of windowed.entries()) {
      assert.equal(
        get(answer, 'pointer_on_hidden_desktop'),
        true,
        `a windowed run on gdharness's desktop marks every pointer answer: ${JSON.stringify(answer)}`,
      );
      if (index === 0) {
        assert.match(
          String(get(answer, 'pointer_note')),
          /^This game is on gdharness's own desktop, where Windows refuses to say where the pointer is/,
          `and explains it on the first: ${JSON.stringify(answer)}`,
        );
      } else {
        assert.equal(
          get(answer, 'pointer_note'),
          undefined,
          `and only on the first: ${JSON.stringify(answer)}`,
        );
      }
    }
  } finally {
    await games.end();
    await server.stop();
    sweep(project);
    sweep(runtime);
  }
}
