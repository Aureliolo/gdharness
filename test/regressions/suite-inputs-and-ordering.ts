import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { eachScript } from '../../src/class-cache.js';
import { HIDDEN_DESKTOP, windowedDesktop } from '../../src/desktop.js';
import { docCacheCrash, placeEmptyScriptDocs, scriptDocCachePath } from '../../src/doc-cache.js';
import { Refusal } from '../../src/errors.js';
import { DIGESTS_FILE, digestOf, FileDigests } from '../../src/file-digests.js';
import { GameLog } from '../../src/game-log.js';
import { isLibraryCopy } from '../../src/library-copies.js';
import { bytesOf, entriesOf, contentOf as listedContentOf, statOf } from '../../src/listed-reads.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { compiledPrint, compileIsKept, keptCompileOf } from '../../src/suite-compile.js';
import { halfwayOf, PART_MARK, ranOf } from '../../src/suite-halfway.js';
import { EVERY_FILE, EVERY_NAME } from '../../src/suite-input-names.js';
import { FILE_TIME_LAG_MS, SuiteInputs } from '../../src/suite-inputs.js';
import { parseKept, withHalfway } from '../../src/suite-kept.js';
import type { KeptShare } from '../../src/suite-launch.js';
import { testOptionsOf } from '../../src/suite-options.js';
import {
  changedSaid,
  type PassesHeld,
  reachedAlsoSaid,
  recordShare,
  wholeTreeSaid,
  widenedSaid,
} from '../../src/suite-passes.js';
import {
  cheapestFirst,
  type DeclaredSuite,
  dealt,
  type EnginePlan,
  ProjectScripts,
  Shares,
  type Unit,
  windowedEnginesFor,
} from '../../src/suite-plan.js';
import { reachedBySuite } from '../../src/suite-reached.js';
import { walkSeen } from '../../src/suite-walk.js';
import { asArray, asObject, suitesKeptIn } from '../support/json.js';
import { caseLine, readRun } from '../support/regression/console-reports.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export function testASuiteDeclarationCanNameAClassConstant(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-declared-'));
  const suite = (head: string, extendsAs = 'GdUnitTestSuite'): string =>
    `extends ${extendsAs}\n${head}\n\nfunc test_one() -> void:\n\tpass\n`;
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'addons/gdUnit4/src/GdUnitTestSuite.gd': 'class_name GdUnitTestSuite\nextends Node\n',
      'tests/game_fixture.gd':
        'class_name GameFixture\nextends RefCounted\n\nconst NEEDS_WINDOW: bool = true\nconst KEPT := true\n' +
        'const QUIET: bool = false  # this game runs headless\nconst LOOSE: bool = NEEDS_WINDOW\n',
      'tests/main_test.gd': suite(
        'const GDHARNESS_NEEDS_WINDOW: bool = GameFixture.NEEDS_WINDOW\nconst GDHARNESS_TOGETHER := GameFixture.KEPT',
      ),
      'tests/quiet_test.gd': suite('const GDHARNESS_NEEDS_WINDOW: bool = GameFixture.QUIET  # per game'),
      'tests/child_test.gd': suite('', '"res://tests/main_test.gd"'),
      'refused/unknown_test.gd': suite('const GDHARNESS_NEEDS_WINDOW: bool = MissingFixture.NEEDS_WINDOW'),
      'refused/inherits_test.gd': suite('', '"res://refused/unknown_test.gd"'),
      'refused/absent_test.gd': suite('const GDHARNESS_NEEDS_WINDOW: bool = GameFixture.ABSENT'),
      'refused/loose_test.gd': suite('const GDHARNESS_TOGETHER: bool = GameFixture.LOOSE'),
      'refused/expression_test.gd': suite('const GDHARNESS_NEEDS_WINDOW: bool = not false'),
    });
    const scripts = new ProjectScripts(project);
    assert.deepEqual(
      scripts.suitesUnder(['res://tests']).map((one) => [one.path, one.windowed, one.headless, one.together]),
      [
        ['res://tests/child_test.gd', true, false, true],
        ['res://tests/main_test.gd', true, false, true],
        ['res://tests/quiet_test.gd', false, true, false],
      ],
      'a constant of a class is read as its literal, in the suite and through what it extends',
    );
    const refusals: [string, string][] = [
      [
        'res://refused/unknown_test.gd',
        'res://refused/unknown_test.gd declares GDHARNESS_NEEDS_WINDOW as MissingFixture.NEEDS_WINDOW, and no script in the project declares class_name MissingFixture.',
      ],
      [
        'res://refused/inherits_test.gd',
        'res://refused/unknown_test.gd, which res://refused/inherits_test.gd extends, declares GDHARNESS_NEEDS_WINDOW as MissingFixture.NEEDS_WINDOW, and no script in the project declares class_name MissingFixture.',
      ],
      [
        'res://refused/absent_test.gd',
        'res://refused/absent_test.gd declares GDHARNESS_NEEDS_WINDOW as GameFixture.ABSENT, and res://tests/game_fixture.gd declares no ABSENT as true or false.',
      ],
      [
        'res://refused/loose_test.gd',
        'res://refused/loose_test.gd declares GDHARNESS_TOGETHER as GameFixture.LOOSE, and res://tests/game_fixture.gd declares no LOOSE as true or false, but as NEEDS_WINDOW.',
      ],
      [
        'res://refused/expression_test.gd',
        'res://refused/expression_test.gd declares GDHARNESS_NEEDS_WINDOW as not false, which gdharness cannot read before the run. Declare it as true or false, or as <ClassName>.<CONSTANT> naming a constant declared true or false.',
      ],
    ];
    for (const [path, message] of refusals) {
      assert.throws(
        () => scripts.suite(path),
        (error: unknown) => error instanceof Refusal && error.message === message,
        `${path} is refused with: ${message}`,
      );
    }
    assert.throws(
      () => scripts.suitesUnder(['res://refused']),
      Refusal,
      'and a search meeting one is refused',
    );
  } finally {
    sweep(project);
  }
}

export async function testAHiddenEditorStartsOnAnEmptyScriptReference(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('script reference cache regression skipped (Godot not found)');
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-script-docs-'));
  const kept = join(root, 'kept');
  const first = join(root, 'first');
  const second = join(root, 'second');
  try {
    for (const project of [first, second]) {
      writeTree(project, { 'project.godot': 'config_version=5\n' });
    }
    assert.equal(await placeEmptyScriptDocs(godotPath, first, kept), null);
    const placed = scriptDocCachePath(first);
    const made = readdirSync(kept);
    assert.deepEqual(made.length, 1, `one cache made for the engine: ${made.join(', ')}`);
    assert.deepEqual(
      readFileSync(placed),
      readFileSync(join(kept, made[0] ?? '')),
      'and copied into the project',
    );

    writeFileSync(
      join(first, 'read.gd'),
      'extends SceneTree\n\n\nfunc _initialize() -> void:\n' +
        '\tvar cache: Resource = load("res://.godot/editor/editor_script_doc_cache.res")\n' +
        '\tprint("classes=", cache.get_meta("classes", null))\n\tquit()\n',
    );
    const read = spawnSyncHidden(godotPath, ['--headless', '--path', first, '-s', 'res://read.gd'], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    assert.match(
      read.stdout,
      /^classes=\[\]$/m,
      `the engine reads it as an empty reference: ${read.stdout}${read.stderr}`,
    );

    writeFileSync(placed, 'its own');
    assert.equal(await placeEmptyScriptDocs(godotPath, first, kept), null);
    assert.equal(readFileSync(placed, 'utf8'), 'its own', "a project's own cache is left alone");

    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(kept, made[0] ?? ''), old, old);
    assert.equal(await placeEmptyScriptDocs(godotPath, second, kept), null);
    assert.equal(
      statSync(join(kept, made[0] ?? '')).mtimeMs,
      old.getTime(),
      'a second project reuses the cache made for the engine',
    );
    assert.ok(existsSync(scriptDocCachePath(second)), 'and gets it too');

    assert.equal(
      await placeEmptyScriptDocs(join(root, 'no-engine.exe'), second, kept),
      null,
      'a project holding a cache needs no engine',
    );
    rmSync(scriptDocCachePath(second));
    assert.equal(
      await placeEmptyScriptDocs(join(root, 'no-engine.exe'), second, kept),
      `the engine at ${join(root, 'no-engine.exe')} is not there`,
    );
  } finally {
    sweep(root);
  }
}

export async function testAKeptScriptReferenceOfNoBytesIsMadeAgainNotPlaced(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-script-docs-empty-'));
  const kept = join(root, 'kept');
  const project = join(root, 'project');
  const engine = join(root, 'not-an-engine');
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n' });
    writeFileSync(engine, 'x');
    const { size, mtimeMs } = statSync(engine);
    const digest = createHash('sha256')
      .update(`${engine}\0${String(size)}\0${String(mtimeMs)}`)
      .digest('hex')
      .slice(0, 16);
    mkdirSync(kept, { recursive: true });
    writeFileSync(join(kept, `${digest}.res`), '');
    const answer = await placeEmptyScriptDocs(engine, project, kept);
    assert.match(
      answer ?? '',
      /did not save an empty script reference cache/,
      'it is made again, and cannot be',
    );
    assert.equal(
      existsSync(scriptDocCachePath(project)),
      false,
      'and nothing of no bytes reaches the project',
    );
  } finally {
    sweep(root);
  }
}

export function testACrashIsBlamedOnlyOnTheCacheOfTheEnginesOwnVersion(): void {
  const ran = (printed: string) => {
    const log = new GameLog();
    log.append('stdout', printed);
    log.finish();
    return { exitCode: 0xc0000005, exitSignal: null, failure: null, log };
  };
  const mine = join('cache', 'editor_doc_cache-4.7.res');
  const other = join('cache', 'editor_doc_cache-4.3.res');
  const before = new Map([
    [mine, 1],
    [other, 1],
  ]);
  const banner = 'Godot Engine v4.7.2.stable.official.abc - https://godotengine.org\n';
  assert.equal(
    docCacheCrash(
      ran(banner),
      before,
      new Map([
        [mine, 1],
        [other, 2],
      ]),
      'import',
    ),
    null,
    "another version's cache written meanwhile is not this crash's",
  );
  const own = docCacheCrash(
    ran(banner),
    before,
    new Map([
      [mine, 2],
      [other, 2],
    ]),
    'import',
  );
  assert.ok(own?.includes(`cache, ${mine}. `), `the engine's own cache is the one named: ${own}`);
}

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

