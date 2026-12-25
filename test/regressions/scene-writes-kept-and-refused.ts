import assert from 'node:assert/strict';
import { cpSync, existsSync, linkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { alive } from '../../src/alive.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { get, text } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { setsOf, withASceneProject } from '../support/regression/scene-projects.js';
import { holderScene, statsReference, statsScript } from '../support/regression/stats-scenes.js';
import { delay } from '../support/regression/waiting.js';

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

export async function testAScriptThatDoesNotCompileRefusesAWriteWithNoEditor(): Promise<void> {
  await withASceneProject(
    'write beside a broken script',
    {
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

export async function testAnEditorNotYetReachedHoldsAWriteWithNoEditor(): Promise<void> {
  await withASceneProject(
    'write held by an editor',
    { 'main.tscn': mainWithAPlainNode },
    async ({ call, written, fileOf, project }) => {
      const sets = setsOf(fileOf);
      let standIn: ChildProcess | null = null;
      try {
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
