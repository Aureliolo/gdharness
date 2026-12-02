import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import {
  cachedClasses,
  classDeclarers,
  declaredClasses,
  declaredClassLines,
  staleAgainst,
  staleClassNames,
} from '../../src/class-cache.js';
import { classNotePath, readClassNote } from '../../src/class-note.js';
import type { HeadlessOutcome } from '../../src/headless.js';
import { runOperation } from '../../src/headless.js';
import { unresolvedClassIn } from '../../src/script-origins.js';
import { staleCopyNote } from '../../src/server/script-edits.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import type { OperationParams } from '../../src/tool-args.js';
import { greeting } from '../support/greeting.js';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { isRecord, parseTextContent, textOf } from '../support/json-rpc.js';
import { withFakeLanguageServer } from '../support/regression/fake-language-server.js';
import { godotClassList } from '../support/regression/imported-files.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * An export is exported when this run wrote its file. The file an earlier export left read as this
 * one's, so an export that exited cleanly having written nothing was answered as exported.
 */
/**
 * The note for an editor that kept the script it compiled before, whose reasons are written with
 * and without a full stop of their own: one with its own read as "...answered error 43.." in an
 * answer.
 */
export function testAStaleCopyNoteEndsOnce(): void {
  assert.deepEqual(
    [staleCopyNote('it did not compile: Godot answered error 43.'), staleCopyNote('it did not compile')],
    [
      'The editor serving the project still holds the copy of the script it compiled before, since reloading it failed: it did not compile: Godot answered error 43.',
      'The editor serving the project still holds the copy of the script it compiled before, since reloading it failed: it did not compile.',
    ],
  );
}

/** A class the engine could not resolve is named whatever letters its name holds. */
export function testAnUnresolvedClassIsNamedWhateverLettersItHolds(): void {
  const said = (name: string): string => `Could not resolve class "${name}", because of a parser error.`;
  assert.equal(unresolvedClassIn(said('Pattern')), 'Pattern');
  assert.equal(unresolvedClassIn(said('Größe')), 'Größe', 'a name outside ASCII');
  assert.equal(unresolvedClassIn(said('_Ünder9')), '_Ünder9', 'a leading underscore, a digit after a letter');
  assert.equal(unresolvedClassIn(said('9Lives')), null, 'a digit cannot start a name');
  assert.equal(unresolvedClassIn('Could not resolve class "", because of a parser error.'), null);
}

/**
 * The engine's errors about a script as it was before a change are left out of the answer. The
 * script is loaded between two marks to learn whether it parsed, and what it prints between them is
 * about lines that have since moved.
 */
export async function testTheErrorsOfAScriptBeforeAChangeAreLeftOutOfTheAnswer(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('script errors before a change regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-aside-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\n\nconfig/name="Aside"\n',
    );
    writeFileSync(
      join(project, 'unmended.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tmend_before_the_change()\n',
    );
    const outcome = await runOperation(
      { godotPath, script: resolve('src', 'godot', 'operations', 'godot_operations.gd'), debug: false },
      'modify_script',
      {
        script_path: 'unmended.gd',
        modifications: [{ type: 'add_variable', name: 'pace', varType: 'float', defaultValue: '1.0' }],
      },
      project,
    );
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const parseErrors = outcome.messages.filter((entry) =>
      entry.text.includes('Function "mend_before_the_change()" not found'),
    );
    assert.equal(
      parseErrors.length,
      1,
      `only the script after the change is reported, not the script as it was: ${JSON.stringify(outcome.messages)}`,
    );
  } finally {
    sweep(project);
  }
}

/**
 * A rebuild of the class list answers as removed a class whose script is gone, though the start of
 * its own engine dropped that entry before the rebuild read the list.
 */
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

/**
 * Class names two scripts declare, each with its declarers in the editor's scan order: a folder's
 * subfolders before its own files, each by FileNoCaseComparator, so a leading `_` first, digits as
 * numbers and letter case ignored. A code point sort orders Cas, Fol, FolNat, Nat, TwIcon and Und
 * the other way. A Godot 4.7.2 editor's first scan of the project kept the second of each.
 */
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

/** Each twice-declared name at its [param at] declarer. */
function twiceDeclaredAt(at: 'first' | 'last'): Map<string, string> {
  return new Map(
    TWICE_DECLARED_PAIRS.map(([name, first, last]) => [name, `res://${at === 'first' ? first : last}`]),
  );
}

/** A class list holding each twice-declared name at its first declarer, written as the editor writes one. */
function aListAtEachFirstDeclarer(): string {
  const entry = (name: string, path: string): string => {
    const icon = name === 'TwIcon' ? 'res://icon.svg' : '';
    const base = name === 'TwIcon' ? 'Node' : 'RefCounted';
    return `{\n"base": &"${base}",\n"class": &"${name}",\n"icon": "${icon}",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "${path}"\n}`;
  };
  return `list=[${[...twiceDeclaredAt('first')].map(([name, path]) => entry(name, path)).join(', ')}]\n`;
}

