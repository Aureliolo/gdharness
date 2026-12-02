import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { runImport } from '../../src/headless.js';
import { linksOut } from '../../src/project-scan.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import {
  deskKin,
  followedOf,
  LINK_OUT_LEFT,
  type LinkedProject,
  lampParent,
  linksLeft,
  renameTheTop,
  withLinksOut,
} from '../support/regression/scene-link-fixtures.js';
import { resolveGodotPath, withAKinProject } from '../support/regression/scene-projects.js';
import { LINKED_DESK, linkTo, writeTree } from '../support/regression/scene-trees.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * An inherited scene finds its base as the engine does with no editor: by the uid the import kept,
 * when a copy carries the same one, and a value entry by the unique_id of a node renamed in the
 * scene it comes from.
 */
export async function testAnInheritedSceneFindsItsBaseAsTheEngineDoes(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('inherited scene base without an editor regression skipped (Godot not found)');
    return;
  }
  await withAKinProject(godotPath, {}, async ({ project, files, call, written, fileOf }) => {
    // A scene copied whole carries the uid of the one it was copied from, so one of the two names a
    // uid the loader resolves to the other, whichever the import kept.
    writeFileSync(
      join(project, 'parts', 'crate_copy.tscn'),
      `${files['parts/crate.tscn']}\n[node name="Lid" type="Sprite2D" parent="."]\n`,
    );
    const reimported = await runImport(godotPath, project);
    assert.ok(reimported.ok, `the import after the copy failed: ${JSON.stringify(reimported)}`);
    for (const [base, children] of [
      ['parts/crate.tscn', ['Look', 'Hit', 'Bolt', 'Mark']],
      ['parts/crate_copy.tscn', ['Look', 'Hit', 'Bolt', 'Mark', 'Lid']],
    ] as const) {
      const scenePath = `from_${base.slice(6)}`;
      const from = await written('scene_create', { op: 'create', inherits: base, scenePath });
      assert.equal(get(from, 'inherits'), `res://${base}`, JSON.stringify(from));
      const copied = get(parseTextContent(await call('scene_tree', { scenePath })), 'tree');
      assert.deepEqual(
        asArray(get(copied, 'children')).map((child) => get(child, 'name')),
        children,
        `${scenePath} inherits ${base}: ${fileOf(scenePath)}`,
      );
    }

    // The engine finds a value entry whose node carries a new name in the scene it comes from by its
    // unique_id, and so must a read of the file.
    const renamed = await written('scene_node', {
      op: 'set',
      scenePath: 'parts/plank.tscn',
      nodePath: 'Grain',
      properties: { name: 'Knot' },
    });
    assert.equal(
      get(renamed, 'notStored'),
      undefined,
      `a name is no stored value: ${JSON.stringify(renamed)}`,
    );
    assert.match(fileOf('parts/plank.tscn'), /\[node name="Knot" type="Sprite2D" parent="\." unique_id=12\]/);
    const wide = get(
      parseTextContent(
        await call('scene_tree', {
          scenePath: 'wide_plank.tscn',
          includeProperties: true,
          includeDefaults: true,
        }),
      ),
      'tree',
    );
    const knot = asArray(get(wide, 'children'));
    assert.deepEqual(
      knot.map((child) => [get(child, 'name'), get(get(get(child, 'properties'), 'scale'), 'x')]),
      [
        ['Peg', 1],
        ['Knot', 2],
      ],
      `the renamed node keeps the scale wide_plank.tscn gives it: ${JSON.stringify(wide)}`,
    );
    assert.deepEqual(
      [get(wide, 'inherits'), knot.map((child) => get(child, 'inheritedFrom'))],
      ['res://parts/plank.tscn', ['res://parts/plank.tscn', 'res://parts/plank.tscn']],
      `an inherited scene's tree says what it inherits and where its nodes come from: ${JSON.stringify(wide)}`,
    );
  });
}

/**
 * A node renamed or moved in a scene, with no editor, is followed into the scenes that name it by
 * path. Godot finds a moved node's values by its unique_id, but editable children only by path, so
 * room.tscn saved after the rename would drop the light it keeps inside DeskB's lamp. unrelated.tscn
 * has the same shape of paths through a Top of its own and instances nothing that moved.
 */
