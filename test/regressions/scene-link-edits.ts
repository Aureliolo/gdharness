import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../../src/headless.js';
import { asArray, get } from '../support/json.js';
import { parseTextContent } from '../support/json-rpc.js';
import {
  deskKin,
  followedOf,
  lampParent,
  linksLeft,
  renameTheTop,
  withLinksOut,
} from '../support/regression/scene-link-fixtures.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { LINKED_DESK, linkTo } from '../support/regression/scene-trees.js';
import { reservePort, ServerProcess } from '../support/server.js';

export async function testAnEditThroughAFileLinkKeepsTheLinkAndFollowsBothPaths(): Promise<void> {
  await editThroughAFileLink('edit through a file link', false);
}

export async function testAFileLinkSpeltByTheRealFolderKeepsItsLinkThroughAJunction(): Promise<void> {
  await editThroughAFileLink('file link through a junction', true);
}

async function editThroughAFileLink(label: string, through: boolean): Promise<void> {
  await withLinksOut(
    label,
    {
      files: { 'room.tscn': deskKin('Room', 'res://copy.tscn'), 'room2.tscn': deskKin('Room2') },
      through,
    },
    (real) => linkTo(join(real, 'desk.tscn'), join(real, 'copy.tscn'), 'file'),
    async (at) => {
      const copy = join(at.real, 'copy.tscn');
      const renamed = await at.call('scene_node', {
        op: 'set',
        scenePath: 'copy.tscn',
        nodePath: 'Top',
        properties: { name: 'Surface' },
      });
      assert.ok(readlinkSync(copy).length > 0, `copy.tscn is no link any more: ${JSON.stringify(renamed)}`);
      assert.ok(at.fileOf('desk.tscn').includes('[node name="Surface"'), at.fileOf('desk.tscn'));
      assert.deepEqual(followedOf(renamed), ['res://room.tscn', 'res://room2.tscn'], JSON.stringify(renamed));
      assert.equal(get(renamed, 'notFollowed'), undefined, JSON.stringify(renamed));
      for (const file of ['room.tscn', 'room2.tscn']) {
        assert.equal(lampParent(at.fileOf(file)), 'Desk/Surface', `${file}: ${at.fileOf(file)}`);
      }
    },
  );
}

export async function testASaveThroughAFileLinkToAnotherNameKeepsTheLink(): Promise<void> {
  const room = LINKED_DESK.replace('[gd_scene format=3]', '[gd_scene format=3 uid="uid://droomhw2x"]');
  await withLinksOut(
    'save through a file link to another name',
    { files: { 'room.txt': room } },
    (real) => linkTo(join(real, 'room.txt'), join(real, 'room.tscn'), 'file'),
    async (at) => {
      const before = readdirSync(at.real).toSorted();
      const said = await at.say('scene_node', {
        op: 'set',
        scenePath: 'room.tscn',
        nodePath: 'Top',
        properties: { name: 'Surface' },
      });
      assert.ok(readlinkSync(join(at.real, 'room.tscn')).length > 0, said);
      const saved = at.fileOf('room.txt');
      assert.ok(saved.includes('[node name="Surface"'), `${said}\n${saved}`);
      assert.ok(saved.startsWith('[gd_scene format=3 uid="uid://droomhw2x"]'), saved);
      assert.deepEqual(readdirSync(at.real).toSorted(), before);
    },
  );
}

export async function testAProjectReachedThroughAJunctionNamesItsLinkOut(): Promise<void> {
  const kin = deskKin('Kin');
  await withLinksOut(
    'project through a junction',
    { files: { 'room.tscn': deskKin('Room') }, outside: { 'kin.tscn': kin }, through: true },
    (real, outside) => linkTo(outside, join(real, 'shared')),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(linksLeft(renamed), ['res://shared/'], JSON.stringify(renamed));
      assert.deepEqual(get(renamed, 'followed'), ['res://room.tscn'], JSON.stringify(renamed));
      assert.equal(readFileSync(join(at.outside, 'kin.tscn'), 'utf8'), kin);
    },
  );
}

