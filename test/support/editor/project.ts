import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { EDITOR_PLUGINS, installAddons, RUNTIME_AUTOLOAD, writeLoader } from '../../../src/setup.js';
import { pixelPng, solidPng } from '../png.js';
import { HOOKS_GD } from './hooks-plugin.js';
import { SCENE_FILES } from './scene-files.js';

export const SCENE = 'res://fixture.tscn';
export const FIXTURE_ACTION = 'fixture_action';

const MAIN_GD = [
  'extends Node',
  '',
  'signal ticked(at: int)',
  '',
  'var ringer: Ringer = Ringer.new()',
  'var peal: Peal.Kind = Peal.Kind.SHORT',
  'var pealer: Peal = Peal.new()',
  '',
  '## Changed only by the game, so waiting on it is waiting on something real.',
  'var ticks: int = 0',
  '## Changed only from outside, so a case can set it and read it back without racing.',
  'var stash: int = 0',
  '## Set to 42 a second in, which is what there is to wait for.',
  'var answer: int = 0',
  '## Raised by the button, so a click is judged by what the game did rather than by the answer',
  '## the tool gave about itself.',
  'var clicks: int = 0',
  '## The last action and key the tree was handed, which says whether an injected one arrived.',
  'var acted: String = ""',
  'var keyed: int = 0',
  '## Set from _ready through a call, so there is a frame to step into and back out of.',
  'var doubled: int = 0',
  '## A property holding a node rather than a number, which is what a wait for the wrong kind of',
  '## value has to be refused against: comparing one with a string is a hard error in GDScript.',
  'var held: Node = null',
  '',
  '',
  'func _ready() -> void:',
  '\tvar total: int = 2 + 2',
  '\tprint("the game said ", total)',
  '\tdoubled = _twice(total)',
  '',
  '\tvar ticker: Timer = Timer.new()',
  '\tticker.name = "Ticker"',
  '\tticker.wait_time = 0.2',
  '\tticker.autostart = true',
  '\tadd_child(ticker)',
  '\tticker.timeout.connect(_tick)',
  '\theld = ticker',
  '',
  '\tvar late: Timer = Timer.new()',
  '\tlate.name = "Late"',
  '\tlate.wait_time = 1.0',
  '\tlate.one_shot = true',
  '\tlate.autostart = true',
  '\tadd_child(late)',
  '\tlate.timeout.connect(_answer)',
  '',
  '\tvar panel: Control = Control.new()',
  '\tpanel.name = "Panel"',
  '\tpanel.position = Vector2(10, 20)',
  '\tpanel.size = Vector2(320, 240)',
  '\tadd_child(panel)',
  '',
  '\tvar press: Button = Button.new()',
  '\tpress.name = "Press"',
  '\tpress.text = "Go"',
  '\tpress.position = Vector2(2, 2)',
  '\tpress.size = Vector2(40, 20)',
  '\tadd_child(press)',
  '\tpress.pressed.connect(_pressed)',
  '',
  '',
  'func _input(event: InputEvent) -> void:',
  '\tif event is InputEventAction:',
  '\t\tvar action: InputEventAction = event',
  '\t\tacted = action.action',
  '\telif event is InputEventKey:',
  '\t\tvar key: InputEventKey = event',
  '\t\tkeyed = key.keycode',
  '',
  '',
  'func _tick() -> void:',
  '\tticks += 1',
  '\tticked.emit(ticks)',
  '',
  '',
  'func _answer() -> void:',
  '\tanswer = 42',
  '',
  '',
  'func _pressed() -> void:',
  '\tclicks += 1',
  '',
  '',
  'func stow(value: int) -> int:',
  '\tstash = value',
  '\treturn stash',
  '',
  '',
  'func peek() -> int:',
  '\treturn stash',
  '',
  '',
  '## Printed on demand, so a case can put a line in the console after the last time anything read',
  '## it. What the adapter is still holding when the next play starts is the whole question.',
  'func announce() -> void:',
  '\tprint("the first run said its piece")',
  '',
  '',
  'func peek_clicks() -> int:',
  '\treturn clicks',
  '',
  '',
  'func last_action() -> String:',
  '\treturn acted',
  '',
  '',
  'func last_key() -> int:',
  '\treturn keyed',
  '',
  '',
  '## What the game itself was handed, which is whatever followed `--` on its command line.',
  'func given_args() -> PackedStringArray:',
  '\treturn OS.get_cmdline_user_args()',
  '',
  '',
  '## The whole command line, so a case that finds nothing above can say what did arrive.',
  'func given_command_line() -> PackedStringArray:',
  '\treturn OS.get_cmdline_args()',
  '',
  '',
  `func holding() -> bool:`,
  `\treturn Input.is_action_pressed("${FIXTURE_ACTION}")`,
  '',
  '',
  'func _twice(n: int) -> int:',
  '\treturn n * 2',
  '',
  '',
  'func break_on_purpose() -> void:',
  '\tvar nobody: Node = get_node_or_null("NoSuchNode")',
  '\tstash = nobody.get_index()',
  '',
  '',
  'func leave() -> void:',
  '\tget_tree().quit()',
  '',
];