export async function testAMovedNodeIsFollowedIntoTheScenesNamingIt(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('followed move regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-follow-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-follow-rt-'));
  const lamp = '[ext_resource type="PackedScene" path="res://lamp.tscn" id="1_lamp"]';
  const desk = '[ext_resource type="PackedScene" path="res://desk.tscn" id="1_desk"]';
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Follow"\n',
    'lamp.tscn':
      '[gd_scene format=3]\n\n[node name="Lamp" type="Node3D"]\n\n[node name="Bulb" type="OmniLight3D" parent="."]\n',
    'desk.tscn':
      `[gd_scene format=3]\n\n${lamp}\n\n[node name="Desk" type="Node3D"]\n\n` +
      '[node name="Top" type="Node3D" parent="."]\n\n[node name="Leg" type="Node3D" parent="."]\n\n' +
      '[node name="DeskLamp" parent="Top" instance=ExtResource("1_lamp")]\n',
    'room.tscn':
      `[gd_scene format=3]\n\n${desk}\n\n[node name="Room" type="Node3D"]\n\n` +
      '[node name="Top" type="Node3D" parent="."]\n\n' +
      '[node name="DeskA" parent="." instance=ExtResource("1_desk")]\n\n' +
      '[node name="DeskB" parent="." instance=ExtResource("1_desk")]\n\n' +
      '[node name="Top" parent="DeskB"]\nvisible = false\n\n' +
      '[node name="Tag" type="Node3D" parent="DeskB/Top"]\n\n' +
      '[node name="Bulb" parent="DeskB/Top/DeskLamp"]\nlight_energy = 4.0\n\n' +
      '[connection signal="visibility_changed" from="DeskB/Top/DeskLamp" to="." method="notify_property_list_changed"]\n\n' +
      '[editable path="DeskB"]\n[editable path="DeskB/Top/DeskLamp"]\n',
    'study.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://room.tscn" id="1_room"]\n\n' +
      '[node name="Room" instance=ExtResource("1_room")]\n\n' +
      '[node name="Top" parent="."]\nvisible = false\n\n' +
      '[node name="DeskLamp" parent="DeskA/Top"]\nvisible = false\n\n' +
      '[node name="Bulb" parent="DeskA/Top/DeskLamp"]\nlight_energy = 2.0\n\n' +
      '[editable path="DeskA"]\n[editable path="DeskA/Top/DeskLamp"]\n',
    'long_desk.tscn':
      `[gd_scene format=3]\n\n${desk}\n\n[node name="Desk" instance=ExtResource("1_desk")]\n\n` +
      '[node name="Top" parent="."]\nvisible = false\n',
    'crowd.tscn': `[gd_scene format=3]\n\n[node name="Crowd" type="Node"]\n${Array.from({ length: 14 }, (_, at) => `\n[node name="N${at + 1}" type="Node" parent="."]\n`).join('')}`,
    // Names desk.tscn but does not load, so where its instances are cannot be read.
    'broken.tscn':
      `[gd_scene format=3]\n\n${desk}\n\n[node name="Broken" type="Node3D"]\n\n` +
      '[node name="D" parent="." instance=ExtResource("9_gone")]\n\n[editable path="D/Top/DeskLamp"]\n',
    'unrelated.tscn':
      `[gd_scene format=3]\n\n${lamp}\n\n[node name="Other" type="Node3D"]\n\n` +
      '[node name="Top" type="Node3D" parent="."]\n\n[node name="DeskLamp" parent="Top" instance=ExtResource("1_lamp")]\n\n' +
      '[node name="Bulb" parent="Top/DeskLamp"]\nlight_energy = 3.0\n\n[editable path="Top/DeskLamp"]\n',
  };
  // Copies of room.tscn the engine never sees: one in a folder holding a .gdignore, as a build
  // writes, and one inside a project of its own.
  files['export/.gdignore'] = '';
  files['export/room.tscn'] = files['room.tscn'] ?? '';
  files['nested/project.godot'] = 'config_version=5\n';
  files['nested/room.tscn'] = files['room.tscn'] ?? '';
  // A scene in an addon gdharness installed, which the engine loads and the walk takes in.
  files['addons/ours/.gdharness-version'] = '0.0.0\n';
  files['addons/ours/hall.tscn'] = files['long_desk.tscn'] ?? '';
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
  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
    parseTextContent(
      await server.request('tools/call', { name, arguments: { projectPath: project, ...args } }, 240_000),
    );
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  const energy = async (scenePath: string, nodePath: string): Promise<unknown> =>
    get(await call('scene_node', { op: 'get', scenePath, nodePath }), 'properties', 'light_energy');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('follow-engine');

    const renamed = await call('scene_node', {
      op: 'set',
      scenePath: 'desk.tscn',
      nodePath: 'Top',
      properties: { name: 'Surface' },
    });
    assert.deepEqual(
      asArray(get(renamed, 'followed')).map(String).toSorted(),
      ['res://addons/ours/hall.tscn', 'res://long_desk.tscn', 'res://room.tscn', 'res://study.tscn'],
      JSON.stringify(renamed),
    );
    assert.deepEqual(
      get(renamed, 'notFollowed'),
      [{ scenePath: 'res://broken.tscn', reason: 'Failed to load res://broken.tscn as a scene' }],
      JSON.stringify(renamed),
    );
    assert.equal(fileOf('broken.tscn'), files['broken.tscn'], 'and it is left as it was');
    const room = fileOf('room.tscn');
    for (const line of [
      '[node name="Surface" parent="DeskB"]',
      '[node name="Tag" type="Node3D" parent="DeskB/Surface"]',
      '[node name="Bulb" parent="DeskB/Surface/DeskLamp"]',
      '[connection signal="visibility_changed" from="DeskB/Surface/DeskLamp" to="."',
      '[editable path="DeskB"]',
      '[editable path="DeskB/Surface/DeskLamp"]',
    ]) {
      assert.ok(room.includes(line), `room.tscn names ${line}: ${room}`);
    }
    assert.deepEqual(
      room.match(/[^\n]*Top[^\n]*/g),
      ['[node name="Top" type="Node3D" parent="."]'],
      `only room.tscn's own Top is left, since room.tscn does not inherit desk.tscn: ${room}`,
    );
    const study = fileOf('study.tscn');
    assert.ok(study.includes('[node name="Bulb" parent="DeskA/Surface/DeskLamp"]'), study);
    assert.ok(study.includes('[editable path="DeskA/Surface/DeskLamp"]'), study);
    assert.ok(study.includes('[node name="DeskLamp" parent="DeskA/Surface"]'), study);
    assert.ok(
      study.includes('[node name="Top" parent="."]'),
      `study.tscn inherits room.tscn, not desk.tscn, so its value for room.tscn's own Top stays: ${study}`,
    );
    assert.ok(
      fileOf('long_desk.tscn').includes('[node name="Surface" parent="."]'),
      fileOf('long_desk.tscn'),
    );
    assert.equal(fileOf('unrelated.tscn'), files['unrelated.tscn'], 'a scene instancing nothing that moved');
    for (const copy of ['export/room.tscn', 'nested/room.tscn']) {
      assert.equal(fileOf(copy), files[copy], `${copy} is left as it was, since the engine never sees it`);
    }

    // The effect: the next save of each scene keeps the lights, which a lost editable path drops.
    await call('scene_node', {
      op: 'set',
      scenePath: 'room.tscn',
      nodePath: 'DeskA',
      properties: { visible: false },
    });
    await call('scene_node', {
      op: 'set',
      scenePath: 'study.tscn',
      nodePath: '.',
      properties: { visible: false },
    });
    assert.deepEqual(
      [
        await energy('room.tscn', 'DeskB/Surface/DeskLamp/Bulb'),
        await energy('study.tscn', 'DeskA/Surface/DeskLamp/Bulb'),
        await energy('study.tscn', 'DeskB/Surface/DeskLamp/Bulb'),
      ],
      [4, 2, 4],
      `after saving again: ${fileOf('room.tscn')}\n${fileOf('study.tscn')}`,
    );

    // The save wrote the unique_ids along each path, which a reparent leaves running through the old
    // parent: the loader follows them when a path has vanished, and Surface is still there to find.
    const lineOf = (scene: string, start: string): string =>
      fileOf(scene)
        .split('\n')
        .find((line) => line.startsWith(start)) ?? `no line starting ${start}`;
    const bulb = '[node name="Bulb" parent="DeskB/';
    const signal = '[connection signal="visibility_changed"';
    const chain = / parent_id_path=(PackedInt32Array\([^)]*\))/.exec(lineOf('room.tscn', bulb))?.[1];
    assert.ok(chain !== undefined, `the save wrote the ids along Bulb's parent: ${fileOf('room.tscn')}`);
    assert.match(
      lineOf('study.tscn', '[node name="DeskLamp" parent="DeskA/'),
      / parent_id_path=PackedInt32Array\(/,
      fileOf('study.tscn'),
    );
    // The saver writes them on a connection only for some sources, so the lamp's own chain, the same
    // path's, is put on this one's.
    writeFileSync(
      join(project, 'room.tscn'),
      fileOf('room.tscn').replace(
        lineOf('room.tscn', signal),
        `${lineOf('room.tscn', signal).slice(0, -1)} from_uid_path=${chain}]`,
      ),
    );
    const moved = await call('scene_node', {
      op: 'reparent',
      scenePath: 'desk.tscn',
      nodePath: 'Surface/DeskLamp',
      newParentPath: 'Leg',
    });
    assert.deepEqual(
      asArray(get(moved, 'followed')).map(String).toSorted(),
      ['res://room.tscn', 'res://study.tscn'],
      JSON.stringify(moved),
    );
    const again = fileOf('room.tscn');
    assert.ok(again.includes('[editable path="DeskB/Leg/DeskLamp"]'), again);
    assert.match(lineOf('room.tscn', bulb), /^\[node name="Bulb" parent="DeskB\/Leg\/DeskLamp"/, again);
    assert.doesNotMatch(lineOf('room.tscn', bulb), /_id_path/, `the ids through Surface went: ${again}`);
    const studyLamp = '[node name="DeskLamp" parent="DeskA/';
    assert.match(
      lineOf('study.tscn', studyLamp),
      /^\[node name="DeskLamp" parent="DeskA\/Leg"/,
      fileOf('study.tscn'),
    );
    assert.doesNotMatch(lineOf('study.tscn', studyLamp), /_id_path/, fileOf('study.tscn'));
    assert.match(lineOf('room.tscn', signal), / from="DeskB\/Leg\/DeskLamp" /, again);
    assert.doesNotMatch(lineOf('room.tscn', signal), /_uid_path/, again);
    await call('scene_node', {
      op: 'set',
      scenePath: 'room.tscn',
      nodePath: 'DeskA',
      properties: { visible: true },
    });
    assert.equal(await energy('room.tscn', 'DeskB/Leg/DeskLamp/Bulb'), 4, fileOf('room.tscn'));

    // A rename keeps every node's id, so the ids along a renamed path stay as they were.
    const ids = / parent_id_path=PackedInt32Array\([^)]*\)/.exec(lineOf('room.tscn', bulb))?.[0];
    assert.ok(ids !== undefined, `the save wrote ids again: ${fileOf('room.tscn')}`);
    const stood = await call('scene_node', {
      op: 'set',
      scenePath: 'desk.tscn',
      nodePath: 'Leg',
      properties: { name: 'Stand' },
    });
    assert.ok(asArray(get(stood, 'followed')).includes('res://room.tscn'), JSON.stringify(stood));
    assert.match(
      lineOf('room.tscn', bulb),
      /^\[node name="Bulb" parent="DeskB\/Stand\/DeskLamp"/,
      fileOf('room.tscn'),
    );
    assert.ok(lineOf('room.tscn', bulb).includes(ids), `the ids are kept: ${fileOf('room.tscn')}`);
    assert.equal(await energy('room.tscn', 'DeskB/Stand/DeskLamp/Bulb'), 4, fileOf('room.tscn'));

    // A path from before the moves is told what is there instead.
    const refusal = async (args: Record<string, unknown>): Promise<string | null> =>
      textOf(
        await server.request(
          'tools/call',
          {
            name: 'scene_node',
            arguments: { projectPath: project, scenePath: 'desk.tscn', op: 'get', ...args },
          },
          240_000,
        ),
      );
    assert.deepEqual(
      [
        await refusal({ nodePath: 'Leg/DeskLamp' }),
        await refusal({ nodePath: 'Stand/Lamp' }),
        await refusal({ nodePath: 'Surface/DeskLamp/Bulb' }),
      ],
      [
        'Node not found: Leg/DeskLamp. The root, Desk, has no Leg. Its children are Surface, Stand.',
        'Node not found: Stand/Lamp. Stand has no Lamp. Its children are DeskLamp.',
        'Node not found: Surface/DeskLamp/Bulb. Surface has no DeskLamp. It has no children.',
      ],
    );
    assert.equal(
      await refusal({ scenePath: 'crowd.tscn', nodePath: 'N15' }),
      'Node not found: N15. The root, Crowd, has no N15. Its children are N1, N2, N3, N4, N5, N6, N7, N8, N9, N10, N11, N12 and 2 more.',
    );
    const copy = await call('scene_node', {
      op: 'duplicate',
      scenePath: 'desk.tscn',
      nodePath: 'Stand',
      newName: 'Spare',
      parentNodePath: 'Surface',
    });
    assert.deepEqual(
      [get(copy, 'newNodePath'), get(copy, 'parentNodePath'), get(copy, 'index')],
      ['Surface/Spare', 'Surface', 0],
      JSON.stringify(copy),
    );

    // Neither lamp.tscn nor desk.tscn has a uid the cache holds, as hand-written scenes with none.
    const both = await call('scene_node', {
      op: 'add',
      scenePath: 'unrelated.tscn',
      instancePath: 'desk.tscn',
      nodeName: 'Spare',
    });
    assert.equal(
      get(both, 'namedByPath'),
      "This saved res://lamp.tscn, res://desk.tscn by path, because the project's uid cache does not hold their uids until the project is scanned. A path loads the same. project_import refresh_uids scans the project, so later writes name them by uid.",
      JSON.stringify(both),
    );
    assert.equal(await energy('unrelated.tscn', 'Top/DeskLamp/Bulb'), 3, fileOf('unrelated.tscn'));
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/**
 * A scene naming the changed one by a path relative to its own folder is followed too, since the
 * engine loads such a path against that folder. den.tscn instances desk.tscn as `../desk.tscn` and
 * keeps its lamp editable. study.tscn inherits it as `../desk.tscn`. far.tscn names a desk.tscn of
 * its own folder, which is another scene. hall.tscn and annex.tscn name desk.tscn by its uid beside
 * a stale path, and the engine loads a known uid first.
 */
export async function testASceneNamingItByARelativePathIsFollowed(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('relative follow regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-follow-relative-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-follow-relative-rt-'));
  const relativeDesk = '[ext_resource type="PackedScene" path="../desk.tscn" id="1_desk"]';
  const staleDesk =
    '[ext_resource type="PackedScene" uid="uid://cdeskrel01" path="res://old/desk.tscn" id="1_desk"]';
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="FollowRelative"\n',
    'lamp.tscn':
      '[gd_scene format=3]\n\n[node name="Lamp" type="Node3D"]\n\n[node name="Bulb" type="OmniLight3D" parent="."]\n',
    'desk.tscn':
      '[gd_scene format=3 uid="uid://cdeskrel01"]\n\n' +
      '[ext_resource type="PackedScene" path="res://lamp.tscn" id="1_lamp"]\n\n' +
      '[node name="Desk" type="Node3D"]\n\n[node name="Top" type="Node3D" parent="."]\n\n' +
      '[node name="DeskLamp" parent="Top" instance=ExtResource("1_lamp")]\n',
    'rooms/den.tscn':
      `[gd_scene format=3]\n\n${relativeDesk}\n\n[node name="Den" type="Node3D"]\n\n` +
      '[node name="Desk" parent="." instance=ExtResource("1_desk")]\n\n' +
      '[node name="Bulb" parent="Desk/Top/DeskLamp"]\nlight_energy = 4.0\n\n' +
      '[editable path="Desk/Top/DeskLamp"]\n',
    'rooms/study.tscn':
      `[gd_scene format=3]\n\n${relativeDesk}\n\n[node name="Desk" instance=ExtResource("1_desk")]\n\n` +
      '[node name="Top" parent="."]\nvisible = false\n',
    'rooms/hall.tscn':
      `[gd_scene format=3]\n\n${staleDesk}\n\n[node name="Hall" type="Node3D"]\n\n` +
      '[node name="Desk" parent="." instance=ExtResource("1_desk")]\n\n' +
      '[node name="DeskLamp" parent="Desk/Top"]\nvisible = false\n\n[editable path="Desk"]\n',
    'rooms/annex.tscn':
      `[gd_scene format=3]\n\n${staleDesk}\n\n[node name="Desk" instance=ExtResource("1_desk")]\n\n` +
      '[node name="Top" parent="."]\nvisible = false\n',
    'rooms/far/desk.tscn': '[gd_scene format=3]\n\n[node name="Other" type="Node3D"]\n',
    'rooms/far/far.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="desk.tscn" id="1_desk"]\n\n' +
      '[node name="Far" type="Node3D"]\n\n[node name="Top" type="Node3D" parent="."]\n\n' +
      '[node name="D" parent="Top" instance=ExtResource("1_desk")]\n',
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
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('follow-relative');
    const renamed = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'scene_node',
          arguments: {
            projectPath: project,
            op: 'set',
            scenePath: 'desk.tscn',
            nodePath: 'Top',
            properties: { name: 'Surface' },
          },
        },
        240_000,
      ),
    );
    assert.deepEqual(
      asArray(get(renamed, 'followed')).map(String).toSorted(),
      ['res://rooms/annex.tscn', 'res://rooms/den.tscn', 'res://rooms/hall.tscn', 'res://rooms/study.tscn'],
      JSON.stringify(renamed),
    );
    assert.ok(
      fileOf('rooms/hall.tscn').includes('[node name="DeskLamp" parent="Desk/Surface"]'),
      fileOf('rooms/hall.tscn'),
    );
    assert.ok(
      fileOf('rooms/annex.tscn').includes('[node name="Surface" parent="."]'),
      fileOf('rooms/annex.tscn'),
    );
    const den = fileOf('rooms/den.tscn');
    assert.ok(den.includes('[node name="Bulb" parent="Desk/Surface/DeskLamp"]'), den);
    assert.ok(den.includes('[editable path="Desk/Surface/DeskLamp"]'), den);
    assert.ok(
      fileOf('rooms/study.tscn').includes('[node name="Surface" parent="."]'),
      fileOf('rooms/study.tscn'),
    );
    assert.equal(fileOf('rooms/far/far.tscn'), files['rooms/far/far.tscn'], 'a desk.tscn of its own folder');
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/**
 * A scene behind a junction out of the project, in a folder other projects may share, is neither
 * read nor rewritten by the follower, which names the link instead. room.tscn inside is followed.
 */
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

