import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exitOf } from '../../src/alive.js';
import { spawnHidden } from '../../src/spawn.js';
import { asArray, get } from '../support/json.js';
import { LINK_OUT_LEFT, withLinksOut } from '../support/regression/scene-link-fixtures.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { linkTo, writeTree } from '../support/regression/scene-trees.js';

function linkedTrack(path: string): string {
  return (
    'tracks/0/type = "value"\ntracks/0/imported = false\ntracks/0/enabled = true\n' +
    `tracks/0/path = NodePath("${path}")\ntracks/0/interp = 1\ntracks/0/loop_wrap = true\n` +
    'tracks/0/keys = {"times": PackedFloat32Array(0, 1), "transitions": PackedFloat32Array(1, 1), "update": 0, "values": [Vector3(0, 0, 0), Vector3(1, 1, 1)]}\n'
  );
}

function animationFile(name: string, path: string): string {
  return `[gd_resource type="Animation" format=3]\n\n[resource]\nresource_name = "${name}"\nlength = 1.0\n${linkedTrack(path)}`;
}

function playingScene(animations: readonly string[], unique = false): string {
  const resources = animations
    .map((path, at) => `[ext_resource type="Animation" path="${path}" id="${at + 1}_anim"]\n`)
    .join('');
  const data = animations.map((_, at) => `&"a${at}": ExtResource("${at + 1}_anim")`).join(', ');
  return (
    `[gd_scene format=3]\n\n${resources}\n[sub_resource type="AnimationLibrary" id="lib"]\n_data = {${data}}\n\n` +
    '[node name="A" type="Node3D"]\n\n[node name="Body" type="Node3D" parent="."]\n\n' +
    `[node name="Arm" type="Node3D" parent="Body"]\n${unique ? 'unique_name_in_owner = true\n' : ''}\n` +
    '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries = {&"": SubResource("lib")}\n'
  );
}

function behindTheLink(file: string, link: string): string {
  return `${file} leads out of the project through the link ${link}, and only what is inside the project is written here.`;
}

async function binaryAnimationInto(outside: string): Promise<void> {
  const godotPath = resolveGodotPath() ?? '';
  const making = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kinlink-res-'));
  try {
    writeTree(making, {
      'project.godot': 'config_version=5\n',
      'stride.tres': animationFile('stride', 'Body/Arm:position'),
      'save.gd':
        'extends SceneTree\n\n\nfunc _init() -> void:\n\tvar saved: Error = ResourceSaver.save(load("res://stride.tres"), "res://stride.res")\n\tquit(saved)\n',
    });
    const engine = spawnHidden(godotPath, ['--headless', '--path', making, '-s', 'res://save.gd'], {
      stdio: 'ignore',
    });
    assert.equal((await exitOf(engine)).code, 0, 'the engine saved stride.res');
    writeFileSync(join(outside, 'stride.res'), readFileSync(join(making, 'stride.res')));
  } finally {
    rmSync(making, { recursive: true, force: true });
  }
}

