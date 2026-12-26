import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOOL_SPECS } from '../../src/tool-definitions.js';
import { keptWhole, type OperationsRig } from '../support/engine/rig.js';
import { runRefusedOperation } from '../support/engine/scripts.js';
import { asArray, asNumber, get } from '../support/json.js';

export function checksPlugins({ projectDir, projectFile, operation, named }: OperationsRig): void {
  const plugins = operation('list_plugins', {});
  assert.equal(get(plugins, 'addons_directory_exists'), true);
  assert.equal(get(named(get(plugins, 'plugins'), 'gdharness_editor'), 'enabled'), false);
  assert.equal(get(plugins, 'enabled_count'), 0);

  const beforePlugin = readFileSync(projectFile, 'utf8');
  const enabledOne = operation('enable_plugin', { plugin_name: 'gdharness_editor' });
  assert.deepEqual(
    [get(enabledOne, 'action'), get(enabledOne, 'note'), get(enabledOne, 'saved')],
    ['enabled', undefined, true],
    `a plugin the editor loads is enabled with nothing to say: ${JSON.stringify(enabledOne)}`,
  );
  const withPlugin = readFileSync(projectFile, 'utf8');
  assert.match(
    withPlugin,
    /^enabled=PackedStringArray\("res:\/\/addons\/gdharness_editor\/plugin\.cfg"\)$/m,
    'the enabled list should be written as the expression the editor reads, not a quoted string',
  );
  keptWhole(beforePlugin, withPlugin, 'enabling a plugin');
  const enabled = operation('list_plugins', {});
  assert.equal(get(named(get(enabled, 'plugins'), 'gdharness_editor'), 'enabled'), true);
  assert.equal(get(enabled, 'enabled_count'), 1);
  const enabledAgain = operation('enable_plugin', { plugin_name: 'gdharness_editor' });
  assert.deepEqual([get(enabledAgain, 'action'), get(enabledAgain, 'saved')], ['already_enabled', false]);

  const pluginOff = operation('disable_plugin', { plugin_name: 'gdharness_editor' });
  assert.deepEqual([get(pluginOff, 'action'), get(pluginOff, 'saved')], ['disabled', true]);
  assert.equal(get(operation('list_plugins', {}), 'enabled_count'), 0);
  const pluginStillOff = operation('disable_plugin', { plugin_name: 'gdharness_editor' });
  assert.deepEqual(
    [get(pluginStillOff, 'action'), get(pluginStillOff, 'saved')],
    ['already_disabled', false],
  );
  assert.equal(
    readFileSync(projectFile, 'utf8'),
    beforePlugin,
    'enabling then disabling a plugin should give project.godot back byte for byte',
  );

  const nested = join(projectDir, 'addons', 'pack', 'sub');
  mkdirSync(nested, { recursive: true });
  writeFileSync(join(nested, 'plugin.cfg'), '[plugin]\n\nname="Nested"\nscript="nested.gd"\n');
  try {
    assert.equal(get(operation('enable_plugin', { plugin_name: 'pack/sub' }), 'action'), 'enabled');
    const another = operation('enable_plugin', { plugin_name: 'gdharness_editor' });
    assert.deepEqual(
      get(another, 'enabled_plugins'),
      ['pack/sub', 'gdharness_editor'],
      `enabling another keeps the nested one: ${JSON.stringify(another)}`,
    );
    const both = operation('list_plugins', {});
    assert.deepEqual(
      [get(named(get(both, 'plugins'), 'pack/sub'), 'enabled'), get(both, 'enabled_count')],
      [true, 2],
      `and it is listed, enabled: ${JSON.stringify(both)}`,
    );
    assert.equal(get(both, 'enabled_but_missing'), undefined, 'every enabled plugin is there');
    rmSync(join(projectDir, 'addons', 'pack'), { recursive: true, force: true });
    const gone = operation('list_plugins', {});
    assert.deepEqual(
      get(gone, 'enabled_but_missing'),
      ['res://addons/pack/sub/plugin.cfg'],
      `an enabled plugin with no plugin.cfg is named: ${JSON.stringify(gone)}`,
    );
    operation('disable_plugin', { plugin_name: 'gdharness_editor' });
    operation('disable_plugin', { plugin_name: 'pack/sub' });
    assert.equal(readFileSync(projectFile, 'utf8'), beforePlugin, 'and both come out again');
  } finally {
    rmSync(join(projectDir, 'addons', 'pack'), { recursive: true, force: true });
  }

  const unloadable: Array<[string, string, string]> = [
    [
      'broken',
      '@tool\nextends EditorPlugin\n\n\nfunc _enter_tree() -> void\n\tpass\n',
      'res://addons/broken/plugin.gd does not compile, so the editor disables the plugin again at its next start. script_diagnostics names the error.',
    ],
    [
      'untooled',
      'extends EditorPlugin\n',
      'res://addons/untooled/plugin.gd is not a @tool script, so the editor loads nothing for it.',
    ],
    [
      'unplugged',
      '@tool\nextends Node\n',
      'res://addons/unplugged/plugin.gd does not extend EditorPlugin, so the editor loads nothing for it.',
    ],
    [
      'scriptless',
      '',
      'res://addons/scriptless/plugin.gd does not exist, so the editor will not enable the plugin.',
    ],
  ];
  try {
    for (const [plugin, source, note] of unloadable) {
      mkdirSync(join(projectDir, 'addons', plugin), { recursive: true });
      writeFileSync(
        join(projectDir, 'addons', plugin, 'plugin.cfg'),
        `[plugin]\n\nname="${plugin}"\nscript="plugin.gd"\n`,
      );
      if (source !== '') {
        writeFileSync(join(projectDir, 'addons', plugin, 'plugin.gd'), source);
      }
      const answer = operation('enable_plugin', { plugin_name: plugin });
      assert.deepEqual(
        [get(answer, 'action'), get(answer, 'note')],
        ['enabled', note],
        `${plugin} is enabled and the answer says why the editor will not load it: ${JSON.stringify(answer)}`,
      );
      operation('disable_plugin', { plugin_name: plugin });
    }
    assert.equal(readFileSync(projectFile, 'utf8'), beforePlugin, 'and each comes out again');
  } finally {
    for (const [plugin] of unloadable) {
      rmSync(join(projectDir, 'addons', plugin), { recursive: true, force: true });
    }
  }
}

