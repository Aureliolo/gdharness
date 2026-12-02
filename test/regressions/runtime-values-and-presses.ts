import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS, stopItsRun } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';

/**
 * An RID a call answers with is an argument the next call takes, and a whole number past 2^53 goes
 * both ways exactly.
 *
 * Issue #1140: runtime_invoke answered get_viewport_rid as {"_type": "RID", "id": ...} and refused
 * that same form as an argument, so RenderingServer's render timing, which takes a viewport's RID,
 * could not be called at all. JSON numbers are doubles on both sides, so a RefCounted's instance id,
 * which has its top bit set, came back as a neighbouring id, and a 64-bit seed sent as a number
 * would be stored as a neighbour of the one sent.
 *
 * Issue #1609: a parameter that declares no type took a bare 125 as 125.0, so a setter comparing it
 * with the int it held refused it. It takes the int GDScript reads the literal as.
 */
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
      // A refusal is prose, so it is answered as its text.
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

      // The digits of a number past 2^53, sent tagged, arrive as that number and come back so.
      const large = '9007199254740993';
      const echoed = await invoke('/root/Main', 'echo', [{ _type: 'int', value: large }]);
      assert.deepEqual(get(echoed, 'result'), { _type: 'int', value: large }, JSON.stringify(echoed));
      const read = await invoke('/root/Main', 'digits', [{ _type: 'int', value: large }]);
      assert.equal(get(read, 'result'), large, `the game holds the number sent: ${JSON.stringify(read)}`);
      // A number below the bound is still a number.
      const small = await invoke('/root/Main', 'echo', [42]);
      assert.equal(get(small, 'result'), 42, JSON.stringify(small));
      // A parameter that declares no type, with or without the word Variant, takes a bare whole
      // number as an int, a fraction as a float and a tagged whole float as the float it names.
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
      // Sent as a number it may already be a neighbour, so it is refused and the tag named.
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

      // A RefCounted's id, which a number cannot hold, is answered as the game has it.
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

