import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectScripts } from '../../src/project-scripts.js';
import { EVERY_FILE } from '../../src/suite-input-names.js';
import { SuiteInputs } from '../../src/suite-inputs.js';
import { testOptionsOf } from '../../src/suite-options.js';
import { wholeTreeSaid } from '../../src/suite-passes.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

export function testAReadsCallersAreThoseThatCanReachIt(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-callers-'));
  const clean = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-callers-clean-'));
  const func = (head: string, ...body: string[]): string =>
    `\n\n${head}\n${body.map((line) => `\t${line}\n`).join('')}`;
  const reads = 'return FileAccess.get_file_as_string(path)';
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[autoload]\n\nSaves="*res://saves.gd"\nLoose="*res://loose.gd"\n',
      'book.gd':
        'class_name Book\nextends RefCounted\n\nconst FOLDER: String = "res://books/"\n' +
        func(
          'static func read(folder: String) -> String:',
          'return FileAccess.get_file_as_string(folder.path_join("a.txt"))',
        ) +
        func('static func words_in(folder: String) -> String:', 'return read(folder)'),
      'shelf.gd':
        'extends Node\n' +
        func('func fill() -> void:', 'Book.read(Book.FOLDER)', 'Book.words_in("res://books/b")'),
      'library.gd':
        'class_name Library\nextends RefCounted\n' +
        func('static func extra_in(id: String, folder: String) -> String:', 'return id + _extra(folder)') +
        func('static func _extra(folder: String) -> String:', 'return Book.words_in(folder)'),
      'tests/e_test.gd':
        'extends GdUnitTestSuite\n' +
        func(
          'func test_e() -> void:',
          'var where: String = Book.FOLDER + "extra"',
          'Library.extra_in("x", where)',
        ),
      'saves.gd':
        'extends Node\n' +
        func('func read(path: String) -> String:', 'return path') +
        func('func any(name: String) -> void:', 'read(name)', 'self.read(name)', 'super.read(name)'),
      'addons/kit/json.gd':
        'extends RefCounted\n' +
        func('static func read(path: String) -> String:', reads) +
        func('static func any(path: String) -> void:', 'read(path)'),
      'callers.gd':
        'extends Node\n\nconst Kit = preload("res://addons/kit/json.gd")\n' +
        func(
          'func through(name: String, given: Dictionary, consent) -> void:',
          'var other: Note = Note.new()',
          'var made := Note.new()',
          'Saves.read(name)',
          'given.read(name)',
          'consent.read()',
          'Kit.read(name)',
          'other.read(name)',
          'made.read(name)',
          'for each: Note in []:',
          '\teach.read(name)',
        ) +
        func('func local() -> void:', 'var read: Array = []', 'read.append(1)'),
      'note.gd': `class_name Note\nextends RefCounted\n${func('static func open(path: String) -> String:', reads)}${func('static func every() -> void:', 'open("res://levels/one.txt")')}`,
      'pad.gd': `extends Node\n${func('func any(name: String) -> void:', 'Note.open(name)')}`,
      'leaf.gd': `class_name Leaf\nextends RefCounted\n${func('func turn(path: String) -> String:', reads)}${func('func every() -> void:', 'turn("res://levels/one.txt")')}`,
      'leaf_child.gd': `extends Leaf\n${func('func any(name: String) -> void:', 'turn(name)')}`,
      'page.gd': `class_name Page\nextends RefCounted\n${func('func shown(path: String) -> String:', reads)}${func('func every() -> void:', 'shown("res://levels/one.txt")')}`,
      'typed_page.gd': `extends Node\n${func('func any(page: Page, name: String) -> void:', 'page.shown(name)')}`,
      'scroll.gd': `extends Node\n${func('func unroll(path: String) -> String:', reads)}${func('func every() -> void:', 'unroll("res://levels/one.txt")')}`,
      'unrolled.gd': `extends Node\n${func('func any(thing, name: String) -> void:', 'thing.unroll(name)')}`,
      'entry.gd': `extends Node\n${func('func on_text(path: String) -> String:', reads)}${func('func every() -> void:', 'on_text("res://levels/one.txt")')}`,
      'entry.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://entry.gd" id="1"]\n\n[node name="Entry" type="Node"]\nscript = ExtResource("1")\n\n' +
        '[connection signal="tree_entered" from="." to="." method="on_text"]\n',
      'track.gd': `extends Node\n${func('func tracked(path: String) -> String:', reads)}${func('func every() -> void:', 'tracked("res://levels/one.txt")')}`,
      'track.tres':
        '[gd_resource type="Animation" format=3]\n\n[resource]\ntracks/0/type = "method"\n' +
        'tracks/0/keys = {\n"times": PackedFloat32Array(0),\n"values": [{\n"args": ["res://anywhere"],\n"method": &"tracked"\n}]\n}\n',
      'walk.gd':
        'extends Node\n' +
        func('func walk(path: String) -> String:', 'walk(path.get_base_dir())', reads) +
        func('func every() -> void:', 'walk("res://levels")'),
      'stem.gd': `class_name Stem\nextends RefCounted\n${func('func grow(path: String) -> String:', 'return path')}${func('func any(name: String) -> void:', 'grow(name)')}`,
      'branch.gd': `class_name Branch\nextends Stem\n${func('func grow(path: String) -> String:', reads)}${func('func every() -> void:', 'grow("res://levels/one.txt")')}`,
      'spine.gd': `extends Node\n${func('func spine_read(path: String) -> String:', reads)}${func('func every() -> void:', 'spine_read("res://levels/one.txt")')}`,
      'spine_caller.gd': `extends Node\n${func('func any(name: String) -> void:', 'owner.Saves.spine_read(name)')}`,
      'rib.gd': `extends Node\n${func('func rib_read(path: String) -> String:', reads)}${func('func every() -> void:', 'rib_read("res://levels/one.txt")')}`,
      'rib_caller.gd': `extends Node\n${func('func any(name: String) -> void:', 'inherited.rib_read(name)')}`,
      'string_named.gd': `extends Node\n${func('func sn_read(path: String) -> String:', reads)}${func('func every() -> StringName:', 'sn_read("res://levels/one.txt")', 'return &"sn_read"')}`,
      'callable_named.gd': `extends Node\n${func('func cn_read(path: String) -> String:', reads)}${func('func every() -> Callable:', 'cn_read("res://levels/one.txt")', 'return Callable(self, "cn_read")')}`,
      'varargs.gd': `extends Node\n${func('func v_read(path: String, ...rest: Array) -> String:', reads)}${func('func every() -> void:', 'v_read("res://levels/one.txt", 1, 2, 3)')}`,
      'varargs_one.gd': `extends Node\n${func('func w_read(path: String, ...rest: Array) -> String:', reads)}${func('func any(name: String) -> void:', 'w_read("res://levels/one.txt", 1)', 'w_read(name)')}`,
      'cast.gd': `class_name Cast\nextends RefCounted\n${func('func thrown(path: String) -> String:', reads)}${func('func every() -> void:', 'thrown("res://levels/one.txt")')}`,
      'dice.gd':
        'class_name Dice\nextends Node\n\nsignal thrown\n' +
        func('func through_local() -> void:', 'var node: Dice = null', 'node.thrown.emit()') +
        func('func through_parameter(node: Dice) -> void:', 'node.thrown.emit()') +
        func('func elsewhere() -> void:', 'for node: Node in []:', '\tnode.queue_free()'),
      'hook.gd': `class_name Hook\nextends RefCounted\n${func('func hooked(path: String) -> String:', reads)}${func('func every() -> void:', 'hooked("res://levels/one.txt")')}`,
      'hook_caller.gd':
        'extends Node\n' +
        func('func outer(node: Dice) -> void:', 'node.queue_free()') +
        '\n\nclass Inside:\n\tfunc any(node, name: String) -> void:\n\t\tnode.hooked(name)\n',
      'barb.gd': `class_name Barb\nextends RefCounted\n${func('func barbed(path: String) -> String:', reads)}${func('func every() -> void:', 'barbed("res://levels/one.txt")')}`,
      'barb_caller.gd':
        'extends Node\n' +
        func('func outer() -> void:', 'var node: Dice = null', 'node.queue_free()') +
        '\n\nclass Inside:\n\tfunc any(name: String) -> void:\n\t\tnode.barbed(name)\n\n\tvar node = null\n',
      'loose.gd': `extends Node\n${func('func any(name: String) -> String:', 'return FileAccess.get_file_as_string(name)')}`,
      'by_uid.gd': 'extends Node\nconst SCENE = preload("uid://b1234")\n',
      'tests/f_test.gd': `extends GdUnitTestSuite\n\nconst UID = preload("res://by_uid.gd")\n${func('func test_f() -> void:', 'Page.new()')}`,
      'books/a.txt': 'a\n',
      'levels/one.txt': 'one\n',
    });
    const inputs = new SuiteInputs(new ProjectScripts(project), ['1']);
    const book = inputs.inputsOf(['res://book.gd']);
    assert.ok(
      !book.includes(EVERY_FILE) && book.some((path) => path.includes('res://books')),
      `a reader whose calls can be told apart reads its folders alone: ${JSON.stringify(book)}`,
    );
    assert.ok(
      !inputs.inputsOf(['res://varargs.gd']).includes(EVERY_FILE),
      'a function taking any number of arguments after its own is reached by a call passing more',
    );
    const cast = inputs.inputsOf(['res://cast.gd']);
    assert.ok(
      !cast.includes(EVERY_FILE) && cast.includes('res://levels/one.txt'),
      `another script's signal of the same name is no call, whatever other functions there call the same: ${JSON.stringify(cast)}`,
    );
    for (const [script, how] of [
      ['res://hook.gd', "through an inner class's own parameter"],
      ['res://barb.gd', "through an inner class's own variable"],
      ['res://note.gd', 'through its class'],
      ['res://leaf.gd', 'bare from a script extending it'],
      ['res://page.gd', 'through a variable typed as its class'],
      ['res://scroll.gd', 'through an untyped variable'],
      ['res://entry.gd', "as a scene's method"],
      ['res://track.gd', "by an animation's method track"],
      ['res://walk.gd', 'by itself, with a path it works out'],
      ['res://branch.gd', 'bare from a base it overrides'],
      ['res://spine.gd', 'through a chain of names'],
      ['res://rib.gd', 'through a name its caller does not declare'],
      ['res://string_named.gd', 'as a StringName'],
      ['res://callable_named.gd', 'by name in a Callable'],
      ['res://varargs_one.gd', 'by a call passing only what it needs'],
    ] as const) {
      assert.ok(
        inputs.inputsOf([script]).includes(EVERY_FILE),
        `${script} is reached ${how} with any path, so it reads every file`,
      );
    }
    assert.deepEqual(
      inputs.wholeTreeReads(['res://tests/e_test.gd', 'res://tests/f_test.gd']),
      [
        { path: 'res://loose.gd', suites: 2, line: 5, argument: 'name' },
        { path: 'res://by_uid.gd', suites: 1, line: 2, argument: 'preload("uid://b1234")' },
        { path: 'res://page.gd', suites: 1, line: 6, argument: 'path' },
      ],
      'the report names each script a suite reaches that reads every file, an autoload for every suite',
    );
    assert.deepEqual(wholeTreeSaid(testOptionsOf([project, '--whole-tree'], project)), [
      'res://loose.gd:5: name could be any path, reached by 2 of 2 suites.',
      'res://by_uid.gd:2: preload("uid://b1234") could be any path, reached by 1 of 2 suites.',
      'res://page.gd:6: path could be any path, reached by 1 of 2 suites.',
    ]);
    writeTree(clean, {
      'project.godot': 'config_version=5\n',
      'tests/g_test.gd': `extends GdUnitTestSuite\n${func('func test_g() -> void:', 'Book.new()')}`,
    });
    assert.deepEqual(wholeTreeSaid(testOptionsOf([clean, '--whole-tree'], clean)), [
      'No script makes a suite depend on every file (1 suite checked).',
    ]);
  } finally {
    sweep(project, clean);
  }
}