export function testASuitesInputsAreWhatItsEngineLoaded(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-inputs-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[autoload]\n\nGame="*res://game.gd"\n',
      'game.gd': 'extends Node\n',
      'addons/gdUnit4/src/GdUnitTestSuite.gd':
        'class_name GdUnitTestSuite\nextends Node\nfunc a() -> void:\n\tDirAccess.open("res://")\n',
      'helper.gd': 'class_name Helper\nextends RefCounted\nconst TABLE = preload("res://data/table.tres")\n',
      'data/table.tres':
        '[gd_resource type="Resource" format=3]\n[ext_resource path="res://data/icon.png" type="Texture2D" id="1"]\n',
      'data/icon.png': 'png',
      'data/levels.json': '[1]\n',
      'levels/one.txt': 'one\n',
      'other.gd': 'class_name Other\nextends Node\n',
      'tests/a_test.gd': 'extends GdUnitTestSuite\n\nfunc test_a() -> void:\n\tHelper.new()\n',
      'reader.gd':
        'extends Node\n\nconst LEVELS: String = "res://data/levels.json"\n\n\nfunc read() -> String:\n' +
        '\t# FileAccess.open(somewhere) in a comment reads nothing.\n' +
        '\tFileAccess.open("user://saved.cfg", FileAccess.READ)\n' +
        '\tFileAccess.open(str(self), FileAccess.WRITE)\n\treturn FileAccess.get_file_as_string(LEVELS)\n',
      'lister.gd':
        'extends Node\n\n\nfunc names() -> PackedStringArray:\n\treturn DirAccess.get_files_at("res://levels")\n',
      'computed.gd':
        'extends Node\n\n\nfunc read(name: String) -> String:\n\treturn FileAccess.get_file_as_string(name)\n',
      'checker.gd':
        'extends Node\n\n\nfunc there(folder: String) -> bool:\n' +
        '\treturn FileAccess.file_exists(folder.path_join("art")) or ResourceLoader.exists(folder)\n\n\n' +
        'func names(folder: String) -> PackedStringArray:\n\treturn DirAccess.get_files_at(folder)\n',
      'held.gd':
        'extends Node\n\nconst FOLDER: String = "res://data/"\n\n\nfunc read(type: String) -> String:\n' +
        '\tvar path: String = FOLDER + type + ".json"\n\treturn FileAccess.get_file_as_string(path)\n\n\n' +
        'func named(type: String) -> String:\n\tvar path: String = type\n\treturn path\n',
      'lambda_shadowed.gd':
        'extends Node\n\nconst FOLDER: String = "res://data/"\n\n\nfunc read(type: String, names: Array) -> Array:\n' +
        '\tvar path: String = FOLDER + type\n' +
        '\treturn names.map(func(path: String) -> String: return FileAccess.get_file_as_string(path))\n',
      'match_shadowed.gd':
        'extends Node\n\nconst FOLDER: String = "res://data/"\n\n\nfunc read(type: String, given: Variant) -> String:\n' +
        '\tvar path: String = FOLDER + type\n\tmatch given:\n\t\t[var path]:\n' +
        '\t\t\treturn FileAccess.get_file_as_string(path)\n\treturn path\n',
      'parameter_shadowed.gd':
        'extends Node\n\nconst FOLDER: String = "res://data/"\n\n\nfunc every() -> void:\n\t_bound(FOLDER + "a.json", [])\n\n\n' +
        'func _bound(path: String, given: Variant) -> String:\n\tmatch given:\n\t\t[var path]:\n' +
        '\t\t\treturn FileAccess.get_file_as_string(path)\n\treturn path\n',
      'set_again.gd':
        'extends Node\n\n\nfunc read(type: String) -> String:\n\tvar path: String = "res://data/" + type\n' +
        '\tpath = type\n\treturn FileAccess.get_file_as_string(path)\n',
      'passed.gd':
        'extends Node\n\nconst LEVELS: String = "res://levels"\n\n\nfunc every() -> void:\n' +
        '\tfor file: String in DirAccess.get_files_at(LEVELS):\n\t\t_level("%s/%s" % [LEVELS, file])\n\n\n' +
        'func _level(path: String) -> String:\n\treturn FileAccess.get_file_as_string(path)\n',
      'passed_anything.gd':
        'extends Node\n\n\nfunc other(name: String) -> void:\n\t_any(name)\n\n\n' +
        'func _any(path: String) -> String:\n\treturn FileAccess.get_file_as_string(path)\n',
      'handed.gd':
        'extends Node\n\nconst LEVELS: String = "res://levels/"\n\n\nfunc every() -> Callable:\n' +
        '\t_handed(LEVELS + "one.txt")\n\treturn _handed\n\n\n' +
        'func _handed(path: String) -> String:\n\treturn FileAccess.get_file_as_string(path)\n',
      'by_name.gd':
        'extends Node\n\nconst LEVELS: String = "res://levels/"\n\n\nfunc every() -> void:\n' +
        '\t_by_name(LEVELS + "one.txt")\n\tcall("_by_name", get_meta("anywhere"))\n\n\n' +
        'func _by_name(path: String) -> String:\n\treturn FileAccess.get_file_as_string(path)\n',
      'globalized.gd':
        'extends Node\n\n\nfunc read() -> Image:\n' +
        '\treturn Image.load_from_file(ProjectSettings.globalize_path("res://data/icon.png"))\n',
      'globalized_folder.gd':
        'extends Node\n\n\nfunc folder() -> PackedByteArray:\n' +
        '\treturn FileAccess.get_file_as_bytes(ProjectSettings.globalize_path("res://data/icon.png").get_base_dir())\n',
      'defaulted.gd':
        'extends Node\n\nconst SOUNDS: String = "res://sound/"\n\n\nfunc every() -> void:\n\t_sound()\n\n\n' +
        'func _sound(folder: String = SOUNDS) -> String:\n' +
        '\treturn FileAccess.get_file_as_string(folder.path_join("a.ogg"))\n',
      'paths.gd': 'class_name Paths\nextends Node\n\nconst DATA: String = "res://da" + "ta"\n',
      'joined.gd':
        'extends Paths\n\nconst LEVELS: String = DATA + "/"\n\n\nfunc read(name: String) -> String:\n' +
        '\treturn FileAccess.get_file_as_string(LEVELS.path_join(name))\n',
      'formatted.gd':
        'extends Node\n\n\nfunc read(name: String) -> String:\n' +
        '\treturn FileAccess.get_file_as_string("res://levels/%s.txt" % name)\n',
      'store.gd': 'class_name Store\nextends Node\n\nconst SAVE_ROOT: String = "user://"\n',
      'saves.gd':
        'extends Node\n\nconst SAVES: String = Store.SAVE_ROOT + "saves"\n\n\nfunc read(name: String) -> String:\n' +
        '\treturn FileAccess.get_file_as_string(SAVES.path_join(name))\n',
      'maybe.gd':
        'extends Node\n\n\nfunc there() -> bool:\n\treturn ResourceLoader.exists("res://data/maybe.tres")\n',
      'by_uid.gd': 'extends Node\n\nconst SCENE = preload("uid://b1234")\n',
      'tests/b_test.gd': 'extends GdUnitTestSuite\n\nfunc test_b(name: String) -> void:\n\tload(name)\n',
      'sounds.gd': 'class_name Sounds\nextends Node\n\nconst ROOT: String = "res://sound/"\n',
      'sound/a.ogg': 'ogg',
      'sound/player.gd': 'extends Node\n\n\nfunc play(path: String) -> void:\n\tload(path)\n',
      'tests/c_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_c(take: String) -> void:\n\tload(Sounds.ROOT + take + ".ogg")\n',
      'tests/d_test.gd':
        'extends GdUnitTestSuite\n\nfunc test_d() -> void:\n\tload("res://data/table.tres")\n',
      '.godot/extension_list.cfg': 'res://ext/native.gdextension\n',
      'ext/native.gdextension': '[configuration]\nentry_symbol = "init"\n',
    });
    const readAtStart = (path: string): boolean =>
      ['res://project', 'res://ext', 'res://override', 'res://.godot'].some((start) =>
        path.startsWith(start),
      );
    const inputsOf = (reached: readonly string[]): string[] =>
      new SuiteInputs(new ProjectScripts(project), ['1']).inputsOf(reached);
    const printOf = (reached: readonly string[], always: readonly string[] = ['1']): string => {
      const inputs = new SuiteInputs(new ProjectScripts(project), always);
      return inputs.printOf(inputs.inputsOf(reached));
    };
    const suite = [
      'res://game.gd',
      'res://tests/a_test.gd',
      'user://saved.cfg',
      'res://.godot/imported/x.ctex',
      'res://addons/gdUnit4/src/GdUnitTestSuite.gd',
    ];
    assert.deepEqual(
      inputsOf(suite),
      [
        'res://.godot/extension_list.cfg',
        'res://addons/gdUnit4/',
        'res://addons/gdUnit4/src/GdUnitTestSuite.gd',
        'res://data/icon.png',
        'res://data/table.tres',
        'res://ext/native.gdextension',
        'res://game.gd',
        'res://helper.gd',
        'res://override.cfg',
        'res://project.godot',
        'res://tests/a_test.gd',
      ],
      'the class it names, what that preloads and what that names, its addon whole, the project, its overrides, its extensions and their list, and nothing outside the project files',
    );
    assert.deepEqual(
      inputsOf(['res://reader.gd']).filter((path) => path.startsWith('res://data') || path === EVERY_FILE),
      ['res://data/levels.json'],
      'a file read by a constant path, and no user:// file, written file or comment',
    );
    assert.ok(inputsOf(['res://lister.gd']).includes('res://levels'), 'a folder listed by a literal path');
    assert.deepEqual(inputsOf(['res://computed.gd']), [EVERY_FILE], 'a file read by a computed path');
    assert.deepEqual(inputsOf(['res://by_uid.gd']), [EVERY_FILE], 'and a preload by uid');
    assert.deepEqual(
      inputsOf(['res://checker.gd']).filter((path) => !readAtStart(path)),
      [EVERY_NAME, 'res://checker.gd'],
      'a check or listing by a computed path, as the names alone',
    );
    assert.deepEqual(
      inputsOf(['res://joined.gd']).filter((path) => !readAtStart(path)),
      ['res://joined.gd', 'res://paths.gd', 'tree:res://data/'],
      'a path joined onto an inherited constant built from literals, read as that folder whole',
    );
    assert.ok(
      inputsOf(['res://formatted.gd']).includes('tree:res://levels/'),
      'and a path formatted into a literal, as the folder it begins in',
    );
    const own = (script: string): string[] => inputsOf([script]).filter((path) => !readAtStart(path));
    assert.deepEqual(
      own('res://held.gd'),
      ['res://held.gd', 'tree:res://data/'],
      'a path held in a local set once from a constant folder, read as that folder',
    );
    assert.deepEqual(own('res://set_again.gd'), [EVERY_FILE], 'and not one set again');
    assert.deepEqual(own('res://lambda_shadowed.gd'), [EVERY_FILE], 'nor one a lambda takes as its own');
    assert.deepEqual(own('res://match_shadowed.gd'), [EVERY_FILE], 'nor one a match binds again');
    assert.deepEqual(
      own('res://parameter_shadowed.gd'),
      [EVERY_FILE],
      "nor a parameter's name a match binds",
    );
    assert.deepEqual(
      own('res://passed.gd'),
      ['res://levels', 'res://passed.gd', 'tree:res://levels/'],
      'a parameter every call fills with a path formatted onto a constant folder',
    );
    assert.deepEqual(own('res://passed_anything.gd'), [EVERY_FILE], 'and not one filled from anywhere');
    assert.deepEqual(own('res://handed.gd'), [EVERY_FILE], 'nor one of a function handed on as a value');
    assert.deepEqual(own('res://by_name.gd'), [EVERY_FILE], 'or called by its name');
    assert.deepEqual(
      own('res://globalized.gd'),
      ['res://data/icon.png', 'res://globalized.gd'],
      'a path handed to the system as the file it names',
    );
    assert.deepEqual(own('res://globalized_folder.gd'), [EVERY_FILE], 'and not one made into another');
    assert.deepEqual(
      own('res://defaulted.gd'),
      ['res://defaulted.gd', 'tree:res://sound/'],
      'a parameter left to its default',
    );
    assert.deepEqual(
      inputsOf(['res://saves.gd']).filter((path) => !readAtStart(path)),
      ['res://saves.gd', 'res://store.gd'],
      "no file for a path joined onto another class's user:// constant",
    );
    assert.ok(
      inputsOf(['res://maybe.gd']).includes('res://data/maybe.tres'),
      'a resource asked about by path',
    );

    const first = printOf(suite);
    assert.equal(printOf(suite), first, 'the same files, the same print');
    const moves = (reached: readonly string[], path: string, content: string): boolean => {
      const before = printOf(reached);
      writeFileSync(join(project, path), content);
      return printOf(reached) !== before;
    };
    assert.equal(moves(['res://reader.gd'], 'data/levels.json', '[2]\n'), true, 'the file it reads');
    assert.equal(
      moves(['res://lister.gd'], 'levels/one.txt', 'uno\n'),
      false,
      'a listed file it does not read',
    );
    assert.equal(
      moves(['res://lister.gd'], 'levels/two.txt', 'two\n'),
      true,
      'a file added to a folder it lists',
    );
    assert.equal(
      moves(['res://computed.gd'], 'other.gd', 'class_name Other\nextends Node3D\n'),
      true,
      'any file, for a computed read',
    );
    assert.equal(
      moves(['res://checker.gd'], 'other.gd', 'class_name Other\nextends Control\n'),
      false,
      "no file's content, for a computed check",
    );
    assert.equal(moves(['res://checker.gd'], 'levels/three.txt', 'three\n'), true, 'a file added anywhere');
    const beforeFolder = printOf(['res://checker.gd']);
    mkdirSync(join(project, 'art'));
    assert.notEqual(printOf(['res://checker.gd']), beforeFolder, 'and a folder');
    const named = inputsOf(['res://checker.gd']);
    const later = Date.now() + 60_000;
    const changedSince = (): boolean =>
      new SuiteInputs(new ProjectScripts(project), ['1']).modifiedAfter(named, later);
    assert.equal(changedSince(), false, 'no name changed since');
    utimesSync(join(project, 'art'), new Date(later + 5000), new Date(later + 5000));
    assert.equal(changedSince(), true, 'a folder whose entries changed since');
    assert.equal(
      moves(['res://joined.gd'], 'data/levels.json', '[3]\n'),
      true,
      'a file in the folder joined onto',
    );
    assert.equal(moves(['res://joined.gd'], 'levels/one.txt', 'eins\n'), false, 'and not one outside it');
    assert.equal(
      moves(['res://formatted.gd'], 'levels/one.txt', 'une\n'),
      true,
      'a file in the folder formatted into',
    );
    assert.equal(
      moves(['res://maybe.gd'], 'data/maybe.tres', '[gd_resource type="Resource" format=3]\n'),
      true,
      'the resource it asked about appearing',
    );
    const changes = (path: string, content: string): boolean => moves(suite, path, content);
    assert.equal(
      changes('other.gd', 'class_name Other\nextends Node2D\n'),
      false,
      'a script it never reaches',
    );
    assert.equal(
      changes(
        'helper.gd',
        'class_name Helper\nextends RefCounted\nconst TABLE = preload("res://data/table.tres")\nvar x := 1\n',
      ),
      true,
      'a class it names',
    );
    assert.equal(changes('data/icon.png', 'png2'), true, 'what a resource it preloads names');
    assert.equal(changes('game.gd', 'extends Node2D\n'), true, 'an autoload its engine loaded');
    assert.equal(
      changes('ext/native.gdextension', '[configuration]\nentry_symbol = "begin"\n'),
      true,
      'an extension the engine loads into every run',
    );
    assert.equal(
      changes('addons/gdUnit4/plugin.cfg', '[plugin]\nversion="6.1"\n'),
      true,
      'its addon, read whole',
    );
    assert.equal(
      changes('project.godot', 'config_version=5\n\n[autoload]\n\nGame="*res://game.gd"\n; edited\n'),
      true,
      'the project',
    );
    assert.notEqual(printOf(suite, ['2']), printOf(suite, ['1']), 'what every suite depends on');

    const scripts = new ProjectScripts(project);
    const inputs = new SuiteInputs(scripts, ['1']);
    const kept = inputs.inputsOf(suite);
    const aged = new Date(Date.now() - 60_000);
    utimesSync(join(project, 'data', 'icon.png'), aged, aged);
    utimesSync(join(project, 'helper.gd'), aged, aged);
    const settled = Date.now() + FILE_TIME_LAG_MS + 25;
    while (Date.now() < settled) {
      // busy wait
    }
    const began = Date.now();
    assert.equal(new SuiteInputs(scripts, ['1']).modifiedAfter(kept, began), false, 'nothing since');
    utimesSync(join(project, 'data', 'icon.png'), new Date(began + 5000), new Date(began + 5000));
    assert.equal(new SuiteInputs(scripts, ['1']).modifiedAfter(kept, began), true, 'one input since');

    const record = join(project, 'reached.jsonl');
    writeFileSync(
      record,
      [
        { autoloads: true, reached: ['res://game.gd'] },
        { began: 'res://tests/a_test.gd', resident: ['res://game.gd'], reached: ['res://tests/a_test.gd'] },
        { suite: 'res://tests/a_test.gd', reached: ['res://levels/one.txt'] },
        {
          began: 'res://tests/b_test.gd',
          resident: ['res://game.gd', 'res://helper.gd', 'res://tests/a_test.gd'],
          reached: ['res://between.gd'],
        },
        { suite: 'res://tests/b_test.gd', reached: ['res://data/levels.json'] },
        { suite: 'res://tests/never_began_test.gd', reached: [] },
      ]
        .map((line) => `${JSON.stringify(line)}\n`)
        .join(''),
    );
    const recorded = reachedBySuite(record);
    assert.deepEqual(Object.fromEntries(recorded), {
      'res://tests/a_test.gd': {
        autoloads: ['res://game.gd'],
        during: ['res://levels/one.txt'],
        resident: ['res://game.gd'],
      },
      'res://tests/b_test.gd': {
        autoloads: ['res://game.gd'],
        during: ['res://data/levels.json'],
        resident: ['res://game.gd', 'res://helper.gd'],
      },
    });
    const ofB = new SuiteInputs(scripts, ['1']).inputsOfSuite(
      'res://tests/b_test.gd',
      recorded.get('res://tests/b_test.gd') ?? { autoloads: [], during: [], resident: [] },
      new Set(),
    );
    assert.ok(ofB.includes('res://helper.gd'), `what the cache held as it began: ${ofB.join(', ')}`);
    assert.ok(ofB.includes('res://data/levels.json'), `what it loaded: ${ofB.join(', ')}`);
    assert.ok(
      !ofB.includes('res://levels/one.txt'),
      `not what the suite before it loaded: ${ofB.join(', ')}`,
    );
    assert.ok(!ofB.includes('res://between.gd'), `nor what was loaded between them: ${ofB.join(', ')}`);

    const held = (suitePath: string, resident: readonly string[]): string[] =>
      new SuiteInputs(scripts, ['1']).inputsOfSuite(
        suitePath,
        { autoloads: [], during: [], resident },
        new Set(),
      );
    const ofC = held('res://tests/c_test.gd', ['res://sound/a.ogg', 'res://helper.gd']);
    assert.ok(ofC.includes('res://sound/a.ogg'), `what the cache held under the start: ${ofC.join(', ')}`);
    assert.ok(!ofC.includes('res://helper.gd'), `and nothing else it held: ${ofC.join(', ')}`);
    const ofPlayer = held('res://tests/c_test.gd', [
      'res://sound/a.ogg',
      'res://sound/player.gd',
      'res://helper.gd',
    ]);
    assert.ok(
      ofPlayer.includes('res://helper.gd'),
      `everything held, once a held script loads by a path naming nothing: ${ofPlayer.join(', ')}`,
    );
    const ofD = held('res://tests/d_test.gd', ['res://helper.gd']);
    assert.ok(
      ofD.includes('res://data/table.tres') && ofD.includes('res://data/icon.png'),
      `what a load by a path it names gives, followed: ${ofD.join(', ')}`,
    );
    assert.ok(!ofD.includes('res://helper.gd'), `and nothing the cache held: ${ofD.join(', ')}`);
    assert.deepEqual(
      reachedBySuite(join(project, 'never-written.jsonl')).size,
      0,
      'an engine that never started',
    );
    const torn = join(project, 'torn.jsonl');
    writeFileSync(
      torn,
      `${readFileSync(record, 'utf8')}{"began":"res://tests/c_test.gd","resident":["res://ga`,
    );
    assert.deepEqual(
      Object.fromEntries(reachedBySuite(torn)),
      Object.fromEntries(recorded),
      'a torn last line',
    );
  } finally {
    sweep(project);
  }
}

