import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { linksOut } from '../../src/project-scan.js';
import { asArray, get } from '../support/json.js';
import {
  deskKin,
  followedOf,
  LINK_OUT_LEFT,
  lampParent,
  linksLeft,
  renameTheTop,
  withLinksOut,
} from '../support/regression/scene-link-fixtures.js';
import { LINKED_DESK, linkTo } from '../support/regression/scene-trees.js';

export async function testASceneBehindALinkOutIsNotFollowed(): Promise<void> {
  const kin = deskKin('Kin');
  await withLinksOut(
    'link-out follow',
    { files: { 'room.tscn': deskKin('Room') }, outside: { 'kin.tscn': kin } },
    (real, outside) => linkTo(outside, join(real, 'shared')),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(
        get(renamed, 'notFollowed'),
        [{ scenePath: 'res://shared/', reason: LINK_OUT_LEFT }],
        JSON.stringify(renamed),
      );
      assert.deepEqual(get(renamed, 'followed'), ['res://room.tscn'], JSON.stringify(renamed));
      assert.ok(
        at.fileOf('room.tscn').includes('[node name="Lamp" parent="Desk/Surface"]'),
        at.fileOf('room.tscn'),
      );
      assert.equal(
        readFileSync(join(at.outside, 'kin.tscn'), 'utf8'),
        kin,
        'the scene outside is left as it was',
      );
    },
  );
}

export async function testEachCommandThatFollowsANodeNamesALinkOut(): Promise<void> {
  const kin = deskKin('Kin');
  await withLinksOut(
    'link-out commands',
    { files: { 'room.tscn': deskKin('Room') }, outside: { 'kin.tscn': kin } },
    (real, outside) => linkTo(outside, join(real, 'shared')),
    async (at) => {
      const answers: [string, unknown][] = [
        ['set', await renameTheTop(at)],
        [
          'reparent',
          await at.call('scene_node', {
            op: 'reparent',
            scenePath: 'desk.tscn',
            nodePath: 'Surface/Lamp',
            newParentPath: 'Leg',
          }),
        ],
        [
          'save_branch',
          await at.call('scene_node', {
            op: 'save_branch',
            scenePath: 'desk.tscn',
            nodePath: 'Leg',
            newScenePath: 'leg',
          }),
        ],
        ['delete', await at.call('scene_node', { op: 'delete', scenePath: 'desk.tscn', nodePath: 'Leg' })],
      ];
      for (const [op, answer] of answers) {
        assert.deepEqual(
          [linksLeft(answer), get(answer, 'followed')],
          [['res://shared/'], ['res://room.tscn']],
          `${op}: ${JSON.stringify(answer)}`,
        );
      }
      assert.equal(
        readFileSync(join(at.outside, 'kin.tscn'), 'utf8'),
        kin,
        'the scene outside is left as it was',
      );
    },
  );
}

export async function testASecondLinkToTheSameFolderOutIsNamedToo(): Promise<void> {
  const kin = deskKin('Kin');
  await withLinksOut(
    'second link out',
    { files: { 'room.tscn': deskKin('Room') }, outside: { 'kin.tscn': kin } },
    (real, outside) => linkTo(outside, join(real, 'shared')) && linkTo(outside, join(real, 'Shared2')),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(linksLeft(renamed), ['res://Shared2/', 'res://shared/'], JSON.stringify(renamed));
      assert.deepEqual(get(renamed, 'followed'), ['res://room.tscn'], JSON.stringify(renamed));
      assert.equal(readFileSync(join(at.outside, 'kin.tscn'), 'utf8'), kin);
    },
  );
}

export async function testAFileLinkOutIsNotFollowed(): Promise<void> {
  const kin = deskKin('Kin');
  await withLinksOut(
    'file link out',
    { files: { 'room.tscn': deskKin('Room') }, outside: { 'kin.tscn': kin } },
    (real, outside) => linkTo(join(outside, 'kin.tscn'), join(real, 'kin_link.tscn'), 'file'),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(
        get(renamed, 'notFollowed'),
        [{ scenePath: 'res://kin_link.tscn', reason: LINK_OUT_LEFT }],
        JSON.stringify(renamed),
      );
      assert.deepEqual(get(renamed, 'followed'), ['res://room.tscn'], JSON.stringify(renamed));
      assert.equal(readFileSync(join(at.outside, 'kin.tscn'), 'utf8'), kin);
    },
  );
}

