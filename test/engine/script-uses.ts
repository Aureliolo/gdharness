import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createProject } from '../support/engine/project.js';
import { runOperation, runOperationScript } from '../support/engine/scripts.js';
import { asArray, asNumber, asString, get, text } from '../support/json.js';
import { sweep } from '../support/sweep.js';

export function testEveryUseIsFound(godotPath: string): void {
  const dir = createProject(godotPath);
  const operation = (name: string, params: unknown): unknown => runOperation(godotPath, dir, name, params);
  const kinds = (path: string): unknown =>
    get(operation('find_resource_usages', { resource_path: path }), 'summary', 'by_kind');
  try {
    mkdirSync(join(dir, 'auto'));
    writeFileSync(join(dir, 'auto', 'autoload.gd'), 'extends Node\n');
    writeFileSync(
      join(dir, 'main.tscn'),
      '[gd_scene format=3 uid="uid://c4c550daekhi1"]\n\n[node name="Main" type="Node"]\n',
    );
    writeFileSync(
      join(dir, 'project.godot'),
      `${readFileSync(join(dir, 'project.godot'), 'utf8')}\n[autoload]\n\nAutoProbe="*res://auto/autoload.gd"\n\n[application]\n\nrun/main_scene="uid://c4c550daekhi1"\n\n[input]\n\nEnemy={\n"deadzone": 0.5,\n"events": []\n}\n`,
    );
    mkdirSync(join(dir, 'addons', 'probe'), { recursive: true });
    writeFileSync(
      join(dir, 'addons', 'probe', 'plugin.cfg'),
      '[plugin]\n\nname="Probe"\nscript="plugin.gd"\n',
    );
    writeFileSync(join(dir, 'addons', 'probe', 'plugin.gd'), '@tool\nextends EditorPlugin\n');
    assert.deepEqual(kinds('auto/autoload.gd'), { setting: 1 }, 'an autoload is used by project.godot');
    assert.deepEqual(kinds('main.tscn'), { setting: 1 }, 'and the main scene, named by its UID');
    assert.deepEqual(
      kinds('addons/probe/plugin.gd'),
      { plugin: 1 },
      'and a plugin script, relative to plugin.cfg',
    );

    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'b.gd'), 'extends Node\n');
    writeFileSync(join(dir, 'sub', 'a.gd'), 'extends Node\n\nconst B = preload("b.gd")\n');
    assert.deepEqual(kinds('sub/b.gd'), { preload: 1 }, 'a relative preload names its sibling');
    const forward = asArray(
      get(operation('get_dependencies', { resource_path: 'sub/a.gd' }), 'dependencies', 'res://sub/a.gd'),
    );
    assert.deepEqual(
      forward.map((dep) => get(dep, 'path')),
      ['res://sub/b.gd'],
      'and the forward walk follows it',
    );
    writeFileSync(
      join(dir, 'sub', 'commented.gd'),
      'extends Node\n## Loads b.gd, as res://sub/ghost_doc.gd once did.\n# res://sub/ghost_line.gd\n' +
        'const B = preload("res://sub/b.gd")  # in place of res://sub/ghost_trailing.gd\n',
    );
    assert.deepEqual(
      asArray(
        get(
          operation('get_dependencies', { resource_path: 'sub/commented.gd' }),
          'dependencies',
          'res://sub/commented.gd',
        ),
      ).map((dep) => get(dep, 'path')),
      ['res://sub/b.gd'],
      'a path named in a comment is not walked',
    );

    writeFileSync(join(dir, 'enemy.gd'), 'class_name Enemy\nextends Node2D\n');
    writeFileSync(
      join(dir, 'spawner.gd'),
      'extends Node\n\nvar held: Enemy\n\n\nfunc say() -> void:\n\tprint("Enemy")  # an Enemy\n',
    );
    writeFileSync(join(dir, 'arena.tscn'), '[gd_scene format=3]\n\n[node name="Enemy" type="Node2D"]\n');
    assert.deepEqual(
      kinds('enemy.gd'),
      { class_name: 1, comment: 1 },
      'the declaration uses it; the string and node do not',
    );
    assert.deepEqual(
      get(operation('get_dependencies', { resource_path: 'spawner.gd' }), 'dependencies', 'res://spawner.gd'),
      [{ path: 'res://enemy.gd', exists: true, by_class: 'Enemy' }],
      'a script depends on the script whose class_name it types a variable with',
    );
    writeFileSync(
      join(dir, 'herald.gd'),
      'extends Node\n## Announces an Enemy.\n\n\nfunc say() -> void:\n\tprint("Enemy")  # an Enemy\n',
    );
    assert.deepEqual(
      get(operation('get_dependencies', { resource_path: 'herald.gd' }), 'dependencies', 'res://herald.gd'),
      [],
      'a class named in a string, a comment or documentation is not depended on',
    );
    const structure = (path: string): unknown[] => {
      const info = operation('get_script_info', { script_path: path });
      return [get(info, 'dependencies'), get(info, 'classes_used')];
    };
    assert.deepEqual(
      structure('spawner.gd'),
      [['res://enemy.gd'], [{ name: 'Enemy', path: 'res://enemy.gd' }]],
      'script_info lists the script whose class_name the code uses',
    );
    assert.deepEqual(structure('herald.gd'), [[], []], 'and not one named only in words');
    assert.deepEqual(structure('enemy.gd'), [[], []], 'nor a script for its own name');
    writeFileSync(
      join(dir, 'based.gd'),
      [
        'extends "res://herald.gd"',
        '',
        'const PIECE := "res://spawner.gd"',
        'const SHOWN := "res://nowhere.gd"',
        '',
        '',
        'class Part extends "enemy.gd":',
        '\tpass',
        '',
        '',
        'func _ready() -> void:',
        '\tvar piece: Script = load(PIECE)',
        '\tprint(piece, SHOWN)',
        '',
      ].join('\n'),
    );
    assert.deepEqual(
      get(operation('get_script_info', { script_path: 'based.gd' }), 'dependencies'),
      ['res://herald.gd', 'enemy.gd', 'res://spawner.gd'],
      'the base, the inner base and the constant loaded',
    );
    rmSync(join(dir, 'based.gd'));

    for (const [name, next] of [
      ['a', ['b', 'c']],
      ['b', ['c']],
      ['c', ['d']],
      ['d', ['e']],
      ['e', []],
    ] as const) {
      writeFileSync(
        join(dir, 'sub', `chain_${name}.gd`),
        `extends Node\n\n${next.map((one) => `const ${one.toUpperCase()} = preload("res://sub/chain_${one}.gd")\n`).join('')}`,
      );
    }
    const walked = asArray(
      get(
        operation('get_dependencies', { resource_path: 'sub/chain_a.gd', depth: 3 }),
        'dependencies',
        'res://sub/chain_a.gd',
      ),
    );
    const shortcut = walked.find((dep) => get(dep, 'path') === 'res://sub/chain_c.gd');
    assert.deepEqual(
      asArray(get(shortcut, 'dependencies')).map((dep) => [
        get(dep, 'path'),
        asArray(get(dep, 'dependencies') ?? []).map((one) => get(one, 'path')),
      ]),
      [['res://sub/chain_d.gd', ['res://sub/chain_e.gd']]],
      `one down, the middle has its whole list: ${JSON.stringify(walked)}`,
    );
    const whole = operation('get_dependencies', { resource_path: 'sub/chain_a.gd' });
    assert.deepEqual(
      [get(whole, 'summary', 'total_dependencies'), get(whole, 'summary', 'total_references')],
      [4, 5],
      `four files, five entries: ${JSON.stringify(get(whole, 'dependencies'))}`,
    );
    assert.deepEqual(
      asArray(get(whole, 'dependencies', 'res://sub/chain_a.gd')),
      [
        {
          path: 'res://sub/chain_b.gd',
          exists: true,
          kind: 'preload',
          dependencies: [
            {
              path: 'res://sub/chain_c.gd',
              exists: true,
              kind: 'preload',
              dependencies: [
                {
                  path: 'res://sub/chain_d.gd',
                  exists: true,
                  kind: 'preload',
                  dependencies: [{ path: 'res://sub/chain_e.gd', exists: true, kind: 'preload' }],
                },
              ],
            },
          ],
        },
        { path: 'res://sub/chain_c.gd', exists: true, kind: 'preload', dependencies_listed_above: true },
      ],
      'c is listed once',
    );
    const rungs = 30;
    mkdirSync(join(dir, 'ladder'));
    for (let rung = 0; rung < rungs; rung++) {
      const next = [rung + 1, rung + 2].filter((one) => one < rungs);
      writeFileSync(
        join(dir, 'ladder', `rung_${rung}.gd`),
        `extends Node\n\n${next.map((one) => `const R${one} = preload("res://ladder/rung_${one}.gd")\n`).join('')}`,
      );
    }
    const ladder = operation('get_dependencies', { resource_path: 'ladder/rung_0.gd' });
    assert.deepEqual(
      [get(ladder, 'summary', 'total_dependencies'), get(ladder, 'summary', 'total_references')],
      [rungs - 1, 2 * rungs - 3],
      `every rung once, each reference once: ${JSON.stringify(get(ladder, 'summary'))}`,
    );
    rmSync(join(dir, 'ladder'), { recursive: true });
    const throughB = asArray(
      get(
        walked.find((dep) => get(dep, 'path') === 'res://sub/chain_b.gd'),
        'dependencies',
      ),
    );
    assert.deepEqual(
      asArray(get(throughB[0], 'dependencies')),
      [{ path: 'res://sub/chain_d.gd', exists: true, kind: 'preload', beyond_depth: 1 }],
      `the depth stopped the walk at d, which names e: ${JSON.stringify(walked)}`,
    );
    assert.deepEqual(
      asArray(get(asArray(get(shortcut, 'dependencies'))[0], 'dependencies')),
      [{ path: 'res://sub/chain_e.gd', exists: true, kind: 'preload' }],
      'and e names nothing',
    );

    const enemyUses = kinds('enemy.gd');
    mkdirSync(join(dir, 'sub', 'parts'));
    writeFileSync(
      join(dir, 'sub', 'glow.gdshader'),
      'shader_type canvas_item;\n// once #include "res://sub/ghost_line.gdshaderinc"\n/* and\n#include "res://sub/ghost_block.gdshaderinc" */\n' +
        '#include "parts/tint.gdshaderinc" // after "res://sub/ghost_trailing.gdshaderinc"\nuniform float Enemy;\n',
    );
    writeFileSync(
      join(dir, 'sub', 'parts', 'tint.gdshaderinc'),
      '#include "res://sub/more.gdshaderinc"\nvec4 tinted(vec4 c) {\n\treturn more(c);\n}\n',
    );
    writeFileSync(join(dir, 'sub', 'more.gdshaderinc'), 'vec4 more(vec4 c) {\n\treturn c;\n}\n');
    assert.deepEqual(
      get(
        operation('get_dependencies', { resource_path: 'sub/glow.gdshader' }),
        'dependencies',
        'res://sub/glow.gdshader',
      ),
      [
        {
          path: 'res://sub/parts/tint.gdshaderinc',
          exists: true,
          kind: 'include',
          dependencies: [{ path: 'res://sub/more.gdshaderinc', exists: true, kind: 'include' }],
        },
      ],
      'the relative include is followed, the include in it too, and no comment is',
    );
    assert.deepEqual(
      kinds('sub/parts/tint.gdshaderinc'),
      { include: 1 },
      'an include is a use, not a comment',
    );
    assert.deepEqual(kinds('sub/more.gdshaderinc'), { include: 1 }, 'and one inside an include is found');
    assert.deepEqual(
      [
        kinds('sub/ghost_line.gdshaderinc'),
        kinds('sub/ghost_block.gdshaderinc'),
        kinds('sub/ghost_trailing.gdshaderinc'),
      ],
      [{ comment: 1 }, { comment: 1 }, { comment: 1 }],
      'a path in a shader comment is a mention',
    );
    assert.equal(get(enemyUses, 'class_name'), 1, JSON.stringify(enemyUses));
    assert.deepEqual(kinds('enemy.gd'), enemyUses, 'and a uniform named like a class is no use of it');
    writeFileSync(
      join(dir, 'sub', 'loader.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="Texture2D" path="art/loading.png" id="1_l"]\n\n[node name="Loader" type="Sprite2D"]\ntexture = ExtResource("1_l")\n',
    );
    assert.deepEqual(
      get(
        operation('get_dependencies', { resource_path: 'sub/loader.tscn' }),
        'dependencies',
        'res://sub/loader.tscn',
      ),
      [{ path: 'res://sub/art/loading.png', exists: false, kind: 'ext_resource' }],
      'the path is read from path=, not the first quoted value on the line',
    );
  } finally {
    sweep(dir);
  }
}