export function testAComputedLoadIsNotTiedToTheOtherSuitesTheEngineHolds(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-resident-'));
  try {
    const read =
      'extends Node\n\n\nfunc read(path: String) -> void:\n\tFileAccess.open(path, FileAccess.READ)\n';
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'loader.gd':
        'extends Node\n\n\nfunc get_it(prefix: String, name: String) -> void:\n\tload(prefix + name)\n',
      'tests/a_test.gd':
        'extends GdUnitTestSuite\n\nconst LOADER = preload("res://loader.gd")\n\nfunc test_a() -> void:\n\tpass\n',
      'tests/b_test.gd': `extends GdUnitTestSuite\n\nfunc test_b(path: String) -> void:\n\tFileAccess.open(path, FileAccess.READ)\n`,
      'reader.gd': read,
    });
    const inputsOfA = (resident: string, suites: readonly string[]): string[] =>
      new SuiteInputs(new ProjectScripts(project), ['1']).inputsOfSuite(
        'res://tests/a_test.gd',
        { autoloads: [], during: [], resident: [resident] },
        new Set(suites),
      );
    const suites = ['res://tests/a_test.gd', 'res://tests/b_test.gd'];
    assert.ok(
      !inputsOfA('res://tests/b_test.gd', suites).includes(EVERY_FILE),
      'a suite the engine holds is not reached by a computed load',
    );
    assert.ok(
      inputsOfA('res://tests/b_test.gd', []).includes(EVERY_FILE),
      'and it was, with no suites named',
    );
    assert.ok(
      inputsOfA('res://reader.gd', suites).includes(EVERY_FILE),
      'a script that is not a suite still is',
    );
  } finally {
    sweep(project);
  }
}