function rebuildClassList(godotPath: string, project: string): Promise<HeadlessOutcome> {
  return runOperation(
    { godotPath, script: resolve('src', 'godot', 'operations', 'godot_operations.gd'), debug: false },
    'refresh_class_cache',
    {},
    project,
  );
}

/** Each class of the class list at [param project] to its path, refusing a name listed twice. */
function listedPaths(project: string): Map<string, string> {
  const written = readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8');
  const names = [...written.matchAll(/"class": &"([^"]*)"/g)].map((found) => found[1]);
  assert.equal(new Set(names).size, names.length, `each class listed once: ${names.join(', ')}`);
  return cachedClasses(project) ?? new Map<string, string>();
}

/** What the rebuild answers of a class [param scripts] declare, where the list keeps [param kept]. */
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

/**
 * A twice-declared name goes to the declarer the editor's first scan keeps, and a cache holding
 * any of its declarers is current, since the rebuild keeps the list's pick while it still
 * declares the name.
 */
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

/**
 * With no list to keep a pick from, the rebuild lists each twice-declared name once at the script
 * the editor's first scan keeps, and names the declarers, since the engine refuses the others.
 */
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

/**
 * A rebuild over a list holding a declarer of each twice-declared name leaves every pick, and
 * answers nothing changed.
 */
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

/** A C# class the list holds beside a GDScript one of the same name stays the one entry of it. */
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

/**
 * A class the list names at a file of no language that owns it is stale: a GDScript entry at an
 * .svg resolves nothing, and a script extending the class fails to parse. A C# entry counts only
 * at a .cs file.
 */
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

/**
 * A class whose listed declarer is gone, and which another script still declares, is answered
 * changed: the engine's start drops the gone entry before the rebuild reads the list.
 */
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

/** A class list of Alpha and Beta, with Beta at [param betaAt]. */
function alphaBetaList(betaAt: string): string {
  return godotClassList([
    ['Alpha', 'RefCounted', 'res://a.gd'],
    ['Beta', 'RefCounted', betaAt],
  ]);
}

/** A class list cut short after its last entry, which the engine reads as no list at all. */
function cutClassList(betaAt: string): string {
  const whole = alphaBetaList(betaAt);
  return `${whole.slice(0, whole.lastIndexOf(']'))}\n`;
}

/** What gdharness says of a call whose engine could not read the class list. */
const UNREADABLE_LIST_SAID =
  "The engine could not read the class list, so this call ran knowing no class_name, and an error naming one of the project's classes comes from that.";

const UNREADABLE_LIST_REBUILT = `${UNREADABLE_LIST_SAID} The list has been rebuilt from the scripts, so the next call knows them.`;

const UNREADABLE_LIST_NOT_REBUILT = `${UNREADABLE_LIST_SAID} Rebuilding the list failed, and is tried again once the list file changes: `;

/** A project of Alpha, Beta and a script using Alpha, with [param list] as its class list. */
function projectOverAClassList(prefix: string, list: string): string {
  const project = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="OverAList"\n',
    'a.gd': 'class_name Alpha\nvar x := 1\n',
    'b.gd': 'class_name Beta\nvar x := 1\n',
    'c.gd': 'extends RefCounted\n\n\nfunc make() -> RefCounted:\n\treturn Alpha.new()\n',
    '.godot/global_script_class_cache.cfg': list,
  });
  return project;
}

/**
 * [param run] given a server on [param project] and a call of it that answers with its text. The
 * project is swept afterwards. Skipped without Godot.
 */