export async function testALinkOutInsideAWalkedFolderIsNamed(): Promise<void> {
  const kin = deskKin('Kin');
  await withLinksOut(
    'nested link out',
    { files: { 'levels/room.tscn': deskKin('Room') }, outside: { 'kin.tscn': kin } },
    (real, outside) => linkTo(outside, join(real, 'levels', 'shared')),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(linksLeft(renamed), ['res://levels/shared/'], JSON.stringify(renamed));
      assert.deepEqual(get(renamed, 'followed'), ['res://levels/room.tscn'], JSON.stringify(renamed));
      assert.equal(readFileSync(join(at.outside, 'kin.tscn'), 'utf8'), kin);
    },
  );
}

export async function testRelativePathsBehindALinkOutAreLeft(): Promise<void> {
  const outside = {
    'kin.tscn': deskKin('Kin', '../desk.tscn'),
    'sub/deep.tscn': deskKin('Deep', '../../desk.tscn'),
  };
  await withLinksOut(
    'relative link out',
    { files: { 'room.tscn': deskKin('Room') }, outside },
    (real, out) => linkTo(out, join(real, 'shared')),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(linksLeft(renamed), ['res://shared/'], JSON.stringify(renamed));
      assert.deepEqual(get(renamed, 'followed'), ['res://room.tscn'], JSON.stringify(renamed));
      for (const [file, written] of Object.entries(outside)) {
        assert.equal(readFileSync(join(at.outside, file), 'utf8'), written, file);
      }
    },
  );
}

export async function testADanglingLinkOutLeavesTheFollowerWorking(): Promise<void> {
  await withLinksOut(
    'dangling link out',
    { files: { 'room.tscn': deskKin('Room') }, outside: { 'kin.tscn': deskKin('Kin') } },
    (real, outside) =>
      linkTo(join(outside, 'gone'), join(real, 'later')) && linkTo(outside, join(real, 'shared')),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(get(renamed, 'followed'), ['res://room.tscn'], JSON.stringify(renamed));
      assert.deepEqual(linksLeft(renamed), ['res://shared/'], JSON.stringify(renamed));
      assert.equal(get(renamed, 'engine_messages'), undefined, 'the walk opens no folder that is gone');
    },
  );
}

export async function testALinkOutInAnotherCaseLeavesTheFolderInside(): Promise<void> {
  await withLinksOut(
    'link out in another case',
    {
      files: { 'room.tscn': deskKin('Room'), 'shared/in.tscn': deskKin('In') },
      outside: { 'kin.tscn': deskKin('Kin') },
    },
    (real, outside) => linkTo(outside, join(real, 'Shared')),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(linksLeft(renamed), ['res://Shared/'], JSON.stringify(renamed));
      assert.deepEqual(
        asArray(get(renamed, 'followed')).map(String).toSorted(),
        ['res://room.tscn', 'res://shared/in.tscn'],
        JSON.stringify(renamed),
      );
    },
  );
}

export async function testALinkOutThatHoldsNoSceneIsNotNamed(): Promise<void> {
  const kin = deskKin('Kin');
  await withLinksOut(
    'link out to a text file',
    {
      files: { 'room.tscn': deskKin('Room'), 'alone.tscn': LINKED_DESK },
      outside: { 'kin.tscn': kin, 'notes.txt': 'notes' },
    },
    (real, outside) =>
      linkTo(join(outside, 'notes.txt'), join(real, 'notes_link.txt'), 'file') &&
      linkTo(join(outside, 'kin.tscn'), join(real, 'kin_link.tscn'), 'file'),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(linksLeft(renamed), ['res://kin_link.tscn'], JSON.stringify(renamed));
      assert.deepEqual(get(renamed, 'followed'), ['res://room.tscn'], JSON.stringify(renamed));
      const deleted = await at.call('scene_node', { op: 'delete', scenePath: 'alone.tscn', nodePath: 'Leg' });
      assert.equal(get(deleted, 'deletedNodePath'), 'Leg', JSON.stringify(deleted));
      assert.deepEqual(linksLeft(deleted), ['res://kin_link.tscn'], JSON.stringify(deleted));
    },
  );
}