export function testASuiteDependsOnEveryFileItsScriptsAndResourcesNameInAnySpelling(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-named-'));
  try {
    const script = (body: string): string => `extends Node\n${body}\n`;
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'paths.gd': 'class_name Paths\nextends RefCounted\nconst TABLE = "res://data/t.tres"\n',
      'data/t.tres': '[gd_resource type="Resource" format=3]\n',
      'data/inner.tres': '[gd_resource type="Resource" format=3]\n',
      's_dotted.gd': script('const T = preload(Paths.TABLE)'),
      's_sum.gd': script('const T = preload("res://data/" + "t.tres")'),
      's_local.gd': script('const P = "res://data/t.tres"\nconst T = preload(P)'),
      's_literal.gd': script('const T = preload("res://data/t.tres")'),
      's_function.gd': script('func f() -> void:\n\tload("res://data/t.tres")'),
      's_chain.gd': script('const T = preload("res://chain.tres")'),
      'chain.tres': '[ext_resource type="Resource" path="res://data/t.tres" id="1"]\n',
      's_space.gd': script('const T = preload("res://scene.tscn")'),
      'scene.tscn': '[ext_resource type="Texture2D" path="res://my art/icon.png" id="1"]\n',
      'my art/icon.png': 'a',
      's_shader.gd': script('const T = preload("res://shaders/main.gdshader")'),
      'shaders/main.gdshader': 'shader_type canvas_item;\n#include "res://shaders/inc.gdshaderinc"\n',
      'shaders/inc.gdshaderinc': 'const float A = 1.0;\n',
      's_res.gd': script('const T = preload("res://pack.res")'),
      'pack.res': 'RSRC\0\0res://data/inner.tres\0\0',
      's_import.gd': script('const T = preload("res://model.glb")'),
      'model.glb': 'glb',
      'model.glb.import': '[params]\nmaterials/use_external/path="res://mats/m.tres"\n',
      'mats/m.tres': '[gd_resource type="Material" format=3]\n',
      's_inner.gd': script('class Inner extends "res://base.gd":\n\tpass'),
      'base.gd': 'extends RefCounted\n',
      's_lower.gd': script('func f() -> void:\n\thelper_thing.new()'),
      'helper_thing.gd': 'class_name helper_thing\nextends RefCounted\n',
      's_xml.gd': script('func f() -> void:\n\tvar parser := XMLParser.new()\n\tparser.open("res://x.xml")'),
      'x.xml': '<a/>',
      's_nothing.gd': script('func f() -> int:\n\treturn 1'),
    });
    const printOf = (reached: string): string => {
      const inputs = new SuiteInputs(new ProjectScripts(project), ['1']);
      return inputs.printOf(inputs.inputsOf([reached]));
    };
    const moves = (reached: string, file: string, content: string): boolean => {
      const before = printOf(reached);
      writeTree(project, { [file]: content });
      return printOf(reached) !== before;
    };
    const rules: [string, string, string, string][] = [
      ['s_literal', 'data/t.tres', '1', 'a literal preload'],
      ['s_local', 'data/t.tres', '2', 'a preload of a constant of the same script'],
      ['s_dotted', 'data/t.tres', '3', 'a preload of a constant of another script'],
      ['s_sum', 'data/t.tres', '4', 'a preload of a sum of strings'],
      ['s_function', 'data/t.tres', '5', 'a load in a function'],
      ['s_chain', 'data/t.tres', '6', 'a resource that names another resource'],
      ['s_space', 'my art/icon.png', '7', 'a path with a space in a scene'],
      ['s_shader', 'shaders/inc.gdshaderinc', '8', 'an included shader'],
      ['s_res', 'data/inner.tres', '9', 'a path in a binary resource'],
      ['s_import', 'mats/m.tres', '10', "an import's external material"],
      ['s_inner', 'base.gd', '11', 'a base given to an inner class'],
      ['s_lower', 'helper_thing.gd', '12', 'a class declared in lower case'],
      ['s_xml', 'x.xml', '13', 'a file opened by a parser'],
    ];
    assert.deepEqual(
      rules
        .filter(([suite, file, edit]) => !moves(`res://${suite}.gd`, file, `${edit}\n`))
        .map(([, file, , how]) => `${how}: ${file} is not an input`),
      [],
      'every file a script or resource names moves the print of a suite reaching it',
    );
    assert.equal(
      moves('res://s_nothing.gd', 'data/t.tres', 'other\n'),
      false,
      'and a script naming no file does not depend on one',
    );
    for (const settings of ['override.cfg', '.godot/extension_list.cfg']) {
      assert.equal(
        moves('res://s_nothing.gd', settings, '[x]\n'),
        true,
        `${settings} read at start is an input`,
      );
    }
    const base = join(project, 'case_probe');
    writeTree(project, { 'case_probe/low.gd': script('const T = preload("res://data/t.tres")') });
    if (existsSync(join(base, 'LOW.gd'))) {
      assert.equal(
        moves('res://case_probe/LOW.gd', 'data/t.tres', 'cased\n'),
        true,
        'a script named in another letter case still names what it preloads',
      );
    }
  } finally {
    sweep(project);
  }
}

export function testAComputedReadFollowsLinksAndSkipsWhatTheEngineIgnores(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-ignored-'));
  const elsewhere = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-linked-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'raw/.gdignore': '',
      'raw/a.json': '1\n',
      'fake/f.json': '1\n',
      'fake/project.godot/x.txt': '1\n',
      'demo/project.godot': 'config_version=5\n',
      'demo/d.json': '1\n',
    });
    writeTree(elsewhere, { 'shared.json': '1\n' });
    symlinkSync(elsewhere, join(project, 'linked'), 'junction');
    symlinkSync(project, join(elsewhere, 'back'), 'junction');
    const print = (): string => new SuiteInputs(new ProjectScripts(project), ['1']).printOf([EVERY_FILE]);
    const before = print();
    writeFileSync(join(elsewhere, 'shared.json'), 'changed\n');
    const linked = print();
    assert.notEqual(linked, before, 'a file in a folder a link leads to is read by a computed path');
    writeFileSync(join(project, 'raw', 'a.json'), 'changed\n');
    assert.equal(print(), linked, 'and a file in a folder holding a .gdignore is not');
    const names: string[] = [];
    walkSeen(project, new FileDigests(project), (under) => names.push(under));
    assert.deepEqual(
      names,
      ['fake/f.json', 'fake/project.godot/x.txt', 'linked/shared.json', 'project.godot'],
      'a link back up the tree is not walked again, a folder named project.godot is no project and a nested project holds nothing',
    );
    const listing = (): string => new SuiteInputs(new ProjectScripts(project), ['1']).printOf([EVERY_NAME]);
    const listed = listing();
    writeFileSync(join(project, 'demo', 'e.json'), '1\n');
    assert.equal(listing(), listed, 'a file in a nested project is no name a listing sees');
    rmSync(join(project, 'demo'), { recursive: true });
    assert.notEqual(listing(), listed, 'while the nested project is itself named');
    assert.deepEqual(
      reachedAlsoSaid([join(project, 'raw')]),
      ['.gdignore\n\na.json\nchanged\n'],
      'a folder named with --reach-also is read whole, .gdignore or not',
    );
  } finally {
    sweep(project, elsewhere);
  }
}

export async function testAFileHeldShutReadsAsChangedNow(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log('held-file regression skipped: only Windows holds a file shut against readers');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-'));
  const held = join(project, 'saves', 'slot.tmp');
  const exporting = join(project, 'export', 'game.pck.tmp');
  writeTree(project, {
    'project.godot': 'config_version=5\n',
    'saves/slot.tmp': 'partial',
    'export/.gdignore': '',
    'export/game.pck.tmp': 'partial',
  });
  const holding = `$a = [System.IO.File]::Open('${held}', 'Open', 'ReadWrite', 'None'); $b = [System.IO.File]::Open('${exporting}', 'Open', 'ReadWrite', 'None'); [Console]::Out.WriteLine('held'); Start-Sleep -Seconds 60`;
  const holder = spawnHidden(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(holding, 'utf16le').toString('base64')],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  try {
    await new Promise<void>((settle, fail) => {
      holder.stdout.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('held')) {
          settle();
        }
      });
      holder.once('exit', () => {
        fail(new Error('the holder ended before it held the file'));
      });
    });
    assert.throws(() => readFileSync(held), /EBUSY/, 'the file is held shut');
    const began = Date.now();
    const walked: [string, string, number][] = [];
    walkSeen(project, new FileDigests(project), (under, digest, modified) => {
      walked.push([under, digest, modified]);
    });
    assert.deepEqual(
      walked.map(([under, digest]) => [under, digest]),
      [
        ['project.godot', digestOf('config_version=5\n')],
        ['saves/slot.tmp', 'unopened'],
      ],
      'the walk passes the held file with no content it could read, and leaves the export alone',
    );
    const slot = walked[1]?.[2] ?? 0;
    assert.ok(slot >= began, `as modified now: ${String(slot)} against ${String(began)}`);
    const inputs = new SuiteInputs(new ProjectScripts(project), ['1']);
    assert.equal(inputs.modifiedAfter([EVERY_FILE], began - 1), true, 'a computed read counts it as changed');
    assert.equal(
      inputs.modifiedAfter(['res://saves/slot.tmp'], began - 1),
      true,
      'and so does a read naming it',
    );
    const [named] = reachedAlsoSaid([held]);
    assert.match(named ?? '', /^unopened at \d+$/, 'and so does --reach-also');
  } finally {
    holder.kill();
    await new Promise((settle) => {
      if (holder.exitCode !== null) {
        settle(null);
      } else {
        holder.once('exit', settle);
      }
    });
    sweep(project);
  }
}