export function testAFolderWalkedFromAConstantIsTheOnlyFolderRead(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-walks-'));
  const walk = (deeper: string, ...first: string[]): string =>
    'extends Node\n\nconst GAME: String = "res://game"\n\n\nfunc walked(folder: String, _other: String = "") -> void:\n' +
    first.map((line) => `\t${line}\n`).join('') +
    '\tvar dir: DirAccess = DirAccess.open(folder)\n' +
    `\tfor child: String in dir.get_directories():\n\t\twalked(${deeper})\n` +
    '\tfor file: String in dir.get_files():\n\t\tvar path: String = folder.path_join(file)\n' +
    '\t\tFileAccess.get_file_as_string(path)\n';
  const every = (...calls: string[]): string =>
    `\n\nfunc every(_given: String) -> void:\n${calls.map((call) => `\t${call}\n`).join('')}`;
  const listing = (
    added: string,
    { deeper = '_under("%s%s/" % [where, folder])', call = '_under(GAME)', last = '' } = {},
  ): string =>
    'extends Node\n\nconst GAME: String = "res://game/"\n\n\nfunc _under(where: String) -> PackedStringArray:\n' +
    '\tvar found: PackedStringArray = PackedStringArray()\n' +
    `\tfor entry: String in DirAccess.get_files_at(where):\n\t\tfound.append(${added})\n` +
    `\tfor folder: String in DirAccess.get_directories_at(where):\n\t\tfound.append_array(${deeper})\n` +
    `${last}\treturn found\n\n\nfunc every(_given: String) -> void:\n\tfor path: String in ${call}:\n\t\tFileAccess.get_file_as_string(path)\n`;
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'joined.gd': walk('folder.path_join(child)') + every('walked(GAME)'),
      'formatted.gd': walk('"%s/%s" % [folder, child]') + every('walked("res://game/")'),
      'added.gd': walk('folder + "/" + child') + every('walked("res://game/")'),
      'listed.gd': listing('where + entry'),
      'named.gd':
        'extends Node\n\nconst GAME: String = "res://game/"\n\n\nfunc _file_of(what: String) -> String:\n' +
        '\tif what == "":\n\t\treturn "res://game/one.gd"\n\treturn GAME + what.to_lower() + ".gd"\n' +
        every('FileAccess.get_file_as_string(_file_of(_given))'),
      'own.gd': `extends Node\n${every('FileAccess.get_file_as_string(get_script().resource_path)')}`,
      'own_base.gd': `extends Node\n${every('FileAccess.get_file_as_string(get_script().resource_path)')}`,
      'own_child.gd': 'extends "res://own_base.gd"\n',
      'named_any.gd':
        'extends Node\n\nconst GAME: String = "res://game/"\n\n\nfunc _file_of(what: String) -> String:\n' +
        '\tif what.begins_with("res://"):\n\t\treturn what\n\treturn GAME + what\n' +
        every('FileAccess.get_file_as_string(_file_of(_given))'),
      'named_either.gd':
        'extends Node\n\nconst GAME: String = "res://game/"\n\n\nfunc _file_of(what: String) -> String:\n' +
        '\treturn GAME + what if what != "" else OS.get_executable_path()\n' +
        every('FileAccess.get_file_as_string(_file_of(_given))'),
      'any_caller.gd': walk('folder.path_join(child)') + every('walked(GAME)', 'walked(_given)'),
      'climbs.gd': walk('folder.path_join("..")') + every('walked(GAME)'),
      'elsewhere.gd': walk('_other.path_join(child)') + every('walked(GAME)'),
      'set_again.gd': walk('folder.path_join(child)', 'folder = _other') + every('walked(GAME)'),
      'whole.gd': walk('folder.path_join(child)') + every('walked("res://")'),
      'only_itself.gd': walk('folder.path_join(child)'),
      'listed_any.gd': listing('entry'),
      'listed_any_caller.gd': listing('where + entry', { call: '_under(_given)' }),
      'listed_handed_on.gd': listing('where + entry', { last: '\tset_meta("found", found)\n' }),
      'listed_other.gd': listing('where + entry', { deeper: 'OS.get_cmdline_args()' }),
      'game/one.gd': 'extends Node\n',
      'game/deep/two.gd': 'extends Node\n',
      'other/three.gd': 'extends Node\n',
    });
    const inputsNow = (): SuiteInputs => new SuiteInputs(new ProjectScripts(project), ['1']);
    const narrow = ['joined', 'formatted', 'added', 'listed', 'named'].map((name) => `res://${name}.gd`);
    assert.ok(
      !inputsNow().inputsOf(['res://own.gd']).includes(EVERY_FILE),
      'a script reading itself reads one file',
    );
    const before = inputsNow();
    const kept = narrow.map((script) => before.inputsOf([script]));
    for (const [index, inputs] of kept.entries()) {
      assert.ok(
        inputs.includes('tree:res://game/') && !inputs.includes(EVERY_FILE),
        `${narrow[index]} reads the folder it walks alone: ${JSON.stringify(inputs)}`,
      );
    }
    const prints = (): string[] => {
      const now = inputsNow();
      return kept.map((inputs) => now.printOf(inputs));
    };
    const first = prints();
    writeFileSync(join(project, 'other', 'three.gd'), 'extends Node2D\n');
    assert.deepEqual(prints(), first, 'a file changed outside the folder leaves each as it was');
    writeFileSync(join(project, 'game', 'deep', 'four.gd'), 'extends Node\n');
    const second = prints();
    writeFileSync(join(project, 'game', 'one.gd'), 'extends Node2D\n');
    const third = prints();
    for (const [index, script] of narrow.entries()) {
      assert.notEqual(second[index], first[index], `${script} sees a file added below the folder`);
      assert.notEqual(third[index], second[index], `${script} sees a file changed in the folder`);
    }
    for (const [script, why] of [
      ['any_caller', 'another call passes any path'],
      ['climbs', 'the walk goes up'],
      ['elsewhere', 'the walk goes on in another folder'],
      ['set_again', 'the folder is set again'],
      ['whole', 'the walk starts at the project'],
      ['only_itself', 'nothing else calls it'],
      ['own_base', 'it reads whichever script extends it'],
      ['named_any', 'the helper hands back what it was given'],
      ['named_either', 'the helper has another answer'],
      ['listed_any', 'the list holds bare names'],
      ['listed_any_caller', 'the list is of any folder'],
      ['listed_handed_on', 'the list is handed on'],
      ['listed_other', 'the list takes another list'],
    ] as const) {
      assert.ok(
        inputsNow()
          .inputsOf([`res://${script}.gd`])
          .includes(EVERY_FILE),
        `${script}: ${why}`,
      );
    }
  } finally {
    sweep(project);
  }
}

