import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOOL_SPECS } from '../../src/tool-definitions.js';
import type { OperationsRig } from '../support/engine/rig.js';
import { runRefusedOperation } from '../support/engine/scripts.js';
import { asArray, asNumber, asString, get } from '../support/json.js';

export function checksScriptCreation({ godotPath, projectDir, operation }: OperationsRig): unknown {
  const created = operation('create_script', {
    script_path: 'made/hero.gd',
    class_name: 'FixtureHero',
    extends: 'Node2D',
    template: 'state_machine',
  });
  assert.deepEqual(
    [get(created, 'class_name'), get(created, 'extends')],
    ['FixtureHero', 'Node2D'],
    'the class and base are read off the script the engine parsed',
  );
  assert.equal(get(created, 'full_path'), 'res://made/hero.gd');
  assert.equal(get(created, 'parses'), true, 'the answer says the engine accepted what was written');
  const heroSource = readFileSync(join(projectDir, 'made', 'hero.gd'), 'utf8');
  assert.match(heroSource, /^class_name FixtureHero/m, 'the class_name should be written first');
  assert.match(heroSource, /func change_state/, 'the state_machine template should be the one used');
  const heroUid = get(created, 'uid');
  assert.match(String(heroUid), /^uid:\/\/[a-z0-9]+$/, 'the answer names the uid it wrote');
  assert.equal(
    readFileSync(join(projectDir, 'made', 'hero.gd.uid'), 'utf8'),
    `${String(heroUid)}\n`,
    'the sidecar holds the uid the answer names, as the editor writes it',
  );
  const leftUid = 'uid://dfde0vm55ws7m';
  writeFileSync(join(projectDir, 'made', 'returned.gd.uid'), `${leftUid}\n`);
  const returned = operation('create_script', { script_path: 'made/returned.gd', extends: 'Node' });
  assert.equal(get(returned, 'uid'), leftUid, 'a sidecar already there is the uid the engine reads');
  assert.equal(readFileSync(join(projectDir, 'made', 'returned.gd.uid'), 'utf8'), `${leftUid}\n`);

  for (const [template, base] of [
    ['singleton', 'Node'],
    ['state_machine', 'Node'],
    ['component', 'Node'],
    ['resource', 'Resource'],
    ['none', 'Node'],
  ] as const) {
    const made = operation('create_script', {
      script_path: `made/${template}_template.gd`,
      template: template === 'none' ? '' : template,
    });
    assert.deepEqual(
      [get(made, 'parses'), get(made, 'extends'), get(made, 'class_name')],
      [true, base, null],
      `the ${template} template should parse under every warning, on ${base}: ${JSON.stringify(made)}`,
    );
    const written = readFileSync(join(projectDir, 'made', `${template}_template.gd`), 'utf8');
    assert.match(written, /^extends /m, `the ${template} template was written`);
    assert.doesNotMatch(
      written,
      new RegExp(`\\b(${TOOL_SPECS.map((spec) => spec.name).join('|')})\\b`),
      `the ${template} template names no gdharness tool`,
    );
  }
  assert.match(
    readFileSync(join(projectDir, 'made', 'resource_template.gd'), 'utf8'),
    /^extends Resource\n## Data kept in a \.tres file/,
  );
  for (const [base, spelling] of [
    ['Node', 'Node'],
    ['FixtureHero', 'FixtureHero, a Node2D,'],
  ] as const) {
    const misplaced = runRefusedOperation(godotPath, projectDir, 'create_script', {
      script_path: 'made/misplaced.gd',
      extends: base,
      template: 'resource',
    });
    assert.equal(misplaced.answer, null, `the resource template on ${base} is refused`);
    assert.match(
      misplaced.stderr,
      new RegExp(
        `The resource template is written for a Resource, and extends ${spelling} is not one\\. Give extends a Resource class, or leave it out for Resource\\. Nothing was written\\.`,
      ),
      misplaced.stderr,
    );
    assert.ok(!existsSync(join(projectDir, 'made', 'misplaced.gd')), 'and nothing is written');
  }
  assert.equal(
    readFileSync(join(projectDir, 'made', 'none_template.gd'), 'utf8'),
    'extends Node\n',
    'with no template, the script is what was asked for and nothing else',
  );
  const broken = runRefusedOperation(godotPath, projectDir, 'create_script', {
    script_path: 'made/broken.gd',
    content:
      'class_name FixtureBroken\nextends Node2D\n\n\nfunc _ready() -> void:\n\tvar loose = 1\n\n\nclass Inner:\n\textends Resource\n',
  });
  assert.equal(broken.status, 0, 'a script that was written is a success, whatever it says');
  assert.equal(get(broken.answer, 'parses'), false, 'a script the engine refuses is reported as not parsing');
  assert.deepEqual(
    [get(broken.answer, 'extends'), get(broken.answer, 'class_name')],
    ['Node2D', 'FixtureBroken'],
    JSON.stringify(broken.answer),
  );
  assert.match(broken.stderr, /loose/, 'the reason is on stderr, where the server reads it from');
  rmSync(join(projectDir, 'made', 'broken.gd'));
  const nameless = runRefusedOperation(godotPath, projectDir, 'create_script', {
    script_path: 'made/nameless.gd',
    content: 'extends Node2D\n\n\nfunc _ready() -> void:\n\tvar loose = 1\n',
  });
  assert.deepEqual(
    [get(nameless.answer, 'parses'), get(nameless.answer, 'extends'), get(nameless.answer, 'class_name')],
    [false, 'Node2D', null],
    `a header read off the text with no class_name names none: ${JSON.stringify(nameless.answer)}`,
  );
  rmSync(join(projectDir, 'made', 'nameless.gd'));

  const whole = 'class_name FixtureWhole\nextends Sprite2D\n\n\nfunc _ready() -> void:\n\tpass\n';
  const wrote = operation('create_script', { script_path: 'made/whole.gd', content: whole });
  assert.equal(readFileSync(join(projectDir, 'made', 'whole.gd'), 'utf8'), whole, 'the file is the content');
  assert.deepEqual(
    [get(wrote, 'parses'), get(wrote, 'class_name'), get(wrote, 'extends')],
    [true, 'FixtureWhole', 'Sprite2D'],
    `and the answer is what the engine read in it: ${JSON.stringify(wrote)}`,
  );
  rmSync(join(projectDir, 'made', 'whole.gd'));
  const doubled = runRefusedOperation(godotPath, projectDir, 'create_script', {
    script_path: 'made/doubled.gd',
    extends: 'Node2D',
    content: whole,
  });
  assert.equal(doubled.answer, null, 'content with a header argument beside it is refused');
  assert.match(
    doubled.stderr,
    /content is the whole file, so extends cannot be given with it/,
    doubled.stderr,
  );
  assert.ok(!existsSync(join(projectDir, 'made', 'doubled.gd')), 'and nothing is written');

  for (const [file, header, said] of [
    [
      'taken',
      { class_name: 'FixtureHero', extends: 'Node' },
      'class_name FixtureHero is taken: res://made/hero.gd declares it, and a second script of that name does not compile. Give this one another class_name, or script_edit rename the first. Nothing was written.',
    ],
    [
      'engine_named',
      { class_name: 'Node2D', extends: 'Node' },
      'class_name Node2D is the name of an engine class, which a script cannot take. Give it another class_name, or leave className out. Nothing was written.',
    ],
    [
      'misnamed_base',
      { extends: 'FixtureHeroo' },
      'extends names FixtureHeroo, which is neither an engine class nor a class_name this project declares. The nearest is FixtureHero. Nothing was written.',
    ],
  ] as const) {
    const refused = runRefusedOperation(godotPath, projectDir, 'create_script', {
      script_path: `made/${file}.gd`,
      ...header,
    });
    assert.equal(refused.answer, null, `${file}: ${JSON.stringify(refused.answer)}`);
    assert.ok(refused.stderr.includes(said), `${file}: ${refused.stderr}`);
    assert.ok(!existsSync(join(projectDir, 'made', `${file}.gd`)), `${file}: and nothing is written`);
  }

  return heroUid;
}

