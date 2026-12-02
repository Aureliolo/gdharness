import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alive } from '../../src/alive.js';
import { runImport } from '../../src/headless.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { asArray, asObject, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import {
  busyScript,
  resolveGodotPath,
  setsOf,
  withASceneProject,
} from '../support/regression/scene-projects.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';

/**
 * The scripts of the headless write cases are not tool scripts, and the engine runs every script
 * as it loads a file, where the editor runs only tool scripts. So busy.gd's _init (modulate) and
 * the setter of its size (scale), and stats.gd's _init (resource_name) and the setter of its
 * max_hp (hp), would each be saved by a write that never asked for them. Each write is read back
 * from the file, line by line.
 */
const writeProjectFile =
  'config_version=5\n\n[application]\n\nconfig/name="Write"\n\n[autoload]\n\nScore="*res://score.gd"\n';

const scoreScript = 'extends Node\n\nvar total: int = 0\n';

// A class the tools make by its name. _init renames the node and sets speed, whose setter tints
// it, so putting speed back tints it again. And _ready names an autoload, which a script compiled
// before the autoloads start does not know.
const heroScript =
  'class_name Hero\nextends Node2D\n\n@export var speed: float = 100.0:\n\tset(value):\n\t\tspeed = value\n\t\tmodulate = Color(1, 1, value / 200.0)\n\n\n' +
  'func _init() -> void:\n\tname = "RenamedByInit"\n\tspeed = 120.0\n\n\nfunc _ready() -> void:\n\tScore.total += 1\n';

const statsReference = '[ext_resource type="Script" path="res://stats.gd" id="1_stats"]\n\n';

const statsScript =
  'class_name Stats\nextends Resource\n\n@export var max_hp: int = 10:\n\tset(value):\n\t\tmax_hp = value\n\t\thp = value\n' +
  '@export var hp: int = 10\n@export var tags: PackedStringArray = PackedStringArray()\n' +
  '@export var spot: Vector2 = Vector2.ZERO\n\n\n' +
  'func _init() -> void:\n\tresource_name = "made by _init"\n';

const holderScene =
  `[gd_scene format=3]\n\n${statsReference}[ext_resource type="Script" path="res://keeps.gd" id="2_keeps"]\n\n` +
  '[sub_resource type="Resource" id="Resource_stats"]\nscript = ExtResource("1_stats")\nmax_hp = 20\n\n' +
  '[node name="Holder" type="Node"]\nscript = ExtResource("2_keeps")\nstats = SubResource("Resource_stats")\n\n' +
  '[node name="Other" type="Node2D" parent="."]\n';

// The same scripted resource kept as a map's value and inside a nested array, which a binary
// save has to see as plainly as one held directly.
const keepsManyScript = 'extends Node\n\n@export var held: Dictionary = {}\n@export var listed: Array = []\n';

const keepsManyScenes: Record<string, string> = Object.fromEntries(
  (
    [
      ['mapped.tscn', 'held = {\n"a": SubResource("Resource_stats")\n}'],
      ['nested.tscn', 'listed = [[SubResource("Resource_stats")]]'],
    ] as const
  ).map(([file, kept]) => [
    file,
    `[gd_scene format=3]\n\n${statsReference}[ext_resource type="Script" path="res://keeps_many.gd" id="2_many"]\n\n` +
      '[sub_resource type="Resource" id="Resource_stats"]\nscript = ExtResource("1_stats")\nmax_hp = 20\n\n' +
      `[node name="Many" type="Node"]\nscript = ExtResource("2_many")\n${kept}\n`,
  ]),
);

const mainWithAPlainNode =
  '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n\n[node name="Plain" type="Node2D" parent="."]\nposition = Vector2(7, 8)\n';

