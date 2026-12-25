import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { keptWhole, type OperationsRig } from '../support/engine/rig.js';
import { runRefusedOperation } from '../support/engine/scripts.js';
import { get, text } from '../support/json.js';

function writeFixtureScene(projectDir: string): void {
  writeFileSync(
    join(projectDir, 'fixture_scene.tscn'),
    [
      '[gd_scene format=3]',
      '',
      '[node name="Root" type="Node2D"]',
      '',
      '[node name="Child" type="Node2D" parent="."]',
      '',
      '[node name="Panel" type="Control" parent="."]',
      '',
      '[node name="Zone" type="Area2D" parent="."]',
      '',
    ].join('\n'),
  );
}

function writeImportedResource(projectDir: string): void {
  writeFileSync(join(projectDir, 'art.png'), 'fixture bytes, never decoded');
  writeFileSync(
    join(projectDir, 'art.png.import'),
    [
      '[remap]',
      '',
      'importer="texture"',
      'type="CompressedTexture2D"',
      '',
      '[deps]',
      '',
      'source_file="res://art.png"',
      '',
      '[params]',
      '',
      'compress/mode=0',
      '',
    ].join('\n'),
  );
}

export function checksProjectSettings({ godotPath, projectDir, operation }: OperationsRig): void {
  const name = operation('get_project_setting', { setting: 'application/config/name' });
  assert.equal(get(name, 'exists'), true);
  assert.equal(get(name, 'value'), 'GdharnessEngineFixture');
  assert.deepEqual(
    [get(name, 'at_default'), get(name, 'default_value')],
    [false, ''],
    `a name the project set is not at the default, which it names: ${JSON.stringify(name)}`,
  );
  const width = operation('get_project_setting', { setting: 'display/window/size/viewport_width' });
  assert.deepEqual(
    [get(width, 'exists'), get(width, 'at_default'), get(width, 'default_value')],
    [true, true, undefined],
    `a setting the project never set exists, at its default: ${JSON.stringify(width)}`,
  );

  const written = operation('set_project_setting', {
    setting: 'fixture/vector',
    value: { _type: 'Vector2', x: 3, y: 4 },
  });
  assert.equal(get(written, 'was_new'), true);
  assert.equal(get(written, 'was_default'), false, 'a setting nobody registers has no default');
  assert.equal(get(written, 'saved'), true);
  const described = operation('set_project_setting', {
    setting: 'application/config/description',
    value: 'A fixture',
  });
  assert.deepEqual(
    [get(described, 'old_value'), get(described, 'was_new'), get(described, 'was_default')],
    ['', true, true],
    `a registered setting at its default is new to the file: ${JSON.stringify(described)}`,
  );
  const renamed = operation('set_project_setting', {
    setting: 'application/config/name',
    value: 'GdharnessEngineFixture',
  });
  assert.deepEqual(
    [get(renamed, 'old_value'), get(renamed, 'was_new'), get(renamed, 'was_default')],
    ['GdharnessEngineFixture', false, false],
    `one the file sets is not: ${JSON.stringify(renamed)}`,
  );
  assert.equal(
    get(written, 'new_value', '_type'),
    'Vector2',
    'a tagged value should survive as its own type',
  );
  const readBack = operation('get_project_setting', { setting: 'fixture/vector' });
  assert.deepEqual(
    { x: get(readBack, 'value', 'x'), y: get(readBack, 'value', 'y') },
    { x: 3, y: 4 },
    'the setting should come back as the vector it went in as',
  );
  assert.equal(
    get(readBack, 'at_default'),
    undefined,
    'and a setting nothing registers has no default to be at',
  );

  const counted = operation('set_project_setting', {
    setting: 'debug/file_logging/max_log_files',
    value: 50,
  });
  assert.equal(get(counted, 'new_value'), 50, 'an int setting takes an int');
  assert.match(
    readFileSync(join(projectDir, 'project.godot'), 'utf8'),
    /^file_logging\/max_log_files=50$/m,
    'and project.godot records it as one, not as 50.0',
  );

  const truncated = runRefusedOperation(godotPath, projectDir, 'set_project_setting', {
    setting: 'debug/file_logging/max_log_files',
    value: 50.5,
  });
  assert.notEqual(truncated.status, 0, 'a number the setting cannot hold is refused, not truncated');
  assert.match(
    `${truncated.stdout}\n${truncated.stderr}`,
    /max_log_files is declared as int, which holds whole numbers, and 50\.5 would be cut to fit/,
    `the refusal should say why:\n${truncated.stderr.trim()}`,
  );
  const worded = runRefusedOperation(godotPath, projectDir, 'set_project_setting', {
    setting: 'debug/file_logging/max_log_files',
    value: 'many',
  });
  assert.notEqual(worded.status, 0, 'a word where a number goes is refused');
  assert.match(
    `${worded.stdout}\n${worded.stderr}`,
    /max_log_files is declared as int, and "many" \(String\) cannot become one\./,
    `and says it cannot become one:\n${worded.stderr.trim()}`,
  );
  assert.match(
    readFileSync(join(projectDir, 'project.godot'), 'utf8'),
    /^file_logging\/max_log_files=50$/m,
    'and a refused write leaves the file as it was',
  );
  const filter = 'rendering/textures/canvas_textures/default_texture_filter';
  const nearest = operation('set_project_setting', { setting: filter, value: 'Nearest' });
  assert.equal(get(nearest, 'new_value'), 0, `Nearest is 0: ${JSON.stringify(nearest)}`);
  assert.match(
    readFileSync(join(projectDir, 'project.godot'), 'utf8'),
    /^textures\/canvas_textures\/default_texture_filter=0$/m,
    'and is written as its number',
  );
  const blurry = runRefusedOperation(godotPath, projectDir, 'set_project_setting', {
    setting: filter,
    value: 'Blurry',
  });
  assert.match(
    `${blurry.stdout}\n${blurry.stderr}`,
    /default_texture_filter is an enum, and Blurry is none of its values: send .*Nearest.*Linear/,
    `a name the enum lacks is refused with its names:\n${blurry.stderr.trim()}`,
  );
  operation('unset_project_setting', { setting: filter });
}

