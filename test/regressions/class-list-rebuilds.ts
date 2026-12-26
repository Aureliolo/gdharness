import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { staleAgainst, staleClassNames } from '../../src/class-cache.js';
import { classDeclarers, declaredClasses, declaredClassLines } from '../../src/class-declarations.js';
import { runOperation } from '../../src/headless.js';
import { get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { listedPaths, rebuildClassList } from '../support/regression/class-list-operations.js';
import { godotClassList } from '../support/regression/imported-files.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testARebuiltClassListAnswersAGoneScriptsClassAsRemoved(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('class list rebuild regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rebuilt-list-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Rebuilt"\n',
      'kept.gd': 'class_name KeptClass\nextends Node\n',
      '.godot/global_script_class_cache.cfg': godotClassList([
        ['GoneClass', 'Node', 'res://gone.gd'],
        ['KeptClass', 'Node', 'res://kept.gd'],
      ]),
    });
    const outcome = await runOperation(
      { godotPath, script: resolve('src', 'godot', 'operations', 'godot_operations.gd'), debug: false },
      'refresh_class_cache',
      {},
      project,
    );
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.deepEqual(outcome.payload['removed'], ['GoneClass'], JSON.stringify(outcome.payload));
    assert.deepEqual(outcome.payload['added'], [], JSON.stringify(outcome.payload));
    assert.doesNotMatch(
      readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8'),
      /GoneClass/,
    );
  } finally {
    sweep(project);
  }
}

const TWICE_DECLARED_PAIRS: readonly (readonly [name: string, first: string, last: string])[] = [
  ['Cas', 'a.gd', 'B.gd'],
  ['Deep', 'deep/x/y.gd', 'deep/z.gd'],
  ['Delta', 'a/s2.gd', 's1.gd'],
  ['Fol', 'b/k.gd', 'C/k.gd'],
  ['FolNat', 'd9/k.gd', 'd10/k.gd'],
  ['Nat', 's9.gd', 's10.gd'],
  ['TwIcon', 'tw/a1.gd', 'tw/A2.gd'],
  ['Und', '_v.gd', 'V.gd'],
];

const TWICE_DECLARED: Readonly<Record<string, string>> = {
  'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Twice"\n',
  'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>\n',
  ...Object.fromEntries(
    TWICE_DECLARED_PAIRS.flatMap(([name, first, last]) => [
      [first, `class_name ${name}\nvar x := 1\n`],
      [last, `class_name ${name}\nvar x := 1\n`],
    ]),
  ),
  'tw/a1.gd': '@icon("res://icon.svg")\nclass_name TwIcon\nextends Node\nvar x := 1\n',
  'tw/A2.gd': '@tool\nclass_name TwIcon\nextends Node2D\nvar x := 1\n',
};

function twiceDeclaredAt(at: 'first' | 'last'): Map<string, string> {
  return new Map(
    TWICE_DECLARED_PAIRS.map(([name, first, last]) => [name, `res://${at === 'first' ? first : last}`]),
  );
}

function aListAtEachFirstDeclarer(): string {
  const entry = (name: string, path: string): string => {
    const icon = name === 'TwIcon' ? 'res://icon.svg' : '';
    const base = name === 'TwIcon' ? 'Node' : 'RefCounted';
    return `{\n"base": &"${base}",\n"class": &"${name}",\n"icon": "${icon}",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "${path}"\n}`;
  };
  return `list=[${[...twiceDeclaredAt('first')].map(([name, path]) => entry(name, path)).join(', ')}]\n`;
}

function twiceDeclaredAnswer(
  name: string,
  scripts: readonly string[],
  kept: string,
): Record<string, unknown> {
  const listed = `${scripts.slice(0, -1).join(', ')} and ${scripts.at(-1) ?? ''}`;
  return {
    class: name,
    scripts,
    kept,
    note:
      `${name} is declared by ${listed}. Godot fails all but one of them with "Class "${name}" hides a ` +
      `global script class". The list keeps ${kept}, and the editor may keep another at its next start. ` +
      'Rename the class in all but one script.',
  };
}

export function testATwiceDeclaredClassGoesWhereTheFirstScanPutsIt(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-twice-declared-'));
  try {
    writeTree(project, TWICE_DECLARED);
    assert.deepEqual(
      classDeclarers(project),
      new Map(TWICE_DECLARED_PAIRS.map(([name, first, last]) => [name, [`res://${first}`, `res://${last}`]])),
    );
    assert.deepEqual(declaredClasses(project), twiceDeclaredAt('last'));
    assert.deepEqual(
      new Map([...declaredClassLines(project)].map(([name, line]) => [name, line.path])),
      twiceDeclaredAt('last'),
    );
    assert.deepEqual(staleAgainst(twiceDeclaredAt('first'), project), []);
    assert.deepEqual(staleAgainst(twiceDeclaredAt('last'), project), []);
    assert.deepEqual(
      staleAgainst(new Map([...twiceDeclaredAt('last'), ['Delta', 'res://gone.gd']]), project),
      ['Delta'],
    );
  } finally {
    sweep(project);
  }
}

