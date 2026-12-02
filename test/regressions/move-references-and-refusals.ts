import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { applyFileMove, planFileMove } from '../../src/file-move.js';
import { ignoredTexts, linksOut, projectTexts, VERSION_MARKER } from '../../src/project-scan.js';
import { applyRewrites } from '../../src/rename.js';
import type { RenameServices } from '../../src/rename-symbol.js';
import { renameSymbol } from '../../src/rename-symbol.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import { engineProbe, MOVE_FIXTURE, movedIn, moveProject } from '../support/regression/move-projects.js';
import {
  engineSaying,
  NO_LANGUAGE_SERVER,
  renameProjectWith,
  renameReadings,
} from '../support/regression/rename-projects.js';
import { linkTo, tmpDir, writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

/**
 * Text that says the name of a file without the engine reading it as a path: a label, a resource
 * name, a print argument, a dictionary key, a call that is not a load, and a note and a text file.
 * [param spelling] is how each writes the name.
 */
function nonReferencesTo(spelling: string): Record<string, string> {
  return {
    'label.tscn': `[gd_scene format=3]\n\n[node name="L" type="Label"]\ntext = "${spelling}"\n`,
    'theme.tres': `[gd_resource type="Theme" format=3]\n\n[resource]\nresource_name = "${spelling}"\n`,
    'say.gd': [
      'extends Node',
      '',
      `# "${spelling}" in a comment`,
      'func _ready() -> void:',
      `\tprint("${spelling}")`,
      `\tvar names := {"${spelling}": 1}`,
      `\tvar config := ConfigFile.new().load("${spelling}")`,
      '',
    ].join('\n'),
    'notes.md': `The file "${spelling}" holds the desk.\n`,
    'notes.txt': `"${spelling}"\n`,
  };
}

/** A project with `scenes/desk.tscn`, text that only names it and text that references it. */
function referencesProject(): string {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-references-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nrun/main_scene="res://scenes/desk.tscn"\n',
    'scenes/desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'scenes/relative.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="desk.tscn" id="1"]\n\n[node name="R" type="Node"]\n',
    'scenes/absolute.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://scenes/desk.tscn" id="1"]\n\n[node name="A" type="Node"]\ntext = "res://scenes/desk.tscn"\n',
    'scenes/relative.tres':
      '[gd_resource type="Resource" format=3]\n\n[ext_resource type="PackedScene" path="desk.tscn" id="1"]\n\n[resource]\n',
    'scenes/absolute.tres':
      '[gd_resource type="Resource" format=3]\n\n[ext_resource type="PackedScene" path="res://scenes/desk.tscn" id="1"]\n\n[resource]\n',
    'scenes/loads.gd': [
      'extends Node',
      '',
      'const A := preload("desk.tscn")',
      'const B := load("desk.tscn")',
      'const C := ResourceLoader.load("desk.tscn")',
      'const D := "res://scenes/desk.tscn"',
      'const E := load("scenes/desk.tscn")',
      'const F := ResourceLoader.load("scenes/desk.tscn")',
      '',
    ].join('\n'),
    'scenes/refs.json': '{"scene": "res://scenes/desk.tscn"}\n',
    'scenes/data.json': '{"name": "desk.tscn"}\n',
    ...Object.fromEntries(
      Object.entries(nonReferencesTo('desk.tscn')).map(([name, content]) => [`scenes/${name}`, content]),
    ),
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  }
  return project;
}

/**
 * A move rewrites a path the engine reads and nothing else. A relative path is read against the
 * file holding it in `preload` and an `ext_resource` path, and from the root in `load` and
 * `ResourceLoader.load`, which stay as written when the root names nothing that moved. A label, a
 * resource name spelling the same relative word stay as written. A note, a text file, a data
 * file and any other code string follow the one file they name.
 */