/** A scene made through a headless engine carries its script and a uid, and a class name makes the node. */
export async function testASceneIsCreatedWithAScriptOrAClassWithNoEditor(): Promise<void> {
  await withASceneProject(
    'scene create',
    {
      'project.godot': writeProjectFile,
      'score.gd': scoreScript,
      'hero.gd': heroScript,
      'busy.gd': busyScript,
    },
    async ({ written, fileOf }) => {
      const sets = setsOf(fileOf);
      const scripted = await written('scene_create', {
        op: 'create',
        scenePath: 'made.tscn',
        rootNodeType: 'Node2D',
        script: 'busy.gd',
      });
      assert.equal(
        get(scripted, 'script'),
        'res://busy.gd',
        `the answer names the script: ${JSON.stringify(scripted)}`,
      );
      assert.deepEqual(sets('made.tscn', '[node name="Node2D"'), ['script = ExtResource']);
      assert.match(
        fileOf('made.tscn'),
        /^\[gd_scene format=3 uid="uid:\/\/[a-y0-8]+"\]/,
        'a new scene gets a uid',
      );

      // A node class a script declares, made with that script. What _init did is not saved, its
      // rename included, and the setter putting speed back runs again, so modulate is put back after.
      const hero = await written('scene_create', {
        op: 'create',
        scenePath: 'hero.tscn',
        rootNodeType: 'Hero',
      });
      // Named as a read names the node, since the file holds a Node2D carrying the script and no Hero
      // node.
      assert.deepEqual(
        [get(hero, 'rootNodeType'), get(hero, 'scriptClass'), get(hero, 'rootNodeName')],
        ['Node2D', 'Hero', 'Hero'],
        JSON.stringify(hero),
      );
      assert.deepEqual(sets('hero.tscn', '[node name="Hero" type="Node2D"'), ['script = ExtResource']);
      assert.match(
        fileOf('hero.tscn'),
        /\[ext_resource type="Script" uid="uid:\/\/[a-y0-8]+" path="res:\/\/hero\.gd"/,
        'and names the script by the uid the import gave it',
      );
    },
  );
}

/**
 * A node of a class a script declares is added as the engine class carrying that script, and a
 * name already taken is answered with the free one.
 */
export async function testANodeIsAddedByClassNameWithNoEditor(): Promise<void> {
  await withASceneProject(
    'node add by class',
    {
      'project.godot': writeProjectFile,
      'score.gd': scoreScript,
      'hero.gd': heroScript,
      'made.tscn': '[gd_scene format=3]\n\n[node name="Node2D" type="Node2D"]\n',
    },
    async ({ call, written, fileOf }) => {
      const sets = setsOf(fileOf);
      const boss = await written('scene_node', {
        op: 'add',
        scenePath: 'made.tscn',
        nodeName: 'Boss',
        nodeType: 'Hero',
      });
      assert.deepEqual(sets('made.tscn', '[node name="Boss" type="Node2D"'), ['script = ExtResource']);
      const bossRead = parseTextContent(
        await call('scene_node', { op: 'get', scenePath: 'made.tscn', nodePath: 'Boss' }),
      );
      assert.deepEqual(
        [get(bossRead, 'nodeType'), get(bossRead, 'scriptClass')],
        ['Node2D', 'Hero'],
        `a read names the engine class and the class the script declares: ${JSON.stringify(bossRead)}`,
      );
      assert.deepEqual(
        [get(boss, 'nodeType'), get(boss, 'scriptClass')],
        [get(bossRead, 'nodeType'), get(bossRead, 'scriptClass')],
        `the add names the node as the read does: ${JSON.stringify(boss)}`,
      );
      // The root by its name: its path is ".", and ". already has a child" read as a typo.
      assert.equal(
        textOf(
          await call('scene_node', { op: 'add', scenePath: 'made.tscn', nodeName: 'Boss', nodeType: 'Node' }),
        ),
        'The root, Node2D, already has a child named Boss. Boss2 is free there.',
      );
      // The name offered is free, past a numbered one already taken, and a numbered name counts on.
      await written('scene_node', { op: 'add', scenePath: 'made.tscn', nodeName: 'Boss2', nodeType: 'Node' });
      for (const [inUse, free] of [
        ['Boss', 'Boss3'],
        ['Boss2', 'Boss3'],
      ] as const) {
        assert.equal(
          textOf(
            await call('scene_node', {
              op: 'add',
              scenePath: 'made.tscn',
              nodeName: inUse,
              nodeType: 'Node',
            }),
          ),
          `The root, Node2D, already has a child named ${inUse}. ${free} is free there.`,
        );
      }
      await written('scene_node', { op: 'delete', scenePath: 'made.tscn', nodePath: 'Boss2' });
      // A scene that is not there is refused before anything loads it, so no engine error and
      // backtrace lie beneath the refusal, and the nearest scenes are offered.
      const orc = await call('scene_node', {
        op: 'add',
        scenePath: 'made.tscn',
        nodeName: 'Orc',
        instancePath: 'res://mad.tscn',
      });
      assert.equal(
        textOf(orc),
        'No scene at res://mad.tscn to instance. The nearest .tscn file is res://made.tscn.',
      );
      assert.equal(asArray(get(orc, 'result', 'content')).length, 1, JSON.stringify(orc));
    },
  );
}

/**
 * Writes made one on another, each loading the file the write before it saved. The other cases
 * start from files written by hand, so this is the one where a save meets a headless engine's own
 * output: the uid, the root's script and each earlier write stay, and what _init sets stays out.
 */
export async function testAWriteOnASceneAWriteSavedKeepsWhatItHeldWithNoEditor(): Promise<void> {
  await withASceneProject(
    'chained writes',
    {
      'project.godot': writeProjectFile,
      'score.gd': scoreScript,
      'hero.gd': heroScript,
      'busy.gd': busyScript,
    },
    async ({ written, fileOf }) => {
      const sets = setsOf(fileOf);
      await written('scene_create', {
        op: 'create',
        scenePath: 'chain.tscn',
        rootNodeType: 'Node2D',
        script: 'busy.gd',
      });
      const uid = /^\[gd_scene format=3 uid="(uid:\/\/[a-y0-8]+)"\]/.exec(fileOf('chain.tscn'))?.[1];
      assert.ok(uid !== undefined, `the create gives a uid:\n${fileOf('chain.tscn')}`);
      await written('scene_node', { op: 'add', scenePath: 'chain.tscn', nodeName: 'Boss', nodeType: 'Hero' });
      await written('scene_node', {
        op: 'set',
        scenePath: 'chain.tscn',
        nodePath: 'Boss',
        properties: { position: [3, 4] },
      });
      await written('scene_signal', {
        op: 'connect',
        scenePath: 'chain.tscn',
        sourceNodePath: 'Boss',
        signalName: 'visibility_changed',
        targetNodePath: '.',
        methodName: 'queue_free',
      });
      const file = fileOf('chain.tscn');
      assert.ok(
        file.startsWith(`[gd_scene format=3 uid="${uid}"]`),
        `every later save keeps the uid:\n${file}`,
      );
      assert.deepEqual(
        sets('chain.tscn', '[node name="Node2D"'),
        ['script = ExtResource'],
        `the root keeps its script, and what its _init sets is still left out:\n${file}`,
      );
      assert.deepEqual(
        sets('chain.tscn', '[node name="Boss" type="Node2D"').toSorted(),
        ['position = Vector2(3, 4)', 'script = ExtResource'],
        `the added node keeps its script through the set, and the set through the connect:\n${file}`,
      );
      assert.match(
        file,
        /\[connection signal="visibility_changed" from="Boss" to="\." method="queue_free"\]/,
        `the connection is saved:\n${file}`,
      );
    },
  );
}

/**
 * A scene_create that cannot be done says why before anything loads, and writes nothing. A path
 * with a folder in it makes the folder.
 */
export async function testASceneCreateThatCannotBeDoneIsRefusedWithNoEditor(): Promise<void> {
  await withASceneProject(
    'refused scene create',
    {
      'project.godot': writeProjectFile,
      'score.gd': scoreScript,
      'hero.gd': heroScript,
      'busy.gd': busyScript,
      'hero.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://hero.gd" id="1_hero"]\n\n[node name="Hero" type="Node2D"]\nscript = ExtResource("1_hero")\n',
    },
    async ({ call, written, project }) => {
      assert.equal(
        textOf(await call('scene_create', { op: 'create', scenePath: 'typo.tscn', rootNodeType: 'Node2DD' })),
        "rootNodeType must be a node class or a class_name in the project's class list, and Node2DD is neither. The nearest are Node2D, Node, Node3D.",
      );
      const heroKept = readFileSync(join(project, 'hero.tscn'), 'utf8');
      assert.equal(
        textOf(await call('scene_create', { op: 'create', scenePath: 'hero.tscn', rootNodeType: 'Node3D' })),
        'res://hero.tscn already exists, and scene_create op=create would replace everything in it. Edit it with scene_node (op=change_type changes its root class), or create the scene under another path.',
      );
      assert.equal(readFileSync(join(project, 'hero.tscn'), 'utf8'), heroKept, 'the scene is left as it was');
      // Offered from the classes the editor's Create Node dialog lists, which holds none of the
      // editor's own nodes: Resource was offered EditorResourcePreview and EditorResourcePicker.
      const resourceRoot =
        textOf(
          await call('scene_create', { op: 'create', scenePath: 'resource.tscn', rootNodeType: 'Resource' }),
        ) ?? '';
      assert.match(
        resourceRoot,
        /^rootNodeType must be a node class, and Resource is not one\. The nearest (is|are) [^.]*\bResourcePreloader\b[^.]*\.$/,
        resourceRoot,
      );
      assert.doesNotMatch(resourceRoot, /Editor/, resourceRoot);
      // A script that is not there is refused as one, with no engine load errors beneath it.
      const scriptless = await call('scene_create', {
        op: 'create',
        scenePath: 'scripted.tscn',
        rootNodeType: 'Node2D',
        script: 'res://mad.gd',
      });
      assert.match(
        textOf(scriptless) ?? '',
        /^No script at res:\/\/mad\.gd\. .* script_edit create writes a new one there first\.$/,
        JSON.stringify(scriptless),
      );
      assert.equal(asArray(get(scriptless, 'result', 'content')).length, 1, JSON.stringify(scriptless));
      // A resource given an extension the engine cannot save it as is told the ones it can, before
      // anything is written: an Image at a .png path failed with no more than "File unrecognized".
      const picture =
        textOf(
          await call('resource_edit', { op: 'create', resourcePath: 'picture.png', resourceType: 'Image' }),
        ) ?? '';
      assert.match(
        picture,
        /^The engine saves an Image as (\.\w+, )*\.tres(, \.\w+)*, not \.png\. Give resourcePath one of those\.$/,
        picture,
      );
      assert.ok(!existsSync(join(project, 'picture.png')), 'and nothing is written');
      // A folder the path names is made, and said to be.
      const mapped = await written('scene_create', {
        op: 'create',
        scenePath: 'maps/one.tscn',
        rootNodeType: 'Node2D',
      });
      assert.equal(get(mapped, 'madeFolder'), 'res://maps', JSON.stringify(mapped));
      assert.ok(existsSync(join(project, 'maps', 'one.tscn')));
      const beside = await written('scene_create', {
        op: 'create',
        scenePath: 'maps/two.tscn',
        rootNodeType: 'Node2D',
      });
      assert.equal(get(beside, 'madeFolder'), undefined, JSON.stringify(beside));
      const clash =
        textOf(
          await call('scene_create', {
            op: 'create',
            scenePath: 'clash.tscn',
            rootNodeType: 'Hero',
            script: 'res://busy.gd',
          }),
        ) ?? '';
      assert.match(
        clash,
        /^rootNodeType Hero is the class res:\/\/hero\.gd declares, and script names res:\/\/busy\.gd/,
        clash,
      );

      // A read loads the scene's scripts, so it waits for the autoloads as a write does.
      const tree = parseTextContent(
        await call('scene_tree', { scenePath: 'hero.tscn', includeProperties: true }),
      );
      assert.equal(get(tree, 'tree', 'name'), 'Hero', JSON.stringify(tree));
      assert.doesNotMatch(JSON.stringify(tree), /Identifier not found/, JSON.stringify(tree));
    },
  );
}

/** A move keeps the node owned by the scene without the engine warning that it was not. */
export async function testAMovedNodeStaysOwnedByItsSceneWithNoEditor(): Promise<void> {
  await withASceneProject(
    'node move write',
    {
      'made.tscn':
        '[gd_scene format=3]\n\n[node name="Node2D" type="Node2D"]\n\n[node name="Boss" type="Node2D" parent="."]\n',
    },
    async ({ call, written, fileOf }) => {
      await written('scene_node', {
        op: 'add',
        scenePath: 'made.tscn',
        nodeName: 'Holder',
        nodeType: 'Node2D',
      });
      const into = await written('scene_node', {
        op: 'reparent',
        scenePath: 'made.tscn',
        nodePath: 'Boss',
        newParentPath: 'Holder',
      });
      assert.equal(get(into, 'newNodePath'), 'Holder/Boss', JSON.stringify(into));
      assert.doesNotMatch(JSON.stringify(into), /inconsistent/, JSON.stringify(into));
      assert.match(
        fileOf('made.tscn'),
        /\[node name="Boss" type="Node2D" parent="Holder"/,
        fileOf('made.tscn'),
      );

      const rootless =
        textOf(await call('scene_node', { op: 'delete', scenePath: 'made.tscn', nodePath: '.' })) ?? '';
      assert.match(
        rootless,
        /^The root cannot be deleted, since a scene has exactly one\. Delete the nodes under it/,
        rootless,
      );
    },
  );
}

/**
 * A resource is made and changed through its script's class_name, and a class declared after the
 * import is put in the class cache before the write that names it. The scripts keep their own
 * defaults out of the save.
 */
export async function testAScriptedResourceIsWrittenByClassNameWithNoEditor(): Promise<void> {
  await withASceneProject(
    'write by class name',
    {
      'stats.gd': statsScript,
      'stats.tres': `[gd_resource type="Resource" format=3 uid="uid://cstatshw4"]\n\n${statsReference}[resource]\nscript = ExtResource("1_stats")\nmax_hp = 20\n`,
      'pack.gd': 'extends Resource\n\n@export var inner: Resource\n@export var label: String = ""\n',
      'pack.tres':
        `[gd_resource type="Resource" format=3]\n\n${statsReference}[ext_resource type="Script" path="res://pack.gd" id="2_pack"]\n\n` +
        '[sub_resource type="Resource" id="Resource_inner"]\nscript = ExtResource("1_stats")\nmax_hp = 20\n\n' +
        '[resource]\nscript = ExtResource("2_pack")\ninner = SubResource("Resource_inner")\n',
      'made.tscn': '[gd_scene format=3]\n\n[node name="Node2D" type="Node2D"]\n',
      'main.tscn': '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n',
    },
    async ({ call, written, fileOf, project }) => {
      const sets = setsOf(fileOf);
      await written('resource_edit', {
        op: 'create',
        resourcePath: 'made.tres',
        resourceType: 'Resource',
        script: 'res://stats.gd',
        properties: { max_hp: 30 },
      });
      // tags has no default the engine reports, so a headless save writes it, and is left out as the
      // editor's stand-in for the script leaves it out.
      assert.deepEqual(sets('made.tres', '[resource]'), ['script = ExtResource', 'max_hp = 30']);
      const modified = await written('resource_edit', {
        op: 'modify',
        resourcePath: 'stats.tres',
        properties: { max_hp: 40 },
      });
      assert.deepEqual(
        get(modified, 'properties'),
        { max_hp: 40 },
        `a modify says what it wrote: ${JSON.stringify(modified)}`,
      );
      assert.deepEqual(sets('stats.tres', '[resource]'), ['script = ExtResource', 'max_hp = 40']);
      // Made by its class_name, as the editor's create dialog offers it.
      const made = await written('resource_edit', {
        op: 'create',
        resourcePath: 'named.tres',
        resourceType: 'Stats',
        properties: { max_hp: 50 },
      });
      assert.deepEqual(
        [get(made, 'resourceType'), get(made, 'scriptClass')],
        ['Resource', 'Stats'],
        JSON.stringify(made),
      );
      assert.deepEqual(
        get(made, 'properties'),
        { max_hp: 50 },
        `a create says what it wrote: ${JSON.stringify(made)}`,
      );
      assert.deepEqual(sets('named.tres', '[resource]'), ['script = ExtResource', 'max_hp = 50']);
      assert.match(
        fileOf('named.tres'),
        /\[ext_resource type="Script" uid="uid:\/\/[a-y0-8]+" path="res:\/\/stats\.gd"/,
        fileOf('named.tres'),
      );
      const notAClass =
        textOf(
          await call('resource_edit', { op: 'create', resourcePath: 'none.tres', resourceType: 'Statz' }),
        ) ?? '';
      assert.match(
        notAClass,
        /^Statz is neither an engine class nor a class_name in the project's class list\./,
        notAClass,
      );
      // Declared in scripts written after the import, so the class cache the engine starts from has
      // neither class, and each create has to put it there first.
      const uncachedReason = (type: string, script: string): RegExp =>
        new RegExp(
          `^${type} is declared in res://${script} and \\.godot/global_script_class_cache\\.cfg did not list it, which is where an engine resolves a class name from, so the cache was rebuilt from the declarations on disk before the write\\.$`,
        );
      writeFileSync(
        join(project, 'lamp_note.gd'),
        'class_name LampNote\nextends Resource\n\n@export var lit: bool = false\n',
      );
      const uncachedResource = await written('resource_edit', {
        op: 'create',
        resourcePath: 'lamp.tres',
        resourceType: 'LampNote',
        properties: { lit: true },
      });
      assert.deepEqual(
        [get(uncachedResource, 'scriptClass'), get(uncachedResource, 'properties')],
        ['LampNote', { lit: true }],
        JSON.stringify(uncachedResource),
      );
      assert.match(
        text(get(uncachedResource, 'classCacheRebuilt')),
        uncachedReason('LampNote', 'lamp_note.gd'),
        JSON.stringify(uncachedResource),
      );
      assert.match(fileOf('lamp.tres'), /path="res:\/\/lamp_note\.gd"/, fileOf('lamp.tres'));
      writeFileSync(join(project, 'lamp.gd'), 'class_name Lamp\nextends Node2D\n');
      const uncachedNode = await written('scene_node', {
        op: 'add',
        scenePath: 'made.tscn',
        nodeName: 'Lamp',
        nodeType: 'Lamp',
      });
      assert.match(
        text(get(uncachedNode, 'classCacheRebuilt')),
        uncachedReason('Lamp', 'lamp.gd'),
        JSON.stringify(uncachedNode),
      );
      assert.match(
        fileOf('made.tscn'),
        /path="res:\/\/lamp\.gd" id="([^"]+)"\][\s\S]*\[node name="Lamp" type="Node2D" parent="\."[^\]]*\]\nscript = ExtResource\("\1"\)/,
        fileOf('made.tscn'),
      );
      const cachedNow = await written('resource_edit', {
        op: 'create',
        resourcePath: 'lamp_again.tres',
        resourceType: 'LampNote',
      });
      assert.equal(
        get(cachedNow, 'classCacheRebuilt'),
        undefined,
        `a class the cache lists is made without a rebuild: ${JSON.stringify(cachedNow)}`,
      );
      const notANode =
        textOf(
          await call('scene_node', {
            op: 'add',
            scenePath: 'main.tscn',
            nodeName: 'Wrong',
            nodeType: 'Stats',
          }),
        ) ?? '';
      assert.match(
        notANode,
        /^Stats, declared in res:\/\/stats\.gd, extends Resource, which is not a Node\./,
        notANode,
      );
      assert.match(fileOf('stats.tres'), /^\[gd_resource type="Resource" [^\]\n]*uid="uid:\/\/cstatshw4"\]/);
      await written('resource_edit', {
        op: 'modify',
        resourcePath: 'pack.tres',
        properties: { label: 'kit' },
      });
      assert.deepEqual(sets('pack.tres', '[resource]'), [
        'script = ExtResource',
        'inner = SubResource',
        'label = "kit"',
      ]);
      assert.deepEqual(
        sets('pack.tres', '[sub_resource type="Resource"'),
        ['script = ExtResource', 'max_hp = 20'],
        'an embedded resource of a resource file keeps what it held too',
      );
      // Reached by a slash path, the scripted resource built into the file keeps what was written to
      // it, which the check for what its script changed would otherwise put back.
      const reached = await written('resource_edit', {
        op: 'modify',
        resourcePath: 'pack.tres',
        properties: { 'inner/hp': 7, 'inner/spot:x': 3 },
      });
      assert.deepEqual(
        get(reached, 'properties'),
        { 'inner/hp': 7, 'inner/spot:x': 3 },
        `each path comes back as it was given: ${JSON.stringify(reached)}`,
      );
      assert.deepEqual(
        sets('pack.tres', '[sub_resource type="Resource"'),
        ['script = ExtResource', 'max_hp = 20', 'hp = 7', 'spot = Vector2(3, 0)'],
        fileOf('pack.tres'),
      );
    },
  );
}

/** A scripted resource built into a scene keeps what its file held through a write to the scene. */
export async function testAResourceBuiltIntoASceneKeepsWhatItHeldWithNoEditor(): Promise<void> {
  await withASceneProject(
    'built-in scripted resource write',
    {
      'stats.gd': statsScript,
      'keeps.gd': 'extends Node\n\n@export var stats: Resource\n',
      'holder.tscn': holderScene,
    },
    async ({ call, written, fileOf }) => {
      const sets = setsOf(fileOf);
      await written('scene_node', {
        op: 'set',
        scenePath: 'holder.tscn',
        nodePath: 'Other',
        properties: { position: [1, 2] },
      });
      assert.deepEqual(sets('holder.tscn', '[node name="Other"'), ['position = Vector2(1, 2)']);
      assert.deepEqual(
        sets('holder.tscn', '[sub_resource type="Resource"'),
        ['script = ExtResource', 'max_hp = 20'],
        'an embedded resource keeps what its file held',
      );
      const holderRead = parseTextContent(
        await call('scene_node', { op: 'get', scenePath: 'holder.tscn', nodePath: '.' }),
      );
      const heldStats = get(holderRead, 'properties', 'stats');
      assert.deepEqual(
        [get(heldStats, '_type'), get(heldStats, 'max_hp')],
        ['Stats', 20],
        `a resource built into the scene is read by its script's class, with what it holds: ${JSON.stringify(holderRead)}`,
      );
      assert.deepEqual(
        Object.keys(asObject(heldStats)).toSorted(),
        ['_type', 'hp', 'max_hp'],
        `and only what it holds away from its script's defaults: ${JSON.stringify(heldStats)}`,
      );
      // The class a read names is one a write builds, so the read goes back as the resource it was.
      await written('scene_node', {
        op: 'set',
        scenePath: 'holder.tscn',
        nodePath: '.',
        properties: { stats: heldStats },
      });
      assert.deepEqual(
        sets('holder.tscn', '[sub_resource type="Resource"'),
        // Built by the call, it is written whole, as the engine holds it.
        ['script = ExtResource', 'max_hp = 20', 'hp = 20', 'tags = PackedStringArray()'],
        'what a read gave of a scripted resource writes back as the resource it was',
      );
    },
  );
}

/**
 * A shape or an environment built into a scene is read in the form a write builds one from, so what
 * a read gives can be written to another node or made a file of its own.
 */