export function checksInputActions({ godotPath, projectDir, projectFile, operation }: OperationsRig): void {
  const beforeAction = readFileSync(projectFile, 'utf8');
  const action = operation('add_input_action', {
    action_name: 'fixture_jump',
    events: [{ type: 'key', keycode: 'Space', ctrl: true }],
  });
  assert.equal(get(action, 'events_count'), 1);
  assert.equal(get(action, 'events', 0, 'keycode'), 32, 'Space is KEY_SPACE');
  assert.equal(get(action, 'events', 0, 'ctrl_pressed'), true);
  keptWhole(beforeAction, readFileSync(projectFile, 'utf8'), 'adding an input action');
  const boundTo = get(
    operation('get_project_setting', { setting: 'input/fixture_jump' }),
    'value',
    'events',
    0,
  );
  assert.deepEqual(
    [get(boundTo, 'class'), get(boundTo, 'keycode'), get(boundTo, 'ctrl_pressed')],
    ['InputEventKey', 32, true],
    JSON.stringify(boundTo),
  );
  assert.match(String(get(boundTo, 'text')), /Space/, JSON.stringify(boundTo));
  assert.equal(get(action, 'was_new'), true, JSON.stringify(action));
  assert.equal(get(action, 'old_events'), undefined, JSON.stringify(action));

  const rebound = operation('add_input_action', {
    action_name: 'fixture_jump',
    events: [{ type: 'key', keycode: 'W' }],
    deadzone: 0.2,
  });
  assert.deepEqual(
    [
      get(rebound, 'was_new'),
      get(rebound, 'old_deadzone'),
      get(rebound, 'events_count'),
      get(rebound, 'saved'),
    ],
    [false, 0.5, 1, true],
    JSON.stringify(rebound),
  );
  const oldEvents = asArray(get(rebound, 'old_events'));
  assert.equal(oldEvents.length, 1, JSON.stringify(rebound));
  assert.deepEqual(
    [get(oldEvents[0], 'class_name'), get(oldEvents[0], 'keycode'), get(oldEvents[0], 'ctrl_pressed')],
    ['InputEventKey', 32, true],
    JSON.stringify(rebound),
  );
  assert.match(String(get(oldEvents[0], 'text')), /Space/, JSON.stringify(rebound));
  const beforeUi = readFileSync(projectFile, 'utf8');
  const accept = operation('add_input_action', {
    action_name: 'ui_accept',
    events: [{ type: 'key', keycode: 'E' }],
  });
  assert.equal(get(accept, 'was_new'), false, JSON.stringify(accept));
  assert.ok(
    asArray(get(accept, 'old_events')).some((event) => String(get(event, 'text')).includes('Enter')),
    `the engine binds ui_accept to Enter: ${JSON.stringify(accept)}`,
  );
  const actions = asArray(get(operation('list_input_actions', {}), 'actions'));
  const listedAction = (actionName: string): unknown =>
    actions.find((entry) => get(entry, 'name') === actionName);
  assert.deepEqual(
    [
      get(listedAction('fixture_jump'), 'deadzone'),
      get(listedAction('fixture_jump'), 'events', 0, 'keycode'),
      get(listedAction('fixture_jump'), 'engineAction'),
      get(listedAction('ui_accept'), 'events', 0, 'keycode'),
      get(listedAction('ui_accept'), 'engineAction'),
    ],
    [0.2, 87, false, 69, true],
    JSON.stringify(actions),
  );
  assert.equal(
    listedAction('ui_cancel'),
    undefined,
    `an engine action left alone is not listed: ${JSON.stringify(actions)}`,
  );
  const physical = operation('add_input_action', {
    action_name: 'fixture_jump',
    events: [
      { type: 'key', keycode: 'W', physical: true },
      { type: 'joypad_button', button: 0 },
    ],
  });
  assert.deepEqual(
    [get(physical, 'deadzone'), get(physical, 'old_deadzone'), get(physical, 'events', 0)],
    [0.2, 0.2, { class_name: 'InputEventKey', text: 'W - Physical', physical_keycode: 87 }],
    JSON.stringify(physical),
  );
  const boundEverywhere = readFileSync(projectFile, 'utf8');
  const jumpLine = /^fixture_jump=\{[\s\S]*?\n\}$/m.exec(boundEverywhere)?.[0] ?? boundEverywhere;
  assert.equal(jumpLine.match(/"device":\s*-1,/g)?.length, 2, jumpLine);
  assert.match(jumpLine, /"keycode":\s*0,[^)]*"physical_keycode":\s*87,/, jumpLine);
  const relisted = asArray(get(operation('list_input_actions', {}), 'actions')).find(
    (entry) => get(entry, 'name') === 'fixture_jump',
  );
  assert.deepEqual(
    [get(relisted, 'events', 0, 'physical_keycode'), get(relisted, 'events', 0, 'keycode')],
    [87, undefined],
    `a physical binding reads back as one: ${JSON.stringify(relisted)}`,
  );
  assert.equal(get(relisted, 'events', 1, 'device'), undefined, JSON.stringify(relisted));
  writeFileSync(
    projectFile,
    boundEverywhere.replace(jumpLine, jumpLine.replace(/"device":\s*-1,/, '"device":2,')),
  );
  const onePad = asArray(get(operation('list_input_actions', {}), 'actions')).find(
    (entry) => get(entry, 'name') === 'fixture_jump',
  );
  assert.deepEqual(
    [get(onePad, 'events', 0, 'device'), get(onePad, 'events', 1, 'device')],
    [2, undefined],
    JSON.stringify(onePad),
  );
  writeFileSync(projectFile, beforeUi);
  const quoted = runRefusedOperation(godotPath, projectDir, 'add_input_action', {
    action_name: 'say "hi"',
    events: [{ type: 'key', keycode: 'Space' }],
  });
  assert.match(
    quoted.stderr,
    /"say \\"hi\\"" is not an action name the engine's Input Map takes: a name cannot hold \/ : = \\ or a double quote, or a control character\. jump, move_left or ui_menu are names it takes\./,
    quoted.stderr,
  );
  const unkeyed = runRefusedOperation(godotPath, projectDir, 'add_input_action', {
    action_name: 'fixture_dash',
    events: [{ type: 'key', keycode: 'Spacebarr' }],
  });
  assert.match(
    unkeyed.stderr,
    /Unknown key: Spacebarr\. The nearest key names are [^.]*\bSpace\b[^.]*\. A key is named by its letter, its digit, F1 to F35, one of: Space, Escape, Tab, [^.]*, Equal, or as the engine names it in the Input Map, such as Menu or QuoteLeft\./,
    unkeyed.stderr,
  );
  const lone = runRefusedOperation(godotPath, projectDir, 'add_input_action', {
    action_name: 'fixture_dash',
    events: [{ type: 'key', keycode: 'CapsLok' }],
  });
  assert.match(
    lone.stderr,
    /Unknown key: CapsLok\. The nearest key name is CapsLock\. A key is named by its letter/,
    lone.stderr,
  );
  const farOff = runRefusedOperation(godotPath, projectDir, 'add_input_action', {
    action_name: 'fixture_dash',
    events: [{ type: 'key', keycode: 'Qwxz' }],
  });
  assert.match(farOff.stderr, /Unknown key: Qwxz\. A key is named by its letter/, farOff.stderr);
  const chorded = runRefusedOperation(godotPath, projectDir, 'add_input_action', {
    action_name: 'fixture_dash',
    events: [{ type: 'key', keycode: 'Ctrl+Shift+QuoteLeft' }],
  });
  assert.match(
    chorded.stderr,
    /Ctrl\+Shift\+QuoteLeft is a key held with modifiers, which are fields of the event: give keycode QuoteLeft with ctrl true and shift true\./,
    chorded.stderr,
  );
  for (const keycode of ['Meta+A', 'A+B']) {
    const unchorded = runRefusedOperation(godotPath, projectDir, 'add_input_action', {
      action_name: 'fixture_dash',
      events: [{ type: 'key', keycode }],
    });
    assert.match(
      unchorded.stderr,
      new RegExp(
        `Unknown key: ${keycode.replace('+', '\\+')}\\.[^.]* A key held with Ctrl, Alt or Shift is bound with the event's ctrl, alt or shift\\. A key is named by`,
      ),
      unchorded.stderr,
    );
  }
  const unbound: [Record<string, unknown>, RegExp][] = [
    [
      { type: 'mouse_button' },
      /A mouse_button event needs button, a whole number from 1 to 9 \(1 left, 2 right, 3 middle, [^)]*8 and 9 the side buttons\): none was given\./,
    ],
    [{ type: 'mouse_button', button: 10 }, /A mouse_button event needs button, [^:]*: 10 was given\./],
    [
      { type: 'joypad_button', button: 1.5 },
      /A joypad_button event needs button, a whole number from 0 to 127 /,
    ],
    [
      { type: 'joypad_motion', axisValue: 1 },
      /A joypad_motion event needs axis, a whole number from 0 to 9 \(0 and 1 the left stick[^)]*\): none was given\./,
    ],
    [
      { type: 'joypad_motion', axis: 2, axisValue: 0.5 },
      /A joypad_motion event needs axisValue, -1 or 1, the way the axis is pushed: 0\.5 was given\./,
    ],
    [
      { type: 'joypad_motion', axis: 2 },
      /A joypad_motion event needs axisValue, -1 or 1, [^:]*: none was given\./,
    ],
    [
      { type: 'joypad_motion', axis: 2, axisValue: '1' },
      /A joypad_motion event needs axisValue, -1 or 1, [^:]*: "1" was given\./,
    ],
  ];
  for (const [event, refusal] of unbound) {
    const rejected = runRefusedOperation(godotPath, projectDir, 'add_input_action', {
      action_name: 'fixture_dash',
      events: [{ type: 'key', keycode: 'Space' }, event],
    });
    assert.match(rejected.stderr, refusal, `${JSON.stringify(event)}: ${rejected.stderr}`);
  }
  assert.equal(readFileSync(projectFile, 'utf8'), beforeUi, 'and nothing is written for any of them');
  const aimed = operation('add_input_action', {
    action_name: 'fixture_aim',
    events: [
      { type: 'joypad_motion', axis: 2, axisValue: -1 },
      { type: 'mouse_button', button: 9 },
      { type: 'joypad_button', button: 127 },
    ],
  });
  assert.deepEqual(
    asArray(get(aimed, 'events')).map((event) => [
      get(event, 'class_name'),
      get(event, 'axis') ?? get(event, 'button_index'),
      get(event, 'axis_value'),
    ]),
    [
      ['InputEventJoypadMotion', 2, -1],
      ['InputEventMouseButton', 9, undefined],
      ['InputEventJoypadButton', 127, undefined],
    ],
    JSON.stringify(aimed),
  );
  const engineNamed = operation('add_input_action', {
    action_name: 'fixture_menu',
    events: [
      { type: 'key', keycode: 'Menu' },
      { type: 'key', keycode: 'quoteleft' },
      { type: 'key', keycode: 'F13', shift: true },
    ],
  });
  assert.deepEqual(
    get(engineNamed, 'events'),
    [
      { class_name: 'InputEventKey', text: 'Menu', keycode: 4194370 },
      { class_name: 'InputEventKey', text: 'QuoteLeft', keycode: 96 },
      { class_name: 'InputEventKey', text: 'Shift+F13', keycode: 4194344, shift_pressed: true },
    ],
    JSON.stringify(engineNamed),
  );
  const listedAfter = asArray(get(operation('list_input_actions', {}), 'actions'));
  for (const [addAnswer, actionName] of [
    [aimed, 'fixture_aim'],
    [engineNamed, 'fixture_menu'],
  ] as const) {
    assert.deepEqual(
      get(addAnswer, 'events'),
      get(
        listedAfter.find((entry) => get(entry, 'name') === actionName),
        'events',
      ),
      JSON.stringify(listedAfter),
    );
  }
  writeFileSync(projectFile, beforeUi);
}