export function testAMoveRewritesOnlyReferences(): void {
  const project = referencesProject();
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  const kept = Object.fromEntries(
    Object.keys(nonReferencesTo('')).map((name) => [name, read(`scenes/${name}`)]),
  );
  try {
    const outcome = movedIn(project, 'scenes/desk.tscn', 'stage/desk.tscn');
    assert.equal(read('scenes/label.tscn'), kept['label.tscn'], 'a label keeps its text');
    assert.equal(read('scenes/theme.tres'), kept['theme.tres'], 'a resource name stays');
    assert.equal(
      read('scenes/say.gd'),
      (kept['say.gd'] ?? '')
        .replaceAll('("desk.tscn")', '("../stage/desk.tscn")')
        .replace('{"desk.tscn"', '{"../stage/desk.tscn"'),
      'a code string that names the file beside the script is followed, a comment is not',
    );
    assert.equal(
      read('scenes/notes.md'),
      (kept['notes.md'] ?? '').replace('"desk.tscn"', '"../stage/desk.tscn"'),
      'a quoted word in prose follows, as it always has',
    );
    assert.equal(
      read('scenes/notes.txt'),
      (kept['notes.txt'] ?? '').replace('"desk.tscn"', '"../stage/desk.tscn"'),
      'and so does one in a text file',
    );
    assert.equal(
      read('scenes/refs.json'),
      '{"scene": "res://stage/desk.tscn"}\n',
      'a data file names the new place',
    );
    const loads = read('scenes/loads.gd');
    assert.match(loads, /const A := preload\("\.\.\/stage\/desk\.tscn"\)/, 'preload is followed');
    assert.match(
      loads,
      /const B := load\("desk\.tscn"\)\nconst C := ResourceLoader\.load\("desk\.tscn"\)/,
      'a load that names nothing from the root stays, since the engine never reads it beside the script',
    );
    assert.equal(
      read('scenes/data.json'),
      '{"name": "../stage/desk.tscn"}\n',
      'a data string naming the one file beside it follows',
    );
    assert.match(loads, /const E := load\("stage\/desk\.tscn"\)/, 'load from the root is followed');
    assert.match(
      loads,
      /const F := ResourceLoader\.load\("stage\/desk\.tscn"\)/,
      'ResourceLoader.load from the root is followed',
    );
    assert.match(loads, /const D := "res:\/\/stage\/desk\.tscn"/, 'an absolute path in a script is followed');
    assert.match(
      read('scenes/relative.tscn'),
      /path="\.\.\/stage\/desk\.tscn"/,
      'a relative ext_resource in a scene is followed',
    );
    assert.match(
      read('scenes/relative.tres'),
      /path="\.\.\/stage\/desk\.tscn"/,
      'a relative ext_resource in a resource is followed',
    );
    assert.match(
      read('scenes/absolute.tscn'),
      /path="res:\/\/stage\/desk\.tscn"/,
      'an absolute ext_resource is followed',
    );
    assert.match(
      read('scenes/absolute.tscn'),
      /text = "res:\/\/stage\/desk\.tscn"/,
      'an absolute path in a scene property is followed',
    );
    assert.match(
      read('scenes/absolute.tres'),
      /path="res:\/\/stage\/desk\.tscn"/,
      'an absolute ext_resource in a resource is followed',
    );
    assert.match(
      read('project.godot'),
      /run\/main_scene="res:\/\/stage\/desk\.tscn"/,
      'project.godot is followed',
    );
    assert.deepEqual(
      asArray(get(outcome.report, 'changed'))
        .map((one) => text(get(one, 'file')))
        .toSorted(),
      [
        'res://project.godot',
        'res://scenes/absolute.tres',
        'res://scenes/absolute.tscn',
        'res://scenes/data.json',
        'res://scenes/loads.gd',
        'res://scenes/notes.md',
        'res://scenes/notes.txt',
        'res://scenes/refs.json',
        'res://scenes/relative.tres',
        'res://scenes/relative.tscn',
        'res://scenes/say.gd',
      ],
      'only a file holding a reference is listed as changed',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function kindsProject(files: Record<string, string>): string {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kinds-'));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  }
  return project;
}

/**
 * Each kind of file has its own rule for what a path in it is read against, which the engine's own
 * source sets. `project.godot` and every code string go through `ResourceLoader`, so they read a
 * relative path from the root. A shader `#include` reads against the shader. A data file is read
 * from the root, quoted prose against the file holding it.
 */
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

/** A shader `#include` is read against the shader, in a `.gdshader` and in a `.gdshaderinc`. */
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

/**
 * A URL or a colour string before a reference must not hide it. GDScript knows its comments from
 * its tokens, so a string in one is not a reference there.
 */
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

/** A plugin's script and an extension's libraries and icons are joined to the file's own folder. */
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

/**
 * A constant that feeds a `preload` is read against the script. Where the root names no file, the
 * one reading that names one is followed, and the engine still loads the preload.
 */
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

/**
 * A code string that is not the argument of a load is read against its file, as a move always has,
 * whatever a file of that name at the root is. A script at the root that moves, a constant that
 * climbs out of its folder to the root file and a constant beside a root namesake all keep the
 * `preload` they feed loading.
 */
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

/**
 * `load` and the `ResourceLoader` methods that take a path read a relative one from the project's
 * root, whichever script calls them. A move follows it there, and a script that moves keeps it as
 * it was, since it does not depend on the script's folder.
 */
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

/**
 * A kind of file nobody listed reads a relative string against its own folder, as a move always
 * has: a glTF `uri`, a bitmap font page and an `.escn` resource. Text a scene holds is no path, and
 * any other string in it still follows.
 */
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

/**
 * A relative string handed to `load` is read from the root, so a file of the same name beside the
 * script that moves is no reason to change it, and nothing is listed. The engine still loads it.
 */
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

/**
 * A load whose string has a raw, StringName, NodePath or verbatim prefix, or sits on the line after
 * the bracket, is read from the root like any other. A file of that name beside the script that
 * moves is no reason to change it, and the engine still loads it.
 */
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

/**
 * The direct argument of `preload`, `extends` and `@icon` is read against the script, so a file of
 * the same name at the root is no second reading, and the one beside the script is followed.
 */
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

/**
 * An export preset reads `export_path` and `exclude_filter` from the project root, so a move
 * follows them. An `.import` file holds absolute paths only, whatever relative word it spells.
 */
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

/**
 * A quoted relative path in prose, a CMake list and a Markdown image follows, as it always has. A
 * `;` comment line of Godot's text formats holds no relative path, and the line that is no comment,
 * in the same file, still follows. An `.escn` scene keeps its names and text as a `.tscn` does.
 */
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

/** The same split for a folder: the files outside naming it, and the files inside reaching out. */
export function testAFolderMoveRewritesOnlyReferences(): void {
  const project = referencesProject();
  try {
    mkdirSync(join(project, 'game'));
    const outside = nonReferencesTo('../scenes/desk.tscn');
    for (const [name, content] of Object.entries(outside)) {
      writeFileSync(join(project, 'game', name), content);
    }
    writeFileSync(
      join(project, 'game', 'loads.gd'),
      'extends Node\n\nconst A := preload("../scenes/desk.tscn")\nconst B := load("../scenes/desk.tscn")\nconst C := ResourceLoader.load("../scenes/desk.tscn")\nconst D := "res://scenes/desk.tscn"\nconst E := load("scenes/desk.tscn")\nconst F := ResourceLoader.load("scenes/desk.tscn")\n',
    );
    writeFileSync(
      join(project, 'game', 'rel.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="../scenes/desk.tscn" id="1"]\n\n[node name="R" type="Node"]\n',
    );
    writeFileSync(join(project, 'art.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]));
    writeFileSync(
      join(project, 'scenes', 'reaches.gd'),
      'extends Node\n\nconst A := preload("../art.png")\nconst NAME := "../art.png"\n',
    );
    const read = (path: string): string => readFileSync(join(project, path), 'utf8');
    movedIn(project, 'scenes', 'ui/stage');
    for (const [name, content] of Object.entries(outside)) {
      if (name.startsWith('notes.')) {
        assert.equal(
          read(`game/${name}`),
          content.replace('"../scenes/desk.tscn"', '"../ui/stage/desk.tscn"'),
          `${name} outside follows the quoted word`,
        );
      } else if (name !== 'say.gd') {
        assert.equal(read(`game/${name}`), content, `${name} outside keeps the relative name as text`);
      }
    }
    assert.match(
      read('game/say.gd'),
      /print\("\.\.\/ui\/stage\/desk\.tscn"\)/,
      'a code string beside is followed',
    );
    assert.match(read('game/say.gd'), /# "\.\.\/scenes\/desk\.tscn" in a comment/, 'a comment is not');
    const loads = read('game/loads.gd');
    assert.match(loads, /const A := preload\("\.\.\/ui\/stage\/desk\.tscn"\)/, 'preload outside is followed');
    assert.match(
      loads,
      /const B := load\("\.\.\/scenes\/desk\.tscn"\)\nconst C := ResourceLoader\.load\("\.\.\/scenes\/desk\.tscn"\)/,
      'a load that names nothing from the root stays',
    );
    assert.match(loads, /const E := load\("ui\/stage\/desk\.tscn"\)/, 'load from the root is followed');
    assert.match(
      loads,
      /const F := ResourceLoader\.load\("ui\/stage\/desk\.tscn"\)/,
      'ResourceLoader.load from the root is followed',
    );
    assert.match(loads, /const D := "res:\/\/ui\/stage\/desk\.tscn"/, 'an absolute path outside is followed');
    assert.match(
      read('game/rel.tscn'),
      /path="\.\.\/ui\/stage\/desk\.tscn"/,
      'a relative ext_resource outside is followed',
    );
    const reaches = read('ui/stage/reaches.gd');
    assert.match(reaches, /preload\("\.\.\/\.\.\/art\.png"\)/, 'a load inside reaching out is followed');
    assert.match(
      reaches,
      /NAME := "\.\.\/\.\.\/art\.png"/,
      'a code string inside naming a file beside the script follows the script',
    );
    assert.match(read('ui/stage/label.tscn'), /text = "desk\.tscn"/, 'a label inside keeps its text');
    assert.match(
      read('ui/stage/loads.gd'),
      /preload\("desk\.tscn"\)/,
      'a path between files that moved together reads the same',
    );
    assert.match(
      read('ui/stage/absolute.tscn'),
      /path="res:\/\/ui\/stage\/desk\.tscn"/,
      'an absolute path inside is followed',
    );
    assert.match(
      read('project.godot'),
      /run\/main_scene="res:\/\/ui\/stage\/desk\.tscn"/,
      'project.godot is followed',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A class rename that moves its script follows references only, and leaves nothing under leftAlone
 * for a scene line whose class-name word the new path took away.
 */
export async function testARenameThatMovesAScriptFollowsOnlyReferences(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rename-references-'));
  const files: Record<string, string> = {
    'Player.gd': 'class_name Player\nextends Node\n',
    'Player.gd.uid': 'uid://bplayer\n',
    'relative.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="Player.gd" id="1"]\n\n[node name="N" type="Node"]\nscript = ExtResource("1")\n',
    'absolute.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://Player.gd" id="1"]\n\n[node name="N" type="Node"]\nscript = ExtResource("1")\n',
    'label.tscn': '[gd_scene format=3]\n\n[node name="L" type="Label"]\ntext = "Player.gd"\n',
    'say.gd':
      'extends Node\n\nconst A := preload("Player.gd")\nconst B := load("Player.gd")\n\nfunc _ready() -> void:\n\tprint("Player.gd")\n',
    'notes.md': 'The file "Player.gd" holds the player.\n',
  };
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(project, path), content);
  }
  try {
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'Player.gd'),
        symbol: 'Player',
        newName: 'Hero',
        newScriptPath: join(project, 'heroes', 'hero.gd'),
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(outcome.ok, `the rename was refused: ${JSON.stringify(outcome)}`);
    applyRewrites(outcome.rewrites);
    const read = (path: string): string => readFileSync(join(project, path), 'utf8');
    assert.match(read('relative.tscn'), /path="heroes\/hero\.gd"/, 'a relative ext_resource is followed');
    assert.match(
      read('absolute.tscn'),
      /path="res:\/\/heroes\/hero\.gd"/,
      'an absolute ext_resource is followed',
    );
    assert.equal(read('label.tscn'), files['label.tscn'], 'a label keeps its text');
    assert.match(read('say.gd'), /preload\("heroes\/hero\.gd"\)/, 'preload is followed');
    assert.match(read('say.gd'), /const B := load\("heroes\/hero\.gd"\)/, 'load is followed');
    assert.match(
      read('say.gd'),
      /print\("heroes\/hero\.gd"\)/,
      'a string that names the file from the root is followed, print argument or not',
    );
    assert.equal(
      read('notes.md'),
      (files['notes.md'] ?? '').replace('"Player.gd"', '"heroes/hero.gd"'),
      'a quoted word in a note follows',
    );
    const left = asArray(get(outcome.report, 'leftAlone')).map(
      (one) => `${text(get(one, 'file'))}:${text(get(one, 'line'))}`,
    );
    assert.deepEqual(
      left.filter((one) => one.startsWith('res://relative.tscn') || one.startsWith('res://absolute.tscn')),
      [],
      `no scene line the path edit took the word from is left alone: ${JSON.stringify(left)}`,
    );
    assert.ok(
      left.some((one) => one.startsWith('res://label.tscn')),
      `a label that still says the word is: ${JSON.stringify(left)}`,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A file goes with its .import and its .uid, and a path inside a sidecar naming the file is
 * rewritten with it: an image whose .import still named the old source would be imported from a
 * file that is not there.
 */
export function testAMovedFileTakesItsSidecars(): void {
  const project = moveProject();
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    const image = movedIn(project, 'art/hero.png', 'art/heroes/hero.png');
    assert.ok(
      !existsSync(join(project, 'art', 'hero.png')) && !existsSync(join(project, 'art', 'hero.png.import')),
    );
    assert.deepEqual(readFileSync(join(project, 'art', 'heroes', 'hero.png')), MOVE_FIXTURE['art/hero.png']);
    assert.match(read('art/heroes/hero.png.import'), /source_file="res:\/\/art\/heroes\/hero\.png"/);
    assert.match(read('art/heroes/hero.png.import'), /uid="uid:\/\/bart"/);
    assert.match(read('scenes/hero.tscn'), /path="res:\/\/art\/heroes\/hero\.png"/);
    assert.deepEqual(get(image.report, 'moved', 'alongside'), ['res://art/heroes/hero.png.import']);

    const script = movedIn(project, 'game.gd', 'autoload/game.gd');
    assert.equal(read('autoload/game.gd.uid'), MOVE_FIXTURE['game.gd.uid']);
    assert.ok(!existsSync(join(project, 'game.gd.uid')));
    assert.match(read('project.godot'), /^Game="\*res:\/\/autoload\/game\.gd"$/m);
    assert.deepEqual(get(script.report, 'moved', 'alongside'), ['res://autoload/game.gd.uid']);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A directory goes with everything in it, and is gone from where it was. Paths between two files
 * that moved together are rewritten to the new place, and a relative one between them is left as
 * it was, since it still names the same file.
 */
export function testAMovedDirectoryTakesEverythingInIt(): void {
  const project = moveProject();
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    const outcome = movedIn(project, 'scenes', 'levels');
    assert.ok(!existsSync(join(project, 'scenes')), 'the directory is gone from where it was');
    assert.deepEqual(readdirSync(join(project, 'levels')).toSorted(), [
      'hero.tscn',
      'main.tscn',
      'old.scn',
      'spawner.gd',
      'spawner.gd.uid',
    ]);
    assert.deepEqual(get(outcome.report, 'moved'), {
      from: 'res://scenes',
      to: 'res://levels',
      files: 5,
      paths: [
        'res://levels/hero.tscn',
        'res://levels/main.tscn',
        'res://levels/old.scn',
        'res://levels/spawner.gd',
        'res://levels/spawner.gd.uid',
      ],
    });
    assert.match(read('project.godot'), /^run\/main_scene="res:\/\/levels\/main\.tscn"$/m);
    assert.match(read('levels/main.tscn'), /path="res:\/\/levels\/hero\.tscn"/);
    assert.equal(read('levels/spawner.gd'), MOVE_FIXTURE['scenes/spawner.gd']);
    assert.match(read('game.gd'), /"res:\/\/levels\/hero\.tscn"/);
    assert.deepEqual(
      asArray(get(outcome.report, 'leftAlone')).filter((one) => get(one, 'file') === 'res://game.gd'),
      [],
      'a longer name only beginning with the moved one is not a mention of it',
    );
    const binary = asArray(get(outcome.report, 'leftAlone')).find((one) => get(one, 'kind') === 'binary');
    assert.equal(
      get(binary, 'file'),
      'res://levels/old.scn',
      'a binary scene that moved with what it names still names the old path, at its new place',
    );
    assert.deepEqual(
      asArray(get(outcome.report, 'changed'))
        .map((one) => text(get(one, 'file')))
        .toSorted(),
      ['res://game.gd', 'res://levels/main.tscn', 'res://project.godot'],
      'a changed file is named where it now is, and one whose relative path still reads the same is not changed',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** Each move that cannot be made is refused before anything is written, and says why. */
export function testAMoveThatCannotBeMadeIsRefused(): void {
  const project = moveProject();
  try {
    mkdirSync(join(project, '.hidden'));
    mkdirSync(join(project, '.godot'));
    writeFileSync(join(project, '.godot', 'uid_cache.bin'), '');
    mkdirSync(join(project, 'kit'));
    writeFileSync(join(project, 'kit', '.gdignore'), '');
    mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(join(project, 'addons', 'gdharness_editor', VERSION_MARKER), '1.0.0\n');
    writeFileSync(join(project, 'addons', 'gdharness_editor', 'plugin.gd'), 'extends Node\n');
    const refusals: [string, string, RegExp][] = [
      ['.', 'elsewhere', /The project directory itself cannot be moved/],
      ['scenes/gone.tscn', 'levels/gone.tscn', /There is nothing at res:\/\/scenes\/gone\.tscn to move/],
      ['scenes/hero.tscn', 'scenes/main.tscn', /res:\/\/scenes\/main\.tscn already exists/],
      ['scenes', 'scenes/inner', /res:\/\/scenes cannot be moved into itself/],
      [
        'project.godot',
        'config/project.godot',
        /belongs to the engine where it is: it marks the project's root/,
      ],
      ['.godot', 'cache', /belongs to the engine where it is: \.godot is the engine's own cache/],
      ['.godot/uid_cache.bin', 'uid_cache.bin', /belongs to the engine where it is: \.godot is the engine's/],
      ['scenes/hero.tscn', '.hidden/hero.tscn', /under \.hidden, and the engine passes over/],
      ['scenes/hero.tscn', 'kit/hero.tscn', /holding a \.gdignore/],
      [
        'scenes/hero.tscn',
        'scenes/hero.scn',
        /picks how to read a file by its extension: give newPath the extension it has, \.tscn/,
      ],
      ['game.gd.uid', 'other.gd.uid', /res:\/\/game\.gd\.uid belongs to res:\/\/game\.gd and moves with it/],
      ['art/hero.png.import', 'hero.png.import', /belongs to res:\/\/art\/hero\.png/],
      [
        'addons/gdharness_editor/plugin.gd',
        'plugin.gd',
        /inside res:\/\/addons\/gdharness_editor, which gdharness installs/,
      ],
    ];
    for (const [from, to, reason] of refusals) {
      const outcome = planFileMove(project, join(project, from), join(project, to));
      assert.ok(!outcome.ok, `${from} to ${to} should be refused`);
      assert.match(outcome.reason, reason, `${from} to ${to}`);
    }
    const outside = planFileMove(project, join(project, 'game.gd'), join(project, '..', 'game.gd'));
    assert.ok(!outside.ok);
    assert.match(outside.reason, /newPath must be a path inside the project/);
    for (const [path, content] of Object.entries(MOVE_FIXTURE)) {
      assert.deepEqual(readFileSync(join(project, path)), Buffer.from(content), `${path} is as it was`);
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A move writes every file or none: one changed on disk since the plan stops it before anything is
 * written, and a write failing part of the way puts back what was already done.
 */
export function testAMoveWritesEveryFileOrNone(): void {
  const project = moveProject();
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    const stale = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'actors', 'hero.tscn'),
    );
    assert.ok(stale.ok);
    writeFileSync(join(project, 'game.gd'), `${String(MOVE_FIXTURE['game.gd'])}# edited meanwhile\n`);
    assert.throws(() => {
      applyFileMove(stale);
    }, /res:\/\/game\.gd changed on disk while the move was being worked out, so nothing was written/);
    assert.equal(read('scenes/main.tscn'), MOVE_FIXTURE['scenes/main.tscn'], 'nothing was written');
    assert.ok(existsSync(join(project, 'scenes', 'hero.tscn')));

    // A read-only script whose own text changes, which fails the move after the rewrites.
    writeFileSync(
      join(project, 'scenes', 'hero.gd'),
      'extends Node\n\nconst SELF := preload("res://scenes/hero.gd")\n',
    );
    const blocked = planFileMove(
      project,
      join(project, 'scenes', 'hero.gd'),
      join(project, 'actors', 'deep', 'hero.gd'),
    );
    assert.ok(blocked.ok, JSON.stringify(blocked));
    chmodSync(join(project, 'scenes', 'hero.gd'), 0o444);
    try {
      assert.throws(
        () => {
          applyFileMove(blocked);
        },
        /EPERM|EACCES/,
        'the write into the read-only file fails',
      );
    } finally {
      chmodSync(join(project, 'scenes', 'hero.gd'), 0o666);
    }
    assert.equal(read('scenes/main.tscn'), MOVE_FIXTURE['scenes/main.tscn'], 'the rewrites were put back');
    assert.ok(existsSync(join(project, 'scenes', 'hero.gd')), 'and the file is where it was');
    assert.ok(!existsSync(join(project, 'actors')), 'the directories made for it are gone');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A file that already sits where a moved file or its sidecar would land stops the move. A sidecar's
 * target is found at planning, and a file that appears at the target after the plan is found when
 * the plan is applied.
 */
export function testAMoveStopsAtAFileAlreadyAtItsTarget(): void {
  const project = moveProject();
  try {
    mkdirSync(join(project, 'sprites'));
    writeFileSync(join(project, 'sprites', 'hero.png.import'), 'taken\n');
    const sidecar = planFileMove(
      project,
      join(project, 'art', 'hero.png'),
      join(project, 'sprites', 'hero.png'),
    );
    assert.ok(!sidecar.ok, 'the import file is in the way');
    assert.match(
      sidecar.reason,
      /res:\/\/sprites\/hero\.png\.import already exists, so nothing was moved there/,
    );

    const planned = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'actors', 'hero.tscn'),
    );
    assert.ok(planned.ok, JSON.stringify(planned));
    mkdirSync(join(project, 'actors'));
    writeFileSync(join(project, 'actors', 'hero.tscn'), 'taken\n');
    assert.throws(() => {
      applyFileMove(planned);
    }, /res:\/\/actors\/hero\.tscn already exists, so nothing was written/);
    assert.equal(readFileSync(join(project, 'actors', 'hero.tscn'), 'utf8'), 'taken\n');
    assert.ok(existsSync(join(project, 'scenes', 'hero.tscn')), 'the file is where it was');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** A move that fails halfway leaves no staging file behind. */
export function testAFailedMoveLeavesNoStagingFile(): void {
  const project = moveProject();
  try {
    const outcome = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'actors', 'hero.tscn'),
    );
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.ok(outcome.inPlace.some((rewrite) => rewrite.path === 'res://game.gd'));
    // Windows refuses a rename over a read-only file, so there the staged copy is written and the
    // rename fails. Linux and macOS allow that rename, so there the folder refuses the staged copy.
    const onWindows = process.platform === 'win32';
    const held = onWindows ? join(project, 'game.gd') : project;
    chmodSync(held, onWindows ? 0o444 : 0o555);
    try {
      assert.throws(() => {
        applyFileMove(outcome);
      }, /EPERM|EACCES/);
    } finally {
      chmodSync(held, onWindows ? 0o666 : 0o755);
    }
    assert.equal(readFileSync(join(project, 'game.gd'), 'utf8'), MOVE_FIXTURE['game.gd']);
    const left = readdirSync(project, { recursive: true }).map(String);
    assert.deepEqual(
      left.filter((path) => path.endsWith('.gdharness-move')),
      [],
    );
    assert.ok(left.includes('game.gd'), 'the move ran far enough to rewrite and fail');
    assert.ok(!existsSync(join(project, 'actors')));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** A plan refuses what it already knows the writes cannot do, and names why. */
export function testAMovePlanRefusesATargetTheWritesCannotUse(): void {
  const project = moveProject();
  try {
    writeFileSync(join(project, 'blocked'), 'a file where a directory has to be');
    const below = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'blocked', 'hero.tscn'),
    );
    assert.ok(!below.ok);
    assert.match(
      below.reason,
      /res:\/\/blocked is a file, so res:\/\/blocked\/hero\.tscn cannot go below it/,
    );

    writeFileSync(join(project, 'art', 'new.png.import'), 'an orphan sidecar');
    const sidecar = planFileMove(project, join(project, 'art', 'hero.png'), join(project, 'art', 'new.png'));
    assert.ok(!sidecar.ok);
    assert.match(sidecar.reason, /res:\/\/art\/new\.png\.import already exists/);

    mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(join(project, 'addons', 'gdharness_editor', '.gdharness-version'), '1.0.0\n');
    const addons = planFileMove(project, join(project, 'addons'), join(project, 'vendor'));
    assert.ok(!addons.ok);
    assert.match(addons.reason, /res:\/\/addons holds res:\/\/addons\/gdharness_editor/);
    assert.ok(existsSync(join(project, 'addons', 'gdharness_editor')));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** A rewritten file is refused when a byte outside the edit is not UTF-8, since it would be replaced. */
export function testAMoveRefusesToRewriteAFileThatIsNotUtf8(): void {
  const project = moveProject();
  try {
    const latin = Buffer.concat([
      Buffer.from('extends Node\n# caf', 'ascii'),
      Buffer.from([0xe9]),
      Buffer.from('\nconst HERO := preload("res://scenes/hero.tscn")\n', 'ascii'),
    ]);
    writeFileSync(join(project, 'menu.gd'), latin);
    const outcome = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'actors', 'hero.tscn'),
    );
    assert.ok(!outcome.ok);
    assert.match(outcome.reason, /res:\/\/menu\.gd is not valid UTF-8/);
    assert.deepEqual(readFileSync(join(project, 'menu.gd')), latin);
    assert.ok(existsSync(join(project, 'scenes', 'hero.tscn')));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** A target whose name starts with two dots is inside the project, and is judged as any other name. */
export function testAMoveTargetNamedWithTwoLeadingDotsIsInsideTheProject(): void {
  const project = moveProject();
  try {
    const outcome = planFileMove(project, join(project, 'game.gd'), join(project, '..game.gd'));
    assert.ok(!outcome.ok);
    assert.doesNotMatch(outcome.reason, /newPath must be a path inside the project/);
    assert.match(outcome.reason, /res:\/\/\.\.game\.gd is under \.\.game\.gd/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A rename that changes only the case of a name is made, on a file system that does not tell the
 * two apart as on one that does, and the file then has the name asked for.
 */
export function testAMoveCanChangeOnlyTheCase(): void {
  const project = moveProject();
  try {
    movedIn(project, 'scenes/hero.tscn', 'scenes/Hero.tscn');
    assert.ok(
      readdirSync(join(project, 'scenes')).includes('Hero.tscn'),
      String(readdirSync(join(project, 'scenes'))),
    );
    assert.ok(!readdirSync(join(project, 'scenes')).includes('hero.tscn'));
    assert.match(
      readFileSync(join(project, 'scenes', 'main.tscn'), 'utf8'),
      /path="res:\/\/scenes\/Hero\.tscn"/,
    );
    movedIn(project, 'art', 'Art');
    assert.ok(readdirSync(project).includes('Art'), String(readdirSync(project)));
    assert.match(readFileSync(join(project, 'scenes', 'Hero.tscn'), 'utf8'), /path="res:\/\/Art\/hero\.png"/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** A binary resource in a nested project is not one a move has to leave alone, and the project's own is. */
export function testAMoveListsNoBinaryResourceOfAFolderHoldingAProject(): void {
  const project = moveProject();
  try {
    writeTree(project, {
      'game_copy/project.godot': 'config_version=5\n',
      'game_copy/baked.scn': 'RSCN res://game.gd',
      'baked.scn': 'RSCN res://game.gd',
    });
    const outcome = planFileMove(project, join(project, 'game.gd'), join(project, 'moved_game.gd'));
    assert.ok(outcome.ok, `the move was refused: ${JSON.stringify(outcome)}`);
    const said = JSON.stringify(get(outcome.report, 'leftAlone'));
    assert.ok(said.includes('res://baked.scn'), `the project's own binary resource is listed: ${said}`);
    assert.ok(!said.includes('game_copy'), `and the nested project's is not: ${said}`);
  } finally {
    sweep(project);
  }
}

/** A rename lists a nested project's copy under leftAlone, in its own words, and does not change it. */
export async function testANestedProjectIsListedAndLeftUnchangedByARename(): Promise<void> {
  const mod = ['extends "res://told.gd"', '', 'var made: Told = Told.new()', ''].join('\n');
  const project = renameProjectWith({
    'game_copy/project.godot': 'config_version=5\n',
    'game_copy/mod.gd': mod,
    'kit/.gdignore': '',
    'kit/mod.gd': mod,
  });
  try {
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol: 'Told',
        newName: 'Phrasing',
        newScriptPath: null,
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(outcome.ok, `the rename was refused: ${JSON.stringify(outcome)}`);
    const { changed, left } = renameReadings(outcome.report);
    assert.ok(changed.includes('res://told.gd:1'), `the declaration is changed: ${JSON.stringify(changed)}`);
    assert.ok(
      !changed.some((one) => one.startsWith('res://game_copy/') || one.startsWith('res://kit/')),
      `nothing in the nested project or under the .gdignore is changed: ${JSON.stringify(changed)}`,
    );
    assert.deepEqual(
      left.filter((one) => one.startsWith('res://game_copy/') || one.startsWith('res://kit/')),
      ['res://game_copy/mod.gd:3:ignored', 'res://kit/mod.gd:3:ignored'],
    );
    const why = asArray(get(outcome.report, 'leftAlone'))
      .filter((one) => text(get(one, 'kind')) === 'ignored')
      .map((one) => text(get(one, 'why')));
    assert.deepEqual(why, [
      'in a folder holding a project.godot of its own, which the engine does not load as part of this project, so it was not changed',
      'under a directory holding a .gdignore, which the engine does not load, so it was not changed',
    ]);
    applyRewrites(outcome.rewrites);
    assert.equal(readFileSync(join(project, 'game_copy', 'mod.gd'), 'utf8'), mod);
  } finally {
    sweep(project);
  }
}

/** A script in a nested project is no script the engine sees, so a rename of it is refused saying so. */
export async function testARenameOfAScriptInANestedProjectIsRefused(): Promise<void> {
  const project = renameProjectWith({
    'game_copy/project.godot': 'config_version=5\n',
    'game_copy/ghost.gd': 'class_name Ghost\nextends Node\n',
  });
  try {
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'game_copy', 'ghost.gd'),
        symbol: 'Ghost',
        newName: 'Spirit',
        newScriptPath: null,
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(!outcome.ok, 'the rename is refused');
    assert.match(outcome.reason, /is not among the scripts the engine sees: .* a project\.godot of its own/);
  } finally {
    sweep(project);
  }
}

/** A move into a nested project is refused, and one into an installed addon is not refused for that reason. */
export function testAMoveIntoAFolderHoldingAProjectIsRefused(): void {
  const project = moveProject();
  try {
    writeTree(project, {
      'game_copy/project.godot': 'config_version=5\n',
      'addons/gdharness_editor/plugin.gd': 'extends Node\n',
      [`addons/gdharness_editor/${VERSION_MARKER}`]: '1.0.0\n',
    });
    const outcome = planFileMove(
      project,
      join(project, 'scenes/hero.tscn'),
      join(project, 'game_copy/hero.tscn'),
    );
    assert.ok(!outcome.ok, 'the move is refused');
    assert.match(outcome.reason, /under a directory holding a project\.godot of its own/);
    assert.ok(existsSync(join(project, 'scenes', 'hero.tscn')), 'nothing moved');
    writeTree(project, { 'kit/.gdignore': '' });
    const ignored = planFileMove(project, join(project, 'scenes/hero.tscn'), join(project, 'kit/hero.tscn'));
    assert.ok(!ignored.ok, 'a move under a .gdignore is refused');
    assert.match(ignored.reason, /under a directory holding a \.gdignore, which the engine does not load/);
    const toAddon = planFileMove(
      project,
      join(project, 'scenes/hero.tscn'),
      join(project, 'addons/gdharness_editor/hero.tscn'),
    );
    assert.ok(
      toAddon.ok || !toAddon.reason.includes('the engine does not'),
      `an installed addon is loaded: ${JSON.stringify(toAddon)}`,
    );
  } finally {
    sweep(project);
  }
}

const HERO = 'class_name Hero\nextends Node\n\nvar speed: int = 1\n';

const USES_HERO = (head: string): string =>
  `${head}extends Node\n\nvar h: Hero = Hero.new()\n\n\nfunc f() -> int:\n\treturn h.speed\n`;

const KIT_HEAD = 'class_name Kit\nconst SELF := preload("res://kit/sub/s.gd")\n';

/** The paths of the files a rename reported as changed. */
function filesReported(report: Record<string, unknown>): string[] {
  const lines = renameReadings(report).changed;
  return [...new Set(lines.map((line) => line.slice(0, line.lastIndexOf(':'))))].toSorted();
}

/**
 * A script moved by a rename or a move takes along every path that names it, whichever path the
 * caller named it by: its real place, and each link to it. Named through one link, the move left
 * the scene and the preload naming another path pointing at nothing.
 */
export async function testAMoveFollowsEveryPathItsFileIsReachedBy(): Promise<void> {
  const root = tmpDir();
  const project = join(root, 'project');
  const scene = (path: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="Script" path="${path}" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n`;
  writeTree(project, {
    'project.godot': '',
    'real/r.gd': 'class_name Runner\nextends Node\n',
    'main.tscn': scene('res://real/r.gd'),
    'user.gd': 'extends Node\nconst R = preload("res://real/r.gd")\nvar r: Runner\n',
    'link_user.gd': 'extends Node\nconst R = preload("res://link/r.gd")\n',
    'kit/.gdignore': '',
    'kit/sub/s.gd': 'class_name Kit\nextends Node\n',
    'kit.tscn': scene('res://via1/s.gd'),
    'kit_user.gd': 'extends Node\nconst K = preload("res://via1/s.gd")\nvar k: Kit\n',
  });
  try {
    const made = [
      linkTo(join(project, 'real'), join(project, 'link')),
      linkTo(join(project, 'kit', 'sub'), join(project, 'via1')),
      linkTo(join(project, 'kit', 'sub'), join(project, 'via2')),
    ];
    assert.ok(!made.includes(false), 'the platform makes a link to a folder');
    const renamedTo = async (script: string, symbol: string, to: string, path: string): Promise<string[]> => {
      const outcome = await renameSymbol(
        { projectPath: project, scriptPath: script, symbol, newName: to, newScriptPath: join(project, path) },
        { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
      );
      assert.ok(outcome.ok, JSON.stringify(outcome));
      return filesReported(outcome.report);
    };
    assert.deepEqual(
      await renamedTo(join(project, 'link', 'r.gd'), 'Runner', 'Racer', 'racer.gd'),
      ['res://link/r.gd', 'res://link_user.gd', 'res://main.tscn', 'res://user.gd'],
      'named through the link, the paths naming its real place follow it',
    );
    const real = planFileMove(project, join(project, 'link', 'r.gd'), join(project, 'moved.gd'));
    assert.ok(real.ok, JSON.stringify(real));
    assert.deepEqual(
      filesReported(real.report),
      ['res://link_user.gd', 'res://main.tscn', 'res://user.gd'],
      'a move named through the link takes the path through it as well as the real one',
    );
    assert.deepEqual(
      await renamedTo(join(project, 'via2', 's.gd'), 'Kit', 'Gear', 'gear.gd'),
      ['res://kit.tscn', 'res://kit_user.gd', 'res://via2/s.gd'],
      'named through one link, the paths through the other follow it',
    );
    const moved = planFileMove(project, join(project, 'via2', 's.gd'), join(project, 'gear.gd'));
    assert.ok(moved.ok, JSON.stringify(moved));
    assert.deepEqual(
      filesReported(moved.report),
      ['res://kit.tscn', 'res://kit_user.gd'],
      'a move named through one link takes the paths through the other',
    );
    assert.deepEqual(
      moved.moved.map((file) => file.from),
      ['res://kit/sub/s.gd'],
      'and moves the file once',
    );
  } finally {
    sweep(root);
  }
}

/**
 * A binary file moved by a file or a folder move takes every path that names it along, the link
 * spelling too, though the scan reads no text of it. Its `.import` sidecar moves once.
 */
export function testAMovedBinaryIsNamedByEveryPathItIsReachedBy(): void {
  const root = tmpDir();
  const project = join(root, 'project');
  const scene = (path: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="Texture2D" path="${path}" id="1"]\n\n[node name="Main" type="Sprite2D"]\ntexture = ExtResource("1")\n`;
  writeTree(project, {
    'project.godot': '',
    'real/icon.png': 'not really a png',
    'real/icon.png.import': '[deps]\nsource_file="res://real/icon.png"\n',
    'main.tscn': scene('res://link/icon.png'),
    'other.tscn': scene('res://real/icon.png'),
  });
  try {
    assert.ok(linkTo(join(project, 'real'), join(project, 'link')), 'the platform makes a link to a folder');
    const mentioning = (outcome: ReturnType<typeof planFileMove>, path: string): string => {
      assert.ok(outcome.ok, JSON.stringify(outcome));
      const rewrite = outcome.inPlace.find((one) => one.path === path);
      assert.ok(rewrite !== undefined, `${path} is rewritten`);
      return rewrite.after;
    };
    for (const through of ['link', 'real']) {
      const outcome = planFileMove(project, join(project, through, 'icon.png'), join(project, 'moved.png'));
      assert.ok(outcome.ok, JSON.stringify(outcome));
      assert.match(mentioning(outcome, 'res://main.tscn'), /path="res:\/\/moved\.png"/, `through ${through}`);
      assert.match(
        mentioning(outcome, 'res://other.tscn'),
        /path="res:\/\/moved\.png"/,
        `through ${through}`,
      );
      assert.deepEqual(
        outcome.moved.map((file) => file.from).toSorted(),
        ['res://real/icon.png', 'res://real/icon.png.import'],
        'the file and its sidecar move once each',
      );
    }
    const folder = planFileMove(project, join(project, 'link'), join(project, 'gone'));
    assert.match(mentioning(folder, 'res://main.tscn'), /path="res:\/\/gone\/icon\.png"/);
    assert.match(mentioning(folder, 'res://other.tscn'), /path="res:\/\/gone\/icon\.png"/);
  } finally {
    sweep(root);
  }
}

/**
 * A link inside a moved folder goes with it in the one rename, and the paths through it follow. What
 * it leads to does not move.
 */
export function testALinkInsideAMovedFolderMovesWithIt(): void {
  const root = tmpDir();
  const project = join(root, 'project');
  const scene = (paths: string[]): string =>
    `[gd_scene format=3]\n\n${paths.map((path, index) => `[ext_resource type="Script" path="${path}" id="${String(index + 1)}"]\n`).join('')}\n[node name="Main" type="Node"]\n`;
  writeTree(project, {
    'project.godot': '',
    'pack/p.gd': 'extends Node\n',
    'shared/a.gd': 'extends Node\n',
    'main.tscn': scene(['res://pack/lnk/a.gd', 'res://shared/a.gd', 'res://pack/p.gd']),
  });
  try {
    assert.ok(linkTo(join(project, 'shared'), join(project, 'pack', 'lnk')), 'the platform makes a link');
    const outcome = planFileMove(project, join(project, 'pack'), join(project, 'newpack'));
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.deepEqual(
      outcome.moved.map((file) => `${file.from} -> ${file.to}`),
      ['res://pack/p.gd -> res://newpack/p.gd'],
      'the files behind the link do not move, and nothing garbled is listed',
    );
    const scened = outcome.inPlace.find((one) => one.path === 'res://main.tscn')?.after ?? '';
    assert.match(
      scened,
      /path="res:\/\/newpack\/lnk\/a\.gd"/,
      'the path through the link follows the folder',
    );
    assert.match(scened, /path="res:\/\/shared\/a\.gd"/, 'the path to the real place stays');
    assert.match(scened, /path="res:\/\/newpack\/p\.gd"/);
    assert.deepEqual(outcome.report['leftAlone'] ?? [], [], 'nothing is left naming the old folder');
  } finally {
    sweep(root);
  }
}

/**
 * A script only links reach resolves its relative paths against the path the engine loads it by.
 * Moved, `preload("h.gd")` names a path the walk reaches, not one under the `.gdignore`.
 */
export function testAMovedScriptKeepsItsRelativePathsOnAWalkedRoute(): void {
  const root = tmpDir();
  const project = join(root, 'project');
  writeTree(project, {
    'project.godot': '',
    'kit/.gdignore': '',
    'kit/sub/s.gd': 'extends Node\nconst H = preload("h.gd")\n',
    'kit/sub/h.gd': 'extends Node\n',
  });
  try {
    const made = [
      linkTo(join(project, 'kit', 'sub'), join(project, 'via1')),
      linkTo(join(project, 'kit', 'sub'), join(project, 'via2')),
    ];
    assert.ok(!made.includes(false), 'the platform makes a link to a folder');
    const outcome = planFileMove(project, join(project, 'via2', 's.gd'), join(project, 'gear.gd'));
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const after = outcome.moved.find((file) => file.from === 'res://kit/sub/s.gd')?.text?.after ?? '';
    assert.match(after, /preload\("via[12]\/h\.gd"\)/, after);
    assert.ok(!after.includes('kit/'), `no path under the .gdignore: ${after}`);
  } finally {
    sweep(root);
  }
}

/** A project where `real` is reached by the link `link`, and `kit/sub` by `via1` and `via2` below a `.gdignore`. */
function projectWithTwoPaths(): { root: string; project: string } {
  const root = tmpDir();
  const project = join(root, 'project');
  writeTree(project, {
    'project.godot': '',
    'hero.gd': HERO,
    'real/r.gd': USES_HERO(''),
    'kit/.gdignore': '',
    'kit/sub/s.gd': USES_HERO(KIT_HEAD),
    'other/.gdignore': '',
    'other/x.gd': 'extends Node\n# Hero\n',
    'kit/deep/project.godot': '',
    'kit/deep/d.gd': 'extends Node\n',
  });
  writeTree(root, { 'outside/o.gd': USES_HERO('') });
  const made = [
    linkTo(join(project, 'real'), join(project, 'link')),
    linkTo(join(project, 'kit', 'sub'), join(project, 'via1')),
    linkTo(join(project, 'kit', 'sub'), join(project, 'via2')),
    linkTo(join(project, 'other'), join(project, 'kit', 'lnk')),
    linkTo(join(project, 'kit'), join(project, 'other', 'back')),
    linkTo(join(project, 'other'), join(project, 'aaa')),
    linkTo(join(root, 'outside'), join(project, 'shared')),
    linkTo(join(root, 'outside'), join(project, 'kit', 'far')),
  ];
  assert.ok(!made.includes(false), 'the platform makes a link to a folder');
  return { root, project };
}

async function renamedIn(
  project: string,
  request: { script: string; symbol: string; to: string },
  services: Pick<RenameServices, 'references' | 'definitions'> = NO_LANGUAGE_SERVER,
): Promise<Extract<Awaited<ReturnType<typeof renameSymbol>>, { ok: true }>> {
  const outcome = await renameSymbol(
    {
      projectPath: project,
      scriptPath: request.script,
      symbol: request.symbol,
      newName: request.to,
      newScriptPath: null,
    },
    { namesTaken: engineSaying(), ...services },
  );
  assert.ok(outcome.ok, `the rename of ${request.symbol} was refused: ${JSON.stringify(outcome)}`);
  return outcome;
}

/** A language server that answers the references of `Hero.speed` with a place in each of three files. */
function referencesToSpeed(project: string): Pick<RenameServices, 'references' | 'definitions'> {
  const place = (file: string, source: string): { file: string; line: number; character: number } => {
    const lines = source.split('\n');
    const line = lines.findIndex((one) => one.includes('speed'));
    return { file, line, character: lines[line]?.indexOf('speed') ?? 0 };
  };
  const answer = [
    place(join(project, 'hero.gd'), HERO),
    place(join(project, 'real', 'r.gd'), USES_HERO('')),
    place(join(project, 'kit', 'sub', 's.gd'), USES_HERO(KIT_HEAD)),
  ];
  return {
    references: async () => await Promise.resolve(answer),
    definitions: async () => await Promise.resolve([]),
  };
}

export async function testAFileTwoPathsReachIsRenamedOnce(): Promise<void> {
  const { root, project } = projectWithTwoPaths();
  try {
    const kitPath = (spelling: string): string => join(project, spelling, 's.gd');
    const kitRename = async (script: string): Promise<string[]> =>
      filesReported((await renamedIn(project, { script, symbol: 'Kit', to: 'Gear' })).report);

    // A file two paths reach is one text, under the path the caller named or its own.
    assert.deepEqual(
      [
        projectTexts(project).find((file) => file.path === 'res://real/r.gd')?.realPath,
        projectTexts(project).some((file) => file.path === 'res://link/r.gd'),
      ],
      [undefined, false],
      'the file under its own path, and not under the link',
    );
    const named = projectTexts(project, ['res://link/r.gd']);
    assert.deepEqual(
      [
        named.find((file) => file.path === 'res://link/r.gd')?.realPath,
        named.some((file) => file.path === 'res://real/r.gd'),
      ],
      ['res://real/r.gd', false],
      'the file under the path named, which says where it lives',
    );

    // A file only links reach, named through one of them or by its real place.
    assert.deepEqual(await kitRename(kitPath('via2')), ['res://via2/s.gd'], 'the path the caller gave');
    assert.deepEqual(
      await kitRename(join(project, 'kit', 'sub', 's.gd')),
      ['res://via1/s.gd'],
      'the first link path when the caller named the real one',
    );
    const viaOne = projectTexts(project).find((file) => file.path === 'res://via1/s.gd');
    assert.equal(viaOne?.realPath, 'res://kit/sub/s.gd');
    assert.ok(
      !ignoredTexts(project).some((file) => file.path === 'res://kit/sub/s.gd'),
      'a file the project reaches is no copy left alone',
    );

    // Where the file system ignores case, a name in another case stands for the path the walk holds.
    if (process.platform === 'win32' || process.platform === 'darwin') {
      assert.deepEqual(await kitRename(kitPath('Via2')), ['res://via2/s.gd']);
      assert.ok(
        projectTexts(project, ['res://Via2/s.gd']).some((file) => file.path === 'res://via2/s.gd'),
        'the walk spells the path, not the caller',
      );
    } else {
      console.log('skipped: this file system tells case apart, so no path in another case opens');
    }

    // A member rename, whose places the language server spells by the real path.
    const member = await renamedIn(
      project,
      { script: join(project, 'hero.gd'), symbol: 'speed', to: 'pace' },
      referencesToSpeed(project),
    );
    assert.deepEqual(filesReported(member.report), ['res://hero.gd', 'res://real/r.gd', 'res://via1/s.gd']);

    // Nothing behind a link out is read, and the left-out copies are listed once.
    const files = [...projectTexts(project), ...ignoredTexts(project)].map((file) => file.path);
    assert.ok(!files.some((path) => path.endsWith('/o.gd')), `nothing outside is read: ${files.join(', ')}`);
    assert.deepEqual(
      ignoredTexts(project)
        .filter((file) => file.path.endsWith('x.gd') || file.path.endsWith('d.gd'))
        .map((file) => [file.path, file.why, file.folder]),
      [
        ['res://other/x.gd', 'gdignore', 'res://other/'],
        ['res://kit/deep/d.gd', 'gdignore', 'res://kit/'],
      ],
      'each copy once, with the topmost left-out folder above it and its reason',
    );
    writeTree(root, { 'outside/f.gd': '' });
    const fileLinked = linkTo(join(root, 'outside', 'f.gd'), join(project, 'flink.gd'), 'file');
    assert.deepEqual(linksOut(project), fileLinked ? ['res://flink.gd', 'res://shared/'] : ['res://shared/']);
    if (!fileLinked) {
      console.log('skipped: this platform refuses a link to a file');
    }

    // A move spells its source by the real path, and a file only a link reaches is the file it moves.
    const moved = planFileMove(project, join(project, 'kit', 'sub', 's.gd'), join(project, 't.gd'));
    assert.ok(moved.ok, JSON.stringify(moved));
    assert.deepEqual(
      [moved.inPlace.length, filesReported(moved.report), moved.moved.map((one) => one.to)],
      [0, ['res://t.gd'], ['res://t.gd']],
    );

    // The class rename, last since it writes: the file two paths reach is changed and counted once.
    const outcome = await renamedIn(project, {
      script: join(project, 'hero.gd'),
      symbol: 'Hero',
      to: 'Champion',
    });
    const left = JSON.stringify(get(outcome.report, 'leftAlone') ?? []);
    assert.deepEqual(filesReported(outcome.report), ['res://hero.gd', 'res://real/r.gd', 'res://via1/s.gd']);
    assert.equal(get(get(outcome.report, 'summary'), 'filesChanged'), 3);
    assert.ok(!/real\/r\.gd|link\/r\.gd/.test(left), `left alone names neither path: ${left}`);
    applyRewrites(outcome.rewrites);
    assert.match(readFileSync(join(project, 'real', 'r.gd'), 'utf8'), /var h: Champion = Champion\.new\(\)/);
  } finally {
    sweep(root);
  }
}
