import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { declaredClassLines } from '../../src/class-declarations.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { runFixture } from '../support/engine/fixtures.js';
import { createProject, shippedScripts } from '../support/engine/project.js';
import { runOperation, runRefusedOperation } from '../support/engine/scripts.js';
import { asArray, get } from '../support/json.js';
import { sweep } from '../support/sweep.js';

export function testTheClassListIsTheEnginesOwn(godotPath: string): void {
  const projectDir = createProject(godotPath);
  try {
    const scripts: Record<string, string> = {
      'outer.gd':
        'class_name Outer\nextends Node\n\n\nclass Inner:\n\textends RefCounted\n\tvar label: String = ""\n\n\tclass Deeper:\n\t\textends Node\n',
      'shapes.gd':
        'class_name Shapes\nextends Node\n\n\nclass Bare:\n\tvar count: int = 0\n\n\nclass Inline extends Node2D:\n\tvar moved: int = 0\n\n\nclass ByPathAgain:\n\textends "res://outer.gd"\n',
      'plain.gd': 'class_name Plain\nextends Outer\n',
      'same_line.gd': 'class_name SameLine extends Outer.Inner\n',
      'leaf.gd': 'class_name Leaf\nextends Outer.Inner\n',
      'deep.gd': 'class_name Deep\nextends Outer.Inner.Deeper\n',
      'by_path.gd': 'class_name ByPath\nextends "res://outer.gd"\n',
      'by_path_inner.gd': 'class_name ByPathInner\nextends "res://outer.gd".Inner\n',
      'by_path_deeper.gd': 'class_name ByPathDeeper\nextends "res://outer.gd".Inner.Deeper\n',
      'path_to_leaf.gd': 'class_name PathToLeaf\nextends "res://leaf.gd"\n',
      'missing.gd': 'class_name Missing\nextends "res://nowhere.gd"\n',
      'uses_bare.gd': 'class_name UsesBare\nextends "res://shapes.gd".Bare\n',
      'uses_inline.gd': 'class_name UsesInline\nextends "res://shapes.gd".Inline\n',
      'uses_again.gd': 'class_name UsesAgain\nextends "res://shapes.gd".ByPathAgain\n',
      'uses_nothing.gd': 'class_name UsesNothing\nextends "res://shapes.gd".Nowhere\n',
      'nothing.gd': 'class_name Nothing\n',
      'more/sibling.gd': 'class_name Sibling\nextends Node3D\n',
      'more/beside.gd': 'class_name Beside\nextends "sibling.gd"\n',
      'more/up.gd': 'class_name Up\nextends "../outer.gd"\n',
      'more/from_root.gd': 'class_name FromRoot\nextends "outer.gd"\n',
      'more/from_root_inner.gd': 'class_name FromRootInner\nextends "outer.gd".Inner\n',
    };
    mkdirSync(join(projectDir, 'more'));
    for (const [name, source] of Object.entries(scripts)) {
      writeFileSync(join(projectDir, name), source);
    }
    const imported = spawnSyncHidden(godotPath, ['--headless', '--path', projectDir, '--import'], {
      encoding: 'utf8',
      timeout: 180000,
    });
    assert.equal(imported.status, 0, `the engine imports the project: ${imported.stderr}`);
    const cache = join(projectDir, '.godot', 'global_script_class_cache.cfg');
    const theEngines = readFileSync(cache, 'utf8');
    const bases = (cacheText: string): Record<string, string> => {
      const found: Record<string, string> = {};
      for (const entry of cacheText.matchAll(/"base": &"([^"]*)",\s*"class": &"([^"]*)"/g)) {
        found[entry[2] ?? ''] = entry[1] ?? '';
      }
      return found;
    };
    // 4.8 opens a relative extends path from the script naming it, earlier engines from the project root.
    const [major = 0, minor = 0] = (
      /^(\d+)\.(\d+)/.exec(spawnSyncHidden(godotPath, ['--version'], { encoding: 'utf8' }).stdout) ?? []
    )
      .slice(1)
      .map(Number);
    const fromTheScript = major > 4 || (major === 4 && minor >= 8);
    assert.deepEqual(
      Object.fromEntries(
        ['Leaf', 'SameLine', 'ByPath', 'ByPathInner', 'Missing', 'UsesBare', 'Beside', 'FromRoot'].map(
          (name) => [name, bases(theEngines)[name]],
        ),
      ),
      {
        Leaf: '',
        SameLine: '',
        ByPath: 'Node',
        ByPathInner: 'RefCounted',
        Missing: '',
        UsesBare: 'RefCounted',
        Beside: fromTheScript ? 'Node3D' : '',
        FromRoot: fromTheScript ? '' : 'Node',
      },
      theEngines,
    );

    const rebuilt = runOperation(godotPath, projectDir, 'refresh_class_cache', {});
    assert.deepEqual(
      { added: get(rebuilt, 'added'), removed: get(rebuilt, 'removed'), changed: get(rebuilt, 'changed') },
      { added: [], removed: [], changed: [] },
      `a rebuild over the engine's own list changes nothing: ${JSON.stringify(rebuilt)}`,
    );
    assert.deepEqual(
      bases(readFileSync(cache, 'utf8')),
      bases(theEngines),
      'and writes the bases the engine wrote',
    );
    assert.equal(readFileSync(cache, 'utf8'), theEngines, 'byte for byte');
  } finally {
    sweep(projectDir);
  }
}