export async function testASceneReachedByTwoPathsThroughALinkBackInIsFollowedOnce(): Promise<void> {
  await withLinksOut(
    'scene reached by two paths',
    { files: { 'real/room.tscn': deskKin('Room') } },
    (real, outside) =>
      linkTo(outside, join(real, 'shared')) && linkTo(join(real, 'real'), join(outside, 'back')),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(get(renamed, 'followed'), ['res://real/room.tscn'], JSON.stringify(renamed));
      assert.ok(
        at.fileOf('real/room.tscn').includes('[node name="Lamp" parent="Desk/Surface"]'),
        at.fileOf('real/room.tscn'),
      );
      const deleted = await at.call('scene_node', {
        op: 'delete',
        scenePath: 'desk.tscn',
        nodePath: 'Surface',
      });
      assert.deepEqual(get(deleted, 'followed'), ['res://real/room.tscn'], JSON.stringify(deleted));
      assert.deepEqual(
        asArray(get(deleted, 'dropped')).map((row) => [get(row, 'scenePath'), get(row, 'entry')]),
        [['res://real/room.tscn', 'values']],
        JSON.stringify(deleted),
      );
    },
  );
}

export async function testAMoveIsFollowedThroughAnInheritedInstance(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('inherited instance follow regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-follow-inherited-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-follow-inherited-rt-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="FollowInherited"\n',
    'base.tscn':
      '[gd_scene format=3]\n\n[node name="Enemy" type="Node2D"]\n\n' +
      '[node name="Look" type="Sprite2D" parent="."]\n\n[node name="Hitbox" type="Node2D" parent="."]\n\n' +
      '[node name="Arm" type="Node2D" parent="."]\n\n[node name="Hand" type="Node2D" parent="Arm"]\n',
    'goblin.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://base.tscn" id="1_base"]\n\n' +
      '[node name="Goblin" instance=ExtResource("1_base")]\n\n' +
      '[node name="Look" parent="." index="0"]\nmodulate = Color(0.4, 1, 0.4, 1)\n',
    'level.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://goblin.tscn" id="1_gob"]\n\n' +
      '[node name="Level" type="Node2D"]\n\n' +
      '[node name="Second" parent="." instance=ExtResource("1_gob")]\n\n' +
      '[node name="Look" parent="Second" index="0"]\nmodulate = Color(1, 0, 0, 1)\n\n' +
      '[node name="Hitbox" parent="Second" index="1"]\nposition = Vector2(3, 0)\n\n' +
      '[node name="Hand" parent="Second/Arm"]\nposition = Vector2(7, 0)\n\n' +
      '[editable path="Second"]\n',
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
  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
    parseTextContent(
      await server.request('tools/call', { name, arguments: { projectPath: project, ...args } }, 240_000),
    );
  const level = (): string => readFileSync(join(project, 'level.tscn'), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('follow-inherited-engine');

    const renamed = await call('scene_node', {
      op: 'set',
      scenePath: 'base.tscn',
      nodePath: 'Look',
      properties: { name: 'Body' },
    });
    assert.deepEqual(
      asArray(get(renamed, 'followed')).map(String).toSorted(),
      ['res://goblin.tscn', 'res://level.tscn'],
      JSON.stringify(renamed),
    );
    assert.ok(level().includes('[node name="Body" parent="Second" index="0"]'), level());
    const red = get(
      await call('scene_node', { op: 'get', scenePath: 'level.tscn', nodePath: 'Second/Body' }),
      'properties',
      'modulate',
    );
    assert.deepEqual([get(red, 'r'), get(red, 'g'), get(red, 'b')], [1, 0, 0], JSON.stringify(red));

    const deleted = await call('scene_node', { op: 'delete', scenePath: 'base.tscn', nodePath: 'Hitbox' });
    assert.deepEqual(
      asArray(get(deleted, 'dropped')).filter((entry) => get(entry, 'scenePath') === 'res://level.tscn'),
      [{ scenePath: 'res://level.tscn', nodePath: 'Second/Hitbox', entry: 'values' }],
      JSON.stringify(deleted),
    );
    assert.ok(!level().includes('Hitbox'), level());
    assert.ok(level().includes('[node name="Body" parent="Second" index="0"]'), level());

    const saved = await call('scene_node', {
      op: 'save_branch',
      scenePath: 'base.tscn',
      nodePath: 'Arm',
      newScenePath: 'arm',
    });
    assert.ok(asArray(get(saved, 'followed')).includes('res://level.tscn'), JSON.stringify(saved));
    assert.ok(level().includes('[editable path="Second/Arm"]'), level());
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