export async function testABuiltInResourceIsReadAsAWriteBuildsItWithNoEditor(): Promise<void> {
  await withASceneProject(
    'built-in resource write',
    {
      'shapes.tscn':
        '[gd_scene format=3]\n\n[node name="Shapes" type="Node2D"]\n\n[node name="One" type="CollisionShape2D" parent="."]\n\n' +
        '[node name="Two" type="CollisionShape2D" parent="."]\n',
      'sky.tscn':
        '[gd_scene format=3]\n\n[sub_resource type="ProceduralSkyMaterial" id="Top"]\nsky_top_color = Color(0.5, 0.75, 1, 1)\n\n' +
        '[sub_resource type="Sky" id="Sky"]\nsky_material = SubResource("Top")\n\n' +
        '[sub_resource type="Environment" id="Day"]\nbackground_mode = 2\nsky = SubResource("Sky")\nfog_enabled = true\n\n' +
        '[node name="World" type="WorldEnvironment"]\nenvironment = SubResource("Day")\n',
      'loop.gd': 'extends Resource\n\n@export var next: Resource\n',
      'loop.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://loop.gd" id="1_loop"]\n\n' +
        '[sub_resource type="Resource" id="Resource_loop"]\nscript = ExtResource("1_loop")\nnext = SubResource("Resource_loop")\n\n' +
        '[node name="Loop" type="Node"]\nmetadata/loop = SubResource("Resource_loop")\n',
    },
    async ({ call, written, fileOf }) => {
      // Read in the form a write builds one from, so what a read gives can be written to another node.
      const shaped = await written('scene_node', {
        op: 'set',
        scenePath: 'shapes.tscn',
        nodePath: 'One',
        properties: { shape: { _type: 'CircleShape2D', radius: 8 } },
      });
      assert.deepEqual(
        get(shaped, 'properties', 'shape'),
        { _type: 'CircleShape2D', radius: 8 },
        JSON.stringify(shaped),
      );
      // A resource's name is what it holds, unlike the rest of its resource_ properties.
      await written('scene_node', {
        op: 'add',
        scenePath: 'shapes.tscn',
        nodeName: 'Named',
        nodeType: 'CollisionShape2D',
      });
      const named = await written('scene_node', {
        op: 'set',
        scenePath: 'shapes.tscn',
        nodePath: 'Named',
        properties: { shape: { _type: 'CircleShape2D', radius: 2, resource_name: 'Hit circle' } },
      });
      assert.deepEqual(
        get(named, 'properties', 'shape'),
        { _type: 'CircleShape2D', radius: 2, resource_name: 'Hit circle' },
        JSON.stringify(named),
      );
      const shapeRead = get(
        parseTextContent(await call('scene_node', { op: 'get', scenePath: 'shapes.tscn', nodePath: 'One' })),
        'properties',
        'shape',
      );
      assert.deepEqual(shapeRead, { _type: 'CircleShape2D', radius: 8 }, JSON.stringify(shapeRead));
      // includeDefaults reaches into the resources a scene builds in, in both reads that take it.
      const whole = { _type: 'CircleShape2D', radius: 8, custom_solver_bias: 0, resource_name: '' };
      const node = parseTextContent(
        await call('scene_node', {
          op: 'get',
          scenePath: 'shapes.tscn',
          nodePath: 'One',
          includeDefaults: true,
        }),
      );
      assert.deepEqual(get(node, 'properties', 'shape'), whole, JSON.stringify(node));
      const shapes = parseTextContent(
        await call('scene_tree', {
          scenePath: 'shapes.tscn',
          includeProperties: true,
          includeDefaults: true,
        }),
      );
      const one = asArray(get(shapes, 'tree', 'children')).find((child) => get(child, 'name') === 'One');
      assert.deepEqual(get(one, 'properties', 'shape'), whole, JSON.stringify(shapes));
      // A resource built into a scene becomes a file of its own from what a read answers for it, as
      // resource_edit's create says, with the resources built into it.
      const day = asObject(
        get(
          parseTextContent(await call('scene_node', { op: 'get', scenePath: 'sky.tscn', nodePath: '.' })),
          'properties',
          'environment',
        ),
        'environment',
      );
      const { _type: dayType, ...dayHolds } = day;
      await written('resource_edit', {
        op: 'create',
        resourcePath: 'res://day.tres',
        resourceType: dayType,
        properties: dayHolds,
      });
      await written('scene_node', {
        op: 'set',
        scenePath: 'sky.tscn',
        nodePath: '.',
        properties: { environment: 'res://day.tres' },
      });
      const filed = parseTextContent(
        await call('resource_edit', { op: 'read', resourcePath: 'res://day.tres' }),
      );
      assert.deepEqual(
        [get(filed, 'resourceType'), get(filed, 'properties')],
        ['Environment', dayHolds],
        `day.tres holds what the scene built in: ${JSON.stringify(filed)}`,
      );
      assert.match(fileOf('sky.tscn'), /^environment = ExtResource\("[^"]+"\)$/m, fileOf('sky.tscn'));
      await written('scene_node', {
        op: 'set',
        scenePath: 'shapes.tscn',
        nodePath: 'Two',
        properties: { shape: shapeRead },
      });
      assert.equal(
        fileOf('shapes.tscn').match(/\[sub_resource type="CircleShape2D" id="[^"]+"\]\nradius = 8\.0\n/g)
          ?.length,
        2,
        fileOf('shapes.tscn'),
      );
      const looped = get(
        parseTextContent(await call('scene_node', { op: 'get', scenePath: 'loop.tscn', nodePath: '.' })),
        'properties',
        'metadata/loop',
      );
      assert.deepEqual(
        [get(looped, '_type'), get(looped, 'next')],
        ['Resource', { class: 'Resource', _type: 'Resource' }],
        `a resource holding itself is read once, and named by its class where it recurs: ${JSON.stringify(looped)}`,
      );
    },
  );
}

/**
 * A whole number past 2^53 goes into the file as the digits sent, and sent as a number it is
 * refused, since a JSON number that large may already be a neighbour of the one meant.
 */
export async function testAnIntegerPastTwoToThe53IsWrittenAsSentWithNoEditor(): Promise<void> {
  await withASceneProject(
    'integer write',
    {
      'stats.gd': statsScript,
      'stats.tres': `[gd_resource type="Resource" format=3 uid="uid://cstatshw4"]\n\n${statsReference}[resource]\nscript = ExtResource("1_stats")\nmax_hp = 40\n`,
    },
    async ({ call, written, fileOf }) => {
      const sets = setsOf(fileOf);
      await written('resource_edit', {
        op: 'modify',
        resourcePath: 'stats.tres',
        properties: { hp: { _type: 'int', value: '9007199254740993' } },
      });
      assert.deepEqual(sets('stats.tres', '[resource]'), [
        'script = ExtResource',
        'max_hp = 40',
        'hp = 9007199254740993',
      ]);
      const rounded =
        textOf(
          await call('resource_edit', {
            op: 'modify',
            resourcePath: 'stats.tres',
            properties: { hp: 9007199254740994 },
          }),
        ) ?? '';
      assert.match(rounded, /hp holds int: 9007199254740994 is 2\^53 or more/, rounded);
      assert.match(fileOf('stats.tres'), /\nhp = 9007199254740993\n/, 'and the file is as it was');
    },
  );
}

/** A script that does not compile stops a write that would save its node without it. */
export async function testAScriptThatDoesNotCompileRefusesAWriteWithNoEditor(): Promise<void> {
  await withASceneProject(
    'write beside a broken script',
    {
      // Does not compile, so the engine instances the scene without it, where the editor keeps it.
      'broken.gd': 'extends Node\n\n\nfunc _init() -> void:\n\tnot_declared_anywhere()\n',
      'broken.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://broken.gd" id="1_broken"]\n\n' +
        '[node name="Broken" type="Node"]\nscript = ExtResource("1_broken")\n\n[node name="Child" type="Node2D" parent="."]\n',
    },
    async ({ call, fileOf, project }) => {
      const before = fileOf('broken.tscn');
      const broken =
        textOf(
          await call('scene_node', {
            op: 'set',
            scenePath: 'broken.tscn',
            nodePath: 'Child',
            properties: { position: [1, 2] },
          }),
        ) ?? '';
      assert.match(
        broken,
        /^Nothing was written: the script of Broken did not start when a headless engine instanced res:\/\/broken\.tscn, so the node would be saved without it/,
        broken,
      );
      assert.match(broken, /editor_launch with hidden: true/, broken);
      assert.equal(fileOf('broken.tscn'), before, 'and the file is as it was');
      // A headless engine compiles the script from its file, so no copy of a class can be behind and
      // the editor's remedy for one is not offered.
      const attached =
        textOf(
          await call('scene_create', {
            op: 'create',
            scenePath: 'attached.tscn',
            rootNodeType: 'Node',
            script: 'res://broken.gd',
          }),
        ) ?? '';
      assert.match(
        attached,
        /res:\/\/broken\.gd does not compile, so it cannot be attached\. script_diagnostics on it gives the parser's errors\./,
        attached,
      );
      assert.doesNotMatch(attached, /editor_rescan/, attached);
      assert.ok(!existsSync(join(project, 'attached.tscn')), 'and a refused create leaves no file');
    },
  );
}

/**
 * A binary scene has no text to compare after the save, so one embedding a resource whose script
 * ran is refused.
 */
export async function testABinarySceneEmbeddingARunScriptIsRefusedWithNoEditor(): Promise<void> {
  await withASceneProject(
    'binary scene write',
    {
      'stats.gd': statsScript,
      'keeps.gd': 'extends Node\n\n@export var stats: Resource\n',
      'keeps_many.gd': keepsManyScript,
      'holder.tscn': holderScene,
      'calm.tscn': '[gd_scene format=3]\n\n[node name="Calm" type="Node2D"]\nposition = Vector2(3, 4)\n',
      ...keepsManyScenes,
    },
    async ({ call, written, project }) => {
      // A binary scene has no text to compare after the save, so one embedding a resource whose
      // script ran is refused, wherever in its values that resource is kept.
      const calm = await written('scene_create', {
        op: 'save_as',
        scenePath: 'calm.tscn',
        newPath: 'calm.scn',
      });
      assert.equal(get(calm, 'savedPath'), 'res://calm.scn', JSON.stringify(calm));
      assert.ok(existsSync(join(project, 'calm.scn')), 'a binary scene with no such resource is written');
      const copied = readFileSync(join(project, 'calm.scn'));
      const over =
        textOf(await call('scene_create', { op: 'save_as', scenePath: 'calm.tscn', newPath: 'calm.scn' })) ??
        '';
      assert.match(
        over,
        /^res:\/\/calm\.scn already exists\. save_as writes a new scene only\. Give newPath a path with no file, or change that scene with scene_node\./,
        over,
      );
      assert.deepEqual(readFileSync(join(project, 'calm.scn')), copied, 'and the file there is as it was');
      for (const name of ['holder', 'mapped', 'nested']) {
        const binary =
          textOf(
            await call('scene_create', { op: 'save_as', scenePath: `${name}.tscn`, newPath: `${name}.scn` }),
          ) ?? '';
        assert.match(
          binary,
          new RegExp(
            `^Nothing was written: res://${name}\\.scn is a binary scene holding an embedded resource with a script that is not a tool`,
          ),
          `${name}: ${binary}`,
        );
        assert.ok(!existsSync(join(project, `${name}.scn`)), `and ${name}.scn is not written`);
      }
    },
  );
}

/**
 * An editor of the project that has not reached the server holds its own copy of what it has
 * open, so a write waits for it. A stand-in process with the editor's command line plays it.
 */
export async function testAnEditorNotYetReachedHoldsAWriteWithNoEditor(): Promise<void> {
  await withASceneProject(
    'write held by an editor',
    { 'main.tscn': mainWithAPlainNode },
    async ({ call, written, fileOf, project }) => {
      const sets = setsOf(fileOf);
      let standIn: ChildProcess | null = null;
      try {
        // An editor of the project that has not reached this server holds its own copy of what it has
        // open, so a write waits for it. Once it has gone, the same write goes through.
        const runtime = join(project, `godot-standin${process.platform === 'win32' ? '.exe' : ''}`);
        try {
          linkSync(process.execPath, runtime);
        } catch {
          cpSync(process.execPath, runtime);
        }
        writeFileSync(join(project, 'hold.js'), 'setTimeout(() => {}, 120000);\n');
        standIn = spawnHidden(runtime, [join(project, 'hold.js'), '--path', project, '--editor'], {
          detached: true,
          stdio: 'ignore',
        });
        const held = standIn.pid;
        assert.ok(held !== undefined, 'the stand-in editor starts');
        const move = {
          op: 'set',
          scenePath: 'main.tscn',
          nodePath: 'Plain',
          properties: { position: [9, 9] },
        };
        const waits = textOf(await call('scene_node', move)) ?? '';
        assert.ok(
          waits.startsWith(
            `scene_node set was not run: an editor of this project is running (pid ${held}) and has not reached this server`,
          ),
          waits,
        );
        assert.deepEqual(sets('main.tscn', '[node name="Plain"'), ['position = Vector2(7, 8)']);
        standIn.kill();
        for (let waited = 0; waited < 10_000 && alive(held); waited += 100) {
          await delay(100);
        }
        standIn = null;
        await written('scene_node', move);
        assert.deepEqual(sets('main.tscn', '[node name="Plain"'), ['position = Vector2(9, 9)']);
      } finally {
        standIn?.kill();
      }
    },
  );
}

/**
 * What a node's script that is not a tool changes inside a sub-resource as the scene is instanced
 * is not saved, a tool script's change is, and so is what the call itself writes there.
 */
export async function testWhatAScriptChangesInASubResourceIsNotSaved(): Promise<void> {
  const grower = (tool: boolean): string =>
    `${tool ? '@tool\n' : ''}extends Node2D\n\n\nfunc _notification(what: int) -> void:\n` +
    '\tif what == NOTIFICATION_SCENE_INSTANTIATED:\n' +
    '\t\tvar path: Path2D = get_node(^"Path")\n\t\tpath.curve.add_point(Vector2(10, 0))\n';
  const onePoint = '_data = {\n"points": PackedVector2Array(0, 0, 0, 0, 5, 5)\n}\npoint_count = 1\n';
  const scene = (name: string, script: string, curve: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="Script" path="res://${script}" id="1_s"]\n\n` +
    `[sub_resource type="Curve2D" id="Curve2D_1"]\n${curve}\n` +
    `[node name="${name}" type="Node2D" unique_id=100]\nscript = ExtResource("1_s")\n\n` +
    '[node name="Path" type="Path2D" parent="." unique_id=101]\ncurve = SubResource("Curve2D_1")\n\n' +
    '[node name="Plain" type="Node2D" parent="." unique_id=102]\n';
  const curveOf = (file: string): string =>
    file.split('\n\n').find((part) => part.startsWith('[sub_resource')) ?? '';
  // The point the script adds ends the curve's points.
  const scripted = '10, 0)';
  const filed = '5, 5)';
  await withASceneProject(
    'script change in a sub-resource',
    {
      'grower.gd': grower(false),
      'toolgrower.gd': grower(true),
      'empty.tscn': scene('Empty', 'grower.gd', ''),
      'held.tscn': scene('Held', 'grower.gd', onePoint),
      'asked.tscn': scene('Asked', 'grower.gd', onePoint),
      'tooled.tscn': scene('Tooled', 'toolgrower.gd', ''),
    },
    async (scenes) => {
      const edited = async (file: string, nodePath: string, properties: Record<string, unknown>) => {
        await scenes.written('scene_node', { op: 'set', scenePath: file, nodePath, properties });
        return curveOf(scenes.fileOf(file));
      };
      const failures: string[] = [];
      const expect = (holds: boolean, said: string, curve: string): void => {
        if (!holds) {
          failures.push(`${said}: ${curve}`);
        }
      };
      for (const file of ['empty.tscn', 'held.tscn']) {
        const first = await edited(file, 'Plain', { editor_description: 'edited' });
        const second = await edited(file, 'Plain', { editor_description: 'edited again' });
        expect(!first.includes(scripted), `${file} saved the script's point`, first);
        expect(second === first, `${file} changed between two edits of ${first}`, second);
      }
      const held = curveOf(scenes.fileOf('held.tscn'));
      expect(held.includes(filed), "held.tscn lost the file's point", held);
      const asked = await edited('asked.tscn', 'Path', { 'curve/bake_interval': 7 });
      expect(asked.includes('bake_interval = 7'), 'asked.tscn lost the value asked', asked);
      expect(asked.includes(filed), "asked.tscn lost the file's point", asked);
      expect(!asked.includes(scripted), "asked.tscn saved the script's point", asked);
      const tooled = await edited('tooled.tscn', 'Plain', { editor_description: 'edited' });
      expect(tooled.includes(scripted), 'tooled.tscn lost what its tool script adds', tooled);
      assert.deepEqual(failures, [], failures.join('\n'));
    },
  );
}

