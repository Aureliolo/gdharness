import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnHidden } from '../../../src/spawn.js';

export function writeObjectCallProject(project: string): void {
  writeFileSync(
    join(project, 'part.gd'),
    'class_name Part\nextends RefCounted\n\nconst KIND := "part"\n\nvar label: String = ""\n',
  );
  writeFileSync(join(project, 'wheel.gd'), 'class_name Wheel\nextends Part\n');
  writeFileSync(
    join(project, 'chooser.gd'),
    'class_name Chooser\nextends RefCounted\n\n\nstatic func best(values: Array) -> int:\n\treturn values.max()\n\n\n' +
      'static func named_of(node: Node) -> String:\n\treturn node.name\n\n\nfunc not_static() -> int:\n\treturn 1\n',
  );
  writeFileSync(
    join(project, 'shape.gd'),
    '@abstract class_name Shape\nextends RefCounted\n\n\nstatic func sides() -> int:\n\treturn 4\n',
  );
  writeFileSync(join(project, 'main_rules.gd'), 'class_name Main\nextends RefCounted\n');
  writeFileSync(
    join(project, 'main.gd'),
    'extends Node\n\nconst STOCK_NOTE := "held"\n\nvar items: Array[Part] = []\nvar mounted: Part = null\n' +
      'var by_name: Dictionary[String, Part] = {"head": null}\n' +
      'var spare: RefCounted = RefCounted.new()\nvar count: int = 3\nvar later_took: int = 0\n' +
      'var done_at: Array[int] = []\nvar tally: Dictionary[String, int] = {}\nvar board: Array[int] = []\n' +
      'var ledger: Dictionary = {"zeta": 1, "alpha": 2, "mid": 3}\n' +
      'var names: PackedStringArray = PackedStringArray(["Ada", "Bram"])\n' +
      'var sign: String = "in\\u00a02"\n' +
      'var art: Texture2D = null\nvar kept: Texture2D = preload("res://shine.tres")\n' +
      'var aim: Vector2 = Vector2.ZERO\nvar sky: Sky = Sky.new()\n' +
      'var locked: int = 5:\n\tset(value):\n\t\tpass\n\n\n' +
      'func _ready() -> void:\n' +
      '\tfor index: int in 4:\n\t\tvar piece: Part = Part.new()\n' +
      '\t\tpiece.label = "piece %d" % index\n\t\titems.append(piece)\n' +
      '\tvar wheel: Wheel = Wheel.new()\n\twheel.label = "wheel"\n\titems.append(wheel)\n\n\n' +
      'func mount(piece: Part) -> String:\n\tmounted = piece\n\treturn piece.label\n\n\n' +
      'func unmount(piece: Part) -> bool:\n\tmounted = piece\n\treturn mounted == null\n\n\n' +
      'func mounted_is(index: int) -> bool:\n\treturn is_same(mounted, items[index])\n\n\n' +
      'func same(one: int, other: int) -> bool:\n\treturn is_same(items[one], items[other])\n\n\n' +
      'func head_is(index: int) -> bool:\n\treturn is_same(by_name["head"], items[index])\n\n\n' +
      'func named(node: Node) -> String:\n\treturn node.name\n\n\n' +
      'func total(numbers: Array[int]) -> int:\n\tvar sum: int = 0\n\tfor n: int in numbers:\n\t\tsum += n\n' +
      '\treturn sum\n\n\n' +
      'func armour(pieces: Array[Part]) -> String:\n\tvar labels: Array[String] = []\n' +
      '\tfor piece: Part in pieces:\n\t\tlabels.append(piece.label)\n\treturn ", ".join(labels)\n\n\n' +
      'func art_is_kept() -> bool:\n\treturn is_same(art, kept)\n\n\n' +
      'func width_of(texture: Texture2D) -> int:\n\treturn texture.get_width()\n\n\n' +
      'func aim_at(at: Vector2) -> float:\n\treturn at.x\n\n\n' +
      'func slow(ms: int) -> String:\n\tOS.delay_msec(ms)\n\tcount += 1\n\treturn "done after %d" % ms\n\n\n' +
      'func later(ms: int) -> String:\n\tvar began: int = Time.get_ticks_usec()\n' +
      '\tawait get_tree().create_timer(ms / 1000.0).timeout\n' +
      '\tlater_took = Time.get_ticks_usec() - began\n\tcount += 1\n\treturn "awaited %d" % ms\n\n\n' +
      'enum Mood { CALM, ANGRY }\n\n\nfunc mood() -> Mood:\n\treturn Mood.ANGRY\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
      '[node name="Main" type="Node"]\nscript = ExtResource("1")\n\n[node name="Rack" type="Node" parent="."]\n',
  );
  writeFileSync(
    join(project, 'shine.tres'),
    '[gd_resource type="GradientTexture1D" format=3]\n\n[resource]\nwidth = 16\n',
  );
  writeFileSync(
    join(project, 'panorama.tres'),
    '[gd_resource type="PanoramaSkyMaterial" format=3]\n\n[resource]\n',
  );
  writeFileSync(join(project, 'shaded.tres'), '[gd_resource type="ShaderMaterial" format=3]\n\n[resource]\n');
  writeFileSync(
    join(project, 'plain.tres'),
    '[gd_resource type="StandardMaterial3D" format=3]\n\n[resource]\n',
  );
}

export async function importObjectCallProject(engine: string, project: string): Promise<void> {
  const importing = Date.now();
  const imported = await new Promise<{ status: number | null; output: string }>((resolveRun) => {
    const run = spawnHidden(engine, ['--headless', '--path', project, '--import']);
    let output = '';
    run.stdout.on('data', (chunk: Buffer) => {
      output += String(chunk);
    });
    run.stderr.on('data', (chunk: Buffer) => {
      output += String(chunk);
    });
    const limit = setTimeout(() => run.kill(), 120_000);
    run.on('close', (status) => {
      clearTimeout(limit);
      resolveRun({ status, output });
    });
  });
  assert.equal(
    imported.status,
    0,
    `the project imports, which took ${Date.now() - importing}ms: ${imported.output}`,
  );
  writeFileSync(
    join(project, 'late.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>\n',
  );
}