export function testScriptsAreCompiled(godotPath: string): void {
  const dir = createProject(godotPath);
  try {
    mkdirSync(join(dir, 'checked'));
    writeFileSync(
      join(dir, 'checked', 'broken.gd'),
      'extends Node\n\n\nfunc hit() -> void:\n\trage()\n\tprint(undefined_thing)\n',
    );
    writeFileSync(
      join(dir, 'checked', 'dependent.gd'),
      'extends Node\n\nconst Broken = preload("res://checked/broken.gd")\n',
    );
    writeFileSync(join(dir, 'checked', 'shape.gd'), '@abstract\nclass_name Shape\nextends Node\n');
    writeFileSync(join(dir, 'checked', 'fine.gd'), 'extends Node\n');
    const check = (...names: string[]): unknown => {
      const run = runOperationScript(godotPath, dir, 'check_scripts', {
        paths: names.map((name) => `res://checked/${name}.gd`),
      });
      assert.equal(run.status, 0, run.stderr);
      return run.answer;
    };

    const first = check('shape', 'fine', 'broken', 'dependent');
    assert.deepEqual(
      [get(first, 'checked'), get(first, 'failed')],
      [
        [
          'res://checked/shape.gd',
          'res://checked/fine.gd',
          'res://checked/broken.gd',
          'res://checked/dependent.gd',
        ],
        ['res://checked/broken.gd', 'res://checked/dependent.gd'],
      ],
      `the abstract script compiles, and one engine reads past the broken one: ${JSON.stringify(first)}`,
    );
    assert.deepEqual(
      get(first, 'scripts'),
      [
        {
          path: 'res://checked/broken.gd',
          errors: [
            { line: 5, message: 'Parse Error: Function "rage()" not found in base self.' },
            {
              line: 6,
              message: 'Parse Error: Identifier "undefined_thing" not declared in the current scope.',
            },
          ],
        },
        {
          path: 'res://checked/dependent.gd',
          errors: [{ line: 0, message: 'Compile Error: Failed to compile depended scripts.' }],
          dependencies_with_errors: ['res://checked/broken.gd'],
        },
      ],
      `each error at its own line: ${JSON.stringify(first)}`,
    );

    writeFileSync(
      join(dir, 'checked', 'base.gd'),
      'extends RefCounted\n\n\nfunc count() -> int:\n\treturn missing_count\n',
    );
    writeFileSync(join(dir, 'checked', 'middle.gd'), 'extends "res://checked/base.gd"\n');
    writeFileSync(join(dir, 'checked', 'leaf.gd'), 'extends "res://checked/middle.gd"\n');
    writeFileSync(
      join(dir, 'checked', 'mistaken.gd'),
      'extends Node\n\nconst Leaf = preload("res://checked/leaf.gd")\n\n\nfunc said() -> int:\n\treturn "no"\n',
    );
    const users = Array.from({ length: 3 }, (_, at) => `user_${at}`);
    for (const user of users) {
      writeFileSync(
        join(dir, 'checked', `${user}.gd`),
        'extends Node\n\nconst Leaf = preload("res://checked/leaf.gd")\n',
      );
    }
    const names = ['base', 'fine', 'middle', ...users, 'mistaken', 'leaf', 'broken', 'dependent'];
    const answersIn = (order: readonly string[]): Map<string, unknown> =>
      new Map(asArray(get(check(...order), 'scripts')).map((entry) => [text(get(entry, 'path')), entry]));
    const alone = new Map(names.flatMap((name) => [...answersIn([name])]));
    assert.equal(alone.size, names.length - 1, 'every script but the fine one fails in an engine of its own');
    for (const order of [names, names.toReversed()]) {
      const together = answersIn(order);
      assert.deepEqual(
        [...together.keys()],
        order.filter((name) => name !== 'fine').map((name) => `res://checked/${name}.gd`),
      );
      for (const [path, entry] of alone) {
        assert.deepEqual(together.get(path), entry, `${path} answers as it does in an engine of its own`);
      }
    }
  } finally {
    sweep(dir);
  }
}

