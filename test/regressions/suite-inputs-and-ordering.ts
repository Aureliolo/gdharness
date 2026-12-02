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
import { GameLog } from '../../src/game-log.js';
import { isLibraryCopy } from '../../src/library-copies.js';
import { bytesOf, entriesOf, contentOf as listedContentOf, statOf } from '../../src/listed-reads.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import {
  EVERY_FILE,
  EVERY_NAME,
  FILE_TIME_LAG_MS,
  reachedBySuite,
  SuiteInputs,
  walkSeen,
} from '../../src/suite-inputs.js';
import type { EnginePlan, Unit } from '../../src/suite-plan.js';
import { cheapestFirst, dealt, ProjectScripts, Shares, windowedEnginesFor } from '../../src/suite-plan.js';
import { reachedAlsoSaid, testOptionsOf, wholeTreeSaid } from '../../src/suite-run.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

/**
 * A suite's GDHARNESS_NEEDS_WINDOW or GDHARNESS_TOGETHER can name a constant of a class the project
 * declares, so games sharing one suite each keep the value in a class of their own. A declaration
 * gdharness cannot read is refused and names the suite, where reading it as undeclared would deal
 * the suite to the wrong engine without a word.
 */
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

/**
 * A hidden editor starts on an empty script reference cache, made once per engine by that engine.
 *
 * With no cache the editor walks its file list on a thread, and a scan ending during the walk frees
 * the list under it, which crashed the editor. The cache made is read back by the engine as the
 * empty reference, a project's own cache is left alone, and a second project reuses the one made.
 */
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

    // A project's own cache, which a clean quit wrote, is the editor's to read.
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

// An engine that ends mid-save leaves no bytes, and a kept cache of none must not be placed.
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

// The cache folder is shared by every engine, so only the crashing engine's own version counts.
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