export function checksProjectSettingOrder({ projectFile, operation }: OperationsRig): void {
  const turnedAround = (file: string): string => {
    const [preamble = '', ...sections] = file.split(/\n(?=\[)/);
    const reversed = sections.map((section) => {
      const [head = '', ...body] = section.replace(/\n+$/, '').split('\n');
      const entries: string[] = [];
      for (const line of body) {
        if (/^[\w"/.-]+=/.test(line) || entries.length === 0) {
          entries.push(line);
        } else {
          entries[entries.length - 1] += `\n${line}`;
        }
      }
      const kept = entries.filter((entry) => entry !== '');
      return `${head}\n\n${kept.toReversed().join('\n')}`;
    });
    const ending = /\n*$/.exec(file)?.[0] ?? '';
    return `${preamble}\n${reversed.toReversed().join('\n\n')}${ending}`;
  };
  const engineOrder = readFileSync(projectFile, 'utf8');
  writeFileSync(projectFile, turnedAround(engineOrder));
  const handOrdered = readFileSync(projectFile, 'utf8');
  assert.notEqual(handOrdered, engineOrder, 'the fixture has more than one key to turn around');
  const unchanged = operation('set_project_setting', {
    setting: 'application/config/description',
    value: 'A fixture',
  });
  assert.deepEqual(
    [get(unchanged, 'saved'), get(unchanged, 'unchanged')],
    [false, true],
    `a setting given the value it holds is not saved: ${JSON.stringify(unchanged)}`,
  );
  assert.equal(readFileSync(projectFile, 'utf8'), handOrdered, 'and the file is left byte for byte');
  assert.equal(get(unchanged, 'note'), undefined, 'a value the file holds needs no word on defaults');
  const atDefault = operation('set_project_setting', {
    setting: 'internationalization/locale/fallback',
    value: 'en',
  });
  assert.deepEqual(
    [get(atDefault, 'saved'), get(atDefault, 'unchanged'), get(atDefault, 'note')],
    [
      false,
      true,
      '"en" is already this setting\'s default, which project.godot holds no line for: the engine reads it wherever internationalization/locale/fallback is asked for, so nothing was written.',
    ],
    JSON.stringify(atDefault),
  );
  assert.equal(readFileSync(projectFile, 'utf8'), handOrdered, 'and nothing is written for it');
  const redescribed = operation('set_project_setting', {
    setting: 'application/config/description',
    value: 'Another fixture',
  });
  assert.equal(get(redescribed, 'saved'), true, JSON.stringify(redescribed));
  assert.equal(
    readFileSync(projectFile, 'utf8'),
    handOrdered.replace('config/description="A fixture"', 'config/description="Another fixture"'),
    'a changed setting changes its own line and moves nothing',
  );
  const beforeSection = readFileSync(projectFile, 'utf8');
  operation('set_project_setting', { setting: 'editor/import/use_multiple_threads', value: false });
  const withSection = readFileSync(projectFile, 'utf8');
  assert.match(withSection, /^\[editor\]\n\nimport\/use_multiple_threads=false$/m, withSection);
  const linesOf = (file: string): string[] => file.split('\n').filter((line) => line !== '');
  assert.deepEqual(
    linesOf(withSection).filter(
      (line) => line !== '[editor]' && line !== 'import/use_multiple_threads=false',
    ),
    linesOf(beforeSection),
    'a new section is added whole and nothing else moves',
  );

  const beforeNew = readFileSync(projectFile, 'utf8');
  const widht = operation('set_project_setting', {
    setting: 'display/window/size/viewport_widht',
    value: 800,
  });
  assert.match(
    text(get(widht, 'note')),
    /^No setting display\/window\/size\/viewport_widht existed, so this wrote a new one, which the engine reads only where something asks for it by that name\. The nearest settings? (is|are) display\/window\/size\/viewport_width[,.]/,
    JSON.stringify(widht),
  );
  assert.match(readFileSync(projectFile, 'utf8'), /^window\/size\/viewport_widht=800$/m);
  const own = operation('set_project_setting', { setting: 'fixture_game/tempo', value: 3 });
  assert.equal(
    get(own, 'note'),
    undefined,
    `a section nothing declares has nothing to be near: ${JSON.stringify(own)}`,
  );
  assert.match(readFileSync(projectFile, 'utf8'), /^\[fixture_game\]\n\ntempo=3$/m);
  const unwritten = operation('unset_project_setting', { setting: 'display/window/size/viewport_widht' });
  assert.deepEqual(
    [get(unwritten, 'removed'), get(unwritten, 'old_value'), get(unwritten, 'default_value')],
    [true, 800, null],
    JSON.stringify(unwritten),
  );
  assert.doesNotMatch(readFileSync(projectFile, 'utf8'), /viewport_widht/);
  assert.match(readFileSync(projectFile, 'utf8'), /^\[fixture_game\]\n\ntempo=3$/m, 'and the rest stays');
  operation('set_project_setting', { setting: 'display/window/size/viewport_width', value: 640 });
  const engineDeclared = operation('unset_project_setting', {
    setting: 'display/window/size/viewport_width',
  });
  assert.deepEqual(
    [get(engineDeclared, 'removed'), get(engineDeclared, 'old_value'), get(engineDeclared, 'default_value')],
    [true, 640, 1152],
    `a declared setting goes back to the engine's default: ${JSON.stringify(engineDeclared)}`,
  );
  assert.doesNotMatch(readFileSync(projectFile, 'utf8'), /viewport_width=/);
  const unsaid = readFileSync(projectFile, 'utf8');
  const nothing = operation('unset_project_setting', { setting: 'display/window/size/viewport_width' });
  assert.deepEqual(
    [get(nothing, 'removed'), get(nothing, 'saved'), get(nothing, 'note')],
    [
      false,
      false,
      'project.godot does not set display/window/size/viewport_width, so there was nothing to take out.',
    ],
    JSON.stringify(nothing),
  );
  assert.equal(readFileSync(projectFile, 'utf8'), unsaid, 'and an unset of a line not there writes nothing');
  const unoverridden = operation('set_project_setting', {
    setting: 'display/window/size/viewport_width',
    value: 700,
  });
  operation('set_project_setting', { setting: 'display/window/size/viewport_width.mobile', value: 320 });
  const overridden = operation('set_project_setting', {
    setting: 'display/window/size/viewport_width',
    value: 800,
  });
  assert.deepEqual(
    [get(unoverridden, 'overrides'), get(overridden, 'overrides'), get(overridden, 'overridesNote')],
    [
      undefined,
      { mobile: 320 },
      'Not every build reads what was written: one with the feature mobile reads 320 from display/window/size/viewport_width.mobile. Set or unset an override to change what its builds read.',
    ],
    JSON.stringify([unoverridden, overridden]),
  );
  writeFileSync(projectFile, beforeNew);
}

export function checksAutoloads({
  godotPath,
  projectDir,
  projectFile,
  operation,
  named,
}: OperationsRig): void {
  const beforeAutoload = readFileSync(projectFile, 'utf8');
  const added = operation('add_autoload', { name: 'Hero', path: 'made/hero.gd' });
  assert.equal(get(added, 'action'), 'added');
  keptWhole(beforeAutoload, readFileSync(projectFile, 'utf8'), 'adding an autoload');
  const withHero = readFileSync(projectFile, 'utf8');
  const again = operation('add_autoload', { name: 'Hero', path: 'made/hero.gd' });
  assert.deepEqual([get(again, 'action'), get(again, 'saved')], ['unchanged', false], JSON.stringify(again));
  assert.equal(readFileSync(projectFile, 'utf8'), withHero, 'and the file is left as it was');
  const hero = named(get(operation('list_autoloads', {}), 'autoloads'), 'Hero');
  assert.ok(hero, 'the autoload that was just added should be listed');
  assert.deepEqual(
    [get(hero, 'enabled'), get(hero, 'global'), get(hero, 'file_exists')],
    [true, true, true],
    'the leading asterisk makes the name global',
  );
  const quiet = operation('add_autoload', { name: 'Quiet', path: 'made/hero.gd', global: false });
  assert.deepEqual([get(quiet, 'enabled'), get(quiet, 'global')], [true, false], JSON.stringify(quiet));
  assert.match(
    readFileSync(projectFile, 'utf8'),
    /^Quiet="res:\/\/made\/hero\.gd"$/m,
    'written with no asterisk',
  );
  const listedQuiet = named(get(operation('list_autoloads', {}), 'autoloads'), 'Quiet');
  assert.deepEqual([get(listedQuiet, 'enabled'), get(listedQuiet, 'global')], [true, false]);
  const removedQuiet = operation('remove_autoload', { name: 'Quiet' });
  assert.deepEqual([get(removedQuiet, 'removed'), get(removedQuiet, 'saved')], [true, true]);
  const disabled = runRefusedOperation(godotPath, projectDir, 'add_autoload', {
    name: 'Off',
    path: 'made/hero.gd',
    enabled: false,
  });
  assert.equal(disabled.answer, null, 'an autoload cannot be added disabled, since it would load anyway');
  assert.match(disabled.stderr, /global: false keeps its name out of the global scope/, disabled.stderr);
  const beforeClash = readFileSync(projectFile, 'utf8');
  const clashes = [
    ['Input', 'it is the engine class Input, and every script naming Input would reach the autoload instead'],
    ['Vector2', 'it is the built-in type Vector2'],
    ['match', 'it is a GDScript keyword'],
    ['2nd', 'it is not an identifier, which a script could name'],
    ['FixtureHero', 'res://made/hero.gd declares it as its class_name'],
  ].map(([clash, reason]) => {
    const rejected = runRefusedOperation(godotPath, projectDir, 'add_autoload', {
      name: clash,
      path: 'made/hero.gd',
    });
    return [
      rejected.answer,
      rejected.stderr.includes(`"${clash}" cannot name an autoload: ${reason}. Nothing was written`),
    ];
  });
  assert.deepEqual(
    clashes,
    clashes.map(() => [null, true]),
    `each name is refused with its reason: ${JSON.stringify(clashes)}`,
  );
  assert.equal(readFileSync(projectFile, 'utf8'), beforeClash, 'and nothing was written for any of them');
  operation('add_autoload', { name: 'Mönch', path: 'made/hero.gd' });
  assert.ok(named(get(operation('list_autoloads', {}), 'autoloads'), 'Mönch'), 'a Unicode name is taken');
  assert.equal(get(operation('remove_autoload', { name: 'Mönch' }), 'removed'), true);
  assert.equal(get(operation('remove_autoload', { name: 'Hero' }), 'removed'), true);
  assert.equal(
    readFileSync(projectFile, 'utf8'),
    beforeAutoload,
    'adding then removing an autoload should give project.godot back byte for byte',
  );

  writeFixtureScene(projectDir);
  const notAScene = runRefusedOperation(godotPath, projectDir, 'set_main_scene', {
    scene_path: 'made/hero.gd',
  });
  assert.equal(notAScene.answer, null, JSON.stringify(notAScene.answer));
  assert.match(
    notAScene.stderr,
    /res:\/\/made\/hero\.gd is a GDScript, not a scene, and the main scene has to be one\. .*res:\/\/fixture_scene\.tscn/,
    notAScene.stderr,
  );
  assert.equal(get(operation('set_main_scene', { scene_path: 'fixture_scene.tscn' }), 'saved'), true);
  assert.equal(
    get(operation('get_project_setting', { setting: 'application/run/main_scene' }), 'value'),
    'res://fixture_scene.tscn',
  );

  const nothingImported = operation('get_import_status', {});
  assert.equal(get(nothingImported, 'summary', 'total'), 0, 'scripts and scenes are not imported');
  assert.match(
    text(get(nothingImported, 'note')),
    /loads scripts and scenes as they are/,
    `and the answer says so: ${JSON.stringify(nothingImported)}`,
  );

  writeImportedResource(projectDir);
  const status = operation('get_import_status', { include_up_to_date: true });
  assert.equal(get(status, 'summary', 'total'), 1, 'the one importable resource should be found');
  assert.equal(get(status, 'note'), undefined, 'with something imported there is nothing to explain');
  assert.equal(get(status, 'resources', 0, 'path'), 'res://art.png');
  assert.equal(get(status, 'resources', 0, 'import_file_exists'), true);

  assert.equal(
    get(operation('get_import_options', { resource_path: 'art.png' }), 'params', 'compress/mode'),
    0,
  );
  const options = operation('set_import_options', {
    resource_path: 'art.png',
    options: { 'compress/mode': 2 },
  });
  assert.deepEqual(get(options, 'updated_options'), ['compress/mode']);
  assert.deepEqual(get(options, 'changed'), { 'compress/mode': { was: 0, now: 2 } }, JSON.stringify(options));
  assert.equal(
    get(operation('get_import_options', { resource_path: 'art.png' }), 'params', 'compress/mode'),
    2,
    'the option should have been written into the .import file',
  );
}
