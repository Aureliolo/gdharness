import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createProject } from '../support/engine/project.js';
import { runOperation, runOperationScript } from '../support/engine/scripts.js';
import { asArray, asString, get } from '../support/json.js';
import { sweep } from '../support/sweep.js';

export function testAConnectionNamesWhatItReaches(godotPath: string): void {
  const dir = createProject(godotPath);
  try {
    mkdirSync(join(dir, 'conn'));
    const files: Record<string, string> = {
      'base.gd': 'extends Node\n\nsignal shouted\n\n\nfunc greet() -> void:\n\tpass\n',
      'named_base.gd': 'class_name GdhFixtureBase extends Node2D\n\n\nfunc wave() -> void:\n\tpass\n',
      'hero.gd':
        'extends "base.gd"\n\n\nfunc _on_go() -> void:\n\tpass\n\n\nclass Inner:\n' +
        '\tfunc hidden_method() -> void:\n\t\tpass\n',
      'waver.gd': '@tool extends GdhFixtureBase\n',
      'loop_a.gd': 'extends "loop_b.gd"\n',
      'loop_b.gd': 'extends "loop_a.gd"\n',
      'part.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://conn/base.gd" id="1"]\n\n' +
        '[node name="Part" type="Node2D"]\nscript = ExtResource("1")\n',
      'inherited.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://conn/part.tscn" id="1"]\n\n' +
        '[node name="Derived" instance=ExtResource("1")]\n\n' +
        '[connection signal="ready" from="." to="." method="missing_here"]\n' +
        '[connection signal="ready" from="." to="." method="greet"]\n',
      'main.tscn':
        '[gd_scene format=3]\n\n' +
        '[ext_resource type="Script" path="res://conn/hero.gd" id="1"]\n' +
        '[ext_resource type="Script" path="res://conn/waver.gd" id="2"]\n' +
        '[ext_resource type="PackedScene" path="res://conn/part.tscn" id="3"]\n' +
        '[ext_resource type="Script" path="res://conn/loop_a.gd" id="4"]\n\n' +
        '[sub_resource type="GDScript" id="GDScript_in"]\nscript/source = "extends Node\n"\n\n' +
        '[node name="Hub" type="Node"]\nscript = ExtResource("1")\n\n' +
        '[node name="Go" type="Button" parent="."]\n\n' +
        '[node name="Wave" type="Node2D" parent="."]\nscript = ExtResource("2")\n\n' +
        '[node name="Part" parent="." instance=ExtResource("3")]\n\n' +
        '[node name="Looped" type="Node" parent="."]\nscript = ExtResource("4")\n\n' +
        '[node name="Builtin" type="Node" parent="."]\nscript = SubResource("GDScript_in")\n\n' +
        '[node name="Child" parent="Part"]\n\n' +
        '[node name="Dangling" type="Node" parent="."]\nscript = ExtResource("99")\n\n' +
        [
          ['pressed', 'Go', '.', '_on_go'],
          ['pressed', 'Go', '.', 'greet'],
          ['pressed', 'Go', '.', 'hidden_method'],
          ['pressed', 'Go', 'Wave', 'wave'],
          ['pressed', 'Go', 'Wave', 'queue_free'],
          ['pressed', 'Go', 'Wave', 'nope'],
          ['nope_signal', 'Go', '.', '_on_go'],
          ['shouted', '.', 'Part', 'greet'],
          ['shouted', '.', 'Part', 'absent_in_part'],
          ['pressed', 'Go', 'Looped', 'anything'],
          ['pressed', 'Go', 'Builtin', 'anything'],
          ['pressed', 'Go', 'Part/Child', 'anything'],
          ['pressed', 'Go', 'Dangling', 'anything'],
        ]
          .map(
            ([signal, from, to, method]) =>
              `[connection signal="${signal}" from="${from}" to="${to}" method="${method}"]\n`,
          )
          .join(''),
    };
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(dir, 'conn', name), content);
    }
    const method = ', a method that node does not have, so every emission fails to call it.';
    const expected = [
      `res://conn/inherited.tscn connects Derived.ready to Derived.missing_here${method}`,
      `res://conn/main.tscn connects Go.nope_signal to Hub._on_go, a signal that node does not have, so the engine drops it as the scene loads.`,
      `res://conn/main.tscn connects Go.pressed to Hub.hidden_method${method}`,
      `res://conn/main.tscn connects Go.pressed to Wave.nope${method}`,
      `res://conn/main.tscn connects Hub.shouted to Part.absent_in_part${method}`,
    ];
    const validated = runOperation(godotPath, dir, 'validate_project', {});
    assert.ok(asArray(get(validated, 'checks_performed')).includes('connections'), JSON.stringify(validated));
    const warned = asArray(get(validated, 'warnings'))
      .filter((warning) => get(warning, 'check') === 'connections')
      .map((warning) => asString(get(warning, 'message')))
      .toSorted();
    assert.deepEqual(warned, expected, JSON.stringify(get(validated, 'warnings')));
    const health = runOperation(godotPath, dir, 'get_project_health', {});
    const noted = asArray(get(health, 'checks', 'scenes', 'details'))
      .map((detail) => asString(detail))
      .filter((detail) => detail.includes(' connects '))
      .toSorted();
    assert.deepEqual(noted, expected, JSON.stringify(health));
  } finally {
    sweep(dir);
  }
}

