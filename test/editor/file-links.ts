import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { hook } from '../support/editor/hook.js';
import type { Editor } from '../support/editor/session.js';
import { get } from '../support/json.js';

export async function testAWriteThroughTheEditorBehindALinkOutIsRefused({
  attempt,
  project,
}: Editor): Promise<void> {
  const scene = '[gd_scene format=3]\n\n[node name="S" type="Node3D"]\n';
  const library =
    '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_walk"]\n' +
    'resource_name = "walk"\nlength = 1.0\n\n[resource]\n_data = {\n&"walk": SubResource("Animation_walk")\n}\n';
  const player =
    '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://shared/anims.tres" id="1_lib"]\n\n' +
    '[node name="A" type="Node3D"]\n\n[node name="Player" type="AnimationPlayer" parent="."]\n' +
    'libraries = {&"": ExtResource("1_lib")}\n';
  const outside = mkdtempSync(join(realpathSync.native(tmpdir()), 'gdharness-editor-out-'));
  const shared = join(project, 'shared');
  writeFileSync(join(outside, 's.tscn'), scene);
  writeFileSync(join(outside, 'anims.tres'), library);
  writeFileSync(join(project, 'a.tscn'), player);
  symlinkSync(outside, shared, 'junction');
  try {
    const through = 'through the link res://shared/';
    const added = await attempt('scene_node', {
      projectPath: project,
      op: 'add',
      scenePath: 'res://shared/s.tscn',
      nodeName: 'N',
      nodeType: 'Node3D',
    });
    assert.ok(added.text.includes(through), added.text);
    const saved = await attempt('scene_create', {
      projectPath: project,
      op: 'save',
      scenePath: 'res://shared/s.tscn',
      from: 'editor',
    });
    assert.ok(saved.text.includes(through), saved.text);
    assert.equal(readFileSync(join(outside, 's.tscn'), 'utf8'), scene);

    const before = readFileSync(join(project, 'a.tscn'), 'utf8');
    const track = await attempt('scene_animation', {
      projectPath: project,
      op: 'add_track',
      scenePath: 'res://a.tscn',
      playerNodePath: 'Player',
      animationName: 'walk',
      track: {
        type: 'property',
        nodePath: '.',
        property: 'position',
        keyframes: [{ time: 0, value: { x: 1, y: 2, z: 3 } }],
      },
    });
    assert.ok(
      track.text.includes(
        'res://shared/anims.tres leads out of the project through the link res://shared/, and only what is inside the project is written here.',
      ),
      track.text,
    );
    assert.equal(readFileSync(join(outside, 'anims.tres'), 'utf8'), library);
    assert.equal(readFileSync(join(project, 'a.tscn'), 'utf8'), before);
  } finally {
    if (process.platform === 'win32') {
      rmdirSync(shared);
    } else {
      unlinkSync(shared);
    }
    rmSync(outside, { recursive: true, force: true });
  }
}

// An editor saves by writing a new file and swapping it in, which on Windows does not carry a write
// through a link.
async function withFileLinksIn(
  { call, project }: Editor,
  folder: string,
  fixture: { files: Record<string, string>; links: Record<string, string> },
  body: (at: string) => Promise<void>,
): Promise<void> {
  const at = join(project, folder);
  mkdirSync(at);
  for (const [name, written] of Object.entries(fixture.files)) {
    writeFileSync(join(at, name), written);
  }
  for (const [name, target] of Object.entries(fixture.links)) {
    symlinkSync(join(at, target), join(at, name), 'file');
  }
  let passed = false;
  try {
    await body(at);
    passed = true;
  } finally {
    const left = await forgetFolder(call, project, folder);
    if (passed) {
      assert.deepEqual(left, [], `the editor still holds what ${folder} held`);
    }
  }
}

async function forgetFolder(call: Editor['call'], project: string, folder: string): Promise<string[]> {
  const at = join(project, folder);
  await call('editor_rescan', { projectPath: project });
  const names = readdirSync(at);
  const uids = new Set<string>();
  for (const name of names) {
    const uid = /^\[gd_\w+ [^\]]*uid="(uid:\/\/\w+)"/.exec(readFileSync(join(at, name), 'utf8'))?.[1];
    if (uid !== undefined) {
      uids.add(uid);
    }
  }
  const paths = names.map((name) => `res://${folder}/${name}`);
  const deadline = Date.now() + 60_000;
  while (get(await hook(project, { op: 'forget', paths }), 'forgotten') === undefined) {
    assert.ok(Date.now() < deadline, `the editor went on scanning, so ${folder} was never forgotten`);
    await delay(100);
  }
  rmSync(at, { recursive: true, force: true });
  await call('editor_rescan', { projectPath: project });
  const left: string[] = [];
  for (const uid of uids) {
    if (get(await hook(project, { op: 'uid_known', uid }), 'known') === true) {
      left.push(uid);
    }
  }
  if (get(await hook(project, { op: 'listed', path: `res://${folder}/` }), 'listed') === true) {
    left.push(`res://${folder}/`);
  }
  return left;
}