export function testAnInputChangedDuringARunIsSeenWhateverItsTimeStamp(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-during-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      's.gd': 'extends Node\nconst T = preload("res://t.tres")\nconst U = preload("res://u.tres")\n',
      't.tres': 'one\n',
      'u.tres': 'two\n',
    });
    const longAgo = new Date(Date.now() - 86_400_000);
    for (const name of ['project.godot', 's.gd', 't.tres', 'u.tres']) {
      utimesSync(join(project, name), longAgo, longAgo);
    }
    const inputs = (): SuiteInputs => new SuiteInputs(new ProjectScripts(project), ['1']);
    const named = inputs().inputsOf(['res://s.gd']);
    const settled = (): number => {
      const at = Date.now() + FILE_TIME_LAG_MS + 25;
      while (Date.now() < at) {
        // busy wait
      }
      return Date.now();
    };
    const since = settled();
    assert.equal(inputs().modifiedAfter(named, since), false, 'nothing is changed since');
    writeFileSync(join(project, 't.tres'), 'new!\n');
    utimesSync(join(project, 't.tres'), longAgo, longAgo);
    assert.equal(
      inputs().modifiedAfter(named, since),
      true,
      'a file replaced with the old modification time is changed',
    );
    const after = settled();
    rmSync(join(project, 'u.tres'));
    const tick = new Date(after - 16);
    utimesSync(project, tick, tick);
    assert.equal(
      inputs().modifiedAfter(named, after),
      true,
      'and a file deleted is, its folder stamped a tick early',
    );
  } finally {
    sweep(project);
  }
}

export function testAFileGoneBetweenTheListingAndTheReadIsPassedOver(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gone-'));
  const tree = { 'a.gd': 'a', 'b.gd': 'b', 'c.gd': 'c', 'd/e.gd': 'e' };
  const takeTheRest = (kept: string): void => {
    for (const name of ['a.gd', 'b.gd', 'c.gd', 'd'].filter((one) => one !== kept)) {
      rmSync(join(project, name), { recursive: true });
    }
  };
  try {
    writeTree(project, tree);
    const walked: string[] = [];
    walkSeen(project, new FileDigests(project), (under, digest) => {
      if (walked.length === 0) {
        takeTheRest(under);
      }
      walked.push(`${under}=${digest}`);
    });
    assert.deepEqual(walked, [`a.gd=${digestOf('a')}`], 'the walk a suite print reads');

    writeTree(project, tree);
    const scripts: string[] = [];
    eachScript(project, (script, source) => {
      if (scripts.length === 0) {
        takeTheRest(script.slice('res://'.length));
      }
      scripts.push(`${script}=${source}`);
    });
    assert.equal(scripts.length, 1, `the walk over every script: ${JSON.stringify(scripts)}`);

    assert.equal(statOf(join(project, 'gone.gd')), undefined);
    assert.equal(bytesOf(join(project, 'gone.gd')), null);
    assert.equal(listedContentOf(join(project, 'gone.gd')), null);
    assert.deepEqual(entriesOf(join(project, 'gone')), []);
    const unreadable = join(project, 'a\0.gd');
    assert.throws(() => entriesOf(unreadable), { code: 'ERR_INVALID_ARG_VALUE' });
    assert.throws(() => bytesOf(unreadable), { code: 'ERR_INVALID_ARG_VALUE' });

    const copies = ['~lib.dll', '~LIB.DLL', '~lib_0.pdb', '~lib_12.pdb', '~lib.dll.aside-40-1700000000000'];
    const kept = ['lib.dll', '~notes.txt', '~lib_x.pdb', '~lib.pdb', '~other.dll', 'lib_0.pdb'];
    assert.deepEqual(
      [...copies, ...kept].filter((name) => isLibraryCopy(name, ['lib.dll', 'notes.txt'])),
      copies,
    );

    writeTree(project, { 'project.godot': 'config_version=5\n', 'bin/lib.dll': 'dll', 'bin/notes.txt': 'n' });
    const print = (): string => new SuiteInputs(new ProjectScripts(project), ['1']).printOf([EVERY_FILE]);
    const before = print();
    writeTree(project, { 'bin/~lib.dll': 'dll', 'bin/~lib_0.pdb': 'pdb' });
    assert.equal(print(), before, "an engine's copies of a library are no input");
    writeTree(project, { 'bin/~notes.txt': 'n' });
    assert.notEqual(print(), before, 'a file of the project whose name starts with ~ is one');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testWindowedSuitesAreDealtOverWindowedEngines(): void {
  const unit = (name: string, windowed: boolean): Unit => ({
    suite: `res://tests/${name}_test.gd`,
    cases: ['test_one'],
    cost: 100,
    timed: true,
    windowed,
    accessible: false,
    headless: !windowed,
  });
  const windowed = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => unit(name, true));
  const all = [...windowed, unit('h1', false), unit('h2', false)];
  const declaredOf = (units: readonly Unit[]): Map<string, readonly string[]> =>
    new Map(units.map((one) => [one.suite, one.cases]));
  const windowedPlans = (plans: readonly EnginePlan[]): EnginePlan[] => plans.filter((plan) => plan.windowed);

  const many = windowedPlans(dealt(all, declaredOf(all), 3, Number.POSITIVE_INFINITY));
  assert.deepEqual(
    many.map((plan) => plan.lane),
    [0, 1, 2],
    'six windowed suites and three engines make three windowed engines, each in a lane of its own',
  );
  assert.deepEqual(
    many.flatMap((plan) => plan.suites.map((suite) => suite.path)).toSorted(),
    windowed.map((one) => one.suite).toSorted(),
    'and between them they hold every windowed suite once',
  );
  assert.deepEqual(
    many.map((plan) => plan.suites.length),
    [2, 2, 2],
    'dealt evenly',
  );
  assert.equal(
    windowedPlans(dealt(all, declaredOf(all), 1, Number.POSITIVE_INFINITY)).length,
    1,
    'a run of one engine keeps the windowed suites in one',
  );
  assert.equal(
    windowedPlans(dealt(all, declaredOf(all), 3)).length,
    1,
    'a platform allowing one windowed engine keeps them in one',
  );
  assert.equal(windowedEnginesFor('linux'), 1, 'Linux has one display for every window');
  assert.equal(windowedEnginesFor('darwin'), 1, 'and so does macOS');
  assert.equal(windowedEnginesFor('win32'), 3, 'Windows gives each its own desktop, and three share one GPU');

  const shares = new Shares(all, declaredOf(all), 3, Number.POSITIVE_INFINITY);
  const drawn = [shares.next(0), shares.next(1), shares.next(2)];
  assert.deepEqual(
    drawn.map((plan) => plan?.windowed),
    [true, true, true],
    'shares hand each of the first three lanes a windowed part',
  );
  assert.deepEqual(
    drawn.map((plan) => plan?.suites.length),
    [1, 1, 1],
    'each the slowest suite alone, so a lane ending early takes the next',
  );
  assert.equal(shares.next(0)?.windowed, false, 'and what follows is headless');
  const alone = new Shares(all, declaredOf(all), 1, Number.POSITIVE_INFINITY);
  const aloneTook: number[] = [];
  for (let plan = alone.next(0); plan?.windowed === true; plan = alone.next(0)) {
    aloneTook.push(plan.suites.length);
    alone.ended(plan);
  }
  assert.deepEqual(aloneTook, [1, 1, 1, 1, 1, 1], 'one lane takes the windowed suites a share at a time');

  const desktops = [0, 1, 2].map(windowedDesktop);
  assert.equal(desktops[0], HIDDEN_DESKTOP, 'the first lane keeps the shared desktop');
  assert.equal(new Set(desktops).size, 3, 'and every lane has a desktop of its own');
}

export function testAnEngineRunsTheCheapEndOfItsUnitsFirst(): void {
  const unit = (name: string, cost: number, windowed = false, cases = ['test_one'], row?: number): Unit => ({
    suite: `res://tests/${name}_test.gd`,
    cases,
    ...(row === undefined ? {} : { row: { index: row, rest: false } }),
    cost,
    timed: true,
    windowed,
    accessible: false,
    headless: !windowed,
  });
  const declaredOf = (units: readonly Unit[]): Map<string, readonly string[]> =>
    new Map(units.map((one) => [one.suite, one.cases]));
  const named = (plan: EnginePlan): string[] =>
    plan.suites.map((one) => one.path.replace('res://tests/', '').replace('_test.gd', ''));

  const lone = [unit('big', 20), unit('a', 1), unit('b', 1), unit('c', 1)];
  const [only] = dealt(lone, declaredOf(lone), 1);
  assert.deepEqual(only && named(only), ['a', 'b', 'c', 'big'], 'a lane dealt a 20 s unit runs it last');
  assert.equal(only?.cost, 23, 'and its total is what it was');

  const many = [unit('s20', 20), unit('s9', 9), unit('s8', 8), unit('s3', 3), unit('s2', 2), unit('s1', 1)];
  const lanes = dealt(many, declaredOf(many), 3);
  assert.deepEqual(
    lanes.map((plan) => [plan.lane, plan.cost]),
    [
      [0, 20],
      [1, 12],
      [2, 11],
    ],
    'units go slowest first to the lane with least, so every lane keeps its total',
  );
  assert.deepEqual(
    lanes.map(named),
    [['s20'], ['s1', 's2', 's9'], ['s3', 's8']],
    'and each lane runs its cheapest suite first',
  );

  const mixed = [unit('w1', 4, true), unit('w2', 2, true), unit('h1', 10), unit('h2', 1), unit('h3', 2)];
  const [window, after] = dealt(mixed, declaredOf(mixed), 1);
  assert.deepEqual(
    [window?.windowed, window && named(window), after?.windowed, after && named(after)],
    [true, ['w2', 'w1'], false, ['h2', 'h3', 'h1']],
    'the windowed engine and the headless one after it in its lane each order their own units',
  );

  const declared = ['test_a', 'test_b'];
  const split = [
    unit('x', 1, false, ['test_b']),
    unit('x', 5, false, ['test_a']),
    unit('y', 3),
    unit('z', 4, false, ['test_a'], 1),
    unit('z', 0.5, false, ['test_a'], 0),
  ];
  const along = new Map([...declaredOf(split), ['res://tests/x_test.gd', declared]]);
  assert.deepEqual(
    cheapestFirst(split, along).map((one) => [one.suite.slice(12, 13), one.cases[0], one.row?.index]),
    [
      ['y', 'test_one', undefined],
      ['z', 'test_a', 0],
      ['z', 'test_a', 1],
      ['x', 'test_a', undefined],
      ['x', 'test_b', undefined],
    ],
    'a suite splits no further than its total, and its later cheaper case stays after the earlier',
  );

  const ties = [
    unit('c', 2),
    unit('a', 2),
    unit('b', 2),
    unit('m', 1, false, ['test_a'], 1),
    unit('m', 1, false, ['test_a'], 0),
  ];
  const reference = cheapestFirst(ties, declaredOf(ties));
  const turned = [2, 4, 0, 3, 1].map((at) => ties.at(at) ?? unit('missing', 0));
  for (const shuffled of [ties.toReversed(), turned]) {
    assert.deepEqual(
      cheapestFirst(shuffled, declaredOf(ties)),
      reference,
      'a plan is the same in any input order',
    );
  }
  assert.deepEqual(
    reference.map((one) => [one.suite.slice(12, 13), one.row?.index]),
    [
      ['a', undefined],
      ['b', undefined],
      ['c', undefined],
      ['m', 0],
      ['m', 1],
    ],
    'equal costs order by path, then row',
  );

  const queue = [30, 25, 20, 15, 10, 5].map((cost) => unit(`s${String(cost)}`, cost));
  const shares = new Shares(queue, declaredOf(queue), 2);
  const drawn: string[][] = [];
  for (let share = shares.next(0); share !== null; share = shares.next(0)) {
    drawn.push(named(share));
  }
  assert.deepEqual(
    drawn,
    [['s30'], ['s25'], ['s20'], ['s15'], ['s10'], ['s5']],
    'each share holds the slowest suite left, since none beside it fits in its cost',
  );

  const windowedUnits = [unit('w1', 45, true), unit('w2', 5, true), unit('w3', 0.02, true)];
  const headlessUnits = [0.3, 0.4, 0.1, 55.019999999999996].map((cost, at) => unit(`h${String(at)}`, cost));
  const lanesFor = (all: readonly Unit[]): string[][] =>
    dealt(all, declaredOf(all), 3).map((plan) => [String(plan.lane), ...named(plan)]);
  assert.deepEqual(
    lanesFor([...windowedUnits.toReversed(), ...headlessUnits]),
    lanesFor([...windowedUnits, ...headlessUnits]),
    'a plan is the same whichever order the windowed units come in',
  );

  const rowUnits = [1, 0, 3, 2].map((index) => ({
    ...unit('rows', 10 - index * 3, false, ['test_m'], index),
    row: { index, rest: index === 3 },
  }));
  const holdingTheRest = dealt(rowUnits, declaredOf(rowUnits), 3).flatMap((plan) =>
    plan.suites.flatMap((suite) => (suite.rows?.['test_m'] ? [suite.rows['test_m']] : [])),
  );
  assert.deepEqual(
    holdingTheRest.filter((share) => 'besides' in share),
    [{ besides: [0, 1] }],
    'the engine taking the last row lists the others sorted',
  );
}

export function testAnEngineRunsItsSuitesCheapestFirstInTheGame(): void {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('cheapest-first regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-cheap-'));
  const slots = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-test-slots-'));
  try {
    const marker = join(project, 'order.txt').replaceAll('\\', '/');
    const suite = (name: string): string =>
      `extends GdUnitTestSuite\n\nfunc test_${name}() -> void:\n\tvar file := FileAccess.open("${marker}", FileAccess.READ_WRITE if FileAccess.file_exists("${marker}") else FileAccess.WRITE)\n\tfile.seek_end()\n\tfile.store_line("${name}")\n\tfile.close()\n`;
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\nconfig/name="CheapFirst"\n',
      'tests/a_slow_test.gd': suite('a'),
      'tests/b_quick_test.gd': suite('b'),
      'tests/c_quick_test.gd': suite('c'),
    });
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    const gateTimes = join(project, 'gate', 'suite-times.json');
    mkdirSync(dirname(gateTimes), { recursive: true });
    writeFileSync(
      gateTimes,
      JSON.stringify({
        'res://tests/a_slow_test.gd': { seconds: 20, cases: { test_a: 20 } },
        'res://tests/b_quick_test.gd': { seconds: 1, cases: { test_b: 1 } },
        'res://tests/c_quick_test.gd': { seconds: 1, cases: { test_c: 1 } },
      }),
    );
    const ran = spawnSyncHidden(
      process.execPath,
      [
        'build/cli.js',
        'test',
        project,
        '--slots',
        slots,
        '--times',
        gateTimes,
        '--engines',
        '1',
        '--slot-count',
        '1',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, GODOT_PATH: godotPath },
        timeout: 4 * ENGINE_CALL_TIMEOUT_MS,
      },
    );
    assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
    assert.deepEqual(
      readFileSync(join(project, 'order.txt'), 'utf8').split('\n').filter(Boolean),
      ['b', 'c', 'a'],
      'the engine ran the 1 s suites before the 20 s one it was dealt first',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(slots, { recursive: true, force: true });
  }
}

