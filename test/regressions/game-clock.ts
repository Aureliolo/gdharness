import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asNumber, get } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

interface FrozenGame {
  readonly call: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  readonly clock: (op: string, args?: Record<string, unknown>) => Promise<unknown>;
  readonly property: (name: string) => Promise<unknown>;
}

async function withAGameToFreeze(
  label: string,
  script: readonly string[],
  body: (game: FrozenGame) => Promise<void>,
): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log(`${label} regression skipped (Godot not found)`);
    return;
  }
  await withAPlayingEditor(
    ({ adapter }) =>
      (tool) =>
        tool === 'playing_status'
          ? { ok: true, playing: false, scenePath: '', debugPort: adapter }
          : { ok: true },
    async ({ server, project }) => {
      writeFileSync(join(project, 'main.gd'), script.join('\n'));
      writeFileSync(
        join(project, 'main.tscn'),
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
          '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      );
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        const said =
          textOf(await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS)) ?? '';
        try {
          return JSON.parse(said);
        } catch {
          return said;
        }
      };
      const started = await call('editor_run', {
        projectPath: project,
        op: 'start',
        headless: true,
        args: ['--stay'],
        runtimeWaitMs: 30_000,
      });
      assert.equal(get(started, 'runtime', 'listening'), true, JSON.stringify(started));
      await body({
        call,
        clock: (op, args = {}) => call('runtime_invoke', { op, ...args }),
        property: async (name) =>
          get(
            await call('runtime_inspect', { op: 'property', nodePath: '/root/Main', property: name }),
            'value',
          ),
      });
      await call('editor_run', { op: 'stop' });
    },
    { realAddon: true, engine },
  );
}

export async function testAFrozenGameStepsByExactFramesAndKeepsItsInput(): Promise<void> {
  await withAGameToFreeze(
    'game clock',
    [
      'extends Node',
      '',
      'var ticks: int = 0',
      'var passes: int = 0',
      'var jumps: int = 0',
      'var clicks: int = 0',
      'var keys: int = 0',
      '',
      '',
      'func _ready() -> void:',
      '\tvar button: Button = Button.new()',
      '\tbutton.name = "Go"',
      '\tbutton.text = "Go"',
      '\tadd_child(button)',
      '\tvar _wired: int = button.pressed.connect(func() -> void: clicks += 1)',
      '',
      '',
      'func _input(event: InputEvent) -> void:',
      '\tif event is InputEventKey and event.is_pressed():',
      '\t\tkeys += 1',
      '',
      '',
      'func _physics_process(_delta: float) -> void:',
      '\tticks += 1',
      '\tif Input.is_action_just_pressed("ui_accept"):',
      '\t\tjumps += 1',
      '',
      '',
      'func _process(_delta: float) -> void:',
      '\tpasses += 1',
      '',
    ],
    async ({ call, clock, property }) => {
      const read = async (name: string): Promise<number> => asNumber(await property(name));
      const early = await clock('step', { frames: 1 });
      assert.match(String(early), /runtime_invoke freeze first/, JSON.stringify(early));

      assert.equal(get(await clock('freeze'), 'frozen'), true);
      const still = { ticks: await read('ticks'), passes: await read('passes') };
      await call('runtime_wait', { op: 'frames', frames: 20 });
      assert.deepEqual(
        { ticks: await read('ticks'), passes: await read('passes') },
        still,
        'a frozen game runs no frame of its own',
      );

      const five = await clock('step', { frames: 5 });
      assert.equal(get(five, 'physics_frames'), 5, JSON.stringify(five));
      assert.equal((await read('ticks')) - still.ticks, 5, JSON.stringify(five));

      const half = await clock('step', { seconds: 0.5 });
      assert.equal(get(half, 'physics_frames'), 30, JSON.stringify(half));
      assert.equal((await read('ticks')) - still.ticks, 35, JSON.stringify(half));

      const before = await read('passes');
      const drawn = await clock('step', { frames: 3, frameKind: 'process' });
      assert.equal(get(drawn, 'process_frames'), 3, JSON.stringify(drawn));
      assert.equal((await read('passes')) - before, 3, JSON.stringify(drawn));

      const pressed = await call('runtime_input', { op: 'action', action: 'ui_accept' });
      assert.equal(get(pressed, 'type'), 'input_held', JSON.stringify(pressed));
      const clicked = await call('runtime_input', { op: 'click', nodePath: '/root/Main/Go' });
      assert.equal(get(clicked, 'held_inputs'), 2, JSON.stringify(clicked));
      assert.equal(await read('jumps'), 0, 'nothing is sent while frozen');

      const landed = await clock('step', { frames: 10 });
      assert.equal(
        await read('jumps'),
        1,
        `the action is just pressed in the step: ${JSON.stringify(landed)}`,
      );
      assert.equal(await read('clicks'), 1, `and the click lands: ${JSON.stringify(landed)}`);
      assert.match(JSON.stringify(get(landed, 'input')), /input_injected.*"clicked"/, JSON.stringify(landed));

      await call('runtime_input', { op: 'action', action: 'ui_accept' });
      const single = await clock('step', { frames: 1 });
      assert.equal(await read('jumps'), 2, `a one-frame step takes the input: ${JSON.stringify(single)}`);

      await call('runtime_input', { op: 'key', keycode: 'A' });
      const glimpse = await clock('step', { frames: 1, frameKind: 'process' });
      assert.equal(await read('keys'), 1, `as does a one-process-frame step: ${JSON.stringify(glimpse)}`);

      const resumed = await clock('resume');
      assert.equal(get(resumed, 'was_frozen'), true, JSON.stringify(resumed));
      const after = await read('ticks');
      await call('runtime_wait', { op: 'seconds', seconds: 0.2 });
      assert.ok((await read('ticks')) > after, 'a resumed game runs on');
    },
  );
}

