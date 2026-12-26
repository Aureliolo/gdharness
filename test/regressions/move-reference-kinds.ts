import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import { engineProbe, movedIn } from '../support/regression/move-projects.js';

function kindsProject(files: Record<string, string>): string {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kinds-'));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  }
  return project;
}

export function testEachKindOfFileFollowsItsOwnBase(): void {
  const project = kindsProject({
    'project.godot':
      'config_version=5\n\n[application]\n\nrun/main_scene="content/desk.tscn"\nconfig/icon="content/icon.svg"\n\n[autoload]\n\nGame="*content/game.gd"\n\n[internationalization]\n\nlocale/translations=PackedStringArray("content/fr.po")\n',
    'content/desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'content/game.gd': 'extends Node\n',
    'content/icon.svg': '<svg/>\n',
    'content/fr.po': 'msgid ""\n',
    'top.gd':
      'extends Node\n\nfunc _ready() -> void:\n\tget_tree().change_scene_to_file("content/desk.tscn")\n\tResourceLoader.load_threaded_request("content/desk.tscn")\n\tResourceLoader.load_threaded_get_status("content/desk.tscn")\n\tResourceLoader.load_threaded_get("content/desk.tscn")\n\tprint("content/desk.tscn")\n',
    'Top.cs': 'class Top { void Run() { GD.Load<Godot.PackedScene>("content/desk.tscn"); } }\n',
    'data.json': '{"scene": "content/desk.tscn"}\n',
    'list.csv': 'key,path\nA,"content/desk.tscn"\n',
    'tool.cfg': '[a]\nscene="content/desk.tscn"\n',
    'notes.md': 'Quoted "res://content/desk.tscn" and the word "content/desk.tscn" in prose.\n',
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    const outcome = movedIn(project, 'content', 'stuff');
    const settings = read('project.godot');
    assert.match(settings, /run\/main_scene="stuff\/desk\.tscn"/, 'the main scene is read from the root');
    assert.match(settings, /config\/icon="stuff\/icon\.svg"/, 'the icon is read from the root');
    assert.match(settings, /Game="\*stuff\/game\.gd"/, 'an autoload is read from the root');
    assert.match(settings, /PackedStringArray\("stuff\/fr\.po"\)/, 'a translation is read from the root');
    const top = read('top.gd');
    assert.match(
      top,
      /change_scene_to_file\("stuff\/desk\.tscn"\)/,
      'change_scene_to_file is read from the root',
    );
    assert.match(top, /load_threaded_request\("stuff\/desk\.tscn"\)/, 'a threaded request follows');
    assert.match(top, /load_threaded_get_status\("stuff\/desk\.tscn"\)/, 'a threaded status follows');
    assert.match(
      top,
      /load_threaded_get\("stuff\/desk\.tscn"\)/,
      'a threaded get follows, or the load is lost',
    );
    assert.match(
      top,
      /print\("stuff\/desk\.tscn"\)/,
      'a string that reads as the moved path from the root follows',
    );
    assert.match(read('Top.cs'), /GD\.Load<Godot\.PackedScene>\("stuff\/desk\.tscn"\)/, 'GD.Load follows');
    assert.match(read('data.json'), /"scene": "stuff\/desk\.tscn"/, 'a data file read from the root follows');
    assert.match(read('list.csv'), /A,"stuff\/desk\.tscn"/, 'a table read from the root follows');
    assert.match(read('tool.cfg'), /scene="stuff\/desk\.tscn"/, 'a settings file read from the root follows');
    assert.equal(
      read('notes.md'),
      'Quoted "res://stuff/desk.tscn" and the word "stuff/desk.tscn" in prose.\n',
      'prose takes an absolute path and a quoted relative one',
    );
    const left = asArray(get(outcome.report, 'leftAlone')).map((one) => text(get(one, 'file')));
    assert.equal(left.includes('res://project.godot'), false, `no setting is left alone: ${left.join(', ')}`);
    assert.equal(left.includes('res://top.gd'), false, 'nor a string the root reads');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAShaderIncludeIsFollowedAgainstTheShader(): void {
  const project = kindsProject({
    'fx/a.gdshader': 'shader_type canvas_item;\n#include "../lib/common.gdshaderinc"\n',
    'lib/common.gdshaderinc': 'float one() { return 1.0; }\n',
    'lib/more.gdshaderinc': '#include "common.gdshaderinc"\nfloat two() { return 2.0; }\n',
    'fx/b.gdshader': 'shader_type canvas_item;\n// see "../lib/common.gdshaderinc"\n',
    'shared.gdshaderinc': 'float root_one() { return 1.0; }\n',
    'fx/shared.gdshaderinc': 'float beside_one() { return 1.0; }\n',
    'fx/c.gdshader': 'shader_type canvas_item;\n#include "shared.gdshaderinc"\n',
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    movedIn(project, 'fx/shared.gdshaderinc', 'fx/lib/shared.gdshaderinc');
    assert.match(
      read('fx/c.gdshader'),
      /#include "lib\/shared\.gdshaderinc"/,
      'an include is read beside the shader even where the root holds a file of that name',
    );
    movedIn(project, 'lib/common.gdshaderinc', 'core/common.gdshaderinc');
    assert.match(read('fx/a.gdshader'), /#include "\.\.\/core\/common\.gdshaderinc"/, 'a shader follows');
    assert.match(
      read('lib/more.gdshaderinc'),
      /#include "\.\.\/core\/common\.gdshaderinc"/,
      'an include file is read as text and follows',
    );
    assert.match(read('fx/b.gdshader'), /\/\/ see "\.\.\/core\/common\.gdshaderinc"/, 'a comment follows');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAStringBeforeAReferenceDoesNotHideIt(): void {
  const project = kindsProject({
    'content/desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'Top.cs':
      'class Top {\n  void Run() { var u = "http://x"; GD.Load("content/desk.tscn"); }\n  void Two() { var v = @"a ""//"" b"; GD.Load("content/desk.tscn"); } // "content/desk.tscn"\n  /* "content/desk.tscn" */ void Three() { GD.Load("content/desk.tscn"); }\n}\n',
    'fx/a.gdshader':
      'shader_type canvas_item;\nvoid fragment() { load_it("http://x", "../content/desk.tscn"); } // "../content/desk.tscn"\n',
    'top.gd':
      'extends Node\n\nfunc _ready() -> void:\n\tvar c := "#ff0000"; load("content/desk.tscn")\n\t# "content/desk.tscn"\n',
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    movedIn(project, 'content/desk.tscn', 'stuff/desk.tscn');
    assert.equal(
      read('Top.cs'),
      'class Top {\n  void Run() { var u = "http://x"; GD.Load("stuff/desk.tscn"); }\n  void Two() { var v = @"a ""//"" b"; GD.Load("stuff/desk.tscn"); } // "stuff/desk.tscn"\n  /* "stuff/desk.tscn" */ void Three() { GD.Load("stuff/desk.tscn"); }\n}\n',
      'every call is followed, a comment in C# as well, since no comment is told from code there',
    );
    assert.equal(
      read('fx/a.gdshader'),
      'shader_type canvas_item;\nvoid fragment() { load_it("http://x", "../stuff/desk.tscn"); } // "../stuff/desk.tscn"\n',
      'a shader string after a URL is followed',
    );
    assert.equal(
      read('top.gd'),
      'extends Node\n\nfunc _ready() -> void:\n\tvar c := "#ff0000"; load("stuff/desk.tscn")\n\t# "content/desk.tscn"\n',
      'a script string after a colour is followed',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAPluginAndAnExtensionFollowTheirFolder(): void {
  const project = kindsProject({
    'addons/kit/plugin.cfg': '[plugin]\n\nname="Kit"\nscript="plugin.gd"\n',
    'addons/kit/plugin.gd': '@tool\nextends EditorPlugin\n',
    'addons/kit/kit.gdextension':
      '[configuration]\nentry_symbol = "kit_init"\n\n[libraries]\nlinux.x86_64 = "bin/libkit.so"\n\n[icons]\nKit = "kit.svg"\n',
    'addons/kit/kit.svg': '<svg/>\n',
    'addons/kit/bin/libkit.so': 'elf',
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    movedIn(project, 'addons/kit/plugin.gd', 'addons/kit/src/plugin.gd');
    movedIn(project, 'addons/kit/kit.svg', 'addons/kit/icons/kit.svg');
    movedIn(project, 'addons/kit/bin', 'addons/kit/lib');
    assert.match(read('addons/kit/plugin.cfg'), /script="src\/plugin\.gd"/, 'the plugin script follows');
    const extension = read('addons/kit/kit.gdextension');
    assert.match(extension, /Kit = "icons\/kit\.svg"/, 'an icon follows');
    assert.match(extension, /linux\.x86_64 = "lib\/libkit\.so"/, 'a library follows');
    assert.match(extension, /entry_symbol = "kit_init"/, 'and a symbol is not a path');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAConstantForAPreloadIsFollowedAgainstTheScript(): void {
  const project = kindsProject({
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Constant"\n',
    'scenes/desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'scenes/s.gd': 'extends RefCounted\n\nconst DESK_PATH := "desk.tscn"\nconst DESK := preload(DESK_PATH)\n',
    'probe.gd':
      'extends SceneTree\n\nfunc _initialize() -> void:\n\tvar script := load("res://scenes/s.gd") as GDScript\n\tvar desk: Variant = script.get_script_constant_map().get("DESK") if script != null else null\n\tprint("PROBE preload through a constant: ", desk.resource_path if desk != null else "nothing")\n\tquit()\n',
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    const outcome = movedIn(project, 'scenes/desk.tscn', 'stage/desk.tscn');
    assert.match(read('scenes/s.gd'), /DESK_PATH := "\.\.\/stage\/desk\.tscn"/, 'the constant follows');
    assert.deepEqual(
      asArray(get(outcome.report, 'leftAlone')).filter((one) => get(one, 'file') === 'res://scenes/s.gd'),
      [],
      'and nothing is listed for it',
    );
    const godot = process.env['GODOT_PATH'];
    if (godot !== undefined) {
      const loaded = spawnSyncHidden(godot, ['--headless', '--path', project, '-s', 'res://probe.gd'], {
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.match(
        `${loaded.stdout}${loaded.stderr}`,
        /PROBE preload through a constant: res:\/\/stage\/desk\.tscn/,
        'the engine still loads the preload after the move',
      );
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAPlainCodeStringIsReadAgainstItsFile(): void {
  const resource = '[gd_resource type="Resource" format=3]\n\n[resource]\n';
  const constant = (path: string): string =>
    `extends RefCounted\n\nconst P := "${path}"\nconst Q := preload(P)\n`;
  const project = kindsProject({
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Plain"\n',
    'x.tres': resource,
    'a/x.tres': resource,
    's.gd': constant('x.tres'),
    'scenes/up.gd': constant('../x.tres'),
    'a/s.gd': constant('x.tres'),
    'probe.gd': [
      'extends SceneTree',
      '',
      'func _initialize() -> void:',
      '\tfor path in ["res://moved/s.gd", "res://scenes/up.gd", "res://a/s.gd"]:',
      '\t\tvar loaded := load(path) as GDScript',
      '\t\tvar kept: Variant = loaded.get_script_constant_map().get("Q") if loaded != null else null',
      '\t\tprint("PROBE ", path, " ", kept.resource_path if kept != null else "nothing")',
      '\tquit()',
      '',
    ].join('\n'),
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    movedIn(project, 's.gd', 'moved/s.gd');
    assert.equal(read('moved/s.gd'), constant('../x.tres'), 'a script that leaves the root keeps its file');
    movedIn(project, 'x.tres', 'top/x.tres');
    assert.equal(read('moved/s.gd'), constant('../top/x.tres'), 'and follows it when it moves');
    assert.equal(read('scenes/up.gd'), constant('../top/x.tres'), 'a constant climbing to the file follows');
    assert.equal(read('a/s.gd'), constant('x.tres'), 'a constant naming the file beside the script stays');
    const printed = engineProbe(project);
    if (printed !== null) {
      for (const [script, file] of [
        ['moved/s.gd', 'top/x.tres'],
        ['scenes/up.gd', 'top/x.tres'],
        ['a/s.gd', 'a/x.tres'],
      ] as const) {
        assert.match(printed, new RegExp(`PROBE res://${script} res://${file}\\b`), `${script} still loads`);
      }
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testALoadIsFollowedFromTheProjectRoot(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-root-loads-'));
  const files: Record<string, string> = {
    'desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'art.png': 'png',
    'scenes/art.png': 'beside',
    'scenes/a.gd':
      'extends Node\n\nconst A := load("desk.tscn")\nconst B := ResourceLoader.load("desk.tscn")\nconst C := ResourceLoader.exists("desk.tscn")\nconst D := preload("desk.tscn")\nconst E := load("art.png")\n',
    'top.gd': 'extends Node\n\nconst A := load("desk.tscn")\nconst B := ResourceLoader.load("desk.tscn")\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  }
  try {
    const read = (path: string): string => readFileSync(join(project, path), 'utf8');
    movedIn(project, 'desk.tscn', 'stage/desk.tscn');
    const there = read('scenes/a.gd');
    assert.match(there, /const A := load\("stage\/desk\.tscn"\)/, 'load in another folder follows');
    assert.match(
      there,
      /const B := ResourceLoader\.load\("stage\/desk\.tscn"\)/,
      'ResourceLoader.load in another folder follows',
    );
    assert.match(
      there,
      /const C := ResourceLoader\.exists\("stage\/desk\.tscn"\)/,
      'a ResourceLoader method that takes a path follows',
    );
    assert.match(there, /const D := preload\("desk\.tscn"\)/, 'preload names the file beside the script');
    assert.match(
      read('top.gd'),
      /load\("stage\/desk\.tscn"\)\nconst B := ResourceLoader\.load\("stage\/desk\.tscn"\)/,
    );
    movedIn(project, 'scenes/a.gd', 'other/a.gd');
    assert.match(read('other/a.gd'), /const E := load\("art\.png"\)/, 'a moved script keeps its root path');
    assert.match(
      read('other/a.gd'),
      /const A := load\("stage\/desk\.tscn"\)/,
      'and the one already followed',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAKindNobodyListedReadsAgainstItsFile(): void {
  const project = kindsProject({
    'models/tri.gltf': '{"buffers":[{"uri":"tri.bin"}],"images":[{"uri":"tex/skin.png"}]}\n',
    'models/tri.bin': 'bin',
    'models/tex/skin.png': 'png',
    'fonts/f.fnt': 'info face="x"\npage id=0 file="f_0.png"\n',
    'fonts/f_0.png': 'png',
    'models/mat.tres': '[gd_resource type="Material" format=3]\n\n[resource]\n',
    'models/scene.escn':
      '[gd_scene format=3]\n\n[ext_resource type="Material" path="mat.tres" id="1"]\n\n[node name="N" type="Node3D"]\n',
    'scenes/desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'scenes/text.tscn': [
      '[gd_scene format=3]',
      '',
      '[node name="desk.tscn" type="Label" groups=["a", "desk.tscn"]]',
      'text = "desk.tscn"',
      'tooltip_text = "desk.tscn"',
      'placeholder_text = "desk.tscn"',
      'target = "desk.tscn"',
      '',
    ].join('\n'),
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    movedIn(project, 'models/tri.gltf', 'models/sub/tri.gltf');
    assert.equal(
      read('models/sub/tri.gltf'),
      '{"buffers":[{"uri":"../tri.bin"}],"images":[{"uri":"../tex/skin.png"}]}\n',
      'a glTF uri follows its file',
    );
    movedIn(project, 'fonts/f_0.png', 'fonts/pages/f_0.png');
    assert.match(read('fonts/f.fnt'), /file="pages\/f_0\.png"/, 'a font page follows');
    movedIn(project, 'models/mat.tres', 'models/materials/mat.tres');
    assert.match(read('models/scene.escn'), /path="materials\/mat\.tres"/, 'an .escn resource follows');
    movedIn(project, 'scenes/desk.tscn', 'stage/desk.tscn');
    assert.equal(
      read('scenes/text.tscn'),
      [
        '[gd_scene format=3]',
        '',
        '[node name="desk.tscn" type="Label" groups=["a", "desk.tscn"]]',
        'text = "desk.tscn"',
        'tooltip_text = "desk.tscn"',
        'placeholder_text = "desk.tscn"',
        'target = "../stage/desk.tscn"',
        '',
      ].join('\n'),
      'a node name, its groups and its text stay, and any other string follows',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testARootLoadBesideAMovedNamesakeStays(): void {
  const resource = '[gd_resource type="Resource" format=3]\n\n[resource]\n';
  const loads =
    'extends RefCounted\n\nfunc thing() -> Resource:\n\treturn load("thing.tres")\n\nfunc scene() -> void:\n\tvar tree := Engine.get_main_loop() as SceneTree\n\ttree.change_scene_to_file("thing.tscn")\n';
  const csLoader =
    'class Loader {\n  object A = GD.Load("thing.tres");\n  object B = GD.Load<Godot.Resource>("thing.tres");\n  object C = ResourceLoader.Load<Godot.Resource>("thing.tres");\n  object D = ResourceLoader.Load<System.Collections.Generic.List<int>>("thing.tres");\n}\n';
  const project = kindsProject({
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Root"\n',
    'thing.tres': resource,
    'thing.tscn': '[gd_scene format=3]\n\n[node name="T" type="Node"]\n',
    'scenes/thing.tres': resource,
    'scenes/thing.tscn': '[gd_scene format=3]\n\n[node name="T" type="Node"]\n',
    'scenes/a.gd': loads,
    'scenes/Loader.cs': csLoader,
    'probe.gd':
      'extends SceneTree\n\nfunc _initialize() -> void:\n\tvar loaded := load("res://scenes/a.gd") as GDScript\n\tvar thing: Resource = loaded.new().thing()\n\tprint("PROBE root load: ", thing.resource_path)\n\tquit()\n',
  });
  try {
    const first = movedIn(project, 'scenes/thing.tres', 'art/thing.tres');
    movedIn(project, 'scenes/thing.tscn', 'art/thing.tscn');
    assert.equal(readFileSync(join(project, 'scenes/a.gd'), 'utf8'), loads, 'a load and a scene change stay');
    assert.equal(
      readFileSync(join(project, 'scenes/Loader.cs'), 'utf8'),
      csLoader,
      'GD.Load, GD.Load<T> and ResourceLoader.Load<T> stay',
    );
    assert.deepEqual(asArray(get(first.report, 'leftAlone')), [], 'and nothing is listed');
    const printed = engineProbe(project);
    if (printed !== null) {
      assert.match(printed, /PROBE root load: res:\/\/thing\.tres/, 'the engine loads it from the root');
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testALoadSpelledWithAPrefixOrALineBreakIsReadFromTheRoot(): void {
  const resource = '[gd_resource type="Resource" format=3]\n\n[resource]\n';
  const script = [
    'extends RefCounted',
    '',
    'func a() -> Resource:',
    '\treturn load(r"thing.tres")',
    '',
    'func b() -> Resource:',
    '\treturn load(&"thing.tres")',
    '',
    'func c() -> Resource:',
    '\treturn load(',
    '\t\t"thing.tres")',
    '',
    'func d() -> Resource:',
    '\treturn ResourceLoader.load(',
    '\t\t^"thing.tres")',
    '',
    'func e() -> void:',
    '\tvar tree := Engine.get_main_loop() as SceneTree',
    '\ttree.change_scene_to_file(',
    '\t\t"thing.tscn")',
    '',
  ].join('\n');
  const csharp =
    'class Loader {\n  object A = GD.Load(@"thing.tres");\n  object B = ResourceLoader.Load(\n    "thing.tres");\n  object C = GD.Load<Godot.Resource>(\n    @"thing.tres");\n}\n';
  const project = kindsProject({
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Spelling"\n',
    'thing.tres': resource,
    'thing.tscn': '[gd_scene format=3]\n\n[node name="T" type="Node"]\n',
    'scenes/thing.tres': resource,
    'scenes/thing.tscn': '[gd_scene format=3]\n\n[node name="T" type="Node"]\n',
    'scenes/a.gd': script,
    'scenes/Loader.cs': csharp,
    'probe.gd': [
      'extends SceneTree',
      '',
      'func _initialize() -> void:',
      '\tvar loaded := load("res://scenes/a.gd") as GDScript',
      '\tvar holder: Object = loaded.new()',
      '\tfor name in ["a", "b", "c", "d"]:',
      '\t\tvar thing: Resource = holder.call(name)',
      '\t\tprint("PROBE ", name, " ", thing.resource_path)',
      '\tquit()',
      '',
    ].join('\n'),
  });
  try {
    movedIn(project, 'scenes/thing.tres', 'art/thing.tres');
    movedIn(project, 'scenes/thing.tscn', 'art/thing.tscn');
    assert.equal(readFileSync(join(project, 'scenes/a.gd'), 'utf8'), script, 'every GDScript spelling stays');
    assert.equal(readFileSync(join(project, 'scenes/Loader.cs'), 'utf8'), csharp, 'every C# spelling stays');
    const printed = engineProbe(project);
    if (printed !== null) {
      for (const name of ['a', 'b', 'c', 'd']) {
        assert.match(printed, new RegExp(`PROBE ${name} res://thing\\.tres`), `${name} loads from the root`);
      }
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAPreloadAnExtendsAndAnIconAreReadBesideTheScript(): void {
  const project = kindsProject({
    'base.gd': 'extends Node\n',
    'scenes/base.gd': 'extends Node\n',
    'tool.gd': 'extends Node\n',
    'scenes/tool.gd': 'extends Node\n',
    'icon.svg': '<svg/>\n',
    'scenes/icon.svg': '<svg/>\n',
    'scenes/a.gd':
      '@icon("icon.svg")\nextends "base.gd"\n\nconst T := preload("tool.gd")\n# res://scenes/base.gd and "res://scenes/base.gd"\n',
  });
  try {
    movedIn(project, 'scenes/base.gd', 'stage/base.gd');
    movedIn(project, 'scenes/tool.gd', 'stage/tool.gd');
    movedIn(project, 'scenes/icon.svg', 'stage/icon.svg');
    assert.equal(
      readFileSync(join(project, 'scenes/a.gd'), 'utf8'),
      '@icon("../stage/icon.svg")\nextends "../stage/base.gd"\n\nconst T := preload("../stage/tool.gd")\n# res://scenes/base.gd and "res://scenes/base.gd"\n',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testExportPresetsFollowAndImportFilesTakeAbsolutePathsOnly(): void {
  const project = kindsProject({
    'desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'export_presets.cfg':
      '[preset.0]\n\nexport_path="desk.tscn"\nexclude_filter="desk.tscn"\nexport_files=PackedStringArray("res://desk.tscn")\n',
    'other.import': '[remap]\n\nsource_file="desk.tscn"\nuse="res://desk.tscn"\n',
    'data.cfg': '[a]\n\nscene="desk.tscn"\n',
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    movedIn(project, 'desk.tscn', 'stage/desk.tscn');
    assert.equal(
      read('export_presets.cfg'),
      '[preset.0]\n\nexport_path="stage/desk.tscn"\nexclude_filter="stage/desk.tscn"\nexport_files=PackedStringArray("res://stage/desk.tscn")\n',
      'a preset follows its export path, its exclude filter and an absolute path',
    );
    assert.equal(
      read('other.import'),
      '[remap]\n\nsource_file="desk.tscn"\nuse="res://stage/desk.tscn"\n',
      'an import file follows an absolute path only',
    );
    assert.match(read('data.cfg'), /scene="stage\/desk\.tscn"/, 'any other settings file follows');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAProseFollowsAndACommentLineHoldsNoRelativePath(): void {
  const comment = '; "desk.tscn" and "../scenes/desk.tscn"';
  const files: Record<string, string> = {
    'scenes/desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'scenes/NOTES.MD': 'The file "desk.tscn" holds the desk.\n',
    'scenes/NOTES.TXT': '"desk.tscn"\n',
    'scenes/notes.rst': 'The file "desk.tscn" holds the desk.\n',
    'scenes/CMakeLists.txt': 'target_sources(app PRIVATE "desk.tscn")\n',
    'scenes/README.md': '<img src="desk.tscn">\n',
    'scenes/s.tscn': `[gd_scene format=3]\n\n${comment}\n[ext_resource type="PackedScene" path="desk.tscn" id="1"]\n`,
    'scenes/e.escn': `[gd_scene format=3]\n\n${comment}\n[ext_resource type="PackedScene" path="desk.tscn" id="1"]\n\n[node name="desk.tscn" type="Label" groups=["desk.tscn"]]\ntext = "desk.tscn"\n`,
    'scenes/plugin.cfg': `[plugin]\n\n  ${comment}\nscript="desk.tscn"\n`,
    'scenes/k.gdextension': `[icons]\n\n${comment}\nKit = "desk.tscn"\n`,
    'scenes/data.cfg': `[a]\n\n${comment}\nscene="desk.tscn"\n`,
    'project.godot':
      'config_version=5\n\n[application]\n\n; run/main_scene="scenes/desk.tscn"\nrun/main_scene="scenes/desk.tscn"\n',
  };
  const project = kindsProject(files);
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    movedIn(project, 'scenes/desk.tscn', 'stage/desk.tscn');
    for (const name of [
      'scenes/NOTES.MD',
      'scenes/NOTES.TXT',
      'scenes/notes.rst',
      'scenes/CMakeLists.txt',
      'scenes/README.md',
    ]) {
      assert.equal(
        read(name),
        files[name]?.replace('"desk.tscn"', '"../stage/desk.tscn"'),
        `${name} follows the quoted path`,
      );
    }
    assert.equal(
      read('scenes/s.tscn'),
      files['scenes/s.tscn']?.replace('path="desk.tscn"', 'path="../stage/desk.tscn"'),
    );
    assert.equal(
      read('scenes/e.escn'),
      files['scenes/e.escn']?.replace('path="desk.tscn"', 'path="../stage/desk.tscn"'),
      'an .escn keeps its comment, node name, group and text, and its ext_resource follows',
    );
    assert.equal(
      read('scenes/plugin.cfg'),
      files['scenes/plugin.cfg']?.replace('script="desk.tscn"', 'script="../stage/desk.tscn"'),
    );
    assert.equal(
      read('scenes/k.gdextension'),
      files['scenes/k.gdextension']?.replace('Kit = "desk.tscn"', 'Kit = "../stage/desk.tscn"'),
    );
    assert.equal(
      read('scenes/data.cfg'),
      files['scenes/data.cfg']?.replace('scene="desk.tscn"', 'scene="../stage/desk.tscn"'),
    );
    assert.equal(
      read('project.godot'),
      'config_version=5\n\n[application]\n\n; run/main_scene="scenes/desk.tscn"\nrun/main_scene="stage/desk.tscn"\n',
      'a comment line stays and the setting follows',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