export async function testAnAddonIsHashedWithoutHoldingTheLoop(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-warm-'));
  try {
    const files: Record<string, string> = {
      'project.godot': 'config_version=5\n',
      'game.gd': 'extends Node\n',
    };
    for (let index = 0; index < 40; index++) {
      files[`addons/big/part${index}.tres`] = `[gd_resource type="Resource" format=3]\n# ${index}\n`;
    }
    writeTree(project, files);
    const reached = new Map([
      ['res://tests/a_test.gd', { autoloads: [], during: ['res://addons/big/part1.tres'], resident: [] }],
    ]);
    const warmed = new SuiteInputs(new ProjectScripts(project), ['1']);
    let turns = 0;
    const ticking = setInterval(() => {
      turns++;
    }, 0);
    await warmed.warm(reached);
    clearInterval(ticking);
    assert.ok(turns > 0, 'the loop ran between the addon files');
    const cold = new SuiteInputs(new ProjectScripts(project), ['1']);
    const inputs = ['res://addons/big/', 'res://game.gd'];
    assert.equal(warmed.printOf(inputs), cold.printOf(inputs), 'a warmed addon hashes as a cold one does');
    assert.equal(warmed.modifiedAfter(inputs, 0), cold.modifiedAfter(inputs, 0));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testAnAddonScriptIsAnInputOnlyWhenItsEngineReachedIt(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-addon-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'addons/kit/plugin.cfg': '[plugin]\nversion="1"\n',
      'addons/kit/used.gd': 'extends Node\n',
      'addons/kit/unused.gd': 'extends Node\n',
      'addons/kit/computed.gd': 'extends Node\n\nfunc a() -> void:\n\tDirAccess.open("res://")\n',
      'game.gd': 'extends Node\n',
      'other.gd': 'extends Node\n',
    });
    const printOf = (reached: readonly string[]): string => {
      const inputs = new SuiteInputs(new ProjectScripts(project), ['1']);
      return inputs.printOf(inputs.inputsOf(reached));
    };
    const reached = ['res://game.gd', 'res://addons/kit/used.gd'];
    const moves = (path: string, content: string | null, to?: string): boolean => {
      const before = printOf(reached);
      if (content === null) {
        renameSync(join(project, path), join(project, to ?? path));
      } else {
        writeFileSync(join(project, path), content);
      }
      return printOf(reached) !== before;
    };
    assert.equal(moves('addons/kit/unused.gd', 'extends Node2D\n'), false, 'a script it never reached');
    assert.equal(moves('addons/kit/used.gd', 'extends Node2D\n'), true, 'a script it reached');
    assert.equal(moves('addons/kit/plugin.cfg', '[plugin]\nversion="2"\n'), true, 'the addon config');
    assert.equal(moves('addons/kit/added.gd', 'extends Node\n'), true, 'a script added');
    assert.equal(moves('addons/kit/unused.gd', null, 'addons/kit/renamed.gd'), true, 'a script renamed');
    rmSync(join(project, 'addons/kit/renamed.gd'));
    assert.equal(printOf(reached) !== printOf(['res://game.gd']), true, 'a removed script is a name change');
    const before = printOf(['res://addons/kit/computed.gd']);
    writeFileSync(join(project, 'other.gd'), 'extends Node2D\n');
    assert.equal(
      printOf(['res://addons/kit/computed.gd']),
      before,
      'what an addon script reads adds no project file',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

const JUDGED_PROJECT = {
  'project.godot': 'config_version=5\n\n[autoload]\n\nGame="*res://game.gd"\n',
  'game.gd': 'extends Node\n',
  'helper.gd': 'class_name Helper\nextends RefCounted\nconst TABLE = preload("res://data/table.tres")\n',
  'data/table.tres':
    '[gd_resource type="Resource" format=3]\n[ext_resource path="res://data/icon.png" type="Texture2D" id="1"]\n',
  'data/icon.png': 'png',
  'reader.gd':
    'extends Node\n\n\nfunc read(path: String) -> String:\n\treturn FileAccess.get_file_as_string(path)\n',
  'tests/a_test.gd': 'extends GdUnitTestSuite\n\nfunc test_a() -> void:\n\tHelper.new()\n',
  'tests/b_test.gd':
    'extends GdUnitTestSuite\n\nconst READER = preload("res://reader.gd")\n\nfunc test_b() -> void:\n\tpass\n',
};

export function testJudgingAPassParsesNoFileForItsLinks(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-judged-'));
  try {
    writeTree(project, JUDGED_PROJECT);
    const listing = new SuiteInputs(new ProjectScripts(project), ['1']);
    const list = listing.inputsOf(['res://tests/a_test.gd']);
    assert.ok(
      listing.counts.parsed.includes('res://tests/a_test.gd'),
      'listing what a suite reads parses its script',
    );
    const judging = new SuiteInputs(new ProjectScripts(project), ['1']);
    const print = judging.printOf(list);
    assert.equal(print, listing.printOf(list), 'the print is the same, whoever listed the files');
    assert.equal(judging.modifiedAfter(list, Date.now() + 60_000), false, 'nothing is newer than the future');
    assert.equal(judging.modifiedAfter(list, 0), true, 'and everything is newer than the start of time');
    assert.deepEqual(judging.counts.parsed, [], 'judging a pass parses no file for its links');
  } finally {
    sweep(project);
  }
}

export async function testAnUnchangedFileIsJudgedWithoutReadingItAgain(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-digests-'));
  const kept = join(project, DIGESTS_FILE);
  const table = join(project, 'data', 'table.tres');
  const lists = [[EVERY_FILE], ['res://data/table.tres', 'res://gone.gd'], ['tree:res://data/']];
  const judged = async (): Promise<string[]> => {
    const digests = new FileDigests(project);
    await digests.glance();
    const inputs = new SuiteInputs(new ProjectScripts(project), ['1'], digests);
    const prints = lists.map((list) => inputs.printOf(list));
    digests.save();
    return prints;
  };
  const dated = (): void => {
    utimesSync(table, 1_700_000_000, 1_700_000_000);
  };
  try {
    writeTree(project, { ...JUDGED_PROJECT, '.godot/keep': '' });
    dated();
    const first = await judged();
    assert.deepEqual(
      existsSync(kept) ? Object.keys(asObject(JSON.parse(readFileSync(kept, 'utf8')))) : [],
      [],
      'a file changed in the last two seconds is kept by no digest',
    );
    await delay(2_100);
    assert.deepEqual(await judged(), first, 'reading again prints the same');
    const stamps = asObject(JSON.parse(readFileSync(kept, 'utf8')));
    assert.ok('data/table.tres' in stamps, `the settled files are kept: ${Object.keys(stamps).join(', ')}`);
    assert.deepEqual(await judged(), first, 'the kept digests print the same as the bytes');

    const [size, modified, changed] = asArray(stamps['data/table.tres']);
    writeFileSync(
      kept,
      JSON.stringify({ ...stamps, 'data/table.tres': [size, modified, changed, 'another'] }),
    );
    const told = await judged();
    assert.ok(
      told.every((print, at) => print !== first[at]),
      'an unchanged file is taken at its kept digest, so no byte of it was read',
    );
    writeFileSync(kept, JSON.stringify(stamps));

    const content = readFileSync(table, 'utf8');
    writeFileSync(table, content.replace(/.$/su, '~'));
    dated();
    const edited = await judged();
    assert.ok(
      edited.every((print, at) => print !== first[at]),
      'a file rewritten at the same size is read again, though its modification time was put back',
    );
    writeFileSync(table, content);
    assert.deepEqual(await judged(), first, 'and put back, it prints as before');
    rmSync(table);
    assert.ok(
      (await judged()).every((print, at) => print !== first[at]),
      'a file gone since it was kept is missing',
    );
    writeFileSync(kept, 'not json');
    writeFileSync(table, content);
    assert.deepEqual(await judged(), first, 'a kept file that cannot be parsed costs a reading, no answer');
  } finally {
    sweep(project);
  }
}

export function testTheKeptCompileCheckStopsAtTheWholeTreeAndWalksItOnce(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kept-'));
  try {
    writeTree(project, JUDGED_PROJECT);
    const scripts = new ProjectScripts(project);
    const suite = (path: string): DeclaredSuite => ({
      path,
      cases: [],
      windowed: false,
      headless: true,
      together: false,
      accessible: false,
    });
    const suites = [suite('res://tests/a_test.gd'), suite('res://tests/b_test.gd')];
    const judged = new SuiteInputs(scripts, ['1']);
    judged.printOf(['res://']);
    const before = compiledPrint(judged, project, suites);
    assert.deepEqual(before.read, ['res://'], 'a computed read makes every file an input');
    assert.equal(judged.counts.walks, 1, 'the tree judged and checked is walked once');
    assert.ok(
      !judged.counts.parsed.includes('res://tests/a_test.gd'),
      'the files after the computed read are not read for their links',
    );
    assert.ok(judged.counts.parsed.includes('res://tests/b_test.gd'), 'and the one that leads to it is');
    const after = compiledPrint(new SuiteInputs(scripts, ['1']), project, suites);
    assert.equal(after.print, before.print, 'a fresh reading prints the same');
  } finally {
    sweep(project);
  }
}

export function testARunNamesTheReadsThatKeptASuiteOnEveryFile(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-widened-'));
  const reader =
    'extends Node\n\n\nfunc read(path: String) -> void:\n\tFileAccess.get_file_as_string(path)\n';
  const suite = 'extends GdUnitTestSuite\n\n\nfunc test_one() -> void:\n\tpass\n';
  const names = ['a', 'b', 'c'].map((name) => `res://tests/${name}_test.gd`);
  const handed: DeclaredSuite[] = names.map((path) => ({
    path,
    cases: ['test_one'],
    windowed: false,
    headless: true,
    together: false,
    accessible: false,
  }));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'reader.gd': reader,
      'tests/a_test.gd': suite,
      'tests/b_test.gd': suite,
      'tests/c_test.gd': suite,
    });
    for (let at = 0; at < 6; at += 1) {
      writeTree(project, { [`more_${String(at)}.gd`]: reader });
    }
    const said = (during: readonly (readonly string[])[], passing: readonly string[] = names): string[] => {
      const reached = join(project, '.godot', 'reached.jsonl');
      writeTree(project, {
        '.godot/reached.jsonl': during
          .map((paths, at) => {
            const path = names[at];
            return `${JSON.stringify({ began: path, resident: [] })}\n${JSON.stringify({ suite: path, reached: paths })}\n`;
          })
          .join(''),
      });
      const inputs = new SuiteInputs(new ProjectScripts(project), ['1']);
      const held: PassesHeld = { kept: new Set(), changed: new Map() };
      const plan = { suites: handed.slice(0, during.length) };
      recordShare(
        join(project, '.godot', 'passed.json'),
        project,
        { plan, printed: { suites: new Map() }, reached, passing },
        inputs,
        Date.now() + 60_000,
        new Map(handed.map((one) => [one.path, one.cases])),
        new Set(names),
        new Set(names),
        held,
      );
      return widenedSaid(inputs, held.kept, true);
    };
    const read = (script: string, count: number, of: number): string =>
      `res://${script}:5: path could be any path, reached by ${String(count)} of ${String(of)} suite${of === 1 ? '' : 's'}.`;

    assert.deepEqual(said([['res://reader.gd']]), [read('reader.gd', 1, 1)], 'a read reached at run time');
    assert.deepEqual(
      said([['res://more_0.gd'], ['res://reader.gd'], ['res://reader.gd']]),
      [read('reader.gd', 2, 3), read('more_0.gd', 1, 3)],
      'one line for each read, the one behind most suites first',
    );
    assert.deepEqual(said([[], [], []]), [], 'no suite on every file says nothing');
    assert.deepEqual(said([['res://reader.gd']], []), [], 'a failed suite keeps no pass to speak of');
  } finally {
    sweep(project);
  }
}