/**
 * Each of the four commands that follow a node names the link out and leaves the scene behind it:
 * a rename, a reparent, a branch saved as its own scene and a delete.
 */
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

/** Two junctions to the same outside folder are each named, and the scene there is left. */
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

/** A file link to a scene outside the project is named as a link and the scene is left. */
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

/**
 * A junction to a folder of the project is no link out: the scene it reaches is followed and no
 * link is named. So is one to a folder under a .gdignore, which the engine reaches only through
 * the junction.
 */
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

/** A junction out of the project below a folder the follower walks is named by its whole path. */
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

/** Scenes outside that name desk.tscn by relative paths, which resolve only through the link, are left. */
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

/**
 * A junction whose target is gone leaves the follower working. It holds no scene, so only the live
 * link beside it is named.
 */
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

/**
 * Where names keep their case, a link out named `Shared` leaves the project's own `shared` folder
 * followed. Where they do not, the platform refuses the second name and the case skips.
 */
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

/**
 * Only a link that can hold a scene is named: a folder, or a file with a scene's extension. A file
 * link to a text file is not. A delete in a scene nothing inside names still names the scene link,
 * since the scene behind it may.
 */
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

/** Junctions that lead round in a ring neither hang nor break the follower's walk. */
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

/** Each scene [answer] names both as followed and as not followed, which none may be. */
function followedAndNot(answer: unknown): string[] {
  const followed = new Set(followedOf(answer));
  return asArray(get(answer, 'notFollowed') ?? [])
    .map((row) => String(get(row, 'scenePath')))
    .filter((path) => followed.has(path));
}