/**
 * A read's path is followed only through the calls that can reach its function, however many
 * functions deep.
 *
 * Every same-named call in the project was taken as one. An addon's `read(path)` given a run-time
 * path, a local named `read`, or a chain of three wrappers made a read by constant folders count as
 * one of every file. `--whole-tree` names what is left, so a gate can see it come back.
 */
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
        func('func walk(path: String) -> String:', 'walk(path.path_join("deeper"))', reads) +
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
    for (const [script, how] of [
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

/**
 * A suite's inputs are what its engine recorded, followed along what compiles with a script and what
 * a resource names, and its print moves with those and nothing else. A file read or a folder listed
 * by a literal or constant path is an input. One read by a path worked out at run time makes every
 * file in the project one.
 */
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
    // What the engine reads at start, which every suite depends on and these cases leave aside.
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
    // As an engine records it: the autoload, the suite, gdUnit4, and what the project has no file of.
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

    // An input changed after the run began may not be what the suite ran on.
    const scripts = new ProjectScripts(project);
    const inputs = new SuiteInputs(scripts, ['1']);
    const kept = inputs.inputsOf(suite);
    // Setting a time back is itself a change to a file, so it is done before the moment the run began.
    const aged = new Date(Date.now() - 60_000);
    utimesSync(join(project, 'data', 'icon.png'), aged, aged);
    utimesSync(join(project, 'helper.gd'), aged, aged);
    const settled = Date.now() + FILE_TIME_LAG_MS + 25;
    while (Date.now() < settled) {
      // The last change reads further back than a file's time can lag.
    }
    const began = Date.now();
    assert.equal(new SuiteInputs(scripts, ['1']).modifiedAfter(kept, began), false, 'nothing since');
    utimesSync(join(project, 'data', 'icon.png'), new Date(began + 5000), new Date(began + 5000));
    assert.equal(new SuiteInputs(scripts, ['1']).modifiedAfter(kept, began), true, 'one input since');

    // A suite has the autoloads' line, its own, and what the cache held as it began but the other
    // suites. Not what an earlier suite loaded and let go, nor the loads between suites.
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
    );
    assert.ok(ofB.includes('res://helper.gd'), `what the cache held as it began: ${ofB.join(', ')}`);
    assert.ok(ofB.includes('res://data/levels.json'), `what it loaded: ${ofB.join(', ')}`);
    assert.ok(
      !ofB.includes('res://levels/one.txt'),
      `not what the suite before it loaded: ${ofB.join(', ')}`,
    );
    assert.ok(!ofB.includes('res://between.gd'), `nor what was loaded between them: ${ofB.join(', ')}`);

    // Of what the cache held, a load by a path that names nothing takes it all, one by a path begun
    // with a constant what lies under it, and one by a path it names none.
    const held = (suitePath: string, resident: readonly string[]): string[] =>
      new SuiteInputs(scripts, ['1']).inputsOfSuite(suitePath, { autoloads: [], during: [], resident });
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
    // An engine ended part way through a line, as the run ends one whose autoload did not start,
    // leaves that line torn. What it recorded whole still counts.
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

/**
 * A suite depends on every file a script, scene, shader or resource names, by whichever spelling the
 * engine takes: a constant of another script, a sum of strings, a path with a space, a binary
 * resource, an included shader, an import's materials, a base given to an inner class, a class
 * declared in lower case, a file opened by a parser, and the settings the engine reads at start.
 */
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

/**
 * A suite reading a computed path depends on the files in a folder a link leads to, and not on a
 * folder holding a `.gdignore`, which the engine leaves out and where exports are written as suites
 * run. A suite reading data kept there names the folder with `--reach-also`.
 */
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
    walkSeen(project, (under) => names.push(under));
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

/**
 * A file another process holds shut reads as changed now, whether a computed read walks to it, a
 * read names it or `--reach-also` names it. It never fails the run. One an export is writing under
 * a `.gdignore` is never opened.
 */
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
    walkSeen(project, (under, bytes, modified) => {
      walked.push([under, bytes.toString(), modified]);
    });
    assert.deepEqual(
      walked.map(([under, bytes]) => [under, bytes]),
      [
        ['project.godot', 'config_version=5\n'],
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

/**
 * An input replaced with a copy that keeps its old modification time, and an input deleted, count as
 * changed since a moment, so a pass recorded on a state the suite did not run on is not kept. So does
 * one whose time reads a tick before the moment, as a coarse file clock stamps it.
 */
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
    // Every time the setup left reads further before the moment than a file's time can lag.
    const settled = (): number => {
      const at = Date.now() + FILE_TIME_LAG_MS + 25;
      while (Date.now() < at) {
        // Busy, since the case is synchronous.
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
    // The folder's time a tick before the moment, as a file clock that moves once a tick stamps it.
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

/**
 * A walk over a project passes over a file or folder removed after it was listed, as an engine on
 * Windows removes the copy of a library it loads, and a suite's print leaves such copies out.
 */
export function testAFileGoneBetweenTheListingAndTheReadIsPassedOver(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-gone-'));
  const tree = { 'a.gd': 'a', 'b.gd': 'b', 'c.gd': 'c', 'd/e.gd': 'e' };
  // The first file read takes every other entry away, whichever order the listing came in.
  const takeTheRest = (kept: string): void => {
    for (const name of ['a.gd', 'b.gd', 'c.gd', 'd'].filter((one) => one !== kept)) {
      rmSync(join(project, name), { recursive: true });
    }
  };
  try {
    writeTree(project, tree);
    const walked: string[] = [];
    walkSeen(project, (under, bytes) => {
      if (walked.length === 0) {
        takeTheRest(under);
      }
      walked.push(`${under}=${bytes.toString('utf8')}`);
    });
    assert.deepEqual(walked, ['a.gd=a'], 'the walk a suite print reads');

    writeTree(project, tree);
    const scripts: string[] = [];
    eachScript(project, (script, source) => {
      if (scripts.length === 0) {
        takeTheRest(script.slice('res://'.length));
      }
      scripts.push(`${script}=${source}`);
    });
    assert.equal(scripts.length, 1, `the walk over every script: ${JSON.stringify(scripts)}`);

    // Gone is the one failure passed over.
    assert.equal(statOf(join(project, 'gone.gd')), undefined);
    assert.equal(bytesOf(join(project, 'gone.gd')), null);
    assert.equal(listedContentOf(join(project, 'gone.gd')), null);
    assert.deepEqual(entriesOf(join(project, 'gone')), []);
    // A failure both runtimes throw on every platform. Bun on Linux and macOS lists a file as a
    // directory without ENOTDIR.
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

/**
 * Windowed suites are dealt over several windowed engines, each in a lane and on a desktop of its
 * own, and one engine keeps them all in one. No engine starts here, so CI's engine legs need not
 * run it for the dealing to be checked.
 */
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
    [2, 2, 2],
    'of equal size',
  );
  assert.equal(shares.next(0)?.windowed, false, 'and what follows is headless');
  const alone = new Shares(all, declaredOf(all), 1, Number.POSITIVE_INFINITY);
  assert.equal(alone.next(0)?.suites.length, 6, 'one lane takes every windowed suite whole');

  const desktops = [0, 1, 2].map(windowedDesktop);
  assert.equal(desktops[0], HIDDEN_DESKTOP, 'the first lane keeps the shared desktop');
  assert.equal(new Set(desktops).size, 3, 'and every lane has a desktop of its own');
}

/**
 * An engine runs the cheap end of what it was dealt first, while the units go to lanes slowest first
 * as ever. A slow unit run first meets its sibling engines starting and ranks first again for it.
 */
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

  // A suite is as dear as its units together, and its units keep the declared case and row order.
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

  // Ties go by path, case and row, whatever order the units arrive in.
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

  // Shares are drawn slowest first, each one run cheapest first.
  const queue = [30, 25, 20, 15, 10, 5].map((cost) => unit(`s${String(cost)}`, cost));
  const shares = new Shares(queue, declaredOf(queue), 2);
  const drawn: string[][] = [];
  for (let share = shares.next(0); share !== null; share = shares.next(0)) {
    drawn.push(named(share));
  }
  assert.deepEqual(
    drawn,
    [
      ['s20', 's30'],
      ['s5', 's25'],
      ['s10', 's15'],
    ],
    'the first share holds the slowest, and each runs its cheaper suites first',
  );

  // The windowed units' float sum picks the headless lanes, so it cannot depend on their input order.
  const windowedUnits = [unit('w1', 45, true), unit('w2', 5, true), unit('w3', 0.02, true)];
  const headlessUnits = [0.3, 0.4, 0.1, 55.019999999999996].map((cost, at) => unit(`h${String(at)}`, cost));
  const lanesFor = (all: readonly Unit[]): string[][] =>
    dealt(all, declaredOf(all), 3).map((plan) => [String(plan.lane), ...named(plan)]);
  assert.deepEqual(
    lanesFor([...windowedUnits.toReversed(), ...headlessUnits]),
    lanesFor([...windowedUnits, ...headlessUnits]),
    'a plan is the same whichever order the windowed units come in',
  );

  // The rows an engine leaves to the others are a set, listed by index whatever the input order.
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

/**
 * Real engine: an engine's suites run in the order its plan lists them, which puts the dearest suite
 * last. Each suite appends its name to a file as it runs.
 */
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
