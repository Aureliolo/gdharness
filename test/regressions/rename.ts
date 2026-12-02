import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { answerJson } from '../../src/answer-json.js';
import { planFileMove } from '../../src/file-move.js';
import { occurrencesOf, regionsOf, shapeOf as scriptShapeOf } from '../../src/gdscript-source.js';
import { runImport } from '../../src/headless.js';
import { LSPTimeout } from '../../src/lsp_client.js';
import type { Rewrite } from '../../src/rename.js';
import { applyRewrites, NOT_INHERITED, RESOLVED_ELSEWHERE } from '../../src/rename.js';
import type { RenameServices } from '../../src/rename-symbol.js';
import { LEFT_ALONE_ANSWER_LINES, renameSymbol, writeLeftAloneDetail } from '../../src/rename-symbol.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, asNumber, asObject, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { engineProbe, moveProject } from '../support/regression/move-projects.js';
import {
  engineSaying,
  NO_LANGUAGE_SERVER,
  RENAME_FIXTURE,
  renameProject,
  renameProjectWith,
  renameReadings,
} from '../support/regression/rename-projects.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * The tokenizer's view of a script, which decides for every occurrence of a name whether a rename
 * may change it. Each region kind is held by an input where reading it as another kind would
 * change the answer: a `#` inside a string, a `##` after code, a prefixed string, a node path, and
 * a `%` that takes a remainder rather than naming a node.
 */
export function testAScriptIsReadTheWayItsTokenizerReadsIt(): void {
  const kindAt = (source: string, needle: string): string => {
    const at = source.indexOf(needle);
    assert.ok(at !== -1, `the fixture holds ${needle}`);
    return regionsOf(source).find((region) => region.start <= at && at < region.end)?.kind ?? 'none';
  };
  const source = [
    'var s := "Told # not a comment"  # Told in a comment',
    '## Told in documentation',
    'var t := 1  ## Told after code',
    'var raw := r"\\"Told"',
    'var name := &"TOLDNAME"',
    'var path := ^"TOLDPATH"',
    'var node := $Told/Child',
    'var unique := %Unique',
    'var quoted := $"QuotedNode"',
    'var rest := a %LOUD',
    '\treturn %Returned',
    'var block := """',
    'Told in a block',
    '"""',
    'var after := Told.new()',
  ].join('\n');
  assert.equal(kindAt(source, 'Told # not'), 'string', 'a # inside a string starts no comment');
  assert.equal(kindAt(source, 'Told in a comment'), 'comment');
  assert.equal(kindAt(source, 'Told in documentation'), 'doc', 'a ## alone on its line is documentation');
  assert.equal(kindAt(source, 'Told after code'), 'comment', 'a ## after code is a comment');
  assert.equal(kindAt(source, 'Told"'), 'string', 'an escaped quote does not end a raw string');
  assert.equal(kindAt(source, 'TOLDNAME'), 'string');
  assert.equal(kindAt(source, 'TOLDPATH'), 'string');
  assert.equal(kindAt(source, 'Told/Child'), 'nodePath');
  assert.equal(kindAt(source, 'Unique'), 'nodePath', 'a % in front of an operand names a node');
  assert.equal(kindAt(source, 'QuotedNode'), 'nodePath');
  assert.equal(kindAt(source, 'LOUD'), 'code', 'a % after an operand takes a remainder');
  assert.equal(
    kindAt(source, 'Returned'),
    'nodePath',
    'a % after a keyword taking an expression names a node',
  );
  assert.equal(kindAt(source, 'Told in a block'), 'string');
  assert.equal(kindAt(source, 'Told.new'), 'code', 'the block string ends where its fence does');

  // A string literal spans lines in either quote form, so the cases below it are still declared.
  for (const quote of ['"', "'"]) {
    const suite = [
      'extends GdUnitTestSuite',
      '',
      'func test_a() -> void:',
      `\tassert_array(x).override_failure_message(${quote}`,
      `${quote}.join(x)).is_empty()`,
      '',
      'func test_b() -> void:',
      '\tpass',
      '',
      'func test_c() -> void:',
      '\tpass',
      '',
    ].join('\n');
    assert.deepEqual(
      scriptShapeOf(suite)
        .body.declarations.filter((one) => one.kind === 'func')
        .map((one) => one.name),
      ['test_a', 'test_b', 'test_c'],
      `a ${quote} string spanning two lines should not hide the cases after it`,
    );
  }

  const uses = occurrencesOf('var Told := 1\nx.Told\nx\n\t.Told\nclass_name Told\nTold.new()', 'Told');
  assert.deepEqual(
    uses.map((one) => [one.afterDot, one.declaredAs]),
    [
      [false, 'var'],
      [true, null],
      [true, null],
      [false, 'class_name'],
      [false, null],
    ],
    'a member after a dot, across a line break too, and a declaration are each told apart',
  );

  const shape = scriptShapeOf(
    [
      '@icon("res://i.svg") @abstract class_name Told extends "res://base.gd"',
      '',
      'enum Tone {',
      '\tSOFT,',
      '',
      '\tHARD = 2,',
      '}',
      'enum { LOUD }',
      '@export_range(0, 10) var level: int = 0',
      'static func make() -> Told:',
      '\treturn null',
      '',
      'class Inner extends Told:',
      '\tfunc say() -> void:',
      '\t\tpass',
      '\tvar depth: int',
      '',
      'func again() -> void:',
      '\tvar local := 1',
    ].join('\n'),
  );
  assert.equal(shape.className?.name, 'Told', 'annotations sharing the line do not hide the class_name');
  assert.equal(shape.body.extendsAs, '"res://base.gd"');
  assert.deepEqual(
    shape.body.declarations.map((one) => `${one.kind} ${one.name}`),
    [
      'enum Tone',
      'enumValue SOFT',
      'enumValue HARD',
      'enumValue LOUD',
      'var level',
      'func make',
      'class Inner',
      'func again',
    ],
    'a blank line inside an enum keeps its values, and a local is not a member',
  );
  assert.deepEqual(
    shape.body.inner.map((one) => [one.name, one.extendsAs, one.declarations.map((each) => each.name)]),
    [['Inner', 'Told', ['say', 'depth']]],
  );
}

/** The 1-based line of the first line of [param file] in the fixture holding [param needle]. */
function fixtureLine(file: string, needle: string, nth = 0): number {
  const lines = (RENAME_FIXTURE[file] ?? '').split('\n');
  const found = lines
    .map((line, index) => (line.includes(needle) ? index + 1 : 0))
    .filter((line) => line > 0);
  const line = found[nth];
  assert.ok(line !== undefined, `${file} holds ${needle}`);
  return line;
}

/**
 * A long line is quoted around the name, under changed and under leftAlone. Reported from a member
 * rename in a game that keeps a file of one JSON record a line. Three records naming the word came
 * back whole under leftAlone, the longest eight thousand characters.
 */