async function withAServerOn(
  project: string,
  run: (
    server: ServerProcess,
    call: (name: string, args: OperationParams) => Promise<string>,
  ) => Promise<void>,
  env: Record<string, string> = {},
): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    sweep(project);
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('class list server regression skipped (Godot not found)');
    return;
  }
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-over-list-rt-'));
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      ...env,
    },
  });
  const call = async (name: string, args: OperationParams): Promise<string> => {
    const response = await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    return textOf(response) ?? JSON.stringify(response);
  };
  try {
    await server.initialize('over-a-list');
    await run(server, call);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

const NODE2D_INHERITANCE = { op: 'inheritance', className: 'Node2D' } as const;

/**
 * A call whose engine could not read the class list ran knowing no class_name, though the text of
 * the list names every class. The list is rebuilt after it, once, and the answer says so. The
 * engine's parse error of the list is reported once, from the engine's own start.
 */
export async function testAnOperationOnAnUnreadableClassListRebuildsIt(): Promise<void> {
  const project = projectOverAClassList('gdharness-cut-mend-', cutClassList('res://b.gd'));
  await withAServerOn(project, async (_server, call) => {
    assert.deepEqual(staleClassNames(project), [], 'no reading of the files tells the list is unreadable');
    const first = await call('editor_classes', NODE2D_INHERITANCE);
    assert.ok(first.includes(UNREADABLE_LIST_REBUILT), first);
    assert.equal(first.split('ConfigFile parse error').length - 1, 1, first);
    assert.deepEqual(
      listedPaths(project),
      new Map([
        ['Alpha', 'res://a.gd'],
        ['Beta', 'res://b.gd'],
      ]),
    );
    const second = await call('editor_classes', NODE2D_INHERITANCE);
    assert.ok(!second.includes('could not read the class list'), second);
  });
}

/**
 * script_diagnostics builds its answer from the fields of its engines' answers, and still says that
 * the errors of its first call come from a class list the engine could not read, which it rebuilt.
 */
export async function testScriptDiagnosticsSaysItsErrorsCameFromAnUnreadableClassList(): Promise<void> {
  const project = projectOverAClassList('gdharness-cut-diag-', cutClassList('res://b.gd'));
  await withAServerOn(project, async (_server, call) => {
    const first = await call('script_diagnostics', { scriptPath: 'res://c.gd' });
    assert.ok(first.includes(UNREADABLE_LIST_REBUILT), first);
    const second = await call('script_diagnostics', { scriptPath: 'res://c.gd' });
    assert.ok(!second.includes('could not read the class list'), second);
    assert.match(second, /"clean":\s*true/);
  });
}

/**
 * The engine skips every entry of a list written before 4.4, which lacks is_abstract and is_tool,
 * so it knows none of the classes such a list names. A call on it rebuilds the list and says so.
 */
export async function testAClassListWrittenBefore44IsRebuilt(): Promise<void> {
  const before44 = alphaBetaList('res://b.gd').replaceAll('"is_abstract": false,\n"is_tool": false,\n', '');
  const project = projectOverAClassList('gdharness-list-43-', before44);
  await withAServerOn(project, async (_server, call) => {
    assert.deepEqual(staleClassNames(project), []);
    const first = await call('editor_classes', NODE2D_INHERITANCE);
    assert.ok(first.includes(UNREADABLE_LIST_REBUILT), first);
    assert.match(
      readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8'),
      /"is_tool": false/,
    );
    const second = await call('editor_classes', NODE2D_INHERITANCE);
    assert.ok(!second.includes('could not read the class list'), second);
  });
}

/**
 * A class list the engine cannot read and no rebuild can write is rebuilt once, not after every
 * operation, and each answer meanwhile says the rebuild failed.
 */
export async function testAClassListNoRebuildCanWriteIsTriedOnce(): Promise<void> {
  const project = projectOverAClassList('gdharness-cut-locked-', cutClassList('res://b.gd'));
  const listFile = join(project, '.godot', 'global_script_class_cache.cfg');
  chmodSync(listFile, 0o444);
  try {
    await withAServerOn(
      project,
      async (server, call) => {
        for (const round of [1, 2, 3]) {
          const answer = await call('editor_classes', NODE2D_INHERITANCE);
          assert.ok(answer.includes(UNREADABLE_LIST_NOT_REBUILT), `call ${round}: ${answer}`);
        }
        assert.equal(server.stderr.split('Running refresh_class_cache in').length - 1, 1, server.stderr);
        chmodSync(listFile, 0o644);
      },
      { GDHARNESS_DEBUG: '1' },
    );
  } finally {
    if (existsSync(listFile)) {
      chmodSync(listFile, 0o644);
    }
  }
}

/**
 * A class list the engine loads without a top-level `list` gives it no class either: a byte order
 * mark or a stray word joins the key's name, and a section header above it moves it out of the top
 * level. The engine skips every entry of a list written before 4.4, which lacks is_abstract and
 * is_tool. The rebuild answers every class it writes as added, and says the list could not be read.
 */
export async function testARebuildOverAListLoadedWithoutItsKeyAnswersEveryClassAdded(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('keyless class list regression skipped (Godot not found)');
    return;
  }
  const whole = alphaBetaList('res://b.gd');
  for (const [what, list] of [
    ['a byte order mark', `﻿${whole}`],
    ['a stray word', `junk\n${whole}`],
    ['a section header', `[classes]\n${whole}`],
    ['a list written before 4.4', whole.replaceAll('"is_abstract": false,\n"is_tool": false,\n', '')],
  ] as const) {
    const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-keyless-list-'));
    try {
      writeTree(project, {
        'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Keyless"\n',
        'a.gd': 'class_name Alpha\nvar x := 1\n',
        'b.gd': 'class_name Beta\nvar x := 1\n',
        '.godot/global_script_class_cache.cfg': list,
      });
      const outcome = await rebuildClassList(godotPath, project);
      assert.ok(outcome.ok, JSON.stringify(outcome));
      const { added, removed, changed, unreadableList } = outcome.payload;
      assert.deepEqual(
        { added, removed, changed, unreadableList },
        { added: ['Alpha', 'Beta'], removed: [], changed: [], unreadableList: true },
        what,
      );
    } finally {
      sweep(project);
    }
  }
}