export function testASceneTreeSaysWhatTheEngineDidNotRead(godotPath: string): void {
  const dir = createProject(godotPath);
  try {
    mkdirSync(join(dir, 'cut'));
    writeFileSync(join(dir, 'cut', 'part.tscn'), '[gd_scene format=3]\n\n[node name="Part" type="Node2D"]\n');
    const scene = (missing: string, after: string): string =>
      '[gd_scene format=3]\n\n' +
      '[ext_resource type="PackedScene" path="res://cut/part.tscn" id="1_p"]\n' +
      `${missing}\n\n` +
      '[node name="Main" type="Node2D"]\n\n' +
      '[node name="Kept" parent="." instance=ExtResource("1_p")]\n\n' +
      '[node name="Label" type="Label" parent="."]\nunique_name_in_owner = true\n\n' +
      after;
    const goneScene = '[ext_resource type="PackedScene" path="res://cut/gone.tscn" id="2_g"]';
    writeFileSync(
      join(dir, 'cut', 'stops.tscn'),
      scene(
        goneScene,
        '[node name="Gone" parent="." instance=ExtResource("2_g")]\n\n' +
          '[node name="Panel" type="Panel" parent="." groups=["ui"]]\n\n' +
          '[node name="Title" type="Label" parent="Panel"]\n',
      ),
    );
    writeFileSync(
      join(dir, 'cut', 'last.tscn'),
      scene(goneScene, '[node name="Gone" parent="." instance=ExtResource("2_g")]\n'),
    );
    writeFileSync(
      join(dir, 'cut', 'texture.tscn'),
      scene(
        '[ext_resource type="Texture2D" path="res://cut/gone.png" id="2_t"]',
        '[node name="Icon" type="Sprite2D" parent="."]\ntexture = ExtResource("2_t")\n\n' +
          '[node name="Panel" type="Panel" parent="."]\n',
      ),
    );
    const read = (file: string): unknown => {
      const run = runOperationScript(godotPath, dir, 'read_scene_tree', { scene_path: `res://cut/${file}` });
      assert.equal(run.status, 0, `${file}: ${run.stdout}\n${run.stderr}`);
      return run.answer;
    };
    const names = (answer: unknown): unknown[] =>
      asArray(get(answer, 'tree', 'children')).map((child) => get(child, 'name'));
    const stops = read('stops.tscn');
    assert.deepEqual(names(stops), ['Kept', 'Label'], JSON.stringify(stops));
    assert.deepEqual(
      get(stops, 'notRead'),
      {
        nodes: ['Gone', 'Panel', 'Panel/Title'],
        note: 'The engine stops reading res://cut/stops.tscn at Gone, which instances res://cut/gone.tscn, a scene it could not load, so a game loads the scene without these nodes. The tree is the scene as the engine reads it.',
      },
      JSON.stringify(stops),
    );
    const last = read('last.tscn');
    assert.deepEqual(names(last), ['Kept', 'Label'], JSON.stringify(last));
    assert.deepEqual(get(last, 'notRead', 'nodes'), ['Gone'], JSON.stringify(last));
    const texture = read('texture.tscn');
    assert.deepEqual(names(texture), ['Kept', 'Label', 'Icon', 'Panel'], JSON.stringify(texture));
    assert.equal(
      get(texture, 'notRead'),
      undefined,
      `a missing texture cuts nothing: ${JSON.stringify(texture)}`,
    );
  } finally {
    sweep(dir);
  }
}