export function testValidationReadsEveryScript(godotPath: string): void {
  const dir = createProject(godotPath);
  const noted = (validated: unknown): unknown =>
    get(
      asArray(get(validated, 'warnings')).find((warning) => get(warning, 'check') === 'scripts'),
      'message',
    );
  try {
    const unnoted = noted(runOperation(godotPath, dir, 'validate_project', {}));
    const before = unnoted === undefined ? 0 : Number(/^\d+/.exec(asString(unnoted))?.[0]);
    mkdirSync(join(dir, 'many'));
    writeFileSync(join(dir, 'many', 's0.gd'), 'extends Node\n\n\nfunc later() -> void:\n\tpass #TODO\n');
    for (let index = 1; index < 110; index++) {
      writeFileSync(join(dir, 'many', `s${index}.gd`), 'extends Node\n\n#TODO: one each\n');
    }
    writeFileSync(
      join(dir, 'many', 'template.gd'),
      [
        'extends Node',
        '',
        'const SAID := "# TODO in a string is text"',
        'const SHOWN := """',
        '# FIXME inside a string that runs across lines',
        '\tvar my_script := load("res://folder/shown_only.gd")',
        '"""',
        "const ALSO := '''",
        '\tload("res://folder/also_shown.gd")',
        "'''",
        '',
        '',
        'func _ready() -> void:',
        '\tprint(SHOWN, ALSO, load("res://folder/really_missing.gd"))',
        '',
      ].join('\n'),
    );
    const validated = runOperation(godotPath, dir, 'validate_project', {});
    const total = asNumber(get(validated, 'scripts_total'));
    assert.ok(total > 111, `the fixture's scripts and these: ${total}`);
    assert.equal(get(validated, 'scripts_checked'), total, JSON.stringify(validated));
    assert.equal(noted(validated), `${before + 111} script issues found`, JSON.stringify(validated));
    const missing = asArray(get(validated, 'issues'))
      .filter((issue) => get(issue, 'check') === 'references')
      .map((issue) => asString(get(issue, 'message')));
    assert.deepEqual(
      missing.map((message) => /res:\/\/folder\/\w+\.gd/.exec(message)?.[0]),
      ['res://folder/really_missing.gd'],
      `only the load in code: ${JSON.stringify(missing)}`,
    );
    assert.deepEqual(
      get(
        runOperation(godotPath, dir, 'get_dependencies', { resource_path: 'many/template.gd' }),
        'dependencies',
        'res://many/template.gd',
      ),
      [{ path: 'res://folder/really_missing.gd', exists: false, kind: 'load' }],
      'nor does the walk depend on the text',
    );
  } finally {
    sweep(dir);
  }
}

