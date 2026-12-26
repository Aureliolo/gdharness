import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runFixture } from '../support/engine/fixtures.js';
import type { OperationsRig } from '../support/engine/rig.js';
import { runRefusedOperation } from '../support/engine/scripts.js';
import { asArray, asNumber, asObject, asString, get } from '../support/json.js';
import { solidPng } from '../support/png.js';

export function checksProjectDiagnostics({ projectDir, operation }: OperationsRig): void {
  const health = operation('get_project_health', {});
  assert.match(asString(get(health, 'grade')), /^[A-F]$/);
  assert.ok(asNumber(get(health, 'checks', 'scripts', 'total_scripts')) > 0, 'the project has scripts in it');
  for (const [category, check] of Object.entries(asObject(get(health, 'checks')))) {
    const details = asArray(get(check, 'details'));
    assert.equal(get(check, 'passed'), details.length === 0, `${category}: ${JSON.stringify(check)}`);
    for (const detail of details) {
      assert.ok(
        asArray(get(health, 'issues')).some(
          (issue) => get(issue, 'check') === category && get(issue, 'detail') === detail,
        ),
        `${category}'s ${JSON.stringify(detail)} should be an issue: ${JSON.stringify(get(health, 'issues'))}`,
      );
    }
  }

  assert.equal(
    get(health, 'checks', 'structure', 'passed'),
    true,
    `no layout is asked for: ${JSON.stringify(health)}`,
  );
  assert.equal(
    get(health, 'checks', 'config', 'passed'),
    true,
    `no presets is no fault: ${JSON.stringify(health)}`,
  );
  assert.ok(
    asArray(get(health, 'recommendations')).some((said) =>
      String(said).includes('No export presets are configured'),
    ),
    `and the missing presets are still recommended: ${JSON.stringify(get(health, 'recommendations'))}`,
  );
  const notedCount = (checked: unknown): number =>
    Number(
      asArray(get(checked, 'recommendations'))
        .map((said) => /^(\d+) scripts outside addons\/ have TODO or FIXME comments/.exec(String(said))?.[1])
        .find(Boolean) ?? 0,
    );
  const validatedIssues = (): number =>
    asArray(get(operation('validate_project', {}), 'warnings'))
      .filter((warning) => get(warning, 'check') === 'scripts')
      .map((warning) => Number.parseInt(asString(get(warning, 'message')), 10))
      .find(Boolean) ?? 0;
  const unnoted = notedCount(operation('get_project_health', {}));
  const unvalidated = validatedIssues();
  const noted = join(projectDir, 'noted_for_later.gd');
  const addonNoted = join(projectDir, 'addons', 'vendored', 'noted_upstream.gd');
  mkdirSync(dirname(addonNoted), { recursive: true });
  writeFileSync(addonNoted, 'extends Node\n\n\n# TODO: upstream work\nfunc later() -> void:\n\tpass\n');
  writeFileSync(noted, 'extends Node\n\n\n#TODO: something later\nfunc later() -> void:\n\tpass\n');
  try {
    assert.equal(
      validatedIssues(),
      unvalidated + 1,
      'validation counts the noted script outside addons/ alone',
    );
    const withNotes = operation('get_project_health', {});
    assert.equal(
      get(withNotes, 'checks', 'scripts', 'passed'),
      true,
      `a TODO fails nothing: ${JSON.stringify(withNotes)}`,
    );
    assert.equal(
      notedCount(withNotes),
      unnoted + 1,
      `and is said as something to look at: ${JSON.stringify(withNotes)}`,
    );
  } finally {
    rmSync(noted);
    rmSync(join(projectDir, 'addons', 'vendored'), { recursive: true, force: true });
  }

  operation('set_project_setting', { setting: 'application/run/main_scene', value: 'uid://b0gusb0gusb0g' });
  try {
    const unresolved = operation('get_project_health', {});
    assert.equal(get(unresolved, 'checks', 'config', 'passed'), false, JSON.stringify(unresolved));
    assert.ok(
      asArray(get(unresolved, 'checks', 'config', 'details')).includes(
        "Main scene uid://b0gusb0gusb0g does not resolve: no file in the project's uid cache has it, so the file has gone or the project has not been imported yet (project_import refresh_uids imports it)",
      ),
      JSON.stringify(unresolved),
    );
  } finally {
    operation('set_project_setting', {
      setting: 'application/run/main_scene',
      value: 'res://fixture_scene.tscn',
    });
  }

  const presetless = operation('validate_project', { preset: 'Nope' });
  assert.equal(get(presetless, 'valid'), false, JSON.stringify(presetless));
  assert.ok(asArray(get(presetless, 'checks_performed')).includes('export_preset'));
  assert.ok(
    asArray(get(presetless, 'issues')).some(
      (issue) => get(issue, 'message') === 'No export preset is named Nope: the project has none',
    ),
    JSON.stringify(presetless),
  );

  mkdirSync(join(projectDir, 'chain'), { recursive: true });
  writeFileSync(join(projectDir, 'chain', 'leaf.gd'), 'extends Node\n');
  writeFileSync(
    join(projectDir, 'chain', 'middle.gd'),
    'extends Node\n\nconst Leaf = preload("res://chain/leaf.gd")\n',
  );
  const usages = operation('find_resource_usages', { resource_path: 'chain/leaf.gd' });
  const middle = asArray(get(usages, 'usages')).find(
    (entry) => get(entry, 'file') === 'res://chain/middle.gd',
  );
  assert.ok(middle, `the file holding the reference should be named:\n${JSON.stringify(usages)}`);
  assert.equal(get(middle, 'references', 0, 'kind'), 'preload');
  assert.equal(get(usages, 'summary', 'by_kind', 'preload'), 1);
  assert.equal(get(usages, 'class_name'), null, 'leaf.gd declares no class_name');

  writeFileSync(join(projectDir, 'made', 'knight.gd'), 'extends FixtureHero\n');
  writeFileSync(
    join(projectDir, 'made', 'spawner.gd'),
    'extends Node\n\nfunc spawn() -> FixtureHero:\n\treturn FixtureHero.new()\n',
  );
  writeFileSync(
    join(projectDir, 'made', 'hero.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://made/hero.gd" id="1"]\n\n[node name="Hero" type="Node2D"]\nscript = ExtResource("1")\n',
  );
  const byName = operation('find_resource_usages', { resource_path: 'made/hero.gd' });
  assert.equal(get(byName, 'class_name'), 'FixtureHero');
  const kinds = new Map(
    asArray(get(byName, 'usages')).map((entry) => [
      asString(get(entry, 'file')),
      asArray(get(entry, 'references')).map((reference) => get(reference, 'kind')),
    ]),
  );
  assert.deepEqual(kinds.get('res://made/knight.gd'), ['extends'], JSON.stringify(byName));
  assert.deepEqual(kinds.get('res://made/spawner.gd'), ['class_name', 'class_name']);
  assert.deepEqual(kinds.get('res://made/hero.tscn'), ['ext_resource']);
  assert.equal(get(byName, 'summary', 'files_with_usages'), 3);
}

export function checksTheClassCache(
  { godotPath, projectDir, operation }: OperationsRig,
  heroUid: unknown,
): void {
  writeFileSync(join(projectDir, 'made', 'squire.gd'), 'class_name FixtureSquire\nextends FixtureHero\n');
  const stale = join(projectDir, 'made', 'stale.gd');
  writeFileSync(stale, 'extends Node\n');
  mkdirSync(join(projectDir, '.godot'), { recursive: true });
  writeFileSync(
    join(projectDir, '.godot', 'global_script_class_cache.cfg'),
    'list=[{\n"base": &"Node",\n"class": &"Stale",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "res://made/stale.gd"\n}]\n',
  );
  const rebuilt = operation('refresh_class_cache', {});
  assert.deepEqual(get(rebuilt, 'removed'), ['Stale'], JSON.stringify(rebuilt));
  const listed = asArray(get(rebuilt, 'added'));
  assert.ok(
    listed.includes('FixtureHero') && listed.includes('FixtureSquire'),
    `added: ${listed.join(', ')}`,
  );
  assert.deepEqual(get(rebuilt, 'skipped'), [], 'every script with a class_name loads');
  const known = runFixture(godotPath, projectDir, 'class_list');
  assert.equal(get(known, 'classes', 'FixtureSquire', 'base'), 'FixtureHero', JSON.stringify(known));
  assert.equal(get(known, 'classes', 'FixtureHero', 'base'), 'Node2D');
  assert.equal(get(known, 'classes', 'FixtureHero', 'path'), 'res://made/hero.gd');
  assert.equal(get(known, 'classes', 'Stale'), undefined, 'the stale entry is gone');
  rmSync(stale);

  const cacheFile = join(projectDir, '.godot', 'global_script_class_cache.cfg');
  const csharp = (className: string, path: string): string =>
    `{\n"base": &"Node",\n"class": &"${className}",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"C#",\n"path": "${path}"\n}`;
  writeFileSync(join(projectDir, 'made', 'Foe.cs'), 'public partial class Foe : Godot.Node {}\n');
  writeFileSync(
    cacheFile,
    `list=[${csharp('Foe', 'res://made/Foe.cs')}, ${csharp('Lost', 'res://made/Lost.cs')}]\n`,
  );
  try {
    const refreshed = operation('refresh_class_cache', {});
    assert.deepEqual(get(refreshed, 'carried'), ['Foe'], JSON.stringify(refreshed));
    assert.doesNotMatch(readFileSync(cacheFile, 'utf8'), /"Lost"/, 'one whose file has gone is dropped');
    assert.match(
      readFileSync(cacheFile, 'utf8'),
      /"class": &"Foe"[\s\S]*"language": &"C#"/,
      'and the kept one is in the file',
    );
  } finally {
    rmSync(join(projectDir, 'made', 'Foe.cs'));
    assert.equal(
      get(operation('refresh_class_cache', {}), 'carried'),
      undefined,
      'and gone again with its file',
    );
  }

  writeFileSync(join(projectDir, 'made', 'unimported.gd'), 'extends Node\n');
  const absent = operation('get_uid', { resource_path: 'made/unimported.gd' });
  rmSync(join(projectDir, 'made', 'unimported.gd'));
  assert.deepEqual([get(absent, 'uid'), Object.hasOwn(asObject(absent), 'exists')], [null, false]);
  assert.equal(get(absent, 'file'), 'res://made/unimported.gd');
  assert.match(
    String(get(absent, 'message')),
    /refresh_uids/,
    'and it names the op that makes one, since that is the next thing the caller wants',
  );
  const minted = operation('get_uid', { resource_path: 'made/hero.gd' });
  assert.deepEqual(
    [Object.hasOwn(asObject(minted), 'exists'), get(minted, 'uid')],
    [false, heroUid],
    'the sidecar create_script wrote is the uid the engine reads',
  );
  writeFileSync(
    join(projectDir, 'uid_scene.tscn'),
    '[gd_scene format=3 uid="uid://c4c550daekhi1"]\n\n[node name="S" type="Node"]\n',
  );
  writeFileSync(join(projectDir, 'bare_scene.tscn'), '[gd_scene format=3]\n\n[node name="B" type="Node"]\n');
  writeFileSync(join(projectDir, 'uid_art.png'), solidPng(10, 10, 10));
  writeFileSync(
    join(projectDir, 'uid_art.png.import'),
    '[remap]\n\nimporter="texture"\nuid="uid://bsrmp7ti1112c"\n',
  );
  writeFileSync(join(projectDir, 'raw_art.png'), solidPng(10, 10, 10));
  try {
    const uidOf = (path: string): unknown[] => {
      const answer = operation('get_uid', { resource_path: path });
      return [
        Object.hasOwn(asObject(answer), 'exists'),
        get(answer, 'uid'),
        get(answer, 'from') ?? get(answer, 'message'),
      ];
    };
    assert.deepEqual(uidOf('uid_scene.tscn'), [false, 'uid://c4c550daekhi1', "the file's header"]);
    assert.deepEqual(uidOf('uid_art.png'), [false, 'uid://bsrmp7ti1112c', 'res://uid_art.png.import']);
    assert.deepEqual(uidOf('bare_scene.tscn'), [
      false,
      null,
      'Its header carries no uid. The editor writes one when it saves the file. refresh_uids does not, and a headless save does not either.',
    ]);
    assert.deepEqual(uidOf('raw_art.png'), [
      false,
      null,
      'It has not been imported, and the import is what gives it a UID: project_import reimport imports it.',
    ]);
  } finally {
    for (const file of [
      'uid_scene.tscn',
      'bare_scene.tscn',
      'uid_art.png',
      'uid_art.png.import',
      'raw_art.png',
    ]) {
      rmSync(join(projectDir, file), { force: true });
    }
  }
}

export function checksClassInfo({ operation, named }: OperationsRig): void {
  assert.deepEqual(
    [
      get(
        operation('query_class_info', { class_name: 'Control', member: 'focus_mode' }),
        'found',
        0,
        'member',
        'default',
      ),
      get(
        operation('query_class_info', { class_name: 'Button', member: 'focus_mode' }),
        'found',
        0,
        'member',
        'default',
      ),
    ],
    [0, 2],
    'the default of the class asked about, not the one declaring it',
  );
  const drawn = asArray(get(operation('query_class_info', { class_name: 'CanvasItem' }), 'properties'));
  assert.deepEqual(
    drawn.filter((one) => get(one, 'default') !== undefined),
    [],
    'and a class that cannot be made has none to give',
  );

  const withInherited = operation('query_class_info', {
    class_name: 'CharacterBody2D',
    include_inherited: true,
  });
  const ancestry = asArray(get(withInherited, 'inherited'));
  assert.deepEqual(
    ancestry.map((ancestor) => get(ancestor, 'class')),
    ['PhysicsBody2D', 'CollisionObject2D', 'Node2D', 'CanvasItem', 'Node', 'Object'],
    'every ancestor, nearest first',
  );
  const namedIn = (at: number, kind: string): unknown[] => asArray(get(ancestry[at], kind));
  assert.ok(
    namedIn(2, 'properties').includes('position') &&
      namedIn(4, 'methods').includes('add_child') &&
      namedIn(4, 'signals').includes('ready') &&
      namedIn(4, 'enums').includes('ProcessMode'),
    JSON.stringify(ancestry[4]),
  );
  assert.ok(named(get(withInherited, 'methods'), 'move_and_slide'), 'its own methods in full');
  assert.ok(!named(get(withInherited, 'methods'), 'add_child'), 'and only its own there');
  const inheritedSize = JSON.stringify(withInherited).length;
  assert.ok(inheritedSize < 40_000, `and the whole answer stays small: ${inheritedSize} characters`);

  const memberOf = (className: string, member: string): unknown =>
    get(operation('query_class_info', { class_name: className, member }), 'found', 0, 'member');
  assert.equal(get(memberOf('Node2D', 'position'), 'type_name'), 'Vector2', 'a value type by its own name');
  assert.equal(get(memberOf('Node', 'get_node'), 'return', 'type_name'), 'Node', 'an object by its class');
  assert.equal(get(memberOf('Object', 'get'), 'return', 'type_name'), 'Variant', 'anything as Variant');
  assert.equal(
    get(memberOf('Node', 'queue_free'), 'return', 'type_name'),
    'void',
    'nothing returned as void',
  );
  assert.equal(
    get(memberOf('Node', 'add_child'), 'args', 0, 'type_name'),
    'Node',
    'an argument named the same way',
  );
  assert.deepEqual(
    get(memberOf('TileMapLayer', 'set_cell'), 'default_args'),
    [-1, { _type: 'Vector2i', x: -1, y: -1 }, 0],
    JSON.stringify(memberOf('TileMapLayer', 'set_cell')),
  );
  assert.deepEqual(
    [
      get(memberOf('CharacterBody2D', 'move_and_slide'), 'flag_names'),
      get(memberOf('Node', 'get_child_count'), 'flag_names'),
      get(memberOf('Object', 'call'), 'flag_names'),
    ],
    [['normal'], ['normal', 'const'], ['normal', 'vararg']],
    'a plain method, a const one and one taking any number of arguments',
  );
}

export function checksInheritance({ godotPath, projectDir, operation }: OperationsRig): void {
  const inheritance = operation('inspect_inheritance', { class_name: 'Node2D' });
  assert.ok(asArray(get(inheritance, 'ancestors')).includes('CanvasItem'));
  assert.ok(asArray(get(inheritance, 'all_descendants')).includes('Camera2D'));

  const scripted = runRefusedOperation(godotPath, projectDir, 'query_class_info', {
    class_name: 'FixtureHero',
    project_classes: { FixtureHero: { path: 'res://made/hero.gd', extends: 'Node2D', abstract: false } },
  });
  assert.match(
    scripted.stderr,
    /FixtureHero is not an engine class: it is the class_name res:\/\/made\/hero\.gd declares/,
    scripted.stderr,
  );
  const nowhere = runRefusedOperation(godotPath, projectDir, 'inspect_inheritance', {
    class_name: 'FixtureNobody',
  });
  assert.match(
    nowhere.stderr,
    /Class not found: FixtureNobody\. Neither the engine nor a project script declares it\./,
    nowhere.stderr,
  );
  const misspelt = runRefusedOperation(godotPath, projectDir, 'query_class_info', {
    class_name: 'CharacterBody2',
  });
  assert.match(
    misspelt.stderr,
    /Class not found: CharacterBody2\. The nearest engine classes are CharacterBody2D, CharacterBody3D[,.].* editor_classes reads the engine's ClassDB/,
    misspelt.stderr,
  );
  const swapped = runRefusedOperation(godotPath, projectDir, 'query_class_info', { class_name: 'Lable' });
  assert.match(
    swapped.stderr,
    /Class not found: Lable\. The nearest engine class(es)? (is|are) Label[,.]/,
    swapped.stderr,
  );
  const unlike = runRefusedOperation(godotPath, projectDir, 'query_class_info', {
    class_name: 'NoSuchClass',
  });
  assert.match(
    unlike.stderr,
    /Class not found: NoSuchClass\. editor_classes reads the engine's ClassDB/,
    unlike.stderr,
  );
  const unscanned = runRefusedOperation(godotPath, projectDir, 'query_class_info', {
    class_name: 'FixtureLater',
    project_classes: {
      FixtureHero: { path: 'res://made/hero.gd', extends: 'Node2D', abstract: false },
      FixtureLater: { path: 'res://made/later.gd', extends: 'Node', abstract: false },
    },
  });
  assert.match(
    unscanned.stderr,
    /FixtureLater is not an engine class: it is the class_name res:\/\/made\/later\.gd declares/,
    unscanned.stderr,
  );
  const ownMisspelt = runRefusedOperation(godotPath, projectDir, 'query_class_info', {
    class_name: 'FixtureHerp',
    project_classes: { FixtureHero: { path: 'res://made/hero.gd', extends: 'Node2D', abstract: false } },
  });
  assert.match(
    ownMisspelt.stderr,
    /Class not found: FixtureHerp\. The nearest class a project script declares is FixtureHero, which script_info structure reads\. editor_classes reads/,
    ownMisspelt.stderr,
  );
}