export function testOurNamesStandAsideForAProjectsClasses(godotPath: string): void {
  const declared = new Set<string>();
  for (const script of shippedScripts()) {
    const source = readFileSync(join('src', 'godot', script.slice('res://'.length)), 'utf8');
    for (const found of source.matchAll(/^\s*(?:const|class|enum|static var|var)\s+([A-Z]\w*)/gm)) {
      const name = found[1] ?? '';
      if (/[a-z]/.test(name)) {
        declared.add(name);
      }
    }
  }
  assert.ok(
    declared.size >= 64,
    `the shipped scripts declare names in a class's casing: ${[...declared].join(', ')}`,
  );
  const unprefixed = [...declared].filter((name) => !name.startsWith('Gdh'));
  assert.deepEqual(unprefixed, [], 'a name a project could also declare is shadowed by the project');
  const bare = [...declared].map((name) => name.replace(/^Gdh/, ''));

  const asClasses = createProject(godotPath);
  try {
    mkdirSync(join(asClasses, 'clashes'));
    for (const name of bare) {
      writeFileSync(
        join(asClasses, 'clashes', `${name.toLowerCase()}.gd`),
        `class_name ${name}\nextends RefCounted\n`,
      );
    }
    const imported = spawnSyncHidden(godotPath, ['--headless', '--path', asClasses, '--import'], {
      encoding: 'utf8',
      timeout: 180000,
    });
    assert.equal(imported.status, 0, `the engine imports the project: ${imported.stderr}`);
    const listed = readFileSync(join(asClasses, '.godot', 'global_script_class_cache.cfg'), 'utf8');
    assert.ok(
      bare.every((name) => listed.includes(`"class": &"${name}"`)),
      `every clashing class is one the engine lists: ${listed}`,
    );
    standsAside(godotPath, asClasses, 'classes');
  } finally {
    sweep(asClasses);
  }

  const asAutoloads = createProject(godotPath);
  try {
    writeFileSync(join(asAutoloads, 'clash.gd'), 'extends Node\n');
    const settings = join(asAutoloads, 'project.godot');
    const autoloads = bare.map((name) => `${name}="*res://clash.gd"`).join('\n');
    writeFileSync(settings, `${readFileSync(settings, 'utf8')}\n[autoload]\n\n${autoloads}\n`);
    standsAside(godotPath, asAutoloads, 'autoloads');
  } finally {
    sweep(asAutoloads);
  }
}

function standsAside(godotPath: string, projectDir: string, beside: string): void {
  assert.equal(
    get(runFixture(godotPath, projectDir, 'typed'), 'checked'),
    shippedScripts().length,
    `every shipped script compiles beside the project's ${beside}`,
  );
  const rebuilt = runOperation(godotPath, projectDir, 'refresh_class_cache', {});
  assert.ok(
    Array.isArray(get(rebuilt, 'added')),
    `and an operation runs and answers: ${JSON.stringify(rebuilt)}`,
  );
}

