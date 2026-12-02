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

/**
 * An annotation sharing a line with a declaration does not hide it: `@abstract class_name X` is one
 * line, and a new `var` or `signal` must not land above it. Driven through the engine, since the claim
 * is that Godot accepts the resulting file.
 */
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
    // A script whose whole header is the annotated declaration. Nothing else fixes the insertion point
    // here, so a reader that cannot see through `@abstract` puts the new line at 0, above it.
    writeFileSync(
      join(project, 'marker.gd'),
      '@abstract class_name Marker\n\n\nfunc mark() -> void:\n\tpass\n',
    );
    // A use of the class. The annotation shares the line with the `extends`, so unstripped it is not an
    // `extends` line and the use gets the catch-all label. The two comments naming the class are not uses.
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
    // For `after_ready`, which has to find one annotated function and stop at the next.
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
    // A script that does not parse, its fault on line 5 until an addition above moves it.
    writeFileSync(
      join(project, 'stale.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tvar n: Resource = Node.new()\n\tprint(n)\n',
    );
    // The same use written as a path, which is classified by a different line reading the same way.
    writeFileSync(
      join(project, 'by_path.gd'),
      '@tool extends "res://shape.gd"\n\n\nfunc use() -> void:\n\tpass\n',
    );
    // The base on the declaration line, which GDScript allows. `Node2D` rather than a `RefCounted`
    // descendant, since `RefCounted` is the fallback when no `extends` is found.
    // Every other thing an annotation can sit in front of, such as `@abstract func`, in one script.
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
    // Each annotation on a line of its own above what it annotates, which GDScript allows as well.
    // A group heading stands for itself and annotates nothing under it.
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
      // The whole list rather than a search through it: a reader that drops one declaration drops
      // it silently, and a check that looks for the ones it expects cannot see what went missing.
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
          // The hint whole: splitting on whitespace would cut it at the space inside its parentheses.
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

      // An annotation alone on its line annotates the declaration under it: @export above a variable is an export.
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

      // The reverse walk reads the declaration itself, to find the uses that name the class rather
      // than the path, so it has its own answer to what a declaration looks like.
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
      // The whole tally, since a use sent to the catch-all is wrong only by not being counted as the extends it is.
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
      // The extensions as project_search reads them: ".GD" searched no file and answered no use.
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
      // Read back rather than trusted: an answer without `ok: false` is not proof that anything was written.
      assert.equal(get(written, 'success'), true, `both should be added: ${JSON.stringify(written)}`);

      // Where they landed: above the class_name is a file that does not parse, and the answer says it wrote
      // either way. The signal has its own insertion point.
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

      // The script is loaded once as it was and once as written. Only the second describes the file the
      // answer names, since the first's errors would name a line the added signal has moved.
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

      // And Godot agrees it is a script, which is the claim those line numbers stand for.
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

      // A class created is a class to whatever starts next, which reads the list and not the file.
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
      // A class declared on disk since the list was written: a script extending it, and an addition
      // naming it, read against the old list as scripts that do not parse. The list is rebuilt
      // first, and the answer names what it lacked.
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
      // A script naming its own class compiles only against a list holding it, which the engine
      // writing it started without.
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
      // The engine hands back a script whose dependency does not compile as instantiable, raising
      // only "Failed to compile depended scripts" at it, and on a second load in the same engine
      // nothing at all, which is how modify loads a script.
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

      // An export hint can only mean an export, so given alone it still writes one.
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

      // A create onto a script that exists says how its lines are changed, and writes nothing.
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

      // isStatic writes static on a function and a variable, the variable below a static one there.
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

      // An enum goes after the signals and the enums there, before the constants, on one line, and
      // a variable typed by it can come in the same call. A constant goes after a multi-line enum.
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

      // An export added below an open subgroup lands in it, and the answer and script_info name the
      // group. exportGroup moves an export to the group named, "" being none.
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

      // A file that is not GDScript is refused with what does write it.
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

/**
 * A structure read describes the script it read, in every shape a declaration comes in, on one engine
 * and project since the boot is slow. The lists are compared whole with each member paired to its
 * file: `shared` is declared twice and must appear twice, as the leaf's and as the base's.
 */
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
    // Two levels, so the walk has to keep going after the first base rather than stopping at it.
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
    // For `is_virtual`: `_draw` is on `Node2D` rather than `Node`, so a lookup stopping at the wrong
    // ancestor would find `_ready` and miss it.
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
        // A rest parameter, where the dots are syntax rather than part of the name.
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
        // Ends in the constructor's bracket and is not one constructor: the bracket closing the
        // first ( is not the last character, and the value is a float.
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
    // Commas that are not separators, and a bracket that is not the end of the signature.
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
        // A body on the declaration's own line, with a bracket and a colon of its own, which a trailing-comment
        // case cannot tell from the signature's.
        'func noted(a: int) -> void: print(a, ")")',
        '',
        '',
        // A comma inside a typed collection, which is not a separator either.
        'func from_dict(saved: Dictionary, roster: Dictionary[String, int]) -> bool:',
        '\treturn saved.size() + roster.size() > 0',
        '',
        '',
        // Wrapped, as `gdformat` does past the line length: read a line at a time it would miss the parameters
        // and return type.
        'func spread(',
        '\tfirst: int,',
        '\tsecond: String = "x",',
        ') -> bool:',
        '\treturn first > 0 and second != ""',
        '',
        '',
        // All at once: an annotation on a wrapped declaration's first line, a comma in a typed collection and a
        // rest parameter, with the return type on the closing line. No case above combines them.
        '@abstract func later(',
        '\tonly: Dictionary[String, int],',
        '\t...rest: Array,',
        ') -> void',
        '',
      ].join('\n'),
    );
    // A wrapped enum, the other half of the same fault.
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
        // The brace opens before the comment and closes on a later line, which separates the comment stripper
        // from its neighbours: it counts no brackets, since a `#` starts a comment anywhere.
        'var table := {  # keyed by name',
        '\t"a": 1,',
        '\t"b": 2,',
        '}',
        // No value and an empty string, which a default read as text told apart only by its quotes.
        '@export var tint: Color',
        'var label: String = ""',
        // A setter opens with the colon that ends the line, after the value and with none.
        'var mode: Mode = Mode.FAST:',
        '\tset(value):',
        '\t\tmode = value',
        'var count: int:',
        '\tget:',
        '\t\treturn 2',
        // A value running on: the declarations after it are still read.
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
        // Numbered on from each whole number given, in any of its spellings, and not from one the
        // file gives as an expression.
        'enum Grade { POOR, FAIR = 0x3, FINE, ODD = Mode.SLOW * 2, LATER, LOW = -1, NEXT, BIG = 1_000, BITS = 0b11 }',
        '',
      ].join('\n'),
    );
    // A file mid-edit, as an agent is likely to ask about. Joining lines until the brackets balance must
    // stop at declarations: an unclosed `print(` in a body would swallow `after`.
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
    // What a member is: a declaration at the left margin, outside every string. A base named by a
    // path relative to the script, which only resolves against the script's own directory, and a
    // Node2D at the top of it, so `_draw` is virtual only when the relative path was followed.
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
        // Closed on the line it opens on, then a declaration: toggling on any triple quote would lose it.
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
        // A hash inside the string before the quotes that close it. A comment reading of the line
        // would cut it off and leave the string open to the end of the file.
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
        // Back at the margin after the inner class, so its body has to end where this begins.
        'static var made: int = 0',
        '',
        '',
        // A Resource's virtual, which on the script's own Node2D base is an ordinary method.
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

      // The chain is resolved through the project's class list, so it has to exist before the read.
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
          // Overridden, so declared at two lines and listed at both.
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
      // A subclass reaches its bases' enums and inner classes by their bare names, as it does
      // their constants.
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

      // Asked of the engine rather than guessed from the name. The whole table, because the claim
      // is about which functions are virtual and which are not, and reading only the two that are
      // passes on an answer that calls everything virtual.
      const engineCalls = await call('script_info', {
        projectPath: project,
        op: 'structure',
        scriptPath: 'res://virtuals.gd',
      });
      assert.deepEqual(
        asArray(get(engineCalls, 'functions')).map((each) => [get(each, 'name'), get(each, 'is_virtual')]),
        [
          ['_ready', true],
          // On `Node2D`, not on `Node`, so the whole chain to the native class has to be walked.
          ['_draw', true],
          // Private by convention, so not virtual.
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
          // The dots are the syntax, so a caller building a call site gets a name it can use.
          { name: 'rest', type: 'Array', default: null, is_rest: true },
        ],
        `a rest parameter is named without its dots and says it is one: ${JSON.stringify(engineCalls)}`,
      );

      // A comma inside a default value is the same character as the one between parameters. The whole table,
      // since the fault adds entries and a check naming the expected three passes with five extra.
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
              // The comma here is inside the string, so it separates nothing.
              ['name', 'String', '"a,b"'],
              // A default of null written out is the text "null", apart from none written at all.
              ['by', 'Node', 'null'],
            ],
          ],
          // The last bracket and colon on this line belong to the body, not the signature: read to the end of
          // the line they would swallow `int) -> void`.
          ['noted', 'void', [['a', 'int', null]]],
          [
            'from_dict',
            'bool',
            [
              ['saved', 'Dictionary', null],
              // The comma is inside the type's own brackets, so it separates nothing.
              ['roster', 'Dictionary[String, int]', null],
            ],
          ],
          [
            // Wrapped across four lines, and the `-> bool` is on the last of them.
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
      // The annotation is on the first line of a declaration that runs to the fourth, so whether it
      // is seen at all depends on the joining happening before the annotations are read.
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
        // The line is where the declaration starts, not where its closing brace is.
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
        // Both of them: the one holding the unclosed bracket and the one below it. The second is
        // the whole point, since joining to the end of the file leaves the first exactly as it is.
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
        // A signal's parameters are written like a function's, and the comma inside the type is
        // not a separator either.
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
        // The `#` inside the string is not a comment, and the one after it is.
        [['LABEL', '"hash # inside"']],
        `nor of a constant, and a hash inside a string is not a comment: ${JSON.stringify(bracketed)}`,
      );

      // The type GDScript takes from a value is answered and marked inferred: a constant always has
      // its value's, a variable only with :=. One only the analyser knows is left empty, not guessed.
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

      // A native base declares nothing in a file, so the walk has nothing to do and says so with an
      // empty chain rather than by refusing the call.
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
      // An inner class is answered with its own members, in the fields the script's are in, and its
      // body ends at the first line back at the margin.
      const shaped = (entry: unknown): unknown => ({
        name: get(entry, 'name'),
        line: get(entry, 'line'),
        extends: get(entry, 'extends'),
        signals: asArray(get(entry, 'signals')).map((each) => [get(each, 'name'), get(each, 'line')]),
        variables: asArray(get(entry, 'variables')).map((each) => [get(each, 'name'), get(each, 'line')]),
        // Virtual against the inner class's own base, which the script's is not.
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