/**
 * A rebuild over a cut list naming a class whose script is gone answers that class removed, as the
 * text of the list held it, though the engine never did.
 */
export async function testARebuildOverACutListAnswersAGoneScriptsClassRemoved(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('cut list gone class regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cut-gone-'));
  try {
    const whole = godotClassList([
      ['Alpha', 'RefCounted', 'res://a.gd'],
      ['Beta', 'RefCounted', 'res://b.gd'],
      ['Gamma', 'RefCounted', 'res://gone.gd'],
    ]);
    writeTree(project, {
      'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="CutGone"\n',
      'a.gd': 'class_name Alpha\nvar x := 1\n',
      'b.gd': 'class_name Beta\nvar x := 1\n',
      '.godot/global_script_class_cache.cfg': `${whole.slice(0, whole.lastIndexOf(']'))}\n`,
    });
    const outcome = await rebuildClassList(godotPath, project);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const { added, removed, changed, unreadableList } = outcome.payload;
    assert.deepEqual(
      { added, removed, changed, unreadableList },
      { added: ['Alpha', 'Beta'], removed: ['Gamma'], changed: [], unreadableList: true },
    );
  } finally {
    sweep(project);
  }
}

/**
 * A rebuild over a class list the engine cannot read answers every class it writes as added, the
 * one whose listed script is gone too, and says the list could not be read.
 */
export async function testARebuildOverAListTheEngineCannotReadAnswersEveryClassAdded(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('unreadable class list regression skipped (Godot not found)');
    return;
  }
  for (const [betaFile, betaAt] of [
    ['b.gd', 'res://b.gd'],
    ['b2.gd', 'res://b.gd'],
  ] as const) {
    const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-cut-rebuilt-'));
    try {
      writeTree(project, {
        'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="CutRebuilt"\n',
        'a.gd': 'class_name Alpha\nvar x := 1\n',
        [betaFile]: 'class_name Beta\nvar x := 1\n',
        '.godot/global_script_class_cache.cfg': cutClassList(betaAt),
      });
      const outcome = await rebuildClassList(godotPath, project);
      assert.ok(outcome.ok, JSON.stringify(outcome));
      const { added, removed, changed, unreadableList } = outcome.payload;
      assert.deepEqual(
        { added, removed, changed, unreadableList },
        { added: ['Alpha', 'Beta'], removed: [], changed: [], unreadableList: true },
        `Beta declared in ${betaFile}`,
      );
      assert.deepEqual(staleClassNames(project), []);
    } finally {
      sweep(project);
    }
  }
}

/** The answer project_import refresh_classes renders names a twice-declared class and how to mend it. */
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

/**
 * The remedy the diagnostics offer for a class the editor has not loaded knows which editor it is.
 *
 * On a healthy editor `editor_rescan` loads the class, measured in the editor tier. An editor whose
 * scan writes a class cache shorter than the file holds a list behind the files and writes it
 * again on every scan, so the same rescan loads nothing there. Its own answer says not to rescan
 * again until a restart. Downstream, a new `class_name` went through both in order: the rescan
 * answered `cacheLost` and `cacheRestored` with that note, the diagnostics on a script using the
 * class still could not resolve it and their `staleAnalysis` sent the caller back to the rescan,
 * and only the restart cleared it. The two tools disagreed about one state and the caller read
 * both.
 *
 * The server that saw the scan lose classes is the one that knows, so it writes the editor's pid
 * into the project's class note: the same diagnostics say restart on that editor, from the server
 * that saw it and from the one that replaces that server at the next reconnect, and say rescan
 * again once a restarted editor, with a new pid, has dialled in. The cache is put back by hand
 * here where the rebuild would have put it, since this server has no engine. What is under test
 * is the sentence, which turns on the loss having been seen and not on how the cache came back.
 */