const connectionLines = (file: string): string[] =>
  file
    .split('\n')
    .filter((line) => line.startsWith('[connection'))
    .toSorted();

/**
 * A write keeps every connection the file held that the engine could not make, whether for a
 * signal the source lacks or a node the scene lacks, and says so. One the engine makes and a scene
 * with none are untouched.
 */
export async function testAWriteKeepsConnectionsWhoseSignalOrNodeIsMissing(): Promise<void> {
  const header =
    '[gd_scene format=3]\n\n[node name="Root" type="Node"]\n\n[node name="B" type="Button" parent="."]\n\n';
  const lines = {
    signal: '[connection signal="no_such_signal" from="B" to="." method="on_b"]',
    source: '[connection signal="pressed" from="Ghost" to="." method="on_b"]',
    target: '[connection signal="pressed" from="B" to="Vanished" method="on_b"]',
    whole: '[connection signal="pressed" from="B" to="." method="on_b"]',
  };
  await withASceneProject(
    'write keeps unmade connections',
    {
      'lost.tscn': `${header}${Object.values(lines).join('\n')}\n`,
      'whole.tscn': `${header}${lines.whole}\n`,
      'none.tscn': header,
    },
    async ({ written, fileOf }) => {
      const set = (scenePath: string): Promise<unknown> =>
        written('scene_node', { op: 'set', scenePath, nodePath: 'B', properties: { text: 'x' } });
      const lost = await set('lost.tscn');
      assert.deepEqual(
        connectionLines(fileOf('lost.tscn')),
        Object.values(lines).toSorted(),
        `every connection is kept:\n${fileOf('lost.tscn')}`,
      );
      assert.match(fileOf('lost.tscn'), /text = "x"/, 'and the set was written');
      const note = text(get(lost, 'unmadeConnections'));
      for (const said of [
        'B.no_such_signal to Root.on_b',
        'B has no signal no_such_signal',
        'Ghost is not in the scene',
        'Vanished is not in the scene',
      ]) {
        assert.ok(note.includes(said), `the answer names ${said}: ${note}`);
      }
      assert.ok(!note.includes('B.pressed to Root.on_b'), `and not the whole connection: ${note}`);
      assert.ok(note.includes('until what they name exists'), note);
      const whole = await set('whole.tscn');
      assert.deepEqual(connectionLines(fileOf('whole.tscn')), [lines.whole]);
      assert.equal(get(whole, 'unmadeConnections'), undefined, JSON.stringify(whole));
      const none = await set('none.tscn');
      assert.deepEqual(connectionLines(fileOf('none.tscn')), []);
      assert.equal(get(none, 'unmadeConnections'), undefined, JSON.stringify(none));
    },
  );
}

/**
 * A connection a write keeps is written with the escapes the engine's saver uses, so a quote, a
 * backslash and a line break in its names read back as the same names.
 */
export async function testAKeptConnectionIsWrittenWithTheEnginesEscapes(): Promise<void> {
  const kept = [
    '[connection signal="pressed" from="a\\\\b" to="." method="nope" binds= [1]]',
    '[connection signal="no_such" from="Plain" to="." method="q\\"b\\\\c\\nd"]',
  ];
  await withASceneProject(
    'kept connection escapes',
    {
      'escapes.tscn':
        '[gd_scene format=3]\n\n[node name="Root" type="Node"]\n\n[node name="a\\\\b" type="Button" parent="."]\n\n' +
        `[node name="Plain" type="Button" parent="."]\n\n${kept.join('\n')}\n`,
    },
    async ({ written, fileOf }) => {
      await written('scene_node', {
        op: 'set',
        scenePath: 'escapes.tscn',
        nodePath: 'Plain',
        properties: { text: 'x' },
      });
      assert.deepEqual(connectionLines(fileOf('escapes.tscn')), kept.toSorted(), fileOf('escapes.tscn'));
      await written('scene_node', {
        op: 'set',
        scenePath: 'escapes.tscn',
        nodePath: 'Plain',
        properties: { text: 'y' },
      });
      assert.deepEqual(
        connectionLines(fileOf('escapes.tscn')),
        kept.toSorted(),
        `and a second write finds them again:\n${fileOf('escapes.tscn')}`,
      );
    },
  );
}

/**
 * A scene's file reference is judged as the engine loads it: a path with no scheme is read from the
 * scene's own folder, a uid finds a moved file, and only a file that is nowhere refuses the write.
 */