/**
 * A wait for words leaves the game it watches its speed.
 *
 * It looked through every node on the screen every frame, and asked each for its property list to
 * learn whether it had text. On a screen of 3,500 nodes the game fell from 60 frames a second to 11.
 * Its own clock slowed with it, and a wait for a date timed out. Measured here as the frame rate
 * during a words wait against the rate during a property wait over the same time, in one game.
 *
 * Twenty thousand nodes rather than the reported 3,500, because two things keep the rate and each
 * needs a scene that shows it. Reading text cheaply makes a look on 3,500 nodes cost well under a
 * frame, so looking every frame kept the rate and pacing went untested. At this size a cheap look
 * still costs a real share of a frame, and only pacing keeps the rate. Pacing alone would keep the
 * rate over the expensive reading too, by looking once in the whole wait, which the count of looks
 * shows.
 */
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
          '\tdate.text = "Day 16"\n\tsmall.add_child(date)\n\n\n' +
          'func turn_the_day() -> void:\n\tdate.text = "Day 17"\n\n\n' +
          'func turn_the_week() -> void:\n\tdate.text = "Week 3"\n',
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
      // Rates are taken from the frames and time each wait counted. The game's own frame counter
      // read either side of the call also counts the frames of the calls reading it, which hid a
      // wait running at a third of the rate behind a figure near the unwatched one.
      const waitOn = (nodePath: string, args: Record<string, unknown>): Promise<unknown> =>
        call('runtime_wait', { op: 'until', nodePath, timeoutMs: 2_000, ...args });

      // What a look costs, over part of the scene the size of the report's. A look that asks
      // every node for its property list costs over a second here, and pacing then leaves one look
      // in the wait besides the last. Read cheaply, a look costs milliseconds, or 46 to 61 on the
      // macOS runner. There a wait of two seconds fitted four looks, so the count says how fast the
      // runner is as much as how the look reads.
      const small = await waitOn('/root/Main/Small', { says: 'words nobody says' });
      assert.ok(
        asNumber(get(small, 'looking_ms')) / asNumber(get(small, 'looks')) < 200,
        `a look at 3,500 nodes for words costs a fraction of a second: ${JSON.stringify(small)}`,
      );

      // Three waits of each kind taken in turn and added up. On the macOS runner the game's rate
      // drifts by up to a third between two windows with nothing changed: a scene nobody watched ran
      // at 64, 59, 65 and 43 frames a second in four windows in a row. One wait of each compared
      // that drift as often as the watching, and fell below half twice (41.9 against 84, 36.5
      // against 73.5) while timing every frame showed the frames between looks keeping the pace of
      // the waits beside them.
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
      // How long the looks took, so a game that lost its speed says whether the looks took it or the
      // frames between them ran slow.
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

      // Words that arrive after the last paced look and before the time runs out are still found:
      // on the whole scene the looks are about half a second apart, so a wait of 300ms with the day
      // turned 100ms into it meets only through the look taken as the time runs out.
      const [late] = await Promise.all([
        call('runtime_wait', { op: 'until', nodePath: '/root/Main', says: 'Day 17', timeoutMs: 300 }),
        delay(100).then(() =>
          call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'turn_the_day' }),
        ),
      ]);
      assert.equal(
        get(late, 'met'),
        true,
        `words that came between looks are found: ${JSON.stringify(late)}`,
      );
      // A wait whose first look outlasts its time still lets the game run a whole frame before the
      // last look. On a loaded runner a look over the whole scene outlasted the 300ms above, the last
      // look followed in the same frame, and the day turned during the first one went unread.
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

      // And words that are there are found.
      const turned = await call('runtime_wait', {
        op: 'until',
        nodePath: '/root/Main',
        says: 'Day 17',
        timeoutMs: 5_000,
      });
      assert.equal(get(turned, 'met'), true, JSON.stringify(turned));

      // A look over the whole scene costs tens of milliseconds, and the paced looks read it a slice
      // to a frame, so none of them holds a frame the way the last look of the wait above did, which
      // is read whole. Read whole, every paced look held a frame that long, and a game logging its
      // own frame times saw a long frame every few dozen that came and went with the wait.
      const [season] = await Promise.all([
        call('runtime_wait', { op: 'until', nodePath: '/root/Main', says: 'Week 3', timeoutMs: 10_000 }),
        delay(500).then(() =>
          call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'turn_the_week' }),
        ),
      ]);
      const whole = asNumber(get(outlasted, 'longest_hold_ms'), JSON.stringify(outlasted));
      const sliced = asNumber(get(season, 'longest_hold_ms'), JSON.stringify(season));
      assert.ok(
        get(season, 'met') === true && sliced > 0 && sliced < whole / 3,
        `the paced looks held a frame for at most ${sliced}ms, against ${whole}ms for a look read whole: ${JSON.stringify({ season, outlasted })}`,
      );
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

/**
 * frame_time is the frame as it passed, not the engine's once-a-second worst process step.
 *
 * It was Performance.TIME_PROCESS, which the engine sets once a second to the slowest process step of
 * that second: downstream a game whose frames took 16.8ms read 0.0478, and one taking 46ms read
 * 0.0546. Here one frame in twenty is held 30ms, so the slowest step is near 30ms while the mean frame
 * is a small part of it, and the mean is checked against the rate a frames wait measured over the same
 * stretch of the game.
 */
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
      // The held step has to stand clear of an ordinary frame, which is about 7 ms headless but took
      // 24 ms on a loaded macOS runner, where a 30 ms hold left the mean within half of the slowest
      // step. Held 120 ms, the slowest step is twice the mean while ordinary frames stay under 50 ms.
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
      // Long enough for the window to fill and for the engine's monitor to have been set once.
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
      // Headless, nothing is drawn, so the frames the game ran are counted by process_frames, which
      // has to cover every frame Main's _process saw and not run far ahead of it.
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

