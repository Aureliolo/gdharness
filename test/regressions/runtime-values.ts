import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asNumber, assertHolds, get, holds, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

export async function testAnRidAndAWholeNumberPast2To53GoBothWays(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('RID argument regression skipped (Godot not found)');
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
        'extends Node\n\nvar seed_kept: int = 0\nvar kept: RefCounted = RefCounted.new()\n\n\n' +
          'func echo(number: int) -> int:\n\treturn number\n\n\n' +
          'func digits(number: int) -> String:\n\treturn str(number)\n\n\n' +
          'func counted() -> RefCounted:\n\treturn kept\n\n\n' +
          'func counted_id() -> String:\n\treturn str(kept.get_instance_id())\n\n\n' +
          'func kind_of(value) -> String:\n\treturn type_string(typeof(value))\n\n\n' +
          'func kind_of_variant(value: Variant) -> String:\n\treturn type_string(typeof(value))\n',
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        const response = await server.request(
          'tools/call',
          { name, arguments: args },
          ENGINE_CALL_TIMEOUT_MS,
        );
        return parseTextContent(response) ?? { message: textOf(response) };
      };
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 30_000,
      });
      if (get(started, 'runtime', 'listening') !== true) {
        const printed = await call('editor_output', { projectPath: project });
        assert.fail(`the game listens: ${JSON.stringify(started)} printed ${JSON.stringify(printed)}`);
      }
      const invoke = (nodePath: string, method: string, args: unknown[] = []): Promise<unknown> =>
        call('runtime_invoke', { op: 'call', nodePath, method, args });

      const viewport = await invoke('/root', 'get_viewport_rid');
      const rid = get(viewport, 'result');
      assert.equal(get(rid, '_type'), 'RID', JSON.stringify(viewport));
      const measured = await invoke('RenderingServer', 'viewport_set_measure_render_time', [rid, true]);
      assert.equal(
        get(measured, 'type'),
        'method_result',
        `the RID read off one call is taken by the next: ${JSON.stringify(measured)}`,
      );
      const timed = await invoke('RenderingServer', 'viewport_get_measured_render_time_cpu', [rid]);
      assert.equal(typeof get(timed, 'result'), 'number', `and read back with it: ${JSON.stringify(timed)}`);

      const large = '9007199254740993';
      const echoed = await invoke('/root/Main', 'echo', [{ _type: 'int', value: large }]);
      assert.deepEqual(get(echoed, 'result'), { _type: 'int', value: large }, JSON.stringify(echoed));
      const read = await invoke('/root/Main', 'digits', [{ _type: 'int', value: large }]);
      assert.equal(get(read, 'result'), large, `the game holds the number sent: ${JSON.stringify(read)}`);
      const small = await invoke('/root/Main', 'echo', [42]);
      assert.equal(get(small, 'result'), 42, JSON.stringify(small));
      const kinds: unknown[] = [];
      for (const method of ['kind_of', 'kind_of_variant']) {
        for (const sent of [125, 7.5, { _type: 'float', value: 2 }, -3]) {
          kinds.push(get(await invoke('/root/Main', method, [sent]), 'result'));
        }
      }
      assert.deepEqual(
        kinds,
        ['int', 'float', 'float', 'int', 'int', 'float', 'float', 'int'],
        'an untyped parameter reads a bare whole number as GDScript reads the literal',
      );
      const bare = await invoke('/root/Main', 'echo', [9007199254740994]);
      assert.match(
        String(get(bare, 'message')),
        /Main\.echo takes int as argument 1: 9007199254740994 is 2\^53 or more, .*\{"_type": "int", "value": "\.\.\."\}/,
        JSON.stringify(bare),
      );
      const set = await call('runtime_invoke', {
        op: 'set',
        nodePath: '/root/Main',
        property: 'seed_kept',
        value: 9007199254740994,
      });
      assert.match(
        text(get(set, 'message')),
        /Main\.seed_kept holds int: 9007199254740994 is 2\^53/,
        JSON.stringify(set),
      );
      const waited = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'seed_kept',
        value: 9007199254740994,
        timeoutMs: 100,
      });
      assert.match(
        String(get(waited, 'message')),
        /\/root\/Main\.seed_kept holds int: 9007199254740994 is 2\^53/,
        `a wait is refused the same way: ${JSON.stringify(waited)}`,
      );

      const id = await invoke('/root/Main', 'counted_id');
      const counted = await invoke('/root/Main', 'counted');
      assert.deepEqual(
        get(counted, 'result', 'id'),
        { _type: 'int', value: get(id, 'result') },
        `the id is the game's own: ${JSON.stringify([id, counted])}`,
      );
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