export function checksAudioBuses({ godotPath, projectDir, operation, named }: OperationsRig): void {
  assert.equal(
    existsSync(join(projectDir, 'default_bus_layout.tres')),
    false,
    'the fixture starts with no layout',
  );
  const unsaved = operation('get_audio_buses', {});
  assert.deepEqual(
    { onDisk: get(unsaved, 'layout_on_disk'), note: get(unsaved, 'note') },
    {
      onDisk: false,
      note: "Nothing is at res://default_bus_layout.tres, so these are the engine's default buses. The first change to a bus writes the layout there.",
    },
    JSON.stringify(unsaved),
  );
  const fixtureBus = operation('create_audio_bus', { bus_name: 'Fixture' });
  assert.equal(get(fixtureBus, 'bus', 'name'), 'Fixture', 'the bus carries the name it was given');
  assert.equal(get(fixtureBus, 'layout'), 'res://default_bus_layout.tres');
  const buses = operation('get_audio_buses', {});
  assert.equal(
    get(buses, 'layout_on_disk'),
    undefined,
    `once written, the layout is there: ${JSON.stringify(buses)}`,
  );
  assert.ok(named(get(buses, 'buses'), 'Master'), 'every project has a Master bus');
  assert.ok(named(get(buses, 'buses'), 'Fixture'), 'the layout was written, so a fresh process sees the bus');
  const second = operation('create_audio_bus', { bus_name: 'Second' });
  const layoutNames = (answer: unknown): unknown[] =>
    asArray(get(answer, 'buses')).map((bus) => [get(bus, 'index'), get(bus, 'name'), get(bus, 'send')]);
  assert.deepEqual(
    [get(second, 'bus', 'index'), get(second, 'bus', 'name'), get(second, 'bus', 'send')],
    [1, 'Second', 'Master'],
    `the new bus is where it went: ${JSON.stringify(second)}`,
  );
  assert.deepEqual(
    layoutNames(operation('get_audio_buses', {})),
    [
      [0, 'Master', ''],
      [1, 'Second', 'Master'],
      [2, 'Fixture', 'Master'],
    ],
    'and the bus that was there keeps its name, one further along',
  );
  const twice = runRefusedOperation(godotPath, projectDir, 'create_audio_bus', { bus_name: 'Fixture' });
  assert.equal(twice.answer, null, 'a name a bus already has is refused');
  assert.match(twice.stderr, /A bus named Fixture already exists, at index 2/, twice.stderr);

  const effects = (answer: unknown): unknown[] =>
    asArray(get(answer, 'bus', 'effects')).map((effect) => get(effect, 'type'));
  const reverb = operation('set_audio_bus_effect', {
    bus_index: 2,
    effect_index: 0,
    effect_type: 'AudioEffectReverb',
  });
  assert.deepEqual(effects(reverb), ['AudioEffectReverb'], `no padding: ${JSON.stringify(reverb)}`);
  const chorus = operation('set_audio_bus_effect', { bus_index: 2, effect_index: 0, effect_type: 'Chorus' });
  assert.deepEqual(
    [effects(chorus), get(chorus, 'replaced'), get(chorus, 'effect_type')],
    [['AudioEffectChorus'], 'AudioEffectReverb', 'AudioEffectChorus'],
    `the effect in the slot is replaced, not pushed along: ${JSON.stringify(chorus)}`,
  );
  const layoutFile = join(projectDir, 'default_bus_layout.tres');
  writeFileSync(
    layoutFile,
    readFileSync(layoutFile, 'utf8').replace(
      /(\[sub_resource type="AudioEffectChorus"[^\]]*\]\n)/,
      '$1dry = 0.25\n',
    ),
  );
  assert.match(readFileSync(layoutFile, 'utf8'), /\ndry = 0\.25\n/, 'the chorus was tuned');
  const off = operation('set_audio_bus_effect', {
    bus_index: 2,
    effect_index: 0,
    effect_type: 'Chorus',
    enabled: false,
  });
  assert.deepEqual(
    [get(off, 'kept'), get(off, 'replaced'), effects(off)],
    [true, undefined, ['AudioEffectChorus']],
    `the chorus already there is kept: ${JSON.stringify(off)}`,
  );
  const tuned = readFileSync(layoutFile, 'utf8');
  assert.match(tuned, /\ndry = 0\.25\n/, `with its tuning: ${tuned}`);
  assert.match(tuned, /\nbus\/2\/effect\/0\/enabled = false\n/, `and turned off: ${tuned}`);
  const beyond = runRefusedOperation(godotPath, projectDir, 'set_audio_bus_effect', {
    bus_index: 2,
    effect_index: 3,
    effect_type: 'Reverb',
  });
  assert.equal(beyond.answer, null, 'a slot past the one after the last is refused');
  assert.match(
    beyond.stderr,
    /Bus 2 has 1 effect, so effect_index can be 0 to 1, where 1 adds one after the last/,
    beyond.stderr,
  );

  const child = operation('create_audio_bus', { bus_name: 'Child', parent_bus_index: 1 });
  assert.deepEqual(
    [get(child, 'bus', 'index'), get(child, 'bus', 'send')],
    [2, 'Second'],
    JSON.stringify(child),
  );
  const removed = operation('remove_audio_bus', { bus_name: 'Second' });
  assert.deepEqual(get(removed, 'resent'), { buses: ['Child'], to: 'Master' }, JSON.stringify(removed));
  assert.deepEqual(
    layoutNames(operation('get_audio_buses', {})),
    [
      [0, 'Master', ''],
      [1, 'Child', 'Master'],
      [2, 'Fixture', 'Master'],
    ],
    'and the layout a fresh process reads has it gone',
  );
}

