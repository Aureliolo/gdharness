import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