/**
 * A property path steps into a vector's components, and the other values read by theirs, to read,
 * to wait on and to write one axis.
 *
 * Reported downstream: game-d pushed a stick until the pad pointer had travelled far enough,
 * and a wait on `at:x >= 880` was refused, "holds no object to read x off", so the pointer ran past
 * its mark while the next call was on its way; `size:x` on a Control was refused the same way. A
 * component of a value is a copy, so a write into one is put back where it was read from: a
 * setter counts that it ran, a transform's origin is a copy inside a copy, and what a call
 * returned is kept nowhere and is refused.
 */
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
      assert.match(started, /"listening": true/, started);

      // Read: an axis of a vector, an axis of a vector inside a rectangle, a colour's channel and an
      // integer vector's axis, each as the number it is.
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
      // A property the node lacks is offered the ones it has nearest it, as a misspelt one usually
      // is among them.
      const misspelt = await read('/root/Main/Room', 'sizee:x');
      assert.equal(misspelt, '/root/Main/Room has no property sizee. The nearest it has is size');
      // A vector answers the calls that read it, by its own type: an integer vector has no normalized().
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

      // Waited on, one axis, read every frame: the pointer travels ten a frame.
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
      // And on its length, which is how a wait sees a thing come to rest or get far enough.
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

      // Written: one axis alone, through the setter, and a copy inside a copy.
      const moved = await call('runtime_invoke', {
        op: 'set',
        nodePath: '/root/Main/Room',
        property: 'position:x',
        value: 77,
      });
      assert.doesNotMatch(moved, /"type": "error"|isError/, moved);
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

      // A number arrives as a float, and converting one truncates, so a value a whole number or a
      // truth would have to cut is refused: 2.5 into an int was stored as 2 and answered as written.
      // An untyped slot keeps it as sent, and a number that fits is written.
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
      // A call on a vector is answered as a vector, with no talk of the elements a list holds.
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

/**
 * A press held for a number of frames is held for exactly that many, counted by the game.
 *
 * game-d acted for as long as the button was held. A press, a 60-frame wait and a release sent as
 * three calls held it for nearly three seconds, the time between the calls included. The game here
 * counts the process frames between seeing each press and seeing its release, a mouse button and a
 * key, the way a held action measures one.
 */