/** A scene inheriting desk.tscn, named [root]. */
function deskHeir(root: string): string {
  return (
    '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://desk.tscn" id="1_desk"]\n\n' +
    `[node name="${root}" instance=ExtResource("1_desk")]\n`
  );
}

/**
 * A scene inheriting desk.tscn behind a junction inside the project is one scene by either path:
 * a scene instancing it by the junction and one instancing it by its own folder are both followed.
 */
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

/**
 * An edit asked by either path of a scene behind a junction inside the project follows the scenes
 * naming it by either path.
 */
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

/**
 * A scene the engine reaches only through a link out that leads back into a folder under a
 * .gdignore is left as it was, and the only row is the link's, which says so.
 */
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

/**
 * A link out that leads back to the project's own folder reaches the same files, so an edit asked
 * by either path follows the scenes naming the scene by either path.
 */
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

/**
 * A scene file that is a link out of the project is not read: its one row is the link's, though
 * the scene there names a scene through a junction inside.
 */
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

/** A scene naming another through a junction inside, with no tie to the edited scene, gets no row. */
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

/**
 * A scene the engine reaches by two paths through a junction inside is followed once, under the
 * path with no link on it, and no row names a scene that was followed.
 */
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

/** A reparent and a delete asked by a junction's path follow a scene naming the other path. */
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