export async function testAnAnimationBehindALinkOutIsNotSaved(): Promise<void> {
  const walk = animationFile('walk', 'Body/Arm:position');
  const moves =
    '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_sway"]\n' +
    `resource_name = "sway"\nlength = 1.0\n${linkedTrack('Body/Arm:position')}\n[resource]\n_data = {\n&"sway": SubResource("Animation_sway")\n}\n`;
  const scene = playingScene(['res://shared/walk.tres', 'res://shared/stride.res', 'res://home.tres']);
  const withLibrary = scene
    .replace(
      '[sub_resource type="AnimationLibrary"',
      '[ext_resource type="AnimationLibrary" path="res://shared/moves.tres" id="9_moves"]\n\n[sub_resource type="AnimationLibrary"',
    )
    .replace(
      'libraries = {&"": SubResource("lib")}',
      'libraries = {&"": SubResource("lib"), &"moves": ExtResource("9_moves")}',
    );
  await withLinksOut(
    'animation behind a link out',
    {
      files: { 'a.tscn': withLibrary, 'home.tres': animationFile('home', 'Body/Arm:position') },
      outside: { 'walk.tres': walk, 'moves.tres': moves },
    },
    (real, outside) => linkTo(outside, join(real, 'shared')),
    async (at) => {
      await binaryAnimationInto(at.outside);
      const stride = readFileSync(join(at.outside, 'stride.res'));
      const moved = await at.call('scene_node', {
        op: 'reparent',
        scenePath: 'a.tscn',
        nodePath: 'Body/Arm',
        newParentPath: '.',
      });
      const left = asArray(get(moved, 'notRetargeted')).map((row) => [
        String(get(row, 'animation')),
        String(get(row, 'reason')),
      ]);
      assert.deepEqual(
        left.toSorted((a, b) => a.join(',').localeCompare(b.join(','))),
        [
          ['a0', behindTheLink('res://shared/walk.tres', 'res://shared/')],
          ['a1', behindTheLink('res://shared/stride.res', 'res://shared/')],
          ['moves/sway', behindTheLink('res://shared/moves.tres', 'res://shared/')],
        ],
        JSON.stringify(moved),
      );
      assert.deepEqual(
        asArray(get(moved, 'retargeted')).map((row) => [get(row, 'animation'), get(row, 'to')]),
        [['a2', 'Arm:position']],
        JSON.stringify(moved),
      );
      assert.ok(at.fileOf('home.tres').includes('NodePath("Arm:position")'), at.fileOf('home.tres'));
      assert.equal(readFileSync(join(at.outside, 'walk.tres'), 'utf8'), walk);
      assert.equal(readFileSync(join(at.outside, 'moves.tres'), 'utf8'), moves);
      assert.ok(readFileSync(join(at.outside, 'stride.res')).equals(stride), 'stride.res is left');
    },
  );
}

export async function testABranchSavedOutLeavesAnAnimationBehindALinkOut(): Promise<void> {
  const walk = animationFile('walk', '%Arm:position');
  await withLinksOut(
    'branch animation behind a link out',
    { files: { 'a.tscn': playingScene(['res://shared/walk.tres'], true) }, outside: { 'walk.tres': walk } },
    (real, outside) => linkTo(outside, join(real, 'shared')),
    async (at) => {
      const saved = await at.call('scene_node', {
        op: 'save_branch',
        scenePath: 'a.tscn',
        nodePath: 'Body',
        newScenePath: 'body',
      });
      assert.deepEqual(
        asArray(get(saved, 'notRetargeted')).map((row) => [get(row, 'animation'), get(row, 'reason')]),
        [['a0', behindTheLink('res://shared/walk.tres', 'res://shared/')]],
        JSON.stringify(saved),
      );
      assert.equal(get(saved, 'retargeted'), undefined, JSON.stringify(saved));
      assert.equal(readFileSync(join(at.outside, 'walk.tres'), 'utf8'), walk);
    },
  );
}

export async function testAnAnimationReachedByALinkInsideIsSaved(): Promise<void> {
  await withLinksOut(
    'animation through a link inside',
    {
      files: {
        'a.tscn': playingScene(['res://inner/walk.tres']),
        'real/walk.tres': animationFile('walk', 'Body/Arm:position'),
      },
    },
    (real) => linkTo(join(real, 'real'), join(real, 'inner')),
    async (at) => {
      const moved = await at.call('scene_node', {
        op: 'reparent',
        scenePath: 'a.tscn',
        nodePath: 'Body/Arm',
        newParentPath: '.',
      });
      assert.deepEqual(
        asArray(get(moved, 'retargeted')).map((row) => [get(row, 'animation'), get(row, 'to')]),
        [['a0', 'Arm:position']],
        JSON.stringify(moved),
      );
      assert.equal(get(moved, 'notRetargeted'), undefined, JSON.stringify(moved));
      assert.ok(
        at.fileOf('real/walk.tres').includes('NodePath("Arm:position")'),
        at.fileOf('real/walk.tres'),
      );
    },
  );
}

