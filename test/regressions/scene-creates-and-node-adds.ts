import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { asArray, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { busyScript, setsOf, withASceneProject } from '../support/regression/scene-projects.js';

const writeProjectFile =
  'config_version=5\n\n[application]\n\nconfig/name="Write"\n\n[autoload]\n\nScore="*res://score.gd"\n';

const scoreScript = 'extends Node\n\nvar total: int = 0\n';

const heroScript =
  'class_name Hero\nextends Node2D\n\n@export var speed: float = 100.0:\n\tset(value):\n\t\tspeed = value\n\t\tmodulate = Color(1, 1, value / 200.0)\n\n\n' +
  'func _init() -> void:\n\tname = "RenamedByInit"\n\tspeed = 120.0\n\n\nfunc _ready() -> void:\n\tScore.total += 1\n';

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

      const hero = await written('scene_create', {
        op: 'create',
        scenePath: 'hero.tscn',
        rootNodeType: 'Hero',
      });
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
      assert.equal(
        textOf(
          await call('scene_node', { op: 'add', scenePath: 'made.tscn', nodeName: 'Boss', nodeType: 'Node' }),
        ),
        'The root, Node2D, already has a child named Boss. Boss2 is free there.',
      );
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

      const tree = parseTextContent(
        await call('scene_tree', { scenePath: 'hero.tscn', includeProperties: true }),
      );
      assert.equal(get(tree, 'tree', 'name'), 'Hero', JSON.stringify(tree));
      assert.doesNotMatch(JSON.stringify(tree), /Identifier not found/, JSON.stringify(tree));
    },
  );
}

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