export function testTheProjectsClassesStandBesideTheEngines(godotPath: string): void {
  const dir = createProject(godotPath);
  try {
    const scripts: Record<string, string> = {
      'creature.gd': 'class_name Creature\nextends Node2D\n',
      'dragon.gd': 'class_name Dragon\nextends Creature\n',
      'wyrm.gd': 'extends "res://dragon.gd"\n',
      'wyvern.gd': 'class_name Wyvern\nextends "wyrm.gd"\n',
      'shape.gd': '@abstract\nclass_name Shape\nextends Resource\n\n\n@abstract func area() -> float\n',
      'polygon.gd': '@abstract class_name Polygon extends Shape\n',
      'circle.gd': 'class_name Circle\nextends Shape\n\n\nfunc area() -> float:\n\treturn 1.0\n',
      'plain.gd': 'class_name Plain\n',
      'body.gd': 'class_name Body\nextends PhysicsBody2D\n',
    };
    for (const [file, source] of Object.entries(scripts)) {
      writeFileSync(join(dir, file), source);
    }
    const mine = new Set(['Body', 'Circle', 'Creature', 'Dragon', 'Plain', 'Polygon', 'Shape', 'Wyvern']);
    const project_classes = Object.fromEntries(declaredClassLines(dir));
    const operation = (name: string, params: Record<string, unknown>): unknown =>
      runOperation(godotPath, dir, name, { ...params, project_classes });
    const names = (list: unknown): string[] =>
      asArray(list)
        .map((entry) => String(get(entry, 'name')))
        .filter((name) => mine.has(name));

    const found = operation('query_classes', { filter: 'creature' });
    assert.deepEqual(
      [get(found, 'classes'), get(found, 'project_classes')],
      [[], [{ name: 'Creature', path: 'res://creature.gd', extends: 'Node2D', abstract: false }]],
      JSON.stringify(found),
    );
    assert.deepEqual(
      names(get(operation('query_classes', { category: 'node2d' }), 'project_classes')),
      ['Body', 'Creature', 'Dragon', 'Wyvern'],
      'a category is the engine class a project class is built on',
    );
    assert.deepEqual(
      names(get(operation('query_classes', { instantiable_only: true }), 'project_classes')),
      ['Circle', 'Creature', 'Dragon', 'Plain', 'Wyvern'],
      'the @abstract classes and one on an abstract engine class are left out, and one extending an @abstract class is kept',
    );

    const node2d = operation('inspect_inheritance', { class_name: 'Node2D' });
    assert.deepEqual(
      [names(get(node2d, 'project_children')), names(get(node2d, 'project_descendants'))],
      [['Creature'], ['Body', 'Creature', 'Dragon', 'Wyvern']],
      JSON.stringify(node2d),
    );
    assert.ok(asArray(get(node2d, 'all_descendants')).includes('Camera2D'), 'beside the engine classes');

    const dragon = operation('inspect_inheritance', { class_name: 'Dragon' });
    assert.deepEqual(
      [
        get(dragon, 'declared_in'),
        get(dragon, 'parent_class'),
        get(dragon, 'ancestors'),
        names(get(dragon, 'project_children')),
        get(dragon, 'abstract'),
        get(dragon, 'can_instantiate'),
      ],
      [
        'res://dragon.gd',
        'Creature',
        ['Creature', 'Node2D', 'CanvasItem', 'Node', 'Object'],
        ['Wyvern'],
        false,
        true,
      ],
      JSON.stringify(dragon),
    );
    const shape = operation('inspect_inheritance', { class_name: 'Shape' });
    assert.deepEqual(
      [
        get(shape, 'ancestors'),
        names(get(shape, 'project_children')),
        get(shape, 'abstract'),
        get(shape, 'can_instantiate'),
      ],
      [['Resource', 'RefCounted', 'Object'], ['Circle', 'Polygon'], true, false],
      JSON.stringify(shape),
    );

    const misspelt = runRefusedOperation(godotPath, dir, 'inspect_inheritance', {
      class_name: 'Dragn',
      project_classes,
    });
    assert.match(
      misspelt.stderr,
      /Class not found: Dragn\..* The nearest class a project script declares is Dragon\. Neither the engine nor a project script declares it\./,
      misspelt.stderr,
    );
    const read = runRefusedOperation(godotPath, dir, 'query_class_info', {
      class_name: 'Dragon',
      project_classes,
    });
    assert.match(
      read.stderr,
      /Dragon is not an engine class: it is the class_name res:\/\/dragon\.gd declares, .*script_info structure/,
      read.stderr,
    );
  } finally {
    sweep(dir);
  }
}
