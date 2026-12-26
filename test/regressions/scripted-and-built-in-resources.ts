import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asArray, asObject, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { setsOf, withASceneProject } from '../support/regression/scene-projects.js';
import { holderScene, statsReference, statsScript } from '../support/regression/stats-scenes.js';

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
      await written('scene_node', {
        op: 'set',
        scenePath: 'holder.tscn',
        nodePath: '.',
        properties: { stats: heldStats },
      });
      assert.deepEqual(
        sets('holder.tscn', '[sub_resource type="Resource"'),
        ['script = ExtResource', 'max_hp = 20', 'hp = 20', 'tags = PackedStringArray()'],
        'what a read gave of a scripted resource writes back as the resource it was',
      );
    },
  );
}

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