export async function testAnAnimationReachedByALinkBackInIsSaved(): Promise<void> {
  await withLinksOut(
    'animation through a link back in',
    {
      files: {
        'a.tscn': playingScene(['res://shared/back/walk.tres']),
        'real/walk.tres': animationFile('walk', 'Body/Arm:position'),
      },
    },
    (real, outside) =>
      linkTo(outside, join(real, 'shared')) && linkTo(join(real, 'real'), join(outside, 'back')),
    async (at) => {
      const moved = await at.call('scene_node', {
        op: 'reparent',
        scenePath: 'a.tscn',
        nodePath: 'Body/Arm',
        newParentPath: '.',
      });
      assert.deepEqual(
        asArray(get(moved, 'retargeted')).map((row) => [get(row, 'animation'), get(row, 'to')]),
        [['a0', 'Arm:position']],
        JSON.stringify(moved),
      );
      assert.equal(get(moved, 'notRetargeted'), undefined, JSON.stringify(moved));
      assert.ok(
        at.fileOf('real/walk.tres').includes('NodePath("Arm:position")'),
        at.fileOf('real/walk.tres'),
      );
    },
  );
}

function reasonsFor(answer: unknown, scenePath: string): string[] {
  return asArray(get(answer, 'notFollowed') ?? [])
    .filter((row) => get(row, 'scenePath') === scenePath)
    .map((row) => String(get(row, 'reason')));
}

export async function testOneAnimationUnderTwoSpellingsIsSavedAndTheLinkOutKeepsItsSentence(): Promise<void> {
  await withLinksOut(
    'animation under two spellings',
    {
      files: {
        'a.tscn': playingScene(['res://shared/back/walk.tres', 'res://real/walk.tres']),
        'real/walk.tres': animationFile('walk', 'Body/Arm:position'),
      },
    },
    (real, outside) =>
      linkTo(outside, join(real, 'shared')) && linkTo(join(real, 'real'), join(outside, 'back')),
    async (at) => {
      const moved = await at.call('scene_node', {
        op: 'reparent',
        scenePath: 'a.tscn',
        nodePath: 'Body/Arm',
        newParentPath: '.',
      });
      assert.deepEqual(
        asArray(get(moved, 'retargeted')).map((row) => [get(row, 'animation'), get(row, 'to')]),
        [
          ['a0', 'Arm:position'],
          ['a1', 'Arm:position'],
        ],
        JSON.stringify(moved),
      );
      assert.ok(at.fileOf('real/walk.tres').includes('NodePath("Arm:position")'));
      assert.deepEqual(reasonsFor(moved, 'res://shared/'), [LINK_OUT_LEFT], JSON.stringify(moved));
    },
  );
}

const WALK_LIBRARY =
  '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_walk"]\n' +
  'resource_name = "walk"\nlength = 1.0\n\n[resource]\n_data = {\n&"walk": SubResource("Animation_walk")\n}\n';

const STATE_MACHINE = '[gd_resource type="AnimationNodeStateMachine" format=3]\n\n[resource]\n';

function playerOf(library: string): string {
  return (
    `[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="${library}" id="1_lib"]\n\n` +
    '[node name="A" type="Node3D"]\n\n[node name="Player" type="AnimationPlayer" parent="."]\n' +
    'libraries = {&"": ExtResource("1_lib")}\n'
  );
}