export function testAFolderReadOfTheCacheKeepsPassesAndSaysWhatChangedOtherwise(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cache-read-'));
  const suites = ['a', 'b'].map((name) => `res://tests/${name}_test.gd`);
  const suite = 'extends GdUnitTestSuite\n\n\nfunc test_one() -> void:\n\tpass\n';
  const passedFile = join(project, '.godot', 'gdharness', 'passed.json');
  const reached = join(project, '.godot', 'gdharness', 'reached.jsonl');
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'reader.gd':
        'extends Node\n\nconst CACHE := "res://.godot"\n\n\nfunc read(name: String) -> void:\n\tFileAccess.get_file_as_bytes(CACHE.path_join(name))\n',
      'loose.gd':
        'extends Node\n\n\nfunc read(path: String) -> void:\n\tFileAccess.get_file_as_bytes(path)\n',
      'tests/a_test.gd': suite,
      'tests/b_test.gd': suite,
      '.godot/imported/icon.ctex': 'icon\n',
      '.godot/gdharness/reached.jsonl': '',
    });
    const began = Date.now() + 60_000;
    const changedNow = (files: Record<string, string>): void => {
      writeTree(project, files);
      for (const file of Object.keys(files)) {
        utimesSync(join(project, file), new Date(began + 1000), new Date(began + 1000));
      }
    };
    const run = (script: string, passing: readonly string[] = suites): PassesHeld => {
      changedNow({
        '.godot/gdharness/reached.jsonl': suites
          .flatMap((path) => [
            JSON.stringify({ began: path, resident: [] }),
            JSON.stringify({ suite: path, reached: path === suites[0] ? [script] : [] }),
          ])
          .join('\n'),
      });
      const held: PassesHeld = { kept: new Set(), changed: new Map() };
      recordShare(
        passedFile,
        project,
        {
          plan: {
            suites: suites.map((path) => ({
              path,
              cases: ['test_one'],
              windowed: false,
              headless: true,
              together: false,
              accessible: false,
            })),
          },
          printed: { suites: new Map() },
          reached,
          passing,
        },
        new SuiteInputs(new ProjectScripts(project), ['1']),
        began,
        new Map(suites.map((path) => [path, ['test_one']])),
        new Set(suites),
        new Set(suites),
        held,
      );
      return held;
    };

    changedNow({ '.godot/gdharness-bridge.json': '{}\n' });
    const clean = run('res://reader.gd');
    assert.deepEqual([...clean.kept], suites, 'what gdharness writes as it runs costs no suite its pass');
    assert.deepEqual(changedSaid(clean, true), []);

    changedNow({ '.godot/imported/icon.ctex': 'other\n' });
    const imported = run('res://reader.gd');
    assert.deepEqual([...imported.kept], [suites[1]], 'an imported file changed as the suite reading it ran');
    assert.deepEqual(changedSaid(imported, true), [
      'res://.godot/imported/icon.ctex, under res://.godot/ that res://reader.gd:7 reads: 1 of 2 suites that passed.',
    ]);
    assert.deepEqual(changedSaid(imported, false), [], 'a run that keeps nothing for itself says nothing');

    changedNow({ 'notes.txt': 'edited\n' });
    assert.deepEqual(changedSaid(run('res://loose.gd'), true), [
      'res://notes.txt, under res:// that res://loose.gd:5 reads: 1 of 2 suites that passed.',
    ]);
    assert.deepEqual(changedSaid(run('res://loose.gd', []), true), [], 'a failed suite had no pass to lose');

    changedNow({ 'reader.gd': 'extends Node\n' });
    assert.deepEqual(changedSaid(run('res://reader.gd'), true), [
      'res://reader.gd: 1 of 2 suites that passed.',
    ]);
  } finally {
    sweep(project);
  }
}