/**
 * Files the file system holds apart are followed apart, though lowering their names joins them: k
 * and the Kelvin sign, i and the dotted capital I. Where the platform joins them itself, it skips.
 */
export async function testFilesWhoseNamesOnlyLoweringJoinsAreEachFollowed(): Promise<void> {
  await eachFollowedApart('names lowering joins', ['k.tscn', 'K.tscn', 'i.tscn', 'İ.tscn']);
}

/**
 * Files the file system holds apart are followed apart, though upper-casing their names joins
 * them: s and the long s, i and the dotless i, the micro sign and mu, and the two sigmas.
 */
export async function testFilesWhoseNamesOnlyUpperCasingJoinsAreEachFollowed(): Promise<void> {
  await eachFollowedApart('names upper-casing joins', [
    's.tscn',
    'ſ.tscn',
    'i.tscn',
    'ı.tscn',
    'μ.tscn',
    'µ.tscn',
    'σ.tscn',
    'ς.tscn',
  ]);
}

/**
 * Renames desk.tscn's Top in a project holding [scenes], each keeping a value below it, and checks
 * each is followed on its own. Where the platform keeps fewer files than were written, it skips.
 */
async function eachFollowedApart(label: string, scenes: readonly string[]): Promise<void> {
  await withLinksOut(
    label,
    { files: Object.fromEntries(scenes.map((file, at) => [file, deskKin(`Kin${at}`)])) },
    (real) => {
      const held = readdirSync(real).filter((file) => scenes.includes(file));
      if (held.length !== scenes.length) {
        console.log(`${label}: the platform keeps only ${JSON.stringify(held)}`);
      }
      return held.length === scenes.length;
    },
    async (at) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(
        followedOf(renamed),
        scenes.map((file) => `res://${file}`).toSorted(),
        JSON.stringify(renamed),
      );
      assert.equal(get(renamed, 'notFollowed'), undefined, JSON.stringify(renamed));
      for (const file of scenes) {
        assert.equal(lampParent(at.fileOf(file)), 'Desk/Surface', `${file}: ${at.fileOf(file)}`);
      }
    },
  );
}