export async function testARingOfJunctionsDoesNotHangTheFollower(): Promise<void> {
  await withLinksOut(
    'junction ring',
    { files: { 'room.tscn': deskKin('Room'), 'loop/keep.txt': '' } },
    (real) =>
      linkTo(join(real, 'ring2'), join(real, 'ring1')) &&
      linkTo(join(real, 'ring1'), join(real, 'ring2')) &&
      linkTo(join(real, 'loop'), join(real, 'loop', 'up')),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(get(renamed, 'followed'), ['res://room.tscn'], JSON.stringify(renamed));
      assert.deepEqual(linksLeft(renamed), linksOut(at.project).toSorted(), JSON.stringify(renamed));
    },
  );
}

export async function testASceneOnlyALinkOutReachesIsLeftAndSaidSo(): Promise<void> {
  const kin = deskKin('Kin');
  await withLinksOut(
    'only through a link out',
    { files: { 'hide/.gdignore': '', 'hide/deep/kin.tscn': kin } },
    (real, outside) =>
      linkTo(outside, join(real, 'shared')) && linkTo(join(real, 'hide', 'deep'), join(outside, 'back')),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.equal(get(renamed, 'followed'), undefined, JSON.stringify(renamed));
      assert.deepEqual(
        get(renamed, 'notFollowed'),
        [{ scenePath: 'res://shared/', reason: LINK_OUT_LEFT }],
        JSON.stringify(renamed),
      );
      assert.equal(at.fileOf('hide/deep/kin.tscn'), kin, 'the scene only the link reaches is left');
    },
  );
}

export async function testALinkOutBackToTheProjectFollowsTheSameScenes(): Promise<void> {
  await withLinksOut(
    'link out back to the project',
    {
      files: {
        'room.tscn': deskKin('Room'),
        'room2.tscn': deskKin('Room2', 'res://shared/back/desk.tscn'),
      },
    },
    (real, outside) => linkTo(outside, join(real, 'shared')) && linkTo(real, join(outside, 'back')),
    async (at) => {
      for (const [scenePath, from, to] of [
        ['shared/back/desk.tscn', 'Top', 'Surface'],
        ['desk.tscn', 'Surface', 'Top'],
      ] as const) {
        const renamed = await at.call('scene_node', {
          op: 'set',
          scenePath,
          nodePath: from,
          properties: { name: to },
        });
        const said = `${scenePath}: ${JSON.stringify(renamed)}`;
        assert.deepEqual(followedOf(renamed), ['res://room.tscn', 'res://room2.tscn'], said);
        assert.deepEqual(
          get(renamed, 'notFollowed'),
          [{ scenePath: 'res://shared/', reason: LINK_OUT_LEFT }],
          said,
        );
        assert.ok(at.fileOf('desk.tscn').includes(`[node name="${to}"`), at.fileOf('desk.tscn'));
        for (const file of ['room.tscn', 'room2.tscn']) {
          assert.equal(lampParent(at.fileOf(file)), `Desk/${to}`, `${said}\n${file}: ${at.fileOf(file)}`);
        }
      }
    },
  );
}

export async function testAFileLinkOutIsNotRead(): Promise<void> {
  const kin = deskKin('Kin').replace(
    '[node name="Kin"',
    '[ext_resource type="PackedScene" path="res://inner/lamp.tscn" id="2_lamp"]\n\n[node name="Kin"',
  );
  await withLinksOut(
    'file link out unread',
    {
      files: {
        'room.tscn': deskKin('Room'),
        'real/lamp.tscn': '[gd_scene format=3]\n\n[node name="Lamp" type="Node3D"]\n',
      },
      outside: { 'kin.tscn': kin },
    },
    (real, outside) =>
      linkTo(join(real, 'real'), join(real, 'inner')) &&
      linkTo(join(outside, 'kin.tscn'), join(real, 'out.tscn'), 'file'),
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(
        get(renamed, 'notFollowed'),
        [{ scenePath: 'res://out.tscn', reason: LINK_OUT_LEFT }],
        JSON.stringify(renamed),
      );
      assert.deepEqual(followedOf(renamed), ['res://room.tscn'], JSON.stringify(renamed));
      assert.equal(readFileSync(join(at.outside, 'kin.tscn'), 'utf8'), kin);
    },
  );
}