export function testASuiteStillRunningKeepsTheCasesItsEngineRecorded(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-halfway-'));
  const path = 'res://tests/a_test.gd';
  const passedFile = join(project, '.godot', 'gdharness', 'passed.json');
  const reached = join(project, '.godot', 'gdharness', 'reached.jsonl');
  const suite = {
    path,
    cases: ['test_a', 'test_b'],
    windowed: false,
    headless: true,
    together: false,
    accessible: false,
  };
  const handed = { suites: [suite], expected: { errors: {}, warnings: {} } };
  const ran = (name: string, verdict = 'PASSED'): string[] => [
    caseLine(path, name, 'STARTED'),
    caseLine(path, name, verdict, '5ms'),
  ];
  const mark = `${PART_MARK}${path}`;
  const found = (lines: readonly string[]) =>
    halfwayOf(readRun([`Run Test Suite: ${path}`, ...lines, ''].join('\n')), handed);
  try {
    assert.equal(found(ran('test_a')), null, 'no record, so nothing is covered');
    const covered = found([...ran('test_a'), mark, ...ran('test_b')]);
    assert.ok(covered);
    assert.deepEqual(
      covered.ran.map(({ name }) => name),
      ['test_a'],
      'a case that ended after the record is not covered',
    );
    assert.equal(covered.passing, true);
    const rows = found([...ran('test_b:0 (1)'), ...ran('test_b:1 (2)'), mark]);
    assert.deepEqual(
      rows?.ran.map(({ func, row }) => [func, row]),
      [
        ['test_b', 0],
        ['test_b', 1],
      ],
    );
    const every = found([...ran('test_a'), ...ran('test_b:0 (1)'), ...ran('test_b:1 (2)'), mark]);
    assert.deepEqual(
      every?.ran.map(({ func, row }) => [func, row]),
      [
        ['test_a', null],
        ['test_b', 0],
      ],
      'the last row stays open while after() is to come',
    );
    const waiting = found([
      ...ran('test_a'),
      ...ran('test_b:0 (1)'),
      mark,
      caseLine(path, 'test_b:1 (2)', 'STARTED'),
    ]);
    assert.equal(waiting?.ran.length, 2, 'a row that is running holds the suite open by itself');
    assert.deepEqual(
      ranOf(suite, [
        { func: 'test_a', row: 0 },
        { func: 'test_a', row: 1 },
        { func: 'test_b', row: 0 },
      ]),
      { ...suite, rows: { test_b: { only: [0] } } },
      'a parameterised case is whole once a later case has run',
    );
    assert.equal(found([...ran('test_a', 'SKIPPED'), mark])?.passing, false);
    assert.equal(found([...ran('test_a', 'FAILED'), mark])?.passing, false);
    assert.equal(found([...ran('test_a'), mark, 'ERROR: raised'])?.passing, false);

    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'word.tres': '[gd_resource type="Resource" format=3]\n',
      'tests/a_test.gd': 'extends GdUnitTestSuite\n',
      '.godot/gdharness/reached.jsonl': `${JSON.stringify({ began: path, resident: [] })}\n${JSON.stringify({ part: path, reached: ['res://word.tres'] })}\n`,
    });
    assert.equal(reachedBySuite(reached).size, 0, 'a suite that never ended has reached nothing whole');
    const halfway = reachedBySuite(reached, true);
    assert.deepEqual(halfway.get(path)?.during, ['res://word.tres']);

    const record = (cases: readonly string[], passing: readonly string[]): void => {
      const share: KeptShare = {
        plan: {
          suites: [
            passing.length > 0
              ? ranOf(
                  suite,
                  cases.map((func) => ({ func, row: null })),
                )
              : suite,
          ],
        },
        printed: {
          suites: new Map([
            [
              path,
              {
                path,
                cases: cases.map((name) => ({
                  name,
                  func: name,
                  row: null,
                  verdict: 'PASSED',
                  seconds: 0,
                  message: null,
                })),
                closed: null,
                printedClosing: false,
                setUp: null,
              },
            ],
          ]),
        },
        reached,
        passing,
        halfway,
      };
      recordShare(
        passedFile,
        project,
        share,
        new SuiteInputs(new ProjectScripts(project), ['1']),
        Date.now() + 60_000,
        new Map([[path, suite.cases]]),
        new Set([path]),
        new Set([path]),
        { kept: new Set(), changed: new Map() },
      );
    };
    const casesKept = (): unknown[] =>
      asArray(asObject(suitesKeptIn(passedFile)[path], path)['shares']).map(
        (share) => asObject(share, path)['cases'],
      );

    record(['test_a'], [path]);
    assert.deepEqual(casesKept(), [['test_a']], 'only the case that finished is kept');
    const [halfwayEntry] = Object.values(parseKept(JSON.parse(readFileSync(passedFile, 'utf8'))));
    assert.ok(halfwayEntry);
    const [share] = halfwayEntry.shares;
    assert.ok(share);
    const now = (): string => share.print;
    const rest = { passes: [], shares: [{ ...share, cases: ['test_b'] }] };
    assert.deepEqual(withHalfway(undefined, halfwayEntry, suite.cases, now), halfwayEntry);
    assert.equal(
      withHalfway(undefined, halfwayEntry, suite.cases, () => 'changed'),
      undefined,
      'a case whose inputs changed is not taken over',
    );
    assert.equal(
      withHalfway(rest, halfwayEntry, suite.cases, now),
      rest,
      'a case kept half way never passes its suite whole',
    );
    record(['test_a'], []);
    assert.equal(suitesKeptIn(passedFile)[path], undefined, 'a later failure takes what was kept');
  } finally {
    sweep(project);
  }
}

export function testARunNamesAtMostFiveReadsThatKeptSuitesOnEveryFile(): void {
  const reads = Array.from({ length: 7 }, (_, at) => ({
    path: `res://r${String(at)}.gd`,
    suites: 1,
    line: 2,
    argument: 'path',
  }));
  const inputs = { widenedReads: () => reads };
  const said = widenedSaid(inputs, new Set(['res://tests/a_test.gd']), true);
  assert.equal(said.length, 6);
  assert.equal(said.at(-1), 'and 2 more.');
}

export function testAnswersOfInputsAreThoseOfAFullWalk(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-answers-'));
  try {
    writeTree(project, JUDGED_PROJECT);
    const inputs = new SuiteInputs(new ProjectScripts(project), ['1']);
    const suites = new Set(['res://tests/a_test.gd', 'res://tests/b_test.gd']);
    const reached = (autoloads: string[]) => ({ autoloads, during: [], resident: [] });
    assert.deepEqual(inputs.inputsOf(['res://tests/a_test.gd']), [
      'res://.godot/extension_list.cfg',
      'res://data/icon.png',
      'res://data/table.tres',
      'res://helper.gd',
      'res://override.cfg',
      'res://project.godot',
      'res://tests/a_test.gd',
    ]);
    assert.deepEqual(inputs.inputsOf(['res://tests/b_test.gd']), [EVERY_FILE]);
    assert.deepEqual(inputs.inputsOfSuite('res://tests/a_test.gd', reached(['res://game.gd']), suites), [
      'res://.godot/extension_list.cfg',
      'res://data/icon.png',
      'res://data/table.tres',
      'res://game.gd',
      'res://helper.gd',
      'res://override.cfg',
      'res://project.godot',
      'res://tests/a_test.gd',
    ]);
    assert.deepEqual(inputs.inputsOfSuite('res://tests/b_test.gd', reached(['res://game.gd']), suites), [
      EVERY_FILE,
    ]);
    assert.deepEqual(inputs.wholeTreeReads([...suites]), [
      { path: 'res://reader.gd', suites: 1, line: 5, argument: 'path' },
    ]);
  } finally {
    sweep(project);
  }
}

export function testAKeptCompileCheckOfAnUnchangedProjectParsesNoFile(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kept-again-'));
  try {
    writeTree(project, JUDGED_PROJECT);
    const scripts = new ProjectScripts(project);
    const suite = (path: string): DeclaredSuite => ({
      path,
      cases: [],
      windowed: false,
      headless: true,
      together: false,
      accessible: false,
    });
    const suites = [suite('res://tests/a_test.gd'), suite('res://tests/b_test.gd')];
    mkdirSync(join(project, '.godot', 'gdharness'), { recursive: true });
    const file = join(project, '.godot', 'gdharness', 'compiled-together.json');
    const check = (): { kept: boolean; parsed: string[] } => {
      const inputs = new SuiteInputs(scripts, ['1']);
      return { kept: compileIsKept(file, inputs, project, suites), parsed: inputs.counts.parsed };
    };
    assert.equal(check().kept, false, 'no record, so it compiles');
    writeFileSync(file, JSON.stringify({ print: 'x' }));
    assert.equal(check().kept, false, 'a record without its roots and inputs compiles once');
    const written = compiledPrint(new SuiteInputs(scripts, ['1']), project, suites);
    writeFileSync(file, JSON.stringify(keptCompileOf(written)));
    const again = check();
    assert.equal(again.kept, true, 'the same files are kept');
    assert.deepEqual(again.parsed, [], 'and no file is parsed for its links to say so');
    writeFileSync(
      join(project, 'tests/a_test.gd'),
      'extends GdUnitTestSuite\n\nfunc test_a() -> void:\n\tpass\n',
    );
    assert.equal(check().kept, false, 'a changed script in the closure compiles again');
    const rewritten = compiledPrint(new SuiteInputs(scripts, ['1']), project, suites);
    writeFileSync(file, JSON.stringify(keptCompileOf(rewritten)));
    assert.equal(check().kept, true, 'kept again once recorded');
    const narrow = [suite('res://tests/a_test.gd')];
    const fewer = new SuiteInputs(scripts, ['1']);
    assert.equal(compileIsKept(file, fewer, project, narrow), true, 'a check of more suites covers fewer');
    assert.deepEqual(fewer.counts.parsed, [], 'and no file is parsed to say so');
    const record = compiledPrint(new SuiteInputs(scripts, ['1']), project, narrow);
    assert.ok(!record.read.includes(EVERY_FILE), 'a closure of named files');
    writeFileSync(file, JSON.stringify(keptCompileOf(record)));
    assert.equal(compileIsKept(file, new SuiteInputs(scripts, ['1']), project, narrow), true);
    assert.equal(check().kept, false, 'a check of fewer suites does not cover more');
    writeFileSync(join(project, 'extra.gd'), 'class_name Extra\nextends RefCounted\n');
    writeFileSync(
      join(project, '.godot', 'global_script_class_cache.cfg'),
      'list=[{\n"base": &"RefCounted",\n"class": &"Extra",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "res://extra.gd"\n}]\n',
    );
    assert.equal(
      compileIsKept(file, new SuiteInputs(scripts, ['1']), project, narrow),
      false,
      'a new class script compiles again',
    );
  } finally {
    sweep(project);
  }
}