export async function testARebuiltClassListHoldsATwiceDeclaredClassOnce(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('twice-declared class rebuild regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-twice-rebuilt-'));
  try {
    writeTree(project, TWICE_DECLARED);
    const outcome = await rebuildClassList(godotPath, project);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.deepEqual(listedPaths(project), twiceDeclaredAt('last'));
    const twice = outcome.payload['twiceDeclared'];
    assert.ok(Array.isArray(twice), JSON.stringify(outcome.payload));
    assert.deepEqual(
      twice.toSorted((a: { class: string }, b: { class: string }) => (a.class < b.class ? -1 : 1)),
      TWICE_DECLARED_PAIRS.map(([name, first, last]) =>
        twiceDeclaredAnswer(name, [`res://${first}`, `res://${last}`], `res://${last}`),
      ),
    );
    assert.deepEqual(staleClassNames(project), []);
  } finally {
    sweep(project);
  }
}

export async function testARebuildKeepsTheListsPickOfATwiceDeclaredClass(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log("list's twice-declared pick regression skipped (Godot not found)");
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-twice-kept-'));
  try {
    writeTree(project, {
      ...TWICE_DECLARED,
      '.godot/global_script_class_cache.cfg': aListAtEachFirstDeclarer(),
    });
    const outcome = await rebuildClassList(godotPath, project);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const { added, removed, changed } = outcome.payload;
    assert.deepEqual({ added, removed, changed }, { added: [], removed: [], changed: [] });
    assert.deepEqual(listedPaths(project), twiceDeclaredAt('first'));
    assert.deepEqual(staleClassNames(project), []);
  } finally {
    sweep(project);
  }
}

export async function testACSharpClassBesideAGDScriptOneIsListedOnce(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('C# beside GDScript class regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-twice-sharp-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Sharp"\n',
      'sharp.gd': 'class_name Sharp\nextends Node\nvar x := 1\n',
      'Sharp.cs': 'using Godot;\n[GlobalClass]\npublic partial class Sharp : Node {}\n',
      '.godot/global_script_class_cache.cfg':
        'list=[{\n"base": &"Node",\n"class": &"Sharp",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"C#",\n"path": "res://Sharp.cs"\n}]\n',
    });
    const outcome = await rebuildClassList(godotPath, project);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.deepEqual(outcome.payload['carried'], ['Sharp'], JSON.stringify(outcome.payload));
    assert.deepEqual(outcome.payload['changed'], [], JSON.stringify(outcome.payload));
    assert.deepEqual(outcome.payload['twiceDeclared'], [
      twiceDeclaredAnswer('Sharp', ['res://Sharp.cs', 'res://sharp.gd'], 'res://Sharp.cs'),
    ]);
    assert.deepEqual(listedPaths(project), new Map([['Sharp', 'res://Sharp.cs']]));
    assert.deepEqual(staleClassNames(project), []);
  } finally {
    sweep(project);
  }
}

export function testAClassListedAtAFileItsLanguageDoesNotOwnIsStale(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-foreign-path-'));
  const csharp = (path: string): string =>
    `list=[{\n"base": &"Node",\n"class": &"Ex",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"C#",\n"path": "${path}"\n}]\n`;
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Foreign"\n',
      'ex.gd': 'class_name Ex\nextends Node\n',
      'uses.gd': 'extends Ex\n',
      'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"/>\n',
      'Ex.cs': 'using Godot;\n[GlobalClass]\npublic partial class Ex : Node {}\n',
      'Ex.txt': 'not a script\n',
    });
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    mkdirSync(dirname(cache), { recursive: true });
    writeFileSync(cache, godotClassList([['Ex', 'Node', 'res://icon.svg']]));
    assert.deepEqual(staleClassNames(project), ['Ex'], 'a GDScript entry at an .svg');
    writeFileSync(cache, csharp('res://Ex.txt'));
    assert.deepEqual(staleClassNames(project), ['Ex'], 'a C# entry at a .txt');
    writeFileSync(cache, csharp('res://Ex.cs'));
    assert.deepEqual(staleClassNames(project), [], 'a C# entry at its .cs');
  } finally {
    sweep(project);
  }
}

export async function testAClassMovedFromAGoneDeclarerIsAnsweredChanged(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('moved class regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-moved-class-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Moved"\n',
      'm1.gd': 'class_name Mv\nvar x := 1\n',
      'm3.gd': 'class_name Mv\nvar x := 1\n',
      'kept.gd': 'class_name Kept\nvar x := 1\n',
      '.godot/global_script_class_cache.cfg': godotClassList([
        ['Kept', 'RefCounted', 'res://kept.gd'],
        ['Mv', 'RefCounted', 'res://m2.gd'],
      ]),
    });
    const outcome = await rebuildClassList(godotPath, project);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const { added, removed, changed } = outcome.payload;
    assert.deepEqual({ added, removed, changed }, { added: [], removed: [], changed: ['Mv'] });
    assert.deepEqual(listedPaths(project).get('Mv'), 'res://m3.gd');
  } finally {
    sweep(project);
  }
}

export async function testTheRebuildsAnswerSaysHowToMendATwiceDeclaredClass(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('twice-declared answer regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-twice-answer-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-twice-answer-rt-'));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="TwiceAnswer"\n',
    's1.gd': 'class_name Delta\nvar x := 1\n',
    'a/s2.gd': 'class_name Delta\nvar x := 1\n',
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: godotPath, GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtimeDir },
  });
  try {
    await server.initialize('twice-answer');
    const response = await server.request(
      'tools/call',
      { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const answered = parseTextContent(response);
    assert.ok(answered !== null, textOf(response) ?? JSON.stringify(response));
    assert.deepEqual(get(answered, 'twiceDeclared'), [
      twiceDeclaredAnswer('Delta', ['res://a/s2.gd', 'res://s1.gd'], 'res://s1.gd'),
    ]);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}
