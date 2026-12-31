import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asNumber, get } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { PROBE_SCENE_HEAD, withAHeadlessProbeGame } from '../support/regression/probe-game.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';

export async function testAWaitAndAnExpectCompareAPerformanceFigure(): Promise<void> {
  await withAHeadlessProbeGame(
    'figures',
    PROBE_SCENE_HEAD,
    { 'main.gd': 'extends Control\n' },
    async (call, said) => {
      const until = { op: 'until', nodePath: 'Performance', property: 'object_node_count' };
      const met = await call('runtime_wait', { ...until, value: 1, compare: '>=' });
      assert.equal(get(met, 'met'), true, JSON.stringify(met));
      assert.ok(asNumber(get(met, 'value'), JSON.stringify(met)) >= 1, JSON.stringify(met));
      const unmet = await call('runtime_wait', { ...until, value: 1_000_000, compare: '>', timeoutMs: 100 });
      assert.equal(get(unmet, 'met'), false, JSON.stringify(unmet));

      const unknown = await said('runtime_wait', { ...until, property: 'draw_calls', value: 1 });
      assert.match(unknown, /Unknown metrics: draw_calls\. Available: .*render_total_draw_calls/);

      const expect = { nodePath: 'Performance', property: 'object_orphan_node_count', compare: '<=' };
      const held = await call('runtime_input', {
        op: 'sequence',
        steps: [{ expect: { ...expect, value: 1000 } }],
      });
      assert.equal(get(held, 'passed'), true, JSON.stringify(held));
      const past = await call('runtime_input', {
        op: 'sequence',
        steps: [{ expect: { ...expect, value: -1 }, timeoutMs: 100 }],
      });
      assert.equal(get(past, 'passed'), false, JSON.stringify(past));
    },
  );
}