export async function testAFileBesideTheSceneBehindALinkOutIsNotWritten(): Promise<void> {
  const nav =
    '[gd_scene format=3]\n\n[ext_resource type="NavigationMesh" path="res://shared/mesh.tres" id="1_mesh"]\n\n' +
    '[node name="Nav" type="Node3D"]\n\n[node name="Region" type="NavigationRegion3D" parent="."]\n' +
    'navigation_mesh = ExtResource("1_mesh")\n';
  const mesh = '[gd_resource type="NavigationMesh" format=3]\n\n[resource]\n';
  await withLinksOut(
    'file beside the scene behind a link out',
    {
      files: {
        'a.tscn': playerOf('res://shared/anims.tres'),
        'b.tscn': playerOf('res://link/anims.tres'),
        'nav.tscn': nav,
        'sm.tscn':
          '[gd_scene format=3]\n\n[ext_resource type="AnimationNodeStateMachine" path="res://shared/sm.tres" id="1_sm"]\n\n' +
          '[node name="A" type="Node3D"]\n\n[node name="Tree" type="AnimationTree" parent="."]\ntree_root = ExtResource("1_sm")\n',
        'real/anims.tres': WALK_LIBRARY,
        'c.tscn': playerOf('res://shared/back/anims2.tres'),
        'd.tscn': playerOf('res://shared/back/again/anims.tres'),
        'navback.tscn': nav.replace('res://shared/mesh.tres', 'res://shared/back/mesh.tres'),
        'real/anims2.tres': WALK_LIBRARY,
        'real/mesh.tres': mesh,
      },
      outside: {
        'anims.tres': WALK_LIBRARY,
        'mesh.tres': mesh,
        'sm.tres': STATE_MACHINE,
        'deeper/anims.tres': WALK_LIBRARY,
      },
    },
    (real, outside) =>
      linkTo(outside, join(real, 'shared')) &&
      linkTo(join(real, 'real'), join(real, 'link')) &&
      linkTo(join(real, 'real'), join(outside, 'back')) &&
      linkTo(join(outside, 'deeper'), join(real, 'real', 'again')),
    async (at) => {
      const trackOn = (scenePath: string): Record<string, unknown> => ({
        op: 'add_track',
        scenePath,
        playerNodePath: 'Player',
        animationName: 'walk',
        track: {
          type: 'property',
          nodePath: '.',
          property: 'position',
          keyframes: [{ time: 0, value: { x: 1, y: 2, z: 3 } }],
        },
      });
      const scene = at.fileOf('a.tscn');
      const refusedTrack = await at.say('scene_animation', trackOn('res://a.tscn'));
      assert.ok(
        refusedTrack.includes(behindTheLink('res://shared/anims.tres', 'res://shared/')),
        refusedTrack,
      );
      assert.equal(readFileSync(join(at.outside, 'anims.tres'), 'utf8'), WALK_LIBRARY);
      assert.equal(at.fileOf('a.tscn'), scene);

      const walk = { scenePath: 'res://a.tscn', playerNodePath: 'Player', animationName: 'walk' };
      const library = behindTheLink('res://shared/anims.tres', 'res://shared/');
      for (const args of [
        { op: 'create', ...walk, animationName: 'run' },
        { op: 'set', ...walk, length: 2 },
        { op: 'rename', ...walk, newName: 'stroll' },
        { op: 'remove', ...walk },
        { op: 'remove_track', ...walk, track: { type: 'property', nodePath: '.', property: 'position' } },
      ]) {
        const said = await at.say('scene_animation', args);
        assert.ok(said.includes(library), `${args.op}: ${said}`);
      }
      const machine = await at.say('scene_animation', {
        op: 'add_state',
        scenePath: 'res://sm.tscn',
        animTreePath: 'Tree',
        stateName: 'Walk',
        animationName: 'walk',
      });
      assert.ok(machine.includes(behindTheLink('res://shared/sm.tres', 'res://shared/')), machine);
      assert.equal(readFileSync(join(at.outside, 'sm.tres'), 'utf8'), STATE_MACHINE);
      assert.equal(at.fileOf('a.tscn'), scene);

      const navScene = at.fileOf('nav.tscn');
      const baked = await at.say('scene_node', {
        op: 'bake_navigation',
        scenePath: 'res://nav.tscn',
        nodePath: 'Region',
      });
      assert.ok(baked.includes(behindTheLink('res://shared/mesh.tres', 'res://shared/')), baked);
      assert.equal(readFileSync(join(at.outside, 'mesh.tres'), 'utf8'), mesh);
      assert.equal(at.fileOf('nav.tscn'), navScene);

      const inside = await at.call('scene_animation', trackOn('res://b.tscn'));
      assert.equal(get(inside, 'trackIndex'), 0, JSON.stringify(inside));
      assert.ok(at.fileOf('real/anims.tres').includes('tracks/0/path'), at.fileOf('real/anims.tres'));

      const back = await at.call('scene_animation', trackOn('res://c.tscn'));
      assert.equal(get(back, 'trackIndex'), 0, JSON.stringify(back));
      assert.ok(at.fileOf('real/anims2.tres').includes('tracks/0/path'), at.fileOf('real/anims2.tres'));
      const bakedBack = await at.call('scene_node', {
        op: 'bake_navigation',
        scenePath: 'res://navback.tscn',
        nodePath: 'Region',
      });
      assert.equal(get(bakedBack, 'savedTo'), 'res://shared/back/mesh.tres', JSON.stringify(bakedBack));
      const again = await at.say('scene_animation', trackOn('res://d.tscn'));
      assert.ok(again.includes('leads out of the project through the link res://'), again);
      assert.equal(readFileSync(join(at.outside, 'deeper', 'anims.tres'), 'utf8'), WALK_LIBRARY);
    },
  );
}