/**
 * A project given by a path in another case than the disk holds, a lower-case drive letter or an
 * upper-case folder, still follows a scene reached through a junction inside once. Linux keeps
 * case, so there it skips, and the drive letter is tried on Windows only.
 */
export async function testAProjectGivenInAnotherCaseFollowsALinkedSceneOnce(): Promise<void> {
  const spellings: [string, (real: string) => string][] = [
    ['upper-case folder', (real) => join(dirname(real), basename(real).toUpperCase())],
  ];
  if (process.platform === 'win32') {
    spellings.push(['lower-case drive', (real) => real.charAt(0).toLowerCase() + real.slice(1)]);
  }
  for (const [label, spelt] of spellings) {
    await withLinksOut(
      `project as ${label}`,
      { files: { 'real/mid.tscn': deskKin('Mid') }, spelt },
      (real) => process.platform !== 'linux' && linkTo(join(real, 'real'), join(real, 'inner')),
      async (at) => {
        const renamed = await renameTheTop(at);
        assert.deepEqual(
          get(renamed, 'followed'),
          ['res://real/mid.tscn'],
          `${label}: ${JSON.stringify(renamed)}`,
        );
        const deleted = await at.call('scene_node', {
          op: 'delete',
          scenePath: 'desk.tscn',
          nodePath: 'Surface/Lamp',
        });
        assert.deepEqual(
          asArray(get(deleted, 'dropped')).map((row) => get(row, 'scenePath')),
          ['res://real/mid.tscn'],
          `${label}: ${JSON.stringify(deleted)}`,
        );
      },
    );
  }
}

/** The short 8.3 spelling Windows gives [path], or [path] where the volume makes none. */
function shortPathOf(path: string): string {
  if (process.platform !== 'win32') {
    return path;
  }
  const ran = spawnSyncHidden('cmd.exe', ['/d', '/s', '/c', `"for %I in ("${path}") do @echo %~sI"`], {
    encoding: 'utf8',
    windowsVerbatimArguments: true,
  });
  const said = ran.stdout.trim();
  return said === '' ? path : said;
}

/**
 * A project given by its short 8.3 path, whose links read back by the long names, still takes a
 * scene reached through a junction inside as one file and saves through a file link to its
 * target. It skips where the volume gives no short names.
 */
export async function testAProjectGivenByItsShortNameFollowsLinkedScenesOnce(): Promise<void> {
  let long = '';
  let short = '';
  await withLinksOut(
    'project by its short name',
    {
      files: { 'real/mid.tscn': deskKin('Mid'), 'room.tscn': deskKin('Room', 'res://copy.tscn') },
      spelt: (real) => {
        long = realpathSync.native(real);
        short = shortPathOf(long);
        return short;
      },
    },
    () => {
      if (short.toLowerCase() === long.toLowerCase()) {
        console.log(`project by its short name: the volume gives ${long} no short name`);
        return false;
      }
      return (
        linkTo(join(long, 'real'), join(long, 'inner')) &&
        linkTo(join(long, 'desk.tscn'), join(long, 'copy.tscn'), 'file')
      );
    },
    async (at) => {
      const renamed = await at.call('scene_node', {
        op: 'set',
        scenePath: 'copy.tscn',
        nodePath: 'Top',
        properties: { name: 'Surface' },
      });
      const said = `${short}: ${JSON.stringify(renamed)}`;
      assert.deepEqual(followedOf(renamed), ['res://real/mid.tscn', 'res://room.tscn'], said);
      assert.ok(readlinkSync(join(long, 'copy.tscn')).length > 0, said);
      for (const file of ['real/mid.tscn', 'room.tscn']) {
        assert.equal(lampParent(at.fileOf(file)), 'Desk/Surface', `${said}\n${file}: ${at.fileOf(file)}`);
      }
    },
  );
}