export async function testAWriteJudgesAFileReferenceAsTheEngineLoadsIt(): Promise<void> {
  const scene = (reference: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="Script" ${reference} id="1_ref"]\n\n` +
    '[node name="Root" type="Node2D"]\nscript = ExtResource("1_ref")\n';
  await withASceneProject(
    'write judges a file reference',
    {
      'levels/beside.gd': 'extends Node2D\n',
      'moved.gd': 'extends Node2D\n',
      'moved.gd.uid': 'uid://dmovedrefhw1\n',
      'levels/relative.tscn': scene('path="beside.gd"'),
      'levels/absolute.tscn': scene('path="res://levels/beside.gd"'),
      'levels/by_uid.tscn': scene('path="res://old/gone.gd" uid="uid://dmovedrefhw1"'),
      'levels/lost.tscn': scene('path="nowhere.gd"'),
    },
    async ({ call, written, fileOf }) => {
      for (const kept of ['relative', 'absolute']) {
        await written('scene_node', {
          op: 'set',
          scenePath: `levels/${kept}.tscn`,
          nodePath: '.',
          properties: { position: [1, 2] },
        });
        const saved = fileOf(`levels/${kept}.tscn`);
        assert.match(saved, /position = Vector2\(1, 2\)/, `${kept} was written:\n${saved}`);
        assert.match(saved, /script = ExtResource/, `and kept its script:\n${saved}`);
      }
      await written('scene_node', {
        op: 'set',
        scenePath: 'levels/by_uid.tscn',
        nodePath: '.',
        properties: { position: [1, 2] },
      });
      assert.match(fileOf('levels/by_uid.tscn'), /script = ExtResource/, fileOf('levels/by_uid.tscn'));
      const before = fileOf('levels/lost.tscn');
      const refused =
        textOf(
          await call('scene_node', {
            op: 'set',
            scenePath: 'levels/lost.tscn',
            nodePath: '.',
            properties: { position: [1, 2] },
          }),
        ) ?? '';
      assert.match(
        refused,
        /^Nothing was written: res:\/\/levels\/lost\.tscn names nowhere\.gd, which is not there/,
        refused,
      );
      assert.equal(fileOf('levels/lost.tscn'), before);
    },
  );
}

/**
 * A binary scene naming a file that is gone is refused a write, as its text twin is, since the
 * engine loads it without the file and a save would drop the reference.
 */
export async function testABinarySceneNamingAGoneFileIsRefusedAWrite(): Promise<void> {
  await withASceneProject(
    'binary scene with a gone file',
    {
      'dep.tres': '[gd_resource type="Resource" format=3]\n\n[resource]\n',
      'bin.tscn':
        '[gd_scene format=3]\n\n[ext_resource type="Resource" path="res://dep.tres" id="1_dep"]\n\n' +
        '[node name="Root" type="Node2D"]\nmetadata/dep = ExtResource("1_dep")\n',
    },
    async ({ call, written, fileOf, project }) => {
      await written('scene_create', { op: 'save_as', scenePath: 'bin.tscn', newPath: 'bin.scn' });
      assert.ok(existsSync(join(project, 'bin.scn')), 'the binary twin is made');
      const source = fileOf('bin.tscn');
      assert.match(source, /dep\.tres/, source);
      rmSync(join(project, 'dep.tres'));
      const before = readFileSync(join(project, 'bin.scn'));
      const refused =
        textOf(
          await call('scene_node', {
            op: 'set',
            scenePath: 'bin.scn',
            nodePath: '.',
            properties: { position: [1, 2] },
          }),
        ) ?? '';
      assert.match(
        refused,
        /^Nothing was written: res:\/\/bin\.scn names res:\/\/dep\.tres, which is not there/,
        refused,
      );
      assert.ok(readFileSync(join(project, 'bin.scn')).equals(before), 'and the file is as it was');
    },
  );
}

/**
 * Runs [script], a SceneTree script, in a project holding the editor addon and [files], and answers
 * the JSON it prints after RESULT, or null when there is no engine to run it on.
 */
function runASceneProbe(label: string, files: Record<string, string>, script: string): unknown {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error(`${label}: GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.`);
    }
    console.log(`${label} regression skipped (Godot not found)`);
    return null;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-scene-probe-'));
  try {
    cpSync('src/godot/addons/gdharness_editor', join(project, 'addons', 'gdharness_editor'), {
      recursive: true,
    });
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\n\nconfig/name="SceneProbe"\n',
    );
    writeFileSync(join(project, 'probe.gd'), script);
    for (const [file, content] of Object.entries(files)) {
      writeFileSync(join(project, file), content);
    }
    const run = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://probe.gd'], {
      encoding: 'utf8',
      timeout: ENGINE_CALL_TIMEOUT_MS,
    });
    const printed = /^RESULT (.+)$/m.exec(run.stdout)?.[1];
    assert.ok(printed, `${label}: the probe printed no result:\n${run.stdout}\n${run.stderr}`);
    const parsed: unknown = JSON.parse(printed);
    return parsed;
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A write refuses a scene file that someone else changed after it was read, and leaves their change.
 */
export function testAWriteRefusesAFileChangedSinceItWasRead(): void {
  const result = runASceneProbe(
    'file changed since read',
    {
      'late.tscn':
        '[gd_scene format=3]\n\n[node name="Root" type="Node" unique_id=11]\n\n[node name="Kid" type="Node2D" parent="." unique_id=22]\n',
    },
    [
      'extends SceneTree',
      '',
      'const GdhSceneFile = preload("res://addons/gdharness_editor/scene_file.gd")',
      '',
      '',
      'func _initialize() -> void:',
      '\tvar scene: GdhSceneFile = GdhSceneFile.new()',
      '\tvar opened: Dictionary = scene.open("res://late.tscn", true)',
      '\tvar current: String = FileAccess.get_file_as_string("res://late.tscn")',
      '\tvar file: FileAccess = FileAccess.open("res://late.tscn", FileAccess.WRITE)',
      '\tvar _stored: bool = file.store_string(current + "\\n[node name=\\"Late\\" type=\\"Node\\" parent=\\".\\"]\\n")',
      '\tfile.close()',
      '\tvar kid: Node2D = scene.root.get_node("Kid")',
      '\tscene.asked(kid, ["position"])',
      '\tkid.position = Vector2(7, 8)',
      '\tvar answer: Dictionary = scene.write()',
      '\tvar after: String = FileAccess.get_file_as_string("res://late.tscn")',
      '\tprint("RESULT " + JSON.stringify({ "opened": opened, "answer": answer, "after": after }))',
      '\tquit()',
      '',
    ].join('\n'),
  );
  if (result === null) {
    return;
  }
  assert.deepEqual(get(result, 'opened'), {}, JSON.stringify(result));
  assert.equal(get(result, 'answer', 'ok'), false, JSON.stringify(result));
  assert.match(
    text(get(result, 'answer', 'error')),
    /^Nothing was written: res:\/\/late\.tscn changed on disk after it was read/,
    JSON.stringify(result),
  );
  const after = text(get(result, 'after'));
  assert.ok(after.includes('name="Late"'), `their change is still in the file:\n${after}`);
  assert.ok(!after.includes('position = Vector2(7, 8)'), `and ours is not written:\n${after}`);
}

/**
 * A scene something holds in the cache is brought up to date after the unique ids the file keeps
 * are written back, so the cached copy holds the ids the file does.
 */
export function testTheCachedSceneHoldsTheUniqueIdsTheFileKeeps(): void {
  const result = runASceneProbe(
    'cache after kept ids',
    {
      'retype.tscn':
        '[gd_scene format=3]\n\n[node name="Root" type="Node" unique_id=1111]\n\n[node name="Kid" type="Node2D" parent="." unique_id=2222]\n',
    },
    [
      'extends SceneTree',
      '',
      'const GdhSceneFile = preload("res://addons/gdharness_editor/scene_file.gd")',
      '',
      '',
      'func _initialize() -> void:',
      '\tvar held: PackedScene = load("res://retype.tscn")',
      '\tvar scene: GdhSceneFile = GdhSceneFile.new()',
      '\tvar opened: Dictionary = scene.open("res://retype.tscn", true)',
      '\tvar was: Node = scene.root.get_node("Kid")',
      '\tvar now: Sprite2D = Sprite2D.new()',
      '\tnow.name = was.name',
      '\tvar _unheld: Array[Dictionary] = scene.replace(was, now)',
      '\tvar answer: Dictionary = scene.write()',
      '\tvar cached: PackedScene = load("res://retype.tscn")',
      '\tvar fresh: PackedScene = ResourceLoader.load("res://retype.tscn", "PackedScene", ResourceLoader.CACHE_MODE_IGNORE)',
      '\tvar cached_ids: Variant = (cached.get("_bundled") as Dictionary).get("node_ids")',
      '\tvar file_ids: Variant = (fresh.get("_bundled") as Dictionary).get("node_ids")',
      '\tprint("RESULT " + JSON.stringify({ "opened": opened, "answer": answer, "cached": cached_ids, "file": file_ids, "same": cached == held }))',
      '\tquit()',
      '',
    ].join('\n'),
  );
  if (result === null) {
    return;
  }
  assert.deepEqual([get(result, 'opened'), get(result, 'answer')], [{}, {}], JSON.stringify(result));
  assert.deepEqual(
    get(result, 'file'),
    [1111, 2222],
    `the file keeps the id of the node it replaced: ${JSON.stringify(result)}`,
  );
  assert.deepEqual(
    get(result, 'cached'),
    get(result, 'file'),
    `and the cached copy holds the same: ${JSON.stringify(result)}`,
  );
  assert.equal(get(result, 'same'), true, 'in the object that was held');
}

/**
 * A headless write leaves out what an editor's save leaves out: a property a script that is not a
 * tool initialises through a function, which the file does not set.
 *
 * The engine reports no default for it, so a headless pack writes what the initializer gave. That
 * read as a change the scene's scripts had made, and every scene holding such a node was refused,
 * as was a root made with such a script or given one. The editor runs a stand-in for the script holding no value for it, and writes no line.
 */
export async function testAHeadlessWriteLeavesOutWhatAnEditorWould(): Promise<void> {
  const godotPath = process.env['GODOT_PATH'];
  if (godotPath === undefined || !existsSync(godotPath)) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('headless leave-out regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-leave-out-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-leave-out-rt-'));
  const delayed = '@export var delay: float = _delay()\n\n\nstatic func _delay() -> float:\n\treturn 0.5\n';
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="LeaveOut"\n',
    'page.gd': 'extends Window\n\n@export var least: Vector2i = Vector2i.ZERO\n',
    'tip.gd': `extends Control\n\n${delayed}`,
    // A tool script runs in the editor, whose save writes what the initializer gave as it does here.
    'tool_tip.gd': `@tool\nextends Control\n\n${delayed}`,
    'page.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://page.gd" id="1_page"]\n' +
      '[ext_resource type="Script" path="res://tip.gd" id="2_tip"]\n' +
      '[ext_resource type="Script" path="res://tool_tip.gd" id="3_tool"]\n\n[node name="Page" type="Window"]\n' +
      'script = ExtResource("1_page")\n\n[node name="Tip" type="Control" parent="."]\nlayout_mode = 3\n' +
      'anchors_preset = 0\nscript = ExtResource("2_tip")\n\n[node name="ToolTip" type="Control" parent="."]\n' +
      'layout_mode = 3\nanchors_preset = 0\nscript = ExtResource("3_tool")\n',
    'page_child.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://page.tscn" id="1_page"]\n\n' +
      '[node name="Page" instance=ExtResource("1_page")]\n',
    // A connection from the tip, which names its entry by its place in the file.
    'page_wired.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://page.tscn" id="1_page"]\n\n' +
      '[node name="Page" instance=ExtResource("1_page")]\n\n' +
      '[connection signal="resized" from="Tip" to="." method="hide"]\n',
    'paced.gd': `extends Resource\n\n@export var hp: int = 1\n${delayed}`,
    'paced.tres':
      '[gd_resource type="Resource" format=3]\n\n[ext_resource type="Script" path="res://paced.gd" id="1_paced"]\n\n' +
      '[resource]\nscript = ExtResource("1_paced")\nhp = 2\n',
    'keeps.gd': 'extends Node\n\n@export var pace: Resource\n',
    'keeps.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://keeps.gd" id="1_keeps"]\n' +
      '[ext_resource type="Script" path="res://paced.gd" id="2_paced"]\n\n' +
      '[sub_resource type="Resource" id="Resource_paced"]\nscript = ExtResource("2_paced")\nhp = 3\n\n' +
      '[node name="Keeps" type="Node"]\nscript = ExtResource("1_keeps")\npace = SubResource("Resource_paced")\n\n' +
      '[node name="Other" type="Node2D" parent="."]\n',
    'room.gd': `extends Node2D\n\n@export var hp: int = 3\n${delayed}`,
    'bare.tscn': '[gd_scene format=3]\n\n[node name="Bare" type="Node2D"]\n',
  };
  for (const [path, content] of Object.entries(files)) {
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
  const written = async (name: string, args: Record<string, unknown>): Promise<void> => {
    const answer = await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      240_000,
    );
    assert.match(
      text(get(parseTextContent(answer), 'writtenBy')),
      /^a headless engine, since no editor serves this project$/,
      `${name} ${String(args['op'])}: ${textOf(answer) ?? JSON.stringify(answer)}`,
    );
  };
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  const sets = (file: string, head: string): string[] => {
    const whole = fileOf(file);
    const start = whole.indexOf(head);
    assert.ok(start >= 0, `${file} has ${head}:\n${whole}`);
    const next = whole.indexOf('\n[', start + 1);
    return whole
      .slice(start, next === -1 ? undefined : next)
      .split('\n')
      .slice(1)
      .filter((line) => line !== '')
      .map((line) => line.replace(/(Ext|Sub)Resource\("[^"]+"\)/, '$1Resource'));
  };
  const least = (x: number, y: number): Record<string, unknown> => ({
    least: { _type: 'Vector2i', x, y },
  });
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('leave-out');

    const child = { op: 'set', scenePath: 'page_child.tscn' };
    await written('scene_node', { ...child, nodePath: '.', properties: least(320, 100) });
    assert.deepEqual(sets('page_child.tscn', '[node name="Page"'), ['least = Vector2i(320, 100)']);
    assert.deepEqual(sets('page_child.tscn', '[node name="ToolTip"'), ['delay = 0.5']);
    assert.doesNotMatch(
      fileOf('page_child.tscn'),
      /\[node name="Tip"/,
      `Tip gains no entry for what was left out of it:\n${fileOf('page_child.tscn')}`,
    );
    await written('scene_node', { ...child, nodePath: 'Tip', properties: { tooltip_text: 'Opens' } });
    assert.deepEqual(
      sets('page_child.tscn', '[node name="Tip"'),
      ['tooltip_text = "Opens"'],
      'nor on the node the call set',
    );
    await written('scene_node', { ...child, nodePath: 'Tip', properties: { delay: 0.75 } });
    assert.deepEqual(sets('page_child.tscn', '[node name="Tip"'), ['tooltip_text = "Opens"', 'delay = 0.75']);
    await written('scene_node', { ...child, nodePath: '.', properties: least(640, 200) });
    assert.deepEqual(
      sets('page_child.tscn', '[node name="Tip"'),
      ['tooltip_text = "Opens"', 'delay = 0.75'],
      'what the file holds stays',
    );

    await written('scene_node', {
      op: 'set',
      scenePath: 'page_wired.tscn',
      nodePath: '.',
      properties: least(64, 48),
    });
    assert.match(
      fileOf('page_wired.tscn'),
      /^\[connection signal="resized" from="Tip" to="\." method="hide"\]$/m,
      fileOf('page_wired.tscn'),
    );
    assert.deepEqual(
      sets('page_wired.tscn', '[node name="Tip"'),
      [],
      'an entry the connection names by its place stays, with nothing in it',
    );

    await written('resource_edit', { op: 'modify', resourcePath: 'paced.tres', properties: { hp: 4 } });
    assert.deepEqual(sets('paced.tres', '[resource]'), ['script = ExtResource', 'hp = 4']);
    await written('resource_edit', { op: 'modify', resourcePath: 'paced.tres', properties: { delay: 0.25 } });
    await written('resource_edit', { op: 'modify', resourcePath: 'paced.tres', properties: { hp: 5 } });
    assert.deepEqual(
      sets('paced.tres', '[resource]'),
      ['script = ExtResource', 'hp = 5', 'delay = 0.25'],
      'a resource keeps what the call and the file set',
    );

    await written('scene_node', {
      op: 'set',
      scenePath: 'keeps.tscn',
      nodePath: 'Other',
      properties: { position: [1, 2] },
    });
    assert.deepEqual(
      sets('keeps.tscn', '[sub_resource type="Resource"'),
      ['script = ExtResource', 'hp = 3'],
      'nor in a resource built into the scene',
    );

    await written('scene_create', {
      op: 'create',
      scenePath: 'room.tscn',
      rootNodeType: 'Node2D',
      rootNodeName: 'Room',
      script: 'res://room.gd',
    });
    assert.deepEqual(sets('room.tscn', '[node name="Room"'), ['script = ExtResource'], 'nor on a new root');
    const attach = { op: 'set', scenePath: 'bare.tscn', nodePath: '.' };
    await written('scene_node', {
      ...attach,
      properties: { script: { _type: 'Resource', path: 'res://room.gd' } },
    });
    assert.deepEqual(
      sets('bare.tscn', '[node name="Bare"'),
      ['script = ExtResource'],
      'nor on a script attached',
    );
    await written('scene_node', { ...attach, properties: { hp: 7, delay: 0.25 } });
    assert.deepEqual(sets('bare.tscn', '[node name="Bare"'), [
      'script = ExtResource',
      'hp = 7',
      'delay = 0.25',
    ]);
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/**
 * scene_node's groups, copies, moves and deletes with no editor, through the server and a real
 * engine. A group the instanced coin.tscn puts its root in is read on every instance and can be
 * taken out only there. One this scene adds is saved in its file and read back from it. A copy goes
 * right after the original, as the editor's Duplicate puts it.
 *
 * A move keeps the node where it is drawn, worked out through a scaled parent, a Control keeping
 * only its position, a parent that is no CanvasItem and so places nothing, top-level nodes left
 * alone, and in 3D. The file keeps the move on a node whose script is not a tool, without what that
 * script did as it loaded. A set and an add answer that under setByScript rather than alsoChanged.
 * keepGlobalTransform false leaves the transform as it was.
 * A set through a resource built into the
 * scene names the other places holding it. A delete names the nodes of this scene that went with it,
 * and not those inside its instances.
 */
export async function testANodeKeepsItsGroupsAndItsPlace(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('node groups and places regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-node-place-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-node-place-rt-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Places"\n',
    'coin.tscn':
      '[gd_scene format=3]\n\n[node name="Coin" type="Area2D" groups=["coins"]]\n\n' +
      '[node name="Look" type="Sprite2D" parent="."]\n',
    'level.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://coin.tscn" id="1_coin"]\n\n' +
      '[node name="Level" type="Node2D"]\n\n' +
      '[node name="Items" type="Node2D" parent="."]\nposition = Vector2(100, 50)\nscale = Vector2(2, 2)\n\n' +
      '[node name="Coin1" parent="Items" instance=ExtResource("1_coin")]\nposition = Vector2(10, 0)\n\n' +
      '[node name="Coin2" parent="Items" instance=ExtResource("1_coin")]\nposition = Vector2(20, 0)\n\n' +
      '[node name="Mark" type="Node2D" parent="Items"]\nposition = Vector2(5, 5)\n\n' +
      '[node name="Dot" type="Node2D" parent="Items/Mark"]\n\n' +
      '[node name="Box" type="Control" parent="Items"]\nlayout_mode = 3\noffset_left = 4.0\noffset_top = 4.0\n' +
      'offset_right = 44.0\noffset_bottom = 44.0\n\n' +
      '[node name="Free" type="Node2D" parent="Items"]\ntop_level = true\nposition = Vector2(7, 7)\n\n' +
      '[node name="Raised" type="Node2D" parent="Items"]\ntop_level = true\nposition = Vector2(50, 0)\n\n' +
      '[node name="Tip" type="Node2D" parent="Items/Raised"]\nposition = Vector2(1, 0)\n\n' +
      '[node name="Holder" type="Node" parent="."]\n\n' +
      '[node name="Pin" type="Node2D" parent="Holder"]\nposition = Vector2(3, 3)\n',
    'world.tscn':
      '[gd_scene format=3]\n\n[node name="World" type="Node3D"]\n\n' +
      '[node name="Arm" type="Node3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 2, 3)\n\n' +
      '[node name="Hand" type="Node3D" parent="Arm"]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0)\n\n' +
      '[node name="Loose" type="Node3D" parent="Arm"]\ntop_level = true\n' +
      'transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0)\n\n' +
      '[node name="Lifted" type="Node3D" parent="Arm"]\ntop_level = true\n' +
      'transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 5)\n\n' +
      '[node name="Finger" type="Node3D" parent="Arm/Lifted"]\n' +
      'transform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0)\n\n' +
      '[node name="Squash" type="Node3D" parent="."]\ntransform = Transform3D(2, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0)\n\n' +
      '[node name="Turned" type="Node3D" parent="Squash"]\n' +
      'transform = Transform3D(0.70710677, 0, -0.70710677, 0, 1, 0, 0.70710677, 0, 0.70710677, 0, 0, 0)\n\n' +
      '[node name="Leaned" type="Node3D" parent="Squash"]\n' +
      'transform = Transform3D(0.70710677, -0.70710677, 0, 0.70710677, 0.70710677, 0, 0, 0, 1, 0, 0, 0)\n\n' +
      '[node name="Tall" type="Node3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 2, 0, 0, 0, 1, 0, 0, 0)\n\n' +
      '[node name="Tipped" type="Node3D" parent="Tall"]\n' +
      'transform = Transform3D(1, 0, 0, 0, 0.70710677, -0.70710677, 0, 0.70710677, 0.70710677, 0, 0, 0)\n',
    'twice.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://coin.tscn" id="1_coin"]\n\n' +
      '[node name="Twice" type="Node2D"]\n\n' +
      '[node name="Coin" parent="." groups=["coins"] instance=ExtResource("1_coin")]\n',
    'drawn.gd': 'extends CanvasItem\n\n\nfunc _init() -> void:\n\tmodulate = Color.RED\n',
    'spun.gd': 'extends Node3D\n\n\nfunc _init() -> void:\n\tvisible = false\n',
    'scripted.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://drawn.gd" id="1_drawn"]\n' +
      '[ext_resource type="Script" path="res://spun.gd" id="2_spun"]\n' +
      '[ext_resource type="Script" path="res://paced.gd" id="3_paced"]\n' +
      '[ext_resource type="Script" path="res://counted.gd" id="4_counted"]\n' +
      '[ext_resource type="Script" path="res://dialled.gd" id="5_dialled"]\n\n[node name="Scripted" type="Node"]\n\n' +
      '[node name="Flat" type="Node2D" parent="."]\nposition = Vector2(100, 50)\nscale = Vector2(2, 2)\n\n' +
      '[node name="Walker" type="Node2D" parent="Flat"]\nposition = Vector2(5, 5)\nscript = ExtResource("1_drawn")\n\n' +
      '[node name="Card" type="Control" parent="Flat"]\nlayout_mode = 3\noffset_left = 4.0\noffset_top = 4.0\n' +
      'offset_right = 44.0\noffset_bottom = 44.0\nscript = ExtResource("1_drawn")\n\n' +
      '[node name="Deep" type="Node3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 2, 3)\n\n' +
      '[node name="Grip" type="Node3D" parent="Deep"]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0)\n' +
      'script = ExtResource("2_spun")\n\n' +
      '[node name="Pacer" type="Node2D" parent="."]\nscript = ExtResource("3_paced")\n\n' +
      '[node name="Tally" type="Label" parent="."]\ntext = "old"\nscript = ExtResource("4_counted")\ncount = 3\n\n' +
      '[node name="Dial" type="Label" parent="."]\ntext = "old"\nscript = ExtResource("5_dialled")\ncount = 4\n',
    'counted.gd':
      'extends Label\n\nvar kept: int = 0\n\n@export var count: int = 0:\n\tset(value):\n\t\tcount = value\n\t\ttext = "x%d" % value\n',
    'dialled.gd':
      '@tool\nextends Label\n\n@export var count: int = 0:\n\tset(value):\n\t\tcount = value\n\t\ttext = "x%d" % value\n',
    'paced.gd':
      'extends Node2D\n\n@export var speed: float = 100.0:\n\tset(value):\n\t\tspeed = value\n' +
      '\t\tmodulate = Color(1, 0, 1)\n',
    'shared.tscn':
      '[gd_scene format=3]\n\n[sub_resource type="CircleShape2D" id="Round"]\nradius = 10.0\n\n' +
      '[sub_resource type="CircleShape2D" id="Own"]\nradius = 5.0\n\n' +
      '[sub_resource type="CircleShape2D" id="Spare"]\n\n' +
      '[sub_resource type="Gradient" id="Ramp"]\n\n' +
      '[sub_resource type="GradientTexture2D" id="WideRamp"]\ngradient = SubResource("Ramp")\n\n' +
      '[sub_resource type="GradientTexture1D" id="ThinRamp"]\ngradient = SubResource("Ramp")\n\n' +
      '[node name="Shared" type="Node2D"]\n\n' +
      '[node name="Body" type="StaticBody2D" parent="."]\n\n' +
      '[node name="Hit" type="CollisionShape2D" parent="Body"]\nshape = SubResource("Round")\n\n' +
      '[node name="Zone" type="Area2D" parent="."]\nmetadata/rings = [SubResource("Spare"), SubResource("Round")]\n\n' +
      '[node name="Edge" type="CollisionShape2D" parent="Zone"]\nshape = SubResource("Round")\n\n' +
      '[node name="Lone" type="CollisionShape2D" parent="."]\nshape = SubResource("Own")\n\n' +
      '[node name="Wide" type="Sprite2D" parent="."]\ntexture = SubResource("WideRamp")\n\n' +
      '[node name="Thin" type="Sprite2D" parent="."]\ntexture = SubResource("ThinRamp")\n',
    'panel.gd': 'extends Control\n\n\nfunc _on_quit(_code: int) -> void:\n\tpass\n',
    'panel.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://panel.gd" id="1_panel"]\n\n' +
      '[node name="Panel" type="Control"]\nlayout_mode = 3\nanchors_preset = 0\nscript = ExtResource("1_panel")\n\n' +
      '[node name="Rows" type="VBoxContainer" parent="."]\nlayout_mode = 0\n\n' +
      '[node name="Close" type="Button" parent="."]\nlayout_mode = 0\n\n' +
      '[node name="Open" type="Button" parent="."]\nlayout_mode = 0\n\n' +
      '[connection signal="pressed" from="Close" to="." method="_on_quit" flags=6 binds= [3]]\n' +
      '[connection signal="toggled" from="Open" to="Rows" method="queue_sort" unbinds=1]\n' +
      '[connection signal="resized" from="." to="Rows" method="queue_sort"]\n',
    'trail.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Gradient" path="res://gone.tres" id="1_gone"]\n\n' +
      '[node name="Trail" type="Node2D"]\n\n' +
      '[node name="Line" type="Line2D" parent="."]\ngradient = ExtResource("1_gone")\n',
  };
  for (const [path, content] of Object.entries(files)) {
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
  const call = async (tool: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: tool, arguments: { projectPath: project, scenePath: 'level.tscn', ...args } },
      240_000,
    );
  const node = async (args: Record<string, unknown>): Promise<unknown> => {
    const answer = await call('scene_node', args);
    const payload = parseTextContent(answer);
    assert.notEqual(
      get(answer, 'result', 'isError'),
      true,
      `${String(args['op'])}: ${textOf(answer) ?? JSON.stringify(answer)}`,
    );
    return payload;
  };
  const refusal = async (args: Record<string, unknown>): Promise<string> =>
    textOf(await call('scene_node', args)) ?? '';
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  const at = (entry: unknown, path: string): unknown =>
    get(entry, 'path') === path
      ? entry
      : asArray(get(entry, 'children'))
          .map((child) => at(child, path))
          .find((found) => found !== undefined);
  const flat = (x: number, y: number) => ({ _type: 'Vector2', x, y });
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('regression-test');

    const coin = parseTextContent(await call('scene_tree', { scenePath: 'coin.tscn' }));
    assert.deepEqual(get(coin, 'tree', 'groups'), ['coins'], JSON.stringify(coin));
    const twice = parseTextContent(await call('scene_tree', { scenePath: 'twice.tscn' }));
    assert.deepEqual(get(at(get(twice, 'tree'), 'Coin'), 'groups'), ['coins'], JSON.stringify(twice));
    const grouped = await node({ op: 'set', nodePath: 'Items/Coin1', addGroups: ['pickups'] });
    assert.deepEqual(get(grouped, 'groups'), ['coins', 'pickups'], JSON.stringify(grouped));
    assert.match(fileOf('level.tscn'), /\[node name="Coin1"[^\]]*groups=\["pickups"\]/, fileOf('level.tscn'));
    const read = await node({ op: 'get', nodePath: 'Items/Coin1' });
    assert.deepEqual(
      [get(read, 'groups'), get(read, 'groupsHere')],
      [['coins', 'pickups'], ['pickups']],
      JSON.stringify(read),
    );
    const added = await node({
      op: 'add',
      parentNodePath: 'Items',
      instancePath: 'res://coin.tscn',
      nodeName: 'Coin9',
      addGroups: ['pickups', 'pickups'],
    });
    assert.deepEqual(
      [get(added, 'groups'), get(added, 'groupsHere')],
      [['coins', 'pickups'], ['pickups']],
      `an instance added here is in the group put here, beside its own scene's: ${JSON.stringify(added)}`,
    );
    const chest = await node({
      op: 'add',
      parentNodePath: 'Items',
      nodeType: 'Node2D',
      nodeName: 'Chest',
      addGroups: ['loot'],
    });
    assert.deepEqual(get(chest, 'groups'), ['loot'], JSON.stringify(chest));
    assert.equal(
      get(chest, 'groupsHere'),
      undefined,
      `a node made here has only this scene's: ${JSON.stringify(chest)}`,
    );
    await node({ op: 'delete', nodePath: 'Items/Coin9' });
    await node({ op: 'delete', nodePath: 'Items/Chest' });
    const level = parseTextContent(await call('scene_tree', {}));
    assert.deepEqual(
      [
        get(at(get(level, 'tree'), 'Items/Coin1'), 'groups'),
        get(at(get(level, 'tree'), 'Items/Coin2'), 'groups'),
      ],
      [['coins', 'pickups'], ['coins']],
      JSON.stringify(level),
    );
    assert.equal(get(at(get(level, 'tree'), 'Items'), 'groups'), undefined, JSON.stringify(level));
    assert.equal(
      await refusal({ op: 'set', nodePath: 'Items/Coin1', removeGroups: ['coins'] }),
      'Coin1 is in coins because res://coin.tscn puts it there, and no scene using that one can take it out: ' +
        'remove the group in res://coin.tscn, which takes it out in every scene using that one.',
    );
    assert.equal(
      await refusal({ op: 'set', nodePath: 'Items/Coin1', removeGroups: ['loot'] }),
      'Coin1 is in no group loot. It is in coins, pickups.',
    );
    assert.equal(
      await refusal({ op: 'set', nodePath: 'Items/Coin1', addGroups: ['loot'], removeGroups: ['loot'] }),
      'loot is in both addGroups and removeGroups.',
    );
    assert.equal(
      await refusal({ op: 'set', nodePath: 'Items/Coin1', addGroups: 'loot' }),
      'scene_node takes addGroups as array, not a string.',
    );
    assert.equal(
      await refusal({ op: 'set', nodePath: 'Items/Coin1', addGroups: ['loot', ' '] }),
      `" " names no group: a group's name has something in it besides spaces.`,
    );
    assert.match(fileOf('level.tscn'), /groups=\["pickups"\]/, 'a refused change wrote nothing');
    const ungrouped = await node({ op: 'set', nodePath: 'Items/Coin1', removeGroups: ['pickups'] });
    assert.deepEqual(get(ungrouped, 'groups'), ['coins'], JSON.stringify(ungrouped));
    assert.doesNotMatch(fileOf('level.tscn'), /groups=/, fileOf('level.tscn'));
    const spawn = await node({ op: 'add', nodeName: 'Spawn', nodeType: 'Marker2D', addGroups: ['spawns'] });
    assert.deepEqual(get(spawn, 'groups'), ['spawns'], JSON.stringify(spawn));
    assert.match(fileOf('level.tscn'), /\[node name="Spawn"[^\]]*groups=\["spawns"\]/, fileOf('level.tscn'));

    assert.equal(
      await refusal({ op: 'duplicate', nodePath: 'Items/Coin1', newName: 'Far', index: 9 }),
      'index 9 is not a place among the 6 other children of Items: give 0 to 6, 0 for first.',
    );
    const beside = await node({ op: 'duplicate', nodePath: 'Items/Coin1', newName: 'Coin1b' });
    assert.equal(get(beside, 'index'), 1, JSON.stringify(beside));
    const first = await node({ op: 'duplicate', nodePath: 'Items/Coin2', newName: 'Coin2b', index: 0 });
    assert.equal(get(first, 'index'), 0, JSON.stringify(first));
    const elsewhere = await node({
      op: 'duplicate',
      nodePath: 'Items/Coin1',
      newName: 'Spare',
      parentNodePath: '.',
    });
    assert.equal(get(elsewhere, 'index'), 3, JSON.stringify(elsewhere));
    const order = [...fileOf('level.tscn').matchAll(/\[node name="(\w+)"[^\]]*parent="Items"/g)].map(
      (m) => m[1],
    );
    assert.deepEqual(
      order,
      ['Coin2b', 'Coin1', 'Coin1b', 'Coin2', 'Mark', 'Box', 'Free', 'Raised'],
      fileOf('level.tscn'),
    );

    const mark = await node({ op: 'reparent', nodePath: 'Items/Mark', newParentPath: '.' });
    assert.deepEqual(
      get(mark, 'alsoChanged'),
      { position: { was: flat(5, 5), now: flat(110, 60) }, scale: { was: flat(1, 1), now: flat(2, 2) } },
      JSON.stringify(mark),
    );
    assert.match(
      fileOf('level.tscn'),
      /\[node name="Mark" type="Node2D" parent="\."[^\]]*\]\nposition = Vector2\(110, 60\)\nscale = Vector2\(2, 2\)\n/,
      fileOf('level.tscn'),
    );
    assert.match(fileOf('level.tscn'), /\[node name="Dot" type="Node2D" parent="Mark"/, fileOf('level.tscn'));
    const box = await node({ op: 'reparent', nodePath: 'Items/Box', newParentPath: '.' });
    assert.deepEqual(
      get(box, 'alsoChanged'),
      { position: { was: flat(4, 4), now: flat(108, 58) } },
      JSON.stringify(box),
    );
    const free = await node({ op: 'reparent', nodePath: 'Items/Free', newParentPath: '.' });
    assert.deepEqual(
      [get(free, 'newNodePath'), get(free, 'alsoChanged')],
      ['Free', undefined],
      JSON.stringify(free),
    );
    const tip = await node({ op: 'reparent', nodePath: 'Items/Raised/Tip', newParentPath: '.' });
    assert.deepEqual(
      get(tip, 'alsoChanged'),
      { position: { was: flat(1, 0), now: flat(51, 0) } },
      `a top-level parent places its children by itself: ${JSON.stringify(tip)}`,
    );
    const carried = await node({
      op: 'reparent',
      nodePath: 'Items/Coin2',
      newParentPath: '.',
      keepGlobalTransform: false,
    });
    assert.deepEqual(
      [get(carried, 'newNodePath'), get(carried, 'alsoChanged')],
      ['Coin2', undefined],
      JSON.stringify(carried),
    );
    assert.match(
      fileOf('level.tscn'),
      /\[node name="Coin2" parent="\."[^\]]*\]\nposition = Vector2\(20, 0\)\n/,
    );
    const pin = await node({ op: 'reparent', nodePath: 'Holder/Pin', newParentPath: 'Items' });
    assert.deepEqual(
      get(pin, 'alsoChanged'),
      {
        position: { was: flat(3, 3), now: flat(-48.5, -23.5) },
        scale: { was: flat(1, 1), now: flat(0.5, 0.5) },
      },
      JSON.stringify(pin),
    );
    const among = await node({ op: 'reparent', nodePath: 'Items/Coin1b', newParentPath: 'Items', index: 0 });
    assert.deepEqual([get(among, 'index'), get(among, 'alsoChanged')], [0, undefined], JSON.stringify(among));
    const hand = await node({
      op: 'reparent',
      scenePath: 'world.tscn',
      nodePath: 'Arm/Hand',
      newParentPath: '.',
    });
    assert.deepEqual(
      get(hand, 'alsoChanged'),
      {
        position: {
          was: { _type: 'Vector3', x: 0, y: 1, z: 0 },
          now: { _type: 'Vector3', x: 1, y: 3, z: 3 },
        },
      },
      JSON.stringify(hand),
    );
    assert.match(
      fileOf('world.tscn'),
      /\[node name="Hand" type="Node3D" parent="\."[^\]]*\]\ntransform = Transform3D\(1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 3, 3\)\n/,
    );
    assert.equal(
      get(hand, 'sheared'),
      undefined,
      `a move under a square parent shears nothing: ${JSON.stringify(hand)}`,
    );
    // Kept in place out from under a parent scaled along one axis while it is turned about another,
    // two of the node's axes stop being square, which position, rotation and scale cannot say. One
    // node for each pair of axes, since each pair is a check of its own.
    for (const [path, name] of [
      ['Squash/Turned', 'Turned'],
      ['Squash/Leaned', 'Leaned'],
      ['Tall/Tipped', 'Tipped'],
    ]) {
      const moved = await node({
        op: 'reparent',
        scenePath: 'world.tscn',
        nodePath: path,
        newParentPath: '.',
      });
      assert.ok(
        Object.keys(asObject(get(moved, 'alsoChanged'))).includes('transform'),
        `the transform ${name} holds is in the answer: ${JSON.stringify(moved)}`,
      );
      assert.equal(
        get(moved, 'sheared'),
        `${name} keeps where it is drawn under ., which is scaled unevenly across the way it is turned, so its basis is sheared: no position, rotation and scale describe it, and transform is what it holds. keepGlobalTransform false keeps its own transform instead.`,
      );
    }
    const loose = await node({
      op: 'reparent',
      scenePath: 'world.tscn',
      nodePath: 'Arm/Loose',
      newParentPath: '.',
    });
    assert.equal(get(loose, 'alsoChanged'), undefined, JSON.stringify(loose));
    const finger = await node({
      op: 'reparent',
      scenePath: 'world.tscn',
      nodePath: 'Arm/Lifted/Finger',
      newParentPath: '.',
    });
    assert.deepEqual(
      get(finger, 'alsoChanged'),
      {
        position: {
          was: { _type: 'Vector3', x: 0, y: 1, z: 0 },
          now: { _type: 'Vector3', x: 0, y: 1, z: 5 },
        },
      },
      `a top-level parent places its children by itself: ${JSON.stringify(finger)}`,
    );
    // A headless write puts a node whose script is not a tool back as the file held it wherever the
    // call did not ask for the change, so these moved in the answer and not in the file.
    for (const [path, saved] of [
      [
        'Flat/Walker',
        /\[node name="Walker" type="Node2D" parent="\."[^\]]*\]\nposition = Vector2\(110, 60\)\nscale = Vector2\(2, 2\)\nscript/,
      ],
      [
        'Flat/Card',
        /\[node name="Card" type="Control" parent="\."[^\]]*\]\n(layout_mode = 3\n)?offset_left = 108\.0\noffset_top = 58\.0\noffset_right = 148\.0\noffset_bottom = 98\.0\nscript/,
      ],
      [
        'Deep/Grip',
        /\[node name="Grip" type="Node3D" parent="\."[^\]]*\]\ntransform = Transform3D\(1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 3, 3\)\nscript/,
      ],
    ] as const) {
      const moved = await node({
        op: 'reparent',
        scenePath: 'scripted.tscn',
        nodePath: path,
        newParentPath: '.',
      });
      assert.ok(get(moved, 'alsoChanged') !== undefined, JSON.stringify(moved));
      assert.match(fileOf('scripted.tscn'), saved, `${path}: ${fileOf('scripted.tscn')}`);
    }
    assert.doesNotMatch(fileOf('scripted.tscn'), /modulate|visible/, fileOf('scripted.tscn'));
    // A container lays out its children itself, so the engine gives a Control moved under one the
    // container's layout mode, and the file saves it.
    for (const [name, kept] of [
      ['Close', true],
      ['Open', false],
    ] as const) {
      const contained = await node({
        scenePath: 'panel.tscn',
        op: 'reparent',
        nodePath: name,
        newParentPath: 'Rows',
        keepGlobalTransform: kept,
      });
      assert.deepEqual(
        [get(contained, 'alsoChanged'), get(contained, 'alsoSaved')],
        [{ layout_mode: { was: 0, now: 2 } }, undefined],
        JSON.stringify(contained),
      );
      assert.match(
        fileOf('panel.tscn'),
        new RegExp(`\\[node name="${name}" type="Button" parent="Rows"[^\\]]*\\]\\nlayout_mode = 2\\n`),
        fileOf('panel.tscn'),
      );
    }
    // A copy's connections keep the arguments the original's bind and unbind, and one aimed inside
    // the copied nodes is aimed at the copy.
    await node({
      scenePath: 'panel.tscn',
      op: 'set',
      nodePath: 'Rows/Open',
      properties: { unique_name_in_owner: true },
    });
    const shelf = await node({
      scenePath: 'panel.tscn',
      op: 'duplicate',
      nodePath: 'Rows',
      newName: 'Shelf',
    });
    // The answer named neither the connections the copy got nor the unique name the engine kept for
    // the original.
    assert.deepEqual(
      [get(shelf, 'connectionsCopied'), get(shelf, 'notUnique')],
      [
        [
          {
            sourceNodePath: 'Shelf/Close',
            signalName: 'pressed',
            targetNodePath: '.',
            methodName: '_on_quit',
          },
          {
            sourceNodePath: 'Shelf/Open',
            signalName: 'toggled',
            targetNodePath: 'Shelf',
            methodName: 'queue_sort',
          },
        ],
        ['Shelf/Open'],
      ],
      JSON.stringify(shelf),
    );
    assert.deepEqual(
      [
        ...fileOf('panel.tscn').matchAll(
          /\[node name="(\w+)" type="Button" parent="(\w+)"[^\]]*\]\nunique_name_in_owner = true/g,
        ),
      ].map((m) => `${m[2] ?? ''}/${m[1] ?? ''}`),
      ['Rows/Open'],
      fileOf('panel.tscn'),
    );
    const connections = fileOf('panel.tscn')
      .split('\n')
      .filter((line) => line.startsWith('[connection'));
    assert.deepEqual(
      connections,
      [
        '[connection signal="resized" from="." to="Rows" method="queue_sort"]',
        '[connection signal="pressed" from="Rows/Close" to="." method="_on_quit" flags=6 binds= [3]]',
        '[connection signal="toggled" from="Rows/Open" to="Rows" method="queue_sort" unbinds=1]',
        '[connection signal="pressed" from="Shelf/Close" to="." method="_on_quit" flags=6 binds= [3]]',
        '[connection signal="toggled" from="Shelf/Open" to="Shelf" method="queue_sort" unbinds=1]',
      ],
      fileOf('panel.tscn'),
    );
    // A scene naming a file that is gone loads without it, and a save would drop the reference and
    // the value set from it, so a write is refused until the file is back.
    const trailBefore = fileOf('trail.tscn');
    assert.equal(
      await refusal({ scenePath: 'trail.tscn', op: 'set', nodePath: 'Line', properties: { width: 4 } }),
      'Nothing was written: res://trail.tscn names res://gone.tres, which is not there, so the engine loads the scene without it, and a save would drop it and what is set from it: line 8 on Line, gradient = ExtResource("1_gone"). Put the file back at that path, or change the [ext_resource] line in the scene to one that exists.',
    );
    assert.equal(fileOf('trail.tscn'), trailBefore, 'a refused write wrote nothing');
    writeFileSync(join(project, 'gone.tres'), '[gd_resource type="Gradient" format=3]\n\n[resource]\n');
    await node({ scenePath: 'trail.tscn', op: 'set', nodePath: 'Line', properties: { width: 4 } });
    assert.match(fileOf('trail.tscn'), /^gradient = ExtResource\("[^"]+"\)$/m, fileOf('trail.tscn'));
    assert.match(fileOf('trail.tscn'), /^width = 4\.0$/m, fileOf('trail.tscn'));
    // An entry whose uid names a file the project has loads by the uid, whatever its path says.
    const panelUid = readFileSync(join(project, 'panel.gd.uid'), 'utf8').trim();
    writeFileSync(
      join(project, 'moved.tscn'),
      `[gd_scene format=3]\n\n[ext_resource type="Script" uid="${panelUid}" path="res://old/panel.gd" id="1_panel"]\n\n[node name="Moved" type="Control"]\nscript = ExtResource("1_panel")\n`,
    );
    await node({ scenePath: 'moved.tscn', op: 'set', nodePath: '.', properties: { visible: false } });
    assert.match(fileOf('moved.tscn'), /^script = ExtResource\("[^"]+"\)$/m, fileOf('moved.tscn'));
    // A delete names each connection the file loses with the node: from it, from a node under it,
    // and to it from outside.
    const shelved = await node({ scenePath: 'panel.tscn', op: 'delete', nodePath: 'Rows' });
    assert.deepEqual(
      get(shelved, 'connectionsRemoved'),
      [
        { sourceNodePath: '.', signalName: 'resized', targetNodePath: 'Rows', methodName: 'queue_sort' },
        { sourceNodePath: 'Rows/Close', signalName: 'pressed', targetNodePath: '.', methodName: '_on_quit' },
        {
          sourceNodePath: 'Rows/Open',
          signalName: 'toggled',
          targetNodePath: 'Rows',
          methodName: 'queue_sort',
        },
      ],
      JSON.stringify(shelved),
    );
    assert.deepEqual(
      fileOf('panel.tscn')
        .split('\n')
        .filter((line) => line.startsWith('[connection')),
      connections.slice(3),
      fileOf('panel.tscn'),
    );
    // What such a script changes as a write runs is put back before the file is saved, so the
    // answer says so rather than giving it as a change the file holds.
    const paced = await node({
      scenePath: 'scripted.tscn',
      op: 'set',
      nodePath: 'Pacer',
      properties: { speed: 400 },
    });
    assert.deepEqual(
      [get(paced, 'alsoChanged'), Object.keys(asObject(get(paced, 'setByScript') ?? {}))],
      [undefined, ['modulate']],
      JSON.stringify(paced),
    );
    assert.equal(
      get(paced, 'setByScriptNote'),
      "Pacer's script is not a tool, so it ran in the headless engine that wrote the file, and set modulate as it did. The file does not hold it, as a save from the editor, where the script does not run, would not. The script sets it again when it runs in the game.",
    );
    const spawned = await node({
      scenePath: 'scripted.tscn',
      op: 'add',
      nodeType: 'Node2D',
      nodeName: 'Spawned',
      properties: { script: 'res://drawn.gd' },
    });
    assert.deepEqual(
      [get(spawned, 'alsoChanged'), Object.keys(asObject(get(spawned, 'setByScript') ?? {}))],
      [undefined, ['modulate']],
      `what _init set on an added node: ${JSON.stringify(spawned)}`,
    );
    assert.match(fileOf('scripted.tscn'), /\nspeed = 400\.0\n/, fileOf('scripted.tscn'));
    assert.doesNotMatch(fileOf('scripted.tscn'), /modulate/, fileOf('scripted.tscn'));
    // The text is saved before the script and count, so count's setter replaces it as the scene
    // loads: the copy the write checks loads with x3, which the editor, running no such script, saves
    // over just as this does.
    const retitled = await node({
      scenePath: 'scripted.tscn',
      op: 'set',
      nodePath: 'Tally',
      properties: { text: 'new' },
    });
    assert.deepEqual(
      [get(retitled, 'properties'), get(retitled, 'loadsAs'), get(retitled, 'loadsAsNote')],
      [
        { text: 'new' },
        { text: 'x3' },
        "The file holds text as given, which the editor shows. Tally's script is not a tool, so in the game it runs as the scene loads and changes it to what loadsAs gives.",
      ],
      JSON.stringify(retitled),
    );
    assert.match(
      fileOf('scripted.tscn'),
      /\[node name="Tally"[^\]]*\]\ntext = "new"\n/,
      fileOf('scripted.tscn'),
    );
    // What the script declares and the scene does not store is still refused: the file cannot hold it.
    const unkept = fileOf('scripted.tscn');
    assert.match(
      await refusal({ scenePath: 'scripted.tscn', op: 'set', nodePath: 'Tally', properties: { kept: 5 } }),
      /Nothing was written: Tally\.kept would load from the file as 0: the scene does not keep it/,
    );
    assert.equal(fileOf('scripted.tscn'), unkept, 'and the file was left as it was');
    // A tool script runs as the scene loads in the editor too, so the file holds what was given there
    // as well, and both load what the setter makes of it.
    const dialled = await node({
      scenePath: 'scripted.tscn',
      op: 'set',
      nodePath: 'Dial',
      properties: { text: 'new' },
    });
    assert.deepEqual(
      [get(dialled, 'properties'), get(dialled, 'loadsAs'), get(dialled, 'loadsAsNote')],
      [
        { text: 'new' },
        { text: 'x4' },
        "The file holds text as given. Dial's script runs as the scene loads, in the editor and in the game, and changes it to what loadsAs gives.",
      ],
      JSON.stringify(dialled),
    );
    assert.match(
      fileOf('scripted.tscn'),
      /\[node name="Dial"[^\]]*\]\ntext = "new"\n/,
      fileOf('scripted.tscn'),
    );

    const shared = { scenePath: 'shared.tscn' };
    await node({ ...shared, op: 'duplicate', nodePath: 'Body', newName: 'Body2' });
    const widened = await node({
      ...shared,
      op: 'set',
      nodePath: 'Body2/Hit',
      properties: { 'shape/radius': 20 },
    });
    assert.deepEqual(
      get(widened, 'sharedWith'),
      {
        'shape/radius': [
          { node: 'Body/Hit', property: 'shape' },
          { node: 'Zone', property: 'metadata/rings/1' },
          { node: 'Zone/Edge', property: 'shape' },
        ],
      },
      `the copy shares its original's shape, and so do Zone's list and Edge: ${JSON.stringify(widened)}`,
    );
    assert.equal(
      [...fileOf('shared.tscn').matchAll(/radius = 20\.0/g)].length,
      1,
      `one shape holds the radius for all of them: ${fileOf('shared.tscn')}`,
    );
    const own = await node({ ...shared, op: 'set', nodePath: 'Lone', properties: { 'shape/radius': 3 } });
    assert.deepEqual(
      [get(own, 'properties'), get(own, 'sharedWith')],
      [{ 'shape/radius': 3 }, undefined],
      `a shape no other node holds is shared with nothing: ${JSON.stringify(own)}`,
    );
    const ramp = await node({
      ...shared,
      op: 'set',
      nodePath: 'Wide',
      properties: { 'texture/gradient/interpolation_mode': 1 },
    });
    assert.deepEqual(
      get(ramp, 'sharedWith'),
      { 'texture/gradient/interpolation_mode': [{ node: 'Thin', property: 'texture/gradient' }] },
      `a resource held inside another is found there: ${JSON.stringify(ramp)}`,
    );

    const gone = await node({ op: 'delete', nodePath: 'Items' });
    assert.deepEqual(
      get(gone, 'deletedWithIt'),
      ['Items/Coin1b', 'Items/Coin2b', 'Items/Coin1', 'Items/Raised', 'Items/Pin'],
      JSON.stringify(gone),
    );
    const lone = await node({ op: 'delete', nodePath: 'Spawn' });
    assert.deepEqual(
      [get(lone, 'deletedNodePath'), get(lone, 'deletedWithIt'), get(lone, 'connectionsRemoved')],
      ['Spawn', undefined, undefined],
    );
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/**
 * scene_node change_type makes a node another class as the editor's Change Type does: the root and
 * a child keep their unique_id, children, groups, script, connections and node values. A narrower
 * class answers what it could not keep, and a script, an instance or the same class is refused.
 */