export async function testAPathStepsIntoAVectorsComponents(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('vector component path regression skipped (Godot not found)');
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
        [
          'extends Node',
          '',
          'var pointer: Vector2 = Vector2(0, 40)',
          'var cell: Vector2i = Vector2i(3, 4)',
          'var spot: Rect2 = Rect2(1, 2, 30, 40)',
          'var placed: Transform2D = Transform2D(0.0, Vector2(5, 6))',
          'var tint: Color = Color(0.25, 0.5, 0.75, 1.0)',
          'var count: int = 3',
          'var flag: bool = false',
          'var loose = 4',
          'var guarded_writes: int = 0',
          'var guarded: Vector2 = Vector2(1, 2):',
          '\tset(value):',
          '\t\tguarded = value',
          '\t\tguarded_writes += 1',
          '',
          '',
          'func area() -> Rect2:',
          '\treturn Rect2(7, 8, 9, 10)',
          '',
          '',
          'func step(by: int) -> int:',
          '\treturn count + by',
          '',
          '',
          'func _process(_delta: float) -> void:',
          '\tpointer.x += 10.0',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n\n' +
          '[node name="Room" type="Control" parent="."]\noffset_left = 10.0\noffset_top = 20.0\n' +
          'offset_right = 310.0\noffset_bottom = 220.0\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
      const read = async (nodePath: string, property: string): Promise<string> =>
        await call('runtime_inspect', { op: 'property', nodePath, property });
      const value = async (nodePath: string, property: string): Promise<unknown> => {
        const said = await read(nodePath, property);
        assert.ok(said.startsWith('{'), `${nodePath} ${property} reads as a value: ${said}`);
        return get(JSON.parse(said), 'value');
      };
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        engineArgs: ['--max-fps', '60'],
        runtimeWaitMs: 30_000,
      });
      assertHolds(started, { listening: true });

      assert.equal(await value('/root/Main/Room', 'size:x'), 300, 'a Control is as wide as its size says');
      assert.equal(
        await value('/root/Main', 'spot:size:y'),
        40,
        'a step into a rectangle and on into its size',
      );
      assert.equal(await value('/root/Main', 'tint:b'), 0.75, "a colour's channel");
      assert.equal(await value('/root/Main', 'cell:y'), 4, "an integer vector's axis");
      assert.equal(await value('/root/Main', 'placed:origin:x'), 5, "a transform's origin");
      const noSuch = await read('/root/Main/Room', 'size:z');
      assert.match(noSuch, /size is a Vector2, so it has no z\. It has x, y/, noSuch);
      const misspelt = await read('/root/Main/Room', 'sizee:x');
      assert.equal(misspelt, '/root/Main/Room has no property sizee. The nearest it has is size');
      assert.equal(await value('/root/Main', 'cell:length()'), 5, "an integer vector's length");
      assert.equal(await value('/root/Main', 'cell:length_squared()'), 25, 'answered in its own type');
      assert.equal(await value('/root/Main', 'placed:get_origin():y'), 6, 'and walked on into what it gave');
      const unlisted = await read('/root/Main', 'cell:normalized()');
      assert.match(
        unlisted,
        /cell is a Vector2i, and normalized\(\) is not one of the calls a path makes on one, which read it and take no arguments: length\(\), length_squared\(\), abs\(\), sign\(\), aspect\(\), max_axis_index\(\), min_axis_index\(\)\. Its components are x, y/,
        unlisted,
      );
      const argued = await read('/root/Main', 'cell:length(2)');
      assert.match(
        argued,
        /cell is a Vector2i, and a path calls length\(\) on one with no arguments/,
        argued,
      );

      const waited = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'pointer:x',
        compare: '>=',
        value: 300,
        timeoutMs: 20_000,
      });
      assert.equal(get(JSON.parse(waited), 'met'), true, `a wait on one axis is met: ${waited}`);
      assert.equal(
        get(JSON.parse(waited), 'waited_for'),
        undefined,
        `a met wait answers its reading: ${waited}`,
      );
      assert.ok(asNumber(await value('/root/Main', 'pointer:x')) >= 300, waited);
      const behind = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'pointer:x',
        compare: '<=',
        value: -1,
        timeoutMs: 200,
      });
      assert.equal(get(JSON.parse(behind), 'met'), false, behind);
      assert.equal(
        get(JSON.parse(behind), 'waited_for'),
        -1,
        `a wait that ran out names its value: ${behind}`,
      );
      const far = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'pointer:length()',
        compare: '>=',
        value: 500,
        timeoutMs: 20_000,
      });
      assert.equal(get(JSON.parse(far), 'met'), true, `a wait on a vector's length is met: ${far}`);
      assert.ok(asNumber(await value('/root/Main', 'pointer:x')) >= 498, far);

      const moved = await call('runtime_invoke', {
        op: 'set',
        nodePath: '/root/Main/Room',
        property: 'position:x',
        value: 77,
      });
      assert.ok(!holds(moved, { type: 'error' }), moved);
      assert.doesNotMatch(moved, /isError/, moved);
      assert.deepEqual(
        get(JSON.parse(await read('/root/Main/Room', 'position')), 'value'),
        { _type: 'Vector2', x: 77, y: 20 },
        `the axis written moved and the other stayed: ${moved}`,
      );
      const worded = await call('runtime_invoke', {
        op: 'set',
        nodePath: '/root/Main/Room',
        property: 'position:y',
        value: 'wide',
      });
      assert.match(
        worded,
        /position\.y holds float and the value given is String/,
        `an axis holds a number: ${worded}`,
      );
      const guarded = await call('runtime_invoke', {
        op: 'set',
        nodePath: '/root/Main',
        property: 'guarded:y',
        value: 9,
      });
      assert.equal(await value('/root/Main', 'guarded:y'), 9, guarded);
      assert.equal(await value('/root/Main', 'guarded:x'), 1, guarded);
      assert.equal(
        await value('/root/Main', 'guarded_writes'),
        1,
        `the vector went back through its setter once: ${guarded}`,
      );
      const nested = await call('runtime_invoke', {
        op: 'set',
        nodePath: '/root/Main',
        property: 'placed:origin:y',
        value: 60,
      });
      assert.equal(
        await value('/root/Main', 'placed:origin:y'),
        60,
        `a copy inside a copy is put back: ${nested}`,
      );
      assert.equal(await value('/root/Main', 'placed:origin:x'), 5, nested);
      const intoACall = await call('runtime_invoke', {
        op: 'set',
        nodePath: '/root/Main',
        property: 'area():position:x',
        value: 1,
      });
      assert.match(intoACall, /area\(\) is what a call answered, a copy the game keeps nowhere/, intoACall);

      const set = async (nodePath: string, property: string, given: unknown): Promise<string> =>
        await call('runtime_invoke', { op: 'set', nodePath, property, value: given });
      const cutFor = (slot: string, type: string, given: string): RegExp =>
        new RegExp(
          `${slot} holds ${type} and the value given is ${given}, which ${type === 'int' ? 'an int' : 'a bool'} cannot hold without changing it`,
        );
      const cutInt = await set('/root/Main', 'count', 2.5);
      assert.match(cutInt, cutFor('count', 'int', '2\\.5'), cutInt);
      assert.equal(await value('/root/Main', 'count'), 3, 'and the int is left as it was');
      const cutAxis = await set('/root/Main', 'cell:y', 2.5);
      assert.match(cutAxis, cutFor('cell\\.y', 'int', '2\\.5'), cutAxis);
      const cutFlag = await set('/root/Main', 'flag', 0.2);
      assert.match(cutFlag, cutFor('flag', 'bool', '0\\.2'), cutFlag);
      const cutWait = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        property: 'count',
        value: 2.5,
        timeoutMs: 500,
      });
      assert.match(
        cutWait,
        /\/root\/Main\.count holds int and the value to wait for is 2\.5, which an int cannot hold without changing it: waiting on it would answer about a state nobody asked for\./,
        cutWait,
      );
      await set('/root/Main', 'count', 7);
      assert.equal(await value('/root/Main', 'count'), 7, 'a whole number is written');
      await set('/root/Main', 'flag', 1);
      assert.equal(await value('/root/Main', 'flag'), true, 'and 1 is a truth');
      await set('/root/Main', 'loose', 2.5);
      assert.equal(await value('/root/Main', 'loose'), 2.5, 'an untyped slot keeps the fraction as sent');
      const cutArgument = await call('runtime_invoke', {
        op: 'call',
        nodePath: '/root/Main',
        method: 'step',
        args: [2.5],
      });
      assert.match(
        cutArgument,
        /step takes int as argument 1 and was given 2\.5, which an int cannot hold without changing it/,
        cutArgument,
      );
      const stepped = await call('runtime_invoke', {
        op: 'call',
        nodePath: '/root/Main',
        method: 'step',
        args: [2],
      });
      assert.equal(get(JSON.parse(stepped), 'result'), 9, `a whole argument is passed: ${stepped}`);
      const onAVector = await call('runtime_invoke', {
        op: 'call',
        nodePath: '/root/Main/Room',
        method: 'size:length_squared',
      });
      assert.equal(get(JSON.parse(onAVector), 'result'), 130_000, onAVector);
      const notOnAVector = await call('runtime_invoke', {
        op: 'call',
        nodePath: '/root/Main/Room',
        method: 'position:rotated',
      });
      assert.match(
        notOnAVector,
        /position is a Vector2, and rotated\(\) is not one of the calls a path makes on one, which read it and take no arguments: length\(\), /,
        notOnAVector,
      );
      assert.doesNotMatch(notOnAVector, /element/, notOnAVector);
      const withArguments = await call('runtime_invoke', {
        op: 'call',
        nodePath: '/root/Main/Room',
        method: 'size:length',
        args: [1],
      });
      assert.match(withArguments, /size:length\(\) takes no arguments/, withArguments);
      assert.doesNotMatch(withArguments, /element/, withArguments);
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