export function testAnAutoloadIsUsedByItsName(godotPath: string): void {
  const dir = createProject(godotPath);
  const operation = (name: string, params: unknown): unknown => runOperation(godotPath, dir, name, params);
  try {
    writeFileSync(
      join(dir, 'project.godot'),
      `${readFileSync(join(dir, 'project.godot'), 'utf8')}\n[autoload]\n\nScore="*res://score.gd"\nQuiet="res://quiet.gd"\n`,
    );
    writeFileSync(
      join(dir, 'score.gd'),
      'extends Node\n\n\nfunc add(points: int) -> void:\n\tprint(points)\n',
    );
    writeFileSync(join(dir, 'quiet.gd'), 'extends Node\n');
    writeFileSync(
      join(dir, 'enemy.gd'),
      'extends Node\n\n# Score is told below.\n\n\nfunc hit() -> void:\n\tScore.add(10)\n\tprint(Quiet)\n',
    );

    const forward = operation('get_dependencies', { resource_path: 'res://enemy.gd' });
    assert.deepEqual(
      asArray(get(forward, 'dependencies', 'res://enemy.gd')),
      [{ path: 'res://score.gd', exists: true, by_autoload: 'Score' }],
      JSON.stringify(forward),
    );

    const reverse = operation('find_resource_usages', { resource_path: 'res://score.gd' });
    assert.equal(get(reverse, 'autoload'), 'Score', JSON.stringify(reverse));
    const kinds = (file: string): unknown[] =>
      asArray(
        get(
          asArray(get(reverse, 'usages')).find((usage) => get(usage, 'file') === file),
          'references',
        ) ?? [],
      ).map((reference) => [get(reference, 'kind'), get(reference, 'line')]);
    assert.deepEqual(kinds('res://enemy.gd'), [
      ['comment', 3],
      ['autoload', 7],
    ]);
    assert.deepEqual(
      kinds('res://project.godot').map((entry) => asArray(entry)[0]),
      ['setting'],
      JSON.stringify(reverse),
    );
    assert.equal(get(reverse, 'summary', 'in_code'), 2, 'the call and the setting, the comment left out');
    const quiet = operation('find_resource_usages', { resource_path: 'res://quiet.gd' });
    assert.deepEqual(
      asArray(get(quiet, 'usages')).map((usage) => get(usage, 'file')),
      ['res://project.godot'],
      `an autoload that is not global has no name in code: ${JSON.stringify(quiet)}`,
    );
    assert.equal(get(quiet, 'autoload'), undefined, JSON.stringify(quiet));
  } finally {
    sweep(dir);
  }
}