export async function testTheDiagnosticsRemedyKnowsAnEditorThatWritesAShortList(): Promise<void> {
  await withFakeLanguageServer(
    (uri) => uri,
    async (lspPort) => {
      const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-short-list-'));
      const sockets: WebSocket[] = [];
      const servers: ServerProcess[] = [];
      // Live processes standing in for the editor and for the editor once restarted. The server
      // reads the command line of the pid an editor greets with, to tell a one-shot run from an
      // editor, so a made-up pid is whatever process holds that number on the machine: one started
      // with -s or --quit turns the editor away, and it never reaches the server.
      const standIns: ChildProcess[] = [];
      const anEditorProcess = (): number => {
        const standIn = spawnHidden(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore',
        });
        standIns.push(standIn);
        assert.ok(typeof standIn.pid === 'number', 'the fixture needs a live process for each editor');
        return standIn.pid;
      };
      const firstEditor = anEditorProcess();
      const restartedEditor = anEditorProcess();
      const startServer = async (): Promise<{ server: ServerProcess; port: number }> => {
        const port = await reservePort();
        const server = new ServerProcess({
          env: {
            GDHARNESS_BRIDGE_PORT: String(port),
            GDHARNESS_LSP_PORT: String(lspPort),
            GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
          },
        });
        servers.push(server);
        await server.initialize('regression-test');
        return { server, port };
      };
      try {
        writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
        mkdirSync(join(project, '.godot'), { recursive: true });
        writeFileSync(join(project, 'hero.gd'), 'class_name Hero\nextends Node\n');
        // Named for the diagnostic the stand-in language server publishes about every file.
        writeFileSync(join(project, 'missing.gd'), 'class_name Missing\nextends Node\n');
        writeFileSync(join(project, 'user.gd'), 'extends Node\n\nvar missing: Missing = Missing.new()\n');
        const cache = join(project, '.godot', 'global_script_class_cache.cfg');
        const whole =
          'list=[{\n"class": &"Hero",\n"path": "res://hero.gd"\n}, {\n"class": &"Missing",\n"path": "res://missing.gd"\n}]\n';
        writeFileSync(cache, whole);

        // The editor holds Hero alone, so a scan writes a cache without Missing.
        const holds = ['Hero'];
        /** The answer to one call: a scan writes the cache from what the editor holds. */
        const answerAsAnEditorHoldingHeroAlone = (
          tool: string,
          args: Record<string, unknown>,
        ): Record<string, unknown> => {
          if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
            const entries = holds.map(
              (name) => `{\n"class": &"${name}",\n"path": "res://${name.toLowerCase()}.gd"\n}`,
            );
            writeFileSync(cache, `list=[${entries.join(', ')}]\n`);
          }
          return tool === 'rescan_filesystem'
            ? { ok: true, scanning: false, importing: false, pending: false }
            : { ok: true, classes: holds };
        };
        const dialIn = async (server: ServerProcess, port: number, editorPid: number): Promise<void> => {
          const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
          sockets.push(socket);
          await new Promise<void>((settle, reject) => {
            socket.once('open', () => {
              settle();
            });
            socket.once('error', reject);
          });
          socket.on('message', (raw: Buffer) => {
            const message: unknown = JSON.parse(String(raw));
            if (!isRecord(message) || message['type'] !== 'tool_invoke') {
              return;
            }
            const tool = String(message['tool']);
            const args = isRecord(message['args']) ? message['args'] : {};
            const result = answerAsAnEditorHoldingHeroAlone(tool, args);
            socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
          });
          socket.send(JSON.stringify(greeting(project, { editor_pid: editorPid })));
          let known = false;
          for (let waited = 0; waited < 10_000 && !known; waited += 100) {
            await delay(100);
            const status = parseTextContent(
              await server.request('tools/call', { name: 'editor_status', arguments: {} }),
            );
            known = get(status, 'editor', 'editorPid') === editorPid;
          }
          assert.ok(
            known,
            `the editor with pid ${editorPid} should have reached the server, or this proves nothing: ${server.stderr.slice(-2000)}`,
          );
        };
        const diagnose = async (server: ServerProcess): Promise<unknown> =>
          parseTextContent(
            await server.request('tools/call', {
              name: 'script_diagnostics',
              arguments: { projectPath: project, scriptPath: 'res://user.gd' },
            }),
          );
        const unresolved = [{ type: 'Missing', declaredIn: 'res://missing.gd', inTheClassCache: true }];
        const offersTheRescan = /editor_rescan clears it, measured against a real editor/;
        const offersTheRestart =
          /editor_rescan will not clear it here: this editor wrote the class cache from a list shorter than the file on its last scan and writes the same list on every scan, so editor_launch restart is what loads it\./;

        const first = await startServer();
        await dialIn(first.server, first.port, firstEditor);
        const before = await diagnose(first.server);
        assert.deepEqual(
          get(before, 'typesTheEditorHasNotLoaded'),
          unresolved,
          `the class is declared, cached and unresolved: ${JSON.stringify(before)}`,
        );
        assert.match(
          text(get(before, 'staleAnalysis')),
          offersTheRescan,
          `before any scan has lost anything, the rescan is the remedy: ${JSON.stringify(before)}`,
        );

        const scanned = parseTextContent(
          await first.server.request('tools/call', {
            name: 'editor_rescan',
            arguments: { projectPath: project },
          }),
        );
        assert.deepEqual(
          asArray(get(scanned, 'cacheLost') ?? []).map(String),
          ['Missing'],
          `the scan wrote the short list: ${JSON.stringify(scanned)}`,
        );
        writeFileSync(cache, whole);

        const afterLoss = await diagnose(first.server);
        assert.deepEqual(
          get(afterLoss, 'typesTheEditorHasNotLoaded'),
          unresolved,
          `still declared, cached and unresolved: ${JSON.stringify(afterLoss)}`,
        );
        assert.match(
          text(get(afterLoss, 'staleAnalysis')),
          offersTheRestart,
          `on the editor that lost it, the remedy is the restart: ${JSON.stringify(afterLoss)}`,
        );
        assert.equal(
          readClassNote(project)?.shortListEditorPid,
          firstEditor,
          `and the editor is written into the project's note: ${readFileSync(classNotePath(project), 'utf8')}`,
        );

        // The server is replaced, as at every reconnect, while the same editor stays up: the
        // replacement has seen no scan and answers from the note.
        sockets[0]?.close();
        await first.server.stop();
        const second = await startServer();
        await dialIn(second.server, second.port, firstEditor);
        const replaced = await diagnose(second.server);
        assert.match(
          text(get(replaced, 'staleAnalysis')),
          offersTheRestart,
          `a replacement server on the same editor still says restart: ${JSON.stringify(replaced)}`,
        );

        // A restarted editor is a new process with a new pid, and starts clean.
        sockets[1]?.close();
        await delay(1100);
        await dialIn(second.server, second.port, restartedEditor);
        const restarted = await diagnose(second.server);
        assert.match(
          text(get(restarted, 'staleAnalysis')),
          offersTheRescan,
          `a restarted editor is offered the rescan again: ${JSON.stringify(restarted)}`,
        );
      } finally {
        for (const socket of sockets) {
          socket.terminate();
        }
        for (const server of servers) {
          await server.stop();
        }
        for (const standIn of standIns) {
          standIn.kill();
        }
        sweep(project);
      }
    },
  );
}

