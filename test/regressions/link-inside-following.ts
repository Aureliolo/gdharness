import assert from 'node:assert/strict';
import { join } from 'node:path';
import { asArray, get } from '../support/json.js';
import {
  deskHeir,
  deskKin,
  followedOf,
  lampParent,
  renameTheTop,
  withLinksOut,
} from '../support/regression/scene-link-fixtures.js';
import { LINKED_DESK, linkTo } from '../support/regression/scene-trees.js';

export async function testASceneReachedByALinkInsideTheProjectIsFollowed(): Promise<void> {
  await withLinksOut(
    'link inside',
    {
      files: {
        'real/in.tscn': deskKin('In'),
        'ignored/.gdignore': '',
        'ignored/deep/far.tscn': deskKin('Far'),
      },
    },
    (real) =>
      linkTo(join(real, 'real'), join(real, 'inner')) &&
      linkTo(join(real, 'ignored', 'deep'), join(real, 'hidden')),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.equal(get(renamed, 'notFollowed'), undefined, JSON.stringify(renamed));
      assert.ok(asArray(get(renamed, 'followed')).includes('res://hidden/far.tscn'), JSON.stringify(renamed));
      for (const file of ['real/in.tscn', 'ignored/deep/far.tscn']) {
        assert.ok(
          at.fileOf(file).includes('[node name="Lamp" parent="Desk/Surface"]'),
          `${file}: ${at.fileOf(file)}`,
        );
      }
    },
  );
}

function followedAndNot(answer: unknown): string[] {
  const followed = new Set(followedOf(answer));
  return asArray(get(answer, 'notFollowed') ?? [])
    .map((row) => String(get(row, 'scenePath')))
    .filter((path) => followed.has(path));
}

export async function testAnHeirNamedByEitherPathOfALinkInsideIsFollowed(): Promise<void> {
  await withLinksOut(
    'heir by either path',
    {
      files: {
        'real/mid.tscn': deskHeir('Mid'),
        'room.tscn': deskKin('Room', 'res://inner/mid.tscn'),
        'room2.tscn': deskKin('Room2', 'res://real/mid.tscn'),
      },
    },
    (real) => linkTo(join(real, 'real'), join(real, 'inner')),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(followedOf(renamed), ['res://room.tscn', 'res://room2.tscn'], JSON.stringify(renamed));
      assert.equal(get(renamed, 'notFollowed'), undefined, JSON.stringify(renamed));
      for (const file of ['room.tscn', 'room2.tscn']) {
        assert.equal(lampParent(at.fileOf(file)), 'Desk/Surface', `${file}: ${at.fileOf(file)}`);
      }
    },
  );
}

export async function testAnEditAskedByEitherPathOfALinkInsideFollowsBoth(): Promise<void> {
  await withLinksOut(
    'edit by either path',
    {
      files: {
        'real/desk.tscn': LINKED_DESK,
        'room.tscn': deskKin('Room', 'res://real/desk.tscn'),
        'room2.tscn': deskKin('Room2', 'res://inner/desk.tscn'),
      },
    },
    (real) => linkTo(join(real, 'real'), join(real, 'inner')),
    async (at) => {
      for (const [scenePath, from, to] of [
        ['inner/desk.tscn', 'Top', 'Surface'],
        ['real/desk.tscn', 'Surface', 'Top'],
      ] as const) {
        const renamed = await at.call('scene_node', {
          op: 'set',
          scenePath,
          nodePath: from,
          properties: { name: to },
        });
        const said = `${scenePath}: ${JSON.stringify(renamed)}`;
        assert.deepEqual(followedOf(renamed), ['res://room.tscn', 'res://room2.tscn'], said);
        assert.equal(get(renamed, 'notFollowed'), undefined, said);
        for (const file of ['room.tscn', 'room2.tscn']) {
          assert.equal(lampParent(at.fileOf(file)), `Desk/${to}`, `${said}\n${file}: ${at.fileOf(file)}`);
        }
      }
    },
  );
}

export async function testASceneWithNoTieToTheEditGetsNoRow(): Promise<void> {
  const hall =
    '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://inner/lamp.tscn" id="1_lamp"]\n\n' +
    '[node name="Hall" type="Node3D"]\n\n[node name="Lamp" parent="." instance=ExtResource("1_lamp")]\n';
  await withLinksOut(
    'no tie to the edit',
    {
      files: {
        'room.tscn': deskKin('Room'),
        'hall.tscn': hall,
        'real/lamp.tscn': '[gd_scene format=3]\n\n[node name="Lamp" type="Node3D"]\n',
      },
    },
    (real) => linkTo(join(real, 'real'), join(real, 'inner')),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(followedOf(renamed), ['res://room.tscn'], JSON.stringify(renamed));
      assert.equal(get(renamed, 'notFollowed'), undefined, JSON.stringify(renamed));
      assert.equal(at.fileOf('hall.tscn'), hall);
    },
  );
}

export async function testEachSceneIsFollowedOnceUnderOnePath(): Promise<void> {
  await withLinksOut(
    'followed once',
    { files: { 'real/room.tscn': deskKin('Room') } },
    (real) => linkTo(join(real, 'real'), join(real, 'inner')),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(get(renamed, 'followed'), ['res://real/room.tscn'], JSON.stringify(renamed));
      assert.deepEqual(followedAndNot(renamed), [], JSON.stringify(renamed));
      const deleted = await at.call('scene_node', {
        op: 'delete',
        scenePath: 'desk.tscn',
        nodePath: 'Surface',
      });
      assert.deepEqual(get(deleted, 'followed'), ['res://real/room.tscn'], JSON.stringify(deleted));
      assert.deepEqual(followedAndNot(deleted), [], JSON.stringify(deleted));
      assert.deepEqual(
        asArray(get(deleted, 'dropped')).map((row) => get(row, 'scenePath')),
        ['res://real/room.tscn'],
        JSON.stringify(deleted),
      );
    },
  );
}

export async function testAMoveAndADeleteAskedThroughALinkInsideAreFollowed(): Promise<void> {
  await withLinksOut(
    'move and delete through a link',
    { files: { 'real/desk.tscn': LINKED_DESK, 'room.tscn': deskKin('Room', 'res://real/desk.tscn') } },
    (real) => linkTo(join(real, 'real'), join(real, 'inner')),
    async (at) => {
      const moved = await at.call('scene_node', {
        op: 'reparent',
        scenePath: 'inner/desk.tscn',
        nodePath: 'Top/Lamp',
        newParentPath: 'Leg',
      });
      assert.deepEqual(followedOf(moved), ['res://room.tscn'], JSON.stringify(moved));
      assert.equal(lampParent(at.fileOf('room.tscn')), 'Desk/Leg', at.fileOf('room.tscn'));
      const deleted = await at.call('scene_node', {
        op: 'delete',
        scenePath: 'inner/desk.tscn',
        nodePath: 'Leg',
      });
      assert.deepEqual(followedOf(deleted), ['res://room.tscn'], JSON.stringify(deleted));
      assert.deepEqual(
        asArray(get(deleted, 'dropped')).map((row) => [get(row, 'scenePath'), get(row, 'nodePath')]),
        [['res://room.tscn', 'Desk/Leg/Lamp']],
        JSON.stringify(deleted),
      );
      assert.equal(lampParent(at.fileOf('room.tscn')), undefined, at.fileOf('room.tscn'));
    },
  );
}