export async function testAWordsWaitLeavesTheGameItsSpeed(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('words wait speed regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(
        join(project, 'main.gd'),
        'extends Control\n\nvar never: int = 0\nvar date: Label = Label.new()\n\n\n' +
          'func _ready() -> void:\n' +
          '\tvar small: Control = Control.new()\n\tsmall.name = "Small"\n\tadd_child(small)\n' +
          '\tvar large: Control = Control.new()\n\tlarge.name = "Large"\n\tadd_child(large)\n' +
          '\tfor row: int in 4000:\n' +
          '\t\tvar line: HBoxContainer = HBoxContainer.new()\n' +
          '\t\tvar into: Control = small if row < 700 else large\n\t\tinto.add_child(line)\n' +
          '\t\tfor cell: int in 2:\n\t\t\tvar label: Label = Label.new()\n' +
          '\t\t\tlabel.text = "row %d cell %d" % [row, cell]\n\t\t\tline.add_child(label)\n' +
          '\t\tvar go: Button = Button.new()\n\t\tgo.text = "Go %d" % row\n\t\tline.add_child(go)\n' +
          '\t\tline.add_child(ColorRect.new())\n' +
          '\tvar turner: Turner = Turner.new()\n\tturner.name = "Turner"\n\tturner.date = date\n\tadd_child(turner)\n' +
          '\tdate.text = "Day 16"\n\tadd_child(date)\n\n\n' +
          'func turn_the_day_when_read() -> void:\n\t($Turner as Turner).armed = true\n\n\n' +
          'func turn_the_week(week: int) -> void:\n\tdate.text = "Week %d" % week\n\n\n' +
          'class Turner extends Control:\n\tvar date: Label\n\tvar armed: bool = false\n' +
          '\tvar text: String:\n\t\tget:\n\t\t\tif armed:\n\t\t\t\tarmed = false\n' +
          '\t\t\t\tdate.text = "Day 17"\n\t\t\treturn ""\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Control"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        );
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 30_000,
      });
      assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
      const waitOn = (nodePath: string, args: Record<string, unknown>): Promise<unknown> =>
        call('runtime_wait', { op: 'until', nodePath, timeoutMs: 2_000, ...args });

      const small = await waitOn('/root/Main/Small', { says: 'words nobody says' });
      assert.ok(
        asNumber(get(small, 'looking_ms')) / asNumber(get(small, 'looks')) < 200,
        `a look at 3,500 nodes for words costs a fraction of a second: ${JSON.stringify(small)}`,
      );

      const unwatched: unknown[] = [];
      const watched: unknown[] = [];
      for (let round = 0; round < 3; round += 1) {
        const property = await waitOn('/root/Main', { property: 'never', value: 1 });
        assert.equal(get(property, 'met'), false, JSON.stringify(property));
        assert.equal(get(property, 'waited_for'), 1, JSON.stringify(property));
        unwatched.push(property);
        const words = await waitOn('/root/Main', { says: 'words nobody says' });
        assert.equal(get(words, 'met'), false, JSON.stringify(words));
        watched.push(words);
      }
      const total = (answers: unknown[], field: string): number =>
        answers.reduce<number>(
          (sum, answer) => sum + asNumber(get(answer, field), JSON.stringify(answer)),
          0,
        );
      for (const answer of watched) {
        const took = asNumber(get(answer, 'looking_ms'), JSON.stringify(answer));
        assert.ok(
          took > 0 && took <= asNumber(get(answer, 'elapsed_ms')),
          `the looks took part of the wait: ${JSON.stringify(answer)}`,
        );
      }
      const looking = total(watched, 'looking_ms');
      const elapsed = total(watched, 'elapsed_ms');
      const watchedRate = (total(watched, 'frames') / elapsed) * 1000;
      const unwatchedRate = (total(unwatched, 'frames') / total(unwatched, 'elapsed_ms')) * 1000;
      const between = (total(watched, 'frames') / (elapsed - looking)) * 1000;
      assert.ok(
        watchedRate >= unwatchedRate / 2,
        `the game runs at ${watchedRate} frames a second while words are waited for, against ${unwatchedRate} while a property is; the looks took ${looking}ms of the ${elapsed}, and the frames between them ran at ${between} a second: ${JSON.stringify({ watched, unwatched })}`,
      );

      await call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'turn_the_day_when_read' });
      const armed = await waitOn('/root/Main/Turner', { property: 'armed', value: true });
      assert.equal(
        get(armed, 'met'),
        true,
        `the words wait for a look to set them: ${JSON.stringify(armed)}`,
      );
      const late = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        says: 'Day 17',
        timeoutMs: 300,
      });
      assert.equal(
        get(late, 'met'),
        true,
        `words that came between looks are found: ${JSON.stringify(late)}`,
      );
      const outlasted = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        says: 'words nobody says',
        timeoutMs: 1,
      });
      assert.ok(
        get(outlasted, 'met') === false && asNumber(get(outlasted, 'frames')) >= 2,
        `a whole frame passes before the last look: ${JSON.stringify(outlasted)}`,
      );

      const turned = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        says: 'Day 17',
        timeoutMs: 5_000,
      });
      assert.equal(get(turned, 'met'), true, JSON.stringify(turned));

      const seasons: unknown[] = [];
      for (const week of [3, 4, 5]) {
        const [season] = await Promise.all([
          call('runtime_wait', {
            op: 'until',
            nodePath: '/root/Main',
            says: `Week ${week}`,
            timeoutMs: 10_000,
          }),
          delay(500).then(() =>
            call('runtime_invoke', {
              op: 'call',
              nodePath: '/root/Main',
              method: 'turn_the_week',
              args: [week],
            }),
          ),
        ]);
        assert.equal(get(season, 'met'), true, JSON.stringify(season));
        seasons.push(season);
      }
      const whole = asNumber(get(outlasted, 'longest_hold_ms'), JSON.stringify(outlasted));
      const sliced = Math.min(
        ...seasons.map((season) => asNumber(get(season, 'longest_hold_ms'), JSON.stringify(season))),
      );
      assert.ok(
        sliced > 0 && sliced < whole / 3,
        `the paced looks held a frame for at least ${sliced}ms in every round, against ${whole}ms for a look read whole: ${JSON.stringify({ seasons, outlasted })}`,
      );
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