export function checksRefusedScriptAdditions({ godotPath, projectDir, operation }: OperationsRig): void {
  const plain = 'extends Node2D\n\n\nfunc _ready() -> void:\n\tpass\n';
  operation('create_script', { script_path: 'made/plain.gd', content: plain });
  for (const [modification, reason] of [
    [
      { type: 'add_variable', name: 'position', varType: 'Vector2' },
      /additions: line 3 of the script with them \("var position: Vector2"\), Parse Error: Member "position" redefined \(original in native class 'Node2D'\); /,
    ],
    [
      { type: 'add_function', name: 'stray', body: 'nowhere_at_all()' },
      /line 9 of the script with them \("nowhere_at_all\(\)"\), .*nowhere_at_all/,
    ],
  ] as const) {
    const refused = runRefusedOperation(godotPath, projectDir, 'modify_script', {
      script_path: 'made/plain.gd',
      modifications: [modification],
    });
    assert.equal(refused.answer, null, `${modification.name}: ${JSON.stringify(refused.answer)}`);
    assert.match(
      refused.stderr,
      /Nothing was changed: made\/plain\.gd parses now, and would not with these additions: /,
      refused.stderr,
    );
    assert.match(refused.stderr, reason, refused.stderr);
    assert.equal(
      readFileSync(join(projectDir, 'made', 'plain.gd'), 'utf8'),
      plain,
      'and the script is as it was',
    );
  }
  rmSync(join(projectDir, 'made', 'plain.gd'));
  const unmended = runRefusedOperation(godotPath, projectDir, 'create_script', {
    script_path: 'made/unmended.gd',
    content: 'extends Node\n\n\nfunc _ready() -> void:\n\tmend()\n',
  });
  assert.equal(get(unmended.answer, 'parses'), false, JSON.stringify(unmended.answer));
  const still = runRefusedOperation(godotPath, projectDir, 'modify_script', {
    script_path: 'made/unmended.gd',
    modifications: [{ type: 'add_variable', name: 'pace', varType: 'float', defaultValue: '1.0' }],
  });
  assert.equal(get(still.answer, 'parses'), false, `${JSON.stringify(still.answer)} ${still.stderr}`);
  assert.match(readFileSync(join(projectDir, 'made', 'unmended.gd'), 'utf8'), /^var pace: float = 1\.0$/m);
  const mended = runRefusedOperation(godotPath, projectDir, 'modify_script', {
    script_path: 'made/unmended.gd',
    modifications: [{ type: 'add_function', name: 'mend', body: 'pass' }],
  });
  assert.equal(get(mended.answer, 'parses'), true, `${JSON.stringify(mended.answer)} ${mended.stderr}`);
  rmSync(join(projectDir, 'made', 'unmended.gd'));

  operation('create_script', {
    script_path: 'made/bare.gd',
    content: 'extends Node\nsignal hit\n\n\nfunc _ready() -> void:\n\thit.emit()\n',
  });
  const apart = operation('modify_script', {
    script_path: 'made/bare.gd',
    modifications: [
      { type: 'add_variable', name: 'speed', varType: 'float', defaultValue: '1.0' },
      { type: 'add_variable', name: 'lives', varType: 'int', defaultValue: '3' },
    ],
  });
  assert.equal(
    readFileSync(join(projectDir, 'made', 'bare.gd'), 'utf8'),
    'extends Node\nsignal hit\n\nvar speed: float = 1.0\nvar lives: int = 3\n\n\nfunc _ready() -> void:\n\thit.emit()\n',
  );
  assert.deepEqual(
    asArray(get(apart, 'modifications_applied')).map((applied) => get(applied, 'line')),
    [4, 5],
    `and the lines answered are the ones they are on: ${JSON.stringify(apart)}`,
  );
  rmSync(join(projectDir, 'made', 'bare.gd'));

  const ready = (body: string): string => `\n\nfunc _ready() -> void:\n\t${body}\n`;
  for (const [content, modifications, expected] of [
    [
      `extends Node\n## What this node is for.\n## And a second line.\n${ready('hit.emit(int(speed))')}`,
      [
        { type: 'add_signal', name: 'hit', params: 'by: int' },
        { type: 'add_variable', name: 'speed', varType: 'float', defaultValue: '1.0' },
      ],
      `extends Node\n## What this node is for.\n## And a second line.\n\nsignal hit(by: int)\n\nvar speed: float = 1.0\n${ready('hit.emit(int(speed))')}`,
    ],
    [
      `extends Node\n## What this node is for.\n${ready('print(speed)')}`,
      [{ type: 'add_variable', name: 'speed', varType: 'float', defaultValue: '1.0' }],
      `extends Node\n## What this node is for.\n\nvar speed: float = 1.0\n${ready('print(speed)')}`,
    ],
    [
      `extends Node\nvar kept: int = 1\n${ready('hit.emit()')}`,
      [{ type: 'add_signal', name: 'hit' }],
      `extends Node\n\nsignal hit\n\nvar kept: int = 1\n${ready('hit.emit()')}`,
    ],
  ] as const) {
    runRefusedOperation(godotPath, projectDir, 'create_script', {
      script_path: 'made/documented.gd',
      content,
    });
    const laid = runRefusedOperation(godotPath, projectDir, 'modify_script', {
      script_path: 'made/documented.gd',
      modifications,
    });
    assert.equal(readFileSync(join(projectDir, 'made', 'documented.gd'), 'utf8'), expected);
    assert.equal(get(laid.answer, 'parses'), true, `${JSON.stringify(laid.answer)} ${laid.stderr}`);
    rmSync(join(projectDir, 'made', 'documented.gd'));
  }
}

