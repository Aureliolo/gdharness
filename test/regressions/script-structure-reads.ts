import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, get } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAStructureReadDescribesTheScriptItRead(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('inherited structure regression skipped (Godot not found)');
    return;
  }

  const project = mkdtempSync(join(tmpdir(), 'gdharness-inherited-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Inherited"\n',
    );
    writeFileSync(
      join(project, 'base.gd'),
      [
        'class_name ProbeBase',
        'extends RefCounted',
        '',
        'signal base_fired',
        '',
        'const BASE_MAX: int = 3',
        '',
        'var base_held: int = 1',
        '',
        '',
        'func base_method() -> void:',
        '\tpass',
        '',
        '',
        'func shared() -> String:',
        '\treturn "base"',
        '',
        '',
        'enum BaseKind { ONE, TWO }',
        '',
        '',
        'class BaseCorner:',
        '\tvar radius: float = 0.0',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'middle.gd'),
      [
        'class_name ProbeMiddle',
        'extends ProbeBase',
        '',
        'var middle_held: float = 2.0',
        '',
        '',
        'func middle_method() -> void:',
        '\tpass',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'leaf.gd'),
      [
        'class_name ProbeLeaf',
        'extends ProbeMiddle',
        '',
        '',
        'func shared() -> String:',
        '\treturn "leaf"',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'virtuals.gd'),
      [
        'extends Node2D',
        '',
        '',
        'func _ready() -> void:',
        '\tpass',
        '',
        '',
        'func _draw() -> void:',
        '\tpass',
        '',
        '',
        'func _compute_damage() -> int:',
        '\treturn 1',
        '',
        '',
        'func visible_helper() -> void:',
        '\tpass',
        '',
        '',
        'func collect(first: int, ...rest: Array) -> void:',
        '\tprint(first, rest)',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'inferred.gd'),
      [
        'extends RefCounted',
        '',
        'const MAX := 99',
        'const RATE = 0.5',
        'const NAME := "Bag"',
        'const ORIGIN := Vector2(1, 2)',
        'const SIDE := Vector2(1, 2).x',
        'const ALONG := Vector2(1, 2).dot(Vector2(3, 4))',
        'const MASK := 0xFF',
        'const TYPED: int = 3',
        '',
        'var count := 3  # a note',
        'var loose = 3',
        'var items := []',
        'var label := "":',
        '\tset(value):',
        '\t\tlabel = value',
        'var flag := true',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'defaults.gd'),
      [
        'extends RefCounted',
        '',
        'signal changed(d: Dictionary[String, int])',
        '',
        'const LABEL: String = "hash # inside"  # and a real comment',
        '',
        'var held: int = 5  # a trailing note',
        '',
        '',
        'func place(at: Vector2 = Vector2(1, 2), tint: Color = Color(1, 0, 0, 1), name: String = "a,b", by: Node = null) -> void:',
        '\tprint(at, tint, name, by)',
        '',
        '',
        'func noted(a: int) -> void: print(a, ")")',
        '',
        '',
        'func from_dict(saved: Dictionary, roster: Dictionary[String, int]) -> bool:',
        '\treturn saved.size() + roster.size() > 0',
        '',
        '',
        'func spread(',
        '\tfirst: int,',
        '\tsecond: String = "x",',
        ') -> bool:',
        '\treturn first > 0 and second != ""',
        '',
        '',
        '@abstract func later(',
        '\tonly: Dictionary[String, int],',
        '\t...rest: Array,',
        ') -> void',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'wrapped.gd'),
      [
        'extends RefCounted',
        '',
        'enum Mode {',
        '\tFAST,',
        '\tSLOW,',
        '}',
        '',
        'var table := {  # keyed by name',
        '\t"a": 1,',
        '\t"b": 2,',
        '}',
        '@export var tint: Color',
        'var label: String = ""',
        'var mode: Mode = Mode.FAST:',
        '\tset(value):',
        '\t\tmode = value',
        'var count: int:',
        '\tget:',
        '\t\treturn 2',
        '@export_multiline var note: String = """first',
        'second # not a comment"""',
        'var after: int = 3',
        "const HELP := '''usage:",
        "  run'''",
        '',
        '',
        'func greet(who: String, times: int = 1) -> void:',
        '\tprint(who, times)',
        '',
        'enum Grade { POOR, FAIR = 0x3, FINE, ODD = Mode.SLOW * 2, LATER, LOW = -1, NEXT, BIG = 1_000, BITS = 0b11 }',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'broken.gd'),
      [
        'extends RefCounted',
        '',
        'var kept: int = 1',
        '',
        '',
        'func half_written() -> void:',
        '\tprint(',
        '',
        '',
        'func after() -> void:',
        '\tpass',
        '',
      ].join('\n'),
    );
    mkdirSync(join(project, 'sub'));
    writeFileSync(
      join(project, 'sub', 'sub_base.gd'),
      ['extends Node2D', '', '', 'func helper_in_base() -> void:', '\tpass', ''].join('\n'),
    );
    writeFileSync(
      join(project, 'sub', 'scoped.gd'),
      [
        'extends "sub_base.gd"',
        '',
        'const HELP: String = """Usage: one line"""',
        'const AFTER: int = 2',
        '',
        'var member: int = 1',
        '',
        '',
        'func _ready() -> void:',
        '\tvar local_speed: int = 5',
        '\tconst LOCAL_K: int = 2',
        '\tprint(local_speed + LOCAL_K)',
        '\tvar doc: String = """',
        'var not_a_member: int = 3',
        'text with a hash # before the close"""',
        '\tprint(doc)',
        '',
        '',
        'func _draw() -> void:',
        '\tpass',
        '',
        '',
        'class Inner:',
        '\textends Resource',
        '\tsignal inner_fired',
        '\tvar inner_held: int = 1',
        '',
        '\tfunc inner_method() -> void:',
        '\t\tinner_fired.emit()',
        '',
        '\tclass Deeper:',
        '\t\tvar deep_held: int = 2',
        '',
        '',
        'static var made: int = 0',
        '',
        '',
        'class Headed extends Resource:',
        '\tvar speed: float = 1.0',
        '',
        '\tfunc _setup_local_to_scene() -> void:',
        '\t\tpass',
        '',
      ].join('\n'),
    );

    const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
    try {
      await server.initialize('regression-test');
      const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
        );

      const scanned = await call('project_import', { projectPath: project, op: 'refresh_classes' });
      assert.equal(get(scanned, 'classes'), 3, `all three declare a class: ${JSON.stringify(scanned)}`);

      const named = (answer: unknown, list: string): unknown[] =>
        asArray(get(answer, list) ?? []).map((each) => [
          get(each, 'name'),
          get(each, 'inherited_from') ?? null,
        ]);

      const own = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://leaf.gd',
      });
      assert.deepEqual(
        named(own, 'functions'),
        [['shared', null]],
        `unasked, a script is its own members only: ${JSON.stringify(own)}`,
      );
      assert.equal(
        get(own, 'inherits_from'),
        undefined,
        `and no chain was walked to report: ${JSON.stringify(own)}`,
      );

      const all = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://leaf.gd',
        includeInherited: true,
      });
      assert.deepEqual(
        get(all, 'inherits_from'),
        ['res://middle.gd', 'res://base.gd'],
        `the chain is walked in order and named: ${JSON.stringify(all)}`,
      );
      assert.deepEqual(
        named(all, 'functions'),
        [
          ['shared', null],
          ['middle_method', 'res://middle.gd'],
          ['base_method', 'res://base.gd'],
          ['shared', 'res://base.gd'],
        ],
        `every function, each said to come from where it does: ${JSON.stringify(all)}`,
      );
      assert.deepEqual(
        named(all, 'variables'),
        [
          ['middle_held', 'res://middle.gd'],
          ['base_held', 'res://base.gd'],
        ],
        `and the variables: ${JSON.stringify(all)}`,
      );
      assert.deepEqual(
        named(all, 'signals'),
        [['base_fired', 'res://base.gd']],
        `and the signals: ${JSON.stringify(all)}`,
      );
      assert.deepEqual(
        named(all, 'constants'),
        [['BASE_MAX', 'res://base.gd']],
        `and the constants: ${JSON.stringify(all)}`,
      );
      assert.deepEqual(
        named(all, 'enums'),
        [['BaseKind', 'res://base.gd']],
        `and the enums: ${JSON.stringify(all)}`,
      );
      assert.deepEqual(
        named(all, 'inner_classes'),
        [['BaseCorner', 'res://base.gd']],
        `and the inner classes: ${JSON.stringify(all)}`,
      );

      const engineCalls = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://virtuals.gd',
      });
      assert.deepEqual(
        asArray(get(engineCalls, 'functions')).map((each) => [get(each, 'name'), get(each, 'is_virtual')]),
        [
          ['_ready', true],
          ['_draw', true],
          ['_compute_damage', false],
          ['visible_helper', false],
          ['collect', false],
        ],
        `only what the engine calls is virtual: ${JSON.stringify(engineCalls)}`,
      );
      assert.deepEqual(
        get(asArray(get(engineCalls, 'functions'))[4], 'params'),
        [
          { name: 'first', type: 'int', default: null, is_rest: false },
          { name: 'rest', type: 'Array', default: null, is_rest: true },
        ],
        `a rest parameter is named without its dots and says it is one: ${JSON.stringify(engineCalls)}`,
      );

      const bracketed = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://defaults.gd',
      });
      assert.deepEqual(
        asArray(get(bracketed, 'functions')).map((each) => [
          get(each, 'name'),
          get(each, 'return_type'),
          asArray(get(each, 'params')).map((p) => [get(p, 'name'), get(p, 'type'), get(p, 'default')]),
        ]),
        [
          [
            'place',
            'void',
            [
              ['at', 'Vector2', 'Vector2(1, 2)'],
              ['tint', 'Color', 'Color(1, 0, 0, 1)'],
              ['name', 'String', '"a,b"'],
              ['by', 'Node', 'null'],
            ],
          ],
          ['noted', 'void', [['a', 'int', null]]],
          [
            'from_dict',
            'bool',
            [
              ['saved', 'Dictionary', null],
              ['roster', 'Dictionary[String, int]', null],
            ],
          ],
          [
            'spread',
            'bool',
            [
              ['first', 'int', null],
              ['second', 'String', '"x"'],
            ],
          ],
          [
            'later',
            'void',
            [
              ['only', 'Dictionary[String, int]', null],
              ['rest', 'Array', null],
            ],
          ],
        ],
        `every parameter list ends where the signature does: ${JSON.stringify(bracketed)}`,
      );
      const combined = asArray(get(bracketed, 'functions')).at(-1);
      assert.equal(
        get(combined, 'name'),
        'later',
        `the combined declaration is the last one: ${JSON.stringify(bracketed)}`,
      );
      assert.equal(
        get(combined, 'is_abstract'),
        true,
        `an annotation on a wrapped declaration is still read: ${JSON.stringify(bracketed)}`,
      );
      assert.equal(
        get(asArray(get(combined, 'params'))[1], 'is_rest'),
        true,
        `and so is a rest parameter three lines below it: ${JSON.stringify(bracketed)}`,
      );

      const wrapped = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://wrapped.gd',
      });
      assert.deepEqual(
        asArray(get(wrapped, 'enums')).map((each) => [
          get(each, 'name'),
          get(each, 'values'),
          get(each, 'numbers'),
          get(each, 'line'),
        ]),
        [
          ['Mode', ['FAST', 'SLOW'], { FAST: 0, SLOW: 1 }, 3],
          [
            'Grade',
            ['POOR', 'FAIR', 'FINE', 'ODD', 'LATER', 'LOW', 'NEXT', 'BIG', 'BITS'],
            { POOR: 0, FAIR: 3, FINE: 4, LOW: -1, NEXT: 0, BIG: 1000, BITS: 3 },
            30,
          ],
        ],
        `a wrapped enum has the members it declares: ${JSON.stringify(wrapped)}`,
      );
      assert.deepEqual(
        asArray(get(wrapped, 'variables')).map((each) => [get(each, 'name'), get(each, 'default_value')]),
        [
          ['table', '{ "a": 1, "b": 2, }'],
          ['tint', null],
          ['label', '""'],
          ['mode', 'Mode.FAST'],
          ['count', null],
          ['note', '"""first\nsecond # not a comment"""'],
          ['after', '3'],
        ],
        `a comment beside an opening brace is not part of the value, and no value is null: ${JSON.stringify(wrapped)}`,
      );
      assert.deepEqual(
        asArray(get(wrapped, 'constants')).map((each) => [
          get(each, 'name'),
          get(each, 'value'),
          get(each, 'type'),
        ]),
        [['HELP', "'''usage:\n  run'''", 'String']],
        `a constant's value runs on as a variable's does: ${JSON.stringify(wrapped)}`,
      );
      assert.deepEqual(
        asArray(get(asArray(get(wrapped, 'functions'))[0], 'params')).map((each) => [
          get(each, 'name'),
          get(each, 'default'),
        ]),
        [
          ['who', null],
          ['times', '1'],
        ],
        `and so is a parameter's: ${JSON.stringify(wrapped)}`,
      );

      const halfWritten = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://broken.gd',
      });
      assert.deepEqual(
        asArray(get(halfWritten, 'functions')).map((each) => get(each, 'name')),
        ['half_written', 'after'],
        `an unclosed bracket in a body costs nothing below it: ${JSON.stringify(halfWritten)}`,
      );
      assert.deepEqual(
        asArray(get(halfWritten, 'variables')).map((each) => get(each, 'name')),
        ['kept'],
        `and the variable above it is still read: ${JSON.stringify(halfWritten)}`,
      );
      assert.deepEqual(
        asArray(get(bracketed, 'signals')).map((each) => [
          get(each, 'name'),
          asArray(get(each, 'params')).map((p) => [get(p, 'name'), get(p, 'type')]),
        ]),
        [['changed', [['d', 'Dictionary[String, int]']]]],
        `and a signal's list is read the same way: ${JSON.stringify(bracketed)}`,
      );
      assert.deepEqual(
        asArray(get(bracketed, 'variables')).map((each) => [get(each, 'name'), get(each, 'default_value')]),
        [['held', '5']],
        `a trailing comment is not part of a default: ${JSON.stringify(bracketed)}`,
      );
      assert.deepEqual(
        asArray(get(bracketed, 'constants')).map((each) => [get(each, 'name'), get(each, 'value')]),
        [['LABEL', '"hash # inside"']],
        `nor of a constant, and a hash inside a string is not a comment: ${JSON.stringify(bracketed)}`,
      );

      const inferred = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://inferred.gd',
      });
      assert.deepEqual(
        [...asArray(get(inferred, 'constants')), ...asArray(get(inferred, 'variables'))].map((each) => [
          get(each, 'name'),
          get(each, 'type'),
          get(each, 'inferred'),
        ]),
        [
          ['MAX', 'int', true],
          ['RATE', 'float', true],
          ['NAME', 'String', true],
          ['ORIGIN', 'Vector2', true],
          ['SIDE', '', undefined],
          ['ALONG', '', undefined],
          ['MASK', 'int', true],
          ['TYPED', 'int', undefined],
          ['count', 'int', true],
          ['loose', '', undefined],
          ['items', 'Array', true],
          ['label', 'String', true],
          ['flag', 'bool', true],
        ],
        JSON.stringify(inferred),
      );

      const atTheTop = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://base.gd',
        includeInherited: true,
      });
      assert.deepEqual(
        get(atTheTop, 'inherits_from'),
        [],
        `a RefCounted base is not a script to read: ${JSON.stringify(atTheTop)}`,
      );
      assert.deepEqual(
        named(atTheTop, 'functions'),
        [
          ['base_method', null],
          ['shared', null],
        ],
        `and its own members are still all there: ${JSON.stringify(atTheTop)}`,
      );

      const scoped = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://sub/scoped.gd',
        includeInherited: true,
      });
      const members = (list: string): unknown[] =>
        asArray(get(scoped, list) ?? []).map((each) => [get(each, 'name'), get(each, 'line')]);
      assert.deepEqual(
        {
          extends: get(scoped, 'extends'),
          constants: members('constants'),
          variables: members('variables'),
          static: asArray(get(scoped, 'variables')).map((each) => get(each, 'is_static')),
          signals: members('signals'),
        },
        {
          extends: '"sub_base.gd"',
          constants: [
            ['HELP', 3],
            ['AFTER', 4],
          ],
          variables: [
            ['member', 6],
            ['made', 35],
          ],
          static: [false, true],
          signals: [],
        },
        `a member is a declaration at the margin, outside every string: ${JSON.stringify(scoped)}`,
      );
      const shaped = (entry: unknown): unknown => ({
        name: get(entry, 'name'),
        line: get(entry, 'line'),
        extends: get(entry, 'extends'),
        signals: asArray(get(entry, 'signals')).map((each) => [get(each, 'name'), get(each, 'line')]),
        variables: asArray(get(entry, 'variables')).map((each) => [get(each, 'name'), get(each, 'line')]),
        functions: asArray(get(entry, 'functions')).map((each) => [
          get(each, 'name'),
          get(each, 'line'),
          get(each, 'is_virtual'),
        ]),
        inner: asArray(get(entry, 'inner_classes')).map(shaped),
      });
      assert.deepEqual(
        asArray(get(scoped, 'inner_classes')).map(shaped),
        [
          {
            name: 'Inner',
            line: 23,
            extends: 'Resource',
            signals: [['inner_fired', 25]],
            variables: [['inner_held', 26]],
            functions: [['inner_method', 28, false]],
            inner: [
              {
                name: 'Deeper',
                line: 31,
                extends: 'RefCounted',
                signals: [],
                variables: [['deep_held', 32]],
                functions: [],
                inner: [],
              },
            ],
          },
          {
            name: 'Headed',
            line: 38,
            extends: 'Resource',
            signals: [],
            variables: [['speed', 39]],
            functions: [['_setup_local_to_scene', 41, true]],
            inner: [],
          },
        ],
        JSON.stringify(get(scoped, 'inner_classes')),
      );
      assert.deepEqual(
        asArray(get(scoped, 'functions')).map((each) => [
          get(each, 'name'),
          get(each, 'is_virtual'),
          get(each, 'inherited_from') ?? null,
        ]),
        [
          ['_ready', true, null],
          ['_draw', true, null],
          ['helper_in_base', false, 'res://sub/sub_base.gd'],
        ],
        `and a relative base is followed, to its members and to the Node2D above it: ${JSON.stringify(scoped)}`,
      );
      assert.deepEqual(get(scoped, 'inherits_from'), ['res://sub/sub_base.gd'], JSON.stringify(scoped));
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
  }
}