/**
 * An edit asked by a path in another case than the disk holds is refused with the stored spelling,
 * since a save under the asked spelling renames the file. Linux keeps case, so there it skips.
 */
export async function testAnEditAskedInAnotherCaseIsRefusedAndKeepsTheName(): Promise<void> {
  await withLinksOut(
    'edit asked in another case',
    { files: { 's.tscn': LINKED_DESK } },
    () => process.platform !== 'linux',
    async (at) => {
      const said = await at.say('scene_node', {
        op: 'set',
        scenePath: 'S.tscn',
        nodePath: 'Top',
        properties: { name: 'Surface' },
      });
      assert.ok(said.includes('res://S.tscn is stored as res://s.tscn. Name it as stored.'), said);
      assert.ok(readdirSync(at.real).includes('s.tscn'), JSON.stringify(readdirSync(at.real)));
      assert.ok(!readdirSync(at.real).includes('S.tscn'), JSON.stringify(readdirSync(at.real)));
      assert.equal(at.fileOf('s.tscn'), LINKED_DESK);
    },
  );
}

/**
 * Runs [body] on a project holding desk.tscn and [files], told whether the file system there takes
 * a path in another case for the file, as NTFS and a default APFS volume do and Linux does not.
 * Where [apart] is given, the case skips unless the file system holds each of those names as its
 * own file.
 */
async function withCaseFolding(
  label: string,
  files: Record<string, string>,
  body: (at: LinkedProject, folds: boolean) => Promise<void>,
  apart: readonly string[] = [],
): Promise<void> {
  let folds = false;
  await withLinksOut(
    label,
    { files },
    (real) => {
      folds = existsSync(join(real, 'DESK.tscn'));
      const held = readdirSync(real).filter((file) => apart.includes(file));
      return held.length === apart.length;
    },
    async (at) => {
      await body(at, folds);
    },
  );
}

/** The rename of the Top of [scene] to Surface, a scene of the case-folding cases. */
async function renameTopIn(at: LinkedProject, scene: string): Promise<unknown> {
  return await at.call('scene_node', {
    op: 'set',
    scenePath: scene,
    nodePath: 'Top',
    properties: { name: 'Surface' },
  });
}

/**
 * A scene naming desk.tscn as res://DESK.tscn, by an instance and by an inheritance, is followed
 * where the file system takes that for desk.tscn, and its entries are moved with a rename and a
 * reparent. Where the file system keeps the two apart, as Linux does, it is not followed. A scene
 * naming a file that is not there in another case (res://DESKS.tscn) is left as it was. A scene
 * naming desk.tscn by its uid beside a path in another case is followed on every file system, since
 * the engine loads a uid the project knows before the path written beside it.
 */
export async function testAScenePathInAnotherCaseIsFollowedWhereTheFileSystemJoinsIt(): Promise<void> {
  const heir =
    deskHeir('Heir').replace('res://desk.tscn', 'res://DESK.tscn') +
    '\n[node name="Lamp" parent="Top"]\nvisible = false\n';
  const ghost = deskKin('Ghost', 'res://DESKS.tscn');
  const byUid = deskKin('Uid').replace(
    'type="PackedScene" path="res://desk.tscn"',
    'type="PackedScene" uid="uid://cdeskcase01" path="res://DESK.tscn"',
  );
  await withCaseFolding(
    'a path in another case',
    {
      'desk.tscn': LINKED_DESK.replace('format=3', 'format=3 uid="uid://cdeskcase01"'),
      'room.tscn': deskKin('Room', 'res://DESK.tscn'),
      'heir.tscn': heir,
      'ghost.tscn': ghost,
      'uid.tscn': byUid,
    },
    async (at, folds) => {
      if (process.platform === 'win32') {
        assert.ok(folds, 'NTFS takes DESK.tscn for desk.tscn');
      }
      if (process.platform === 'linux') {
        assert.ok(!folds, 'Linux keeps DESK.tscn and desk.tscn apart');
      }
      const renamed = await renameTheTop(at);
      assert.deepEqual(
        followedOf(renamed),
        folds ? ['res://heir.tscn', 'res://room.tscn', 'res://uid.tscn'] : ['res://uid.tscn'],
        JSON.stringify(renamed),
      );
      assert.equal(get(renamed, 'notFollowed'), undefined, JSON.stringify(renamed));
      assert.equal(at.fileOf('ghost.tscn'), ghost);
      assert.equal(lampParent(at.fileOf('uid.tscn')), 'Desk/Surface');
      assert.equal(lampParent(at.fileOf('room.tscn')), folds ? 'Desk/Surface' : 'Desk/Top');
      assert.equal(lampParent(at.fileOf('heir.tscn')), folds ? 'Surface' : 'Top');
      assert.ok(at.fileOf('room.tscn').includes('path="res://DESK.tscn"'), at.fileOf('room.tscn'));
      if (!folds) {
        return;
      }
      const moved = await at.call('scene_node', {
        op: 'reparent',
        scenePath: 'desk.tscn',
        nodePath: 'Surface/Lamp',
        newParentPath: 'Leg',
      });
      assert.deepEqual(
        followedOf(moved),
        ['res://heir.tscn', 'res://room.tscn', 'res://uid.tscn'],
        JSON.stringify(moved),
      );
      assert.equal(lampParent(at.fileOf('room.tscn')), 'Desk/Leg');
      assert.equal(lampParent(at.fileOf('heir.tscn')), 'Leg');
    },
  );
}

