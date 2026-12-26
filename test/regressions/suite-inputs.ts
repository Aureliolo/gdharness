import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectScripts } from '../../src/project-scripts.js';
import { EVERY_FILE, EVERY_NAME } from '../../src/suite-input-names.js';
import { FILE_TIME_LAG_MS, SuiteInputs } from '../../src/suite-inputs.js';
import { reachedBySuite } from '../../src/suite-reached.js';
import { JUDGED_PROJECT } from '../support/regression/judged-project.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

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