export function checksScriptModifications({ godotPath, projectDir, operation }: OperationsRig): void {
  const modified = operation('modify_script', {
    script_path: 'made/hero.gd',
    modifications: [
      { type: 'add_variable', name: 'speed', varType: 'float', defaultValue: '4.0' },
      { type: 'add_variable', name: 'lives', defaultValue: '3' },
      { type: 'add_variable', name: 'home', defaultValue: 'Vector2(1, 2)' },
      { type: 'add_variable', name: 'owner_node', defaultValue: 'get_parent()' },
      { type: 'add_variable', name: 'target' },
      { type: 'add_function', name: 'halt', body: 'speed = 0.0' },
    ],
  });
  assert.equal(get(modified, 'total_modifications'), 6, 'every modification should be applied');
  assert.equal(get(modified, 'parses'), true, 'and what they made parses under every warning');
  const onTheirLines = (answer: unknown): void => {
    const written = readFileSync(join(projectDir, 'made', 'hero.gd'), 'utf8').split('\n');
    const keywords: Record<string, string> = {
      add_function: 'func',
      add_variable: 'var',
      add_signal: 'signal',
      add_constant: 'const',
    };
    for (const applied of asArray(get(answer, 'modifications_applied'))) {
      assert.match(
        written[asNumber(get(applied, 'line')) - 1] ?? '',
        new RegExp(
          `^${keywords[asString(get(applied, 'type'))] ?? '?'} ${asString(get(applied, 'name'))}\\b`,
        ),
        `${JSON.stringify(applied)} should name the line its declaration is on`,
      );
    }
  };
  onTheirLines(modified);
  onTheirLines(
    operation('modify_script', {
      script_path: 'made/hero.gd',
      modifications: [
        { type: 'add_function', name: 'placed_first', body: 'placed_third.emit()' },
        { type: 'add_variable', name: 'placed_second', varType: 'int' },
        { type: 'add_signal', name: 'placed_third' },
      ],
    }),
  );
  const modifiedSource = readFileSync(join(projectDir, 'made', 'hero.gd'), 'utf8');

  const refused = runRefusedOperation(godotPath, projectDir, 'modify_script', {
    script_path: 'made/hero.gd',
    modifications: [
      { type: 'add_variable', name: 'fine', varType: 'int' },
      { type: 'add_variable', name: '' },
      { type: 'add_signal', name: 'not a name' },
    ],
  });
  assert.equal(refused.answer, null, 'a call with an addition it cannot make answers nothing');
  assert.match(
    refused.stderr,
    /Nothing was changed: modification 2 has no name; modification 3 is named 'not a name', which GDScript does not accept as a name/,
    refused.stderr,
  );
  assert.doesNotMatch(refused.stderr, /modify only adds/, 'nothing given was declared already');
  assert.equal(
    readFileSync(join(projectDir, 'made', 'hero.gd'), 'utf8'),
    modifiedSource,
    'and nothing is written',
  );
  const duplicated = runRefusedOperation(godotPath, projectDir, 'modify_script', {
    script_path: 'made/hero.gd',
    modifications: [
      { type: 'add_variable', name: 'speed', varType: 'int' },
      { type: 'add_function', name: 'fresh' },
      { type: 'add_signal', name: 'fresh' },
      { type: 'add_constant', name: 'NOTHING' },
    ],
  });
  assert.equal(duplicated.answer, null, 'a call adding a name already there answers nothing');
  const speedLine = modifiedSource.split('\n').findIndex((line) => line.startsWith('var speed')) + 1;
  assert.match(
    duplicated.stderr,
    new RegExp(
      `Nothing was changed: modification 1 adds speed, and the script already declares var speed on line ${speedLine}; modification 3 adds fresh, which modification 2 adds too; modification 4 is a constant with no defaultValue, and a constant needs a value\\. modify only adds members\\. To change one the script declares already, edit its lines in the file`,
    ),
    duplicated.stderr,
  );
  assert.equal(
    readFileSync(join(projectDir, 'made', 'hero.gd'), 'utf8'),
    modifiedSource,
    'and nothing is written',
  );
  assert.match(modifiedSource, /var speed: float = 4\.0/, 'the variable should carry its type and default');
  assert.match(
    modifiedSource,
    /var lives: int = 3/,
    'a value with no type gets the type it evaluates to, so it parses where an inferred declaration is an error',
  );
  assert.match(modifiedSource, /var home: Vector2 = Vector2\(1, 2\)/, 'a constructor evaluates to its type');
  assert.match(
    modifiedSource,
    /var owner_node: Variant = get_parent\(\)/,
    'a value nothing can evaluate here is Variant rather than a guess the engine would refuse',
  );
  assert.match(modifiedSource, /var target: Variant/, 'no type and no value is spelled out as Variant');
  assert.match(
    modifiedSource,
    /func halt\(\) -> void:\n\tspeed = 0\.0/,
    'a function with no return type returns void',
  );

  const constant = operation('modify_script', {
    script_path: 'made/hero.gd',
    modifications: [{ type: 'add_constant', name: 'FLOOR', defaultValue: '0' }],
  });
  assert.equal(get(constant, 'parses'), true, JSON.stringify(constant));
  onTheirLines(constant);
}