export async function testAPressIsHeldForTheFramesAsked(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('held press regression skipped (Godot not found)');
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
          'var mouse_down: bool = false',
          'var mouse_frames: int = 0',
          'var mouse_held: int = -1',
          'var key_down: bool = false',
          'var key_frames: int = 0',
          'var key_held: int = -1',
          'var action_down: bool = false',
          'var action_frames: int = 0',
          'var action_held: int = -1',
          'var pad_down: bool = false',
          'var pad_frames: int = 0',
          'var pad_held: int = -1',
          'var stick_down: bool = false',
          'var stick_frames: int = 0',
          'var stick_held: int = -1',
          'var stick_value: float = 0.0',
          'var ticks: Dictionary = {"mouse": 0, "key": 0, "action": 0, "pad": 0, "stick": 0}',
          'var ticks_held: Dictionary = {}',
          '',
          '',
          'func _physics_process(_delta: float) -> void:',
          '\tfor named: String in ["mouse", "key", "action", "pad", "stick"]:',
          '\t\tif get(named + "_down"):',
          '\t\t\tticks[named] += 1',
          '',
          '',
          'func _pressed(named: String, down: bool) -> void:',
          '\tif down:',
          '\t\tticks[named] = 0',
          '\telse:',
          '\t\tticks_held[named] = ticks[named]',
          '',
          '',
          'func _input(event: InputEvent) -> void:',
          '\tvar acted: InputEventAction = event as InputEventAction',
          '\tif acted != null and acted.action == &"ui_accept":',
          '\t\taction_down = acted.pressed',
          '\t\t_pressed("action", acted.pressed)',
          '\t\tif acted.pressed:',
          '\t\t\taction_frames = 0',
          '\t\telse:',
          '\t\t\taction_held = action_frames',
          '\tvar pad: InputEventJoypadButton = event as InputEventJoypadButton',
          '\tif pad != null and pad.button_index == JOY_BUTTON_A:',
          '\t\tpad_down = pad.pressed',
          '\t\t_pressed("pad", pad.pressed)',
          '\t\tif pad.pressed:',
          '\t\t\tpad_frames = 0',
          '\t\telse:',
          '\t\t\tpad_held = pad_frames',
          '\tvar stick: InputEventJoypadMotion = event as InputEventJoypadMotion',
          '\tif stick != null and stick.axis == JOY_AXIS_LEFT_X:',
          '\t\tstick_value = stick.axis_value',
          '\t\tvar moved: bool = not is_zero_approx(stick.axis_value)',
          '\t\tif moved != stick_down:',
          '\t\t\tstick_down = moved',
          '\t\t\t_pressed("stick", moved)',
          '\t\t\tif moved:',
          '\t\t\t\tstick_frames = 0',
          '\t\t\telse:',
          '\t\t\t\tstick_held = stick_frames',
          '\tvar button: InputEventMouseButton = event as InputEventMouseButton',
          '\tif button != null and button.button_index == MOUSE_BUTTON_LEFT:',
          '\t\tmouse_down = button.pressed',
          '\t\t_pressed("mouse", button.pressed)',
          '\t\tif button.pressed:',
          '\t\t\tmouse_frames = 0',
          '\t\telse:',
          '\t\t\tmouse_held = mouse_frames',
          '\tvar key: InputEventKey = event as InputEventKey',
          '\tif key != null and key.keycode == KEY_SPACE and not key.echo:',
          '\t\tkey_down = key.pressed',
          '\t\t_pressed("key", key.pressed)',
          '\t\tif key.pressed:',
          '\t\t\tkey_frames = 0',
          '\t\telse:',
          '\t\t\tkey_held = key_frames',
          '',
          '',
          'func _process(_delta: float) -> void:',
          '\tif mouse_down:',
          '\t\tmouse_frames += 1',
          '\tif key_down:',
          '\t\tkey_frames += 1',
          '\tif action_down:',
          '\t\taction_frames += 1',
          '\tif pad_down:',
          '\t\tpad_frames += 1',
          '\tif stick_down:',
          '\t\tstick_frames += 1',
          '',
        ].join('\n'),
      );
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
        textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
      const read = async (property: string): Promise<unknown> =>
        get(
          JSON.parse(await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property })),
          'value',
        );
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        engineArgs: ['--max-fps', '60'],
        runtimeWaitMs: 30_000,
      });
      assert.match(started, /"listening": true/, started);

      const clicked = await call('runtime_input', { op: 'mouse_click', x: 10, y: 10, holdFrames: 30 });
      assert.match(clicked, /"held_frames": 30/, clicked);
      assert.equal(await read('mouse_held'), 30, `the button was down for the 30 frames asked: ${clicked}`);

      const keyed = await call('runtime_input', { op: 'key', keycode: 'Space', holdFrames: 12 });
      assert.match(keyed, /"held_frames": 12/, keyed);
      assert.equal(await read('key_held'), 12, `the key was down for the 12 frames asked: ${keyed}`);
      const acted = await call('runtime_input', { op: 'action', action: 'ui_accept', holdFrames: 7 });
      assert.match(acted, /"held_frames": 7/, acted);
      assert.equal(await read('action_held'), 7, `the action was down for the 7 frames asked: ${acted}`);
      const padded = await call('runtime_input', { op: 'joypad_button', button: 'a', holdFrames: 9 });
      assert.match(padded, /"held_frames": 9/, padded);
      assert.equal(await read('pad_held'), 9, `the pad button was down for the 9 frames asked: ${padded}`);
      const stuck = await call('runtime_input', {
        op: 'joypad_motion',
        axis: 'left_x',
        value: -1,
        holdFrames: 11,
      });
      assert.match(stuck, /"held_frames": 11/, stuck);
      assert.equal(await read('stick_held'), 11, `the stick was over for the 11 frames asked: ${stuck}`);
      assert.equal(await read('stick_value'), 0, `and let go back to 0: ${stuck}`);
      const centred = await call('runtime_input', {
        op: 'joypad_motion',
        axis: 'left_x',
        value: 0,
        holdFrames: 3,
      });
      assert.match(
        centred,
        /^holdFrames holds an axis away from 0 and then lets it go, so value cannot be 0\.$/,
        centred,
      );
      // Each hold says how long it lasted by the clock and in physics ticks: thirty held in a
      // headless game, which runs them as fast as it can, moved a body for twelve ticks. The ticks
      // are held to the ones the game itself ran while the input was down, not to the clock: the
      // engine runs at most eight a process frame and drops the rest, so a loaded runner held a key
      // for 0.8 seconds and the game ran 39 ticks, not 48. One either way for the frame the press and
      // the release land in, since the hold counts from the call and the game from the event.
      for (const [answer, frames, named] of [
        [clicked, 30, 'mouse'],
        [keyed, 12, 'key'],
        [acted, 7, 'action'],
        [padded, 9, 'pad'],
        [stuck, 11, 'stick'],
      ] as const) {
        const held = get(JSON.parse(answer), 'held_for');
        const seconds = Number(get(held, 'seconds'));
        const ticks = Number(get(held, 'physics_frames'));
        const ran = Number(await read(`ticks_held:${named}`));
        assert.ok(seconds >= (frames - 2) / 60 && seconds < 5, answer);
        assert.ok(
          Number.isInteger(ticks) && ran > 0 && Math.abs(ticks - ran) <= 1,
          `the ${named} hold says ${ticks} ticks and the game ran ${ran} while it was down: ${answer}`,
        );
      }

      // A press sent as two halves with a wait between is held for the time between the calls, and
      // the release says how long that was, so a caller reading only the wait is not misled.
      const halves: [Record<string, unknown>, Record<string, unknown>, string | null][] = [
        [
          { op: 'mouse_click', x: 10, y: 10, pressed: true },
          { op: 'mouse_click', x: 10, y: 10, pressed: false },
          'mouse',
        ],
        [
          { op: 'key', keycode: 'Space', pressed: true },
          { op: 'key', keycode: 'Space', pressed: false },
          'key',
        ],
        [
          { op: 'action', action: 'ui_accept', pressed: true },
          { op: 'action', action: 'ui_accept', pressed: false },
          'action',
        ],
        [
          { op: 'joypad_button', button: 'a', pressed: true },
          { op: 'joypad_button', button: 'a', pressed: false },
          'pad',
        ],
        [
          { op: 'joypad_motion', axis: 'left_x', value: -1 },
          { op: 'joypad_motion', axis: 'left_x', value: 0 },
          'stick',
        ],
        [{ op: 'touch', x: 10, y: 10, pressed: true }, { op: 'touch', x: 10, y: 10, pressed: false }, null],
      ];
      for (const [down, up, named] of halves) {
        const pressed = await call('runtime_input', down);
        assert.equal(
          get(JSON.parse(pressed), 'held_for'),
          null,
          `a press alone has held nothing yet: ${pressed}`,
        );
        const waited = await call('runtime_wait', { op: 'frames', frames: 20 });
        const released = await call('runtime_input', up);
        const held = get(JSON.parse(released), 'held_for');
        const ticks = Number(get(held, 'physics_frames'));
        const waitedFor: unknown = JSON.parse(waited);
        assert.ok(
          Number(get(JSON.parse(released), 'held_frames')) >= Number(get(waitedFor, 'frames')) &&
            Number(get(held, 'seconds')) * 1000 >= Number(get(waitedFor, 'elapsed_ms')),
          `the release counts the wait between the halves: ${released} after ${waited}`,
        );
        if (named !== null) {
          const ran = Number(await read(`ticks_held:${named}`));
          assert.ok(
            Math.abs(ticks - ran) <= 1,
            `the ${named} release says ${ticks} ticks, the game ran ${ran}`,
          );
        }
      }

      const both = await call('runtime_input', { op: 'key', keycode: 'Space', pressed: true, holdFrames: 5 });
      assert.match(
        both,
        /^holdFrames holds a whole press and then lets go, and pressed asks for one half/,
        both,
      );
      assert.equal(await read('key_down'), false, 'and the refused press was never sent');
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