export async function testAnEngineSingletonIsReachedAndOSIsNot(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('singleton regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(join(project, 'main.gd'), 'extends Node\n');
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 30_000,
      });
      assertHolds(started, { listening: true });

      const frames = async (): Promise<number> => {
        const answered = await call('runtime_invoke', {
          op: 'call',
          nodePath: 'Engine',
          method: 'get_process_frames',
        });
        assert.match(answered, /^\{/, `Engine is called rather than refused: ${answered}`);
        return asNumber(get(JSON.parse(answered), 'result'), answered);
      };
      const before = await frames();
      await call('runtime_wait', { op: 'frames', frames: 10 });
      const after = await frames();
      assert.ok(after >= before + 10, `Engine's frame count, read twice, grows: ${before} then ${after}`);
      const waited = await call('runtime_wait', { op: 'seconds', seconds: 0.5 });
      assert.match(waited, /^\{/, `the game waits seconds: ${waited}`);
      const halfASecond = JSON.parse(waited) as unknown;
      assert.ok(
        Number(get(halfASecond, 'elapsed_ms')) >= 250 &&
          Number(get(halfASecond, 'process_frames')) > 0 &&
          get(halfASecond, 'seconds') === 0.5,
        `half a second of game time passes: ${JSON.stringify(halfASecond)}`,
      );
      const tooLong = await call('runtime_wait', { op: 'seconds', seconds: 200 });
      assert.match(tooLong, /^runtime_wait takes seconds of 120 or less, not 200\./, tooLong);
      await call('runtime_invoke', { op: 'set', nodePath: 'Engine', property: 'time_scale', value: 0.001 });
      const tooSlow = await call('runtime_wait', { op: 'seconds', seconds: 1 });
      assert.match(
        tooSlow,
        /^seconds 1 of game time takes longer than the 120 real seconds a wait may take at Engine\.time_scale 0\.001\./,
        tooSlow,
      );
      await call('runtime_invoke', { op: 'set', nodePath: 'Engine', property: 'time_scale', value: 1 });

      const written = await call('runtime_invoke', {
        op: 'set',
        nodePath: 'Engine',
        property: 'max_fps',
        value: 7,
      });
      assert.ok(holds(written, { new_value: 7 }) || holds(written, { value: 7 }), written);
      const readBack = JSON.parse(
        await call('runtime_inspect', { op: 'property', nodePath: 'Engine', property: 'max_fps' }),
      ) as unknown;
      assert.equal(get(readBack, 'value'), 7, JSON.stringify(readBack));
      const monitor = JSON.parse(
        await call('runtime_inspect', {
          op: 'property',
          nodePath: 'Performance',
          property: 'get_monitor(0)',
        }),
      ) as unknown;
      assert.equal(
        typeof get(monitor, 'value'),
        'number',
        `a Performance monitor is read: ${JSON.stringify(monitor)}`,
      );
      await call('runtime_invoke', {
        op: 'call',
        nodePath: 'InputMap',
        method: 'add_action',
        args: ['rebound'],
      });
      const bound = await call('runtime_invoke', {
        op: 'call',
        nodePath: 'InputMap',
        method: 'has_action',
        args: ['rebound'],
      });
      assert.match(bound, /^\{/, `InputMap is called rather than refused: ${bound}`);
      assert.equal(get(JSON.parse(bound), 'result'), true, `InputMap is reached: ${bound}`);
      const pressed = await call('runtime_invoke', {
        op: 'call',
        nodePath: 'Input',
        method: 'is_action_pressed',
        args: ['rebound'],
      });
      assert.match(pressed, /^\{/, `Input is called to read rather than refused: ${pressed}`);
      assert.equal(get(JSON.parse(pressed), 'result'), false, pressed);
      const strength = JSON.parse(
        await call('runtime_inspect', {
          op: 'property',
          nodePath: 'Input',
          property: 'get_action_strength("rebound")',
        }),
      ) as unknown;
      assert.equal(get(strength, 'value'), 0, `an action's strength is read: ${JSON.stringify(strength)}`);
      const warped = await call('runtime_invoke', {
        op: 'call',
        nodePath: 'Input',
        method: 'warp_mouse',
        args: [{ x: 0, y: 0 }],
      });
      assert.match(
        warped,
        /^Input can only be read, through runtime_inspect property or a runtime_invoke call of a method starting is_, get_ or has_, such as is_action_pressed\("jump"\) or get_action_strength\("move_left"\)\. warp_mouse is not one of those\. /,
        warped,
      );
      const walked = await call('runtime_inspect', {
        op: 'property',
        nodePath: 'Input',
        property: 'warp_mouse(0)',
      });
      assert.match(walked, /^Input can only be read.*\. warp_mouse is not one of those\./, walked);
      const captured = await call('runtime_invoke', {
        op: 'set',
        nodePath: 'Input',
        property: 'mouse_mode',
        value: 2,
      });
      assert.match(
        captured,
        /^Input can only be read.*\)\. The rest of it acts on the real pointer\./,
        captured,
      );

      const refused = await call('runtime_invoke', { op: 'call', nodePath: 'OS', method: 'get_name' });
      assert.match(
        refused,
        /^OS is an engine singleton\. The ones that can be reached are Engine, Performance, RenderingServer.*InputMap, and Input for reads only\./,
        refused,
      );
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}