export function testAProjectScriptsOwnMethodIsNotAFileRead(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-own-methods-'));
  const func = (head: string, ...body: string[]): string =>
    `\n\n${head}\n${body.map((line) => `\t${line}\n`).join('')}`;
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'own_window.gd': `class_name OwnWindow\nextends RefCounted\n${func('func open(shown: Object, screen: int) -> void:', 'pass')}`,
      'own_class.gd': `class_name OwnClass\nextends RefCounted\n${func('static func open(world: Object) -> bool:', 'return true')}`,
      'typed.gd':
        'class_name Typed\nextends Node\n\nvar held: OwnWindow\n' +
        func('func through_variable() -> void:', 'held.open(self, 1)', 'OwnClass.open(self)'),
      'parameter.gd':
        'class_name Parameter\nextends Node\n' +
        func('func through_parameter(given: OwnWindow, name: String) -> void:', 'given.open(name, 1)'),
      'looped.gd':
        'class_name Looped\nextends Node\n' +
        func(
          'func through_loop(name: String) -> void:',
          'for each: OwnWindow in []:',
          '\teach.open(name, 2)',
        ),
      'engine.gd':
        'class_name Engine\nextends Node\n' +
        func(
          'func read_config(path: String) -> void:',
          'var cfg: ConfigFile = ConfigFile.new()',
          'cfg.load(path)',
        ),
      'valued.gd':
        'class_name Valued\nextends Node\n' +
        func('func read_text(path: String) -> void:', 'var text: String = ""', 'text.load(path)'),
      'page.gd': `class_name Page\nextends RefCounted\n${func('func open(first: String = "") -> void:', 'pass')}`,
      'bare_page.gd': 'class_name BarePage\nextends RefCounted\n',
      'shell.gd':
        'class_name Shell\nextends Node\n\nvar settings: Page = null\nvar bare: BarePage = null\nvar loose = null\n',
      'chained.gd':
        'class_name Chained\nextends Node\n' +
        func('func through_member(main: Shell, name: String) -> void:', 'main.settings.open(name)'),
      'lambda.gd':
        'class_name Lambda\nextends Node\n' +
        func(
          'static func wire(main: Shell, acts: Array) -> void:',
          'acts.append(func(over: Node) -> void: main.settings.open("", over))',
        ) +
        func('static func elsewhere(main: Node) -> void:', 'pass'),
      'returned.gd':
        'class_name Returned\nextends Node\n' +
        func('func shell(_at: int = maxi(1, 2)) -> Shell:', 'return null') +
        func('func page() -> Page:', 'return null') +
        func('func through_returned(name: String) -> void:', 'page().open(name)') +
        func('func through_both(name: String) -> void:', 'shell(maxi(1, 2)).settings.open(name)'),
      'elsewhere.gd':
        'class_name Elsewhere\nextends Node\n' +
        func('func other() -> void:', 'var held: Node = null', 'held.queue_free()') +
        func('func through_local(name: String) -> void:', 'var held: Page = null', 'held.open(name)'),
      'inner.gd':
        'class_name Inner\nextends Node\n' +
        func('func through_inner(lie: Lie, name: String) -> void:', 'lie.open(name)') +
        '\n\nclass Lie:\n\tfunc open(_spot: String) -> void:\n\t\tpass\n',
      'bare_returned.gd':
        'class_name BareReturned\nextends Node\n' +
        func('func page() -> BarePage:', 'return null') +
        func('func through_returned(name: String) -> void:', 'page().open(name)'),
      'loose_returned.gd':
        'class_name LooseReturned\nextends Node\n' +
        func('func page():', 'return null') +
        func('func through_returned(name: String) -> void:', 'page().open(name)'),
      'bare_local.gd':
        'class_name BareLocal\nextends Node\n' +
        func('func other() -> void:', 'var held: Page = null', 'held.open("")') +
        func('func through_local(name: String) -> void:', 'var held: ConfigFile = null', 'held.load(name)'),
      'bare_inner.gd':
        'class_name BareInner\nextends Node\n' +
        func('func through_inner(lie: Lie, name: String) -> void:', 'lie.load(name)') +
        '\n\nclass Lie:\n\textends ConfigFile\n',
      'bare_chain.gd':
        'class_name BareChain\nextends Node\n' +
        func('func through_bare(main: Shell, name: String) -> void:', 'main.bare.open(name)'),
      'loose_chain.gd':
        'class_name LooseChain\nextends Node\n' +
        func('func through_loose(main: Shell, name: String) -> void:', 'main.loose.open(name)'),
      'helper.gd': `class_name Helper\nextends RefCounted\n${func('func open(shown: String) -> void:', 'pass')}`,
      'bare_helper.gd': 'class_name BareHelper\nextends RefCounted\n',
      'base.gd': 'class_name Base\nextends Node\n\nvar helper: Helper = null\nvar bare: BareHelper = null\n',
      'sub.gd': `class_name Sub\nextends Base\n${func('func use(name: String) -> void:', 'helper.open(name)')}`,
      'bare_sub.gd': `class_name BareSub\nextends Base\n${func('func use(name: String) -> void:', 'bare.open(name)')}`,
      'mine.gd': 'class_name Mine\nextends ConfigFile\n',
      'inherited.gd':
        'class_name Inherited\nextends Node\n' +
        func('func read_mine(path: String) -> void:', 'var mine: Mine = Mine.new()', 'mine.load(path)'),
      'tests/own_test.gd': `extends GdUnitTestSuite${func('func test_own() -> void:', 'Typed.new()', 'Parameter.new()', 'Looped.new()', 'Chained.new()', 'Lambda.new()', 'Sub.new()', 'Returned.new()', 'Elsewhere.new()', 'Inner.new()')}`,
      'tests/engine_test.gd': `extends GdUnitTestSuite${func('func test_engine() -> void:', 'Engine.new()')}`,
      'tests/member_test.gd': `extends GdUnitTestSuite${func('func test_member() -> void:', 'BareChain.new()', 'LooseChain.new()', 'BareSub.new()')}`,
      'tests/returned_test.gd': `extends GdUnitTestSuite${func('func test_returned() -> void:', 'BareReturned.new()', 'LooseReturned.new()', 'BareLocal.new()', 'BareInner.new()')}`,
      'tests/valued_test.gd': `extends GdUnitTestSuite${func('func test_valued() -> void:', 'Valued.new()')}`,
      'tests/inherited_test.gd': `extends GdUnitTestSuite${func('func test_inherited() -> void:', 'Inherited.new()')}`,
    });
    const inputs = new SuiteInputs(new ProjectScripts(project), ['1']);
    for (const script of [
      'typed',
      'parameter',
      'looped',
      'chained',
      'lambda',
      'sub',
      'returned',
      'elsewhere',
      'inner',
    ]) {
      assert.ok(
        !inputs.inputsOf([`res://${script}.gd`]).includes(EVERY_FILE),
        `${script}.gd calls a method its own class declares, which reads no file`,
      );
    }
    assert.deepEqual(
      inputs.wholeTreeReads(['res://tests/own_test.gd']),
      [],
      'a call to a project class that declares the method is no read of any file',
    );
    assert.ok(!inputs.inputsOf(['res://tests/own_test.gd']).includes(EVERY_FILE));
    assert.deepEqual(
      inputs.wholeTreeReads([
        'res://tests/engine_test.gd',
        'res://tests/inherited_test.gd',
        'res://tests/valued_test.gd',
        'res://tests/member_test.gd',
        'res://tests/returned_test.gd',
      ]),
      [
        { path: 'res://bare_chain.gd', suites: 1, line: 6, argument: 'name' },
        { path: 'res://bare_inner.gd', suites: 1, line: 6, argument: 'name' },
        { path: 'res://bare_local.gd', suites: 1, line: 12, argument: 'name' },
        { path: 'res://bare_returned.gd', suites: 1, line: 10, argument: 'name' },
        { path: 'res://bare_sub.gd', suites: 1, line: 6, argument: 'name' },
        { path: 'res://engine.gd', suites: 1, line: 7, argument: 'path' },
        { path: 'res://inherited.gd', suites: 1, line: 7, argument: 'path' },
        { path: 'res://loose_chain.gd', suites: 1, line: 6, argument: 'name' },
        { path: 'res://loose_returned.gd', suites: 1, line: 10, argument: 'name' },
        { path: 'res://valued.gd', suites: 1, line: 7, argument: 'path' },
      ],
      'an engine receiver, a value type and a project class that only inherits the method keep the read',
    );
    for (const script of [
      'engine',
      'inherited',
      'valued',
      'bare_chain',
      'loose_chain',
      'bare_sub',
      'bare_returned',
      'loose_returned',
      'bare_local',
      'bare_inner',
    ]) {
      assert.ok(inputs.inputsOf([`res://${script}.gd`]).includes(EVERY_FILE));
    }
  } finally {
    sweep(project);
  }
}