/**
 * A whole press is held until a physics tick has run with it down. A headless game with no frame
 * cap runs process frames of a few milliseconds, so a press of one frame ended before
 * _physics_process saw it, and a game polling is_action_pressed there never moved.
 */
export async function testAWholePressIsSeenByAPhysicsTick(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('physics tick press regression skipped (Godot not found)');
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
          'var seen: int = 0',
          '',
          '',
          'func _physics_process(_delta: float) -> void:',
          '\tif Input.is_action_pressed("ui_accept"):',
          '\t\tseen += 1',
          '',
        ].join('\n'),
      );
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
      assert.match(started, /"listening": true/, started);
      const presses = 8;
      for (let press = 0; press < presses; press += 1) {
        const answer = await call('runtime_input', { op: 'action', action: 'ui_accept' });
        const parsed: unknown = JSON.parse(answer);
        assert.ok(Number(get(get(parsed, 'held_for'), 'physics_frames')) >= 1, answer);
        assert.ok(Number(get(parsed, 'held_frames')) >= 1, answer);
      }
      const seen = get(
        JSON.parse(
          await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: 'seen' }),
        ),
        'value',
      );
      assert.ok(
        Number(seen) >= presses,
        `_physics_process saw ${String(seen)} ticks of ${String(presses)} presses`,
      );
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