/**
 * A class whose script was gone when the editor wrote the cache is not the editor's loss.
 *
 * Issue #607, from a project that took a script away with `git stash` and put it back with `stash
 * pop` while the editor was open. The editor wrote the cache while the file was gone, which was
 * the right list at the time, and `refresh_classes` read the class going missing between two
 * rebuilds as an editor writing a short list: it said to restart, marked the editor as one whose
 * rescan loses classes, and so said the rescan would not reach it. A plain rescan did.
 *
 * The two are told apart by the script being newer than the cache the editor last wrote. The times
 * are set here rather than left to the clock, so the case does not depend on how finely a file
 * system records them. The case above keeps the other side: a script older than the short write.
 */
export async function testAClassWhoseScriptCameBackIsNotTheEditorsLoss(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('restored class regression skipped (Godot not found)');
    return;
  }

  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: godotPath } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-restored-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, 'shop.gd'), 'class_name Shop\nextends Node\n');
    const balance = join(project, 'balance.gd');
    writeFileSync(balance, 'class_name Balance\nextends Node\n');
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');

    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });
    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const result =
        String(message['tool']) === 'rescan_filesystem'
          ? { ok: true, scanning: false, importing: false, pending: false }
          : { ok: true, classes: ['Shop'] };
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project)));
    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    const refresh = async (): Promise<unknown> =>
      parseTextContent(
        await server.request(
          'tools/call',
          { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
    // A first rebuild, so there is a last rebuild holding Balance to lose it from.
    const first = await refresh();
    assert.deepEqual(
      [...(cachedClasses(project)?.keys() ?? [])].toSorted(),
      ['Balance', 'Shop'],
      JSON.stringify(first),
    );

    // The stash: the script goes, and the editor writes the list it sees, which is right.
    rmSync(balance);
    writeFileSync(cache, 'list=[{\n"class": &"Shop",\n"path": "res://shop.gd"\n}]\n');
    const hourAgo = Date.now() / 1000 - 3600;
    utimesSync(cache, hourAgo, hourAgo);
    // The pop: the script is written again, after the cache.
    writeFileSync(balance, 'class_name Balance\nextends Node\n');

    const second = await refresh();
    const said = JSON.stringify(second);
    assert.deepEqual(asArray(get(second, 'lostSinceLastRebuild') ?? []).map(String), ['Balance'], said);
    assert.match(
      text(get(second, 'note')),
      /Balance left the cache while its script was gone: the script is newer than the cache the editor last wrote, so it listed what was on disk then\. editor_rescan picks it up\./,
      said,
    );
    assert.doesNotMatch(text(get(second, 'note')), /editor_launch restart is what/, said);
    // And the editor is not remembered as one that loses classes, which is what turned the remedy
    // for what it cannot see into the restart.
    const kept = readClassNote(project);
    assert.ok(kept !== null, `a note is there to say so: ${said}`);
    assert.equal(kept.shortListEditorPid, undefined, said);
    assert.match(text(get(second, 'note')), /editor_rescan does, on its own/, said);
  } finally {
    editor?.close();
    await server.stop();
    sweep(project);
  }
}

/**
 * A scan that shortened the class cache has it rebuilt from the files.
 *
 * The other half of the case above, and the one that needs a real engine, because the rebuild is a
 * headless engine reading the scripts. Here rather than in the editor tier because the editor tier
 * cannot ask for the loss: whether a running editor has taken a newly written file in before
 * anybody tells it to scan is not the same on every platform, so on one of them the scan keeps
 * everything and the repair never runs. A fixture editor holding a short list produces the loss on
 * every platform, every time, which is what a repair has to be asserted against.
 */
export async function testAShortenedCacheIsRebuilt(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('cache rebuild regression skipped (Godot not found)');
    return;
  }

  const port = await reservePort();
  const server = new ServerProcess({ env: { GDHARNESS_BRIDGE_PORT: String(port), GODOT_PATH: godotPath } });
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rebuilt-'));
  let editor: WebSocket | null = null;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot'), { recursive: true });
    writeFileSync(join(project, 'hero.gd'), 'class_name Hero\nextends Node\n');
    writeFileSync(join(project, 'squire.gd'), 'class_name Squire\nextends Node\n');
    const cache = join(project, '.godot', 'global_script_class_cache.cfg');
    // In the form an editor writes, since the engine skips an entry that lacks any of its keys.
    const heroOnly = godotClassList([['Hero', 'Node', 'res://hero.gd']]);
    writeFileSync(
      cache,
      godotClassList([
        ['Hero', 'Node', 'res://hero.gd'],
        ['Squire', 'Node', 'res://squire.gd'],
      ]),
    );

    await server.initialize('regression-test');
    const socket = new WebSocket(`ws://127.0.0.1:${port}/godot`);
    editor = socket;
    await new Promise<void>((settle, reject) => {
      socket.once('open', () => {
        settle();
      });
      socket.once('error', reject);
    });

    socket.on('message', (raw: Buffer) => {
      const message: unknown = JSON.parse(String(raw));
      if (!isRecord(message) || message['type'] !== 'tool_invoke') {
        return;
      }
      const tool = String(message['tool']);
      const args = isRecord(message['args']) ? message['args'] : {};
      if (tool === 'rescan_filesystem' && args['statusOnly'] !== true) {
        writeFileSync(cache, heroOnly);
      }
      const result =
        tool === 'rescan_filesystem'
          ? { ok: true, scanning: false, importing: false, pending: false }
          : { ok: true, classes: ['Hero'] };
      socket.send(JSON.stringify({ type: 'tool_result', id: message['id'], success: true, result }));
    });
    socket.send(JSON.stringify(greeting(project)));

    let knows = false;
    for (let waited = 0; waited < 10_000 && !knows; waited += 100) {
      await delay(100);
      const status = await server.request('tools/call', { name: 'editor_status', arguments: {} });
      knows = text(get(parseTextContent(status), 'editor', 'projectPath')) === project;
    }
    assert.ok(knows, 'the fixture editor should have reached the server, or this proves nothing');

    // Before any scan: a rebuild that finds the file already right names the class the editor is
    // not holding, and with no loss seen yet the remedy is the rescan.
    const refresh = async (): Promise<unknown> =>
      parseTextContent(
        await server.request(
          'tools/call',
          { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
    const first = await refresh();
    assert.deepEqual(
      asArray(get(first, 'unseenByEditor') ?? []).map((one) => get(one, 'className')),
      ['Squire'],
      `the editor is not holding Squire: ${JSON.stringify(first)}`,
    );
    assert.equal(
      get(first, 'lostSinceLastRebuild'),
      undefined,
      `and nothing has been lost yet: ${JSON.stringify(first)}`,
    );
    assert.match(text(get(first, 'note')), /editor_rescan does, on its own/, JSON.stringify(first));

    // The editor saves, which writes the cache from the list it holds: no scan, no call here,
    // just the file getting shorter between two rebuilds. Downstream this put the same six classes
    // into classes.added on every test run of an afternoon, with nothing saying whose doing it was.
    writeFileSync(cache, heroOnly);
    const second = await refresh();
    assert.deepEqual(
      asArray(get(second, 'added') ?? []).map(String),
      ['Squire'],
      `the rebuild puts the class back: ${JSON.stringify(second)}`,
    );
    assert.deepEqual(
      asArray(get(second, 'lostSinceLastRebuild') ?? []).map(String),
      ['Squire'],
      `and says it had been there after the last rebuild: ${JSON.stringify(second)}`,
    );
    assert.match(
      text(get(second, 'note')),
      /^The cache held Squire after the last rebuild and not when this one began, so the editor holding this project wrote it without it in between: it holds a list shorter than the files and writes that list on every save and scan, and each rebuild puts it back\. editor_launch restart is what ends it\. The cache on disk is right now/,
      `naming the editor as the writer, ahead of what it cannot see: ${JSON.stringify(second)}`,
    );
    assert.match(
      text(get(second, 'note')),
      /editor_rescan will not reach it either on this editor/,
      `and the remedy for what it cannot see is the restart from here on: ${JSON.stringify(second)}`,
    );

    const scanned = await server.request('tools/call', {
      name: 'editor_rescan',
      arguments: { projectPath: project },
    });
    const answer = parseTextContent(scanned);
    const said = textOf(scanned) ?? JSON.stringify(scanned);
    assert.deepEqual(asArray(get(answer, 'cacheLost') ?? []).map(String), ['Squire'], said);
    assert.deepEqual(asArray(get(answer, 'cacheRestored') ?? []).map(String), ['Squire'], said);
    // The file itself, because the answer saying it was put back is the claim under test.
    assert.ok(readFileSync(cache, 'utf8').includes('Squire'), `and the file holds it again: ${said}`);
    // Still not ok, because the editor is holding the short list and the next scan drops it again.
    assert.match(text(get(answer, 'note')), /editor_launch restart/, said);

    // The rebuild's own answer on the same editor: the class it cannot see is named, and the
    // remedy is the restart rather than the rescan that has just been measured losing it.
    const rebuilt = parseTextContent(
      await server.request(
        'tools/call',
        { name: 'project_import', arguments: { projectPath: project, op: 'refresh_classes' } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
    assert.deepEqual(
      asArray(get(rebuilt, 'unseenByEditor') ?? []).map((one) => get(one, 'className')),
      ['Squire'],
      `the editor still cannot see the class the file has: ${JSON.stringify(rebuilt)}`,
    );
    assert.match(
      text(get(rebuilt, 'note')),
      /editor_rescan will not reach it either on this editor, whose last scan wrote the cache from a list shorter than the file and would again\. editor_launch restart is what loads them\./,
      `and the note does not send the caller back to the scan: ${JSON.stringify(rebuilt)}`,
    );
  } finally {
    editor?.terminate();
    await server.stop();
    sweep(project);
  }
}

/**
 * project_info's classes, with an addon's counted unless asked for. A model-driven probe on a game
 * carrying two large addons asked for them, got 686 classes in 88 thousand characters, which the
 * harness moved out of the conversation, and went back to searching the files. 19 were the game's.
 */
export async function testTheProjectsOwnClassesAreListedAndAnAddonsCounted(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('project classes regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-classes-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-classes-rt-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Classes"\n',
    'hero.gd': 'class_name Hero\nextends Node\n',
    'addons/kit/part.gd': 'class_name SharedPart\nextends RefCounted\n',
    'addons/kit/deep/whole.gd': 'class_name SharedWhole\nextends RefCounted\n',
    'addons/tool/tool.gd': 'class_name ToolMain\nextends RefCounted\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  }
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const info = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'project_info', arguments: { projectPath: project, include: ['classes'], ...args } },
      240_000,
    );
  const section = async (args: Record<string, unknown>): Promise<unknown[]> => {
    const answered = parseTextContent(await info(args));
    const classes = get(answered, 'classes');
    return [
      asArray(get(classes, 'classes')).map(
        (entry) => `${text(get(entry, 'name'))} ${text(get(entry, 'path'))}`,
      ),
      get(classes, 'inAddons'),
      get(classes, 'count'),
    ];
  };
  try {
    await server.initialize('classes-engine');
    assert.deepEqual(await section({}), [['Hero res://hero.gd'], { kit: 2, tool: 1 }, 4]);
    assert.deepEqual(await section({ addonClasses: ['kit'] }), [
      [
        'Hero res://hero.gd',
        'SharedPart res://addons/kit/part.gd',
        'SharedWhole res://addons/kit/deep/whole.gd',
      ],
      { tool: 1 },
      4,
    ]);
    assert.deepEqual(await section({ addonClasses: ['tool', 'kit'] }), [
      [
        'Hero res://hero.gd',
        'SharedPart res://addons/kit/part.gd',
        'SharedWhole res://addons/kit/deep/whole.gd',
        'ToolMain res://addons/tool/tool.gd',
      ],
      undefined,
      4,
    ]);
    assert.equal(
      textOf(await info({ addonClasses: ['kits'] })),
      'addonClasses names kits, and no folder of that name under res://addons declares a class. The addons declaring classes are kit, tool.',
    );
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