export async function testALongLineIsQuotedAroundTheName(): Promise<void> {
  const project = renameProject();
  try {
    mkdirSync(join(project, 'records'));
    writeFileSync(join(project, 'records', '.gdignore'), '');
    writeFileSync(
      join(project, 'records', 'entries.json'),
      `{"note": "${'x'.repeat(990)} Told ${'y'.repeat(1000)}"}\n`,
    );
    const padding = 'p'.repeat(400);
    writeFileSync(
      join(project, 'long.gd'),
      `extends Node\n\nvar held: Told = null; var pad := "${padding}"\n`,
    );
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
    const record = asArray(get(outcome.report, 'leftAlone')).find(
      (one) => get(one, 'file') === 'res://records/entries.json',
    );
    // The word is at 1001 of the trimmed line, so the quote starts 80 before it.
    assert.equal(
      get(record, 'text'),
      `...${'x'.repeat(79)} Told ${'y'.repeat(155)}...`,
      JSON.stringify(get(outcome.report, 'leftAlone')),
    );
    const changed = asArray(get(outcome.report, 'changed')).find(
      (one) => get(one, 'file') === 'res://long.gd',
    );
    assert.deepEqual(
      asArray(get(changed, 'lines')).map((one) => get(one, 'text')),
      [`${`var held: Phrasing = null; var pad := "${padding}`.slice(0, 240)}...`],
      JSON.stringify(changed),
    );
    // A short line is quoted whole, as it always was.
    assert.ok(
      asArray(get(outcome.report, 'changed')).some((one) =>
        asArray(get(one, 'lines')).some((line) => get(line, 'text') === 'class_name Phrasing'),
      ),
      JSON.stringify(get(outcome.report, 'changed')),
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
  // A move quotes what it left alone around the path it moved.
  const moving = moveProject();
  try {
    mkdirSync(join(moving, 'records'));
    writeFileSync(join(moving, 'records', '.gdignore'), '');
    writeFileSync(
      join(moving, 'records', 'entries.json'),
      `{"note": "${'x'.repeat(990)} res://scenes/hero.tscn ${'y'.repeat(1000)}"}\n`,
    );
    const outcome = planFileMove(moving, join(moving, 'scenes/hero.tscn'), join(moving, 'actors/hero.tscn'));
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const record = asArray(get(outcome.report, 'leftAlone')).find(
      (one) => get(one, 'file') === 'res://records/entries.json',
    );
    assert.equal(
      get(record, 'text'),
      `...${'x'.repeat(79)} res://scenes/hero.tscn ${'y'.repeat(137)}...`,
      JSON.stringify(get(outcome.report, 'leftAlone')),
    );
  } finally {
    rmSync(moving, { recursive: true, force: true });
  }
}

/**
 * A class rename changes every use the engine makes of the name and nothing else, and names each
 * place it left alone. Every way the word occurs without being a use is in the fixture: prose in a
 * doc comment and a comment, a string, a node path, a member after a dot, a script declaring a
 * variable of the same name, a node named like the class, and a file that is not code.
 */
export async function testARenamedClassChangesItsUsesAndLeavesItsWords(): Promise<void> {
  const project = renameProject();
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
    assert.deepEqual(
      changed,
      [
        'res://data.tres:1',
        'res://loud.gd:2',
        'res://loud.gd:3',
        `res://told.gd:1`,
        `res://user.gd:${fixtureLine('user.gd', 'var typed')}`,
        `res://user.gd:${fixtureLine('user.gd', 'var kept')}`,
      ].toSorted(),
      'the declaration, extends, doc links, typed uses and the class a resource records',
    );
    assert.deepEqual(
      left,
      [
        'res://loud.gd:5:comment',
        `res://main.tscn:${fixtureLine('main.tscn', 'name="Told"')}:scene`,
        `res://main.tscn:${fixtureLine('main.tscn', 'from="Told"')}:scene`,
        'res://notes.md:1:text',
        'res://shadow.gd:3:code',
        `res://shadow.gd:${fixtureLine('shadow.gd', 'return Told')}:code`,
        'res://told.gd:3:doc',
        `res://user.gd:${fixtureLine('user.gd', 'find_children')}:string`,
        `res://user.gd:${fixtureLine('user.gd', 'print(')}:nodePath`,
        `res://user.gd:${fixtureLine('user.gd', 'print(')}:code`,
        `res://user.gd:${fixtureLine('user.gd', 'Holder.Told')}:doc`,
        `res://user.gd:${fixtureLine('user.gd', 'var kept')}:nodePath`,
      ].toSorted(),
      'every other occurrence is answered, each as what the tokenizer makes of its place',
    );
    // The line also holds an edit, and is quoted as it reads under changed rather than as it read.
    assert.deepEqual(
      asArray(get(outcome.report, 'leftAlone'))
        .filter((one) => get(one, 'line') === fixtureLine('user.gd', 'var kept'))
        .map((one) => get(one, 'text')),
      ['var kept: Phrasing = $Told'],
      JSON.stringify(get(outcome.report, 'leftAlone')),
    );
    assert.deepEqual(
      get(outcome.report, 'leftAloneInProse'),
      [
        { file: 'res://loud.gd', kind: 'comment', lines: [5] },
        { file: 'res://notes.md', kind: 'text', lines: [1] },
        { file: 'res://told.gd', kind: 'doc', lines: [3] },
        { file: 'res://user.gd', kind: 'doc', lines: [fixtureLine('user.gd', 'Holder.Told')] },
      ],
      'a comment, a documentation line and a line of a text file are given by file and line, not quoted',
    );
    assert.ok(
      !asArray(get(outcome.report, 'leftAlone')).some(
        (one) =>
          ['comment', 'doc', 'string', 'text'].includes(text(get(one, 'kind'))) &&
          get(one, 'why') === undefined,
      ),
      'and none of them is also quoted under leftAlone',
    );
    // Each list counted on its own beside the total, so the total is not read against the quoted
    // list a fraction its size as entries gone missing.
    const counted = asObject(get(outcome.report, 'summary', 'leftAlone'));
    assert.deepEqual(counted, {
      total: 12,
      quoted: asArray(get(outcome.report, 'leftAlone')).length,
      inProse: 4,
      otherSymbols: 0,
    });
    assert.equal(asNumber(get(counted, 'quoted')) + 4, 12, 'the lists add up to the total');
    const why = asArray(get(outcome.report, 'leftAlone'))
      .filter((one) => text(get(one, 'file')) === 'res://shadow.gd')
      .map((one) => text(get(one, 'why')));
    assert.ok(
      why.every((said) => said.includes('declares something of its own named Told')),
      `the shadowing script's uses say why they were left: ${JSON.stringify(why)}`,
    );

    applyRewrites(outcome.rewrites);
    const loud = readFileSync(join(project, 'loud.gd'), 'utf8');
    assert.match(loud, /^extends Phrasing$/m);
    assert.match(loud, /## A \[Phrasing\] that shouts: \[method Phrasing\.say\], \[method Loud\.say\]\./);
    assert.match(loud, /# Told, because it is the whole of what Loud says\./, 'the comment keeps its word');
    assert.match(readFileSync(join(project, 'data.tres'), 'utf8'), /script_class="Phrasing"/);
    assert.equal(readFileSync(join(project, 'shadow.gd'), 'utf8'), RENAME_FIXTURE['shadow.gd']);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

const ESCN_SCENE = [
  '[gd_scene load_steps=3 format=3]',
  '',
  '[ext_resource type="Script" path="res://told.gd" id="1"]',
  '[sub_resource type="Resource" id="Resource_1"]',
  'script = ExtResource("1")',
  'level = 8',
  '',
  '[node name="Told" type="Node3D"]',
  'script = ExtResource("1")',
  'level = 9',
  '',
].join('\n');

const ESCN_RESOURCE = [
  '[gd_resource type="Resource" script_class="Told" load_steps=2 format=3]',
  '',
  '[ext_resource type="Script" path="res://told.gd" id="1"]',
  '',
  '[resource]',
  'script = ExtResource("1")',
  '',
].join('\n');

/**
 * An `.escn` is Godot's text scene format, so a class rename rewrites its `script_class` and a
 * variable rename its stored property, and a mention of the name in it reads `scene`.
 */
export async function testAnEscnFollowsAClassAndAVarRename(): Promise<void> {
  const rename = async (
    project: string,
    symbol: string,
    newName: string,
  ): Promise<Record<string, unknown>> => {
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol,
        newName,
        newScriptPath: null,
      },
      {
        namesTaken: engineSaying(),
        references: async (absolute, _text, position) =>
          await Promise.resolve(symbol === 'level' ? [{ file: absolute, ...position }] : []),
        definitions: async () => await Promise.resolve([]),
      },
    );
    assert.ok(outcome.ok, `the rename was refused: ${JSON.stringify(outcome)}`);
    applyRewrites(outcome.rewrites);
    return outcome.report;
  };
  const project = renameProjectWith({ 'models/scene.escn': ESCN_SCENE, 'models/res.tres': ESCN_RESOURCE });
  try {
    const classReport = await rename(project, 'Told', 'Phrasing');
    assert.equal(
      readFileSync(join(project, 'models/res.tres'), 'utf8'),
      ESCN_RESOURCE.replace('script_class="Told"', 'script_class="Phrasing"'),
      'the class a resource records follows',
    );
    assert.equal(
      readFileSync(join(project, 'models/scene.escn'), 'utf8'),
      ESCN_SCENE,
      'a class rename leaves the .escn as it was',
    );
    assert.ok(
      renameReadings(classReport).left.includes(
        `res://models/scene.escn:${ESCN_SCENE.split('\n').findIndex((line) => line.includes('name="Told"')) + 1}:scene`,
      ),
      `a mention in an .escn reads scene: ${JSON.stringify(get(classReport, 'leftAlone'))}`,
    );
    await rename(project, 'level', 'power');
    assert.equal(
      readFileSync(join(project, 'models/scene.escn'), 'utf8'),
      ESCN_SCENE.replaceAll('level = ', 'power = '),
      'a stored property of a sub-resource and of a node follows',
    );
    assert.equal(
      readFileSync(join(project, 'models/res.tres'), 'utf8'),
      ESCN_RESOURCE.replace('script_class="Told"', 'script_class="Phrasing"'),
      'a resource with no such property is left as it was',
    );
    const probe = [
      'extends SceneTree',
      '',
      'func _init() -> void:',
      '\tvar node: Node = (load("res://models/scene.escn") as PackedScene).instantiate()',
      '\tprint("ESCN_POWER=", node.get("power"))',
      '\tquit()',
      '',
    ].join('\n');
    writeFileSync(join(project, 'probe.gd'), probe);
    const godot = process.env['GODOT_PATH'];
    if (godot === undefined) {
      assert.ok(
        !process.env['GDHARNESS_REQUIRE_GODOT'],
        'GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH is not',
      );
    } else {
      spawnSyncHidden(godot, ['--headless', '--path', project, '--import'], {
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.match(
        engineProbe(project) ?? '',
        /ESCN_POWER=9/,
        'the renamed property still loads from the .escn',
      );
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A class rename leaves a name that does not mean the class: a dictionary key written bare, a
 * member a script inherits, and a parameter. A call's argument and a list's entry are the class.
 */
export async function testAClassRenameLeavesKeysInheritedMembersAndParameters(): Promise<void> {
  const project = renameProject();
  const files: Record<string, string> = {
    'keys.gd': [
      'extends Node',
      '',
      'var table := {Told = 1, other = 2}',
      'var later := {',
      '\tother = 1,',
      '\tTold = 2,',
      '}',
      'var listed := [1, Told == null]',
      'var named := str(Told)',
      '',
    ].join('\n'),
    'holder.gd': ['extends Node', '', 'const Told := 7', ''].join('\n'),
    'heir.gd': ['extends "res://holder.gd"', '', 'func f() -> int:', '\treturn Told + 1', ''].join('\n'),
    'params.gd': [
      'extends Node',
      '',
      'func h(Told: int) -> int:',
      '\treturn Told + 1',
      '',
      '',
      'var lam := func(a: int, Told: int) -> int: return a + Told',
      '',
    ].join('\n'),
  };
  const lineOf = (file: string, needle: string): number =>
    (files[file] ?? '').split('\n').findIndex((line) => line.includes(needle)) + 1;
  try {
    for (const [name, body] of Object.entries(files)) {
      writeFileSync(join(project, name), body);
    }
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
    const ours = (lines: readonly string[]): string[] =>
      lines.filter((one) => Object.keys(files).some((file) => one.startsWith(`res://${file}:`)));
    assert.deepEqual(
      ours(changed),
      [`res://keys.gd:${lineOf('keys.gd', 'listed')}`, `res://keys.gd:${lineOf('keys.gd', 'named')}`],
      'a list entry and a call argument are the class',
    );
    const why = (file: string, line: number): string =>
      asArray(get(outcome.report, 'leftAlone'))
        .filter((one) => get(one, 'file') === `res://${file}` && get(one, 'line') === line)
        .map((one) => text(get(one, 'why')))
        .join(' | ');
    for (const needle of ['table', '\tTold = 2']) {
      const line = lineOf('keys.gd', needle);
      assert.match(
        why('keys.gd', line),
        /\{Told = \.\.\.\} writes the string "Told" as a dictionary key, not the class/,
        `keys.gd:${line}`,
      );
    }
    assert.match(
      why('heir.gd', 4),
      /a class this script inherits from declares something named Told/,
      'an inherited constant is left',
    );
    for (const line of [3, 4, 7]) {
      assert.match(
        why('params.gd', line),
        /this script declares something of its own named Told/,
        `a parameter, a function's or a lambda's, is left: params.gd:${String(line)}`,
      );
    }
    assert.ok(left.includes('res://holder.gd:3:code'), `the constant itself is left: ${left.join(', ')}`);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A rename onto a name that is already something is refused, naming what it is, for every kind of
 * taken: another class, an autoload, an identifier in code, and what the engine says. So is a
 * member the engine declares, and a new member name already declared in the class's chain.
 */
export async function testARenameRefusesANameAlreadyTaken(): Promise<void> {
  const project = renameProject();
  const ask = async (
    symbol: string,
    newName: string,
    taken: Record<string, { as?: string[]; declaredBy?: string }> = {},
    script = 'told.gd',
  ): Promise<string> => {
    const outcome = await renameSymbol(
      { projectPath: project, scriptPath: join(project, script), symbol, newName, newScriptPath: null },
      {
        namesTaken: engineSaying(taken),
        references: async () => await Promise.resolve([]),
        definitions: async () => await Promise.resolve([]),
      },
    );
    assert.ok(!outcome.ok, `${symbol} to ${newName} was not refused`);
    return `${outcome.reason} ${(outcome.conflicts ?? []).join('; ')}`;
  };
  try {
    assert.match(await ask('Told', 'Loud'), /Loud is already the class_name of res:\/\/loud\.gd/);
    assert.match(await ask('Told', 'Speaker'), /Speaker is already an autoload in project\.godot/);
    assert.match(
      await ask('Told', 'TOLD_SCRIPT'),
      /TOLD_SCRIPT is already used in code at res:\/\/user\.gd:3/,
    );
    // `var typed: Told = Told.new()` uses it twice on one line, which is one place to look.
    const onto = await ask('Loud', 'Told', {}, 'loud.gd');
    assert.equal(onto.match(/Told is already used in code at res:\/\/user\.gd:7(?!\d)/g)?.length, 1, onto);
    assert.match(await ask('Told', 'Node', { Node: { as: ['a native class'] } }), /Node is a native class/);
    assert.match(await ask('Told', 'func'), /func is not a name GDScript accepts/);
    assert.match(await ask('Told', 'Told'), /already called Told/);
    assert.match(
      await ask('say', '_ready', { _ready: { declaredBy: 'Node' } }),
      /_ready is declared by the engine's Node, which this class inherits from/,
    );
    assert.match(
      await ask('level', 'name', { level: { declaredBy: 'Node' } }),
      /level is declared by the engine's Node/,
    );
    // say is declared in both scripts and called bare in both, and those calls are the member's own.
    const declaredAndCalled = await ask('level', 'say');
    assert.match(declaredAndCalled, /say is already declared in res:\/\/told\.gd/);
    assert.doesNotMatch(declaredAndCalled, /used in code/, 'a declared member is not also a local');
    // again is declared in told.gd only and called bare in loud.gd, which inherits it.
    const inherited = await ask('level', 'again');
    assert.match(inherited, /again is already declared in res:\/\/told\.gd/);
    assert.doesNotMatch(inherited, /used in code/, 'an inherited member is not a local either');
    const declared = await ask('level', 'shout');
    assert.match(declared, /shout is already declared in res:\/\/loud\.gd/);
    assert.doesNotMatch(declared, /used in code/, 'a declaration is named once, as a declaration');
    // A parameter of the class's own method and of its subclass's override would shadow the member.
    // other.gd's class has a parameter of the same name and does not inherit it.
    const shadowing = await ask('level', 'times');
    assert.match(
      shadowing,
      new RegExp(
        `times is already used in code in a class that declares or inherits level, as a local, a parameter or another name the renamed variable would shadow or be shadowed by, at res://loud\\.gd:${fixtureLine('loud.gd', 'func say')}, res://loud\\.gd:${fixtureLine('loud.gd', 'super.say')}, res://told\\.gd:${fixtureLine('told.gd', 'func say')}, res://told\\.gd:${fixtureLine('told.gd', 'repeat(times)')}$`,
      ),
    );
    assert.doesNotMatch(shadowing, /other\.gd/, 'a class not inheriting the member is not named');
    assert.match(
      await ask('nothing', 'something'),
      /declares no nothing at its top level\. What it declares there: Told, spoken, level, say, again/,
    );
    const escaping = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol: 'Told',
        newName: 'Phrasing',
        newScriptPath: join(project, '..', 'escaped.gd'),
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(
      !escaping.ok && escaping.reason.includes('must be a .gd path inside the project'),
      `a move out of the project is refused: ${JSON.stringify(escaping)}`,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * The engine's answer is read by the name asked, so a name every plain object carries finds
 * nothing in an answer that lacks it, and finds what the engine said when it names it.
 */
export async function testANameOnEveryObjectIsReadOnlyFromTheEnginesAnswer(): Promise<void> {
  const project = renameProject();
  try {
    const ask = async (symbol: string, newName: string, namesTaken: RenameServices['namesTaken']) =>
      await renameSymbol(
        { projectPath: project, scriptPath: join(project, 'told.gd'), symbol, newName, newScriptPath: null },
        { namesTaken, ...NO_LANGUAGE_SERVER },
      );
    const silent: RenameServices['namesTaken'] = async () => await Promise.resolve({});
    for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      const outcome = await ask('Told', name, silent);
      assert.ok(outcome.ok, `${name} is free when the engine names nothing: ${JSON.stringify(outcome)}`);
    }
    const named = await ask(
      'Told',
      'constructor',
      async () => await Promise.resolve({ constructor: { as: ['a native class'], declaredBy: null } }),
    );
    assert.ok(!named.ok, 'an engine that does name it is believed');
    assert.match(JSON.stringify(named), /constructor is a native class/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * Language server answers for the rename fixture, shaped as Godot 4.7.2 gave them when measured:
 * - the references of the method's own declaration include the override's declaration and its
 *   call to super, and miss the override's own uses, which only an ask at one of them returns
 * - a word in a comment or a string is resolved by name
 * - a call on a value of unknown type is answered with every declaration of the name.
 */
function fakeLanguageServer(project: string): Pick<RenameServices, 'references' | 'definitions'> {
  const at = (
    file: string,
    needle: string,
    within: string,
  ): { file: string; line: number; character: number } => {
    const line = fixtureLine(file, needle) - 1;
    const text_ = (RENAME_FIXTURE[file] ?? '').split('\n')[line] ?? '';
    return { file: join(project, file), line, character: text_.indexOf(needle) + needle.indexOf(within) };
  };
  const key = (place: { file: string; line: number; character: number }): string =>
    `${place.file.replace(/\\/g, '/').toLowerCase()}:${place.line}:${place.character}`;
  const toldSay = at('told.gd', 'func say', 'say');
  const loudSay = at('loud.gd', 'func say', 'say');
  const otherSay = at('other.gd', 'func say', 'say');
  const methodSet = [
    toldSay,
    at('told.gd', '[method say]', 'say'),
    at('told.gd', '# say it', 'say'),
    at('told.gd', '\tsay(2)', 'say'),
    at('told.gd', 'call("say"', 'say'),
    loudSay,
    at('loud.gd', 'super.say', 'say'),
    at('user.gd', 'typed.say', 'say'),
  ];
  const overrideSet = [at('loud.gd', '\tsay(1)', 'say')];
  const references = new Map<string, { file: string; line: number; character: number }[]>([
    [key(toldSay), methodSet],
    [key(at('loud.gd', '\tsay(1)', 'say')), overrideSet],
    [key(otherSay), [otherSay]],
    [key(at('told.gd', 'var level', 'level')), [at('told.gd', 'var level', 'level')]],
    [
      key(at('told.gd', 'signal spoken', 'spoken')),
      [at('told.gd', 'signal spoken', 'spoken'), at('told.gd', 'spoken.emit', 'spoken')],
    ],
  ]);
  const definitions = new Map<string, { file: string; line: number; character: number }[]>([
    [key(at('loud.gd', '\tsay(1)', 'say')), [loudSay]],
    [key(otherSay), [otherSay]],
    [key(at('user.gd', 'get_node("X").say', 'say')), [toldSay, otherSay]],
  ]);
  return {
    references: async (absolute, _text, position) =>
      await Promise.resolve(references.get(key({ file: absolute, ...position })) ?? []),
    definitions: async (absolute, _text, position) =>
      await Promise.resolve(definitions.get(key({ file: absolute, ...position })) ?? []),
  };
}

/**
 * A member rename follows what the language server resolves, an override and its own uses
 * included, and changes what scenes and resources record by the member's name on nodes whose
 * script inherits it, and nowhere else.
 */
export async function testAMemberRenameFollowsWhatTheLanguageServerResolves(): Promise<void> {
  const project = renameProject();
  const rename = async (
    symbol: string,
    newName: string,
  ): Promise<{ changed: string[]; left: string[]; report: Record<string, unknown>; order: string[] }> => {
    const outcome = await renameSymbol(
      { projectPath: project, scriptPath: join(project, 'told.gd'), symbol, newName, newScriptPath: null },
      { namesTaken: engineSaying(), ...fakeLanguageServer(project) },
    );
    assert.ok(outcome.ok, `${symbol} was refused: ${JSON.stringify(outcome)}`);
    return { ...renameReadings(outcome.report), report: outcome.report, order: outcome.scriptsInOrder };
  };
  try {
    const say = await rename('say', 'utter');
    assert.deepEqual(
      say.changed,
      [
        'res://loud.gd:3',
        `res://loud.gd:${fixtureLine('loud.gd', 'func say')}`,
        `res://loud.gd:${fixtureLine('loud.gd', 'super.say')}`,
        `res://loud.gd:${fixtureLine('loud.gd', '\tsay(1)')}`,
        'res://told.gd:3',
        `res://told.gd:${fixtureLine('told.gd', 'func say')}`,
        `res://told.gd:${fixtureLine('told.gd', '\tsay(2)')}`,
        `res://user.gd:${fixtureLine('user.gd', 'typed.say')}`,
        `res://main.tscn:${fixtureLine('main.tscn', 'from="Told"')}`,
      ].toSorted(),
      'the override and its own call, doc links through either class, and the connection to a node running the subclass',
    );
    assert.deepEqual(get(say.report, 'overridesRenamed'), ['res://loud.gd']);
    // One walk of the project, at the declaration, and a definition at each other use in code that
    // could be the member: the override's bare call and the call on a value of unknown type. The
    // other class's method is bare in a file where nothing inherits the member, and is not asked
    // about. Settling each with its own references cost a walk per symbol, one per common local.
    assert.equal(get(say.report, 'languageServer', 'references', 'asked'), 1, JSON.stringify(say.report));
    assert.equal(get(say.report, 'languageServer', 'definitions', 'asked'), 2);
    assert.equal(typeof get(say.report, 'languageServer', 'references', 'ms'), 'number');
    // Reloaded in this order by an open editor, which checks each script against the copies it holds
    // of what it uses: the declaring class, then its override, which sorts before it by name and
    // would be checked against the old method, then the script that only calls it.
    assert.deepEqual(say.order, ['res://told.gd', 'res://loud.gd', 'res://user.gd']);
    const loudDoc = asArray(get(say.report, 'changed'))
      .filter((file) => text(get(file, 'file')) === 'res://loud.gd')
      .flatMap((file) => asArray(get(file, 'lines')))
      .find((line) => asNumber(get(line, 'line')) === 3);
    assert.equal(
      text(get(loudDoc, 'text')),
      '## A [Told] that shouts: [method Told.utter], [method Loud.utter].',
      'a doc link through the class and one through the subclass are both renamed',
    );
    assert.deepEqual(
      say.left,
      [
        `res://main.tscn:${fixtureLine('main.tscn', 'from="Plain"')}:scene`,
        `res://other.gd:${fixtureLine('other.gd', 'func say')}:code`,
        `res://told.gd:${fixtureLine('told.gd', '# say it')}:comment`,
        `res://told.gd:${fixtureLine('told.gd', 'call("say"')}:string`,
        `res://user.gd:${fixtureLine('user.gd', 'get_node')}:code`,
      ].toSorted(),
      'another class with the same method, a call on a value of unknown type, and what the server resolved by name in a comment or a string',
    );
    const resolvedComment = asArray(get(say.report, 'leftAlone')).find(
      (one) => text(get(one, 'kind')) === 'comment',
    );
    assert.match(
      text(get(resolvedComment, 'why')),
      /the language server resolved this word to the method, but it is inside a comment, which no rename changes: read it, and change the word by hand if it names the method/,
      'a comment the server resolved is quoted with its why rather than given as a line',
    );

    const level = await rename('level', 'depth');
    assert.deepEqual(
      level.changed,
      [
        'res://data.tres:7',
        `res://main.tscn:${fixtureLine('main.tscn', 'level = 4')}`,
        `res://main.tscn:${fixtureLine('main.tscn', 'level = 5')}`,
        `res://told.gd:${fixtureLine('told.gd', 'var level')}`,
      ].toSorted(),
      'the value saved on a node running a subclass, on an instance of a scene whose root runs the class by UID, and on a resource',
    );
    assert.deepEqual(level.left, [`res://main.tscn:${fixtureLine('main.tscn', 'level = 6')}:scene`]);

    const spoken = await rename('spoken', 'uttered');
    assert.ok(
      spoken.changed.includes(`res://main.tscn:${fixtureLine('main.tscn', 'from="Told"')}`) &&
        !spoken.changed.includes(`res://main.tscn:${fixtureLine('main.tscn', 'from="Plain"')}`),
      `a connection is renamed by its emitter: ${JSON.stringify(spoken)}`,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A class used at the start of a statement is a use when the comment line above it ends in a full
 * stop. What comes before the name is read with comments blanked, so the stop is not taken for the
 * dot of a member access on the line below.
 */
export async function testAUseUnderACommentEndingInAFullStopIsRenamed(): Promise<void> {
  const maker = [
    'extends Node',
    '',
    '',
    'func make() -> void:',
    '\t# Built here.',
    '\tTold.new().say(1)',
    '',
  ].join('\n');
  const project = renameProjectWith({ 'maker.gd': maker });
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
    assert.ok(
      changed.includes('res://maker.gd:6'),
      `the use under the comment is changed: ${JSON.stringify(changed)}`,
    );
    assert.ok(
      !left.some((one) => one.startsWith('res://maker.gd:')),
      `nothing in maker.gd is left alone: ${JSON.stringify(left)}`,
    );
    applyRewrites(outcome.rewrites);
    assert.equal(
      readFileSync(join(project, 'maker.gd'), 'utf8'),
      maker.replace('\tTold.new()', '\tPhrasing.new()'),
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A doc link wrapped across two `##` lines is one link, as Godot joins a documentation comment's
 * lines before reading it, so its second half is renamed for a class and for a member alike.
 */
export async function testADocLinkWrappedAcrossLinesIsRenamedWhole(): Promise<void> {
  const wrapped = [
    'extends Node',
    '## Holds a [constant',
    '## Told.LOUD] beside a [method',
    '## Told.say] link.',
    '',
  ];
  const project = renameProjectWith({ 'wrapped.gd': wrapped.join('\n') });
  try {
    const rename = async (symbol: string, newName: string): Promise<string[]> => {
      const outcome = await renameSymbol(
        { projectPath: project, scriptPath: join(project, 'told.gd'), symbol, newName, newScriptPath: null },
        { namesTaken: engineSaying(), ...fakeLanguageServer(project) },
      );
      assert.ok(outcome.ok, `${symbol} was refused: ${JSON.stringify(outcome)}`);
      return asArray(get(outcome.report, 'changed'))
        .filter((file) => text(get(file, 'file')) === 'res://wrapped.gd')
        .flatMap((file) => asArray(get(file, 'lines')))
        .map((line) => `${asNumber(get(line, 'line'))}: ${text(get(line, 'text'))}`);
    };
    assert.deepEqual(
      await rename('Told', 'Phrasing'),
      ['3: ## Phrasing.LOUD] beside a [method', '4: ## Phrasing.say] link.'],
      'the class named on the lines after two links open',
    );
    assert.deepEqual(
      await rename('say', 'utter'),
      ['4: ## Told.utter] link.'],
      'the member named on the line after its link opens',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A member named like a common local is not asked about where it cannot be the member, and what is
 * certainly another symbol is given by file and line rather than quoted. A bare name in a file where
 * nothing inherits the member is that class's own. A call the language server resolves to one other
 * declaration is that declaration's. A call on a value of unknown type may still be the member, and
 * stays quoted. Downstream, a member named `found` was asked about 1176 times for three uses and
 * answered in 309 kilobytes.
 */
export async function testAMemberNamedLikeALocalIsNotAskedAboutWhereItCannotBe(): Promise<void> {
  const caller = [
    'extends Node',
    '',
    'var spare: Node = null',
    '',
    '',
    'func poke() -> void:',
    '\tvar say: int = 1',
    '\tprint(say)',
    '\tprint(spare.say(3))',
    '',
  ].join('\n');
  const project = renameProjectWith({ 'caller.gd': caller });
  try {
    const fake = fakeLanguageServer(project);
    const otherSay = fixtureLine('other.gd', 'func say') - 1;
    const asked: string[] = [];
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol: 'say',
        newName: 'utter',
        newScriptPath: null,
      },
      {
        namesTaken: engineSaying(),
        references: fake.references,
        definitions: async (absolute, source, position) => {
          asked.push(`${basename(absolute)}:${String(position.line + 1)}`);
          return basename(absolute) === 'caller.gd'
            ? await Promise.resolve([
                {
                  file: join(project, 'other.gd'),
                  line: otherSay,
                  character: (RENAME_FIXTURE['other.gd'] ?? '').split('\n')[otherSay]?.indexOf('say') ?? 0,
                },
              ])
            : await fake.definitions(absolute, source, position);
        },
      },
    );
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.ok(
      !asked.some((one) => one === 'caller.gd:7' || one === 'caller.gd:8' || one.startsWith('other.gd:')),
      `a bare name where nothing inherits the member is not asked about: ${JSON.stringify(asked)}`,
    );
    assert.ok(asked.includes('caller.gd:9'), `a call on a value is: ${JSON.stringify(asked)}`);
    // Each reason said once, with the files it covers under it.
    assert.deepEqual(get(outcome.report, 'leftAloneOtherSymbols'), [
      {
        why: NOT_INHERITED,
        files: [
          { file: 'res://caller.gd', lines: [7, 8] },
          { file: 'res://other.gd', lines: [fixtureLine('other.gd', 'func say')] },
        ],
      },
      { why: RESOLVED_ELSEWHERE, files: [{ file: 'res://caller.gd', lines: [9] }] },
    ]);
    const quotedCode = asArray(get(outcome.report, 'leftAlone'))
      .filter((one) => text(get(one, 'kind')) === 'code')
      .map((one) => `${text(get(one, 'file'))}:${String(asNumber(get(one, 'line')))}`);
    assert.deepEqual(
      quotedCode,
      [`res://user.gd:${String(fixtureLine('user.gd', 'get_node'))}`],
      'only the call on a value of unknown type, which may be the member, is quoted',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A language server that took the references request and did not answer in time is said to have
 * done that, with the limit, and is not answered as a missing editor: the advice for one sent a
 * caller to open an editor that was open.
 */
export async function testARenameThatOutrunsTheLanguageServerSaysWhichRequest(): Promise<void> {
  const project = renameProject();
  try {
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol: 'say',
        newName: 'utter',
        newScriptPath: null,
      },
      {
        namesTaken: engineSaying(),
        references: async () => await Promise.reject(new LSPTimeout('textDocument/references', 180_000)),
        definitions: async () => await Promise.resolve([]),
      },
    );
    assert.ok(!outcome.ok, 'nothing to rename from');
    assert.match(
      outcome.reason,
      /^The editor's language server took the textDocument\/references request for say and had not answered it after 180s, so nothing was renamed\. Godot answers a references request by looking for the name's text in every script/,
    );
    assert.ok(
      !(outcome.advice ?? []).some((one) => one.includes('editor_launch')),
      `it is not sent to open an editor: ${JSON.stringify(outcome.advice)}`,
    );
    assert.equal(readFileSync(join(project, 'told.gd'), 'utf8'), RENAME_FIXTURE['told.gd']);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A string that is the old name whole, a class's or a member's, names it the way find_children,
 * call or a list of type names takes it, which nothing renames and no compile checks. It is listed
 * first, with a why. A string holding the name among other words is plain.
 */
export async function testAStringThatIsTheNameWholeIsListedFirst(): Promise<void> {
  const caller = [
    'extends Node',
    '',
    'const ACCEPTED: Array[String] = ["Told"]',
    '',
    '',
    'func poke(node: Node) -> void:',
    '\tif node.has_method(&"say"):',
    '\t\tprint("Told you to say it")',
    '\tvar table := {"Told": 1, "say": 2}',
    '',
  ].join('\n');
  const project = renameProjectWith({ 'caller.gd': caller });
  try {
    const left = async (
      symbol: string,
      newName: string,
    ): Promise<{ line: number; kind: string; why: string; where: string }[]> => {
      const outcome = await renameSymbol(
        { projectPath: project, scriptPath: join(project, 'told.gd'), symbol, newName, newScriptPath: null },
        { namesTaken: engineSaying(), ...fakeLanguageServer(project) },
      );
      assert.ok(outcome.ok, `${symbol} was refused: ${JSON.stringify(outcome)}`);
      const entries = asArray(get(outcome.report, 'leftAlone')).map((one) => ({
        file: text(get(one, 'file')),
        line: asNumber(get(one, 'line')),
        kind: text(get(one, 'kind')),
        why: typeof get(one, 'why') === 'string' ? text(get(one, 'why')) : '',
      }));
      const firstPlain = entries.findIndex((one) => !(one.kind === 'string' && one.why !== ''));
      assert.ok(
        entries.slice(firstPlain).every((one) => !(one.kind === 'string' && one.why !== '')),
        `strings with a why come before everything else: ${JSON.stringify(entries)}`,
      );
      const prose = asArray(get(outcome.report, 'leftAloneInProse') ?? [])
        .filter((group) => text(get(group, 'file')) === 'res://caller.gd')
        .flatMap((group) =>
          asArray(get(group, 'lines')).map((line) => ({
            line: asNumber(line),
            kind: text(get(group, 'kind')),
            why: '',
            where: 'leftAloneInProse',
          })),
        );
      return [
        ...entries
          .filter((one) => one.file === 'res://caller.gd')
          .map(({ line, kind, why }) => ({ line, kind, why, where: 'leftAlone' })),
        ...prose,
      ];
    };

    const forClass = await left('Told', 'Phrasing');
    assert.deepEqual(
      forClass.map(({ line, kind }) => `${String(line)}:${kind}`),
      ['3:string', '8:string', '9:string'],
    );
    assert.match(forClass[0]?.why ?? '', /^the whole string is the class's name, as find_children's type/);
    assert.equal(forClass[0]?.where, 'leftAlone', 'quoted, since nothing compiles it');
    assert.equal(
      forClass[1]?.where,
      'leftAloneInProse',
      'a string with other words in it is a line of prose',
    );
    // The name whole as a dictionary key is the word as data, not a name handed to anything.
    assert.equal(forClass[2]?.where, 'leftAloneInProse', 'a dictionary key is a line of prose');

    const forMember = await left('say', 'utter');
    assert.deepEqual(
      forMember.map(({ line, kind }) => `${String(line)}:${kind}`),
      ['7:string', '8:string', '9:string'],
    );
    assert.equal(forMember[2]?.where, 'leftAloneInProse', 'for a member as well');
    assert.match(
      forMember[0]?.why ?? '',
      /^the whole string is the member's name, as call, connect, has_method/,
    );
    assert.equal(forMember[0]?.where, 'leftAlone');
    assert.equal(forMember[1]?.where, 'leftAloneInProse');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A rename leaving more grouped lines than an answer can carry answers with the quoted entries and
 * the counts, and hands every grouped line, with its text, to a file. A member named `found`
 * left 1886 such lines and answered past what the caller's client shows inline.
 */
export async function testALargeRenameAnswerPutsItsGroupedLinesInAFile(): Promise<void> {
  const many = LEFT_ALONE_ANSWER_LINES + 1;
  const notes = Array.from({ length: many }, (_, index) => `Told, line ${String(index)}.`).join('\n');
  const project = renameProjectWith({ 'many.md': `${notes}\n` });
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
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.equal(
      get(outcome.report, 'leftAloneInProse'),
      undefined,
      'the grouped lines are not in the answer',
    );
    assert.ok(
      asArray(get(outcome.report, 'leftAlone')).some((one) => text(get(one, 'kind')) === 'string'),
      'the quoted entries still are',
    );
    // The fixture's own four prose lines, each in a file of its own, and the new file's.
    assert.deepEqual(get(outcome.report, 'leftAloneDetail', 'inProse'), {
      files: 5,
      occurrences: many + 4,
    });
    const detail = outcome.detail;
    assert.ok(detail !== null, 'the lines are handed over to be written');
    const manyGroup = detail.leftAloneInProse.find((group) => group.file === 'res://many.md');
    assert.ok(manyGroup !== undefined, 'the new file is grouped');
    assert.equal(manyGroup.lines.length, many, 'every line');
    assert.deepEqual(manyGroup.lines[0], { line: 1, text: 'Told, line 0.' }, 'with its text');

    // Twelve in one go, several to a millisecond, each a file of its own.
    const written = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(() =>
      writeLeftAloneDetail(project, 'Told', detail),
    );
    assert.equal(new Set(written).size, 12, 'no two writes share a name');
    const directory = join(project, '.godot', 'gdharness-renames');
    assert.ok(
      written.every((one) => one.startsWith(directory)),
      JSON.stringify(written),
    );
    const kept = readdirSync(directory);
    assert.equal(kept.length, 10, `the newest ten are kept: ${JSON.stringify(kept)}`);
    assert.ok(existsSync(written[11] ?? ''), 'the one just written is among them');
    assert.deepEqual(JSON.parse(readFileSync(written[11] ?? '', 'utf8')), detail, 'whole');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * An answer keeps a list of numbers on one line and everything else as it was, and reads back as
 * the same value: one number to an indented line was over half of an 81,855-character answer.
 */
export function testAnAnswerKeepsNumberListsOnOneLine(): void {
  const value = {
    lines: [1, 22, 333],
    nested: [{ file: 'a.gd', lines: [4, 5] }],
    flags: [true, false, null],
    words: ['one', 'two'],
    tricky: '[\n  1,\n  2\n]',
    empty: [],
  };
  const written = answerJson(value);
  assert.deepEqual(JSON.parse(written), value, 'the same value');
  assert.match(written, /"lines": \[1, 22, 333\]/);
  assert.match(written, /"lines": \[4, 5\]/);
  assert.match(written, /"flags": \[true, false, null\]/);
  assert.match(written, /"words": \[\n {4}"one",\n {4}"two"\n {2}\]/, 'a list of strings keeps its lines');
  assert.match(written, /"file": "a\.gd"/);
}

/**
 * A script under a directory holding a `.gdignore` is not loaded by the engine, so it is not
 * changed, but its uses of the class and of the moved script's path are listed, not passed over.
 */
export async function testAnIgnoredFolderIsListedAndLeftUnchanged(): Promise<void> {
  const mod = ['extends "res://told.gd"', '', 'var made: Told = Told.new()', ''].join('\n');
  const project = renameProjectWith({ 'sdk/.gdignore': '', 'sdk/mod.gd': mod });
  try {
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol: 'Told',
        newName: 'Phrasing',
        newScriptPath: join(project, 'speech', 'phrasing.gd'),
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(outcome.ok, `the rename was refused: ${JSON.stringify(outcome)}`);
    const { changed, left } = renameReadings(outcome.report);
    assert.ok(changed.includes('res://told.gd:1'), `the declaration is changed: ${JSON.stringify(changed)}`);
    assert.ok(
      !changed.some((one) => one.startsWith('res://sdk/')),
      `nothing under sdk is changed: ${JSON.stringify(changed)}`,
    );
    assert.deepEqual(
      left.filter((one) => one.startsWith('res://sdk/')),
      ['res://sdk/mod.gd:1:ignored', 'res://sdk/mod.gd:3:ignored'],
      'the path the script moved from and the use of the class, each once',
    );
    const why = asArray(get(outcome.report, 'leftAlone'))
      .filter((one) => text(get(one, 'kind')) === 'ignored')
      .map((one) => text(get(one, 'why')));
    assert.equal(why.length, 2, `a line naming the class twice is listed once: ${JSON.stringify(why)}`);
    assert.ok(
      why.every((said) => said.includes('.gdignore')),
      `each says why it was left: ${JSON.stringify(why)}`,
    );
    applyRewrites(outcome.rewrites);
    assert.ok(existsSync(join(project, 'speech', 'phrasing.gd')), 'the script moved');
    assert.equal(readFileSync(join(project, 'sdk', 'mod.gd'), 'utf8'), mod);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A moved script is named by its new path everywhere a string names it, in the style it was
 * written, and its own relative paths still name the files they did.
 */
export async function testAMovedScriptIsNamedByItsNewPathEverywhere(): Promise<void> {
  const project = renameProject();
  // The project named through a link, so the path the caller gives and the one the file system
  // resolves differ, as an 8.3 short name and its long one do on a Windows runner. The target does
  // not exist yet, so it cannot be resolved itself, and read in the spelling given it was outside.
  const linked = `${project}-linked`;
  symlinkSync(project, linked, 'junction');
  try {
    writeFileSync(join(project, 'helper.gd'), 'extends Node\n');
    writeFileSync(
      join(project, 'told.gd'),
      `${RENAME_FIXTURE['told.gd']}\nconst HELPER := preload("helper.gd")\n`,
    );
    const outcome = await renameSymbol(
      {
        projectPath: linked,
        scriptPath: join(linked, 'told.gd'),
        symbol: 'Told',
        newName: 'Phrasing',
        newScriptPath: join(linked, 'words', 'phrasing.gd'),
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(outcome.ok, `the move was refused: ${JSON.stringify(outcome)}`);
    applyRewrites(outcome.rewrites);
    assert.ok(!existsSync(join(project, 'told.gd')) && !existsSync(join(project, 'told.gd.uid')));
    assert.equal(readFileSync(join(project, 'words', 'phrasing.gd.uid'), 'utf8'), 'uid://btold\n');
    const moved = readFileSync(join(project, 'words', 'phrasing.gd'), 'utf8');
    assert.match(moved, /^class_name Phrasing$/m);
    assert.match(
      moved,
      /preload\("\.\.\/helper\.gd"\)/,
      'a relative path in the moved script still names its file',
    );
    const user = readFileSync(join(project, 'user.gd'), 'utf8');
    assert.match(user, /preload\("res:\/\/words\/phrasing\.gd"\)/);
    assert.match(user, /preload\("words\/phrasing\.gd"\)/, 'a relative path stays relative');
    assert.match(
      readFileSync(join(project, 'project.godot'), 'utf8'),
      /Speaker="\*res:\/\/words\/phrasing\.gd"/,
    );
    assert.match(readFileSync(join(project, 'data.tres'), 'utf8'), /path="res:\/\/words\/phrasing\.gd"/);
    assert.match(
      readFileSync(join(project, 'notes.md'), 'utf8'),
      /res:\/\/told\.gd/,
      'prose keeps the old path',
    );
    assert.ok(
      asArray(get(outcome.report, 'leftAlone')).some(
        (one) =>
          text(get(one, 'file')) === 'res://notes.md' &&
          text(get(one, 'why')).includes('names res://told.gd'),
      ),
      'and says it did',
    );
  } finally {
    // The link alone, which removing as a directory would follow into the project.
    rmSync(linked, { force: true });
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A rename writes every file or none: one changed on disk since the plan was made stops it before
 * anything is written, and a write failing part of the way puts back the files already written.
 */
export async function testARenameWritesEveryFileOrNone(): Promise<void> {
  const project = renameProject();
  try {
    const plan = async (): Promise<Rewrite[]> => {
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
      assert.ok(outcome.ok);
      return outcome.rewrites;
    };
    const first = await plan();
    writeFileSync(join(project, 'user.gd'), `${RENAME_FIXTURE['user.gd']}# edited meanwhile\n`);
    assert.throws(() => {
      applyRewrites(first);
    }, /res:\/\/user\.gd changed on disk while the rename was being worked out, so nothing was written/);
    assert.equal(
      readFileSync(join(project, 'loud.gd'), 'utf8'),
      RENAME_FIXTURE['loud.gd'],
      'nothing was written',
    );

    const second = await plan();
    // A directory where the last file is to be written, which fails the write after the others.
    const last = second[second.length - 1];
    assert.ok(last !== undefined);
    const blocked = { ...last, writeTo: join(project, 'blocked', 'file.gd') };
    writeFileSync(join(project, 'blocked'), 'a file where a directory has to be');
    assert.throws(() => {
      applyRewrites([...second.slice(0, -1), blocked]);
    });
    for (const rewrite of second.slice(0, -1)) {
      assert.equal(readFileSync(rewrite.absolute, 'utf8'), rewrite.before, `${rewrite.path} was put back`);
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A rename with no editor, through the server and a real engine: the class renamed and its script
 * moved with the UID it had, the class cache naming the new class at the new path and not the old
 * one, every changed script compiling in a fresh engine, and the engine's own names refused. A
 * member rename has no language server to ask and says so rather than guessing from the text.
 */
export async function testARenameWithNoEditorLeavesTheCacheAndTheScriptsRight(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('rename without an editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rename-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rename-engine-rt-'));
  // A port nothing listens on, so the member rename cannot reach an editor of another project.
  const lspPort = await reservePort();
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Rename"\n',
  );
  writeFileSync(
    join(project, 'told.gd'),
    'class_name Told\nextends Node\n\nconst HELPER := preload("helper.gd")\n\n\nfunc _ready() -> void:\n\tpass\n\n\nfunc say(times: int) -> String:\n\treturn "x".repeat(times)\n',
  );
  writeFileSync(join(project, 'helper.gd'), 'extends RefCounted\n');
  writeFileSync(
    join(project, 'loud.gd'),
    'class_name Loud\nextends Told\n\n\nfunc shout() -> String:\n\treturn say(2) + Told.new().say(1)\n',
  );
  writeFileSync(
    join(project, 'user.gd'),
    'extends Node\n\nconst SCRIPT := preload("res://told.gd")\n\nvar typed: Told = SCRIPT.new()\n',
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(lspPort),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      // The silent server below never answers initialize, which is waited on this long. Nothing
      // else in the case reaches a language server that answers.
      GDHARNESS_LSP_INITIALIZE_TIMEOUT_MS: '2000',
    },
  });
  const rename = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'script_edit', arguments: { op: 'rename', projectPath: project, ...args } },
      240_000,
    );
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    const uid = readFileSync(join(project, 'told.gd.uid'), 'utf8');
    await server.initialize('rename-engine');

    // Its own name and a new path is a move of the script alone, which the file move makes. The
    // refusal said only that there was nothing to rename, and the caller had no way to move it.
    for (const [moving, said] of [
      [{}, 'Told is already called Told, so there is nothing to rename.'],
      [
        { newScriptPath: 'res://words/told.gd' },
        'Told is already called Told, so there is nothing to rename. resource_edit move moves the script alone, with every path in the project naming it.',
      ],
    ] as const) {
      assert.equal(
        textOf(await rename({ scriptPath: 'res://told.gd', symbol: 'Told', newName: 'Told', ...moving })),
        said,
      );
    }

    const renamed = parseTextContent(
      await rename({
        scriptPath: 'res://told.gd',
        symbol: 'Told',
        newName: 'Phrasing',
        newScriptPath: 'res://words/phrasing.gd',
      }),
    );
    assert.equal(get(renamed, 'ok'), true, `the rename did not settle: ${JSON.stringify(renamed)}`);
    assert.equal(get(renamed, 'written'), true);
    assert.equal(get(renamed, 'note'), undefined, 'a rename that settled has nothing to explain');
    assert.deepEqual(get(renamed, 'compiled', 'failed'), [], JSON.stringify(get(renamed, 'compiled')));
    assert.deepEqual(
      asArray(get(renamed, 'compiled', 'checked'))
        .map((one) => text(one))
        .toSorted(),
      ['res://loud.gd', 'res://user.gd', 'res://words/phrasing.gd'],
      'the moved script, its subclass and its user, each by name',
    );
    assert.equal(get(renamed, 'uidTable'), 'rebuilt by an import pass');
    // Measured from before the call: the import pass writes the cache ahead of the rebuild.
    assert.deepEqual(
      ['added', 'removed', 'changed'].map((key) => get(renamed, 'classCache', key)),
      [['Phrasing'], ['Told'], ['Loud']],
      `the subclass changes with the base it names: ${JSON.stringify(get(renamed, 'classCache'))}`,
    );
    assert.ok(!existsSync(join(project, 'told.gd')) && !existsSync(join(project, 'told.gd.uid')));
    assert.equal(
      readFileSync(join(project, 'words', 'phrasing.gd.uid'), 'utf8'),
      uid,
      'the UID moved with it',
    );
    const cache = readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8');
    assert.match(cache, /"class": &"Phrasing",[\s\S]*?"path": "res:\/\/words\/phrasing\.gd"/);
    assert.doesNotMatch(cache, /&"Told"/, 'the old name is gone from the cache');
    assert.match(
      readFileSync(join(project, 'loud.gd'), 'utf8'),
      /extends Phrasing\n[\s\S]*Phrasing\.new\(\)/,
    );
    assert.match(readFileSync(join(project, 'user.gd'), 'utf8'), /preload\("res:\/\/words\/phrasing\.gd"\)/);
    assert.match(
      readFileSync(join(project, 'words', 'phrasing.gd'), 'utf8'),
      /preload\("\.\.\/helper\.gd"\)/,
    );
    // What a fresh engine resolves the UID to, which is what a scene naming the script by its UID
    // loads: the engine's own table, not the sidecar.
    writeFileSync(
      join(project, 'probe.gd'),
      `extends SceneTree\n\n\nfunc _init() -> void:\n\tprint("UID PATH ", ResourceUID.get_id_path(ResourceUID.text_to_id("${uid.trim()}")))\n\tquit()\n`,
    );
    const probed = spawnSyncHidden(
      godotPath,
      ['--headless', '--path', project, '--script', 'res://probe.gd'],
      {
        encoding: 'utf8',
        timeout: 120_000,
      },
    );
    assert.match(probed.stdout, /UID PATH res:\/\/words\/phrasing\.gd/, `${probed.stdout}\n${probed.stderr}`);
    rmSync(join(project, 'probe.gd'));

    // A class renamed in place, beside a script naming it that does not compile for a reason of its
    // own: the cache is rebuilt to the new name, and the script is reported rather than passed.
    writeFileSync(
      join(project, 'broken.gd'),
      'extends Node\n\nvar held: Loud\n\n\nfunc f() -> void:\n\tnot_declared()\n',
    );
    const inPlace = parseTextContent(
      await rename({ scriptPath: 'res://loud.gd', symbol: 'Loud', newName: 'Shouter' }),
    );
    assert.equal(get(inPlace, 'ok'), false, JSON.stringify(inPlace));
    assert.equal(get(inPlace, 'written'), true);
    assert.match(
      text(get(inPlace, 'note')),
      /^The rename was written: every file under changed now reads as shown there and is left that way\. ok is false for what came after the write/,
      'a false ok beside the changed files says they were still written',
    );
    assert.match(readFileSync(join(project, 'loud.gd'), 'utf8'), /^class_name Shouter$/m);
    assert.deepEqual(
      get(inPlace, 'compiled', 'failed'),
      ['res://broken.gd'],
      JSON.stringify(get(inPlace, 'compiled')),
    );
    assert.deepEqual(
      get(inPlace, 'compiled', 'scripts'),
      [
        {
          path: 'res://broken.gd',
          errors: [{ line: 7, message: 'Parse Error: Function "not_declared()" not found in base self.' }],
        },
      ],
      `with the reason it did not compile: ${JSON.stringify(get(inPlace, 'compiled'))}`,
    );
    const recached = readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8');
    assert.match(recached, /"class": &"Shouter",[\s\S]*?"path": "res:\/\/loud\.gd"/);
    assert.doesNotMatch(recached, /&"Loud"/);
    rmSync(join(project, 'broken.gd'));

    const said = async (args: Record<string, unknown>): Promise<string> =>
      textOf(await rename({ scriptPath: 'res://words/phrasing.gd', ...args })) ?? '';
    const native = await said({ symbol: 'Phrasing', newName: 'Node' });
    assert.match(native, /Node is a native class/, native);
    // A virtual, which the engine's class_has_method does not count as a method of Node.
    const virtual = await said({ symbol: '_ready', newName: 'begin' });
    assert.match(virtual, /_ready is declared by the engine's Node/, virtual);
    const member = await said({ symbol: 'say', newName: 'utter' });
    assert.match(
      member,
      /Renaming a member needs the editor's language server[\s\S]*Godot LSP is unavailable on port/,
      member,
    );
    assert.match(readFileSync(join(project, 'loud.gd'), 'utf8'), /say\(2\)/, 'and nothing was written');

    // A language server that takes the connection and never answers: one that is there and busy,
    // which is not one that is missing, and is told apart from it.
    // Accepts and says nothing, as an editor deep in a long request does. Its sockets are destroyed
    // before it closes, since a close waits for every connection and the client keeps its own.
    const held = new Set<Socket>();
    const silent = createServer((socket) => {
      held.add(socket);
    });
    await once(silent.listen(lspPort, '127.0.0.1'), 'listening');
    try {
      const busy = await said({ symbol: 'say', newName: 'utter' });
      assert.match(
        busy,
        /^The editor's language server took the initialize request for say and had not answered it after 2s, so nothing was renamed\./,
        busy,
      );
      assert.doesNotMatch(
        busy,
        /editor_launch|needs the editor's language server/,
        'it is not sent to open an editor',
      );
    } finally {
      for (const socket of held) {
        socket.destroy();
      }
      await new Promise<void>((closed) =>
        silent.close(() => {
          closed();
        }),
      );
    }
    assert.match(readFileSync(join(project, 'loud.gd'), 'utf8'), /say\(2\)/, 'and nothing was written');
  } finally {
    await server.stop();
    sweep(project);
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