export function checksScriptLineEdits({ projectDir, operation, named }: OperationsRig): void {
  const withConstant = readFileSync(join(projectDir, 'made', 'hero.gd'), 'utf8');
  assert.match(withConstant, /^const FLOOR: int = 0$/m, withConstant);
  const lines = withConstant.split('\n');
  const constantAt = lines.findIndex((line) => line.startsWith('const FLOOR'));
  assert.ok(
    constantAt > lines.findIndex((line) => line.startsWith('extends ')) &&
      constantAt < lines.findIndex((line) => line.startsWith('var ')),
    `the constant sits after the header and before the variables:\n${withConstant}`,
  );
  const spacedConstants: [string, string][] = [
    [
      'extends Node\n\nvar score: int = 0\n',
      'extends Node\n\nconst SAVE_PATH: String = "x"\n\nvar score: int = 0\n',
    ],
    [
      'extends Node\nvar score: int = 0\n',
      'extends Node\n\nconst SAVE_PATH: String = "x"\n\nvar score: int = 0\n',
    ],
    [
      'extends Node\n## The hero.\n\nvar score: int = 0\n',
      'extends Node\n## The hero.\n\nconst SAVE_PATH: String = "x"\n\nvar score: int = 0\n',
    ],
    [
      'extends Node\n\nconst FIRST: int = 1\n\nvar score: int = 0\n',
      'extends Node\n\nconst FIRST: int = 1\nconst SAVE_PATH: String = "x"\n\nvar score: int = 0\n',
    ],
  ];
  for (const [before, after] of spacedConstants) {
    writeFileSync(join(projectDir, 'made', 'constants.gd'), before);
    const placed = operation('modify_script', {
      script_path: 'made/constants.gd',
      modifications: [{ type: 'add_constant', name: 'SAVE_PATH', defaultValue: '"x"' }],
    });
    const written = readFileSync(join(projectDir, 'made', 'constants.gd'), 'utf8');
    assert.equal(written, after, `${JSON.stringify(before)} gets its constant spaced:\n${written}`);
    assert.equal(
      get(asArray(get(placed, 'modifications_applied'))[0], 'line'),
      written.split('\n').indexOf('const SAVE_PATH: String = "x"') + 1,
      'and answers the line it is on',
    );
  }

  const spacedPath = join(projectDir, 'made', 'spaced.gd');
  writeFileSync(
    spacedPath,
    'extends Node\n\n\nfunc _ready() -> void:\n\tpass\n\t# the end of ready\n\n\n## Moves it.\n@rpc\nfunc move() -> void:\n\tpass\n',
  );
  const spaced = operation('modify_script', {
    script_path: 'made/spaced.gd',
    modifications: [
      { type: 'add_function', name: 'first' },
      { type: 'add_function', name: 'second' },
      { type: 'add_function', name: 'between', position: 'after_ready' },
    ],
  });
  assert.equal(get(spaced, 'parses'), true, JSON.stringify(spaced));
  assert.equal(
    readFileSync(spacedPath, 'utf8'),
    'extends Node\n\n\nfunc _ready() -> void:\n\tpass\n\t# the end of ready\n\n\nfunc between() -> void:\n\tpass\n\n\n## Moves it.\n@rpc\nfunc move() -> void:\n\tpass\n\n\nfunc first() -> void:\n\tpass\n\n\nfunc second() -> void:\n\tpass\n',
    "each function two blank lines from its neighbours, above the next one's doc comment, and a newline at the end",
  );
  assert.deepEqual(
    asArray(get(spaced, 'modifications_applied')).map((applied) => get(applied, 'line')),
    [19, 23, 9],
    `each answered on the line its declaration is on in the file written: ${JSON.stringify(spaced)}`,
  );
  writeFileSync(
    spacedPath,
    'extends Node\n\n\nfunc _init() -> void:\n\tpass\n\t# the end of init\nfunc later() -> void:\n\tpass\n',
  );
  operation('modify_script', {
    script_path: 'made/spaced.gd',
    modifications: [{ type: 'add_function', name: 'tucked', position: 'after_init' }],
  });
  assert.equal(
    readFileSync(spacedPath, 'utf8'),
    'extends Node\n\n\nfunc _init() -> void:\n\tpass\n\t# the end of init\n\n\nfunc tucked() -> void:\n\tpass\n\n\nfunc later() -> void:\n\tpass\n',
    'a comment indented into the body above stays in that body, with no blank line to set it off',
  );
  rmSync(spacedPath);

  const info = operation('get_script_info', { script_path: 'made/hero.gd' });
  assert.equal(get(info, 'class_name'), 'FixtureHero');
  assert.equal(get(info, 'extends'), 'Node2D');
  assert.ok(named(get(info, 'functions'), 'change_state'), 'the parser should find the template functions');
  assert.ok(named(get(info, 'signals'), 'state_changed'), 'the parser should find the template signal');
  assert.equal(
    get(named(get(info, 'variables'), 'speed'), 'type'),
    'float',
    'the parser should read the type off the variable that was just added',
  );
  writeFileSync(join(projectDir, 'made', 'a_listed.gd'), 'class_name ZListed\nextends RefCounted\n');
  writeFileSync(join(projectDir, 'made', 'z_listed.gd'), 'class_name AListed\nextends RefCounted\n');
  const declared = asArray(get(operation('list_script_classes', {}), 'classes'));
  rmSync(join(projectDir, 'made', 'a_listed.gd'));
  rmSync(join(projectDir, 'made', 'z_listed.gd'));
  const classNames = declared.map((entry) => String(get(entry, 'name')));
  assert.ok(classNames.includes('AListed') && classNames.includes('ZListed'), JSON.stringify(declared));
  assert.deepEqual(
    declared.find((entry) => get(entry, 'name') === 'FixtureHero'),
    { name: 'FixtureHero', path: 'res://made/hero.gd' },
    JSON.stringify(declared),
  );
  assert.deepEqual(classNames, classNames.toSorted(), 'listed by name');
  const countedPath = join(projectDir, 'made', 'counted.gd');
  const counts = [
    'extends Node\n\nvar a := 1\n',
    'extends Node\r\n\r\nvar a := 1\r\n',
    'extends Node\nvar a := 1',
    '',
  ].map((content) => {
    writeFileSync(countedPath, content);
    return get(operation('get_script_info', { script_path: 'made/counted.gd' }), 'line_count');
  });
  rmSync(countedPath);
  assert.deepEqual(counts, [3, 3, 2, 0], 'a script counts the lines it holds');

  const documentedPath = join(projectDir, 'made', 'documented.gd');
  writeFileSync(
    documentedPath,
    [
      '## The class.',
      '## Second line.',
      'class_name Documented',
      'extends Node',
      '',
      '## How fast it runs.',
      '@export var speed: float = 1.0',
      '## Left behind by a blank line.',
      '',
      'signal undocumented',
      '',
      '## Its count.',
      '@export',
      'var count: int = 0',
      '',
      '## A part of it.',
      'class Part:',
      '\t## Its weight.',
      '\tvar weight: int = 1',
      '',
      '## Takes one life.',
      'func hurt() -> void:',
      '\t## inside a body, documenting nothing',
      '\tpass',
      'var tail: int = 0',
      '',
    ].join('\n'),
  );
  const documented = operation('get_script_info', { script_path: 'made/documented.gd' });
  const docs = (key: string): Record<string, unknown> =>
    Object.fromEntries(
      asArray(get(documented, key)).map((member): [string, unknown] => [
        String(get(member, 'name')),
        get(member, 'doc'),
      ]),
    );
  assert.equal(get(documented, 'class_doc'), 'The class.\nSecond line.', JSON.stringify(documented));
  assert.deepEqual(docs('variables'), { speed: 'How fast it runs.', count: 'Its count.', tail: undefined });
  assert.deepEqual(docs('signals'), { undocumented: undefined });
  assert.deepEqual(docs('functions'), { hurt: 'Takes one life.' });
  const part = named(get(documented, 'inner_classes'), 'Part');
  assert.equal(get(part, 'doc'), 'A part of it.');
  assert.equal(get(named(get(part, 'variables'), 'weight'), 'doc'), 'Its weight.');
  writeFileSync(documentedPath, 'extends Node\n## After the header.\n\nvar x := 1\n');
  const after = operation('get_script_info', { script_path: 'made/documented.gd' });
  assert.equal(
    get(after, 'class_doc'),
    'After the header.',
    'a block under extends, set off by a blank line',
  );
  assert.equal(get(named(get(after, 'variables'), 'x'), 'doc'), undefined);
  rmSync(documentedPath);
}