export const PEAL_GD = [
  'class_name Peal',
  'extends RefCounted',
  '',
  'enum Kind { SHORT, LONG }',
  '',
  'const ROUNDS: int = 2',
  '',
  '',
  'static func count() -> int:',
  '\treturn ROUNDS',
  '',
  '',
  'func chime() -> int:',
  '\treturn ROUNDS',
  '',
];

export const TOWER_GD = [
  'extends Node',
  '',
  '',
  'func kind() -> Peal.Kind:',
  '\treturn Peal.Kind.LONG',
  '',
  '',
  'func rounds() -> int:',
  '\treturn Peal.ROUNDS',
  '',
  '',
  'func counted() -> int:',
  '\treturn Peal.count()',
  '',
];

export const BREAK_LINE = MAIN_GD.findIndex((line) => line.includes('print(')) + 1;

export function createProject(): string {
  // The editor answers with the real path: the temp directory is a symlink on macOS and an 8.3 name
  // on Windows.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'gdharness-editor-')));

  installAddons(dir);
  writeLoader(dir);

  writeFileSync(
    join(dir, 'project.godot'),
    [
      '; Engine configuration file.',
      'config_version=5',
      '',
      '[application]',
      'config/name="GdharnessEditorFixture"',
      'run/main_scene="res://main.tscn"',
      '',
      '[editor]',
      '',
      'run/main_run_args="--headless"',
      '',
      '[debug]',
      'gdscript/warnings/exclude_addons=false',
      'gdscript/warnings/untyped_declaration=2',
      'gdscript/warnings/inferred_declaration=2',
      'gdscript/warnings/unsafe_property_access=2',
      'gdscript/warnings/unsafe_method_access=2',
      'gdscript/warnings/unsafe_cast=2',
      'gdscript/warnings/static_called_on_instance=2',
      '',
      '[editor_plugins]',
      `enabled=PackedStringArray(${[...EDITOR_PLUGINS, 'fixture_hooks'].map((name) => `"res://addons/${name}/plugin.cfg"`).join(', ')})`,
      '',
      '[network]',
      '',
      'limits/debugger/max_queued_messages=3072',
      '',
      '[autoload]',
      '',
      `${RUNTIME_AUTOLOAD.name}="*res://${RUNTIME_AUTOLOAD.path}"`,
      '',
      '[input]',
      '',
      `${FIXTURE_ACTION}={`,
      '"deadzone": 0.2,',
      '"events": []',
      '}',
      '',
    ].join('\n'),
  );

  writeFileSync(
    join(dir, 'sound.gd'),
    [
      'extends Node',
      '',
      'signal rang(times: int)',
      '',
      'var count: int = 0',
      '',
      '',
      'func ring(times: int) -> int:',
      '\tcount += times',
      '\trang.emit(count)',
      '\treturn count',
      '',
    ].join('\n'),
  );

  writeFileSync(
    join(dir, 'broken.gd'),
    ['extends Node', '', '', 'func ring( -> int:', '\tpass', ''].join('\n'),
  );

  writeFileSync(
    join(dir, 'clapper.gd'),
    ['class_name Clapper', 'extends Node', '', '', 'func weight() -> int:', '\treturn 1', ''].join('\n'),
  );

  const crowd = Number(process.env['GDHARNESS_EXTRA_CLASSES'] ?? '0');
  if (crowd > 0) {
    mkdirSync(join(dir, 'crowd'), { recursive: true });
    for (let index = 0; index < crowd; index += 1) {
      writeFileSync(
        join(dir, 'crowd', `filler_${index}.gd`),
        [
          `class_name Filler${index}`,
          'extends Node',
          '',
          '',
          'func value() -> int:',
          `\treturn ${index}`,
          '',
        ].join('\n'),
      );
    }
  }

  writeFileSync(
    join(dir, 'bell.gd'),
    [
      'class_name Bell',
      'extends Node',
      '',
      'var clapper: Clapper = Clapper.new()',
      'var tolls: int = 0',
      '',
      '',
      'func toll() -> int:',
      '\ttolls += clapper.weight()',
      '\treturn tolls',
      '',
    ].join('\n'),
  );

  writeFileSync(
    join(dir, 'ringer.gd'),
    [
      'class_name Ringer',
      'extends Node',
      '',
      'var bell: Bell = Bell.new()',
      '',
      '',
      'func ring_once() -> int:',
      '\treturn bell.toll()',
      '',
    ].join('\n'),
  );

  writeFileSync(join(dir, 'peal.gd'), PEAL_GD.join('\n'));
  writeFileSync(join(dir, 'tower.gd'), TOWER_GD.join('\n'));

  writeFileSync(join(dir, 'main.gd'), MAIN_GD.join('\n'));
  writeFileSync(
    join(dir, 'main.tscn'),
    [
      '[gd_scene load_steps=3 format=3]',
      '',
      '[ext_resource type="Script" path="res://main.gd" id="1_main"]',
      '[ext_resource type="Script" path="res://ringer.gd" id="2_ringer"]',
      '',
      '[node name="Main" type="Node"]',
      'script = ExtResource("1_main")',
      '',
      '[node name="Ringer" type="Node" parent="."]',
      'script = ExtResource("2_ringer")',
      '',
    ].join('\n'),
  );

  mkdirSync(join(dir, 'addons', 'fixture_hooks'), { recursive: true });
  writeFileSync(
    join(dir, 'addons', 'fixture_hooks', 'plugin.cfg'),
    [
      '[plugin]',
      '',
      'name="fixture_hooks"',
      'description=""',
      'author=""',
      'version="1"',
      'script="plugin.gd"',
      '',
    ].join('\n'),
  );
  writeFileSync(join(dir, 'addons', 'fixture_hooks', 'plugin.gd'), HOOKS_GD.join('\n'));
  for (const [name, lines] of Object.entries(SCENE_FILES)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), lines.join('\n'));
  }
  writeFileSync(
    join(dir, 'tiles', 'atlas.png'),
    pixelPng(8, 4, (x) => (x < 4 ? [200, 60, 60, 255] : [0, 0, 0, 0])),
  );
  mkdirSync(join(dir, 'pictures'), { recursive: true });
  writeFileSync(join(dir, 'pictures', 'stave.png'), solidPng(40, 160, 40));

  writeFileSync(
    join(dir, 'states.tscn'),
    [
      '[gd_scene load_steps=2 format=3]',
      '',
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]',
      '',
      '[node name="Root" type="Node2D"]',
      '',
      '[node name="Tree" type="AnimationTree" parent="."]',
      'tree_root = SubResource("StateMachine_1")',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'moves', 'treed.tscn'),
    [
      '[gd_scene load_steps=3 format=3]',
      '',
      '[ext_resource type="AnimationLibrary" path="res://moves/library.tres" id="1_library"]',
      '',
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]',
      '',
      '[node name="Root" type="Node2D"]',
      '',
      '[node name="Body" type="Node2D" parent="."]',
      '',
      '[node name="Player" type="AnimationPlayer" parent="Body"]',
      'libraries = {',
      '&"moves": ExtResource("1_library")',
      '}',
      '',
      '[node name="Tree" type="AnimationTree" parent="."]',
      'tree_root = SubResource("StateMachine_1")',
      'anim_player = NodePath("../Body/Player")',
      '',
    ].join('\n'),
  );

  return dir;
}