/** A folder named in another case than the disk holds it is taken for that folder as a file is. */
export async function testAFolderInAnotherCaseIsFollowedWhereTheFileSystemJoinsIt(): Promise<void> {
  await withCaseFolding(
    'a folder in another case',
    {
      'scenes/desk.tscn': LINKED_DESK,
      'room.tscn': deskKin('Room', 'res://Scenes/desk.tscn'),
    },
    async (at, folds) => {
      const renamed = await renameTopIn(at, 'scenes/desk.tscn');
      assert.deepEqual(followedOf(renamed), folds ? ['res://room.tscn'] : [], JSON.stringify(renamed));
      assert.equal(lampParent(at.fileOf('room.tscn')), folds ? 'Desk/Surface' : 'Desk/Top');
    },
  );
}

/**
 * A spelling the file system holds apart from the one asked is left alone: s and the long s are two
 * files, and res://S.tscn is the first, which inherits desk.tscn, never the second, which does not.
 * Where the platform keeps fewer files than were written, it skips.
 */
export async function testASpellingGodotJoinsToAnotherFileFollowsTheFileTheDiskPicks(): Promise<void> {
  const unrelated = '[gd_scene format=3]\n\n[node name="Other" type="Node3D"]\n';
  await withCaseFolding(
    'godot joins what the disk keeps apart',
    {
      's.tscn': deskHeir('S'),
      'ſ.tscn': unrelated,
      'room.tscn': deskKin('Room', 'res://S.tscn'),
    },
    async (at, folds) => {
      const renamed = await renameTheTop(at);
      assert.deepEqual(followedOf(renamed), folds ? ['res://room.tscn'] : [], JSON.stringify(renamed));
      assert.equal(lampParent(at.fileOf('room.tscn')), folds ? 'Desk/Surface' : 'Desk/Top');
      assert.equal(at.fileOf('ſ.tscn'), unrelated);
    },
    ['s.tscn', 'ſ.tscn'],
  );
}

/**
 * A reference to a scene that is not there, in a folder that is or is not, costs the disk nothing
 * beyond the one answer that nothing exists, however many there are. A reference the disk joins to
 * a file that is there costs one question about its stored spelling, and answers the file's own.
 * The count is the number of paths the follower asked the disk the stored spelling of.
 */
export function testReferencesToMissingScenesAskTheDiskNothing(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('missing scene reference regression skipped (Godot not found)');
    return;
  }
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-missing-refs-'));
  try {
    const project = join(sandbox, 'project');
    cpSync('src/godot/addons/gdharness_editor', join(project, 'addons', 'gdharness_editor'), {
      recursive: true,
    });
    const filler = Object.fromEntries(
      Array.from({ length: 200 }, (_unused, at) => [`filler/f${at}.tscn`, LINKED_DESK]),
    );
    const art = Object.fromEntries(Array.from({ length: 100 }, (_unused, at) => [`art/a${at}.png`, 'png']));
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'desk.tscn': LINKED_DESK,
      ...filler,
      ...art,
    });
    // A file that is there but is no scene asks nothing either, in its own case or another.
    const missing = Array.from({ length: 100 }, (_unused, at) => [
      `res://ghost${at}.tscn`,
      `res://gone/g${at}.tscn`,
      `res://FILLER/ghost${at}.tscn`,
      `res://art/a${at}.png`,
      `res://ART/a${at}.PNG`,
    ]).flat();
    const folds = existsSync(join(project, 'DESK.tscn'));
    writeFileSync(
      join(project, 'runner.gd'),
      [
        'extends SceneTree',
        '',
        'const GdhSceneKin = preload("res://addons/gdharness_editor/tools/scene_kin.gd")',
        '',
        '',
        'func _init() -> void:',
        '\tvar scenes: GdhSceneKin.GdhScenes = GdhSceneKin.GdhScenes.new(PackedStringArray())',
        `\tvar missing: Array[String] = ${JSON.stringify(missing)}`,
        '\tvar kept: int = 0',
        '\tfor given: String in missing:',
        '\t\tif scenes.one(given) == given:',
        '\t\t\tkept += 1',
        '\tvar asked_for_missing: int = scenes.asked',
        '\tvar joined: String = scenes.one("res://DESK.tscn")',
        '\tvar upper_folder: String = scenes.one("res://FILLER/f1.tscn")',
        '\tprint("MISSING " + JSON.stringify([kept, asked_for_missing, scenes.asked, joined, upper_folder]))',
        '\tquit(0)',
        '',
      ].join('\n'),
    );
    const run = spawnSyncHidden(godotPath, ['--headless', '--path', project, '--script', 'res://runner.gd'], {
      encoding: 'utf8',
      timeout: 120000,
    });
    const output = `${run.stdout}\n${run.stderr}`;
    const answered = /MISSING (\[.*\])/.exec(output)?.[1];
    assert.ok(answered !== undefined, output);
    assert.deepEqual(
      JSON.parse(answered),
      [
        missing.length,
        0,
        folds ? 2 : 0,
        folds ? 'res://desk.tscn' : 'res://DESK.tscn',
        folds ? 'res://filler/f1.tscn' : 'res://FILLER/f1.tscn',
      ],
      output,
    );
  } finally {
    sweep(sandbox);
  }
}
