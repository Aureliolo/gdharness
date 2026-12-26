import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cachedClasses } from '../../src/class-cache.js';
import { asArray, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAnAnnotatedDeclarationIsStillADeclaration(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('annotated declaration regression skipped (Godot not found)');
    return;
  }

  const project = mkdtempSync(join(tmpdir(), 'gdharness-annotated-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Annotated"\n',
    );
    writeFileSync(
      join(project, 'shape.gd'),
      '@abstract class_name Shape\nextends RefCounted\n\n\nfunc area() -> float:\n\treturn 0.0\n',
    );
    writeFileSync(
      join(project, 'marker.gd'),
      '@abstract class_name Marker\n\n\nfunc mark() -> void:\n\tpass\n',
    );
    writeFileSync(
      join(project, 'user.gd'),
      [
        '@tool extends Shape',
        '',
        '## Built on [Shape], which is where every figure comes from.',
        '# A plain comment naming Shape, which is prose rather than a use.',
        '',
        '',
        'func use() -> void:',
        '\tpass',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'place.gd'),
      [
        'extends Node',
        '',
        '',
        '@warning_ignore("unused_parameter") func _ready() -> void:',
        '\tpass',
        '',
        '',
        '@abstract func later() -> void',
        '',
        '',
        'func last() -> void:',
        '\tpass',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'stale.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tvar n: Resource = Node.new()\n\tprint(n)\n',
    );
    writeFileSync(
      join(project, 'by_path.gd'),
      '@tool extends "res://shape.gd"\n\n\nfunc use() -> void:\n\tpass\n',
    );
    writeFileSync(
      join(project, 'blade.gd'),
      [
        '@abstract class_name Blade extends Node2D',
        '',
        '@warning_ignore("unused_signal") signal hit(power: int)',
        '',
        '@export_range(0, 10) var ratio: float = 1.0',
        '@onready var body: Node = self',
        '',
        '',
        '@abstract func swing() -> void',
        '',
        '',
        '@warning_ignore("unused_parameter") func parry(other: Node) -> bool:',
        '\treturn true',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(project, 'lined.gd'),
      [
        '@tool',
        '@abstract',
        'class_name Lined',
        'extends Node2D',
        '',
        '@export_group("Stats")',
        '## How fast it goes.',
        '@export',
        'var speed: float = 1.0',
        '',
        '@export_range(0, 5)',
        'var level: int = 1',
        '',
        'var plain: int = 0',
        '',
        '',
        '@abstract',
        'func area() -> float',
        '',
        '',
        '@rpc("any_peer")',
        'func ping() -> void:',
        '\tpass',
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

      const read = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://shape.gd',
      });
      assert.equal(
        get(read, 'class_name'),
        'Shape',
        `the declared class is found behind its annotation: ${JSON.stringify(read)}`,
      );

      const oneLine = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://blade.gd',
      });
      assert.equal(
        get(oneLine, 'class_name'),
        'Blade',
        `the name stops where the name stops: ${JSON.stringify(oneLine)}`,
      );
      assert.equal(
        get(oneLine, 'extends'),
        'Node2D',
        `and the base on the same line is the base: ${JSON.stringify(oneLine)}`,
      );
      assert.deepEqual(
        asArray(get(oneLine, 'functions')).map((each) => get(each, 'name')),
        ['swing', 'parry'],
        `both annotated functions are functions: ${JSON.stringify(oneLine)}`,
      );
      assert.equal(
        get(asArray(get(oneLine, 'functions'))[0], 'is_abstract'),
        true,
        `and the abstract one says so, since it has no body to read: ${JSON.stringify(oneLine)}`,
      );
      assert.equal(
        get(asArray(get(oneLine, 'functions'))[1], 'is_abstract'),
        false,
        `while the one behind another annotation does not: ${JSON.stringify(oneLine)}`,
      );
      assert.deepEqual(
        asArray(get(oneLine, 'signals')).map((each) => get(each, 'name')),
        ['hit'],
        `the annotated signal is a signal: ${JSON.stringify(oneLine)}`,
      );
      assert.deepEqual(
        asArray(get(oneLine, 'variables')).map((each) => [
          get(each, 'name'),
          get(each, 'is_export'),
          get(each, 'export_hint'),
          get(each, 'is_onready'),
        ]),
        [
          ['ratio', true, 'range(0, 10)', false],
          ['body', false, '', true],
        ],
        `and the annotations on a variable are the answer about it: ${JSON.stringify(oneLine)}`,
      );
      const tooled = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://by_path.gd',
      });
      assert.deepEqual(
        [get(oneLine, 'is_abstract'), get(read, 'is_abstract'), get(tooled, 'is_abstract')],
        [true, true, false],
        `the class is abstract by its own annotation, and @tool is none: ${JSON.stringify(tooled)}`,
      );

      const lined = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://lined.gd',
      });
      assert.deepEqual(
        [
          get(lined, 'class_name'),
          get(lined, 'extends'),
          get(lined, 'is_abstract'),
          asArray(get(lined, 'variables')).map((each) => [
            get(each, 'name'),
            get(each, 'is_export'),
            get(each, 'export_hint'),
            get(each, 'doc'),
          ]),
          asArray(get(lined, 'functions')).map((each) => [get(each, 'name'), get(each, 'is_abstract')]),
        ],
        [
          'Lined',
          'Node2D',
          true,
          [
            ['speed', true, '', 'How fast it goes.'],
            ['level', true, 'range(0, 5)', undefined],
            ['plain', false, '', undefined],
          ],
          [
            ['area', true],
            ['ping', false],
          ],
        ],
        JSON.stringify(lined),
      );

      const used = await call('project_dependencies', {
        projectPath: project,
        direction: 'reverse',
        resourcePath: 'res://shape.gd',
      });
      assert.equal(
        get(used, 'class_name'),
        'Shape',
        `the reverse walk knows what the script declares: ${JSON.stringify(used)}`,
      );
      assert.deepEqual(
        get(used, 'summary', 'by_kind'),
        { extends: 2, doc: 1, comment: 1 },
        `both uses extend it behind an annotation, and neither mention is one: ${JSON.stringify(used)}`,
      );
      assert.equal(
        get(used, 'summary', 'in_code'),
        2,
        `and the count that answers whether anything uses it leaves the prose out: ${JSON.stringify(used)}`,
      );
      assert.equal(
        get(used, 'summary', 'total'),
        4,
        `while total still counts everything found, so neither number has to be derived: ${JSON.stringify(used)}`,
      );
      const dotted = await call('project_dependencies', {
        projectPath: project,
        direction: 'reverse',
        resourcePath: 'res://shape.gd',
        fileTypes: ['.GD'],
      });
      const plainGd = await call('project_dependencies', {
        projectPath: project,
        direction: 'reverse',
        resourcePath: 'res://shape.gd',
        fileTypes: ['gd'],
      });
      assert.deepEqual(
        [get(dotted, 'summary', 'by_kind'), get(dotted, 'summary')],
        [{ extends: 2, doc: 1, comment: 1 }, get(plainGd, 'summary')],
        `a dotted, capitalised extension reads the scripts gd does: ${JSON.stringify(dotted)}`,
      );

      const written = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://marker.gd',
        modifications: [
          { type: 'add_variable', name: 'sides', varType: 'int', defaultValue: '3' },
          { type: 'add_signal', name: 'marked' },
        ],
      });
      assert.equal(get(written, 'success'), true, `both should be added: ${JSON.stringify(written)}`);

      const after = readFileSync(join(project, 'marker.gd'), 'utf8').split('\n');
      const declaration = after.findIndex((line) => line.includes('class_name Marker'));
      const variable = after.findIndex((line) => line.includes('sides'));
      const declared = after.findIndex((line) => line.includes('signal marked'));
      assert.ok(declaration >= 0, `the declaration should still be there: ${after.join('\\n')}`);
      assert.ok(variable > declaration, `the variable below it, not above: ${after.join('\\n')}`);
      assert.ok(declared > declaration, `and the signal below it too: ${after.join('\\n')}`);

      const placed = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://place.gd',
        modifications: [{ type: 'add_function', name: 'placed', body: 'pass', position: 'after_ready' }],
      });
      assert.equal(get(placed, 'success'), true, `the function should be added: ${JSON.stringify(placed)}`);

      const moved = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://stale.gd',
        modifications: [{ type: 'add_signal', name: 'hit' }],
      });
      assert.equal(get(moved, 'parses'), false, JSON.stringify(moved));
      assert.equal(
        readFileSync(join(project, 'stale.gd'), 'utf8').split('\n')[6],
        '\tvar n: Resource = Node.new()',
      );
      const cited = asArray(get(moved, 'engine_messages'))
        .filter((message) => String(get(message, 'text')).startsWith('Parse Error'))
        .map((message) =>
          asArray(get(message, 'detail')).find((line) => String(line).includes('res://stale.gd:')),
        );
      assert.deepEqual(cited, ['at: GDScript::reload (res://stale.gd:7)'], JSON.stringify(moved));
      const laidOut = readFileSync(join(project, 'place.gd'), 'utf8').split('\n');
      const ready = laidOut.findIndex((line) => line.includes('func _ready'));
      const abstract = laidOut.findIndex((line) => line.includes('func later'));
      const added = laidOut.findIndex((line) => line.includes('func placed'));
      assert.ok(
        added > ready && added < abstract,
        `after_ready means between the two, not at the end: ${laidOut.join('\\n')}`,
      );
      assert.equal(laidOut[added - 1], '', `with a blank line above it: ${laidOut.join('\\n')}`);
      assert.equal(
        laidOut[abstract - 1],
        '',
        `and one below, rather than two declarations touching: ${laidOut.join('\\n')}`,
      );

      const reread = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://marker.gd',
      });
      assert.equal(
        get(reread, 'class_name'),
        'Marker',
        `still readable afterwards: ${JSON.stringify(reread)}`,
      );
      assert.ok(
        asArray(get(reread, 'variables') ?? []).length > 0,
        `and the variable is in it: ${JSON.stringify(reread)}`,
      );
      assert.ok(
        asArray(get(reread, 'signals') ?? []).length > 0,
        `and the signal is in it: ${JSON.stringify(reread)}`,
      );

      const created = await call('script_edit', {
        projectPath: project,
        op: 'create',
        scriptPath: 'res://made/listed.gd',
        className: 'Listed',
        extends: 'Node2D',
      });
      assert.deepEqual(
        [get(created, 'registered'), get(created, 'class_name'), get(created, 'extends')],
        [true, 'Listed', 'Node2D'],
        `the class is registered: ${JSON.stringify(created)}`,
      );
      assert.equal(
        cachedClasses(project)?.get('Listed'),
        'res://made/listed.gd',
        'because the class list on disk now holds it',
      );
      writeFileSync(join(project, 'made', 'based.gd'), 'class_name Based\nextends Node2D\n');
      const child = await call('script_edit', {
        projectPath: project,
        op: 'create',
        scriptPath: 'res://made/child.gd',
        className: 'Child',
        extends: 'Based',
      });
      assert.deepEqual(
        [get(child, 'parses'), get(child, 'registered'), get(child, 'classesRebuiltFirst')],
        [true, true, ['Based']],
        JSON.stringify(child),
      );
      writeFileSync(join(project, 'made', 'kept.gd'), 'class_name Kept\nextends RefCounted\n');
      const naming = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://marker.gd',
        modifications: [{ type: 'add_variable', name: 'held', varType: 'Kept', defaultValue: 'null' }],
      });
      assert.deepEqual(
        [get(naming, 'parses'), get(naming, 'classesRebuiltFirst')],
        [true, ['Kept']],
        JSON.stringify(naming),
      );
      // A script naming its own class compiles only against a class list holding it.
      const selfish = (body: string): Promise<unknown> =>
        call('script_edit', {
          projectPath: project,
          op: 'create',
          scriptPath: `res://made/selfish_${String(body.length)}.gd`,
          content: `class_name Selfish${String(body.length)}\nextends RefCounted\n\n${body.replaceAll('Selfish', `Selfish${String(body.length)}`)}`,
        });
      const own = await selfish('static func made() -> Selfish:\n\treturn Selfish.new()\n');
      assert.deepEqual(
        [get(own, 'parses'), get(own, 'registered')],
        [true, true],
        `a script naming its own class parses: ${JSON.stringify(own)}`,
      );
      assert.match(String(get(own, 'parsesNote')), /did not hold Selfish\d+, so the errors it printed/);
      const broken = await selfish(
        'static func made() -> Selfish:\n\treturn Selfish.new()\n\nfunc gone() -> void:\n\tnowhere()\n',
      );
      assert.deepEqual(
        [get(broken, 'parses'), get(broken, 'parsesNote')],
        [false, undefined],
        `and one that is wrong besides still does not: ${JSON.stringify(broken)}`,
      );
      // The engine hands back a script whose dependency fails to compile as instantiable, raising only "Failed to compile depended scripts", and nothing on a second load in the same engine.
      writeFileSync(
        join(project, 'made', 'cracked.gd'),
        'class_name Cracked\nextends Node2D\n\n\nfunc broken() -> void:\n\tnowhere()\n',
      );
      const holding = await call('script_edit', {
        projectPath: project,
        op: 'create',
        scriptPath: 'res://made/holding.gd',
        content: 'extends Node\n\nvar held: Cracked = null\n',
      });
      const widened = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://made/holding.gd',
        modifications: [{ type: 'add_variable', name: 'pace', varType: 'float', defaultValue: '1.0' }],
      });
      assert.deepEqual(
        [holding, widened].map((answer) => [get(answer, 'parses'), get(answer, 'dependencies_with_errors')]),
        [
          [false, ['res://made/cracked.gd']],
          [false, ['res://made/cracked.gd']],
        ],
        `a script whose dependency fails does not parse: ${JSON.stringify([holding, widened])}`,
      );
      assert.match(readFileSync(join(project, 'made', 'holding.gd'), 'utf8'), /^var pace: float = 1\.0$/m);
      writeFileSync(join(project, 'made', 'cracked.gd'), 'class_name Cracked\nextends Node2D\n');
      const whole = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://made/holding.gd',
        modifications: [{ type: 'add_variable', name: 'lives', varType: 'int', defaultValue: '3' }],
      });
      assert.deepEqual(
        [get(whole, 'parses'), get(whole, 'dependencies_with_errors')],
        [true, undefined],
        `and parses once the dependency compiles: ${JSON.stringify(whole)}`,
      );
      for (const made of ['cracked', 'holding']) {
        rmSync(join(project, 'made', `${made}.gd`), { force: true });
        rmSync(join(project, 'made', `${made}.gd.uid`), { force: true });
      }

      const hinted = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://marker.gd',
        modifications: [
          {
            type: 'add_variable',
            name: 'ranged',
            varType: 'int',
            defaultValue: '1',
            exportHint: 'range(0, 10)',
          },
        ],
      });
      assert.equal(get(hinted, 'parses'), true, JSON.stringify(hinted));
      assert.ok(
        readFileSync(join(project, 'marker.gd'), 'utf8')
          .split('\n')
          .includes('@export_range(0, 10) var ranged: int = 1'),
        readFileSync(join(project, 'marker.gd'), 'utf8'),
      );
      const contradicted = await server.request(
        'tools/call',
        {
          name: 'script_edit',
          arguments: {
            projectPath: project,
            op: 'modify',
            scriptPath: 'res://marker.gd',
            modifications: [
              {
                type: 'add_variable',
                name: 'unranged',
                varType: 'int',
                exportHint: 'range(0, 10)',
                isExport: false,
              },
            ],
          },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      assert.match(
        textOf(contradicted) ?? '',
        /^Nothing was changed: modification 1 has an exportHint and isExport false, and a hint is written only on an export/,
      );

      const marker = readFileSync(join(project, 'marker.gd'), 'utf8');
      const overwrite = await server.request(
        'tools/call',
        {
          name: 'script_edit',
          arguments: { projectPath: project, op: 'create', scriptPath: 'res://marker.gd', extends: 'Node' },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      assert.match(
        textOf(overwrite) ?? '',
        /Script file already exists: res:\/\/marker\.gd\. script_edit modify adds declarations to it\. To change an existing line, edit the file's text\./,
        textOf(overwrite) ?? '',
      );
      assert.equal(readFileSync(join(project, 'marker.gd'), 'utf8'), marker, 'the script is left as it was');

      writeFileSync(join(project, 'made', 'counts.gd'), 'extends RefCounted\n\nstatic var kept: int = 0\n');
      const statics = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://made/counts.gd',
        modifications: [
          { type: 'add_variable', name: 'total', varType: 'int', defaultValue: '0', isStatic: true },
          {
            type: 'add_function',
            name: 'doubled',
            params: 'n: int',
            returnType: 'int',
            body: 'return n * 2',
            isStatic: true,
          },
        ],
      });
      assert.equal(get(statics, 'parses'), true, JSON.stringify(statics));
      assert.equal(
        readFileSync(join(project, 'made', 'counts.gd'), 'utf8'),
        'extends RefCounted\n\nstatic var kept: int = 0\nstatic var total: int = 0\n\n\nstatic func doubled(n: int) -> int:\n\treturn n * 2\n',
      );
      const staticSignal = await server.request(
        'tools/call',
        {
          name: 'script_edit',
          arguments: {
            projectPath: project,
            op: 'modify',
            scriptPath: 'res://made/counts.gd',
            modifications: [{ type: 'add_signal', name: 'counted', isStatic: true }],
          },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      assert.equal(
        textOf(staticSignal),
        'Nothing was changed: modification 1 is a signal with isStatic, which only a function or a variable takes',
      );
      rmSync(join(project, 'made', 'counts.gd'), { force: true });
      rmSync(join(project, 'made', 'counts.gd.uid'), { force: true });

      writeFileSync(
        join(project, 'made', 'foe.gd'),
        'extends Node\n\nsignal died\n\nenum Mood {\n\tCALM,\n\tANGRY,\n}\n\nconst SPEED: float = 1.0\n',
      );
      const enumerated = await call('script_edit', {
        projectPath: project,
        op: 'modify',
        scriptPath: 'res://made/foe.gd',
        modifications: [
          { type: 'add_variable', name: 'state', varType: 'State', isExport: true },
          { type: 'add_enum', name: 'State', values: ['IDLE', 'CHASE', 'FLEE = 5'] },
          { type: 'add_constant', name: 'RANGE', varType: 'int', defaultValue: '3' },
        ],
      });
      assert.equal(get(enumerated, 'parses'), true, JSON.stringify(enumerated));
      assert.equal(
        readFileSync(join(project, 'made', 'foe.gd'), 'utf8'),
        'extends Node\n\nsignal died\n\nenum Mood {\n\tCALM,\n\tANGRY,\n}\nenum State { IDLE, CHASE, FLEE = 5 }\n\nconst SPEED: float = 1.0\nconst RANGE: int = 3\n\n@export var state: State\n',
      );
      for (const [modification, refusal] of [
        [
          { type: 'add_enum', name: 'Empty' },
          'modification 1 is an enum with no values, the members it declares',
        ],
        [
          { type: 'add_enum', name: 'Odd', values: ['A', '2B'] },
          "modification 1 has the enum member '2B', which is not a name or a name with its value",
        ],
        [
          { type: 'add_enum', name: 'Kept', values: ['A'], isStatic: true },
          'modification 1 is an enum with isStatic, which only a function or a variable takes',
        ],
        [
          { type: 'add_enum', name: 'Mood', values: ['A'] },
          'modification 1 adds Mood, and the script already declares enum Mood on line 5. modify only adds members. To change one the script declares already, edit its lines in the file',
        ],
      ] as const) {
        const refused = await server.request(
          'tools/call',
          {
            name: 'script_edit',
            arguments: {
              projectPath: project,
              op: 'modify',
              scriptPath: 'res://made/foe.gd',
              modifications: [modification],
            },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.equal(textOf(refused), `Nothing was changed: ${refusal}`, JSON.stringify(modification));
      }
      rmSync(join(project, 'made', 'foe.gd'), { force: true });
      rmSync(join(project, 'made', 'foe.gd.uid'), { force: true });

      const grouped = join(project, 'made', 'loot.gd');
      writeFileSync(
        grouped,
        'extends Node\n\n@export_group("Stats")\n@export var health: int = 1\n@export_subgroup("Loot")\n@export var drop_chance: float = 0.5\n',
      );
      const placedIn = async (modification: Record<string, unknown>): Promise<unknown> => {
        const answer = await call('script_edit', {
          projectPath: project,
          op: 'modify',
          scriptPath: 'res://made/loot.gd',
          modifications: [modification],
        });
        assert.equal(get(answer, 'parses'), true, JSON.stringify(answer));
        return get(answer, 'modifications_applied');
      };
      assert.deepEqual(
        await placedIn({ type: 'add_variable', name: 'gold', varType: 'int', isExport: true }),
        [{ type: 'add_variable', name: 'gold', line: 7, group: 'Stats/Loot' }],
      );
      assert.deepEqual(
        await placedIn({ type: 'add_variable', name: 'armour', varType: 'int', exportGroup: 'Stats' }),
        [{ type: 'add_variable', name: 'armour', line: 9, group: 'Stats' }],
      );
      assert.deepEqual(
        await placedIn({ type: 'add_variable', name: 'lore', varType: 'String', exportGroup: '' }),
        [{ type: 'add_variable', name: 'lore', line: 11 }],
      );
      assert.deepEqual(
        await placedIn({ type: 'add_variable', name: 'speed', varType: 'float', exportGroup: 'Motion/Air' }),
        [{ type: 'add_variable', name: 'speed', line: 14, group: 'Motion/Air' }],
      );
      assert.equal(
        readFileSync(grouped, 'utf8'),
        'extends Node\n\n@export_group("Stats")\n@export var health: int = 1\n@export_subgroup("Loot")\n@export var drop_chance: float = 0.5\n@export var gold: int\n@export_subgroup("")\n@export var armour: int\n@export_group("")\n@export var lore: String\n@export_group("Motion")\n@export_subgroup("Air")\n@export var speed: float\n',
      );
      const groupedInfo = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://made/loot.gd',
      });
      assert.deepEqual(
        asArray(get(groupedInfo, 'variables')).map((each) => [get(each, 'name'), get(each, 'group')]),
        [
          ['health', 'Stats'],
          ['drop_chance', 'Stats/Loot'],
          ['gold', 'Stats/Loot'],
          ['armour', 'Stats'],
          ['lore', undefined],
          ['speed', 'Motion/Air'],
        ],
      );
      const notExported = await server.request(
        'tools/call',
        {
          name: 'script_edit',
          arguments: {
            projectPath: project,
            op: 'modify',
            scriptPath: 'res://made/loot.gd',
            modifications: [
              { type: 'add_variable', name: 'hidden', varType: 'int', exportGroup: 'Stats', isExport: false },
            ],
          },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      assert.equal(
        textOf(notExported),
        'Nothing was changed: modification 1 has an exportGroup and isExport false, and only an export is in a group',
      );
      rmSync(grouped, { force: true });
      rmSync(`${grouped}.uid`, { force: true });

      const shaderText = 'shader_type canvas_item;\n\nuniform vec4 tint : source_color;\n';
      writeFileSync(join(project, 'kept.gdshader'), shaderText);
      writeFileSync(join(project, 'notes.txt'), 'notes\n');
      for (const [args, refusal] of [
        [
          { op: 'create', scriptPath: 'res://tint.gdshader' },
          'res://tint.gdshader is not a .gd file, and script_edit makes GDScript only. resource_edit create_shader makes a shader, with its source as code.',
        ],
        [
          {
            op: 'modify',
            scriptPath: 'res://kept.gdshader',
            modifications: [{ type: 'add_variable', name: 'sides', varType: 'int' }],
          },
          "res://kept.gdshader is not a .gd file, and script_edit changes GDScript only. A shader's text is edited as a file.",
        ],
        [
          { op: 'create', scriptPath: 'res://notes.txt' },
          'res://notes.txt is not a .gd file, and script_edit makes GDScript only.',
        ],
      ] as const) {
        assert.equal(
          textOf(
            await server.request(
              'tools/call',
              { name: 'script_edit', arguments: { projectPath: project, ...args } },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          ),
          refusal,
        );
      }
      assert.ok(!existsSync(join(project, 'tint.gdshader')), 'the refused create writes nothing');
      assert.equal(readFileSync(join(project, 'kept.gdshader'), 'utf8'), shaderText);
      assert.equal(readFileSync(join(project, 'notes.txt'), 'utf8'), 'notes\n');
      const shaderCode = `${shaderText}\nvoid fragment() {\n\tCOLOR *= tint;\n}\n`;
      const shader = await call('resource_edit', {
        projectPath: project,
        op: 'create_shader',
        resourcePath: 'res://tint.gdshader',
        shaderType: 'canvas_item',
        code: shaderCode,
      });
      assert.equal(get(shader, 'shaderPath'), 'res://tint.gdshader', JSON.stringify(shader));
      assert.equal(
        readFileSync(join(project, 'tint.gdshader'), 'utf8'),
        shaderCode,
        'and the tool the refusal names writes the shader',
      );
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
  }
}