export function checksAudioBusRefusals({
  godotPath,
  projectDir,
  projectFile,
  operation,
  named,
}: OperationsRig): void {
  const master = runRefusedOperation(godotPath, projectDir, 'remove_audio_bus', { bus_name: 'Master' });
  assert.match(
    master.stderr,
    /Master is the bus every other ends in, so it cannot be removed/,
    master.stderr,
  );
  const absentBus = runRefusedOperation(godotPath, projectDir, 'remove_audio_bus', { bus_name: 'Nope' });
  assert.match(
    absentBus.stderr,
    /No bus named Nope\. The buses are Master, Child, Fixture\./,
    absentBus.stderr,
  );

  assert.deepEqual(operation('remove_input_action', { action_name: 'fixture_jump' }), {
    action_name: 'fixture_jump',
    removed: true,
    saved: true,
  });
  assert.doesNotMatch(
    readFileSync(projectFile, 'utf8'),
    /fixture_jump/,
    'and project.godot no longer has it',
  );
  const builtIn = runRefusedOperation(godotPath, projectDir, 'remove_input_action', {
    action_name: 'ui_accept',
  });
  const untouchedBinding =
    "ui_accept is one of the engine's own actions, and project.godot does not rebind it, so there is nothing to remove: the engine's binding holds. Rebind it with add_input_action.";
  assert.ok(builtIn.stderr.includes(untouchedBinding), builtIn.stderr);
  operation('add_input_action', { action_name: 'ui_accept', events: [{ type: 'key', keycode: 'E' }] });
  const reboundRefused = runRefusedOperation(godotPath, projectDir, 'remove_input_action', {
    action_name: 'ui_accept',
  });
  assert.ok(
    reboundRefused.stderr.includes(
      "ui_accept is one of the engine's own actions, so it cannot be removed. project_settings unset input/ui_accept puts the engine's binding back, and add_input_action rebinds it.",
    ),
    reboundRefused.stderr,
  );
  assert.equal(get(operation('unset_project_setting', { setting: 'input/ui_accept' }), 'removed'), true);
  assert.doesNotMatch(readFileSync(projectFile, 'utf8'), /^ui_accept=/m, 'and the file holds no binding');
  const restored = runRefusedOperation(godotPath, projectDir, 'remove_input_action', {
    action_name: 'ui_accept',
  });
  assert.ok(restored.stderr.includes(untouchedBinding), restored.stderr);
  const missingAction = runRefusedOperation(godotPath, projectDir, 'remove_input_action', {
    action_name: 'fixture_jump',
  });
  assert.match(
    missingAction.stderr,
    /This project has no input action named fixture_jump/,
    missingAction.stderr,
  );

  const classes = operation('query_classes', { filter: 'camera', category: 'node' });
  assert.ok(asArray(get(classes, 'classes')).includes('Camera2D'));
  assert.ok(
    asNumber(get(classes, 'filtered_count')) < asNumber(get(classes, 'total_classes')),
    'the filter should exclude something',
  );

  const offered = asArray(
    get(
      TOOL_SPECS.find((spec) => spec.name === 'editor_classes'),
      'parameters',
      'category',
      'enum',
    ),
  ).map(String);
  assert.ok(offered.length >= 12, `the schema's categories: ${offered.join(', ')}`);
  for (const category of offered) {
    const found = operation('query_classes', { category });
    assert.ok(
      asNumber(get(found, 'filtered_count')) > 0,
      `${category} answers classes: ${JSON.stringify(found)}`,
    );
  }
  const bodies = asArray(get(operation('query_classes', { category: 'physics' }), 'classes'));
  assert.ok(
    bodies.includes('CharacterBody2D') && bodies.includes('CharacterBody3D'),
    `physics is both families: ${bodies.join(', ')}`,
  );
  const threeD = asArray(get(operation('query_classes', { category: 'physics3d' }), 'classes'));
  assert.ok(
    threeD.includes('CharacterBody3D') && !threeD.includes('CharacterBody2D'),
    `physics3d is the 3D bodies: ${threeD.join(', ')}`,
  );

  const classInfo = operation('query_class_info', { class_name: 'Camera2D' });
  assert.equal(get(classInfo, 'parent_class'), 'Node2D');
  assert.ok(asNumber(get(classInfo, 'methods_count')) > 0);
  assert.ok(named(get(classInfo, 'properties'), 'zoom'));
  const zoom = asArray(get(classInfo, 'properties')).find((one) => get(one, 'name') === 'zoom');
  assert.deepEqual(get(zoom, 'default'), { _type: 'Vector2', x: 1, y: 1 }, JSON.stringify(zoom));
}
