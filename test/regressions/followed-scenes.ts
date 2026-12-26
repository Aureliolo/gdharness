import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runImport } from '../../src/headless.js';
import { asArray, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { resolveGodotPath, withAKinProject } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';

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
    'broken.tscn':
      `[gd_scene format=3]\n\n${desk}\n\n[node name="Broken" type="Node3D"]\n\n` +
      '[node name="D" parent="." instance=ExtResource("9_gone")]\n\n[editable path="D/Top/DeskLamp"]\n',
    'unrelated.tscn':
      `[gd_scene format=3]\n\n${lamp}\n\n[node name="Other" type="Node3D"]\n\n` +
      '[node name="Top" type="Node3D" parent="."]\n\n[node name="DeskLamp" parent="Top" instance=ExtResource("1_lamp")]\n\n' +
      '[node name="Bulb" parent="Top/DeskLamp"]\nlight_energy = 3.0\n\n[editable path="Top/DeskLamp"]\n',
    'export/.gdignore': '',
  };
  files['export/room.tscn'] = files['room.tscn'] ?? '';
  files['nested/project.godot'] = 'config_version=5\n';
  files['nested/room.tscn'] = files['room.tscn'] ?? '';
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