/**
 * An engine singleton is called, written and read the way a node is, and one that acts on the
 * machine is refused.
 *
 * Asked for to read the engine's own render timings, which live on RenderingServer rather than on
 * any node: runtime_invoke answered "Node not found: RenderingServer", and the way left was an
 * autoload added to the game to print them. OS is the closest thing that must not pass: a singleton
 * like the others, which runs programs.
 */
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
      assert.match(started, /"listening": true/, started);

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
      // The game's own time, which a headless game's frames are no measure of.
      const waited = await call('runtime_wait', { op: 'seconds', seconds: 0.5 });
      assert.match(waited, /^\{/, `the game waits seconds: ${waited}`);
      const halfASecond = JSON.parse(waited) as unknown;
      // A timer counts whole frame steps, and its first includes the part of its frame before it
      // was made. On a loaded macOS runner that part ran past 50 ms, so half a second of game time
      // ended after 448 ms of the clock. A wait that never waited answers within one frame.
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
      assert.match(written, /"new_value": 7|"value": 7/, written);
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
      // The game's own actions, which a key rebinding screen changes.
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
      // What the game sees of its actions is read, and nothing of Input that moves the pointer.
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

/**
 * A headless run asked for its accessibility tree is told everything the read needs at once.
 *
 * It was told only to start with headless: false, so a caller started a windowed run and was then
 * refused again for the --accessibility flag. Rendered both ways: a project at the default Auto
 * is told about the flag too, and one at Always Active is told about the window alone.
 */
export async function testAHeadlessAccessibilityReadNamesWhatItNeeds(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('headless accessibility regression skipped (Godot not found)');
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
      const asked = async (): Promise<string> => {
        const started = await server.request(
          'tools/call',
          {
            name: 'editor_run',
            arguments: {
              projectPath: project,
              op: 'start',
              headless: true,
              args: ['--stay'],
              runtimeWaitMs: 30_000,
            },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.equal(get(parseTextContent(started), 'runtime', 'listening'), true, textOf(started) ?? '');
        const said =
          textOf(
            await server.request(
              'tools/call',
              { name: 'runtime_inspect', arguments: { op: 'accessibility' } },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          ) ?? '';
        await stopItsRun(server);
        return said;
      };

      const atAuto = await asked();
      assert.match(
        atAuto,
        /^A headless run has no window, so a screen reader is told nothing: start the run with headless: false and engineArgs \["--accessibility", "always"\], since this project's accessibility\/general\/accessibility_support is auto/,
        atAuto,
      );
      const settings = join(project, 'project.godot');
      writeFileSync(
        settings,
        `${readFileSync(settings, 'utf8')}\n[accessibility]\n\ngeneral/accessibility_support=1\n`,
      );
      const atAlways = await asked();
      assert.match(
        atAlways,
        /^A headless run has no window, so a screen reader is told nothing: start the run with headless: false\.$/m,
        atAlways,
      );
    },
    { realAddon: true, engine },
  );
}

/**
 * physics_steps_per_second is the steps the engine took, not the rate the project asks for.
 *
 * Downstream a game drew sixty frames a second while its physics stepped a tenth as often, and fps,
 * frame_time and physics_time all read as a healthy game. Here the game is held to one step a frame
 * with frames of over 50ms, so it takes about a third of the sixty steps it asks for. Then it is
 * let go at 30 frames a second, where it takes two steps a frame, so the reading is above the
 * frame rate and cannot be the frames counted under another name.
 */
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
        // More than the window, so it holds no frame from before.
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

/**
 * A play through a debug adapter another process holds is refused, every time it is asked.
 *
 * The owner of the adapter's port is asked once per connection, and a pass is what is remembered.
 * A refusal must not be: the editor here says it is a process that does not hold the port, so each
 * start has to ask and refuse again, name both processes, and never have the editor play.
 */
export async function testAPlayThroughAnotherProcesssAdapterIsRefusedEachTime(): Promise<void> {
  const other = process.ppid;
  let plays = 0;
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) => {
        if (tool === 'play_scene') {
          plays += 1;
          return { ok: true, playing: true, scenePath: 'res://main.tscn', debugPort: adapter };
        }
        if (tool === 'playing_status') {
          return { ok: true, playing: false, scenePath: '', debugPort: adapter };
        }
        return { ok: true };
      },
    async ({ start }) => {
      for (const attempt of [1, 2]) {
        const refused = await start(1_000);
        assert.match(
          text(get(refused.answer, 'refused')),
          new RegExp(
            `belongs to process ${process.pid}, and the editor on this server's bridge is process ${other}\\.`,
          ),
          `start ${attempt} should be refused: ${JSON.stringify(refused.answer)}`,
        );
      }
      assert.equal(plays, 0, 'and the editor is never asked to play');
    },
    { editorPid: other },
  );
}