export async function testTheFrameTimeIsTheFrame(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('frame time regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(
        join(project, 'main.gd'),
        'extends Node\n\nvar frames: int = 0\n\n\nfunc _process(_delta: float) -> void:\n' +
          '\tframes += 1\n\tif frames % 20 == 0:\n\t\tOS.delay_msec(120)\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        );
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 30_000,
      });
      assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
      const waited = await call('runtime_wait', { op: 'frames', frames: 160 });
      const measured =
        asNumber(get(waited, 'elapsed_ms'), JSON.stringify(waited)) /
        asNumber(get(waited, 'frames'), JSON.stringify(waited)) /
        1000;
      const counted = asNumber(
        get(
          await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'frames' }),
          'value',
        ),
        'Main.frames',
      );
      const metrics = await call('runtime_inspect', { op: 'metrics' });
      const read = (name: string): number => asNumber(get(metrics, 'data', name), JSON.stringify(metrics));
      const shown = `${JSON.stringify(metrics)}, a frames wait measured ${measured}s a frame, Main counted ${counted}`;
      assert.equal(read('frames_timed'), 120, `the window is full: ${shown}`);
      assert.ok(
        read('process_frames') >= counted && read('process_frames') < counted + 60,
        `process_frames counts the frames the game ran: ${shown}`,
      );
      assert.ok(read('physics_frames') > 0, `physics_frames counts the physics steps: ${shown}`);
      assert.ok(
        read('frame_time') > measured / 2 && read('frame_time') < measured * 2,
        `frame_time is the frame the wait measured: ${shown}`,
      );
      assert.ok(read('frame_time_max') >= 0.115, `frame_time_max is the held frame: ${shown}`);
      assert.ok(
        read('process_time_max') >= 0.115 && read('frame_time') < read('process_time_max') / 2,
        `process_time_max is the engine's slowest step, which the mean frame is well under: ${shown}`,
      );
      assert.equal(get(metrics, 'data', 'vsync'), 'none, headless', shown);
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

export async function testThePhysicsRateIsTheStepsTaken(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('physics rate regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(
        join(project, 'main.gd'),
        'extends Node\n\nvar slow: bool = true:\n\tset(value):\n\t\tslow = value\n' +
          '\t\tEngine.max_physics_steps_per_frame = 1 if value else 8\n\n\n' +
          'func _ready() -> void:\n\tEngine.max_physics_steps_per_frame = 1\n\n\n' +
          'func _process(_delta: float) -> void:\n\tif slow:\n\t\tOS.delay_msec(50)\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        );
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        engineArgs: ['--max-fps', '30'],
        runtimeWaitMs: 30_000,
      });
      assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
      const measure = async (): Promise<{ read: (name: string) => number; shown: string }> => {
        await call('runtime_wait', { op: 'frames', frames: 130 });
        const metrics = await call('runtime_inspect', { op: 'metrics' });
        return {
          read: (name) => asNumber(get(metrics, 'data', name), JSON.stringify(metrics)),
          shown: JSON.stringify(metrics),
        };
      };

      const held = await measure();
      assert.equal(held.read('physics_ticks_per_second'), 60, held.shown);
      assert.equal(held.read('max_physics_steps_per_frame'), 1, held.shown);
      assert.equal(held.read('time_scale'), 1, held.shown);
      const heldFps = 1 / held.read('frame_time');
      assert.ok(heldFps < 20, `the frames are held past 50ms: ${held.shown}`);
      assert.ok(
        held.read('physics_steps_per_second') > heldFps * 0.8 &&
          held.read('physics_steps_per_second') < heldFps * 1.2,
        `one step a frame is what was taken, not the sixty asked for: ${held.shown}`,
      );

      await call('runtime_invoke', { op: 'set', nodePath: '/root/Main', property: 'slow', value: false });
      const free = await measure();
      assert.equal(free.read('max_physics_steps_per_frame'), 8, free.shown);
      const freeFps = 1 / free.read('frame_time');
      assert.ok(
        free.read('physics_steps_per_second') > 50 && free.read('physics_steps_per_second') < 70,
        `sixty steps a second once nothing holds them: ${free.shown}`,
      );
      assert.ok(
        free.read('physics_steps_per_second') > freeFps * 1.5,
        `two steps to each of the ${freeFps.toFixed(1)} frames a second, not the frames: ${free.shown}`,
      );
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}
