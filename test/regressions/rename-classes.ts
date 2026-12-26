import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { occurrencesOf } from '../../src/gdscript-occurrences.js';
import { regionsOf } from '../../src/gdscript-regions.js';
import { shapeOf as scriptShapeOf } from '../../src/gdscript-shape.js';
import { renameSymbol } from '../../src/rename-symbol.js';
import { applyRewrites } from '../../src/rewrites.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, asNumber, asObject, get, text } from '../support/json.js';
import { engineProbe } from '../support/regression/move-projects.js';
import {
  engineSaying,
  fixtureLine,
  NO_LANGUAGE_SERVER,
  RENAME_FIXTURE,
  renameProject,
  renameProjectWith,
  renameReadings,
} from '../support/regression/rename-projects.js';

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