export async function testAFrozenGameSendsItsHeldInputsOneAfterAnother(): Promise<void> {
  await withAGameToFreeze(
    'held input order',
    [
      'extends Node',
      '',
      'var fired: String = ""',
      'var keys: String = ""',
      '',
      '',
      'func _ready() -> void:',
      '\tfor at: int in 2:',
      '\t\tvar button: Button = Button.new()',
      '\t\tvar said: String = "AB"[at]',
      '\t\tbutton.position = Vector2(100 + 200 * at, 100)',
      '\t\tbutton.size = Vector2(100, 40)',
      '\t\tvar _wired: int = button.pressed.connect(',
      '\t\t\tfunc() -> void: fired += said + ("+" if Input.is_key_pressed(KEY_K) else "")',
      '\t\t)',
      '\t\tadd_child(button)',
      '',
      '',
      'func _input(event: InputEvent) -> void:',
      '\tif event is InputEventKey and event.is_pressed():',
      '\t\tkeys += "%s@%d " % [event.as_text(), Engine.get_process_frames()]',
      '',
    ],
    async ({ call, clock, property }) => {
      const read = async (name: string): Promise<string> => String(await property(name));
      const input = (op: string, args: Record<string, unknown>): Promise<unknown> =>
        call('runtime_input', { op, ...args });
      const clickA = (): Promise<unknown> => input('mouse_click', { x: 150, y: 120 });
      const clickB = (): Promise<unknown> => input('mouse_click', { x: 350, y: 120 });
      const away = (): Promise<unknown> => input('mouse_motion', { x: 600, y: 400 });
      let before = '';
      const firedSince = async (): Promise<string> => {
        const all = await read('fired');
        const added = all.slice(before.length);
        before = all;
        return added;
      };

      for (const deliver of ['step', 'resume']) {
        for (const [held, expected] of [
          [[clickA, away], 'A'],
          [[clickA, clickB], 'AB'],
          [[clickA, clickA], 'AA'],
        ] as const) {
          await clock('freeze');
          for (const send of held) {
            await send();
          }
          const sent = await clock(deliver, deliver === 'step' ? { seconds: 0.3 } : {});
          assert.equal(await firedSince(), expected, `${deliver}: ${JSON.stringify(sent)}`);
          assert.equal(get(sent, 'held_inputs'), undefined, JSON.stringify(sent));
        }
      }

      await clock('freeze');
      await input('key', { keycode: 'Q', pressed: true });
      await input('key', { keycode: 'W', pressed: true });
      const together = await clock('step', { frames: 1 });
      const frames = [...(await read('keys')).matchAll(/@(\d+)/g)].map((found) => found[1]);
      assert.equal(frames.length, 2, `both keys arrive: ${JSON.stringify(together)}`);
      assert.equal(frames[0], frames[1], 'and in the same frame');

      await input('key', { keycode: 'K', pressed: true });
      await clickA();
      await input('key', { keycode: 'K', pressed: false });
      const chord = await clock('step', { seconds: 0.3 });
      assert.equal(await firedSince(), 'A+', `the key stays down for the click: ${JSON.stringify(chord)}`);

      await clickA();
      await clickB();
      await clickB();
      const short = await clock('step', { frames: 1 });
      assert.equal(get(short, 'held_inputs'), 2, JSON.stringify(short));
      await call('runtime_wait', { op: 'frames', frames: 20 });
      assert.doesNotMatch(await firedSince(), /B/, 'nothing more starts while frozen');
      const rest = await clock('step', { seconds: 0.3 });
      assert.equal(await firedSince(), 'BB', JSON.stringify(rest));
      assert.equal(get(rest, 'held_inputs'), undefined, JSON.stringify(rest));
    },
  );
}