export async function testANodeChangesItsType(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('change_type regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-change-type-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-change-type-rt-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Types"\n',
    'root.gd':
      'extends Node\n\n@export var aim: Node2D\n@export var seen: Node\n@export var crowd: Array[Node2D] = []\n' +
      '@export var chief: Boss\n\n\n' +
      'func _on_shown(_code: int) -> void:\n\tpass\n',
    'mover.gd': 'extends Node2D\n',
    'boss.gd': 'class_name Boss\nextends Node2D\n',
    'coin.tscn': '[gd_scene format=3]\n\n[node name="Coin" type="Area2D"]\n',
    'child.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://main.tscn" id="1_main"]\n\n' +
      '[node name="Child" instance=ExtResource("1_main")]\n',
    'main.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://root.gd" id="1_root"]\n' +
      '[ext_resource type="Script" path="res://mover.gd" id="2_mover"]\n' +
      '[ext_resource type="PackedScene" path="res://coin.tscn" id="3_coin"]\n' +
      '[ext_resource type="Script" path="res://boss.gd" id="4_boss"]\n\n' +
      '[node name="Main" type="Node" unique_id=111 node_paths=PackedStringArray("aim", "seen", "crowd", "chief")]\n' +
      'script = ExtResource("1_root")\n' +
      'aim = NodePath("Body")\nseen = NodePath("Body")\ncrowd = [NodePath("Body")]\nchief = NodePath("Chief")\n\n' +
      '[node name="Body" type="Node2D" parent="." unique_id=222 groups=["solid"]]\nposition = Vector2(4, 5)\n' +
      'metadata/hp = 3\n\n' +
      '[node name="Leg" type="Node2D" parent="Body" unique_id=333]\n\n' +
      '[node name="Main" type="Node2D" parent="Body/Leg" unique_id=666]\n\n' +
      '[node name="Mover" type="Node2D" parent="." unique_id=444]\nscript = ExtResource("2_mover")\n\n' +
      '[node name="Coin" parent="." unique_id=555 instance=ExtResource("3_coin")]\n\n' +
      '[node name="Chief" type="Node2D" parent="." unique_id=777]\nscript = ExtResource("4_boss")\n\n' +
      '[connection signal="visibility_changed" from="Body" to="." method="_on_shown" binds= [3]]\n' +
      '[connection signal="tree_entered" from="." to="Body" method="set_process" binds= [false]]\n' +
      '[connection signal="ready" from="." to="Body" method="queue_redraw"]\n' +
      '[connection signal="tree_exiting" from="Body" to="Body" method="queue_redraw"]\n' +
      '[connection signal="tree_exited" from="Body" to="Body" method="set_physics_process" binds= [true]]\n',
  };
  for (const [path, content] of Object.entries(files)) {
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
  const call = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      {
        name: 'scene_node',
        arguments: { projectPath: project, scenePath: 'main.tscn', op: 'change_type', ...args },
      },
      240_000,
    );
  const changed = async (args: Record<string, unknown>): Promise<unknown> => {
    const answer = await call(args);
    assert.notEqual(get(answer, 'result', 'isError'), true, textOf(answer) ?? JSON.stringify(answer));
    return parseTextContent(answer);
  };
  const refusal = async (args: Record<string, unknown>): Promise<string> => textOf(await call(args)) ?? '';
  const scene = (): string => readFileSync(join(project, 'main.tscn'), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('change-type');

    const rooted = await changed({ nodePath: '.', nodeType: 'Node2D' });
    assert.deepEqual(
      [get(rooted, 'nodePath'), get(rooted, 'nodeType'), get(rooted, 'wasType'), get(rooted, 'dropped')],
      ['.', 'Node2D', 'Node', undefined],
      JSON.stringify(rooted),
    );
    let file = scene();
    assert.match(
      file,
      /^\[node name="Main" type="Node2D" unique_id=111 node_paths=PackedStringArray\("aim", "seen", "crowd", "chief"\)\]\nscript = ExtResource\(/m,
      file,
    );
    assert.match(file, /^aim = NodePath\("Body"\)$/m, file);
    assert.match(file, /^crowd = \[NodePath\("Body"\)\]$/m, file);
    assert.match(file, /^\[node name="Leg" type="Node2D" parent="Body" unique_id=333\]$/m, file);
    assert.match(
      file,
      /^\[node name="Main" type="Node2D" parent="Body\/Leg" unique_id=666\]$/m,
      `a node named and typed as the root keeps its own id: ${file}`,
    );
    const connections = (): string[] => scene().match(/^\[connection .*$/gm) ?? [];
    const filed = [
      '[connection signal="visibility_changed" from="Body" to="." method="_on_shown" binds= [3]]',
      '[connection signal="tree_entered" from="." to="Body" method="set_process" binds= [false]]',
      '[connection signal="ready" from="." to="Body" method="queue_redraw"]',
      '[connection signal="tree_exiting" from="Body" to="Body" method="queue_redraw"]',
      '[connection signal="tree_exited" from="Body" to="Body" method="set_physics_process" binds= [true]]',
    ];
    assert.deepEqual(
      connections().toSorted(),
      filed.toSorted(),
      'the root keeps the connections from and to it',
    );

    const drawn = await changed({ nodePath: 'Body', nodeType: 'Sprite2D' });
    assert.equal(get(drawn, 'connectionsRemoved'), undefined, JSON.stringify(drawn));
    assert.deepEqual(
      connections().toSorted(),
      filed.toSorted(),
      'a node keeps its connections from, to and to itself, with their binds',
    );
    file = scene();
    assert.match(
      file,
      /^\[node name="Body" type="Sprite2D" parent="\." unique_id=222 groups=\["solid"\]\]\nposition = Vector2\(4, 5\)\nmetadata\/hp = 3$/m,
      `the node keeps its id, groups and values: ${file}`,
    );
    assert.match(file, /^\[node name="Leg" type="Node2D" parent="Body" unique_id=333\]$/m, file);
    assert.match(
      file,
      /^aim = NodePath\("Body"\)\nseen = NodePath\("Body"\)\ncrowd = \[NodePath\("Body"\)\]$/m,
      file,
    );

    const plain = await changed({ nodePath: 'Body', nodeType: 'Node' });
    assert.deepEqual(
      [get(plain, 'dropped'), get(plain, 'cleared')],
      [
        ['position'],
        [
          { nodePath: '.', property: 'aim' },
          { nodePath: '.', property: 'crowd' },
        ],
      ],
      JSON.stringify(plain),
    );
    assert.deepEqual(
      asArray(get(plain, 'connectionsRemoved'))
        .map((one) =>
          ['sourceNodePath', 'signalName', 'targetNodePath', 'methodName']
            .map((key) => String(get(one, key)))
            .join(' '),
        )
        .toSorted(),
      [
        '. ready Body queue_redraw',
        'Body tree_exiting Body queue_redraw',
        'Body visibility_changed . _on_shown',
      ],
      `a Node has neither the signal nor the method: ${JSON.stringify(plain)}`,
    );
    assert.deepEqual(connections().toSorted(), [filed[1], filed[4]], 'those a Node can hold are kept');
    file = scene();
    assert.match(
      file,
      /^\[node name="Body" type="Node" parent="\." unique_id=222 groups=\["solid"\]\]$/m,
      file,
    );
    assert.match(file, /^seen = NodePath\("Body"\)$/m, `an untyped node value keeps the node: ${file}`);
    assert.equal(
      get(plain, 'engine_messages'),
      undefined,
      `nothing set raised an error: ${JSON.stringify(plain)}`,
    );
    assert.match(file, /^metadata\/hp = 3$/m, `metadata goes with any node: ${file}`);
    assert.doesNotMatch(file, /^aim = |^crowd = \[NodePath|^position = Vector2\(4, 5\)/m, file);

    const boss = await changed({ nodePath: 'Body/Leg', nodeType: 'Boss' });
    assert.deepEqual(
      [get(boss, 'nodeType'), get(boss, 'scriptClass'), get(boss, 'engine_messages')],
      ['Node2D', 'Boss', undefined],
      `a class_name type raises no engine error: ${JSON.stringify(boss)}`,
    );
    assert.match(
      scene(),
      /^\[node name="Leg" type="Node2D" parent="Body" unique_id=333\]\nscript = ExtResource\(/m,
    );

    const chief = await changed({ nodePath: 'Chief', nodeType: 'Sprite2D' });
    assert.equal(
      get(chief, 'cleared'),
      undefined,
      `a Boss-typed value still holds it: ${JSON.stringify(chief)}`,
    );
    file = scene();
    assert.match(file, /^chief = NodePath\("Chief"\)$/m, file);
    assert.match(
      file,
      /^\[node name="Chief" type="Sprite2D" parent="\." unique_id=777\]\nscript = ExtResource\(/m,
      file,
    );

    assert.match(
      await refusal({ nodePath: 'Mover', nodeType: 'Node' }),
      /^Mover has the script res:\/\/mover\.gd, which extends Node2D\. A Node does not inherit Node2D\. Change the script's extends line to a class Node inherits, or clear the script with .*\. Then change the type\.$/,
    );
    assert.match(
      await refusal({ nodePath: 'Coin', nodeType: 'Node2D' }),
      /^Coin is an instance of res:\/\/coin\.tscn, whose root gives its type\./,
    );
    assert.match(await refusal({ nodePath: 'Body', nodeType: 'Node' }), /^Body is a Node already\./);
    assert.match(await refusal({ nodePath: 'Body/Leg', nodeType: 'Boss' }), /^Body\/Leg is a Boss already\./);
    assert.match(
      await refusal({ nodePath: 'Mover', nodeType: 'Boss' }),
      /^Mover has the script res:\/\/mover\.gd\. The class_name Boss brings its own\. Clear the script/,
    );
    assert.match(await refusal({ nodePath: 'Body', nodeType: 'Node2DD' }), /^nodeType must be a node class/);
    assert.match(
      await refusal({ scenePath: 'scenes/main.tscn', nodePath: 'Body', nodeType: 'Node2D' }),
      /^Scene not found: res:\/\/scenes\/main\.tscn\. The nearest \.tscn file is res:\/\/main\.tscn\./,
    );
    assert.match(
      await refusal({ scenePath: 'child.tscn', nodePath: '.', nodeType: 'Node3D' }),
      /^The root of res:\/\/child\.tscn takes its type from the scene it inherits\. Change the type there\.$/,
    );
    assert.match(
      await refusal({ scenePath: 'child.tscn', nodePath: 'Body', nodeType: 'Node2D' }),
      /^Body is made by res:\/\/main\.tscn, a scene res:\/\/child\.tscn inherits/,
    );

    // A Control holds arrays typed to NodePath, which a node held in an untyped value walks past.
    const panel = await changed({ nodePath: 'Body', nodeType: 'Control' });
    assert.deepEqual(
      [get(panel, 'nodeType'), get(panel, 'engine_messages')],
      ['Control', undefined],
      `nothing walked raised an error: ${JSON.stringify(panel)}`,
    );
    assert.match(scene(), /^seen = NodePath\("Body"\)$/m, 'the untyped value still holds it');
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