function linkKeptHolding(path: string, target: string, pattern: RegExp, answer: unknown): void {
  assert.ok(lstatSync(path).isSymbolicLink(), `${path} is no link any more: ${JSON.stringify(answer)}`);
  assert.match(readFileSync(target, 'utf8'), pattern, JSON.stringify(answer));
}

export async function testAKinSceneThatIsAFileLinkKeepsItsLink(editor: Editor): Promise<void> {
  const files = {
    'desk.tscn':
      '[gd_scene format=3]\n\n[node name="Desk" type="Node3D"]\n\n[node name="Top" type="Node3D" parent="."]\n\n' +
      '[node name="Lamp" type="Node3D" parent="Top"]\n',
    'room.txt':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://kinlink/desk.tscn" id="1_desk"]\n\n' +
      '[node name="Room" type="Node3D"]\n\n[node name="Desk" parent="." instance=ExtResource("1_desk")]\n\n' +
      '[node name="Lamp" parent="Desk/Top"]\nvisible = false\n\n[editable path="Desk"]\n',
  };
  await withFileLinksIn(editor, 'kinlink', { files, links: { 'room.tscn': 'room.txt' } }, async (at) => {
    const renamed = await editor.call('scene_node', {
      projectPath: editor.project,
      op: 'set',
      scenePath: 'res://kinlink/desk.tscn',
      nodePath: 'Top',
      properties: { name: 'Surface' },
    });
    assert.deepEqual(get(renamed, 'followed'), ['res://kinlink/room.tscn'], JSON.stringify(renamed));
    linkKeptHolding(
      join(at, 'room.tscn'),
      join(at, 'room.txt'),
      /name="Lamp" parent="Desk\/Surface"/,
      renamed,
    );
  });
}

export async function testAChangeOfTypeThroughAFileLinkKeepsTheLink(editor: Editor): Promise<void> {
  const files = {
    'held.tscn':
      '[gd_scene format=3]\n\n[node name="Kept" type="Node2D"]\n\n' +
      '[node name="Panel" type="Node2D" parent="." unique_id=418027365]\n',
  };
  await withFileLinksIn(editor, 'idlink', { files, links: { 'kept.tscn': 'held.tscn' } }, async (at) => {
    const retyped = await editor.call('scene_node', {
      projectPath: editor.project,
      op: 'change_type',
      scenePath: 'res://idlink/kept.tscn',
      nodePath: 'Panel',
      nodeType: 'Marker2D',
    });
    linkKeptHolding(
      join(at, 'kept.tscn'),
      join(at, 'held.tscn'),
      /^\[node name="Panel" type="Marker2D" parent="\." unique_id=418027365\]$/m,
      retyped,
    );
  });
}

export async function testAConnectionPutBackThroughAFileLinkKeepsTheLink(editor: Editor): Promise<void> {
  const files = {
    'quitting.tscn':
      '[gd_scene format=3]\n\n[node name="Menu" type="Control"]\n\n[node name="Quit" type="Button" parent="."]\n\n' +
      '[connection signal="pressed" from="Quit" to="." method="_on_quit" binds= [3]]\n',
  };
  await withFileLinksIn(
    editor,
    'unmadelink',
    { files, links: { 'quits.tscn': 'quitting.tscn' } },
    async (at) => {
      const relabelled = await editor.call('scene_node', {
        projectPath: editor.project,
        op: 'set',
        scenePath: 'res://unmadelink/quits.tscn',
        nodePath: 'Quit',
        properties: { text: 'Quit' },
      });
      assert.match(
        readFileSync(join(at, 'quitting.tscn'), 'utf8'),
        /text = "Quit"/,
        JSON.stringify(relabelled),
      );
      linkKeptHolding(join(at, 'quits.tscn'), join(at, 'quitting.tscn'), /method="_on_quit"/, relabelled);
    },
  );
}

export async function testASaveThroughAFileLinkToAnotherNameIsMade(editor: Editor): Promise<void> {
  const files = {
    'room.txt':
      '[gd_scene format=3 uid="uid://droomhw2x"]\n\n[node name="Room" type="Node2D"]\n\n' +
      '[node name="Top" type="Node2D" parent="."]\n',
  };
  await withFileLinksIn(editor, 'savelink', { files, links: { 'room.tscn': 'room.txt' } }, async (at) => {
    const before = readdirSync(at).toSorted();
    const renamed = await editor.call('scene_node', {
      projectPath: editor.project,
      op: 'set',
      scenePath: 'res://savelink/room.tscn',
      nodePath: 'Top',
      properties: { name: 'Surface' },
    });
    linkKeptHolding(join(at, 'room.tscn'), join(at, 'room.txt'), /\[node name="Surface"/, renamed);
    assert.match(
      readFileSync(join(at, 'room.txt'), 'utf8'),
      /^\[gd_scene format=3 uid="uid:\/\/droomhw2x"\]/,
    );
    assert.deepEqual(readdirSync(at).toSorted(), before);
  });
}