export function testAConnectionPassesWhatItsMethodTakes(godotPath: string): void {
  const dir = createProject(godotPath);
  try {
    mkdirSync(join(dir, 'args'));
    const script = [
      'extends Node',
      '',
      'signal shouted(a: int, b: int)',
      '',
      '',
      'func one(a: int) -> void:\n\tpass',
      'func none() -> void:\n\tpass',
      'func pair(a: int, b: int = 2) -> void:\n\tpass',
      'func rest_one(a: int, ...more: Array) -> void:\n\tpass',
      'func rest(...more: Array) -> void:\n\tpass',
      'func two(\n\ta: bool,\n\tb: int,\n) -> void:\n\tpass',
      'func commented(\n\ta: bool,  # the (pressed) state)\n) -> void:\n\tpass',
      'func three(a: bool, b: Vector2, c: String) -> void:\n\tpass',
      '@rpc("any_peer") func remote_hit(a: bool) -> void:\n\tpass',
      '',
    ].join('\n');
    writeFileSync(join(dir, 'args', 'hub.gd'), script);
    const connections: [string, string, string, string, string][] = [
      ['timeout', 'T', '.', 'one', ''],
      ['pressed', 'B', '.', 'none', ' binds= [5]'],
      ['toggled', 'B', '.', 'none', ''],
      ['timeout', 'T', '.', 'pair', ''],
      ['timeout', 'T', '.', 'rest_one', ''],
      ['timeout', 'T', 'T', 'queue_free', ' binds= [1]'],
      ['timeout', 'T', 'T', 'call_deferred', ''],
      ['toggled', 'B', '.', 'none', ' unbinds=1'],
      ['toggled', 'B', '.', 'pair', ''],
      ['toggled', 'B', '.', 'rest', ''],
      ['toggled', 'B', '.', 'two', ' binds= [7]'],
      ['toggled', 'B', '.', 'commented', ''],
      ['toggled', 'B', '.', 'three', ' binds= [Vector2(1, 2), "x, y"]'],
      ['toggled', 'B', '.', 'remote_hit', ''],
      ['shouted', '.', '.', 'none', ''],
      ['timeout', 'T', 'T', 'start', ''],
      ['pressed', 'B', '.', 'one', ' flags=18'],
      ['toggled', 'B', '.', 'one', ' flags=18 unbinds=1'],
      ['pressed', 'B', '.', 'two', ' flags=18 binds= [7]'],
      ['timeout', 'T', '.', 'none', ' flags=18'],
    ];
    writeFileSync(
      join(dir, 'args', 'main.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://args/hub.gd" id="1"]\n\n' +
        '[node name="Hub" type="Node"]\nscript = ExtResource("1")\n\n' +
        '[node name="T" type="Timer" parent="."]\n\n[node name="B" type="Button" parent="."]\n\n' +
        connections
          .map(
            ([signal, from, to, method, extra]) =>
              `[connection signal="${signal}" from="${from}" to="${to}" method="${method}"${extra}]\n`,
          )
          .join(''),
    );
    const fails = ', so every emission fails to call it.';
    const expected = [
      `res://args/main.tscn connects B.pressed to Hub.none, which takes 0 arguments where the connection passes 1${fails}`,
      `res://args/main.tscn connects B.toggled to Hub.none, which takes 0 arguments where the connection passes 1${fails}`,
      `res://args/main.tscn connects T.timeout to Hub.one, which takes 1 argument where the connection passes 0${fails}`,
      `res://args/main.tscn connects T.timeout to Hub.pair, which takes 1 to 2 arguments where the connection passes 0${fails}`,
      `res://args/main.tscn connects T.timeout to Hub.rest_one, which takes at least 1 argument where the connection passes 0${fails}`,
      `res://args/main.tscn connects T.timeout to T.call_deferred, which takes at least 1 argument where the connection passes 0${fails}`,
      `res://args/main.tscn connects T.timeout to T.queue_free, which takes 0 arguments where the connection passes 1${fails}`,
      `res://args/main.tscn connects T.timeout to Hub.none, which takes 0 arguments where the connection passes 1${fails}`,
    ].toSorted();
    const validated = runOperation(godotPath, dir, 'validate_project', {});
    const warned = asArray(get(validated, 'warnings'))
      .filter((warning) => get(warning, 'check') === 'connections')
      .map((warning) => asString(get(warning, 'message')))
      .toSorted();
    assert.deepEqual(warned, expected, JSON.stringify(get(validated, 'warnings')));
    const health = runOperation(godotPath, dir, 'get_project_health', {});
    const noted = asArray(get(health, 'checks', 'scenes', 'details'))
      .map((detail) => asString(detail))
      .filter((detail) => detail.includes(' connects '))
      .toSorted();
    assert.deepEqual(noted, expected, JSON.stringify(health));
  } finally {
    sweep(dir);
  }
}
