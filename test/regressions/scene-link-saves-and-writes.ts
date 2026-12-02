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
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { exitOf } from '../../src/alive.js';
import { planFileMove } from '../../src/file-move.js';
import { runImport } from '../../src/headless.js';
import { EDITOR_CALLS } from '../../src/headless-operations.js';
import { insideProject, linkOutOf, resolveWithinProject } from '../../src/paths.js';
import { applyRewrites } from '../../src/rename.js';
import { renameSymbol } from '../../src/rename-symbol.js';
import { projectSourceOf } from '../../src/server/profile.js';
import { scriptsToDiagnose } from '../../src/server/script-diagnostics.js';
import { spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import { casesOutOfPath } from '../../src/test-selection.js';
import { TOOL_SPECS } from '../../src/tool-definitions.js';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent } from '../support/json-rpc.js';
import { moveProject } from '../support/regression/move-projects.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import {
  engineSaying,
  NO_LANGUAGE_SERVER,
  renameProject,
  renameReadings,
} from '../support/regression/rename-projects.js';
import {
  deskKin,
  followedOf,
  LINK_OUT_LEFT,
  lampParent,
  linksLeft,
  renameTheTop,
  withLinksOut,
} from '../support/regression/scene-link-fixtures.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import {
  LINKED_DESK,
  linkTo,
  requiredOf,
  schemaOf,
  tmpDir,
  writeTree,
} from '../support/regression/scene-trees.js';
import { type ToolCall, withStdioServer } from '../support/regression/stdio-server.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/** One value track of an animation on [path]. */
function linkedTrack(path: string): string {
  return (
    'tracks/0/type = "value"\ntracks/0/imported = false\ntracks/0/enabled = true\n' +
    `tracks/0/path = NodePath("${path}")\ntracks/0/interp = 1\ntracks/0/loop_wrap = true\n` +
    'tracks/0/keys = {"times": PackedFloat32Array(0, 1), "transitions": PackedFloat32Array(1, 1), "update": 0, "values": [Vector3(0, 0, 0), Vector3(1, 1, 1)]}\n'
  );
}

/** An Animation kept in a .tres of its own, named [name], with one track on [path]. */
function animationFile(name: string, path: string): string {
  return `[gd_resource type="Animation" format=3]\n\n[resource]\nresource_name = "${name}"\nlength = 1.0\n${linkedTrack(path)}`;
}

/**
 * A scene holding Body and Body/Arm, the second unique when [unique], and an AnimationPlayer playing
 * each of [animations], a res:// path to an Animation file, from one library.
 */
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

/**
 * An edit asked through a file link inside the project writes the file the link leads to and
 * leaves the link a link, so the scenes naming either path are followed.
 */
export async function testAnEditThroughAFileLinkKeepsTheLinkAndFollowsBothPaths(): Promise<void> {
  await editThroughAFileLink('edit through a file link', false);
}

/**
 * With the project opened through a junction to its folder, a file link naming its target by the
 * real folder is still written through, so the link stays a link and both scenes are followed.
 */
export async function testAFileLinkSpeltByTheRealFolderKeepsItsLinkThroughAJunction(): Promise<void> {
  await editThroughAFileLink('file link through a junction', true);
}

/**
 * Renames desk.tscn's Top through copy.tscn, a file link to desk.tscn by the project's real
 * folder, with the project opened through a junction when [through], and checks what is left.
 */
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

/**
 * A scene saved through a file link to a file not named as a scene is saved in the asked format
 * into that file. The link stays one, the file keeps its uid and nothing else is left beside it.
 */
export async function testASaveThroughAFileLinkToAnotherNameKeepsTheLink(): Promise<void> {
  const room = LINKED_DESK.replace('[gd_scene format=3]', '[gd_scene format=3 uid="uid://droomhw2x"]');
  await withLinksOut(
    'save through a file link to another name',
    { files: { 'room.txt': room } },
    (real) => linkTo(join(real, 'room.txt'), join(real, 'room.tscn'), 'file'),
    async (at) => {
      const before = readdirSync(at.real).toSorted();
      // The text, so that a refusal says why.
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

/** A project the server is given through a junction still names its own link out and follows inside. */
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

/** The sentence the addon gives a file behind [link]. */
function behindTheLink(file: string, link: string): string {
  return `${file} leads out of the project through the link ${link}, and only what is inside the project is written here.`;
}

/** Writes outside/stride.res, a binary Animation with one track on Body/Arm:position, by an engine. */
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

/**
 * The follower's save leaves each animation or library kept in a file of its own behind a link out,
 * a .tres and a binary .res alike, puts its track back, and says why. home.tres inside is saved.
 */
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

/** A branch saved as its own scene leaves an animation behind a link out the same way. */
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

/** An animation file a junction to a folder of the project reaches is saved, since it is inside. */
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

/** The follower saves an animation reached through a link out and then a link back into the project. */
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

/**
 * The addon judges a path under a link out by where it ends: back inside the project is inside,
 * and out again, a ring, and a link whose target is gone are judged as the server's gate judges them.
 */
export function testTheAddonJudgesALinkChainByWhereItEnds(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('link chain regression skipped (Godot not found)');
    return;
  }
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-chain-'));
  const project = join(sandbox, 'project');
  const outside = join(sandbox, 'outside');
  try {
    cpSync('src/godot/addons/gdharness_editor', join(project, 'addons', 'gdharness_editor'), {
      recursive: true,
    });
    writeTree(project, { 'project.godot': 'config_version=5\n', 'real/a.tres': '', 'other/b.tres': '' });
    writeTree(outside, { 'c.tres': '', 'deeper/d.tres': '' });
    const links: [string, string][] = [
      [outside, join(project, 'shared')],
      [join(project, 'real'), join(outside, 'back')],
      [join(outside, 'deeper'), join(project, 'real', 'again')],
      [join(project, 'nowhere'), join(project, 'real', 'hole')],
      [join(outside, 'loop2'), join(outside, 'loop1')],
      [join(outside, 'loop1'), join(outside, 'loop2')],
      [join(outside, 'nowhere'), join(outside, 'gone')],
    ];
    for (const [target, at] of links) {
      symlinkSync(target, at, 'junction');
    }
    const paths = [
      'res://shared/back/a.tres',
      'res://shared/c.tres',
      'res://shared/back/again/d.tres',
      'res://shared/loop1/x.tres',
      'res://shared/gone/x.tres',
      'res://shared/back/hole/x.tres',
      'res://other/b.tres',
      'res://shared/',
    ];
    writeFileSync(
      join(project, 'runner.gd'),
      [
        'extends SceneTree',
        '',
        'const GdhSceneFile = preload("res://addons/gdharness_editor/scene_file.gd")',
        '',
        '',
        'func _init() -> void:',
        '\tvar links: PackedStringArray = ["res://shared/"]',
        `\tvar paths: Array[String] = ${JSON.stringify(paths)}`,
        '\tvar refused: Array[bool] = []',
        '\tfor path: String in paths:',
        '\t\trefused.append(not GdhSceneFile.out_through_link(path, links).is_empty())',
        '\tprint("CHAIN " + JSON.stringify(refused))',
        '\tquit(0)',
        '',
      ].join('\n'),
    );
    const run = spawnSyncHidden(godotPath, ['--headless', '--path', project, '--script', 'res://runner.gd'], {
      encoding: 'utf8',
      timeout: 120000,
    });
    const said = `${run.stdout}\n${run.stderr}`;
    const answered = /CHAIN (\[.*\])/.exec(said)?.[1];
    assert.ok(answered !== undefined, said);
    assert.deepEqual(
      JSON.parse(answered),
      // The dangling link inside the chain (hole) is refused: the engine cannot read where it points.
      [false, true, true, true, true, true, false, true],
      `${paths.join(' ')}: ${said}`,
    );
  } finally {
    sweep(sandbox);
  }
}

/**
 * The project is opened through one spelling of its folder (a substituted drive here, a short 8.3
 * name on a runner whose temp folder has one) while the engine reads a link's target in another. A
 * path out through a link and back into the project is inside, and one that stays out is outside.
 */
export function testTheAddonJudgesALinkChainWhereTheProjectIsSpeltAnotherWay(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('link chain spelling regression skipped (Godot not found)');
    return;
  }
  if (process.platform !== 'win32') {
    console.log('link chain spelling regression skipped (a drive substitution is Windows only)');
    return;
  }
  const letter = 'WVUTSRQPONMLKJIHGF'.split('').find((candidate) => !existsSync(`${candidate}:/`));
  if (letter === undefined) {
    console.log('link chain spelling regression skipped (no free drive letter)');
    return;
  }
  const drive = `${letter}:`;
  const sandbox = chainSandbox();
  let mapped = false;
  try {
    mapped = spawnSyncHidden('subst', [drive, sandbox], { encoding: 'utf8' }).status === 0;
    if (!mapped) {
      console.log('link chain spelling regression skipped (the platform refused a drive substitution)');
      return;
    }
    const project = `${drive}/project`;
    const outside = `${drive}/outside`;
    symlinkSync(outside, `${project}/shared`, 'junction');
    symlinkSync(`${project}/real`, `${outside}/back`, 'junction');
    assert.deepEqual(
      chainJudged(godotPath, project, ['res://shared/back/a.tres', 'res://shared/c.tres']),
      [false, true],
      'back into the project is inside, and c.tres is outside',
    );
  } finally {
    if (mapped) {
      spawnSyncHidden('subst', [drive, '/d'], { encoding: 'utf8' });
    }
    sweep(sandbox);
  }
}

/**
 * Which of [paths], res:// paths below the link `res://shared/`, the addon of the project at
 * [project] refuses, run in an engine opened on [project] as it is spelt there.
 */
function chainJudged(godotPath: string, project: string, paths: readonly string[]): boolean[] {
  writeFileSync(
    `${project}/runner.gd`,
    [
      'extends SceneTree',
      '',
      'const GdhSceneFile = preload("res://addons/gdharness_editor/scene_file.gd")',
      '',
      '',
      'func _init() -> void:',
      '\tvar links: PackedStringArray = ["res://shared/"]',
      `\tvar paths: Array[String] = ${JSON.stringify(paths)}`,
      '\tvar refused: Array[bool] = []',
      '\tfor path: String in paths:',
      '\t\trefused.append(not GdhSceneFile.out_through_link(path, links).is_empty())',
      '\tprint("JUDGED " + JSON.stringify(refused))',
      '\tquit(0)',
      '',
    ].join('\n'),
  );
  const run = spawnSyncHidden(godotPath, ['--headless', '--path', project, '--script', 'res://runner.gd'], {
    encoding: 'utf8',
    timeout: 120000,
  });
  const said = `${run.stdout}\n${run.stderr}`;
  const answered = /JUDGED (\[.*\])/.exec(said)?.[1];
  assert.ok(answered !== undefined, said);
  return asArray(JSON.parse(answered)).map(Boolean);
}

/** A project to judge link chains in: the addon, a.tres in real/, and outside/ beside it. */
function chainSandbox(): string {
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-spelling-'));
  writeTree(join(sandbox, 'project'), { 'project.godot': 'config_version=5\n', 'real/a.tres': '' });
  writeTree(join(sandbox, 'outside'), { 'c.tres': '' });
  cpSync('src/godot/addons/gdharness_editor', join(sandbox, 'project', 'addons', 'gdharness_editor'), {
    recursive: true,
  });
  return sandbox;
}

/**
 * The project is opened through a link to its folder, as a temp folder reached through /private is
 * on macOS, and the links name the project by that spelling. Back into the project is inside.
 */
export function testTheAddonJudgesALinkChainWhereTheProjectIsOpenedThroughALink(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('link chain open-through-a-link regression skipped (Godot not found)');
    return;
  }
  const sandbox = chainSandbox();
  try {
    const opened = join(sandbox, 'opened');
    symlinkSync(join(sandbox, 'project'), opened, 'junction');
    symlinkSync(join(sandbox, 'outside'), join(opened, 'shared'), 'junction');
    symlinkSync(join(opened, 'real'), join(sandbox, 'outside', 'back'), 'junction');
    assert.deepEqual(
      chainJudged(godotPath, opened, ['res://shared/back/a.tres', 'res://shared/c.tres']),
      [false, true],
      'back into the project is inside, and c.tres is outside',
    );
  } finally {
    sweep(sandbox);
  }
}

/**
 * A link whose target does not exist is a chain that cannot be followed, whether or not the platform
 * names the missing target when asked where the link points.
 */
export function testALinkToAMissingTargetIsAChainThatCannotBeFollowed(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('missing link target regression skipped (Godot not found)');
    return;
  }
  const sandbox = chainSandbox();
  try {
    const project = join(sandbox, 'project');
    symlinkSync(join(sandbox, 'outside'), join(project, 'shared'), 'junction');
    try {
      symlinkSync(join(project, 'nowhere'), join(sandbox, 'outside', 'ghost'), 'dir');
    } catch {
      console.log('missing link target regression skipped (the platform refused a link)');
      return;
    }
    assert.deepEqual(
      chainJudged(godotPath, project, ['res://shared/ghost/x.tres', 'res://shared/c.tres']),
      [true, true],
      'a link into a folder that is not there is refused, though its target is inside the project',
    );
  } finally {
    sweep(sandbox);
  }
}

/**
 * A path that runs through more links than the addon follows is refused for that reason, not as one
 * that leads out, whether it would have ended inside the project or outside. At the limit it is judged.
 */
export function testALinkChainTooLongToFollowIsNotSaidToLeadOut(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('long link chain regression skipped (Godot not found)');
    return;
  }
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-long-chain-'));
  const project = join(sandbox, 'project');
  const outside = join(sandbox, 'outside');
  try {
    cpSync('src/godot/addons/gdharness_editor', join(project, 'addons', 'gdharness_editor'), {
      recursive: true,
    });
    writeTree(project, { 'project.godot': 'config_version=5\n', 'real/a.tres': '' });
    writeTree(outside, { 'c.tres': '' });
    // shared leads out, and self in outside leads back to the project, so each pair is two links.
    symlinkSync(outside, join(project, 'shared'), 'junction');
    symlinkSync(project, join(outside, 'self'), 'junction');
    symlinkSync(project, join(project, 'loopback'), 'junction');
    const pairs = (count: number): string => 'shared/self/'.repeat(count);
    const paths = [
      `res://${pairs(20)}real/a.tres`,
      `res://loopback/${pairs(20)}real/a.tres`,
      `res://${pairs(20)}shared/c.tres`,
      `res://${pairs(1)}shared/c.tres`,
    ];
    writeFileSync(
      join(project, 'runner.gd'),
      [
        'extends SceneTree',
        '',
        'const GdhSceneFile = preload("res://addons/gdharness_editor/scene_file.gd")',
        '',
        '',
        'func _init() -> void:',
        '\tvar links: PackedStringArray = ["res://shared/", "res://loopback/"]',
        `\tvar paths: Array[String] = ${JSON.stringify(paths)}`,
        '\tvar said: Array[String] = []',
        '\tfor given: String in paths:',
        '\t\tsaid.append(GdhSceneFile.out_through_link(given, links))',
        '\tprint("LONG " + JSON.stringify(said))',
        '\tquit(0)',
        '',
      ].join('\n'),
    );
    const run = spawnSyncHidden(godotPath, ['--headless', '--path', project, '--script', 'res://runner.gd'], {
      encoding: 'utf8',
      timeout: 120000,
    });
    const output = `${run.stdout}\n${run.stderr}`;
    const answered = /LONG (\[.*\])/.exec(output)?.[1];
    assert.ok(answered !== undefined, output);
    const said = asArray(JSON.parse(answered)).map(String);
    // 40 links ending inside: judged and kept. 41 ending inside: too long, and not said to lead out.
    assert.equal(said[0], '', output);
    assert.match(said[1] ?? '', /cannot be followed to the end/, `41 links ending inside: ${said[1]}`);
    assert.doesNotMatch(said[1] ?? '', /leads out of the project through/, said[1] ?? '');
    assert.match(said[2] ?? '', /cannot be followed to the end/, `41 links ending outside: ${said[2]}`);
    assert.match(
      said[3] ?? '',
      /leads out of the project through the link/,
      `3 links ending outside: ${said[3]}`,
    );
  } finally {
    sweep(sandbox);
  }
}

/**
 * A scene that links give two paths, one through a link out that comes back in, is followed once
 * under the path that passes through no link: named once in followed, its dropped value listed once.
 */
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

/** The reasons of the notFollowed rows of [answer] for [scenePath]. */
function reasonsFor(answer: unknown, scenePath: string): string[] {
  return asArray(get(answer, 'notFollowed') ?? [])
    .filter((row) => get(row, 'scenePath') === scenePath)
    .map((row) => String(get(row, 'reason')));
}

/**
 * One animation file named by two spellings in one library is saved, and the follower reads no
 * scene behind the link out, which keeps its sentence.
 */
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

/**
 * A node renamed or deleted in a scene is followed into a scene instancing one that inherits it,
 * where the instance's root is the changed scene's root under another scene's name.
 */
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

    // Arm becomes an instance of its own scene, whose children level.tscn keeps a value on only
    // while that instance is editable there too.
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

/** A project beside a folder of `o.gd` and `b.res` that a junction `shared` and a file link reach. */
function projectLinkedOut(project: string): { outside: string; fileLinked: boolean } {
  const outside = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-outside-'));
  writeTree(outside, {
    'o.gd': 'class_name Shared\nextends Node\nvar t: Told = null\nconst G = "res://game.gd"\n',
    'p.gd': 'extends Node\nvar t: Told = null\n',
    'b.res': 'RSCN res://game.gd',
  });
  symlinkSync(outside, join(project, 'shared'), 'junction');
  let fileLinked = true;
  try {
    symlinkSync(join(outside, 'p.gd'), join(project, 'linked.gd'), 'file');
  } catch {
    fileLinked = false;
  }
  return { outside, fileLinked };
}

/** What a rename and a move do about a link out of the project: read nothing behind it, change nothing, name it. */
export async function testARenameLeavesAloneWhatLiesBehindALinkOutOfTheProject(): Promise<void> {
  const project = renameProject();
  const moving = moveProject();
  const { outside, fileLinked } = projectLinkedOut(project);
  try {
    const before = (name: string): string => readFileSync(join(outside, name), 'utf8');
    const kept = { o: before('o.gd'), p: before('p.gd') };
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol: 'Told',
        newName: 'Phrasing',
        newScriptPath: null,
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(outcome.ok, `the rename was refused: ${JSON.stringify(outcome)}`);
    const { changed } = renameReadings(outcome.report);
    assert.ok(changed.includes('res://told.gd:1'), `the rename ran: ${JSON.stringify(changed)}`);
    applyRewrites(outcome.rewrites);
    assert.deepEqual([before('o.gd'), before('p.gd')], [kept.o, kept.p], 'nothing behind a link is written');
    const ignored = asArray(get(outcome.report, 'leftAlone')).filter(
      (one) => text(get(one, 'kind')) === 'ignored',
    );
    const named = (path: string): unknown[] => ignored.filter((one) => get(one, 'file') === path);
    assert.equal(named('res://shared/').length, 1, JSON.stringify(ignored));
    assert.match(text(get(named('res://shared/')[0], 'why')), /a link that leads out of the project/);
    assert.equal(named('res://shared/o.gd').length, 0, 'nothing behind the link is listed');
    if (fileLinked) {
      assert.equal(named('res://linked.gd').length, 1, 'a file link out is named too');
    } else {
      console.log('  skipped the file link: the platform refuses one');
    }

    symlinkSync(outside, join(moving, 'shared'), 'junction');
    const move = planFileMove(moving, join(moving, 'game.gd'), join(moving, 'moved_game.gd'));
    assert.ok(move.ok, `the move was refused: ${JSON.stringify(move)}`);
    const said = asArray(get(move.report, 'leftAlone')).map((one) => text(get(one, 'file')));
    assert.deepEqual(
      said.filter((file) => file.startsWith('res://shared')),
      ['res://shared/'],
      'the link is named once and no binary resource behind it',
    );
    assert.equal(before('o.gd'), kept.o, 'the move wrote nothing behind the link');

    const behind = planFileMove(project, join(project, 'shared', 'o.gd'), join(project, 'o.gd'));
    assert.ok(!behind.ok, 'a file behind a link is not moved');
    assert.match(behind.reason, /shared[\\/]o\.gd is not inside the project\./);
    assert.ok(existsSync(join(outside, 'o.gd')), 'and stays where it is');
    const own = planFileMove(project, project, join(project, 'elsewhere'));
    assert.ok(
      !own.ok && own.reason.includes('The project directory itself cannot be moved'),
      'the folder itself',
    );

    const symbol = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'shared', 'o.gd'),
        symbol: 'Shared',
        newName: 'Common',
        newScriptPath: null,
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(!symbol.ok, 'a script behind a link is not renamed');
    assert.match(symbol.reason, /shared[\\/]o\.gd is not inside the project\./);
    assert.doesNotMatch(symbol.reason, /\.gdignore|project\.godot|starts with a dot/);
    assert.equal(before('o.gd'), kept.o);

    mkdirSync(join(project, 'held'));
    symlinkSync(outside, join(project, 'held', 'far'), 'junction');
    const heldRefused = scriptsToDiagnose(project, 'res://held');
    assert.ok(
      !heldRefused.ok && heldRefused.reason.includes('held/far is a link that leads out of the project'),
      JSON.stringify(heldRefused),
    );
    assert.deepEqual(scriptsToDiagnose(project, 'res://shared'), { ok: true, value: null });

    mkdirSync(join(project, 'real'));
    symlinkSync(join(project, 'real'), join(project, 'inner'), 'junction');
    assert.equal(linkOutOf(project, join(project, 'shared', 'o.gd')), 'res://shared/');
    assert.equal(linkOutOf(project, join(project, 'inner', 'i.gd')), null);
    assert.equal(linkOutOf(project, join(outside, 'o.gd')), null);
    if (fileLinked) {
      assert.equal(linkOutOf(project, join(project, 'linked.gd')), 'res://linked.gd');
    }
  } finally {
    sweep(project, moving, outside);
  }
}

/** A project with a folder, a file and a gone-target link out, and one that stays inside. */
function namedPathProject(): { project: string; outside: string; fileLinks: boolean } {
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-named-'));
  const project = join(sandbox, 'project');
  const outside = join(sandbox, 'outside');
  writeTree(project, {
    'project.godot': 'config_version=5\n',
    'a.gd': 'extends Node\n',
    'real/r.gd': 'extends Node\n',
    'linked.gdx/x.gd': 'extends Node\n',
  });
  writeTree(outside, { 'o.gd': 'extends Node\n', 'tool/plugin.cfg': '[plugin]\n' });
  const junction = (target: string, name: string): void => {
    symlinkSync(target, join(project, name), 'junction');
  };
  junction(join(project, 'real'), 'link');
  junction(outside, 'shared');
  junction(join(project, 'real', 'old'), 'gone');
  junction(join(outside, 'later'), 'later');
  junction(join(project, 'ring2'), 'ring1');
  junction(join(project, 'ring1'), 'ring2');
  junction(join(project, 'real'), 'my link');
  junction(outside, 'out link');
  symlinkSync(join(project, 'real'), join(outside, 'back'), 'junction');
  // The project named through a link of its own.
  symlinkSync(project, join(sandbox, 'alias'), 'junction');
  mkdirSync(join(project, 'addons'));
  junction(join(outside, 'tool'), join('addons', 'tool'));
  let fileLinks = true;
  try {
    symlinkSync(join(outside, 'o.gd'), join(project, 'linked.gd'), 'file');
    symlinkSync(join(outside, 'made.gd'), join(project, 'made.gd'), 'file');
  } catch {
    fileLinks = false;
  }
  return { project, outside, fileLinks };
}

/** A path the server's own code names is refused where it leads out through a link, and one for the engine is not. */
export async function testANamedPathBehindALinkOutIsRefused(): Promise<void> {
  const { project, outside, fileLinks } = namedPathProject();
  try {
    const refusal = (given: string, link: string): string =>
      `Path '${given}' leads out of the project through the link ${link}, and only what is inside the project is taken here.`;
    const reasonOf = (given: string, options?: { root?: boolean }): string => {
      const found = resolveWithinProject(project, given, options);
      return found.ok ? `accepted ${found.absolutePath}` : found.reason;
    };
    assert.equal(reasonOf('res://shared/o.gd'), refusal('res://shared/o.gd', 'res://shared/'));
    assert.equal(reasonOf('res://shared', { root: true }), refusal('res://shared', 'res://shared/'));
    const absolute = join(project, 'shared', 'o.gd');
    assert.equal(reasonOf(absolute), refusal(absolute, 'res://shared/'));
    assert.equal(reasonOf('res://shared/new/x.gd'), refusal('res://shared/new/x.gd', 'res://shared/'));
    if (fileLinks) {
      assert.equal(reasonOf('res://linked.gd'), refusal('res://linked.gd', 'res://linked.gd'));
      assert.equal(reasonOf('res://made.gd'), refusal('res://made.gd', 'res://made.gd'));
    } else {
      console.log('  skipped the file links: the platform refuses one');
    }
    assert.deepEqual(resolveWithinProject(project, 'res://linked.gdx/x.gd'), {
      ok: true,
      absolutePath: join(project, 'linked.gdx', 'x.gd'),
      relativePath: 'linked.gdx/x.gd',
    });
    assert.deepEqual(resolveWithinProject(project, 'res://link/r.gd'), {
      ok: true,
      absolutePath: join(project, 'link', 'r.gd'),
      relativePath: 'link/r.gd',
    });
    rmSync(join(project, 'real', 'old'), { recursive: true, force: true });
    assert.equal(resolveWithinProject(project, 'res://gone/x.gd').ok, true, 'a link whose target is gone');
    assert.equal(reasonOf('res://later/x.gd'), refusal('res://later/x.gd', 'res://later/'));
    assert.equal(reasonOf('res://later', { root: true }), refusal('res://later', 'res://later/'));
    assert.equal(linkOutOf(project, join(project, 'later', 'x.gd')), 'res://later/');
    assert.equal(resolveWithinProject(project, 'res://ring1/x.gd').ok, true, 'a ring of links');
    assert.equal(resolveWithinProject(project, 'res://shared/back/r.gd').ok, true, 'out and back in');
    assert.equal(resolveWithinProject(project, 'res://my link/r.gd').ok, true, 'a link with a space');
    assert.equal(reasonOf('res://out link/o.gd'), refusal('res://out link/o.gd', 'res://out link/'));

    // The project named through a link, and on Windows in another case, answers as under its real path.
    const named = [join(dirname(project), 'alias')];
    if (process.platform === 'win32') {
      named.push(project.toUpperCase());
    }
    for (const root of named) {
      for (const [given, options] of [
        ['res://ring1/x.gd', undefined],
        ['res://ring1', { root: true }],
        ['res://link/r.gd', undefined],
        ['res://gone/x.gd', undefined],
        ['res://shared/back/r.gd', undefined],
        ['res://my link/r.gd', undefined],
      ] as const) {
        const found = resolveWithinProject(root, given, options);
        assert.ok(found.ok, `${root} ${given}: ${JSON.stringify(found)}`);
      }
      const refused = resolveWithinProject(root, 'res://shared/o.gd');
      assert.ok(!refused.ok && refused.reason.includes('through the link res://shared/'), root);
    }

    for (const given of ['res://shared/o.gd', 'res://later/x.gd', 'addons/tool/plugin.cfg']) {
      const found = resolveWithinProject(project, given, { forTheEngine: true });
      assert.ok(found.ok, `${given}: ${JSON.stringify(found)}`);
    }
    assert.match(reasonOf('../outside/o.gd'), /resolves outside the project directory/);
    const stillRefused = resolveWithinProject(project, '../outside/o.gd', { forTheEngine: true });
    assert.ok(!stillRefused.ok && stillRefused.reason.includes('resolves outside the project directory'));

    assert.deepEqual(scriptsToDiagnose(project, 'res://shared'), { ok: true, value: null });
    const source = projectSourceOf(project);
    assert.equal(source('res://shared/o.gd'), null);
    assert.equal(source('res://a.gd'), 'extends Node\n');
    const split = casesOutOfPath(project, 'res://shared/o_test.gd:test_x', undefined);
    assert.ok(split.ok, JSON.stringify(split));
    assert.deepEqual(split.path, ['res://shared/o_test.gd']);

    await withStdioServer(
      async (call) => {
        const through = 'through the link res://shared/';
        const answers = [
          await call('script_diagnostics', { projectPath: project, scriptPath: 'res://shared/o.gd' }),
          await call('script_diagnostics', { projectPath: project, scriptPath: ['res://shared/o.gd'] }),
          await call('script_edit', {
            op: 'rename',
            projectPath: project,
            scriptPath: 'res://shared/o.gd',
            symbol: 'Shared',
            newName: 'Common',
          }),
          await call('project_search', { projectPath: project, query: 'extends', path: 'res://shared' }),
        ];
        for (const answer of answers) {
          assert.ok(answer.includes(through), answer);
        }
        // A ring of links under a project named through a link has no file to search, and no fault.
        const inARing = await call('project_search', {
          projectPath: join(dirname(project), 'alias'),
          query: 'extends',
          path: 'res://ring1/x.gd',
        });
        assert.match(inARing, /^There is nothing at res:\/\/ring1\/x\.gd to search\./, inARing);
        const kept = readdirSync(outside).toSorted();
        const moves = [
          await call('resource_edit', {
            op: 'move',
            projectPath: project,
            resourcePath: 'res://a.gd',
            newPath: 'res://shared/a.gd',
          }),
          await call('resource_edit', {
            op: 'move',
            projectPath: project,
            resourcePath: 'res://a.gd',
            newPath: 'res://later/a.gd',
          }),
          await call('script_edit', {
            op: 'rename',
            projectPath: project,
            scriptPath: 'res://a.gd',
            symbol: 'A',
            newName: 'B',
            newScriptPath: 'res://shared/a.gd',
          }),
        ];
        for (const [at, link] of [
          [0, 'res://shared/'],
          [1, 'res://later/'],
          [2, 'res://shared/'],
        ] as const) {
          const said = String(moves[at]);
          assert.ok(said.includes(`through the link ${link}`), said);
        }
        const fromBehind = [
          await call('resource_edit', {
            op: 'move',
            projectPath: project,
            resourcePath: 'res://shared/o.gd',
            newPath: 'res://moved.gd',
          }),
          await call('script_edit', {
            op: 'rename',
            projectPath: project,
            scriptPath: 'res://shared/o.gd',
            symbol: 'Shared',
            newName: 'Common',
          }),
        ];
        assert.ok(fromBehind[0]?.includes('through the link res://shared/'), String(fromBehind[0]));
        assert.ok(fromBehind[0]?.endsWith('Move it in the folder it lives in.'), String(fromBehind[0]));
        assert.ok(
          fromBehind[1]?.includes('Rename it in the project that holds the script.'),
          String(fromBehind[1]),
        );
        // Nothing is there through a link whose target is gone, so no remedy points at it.
        const fromGone = [
          await call('resource_edit', {
            op: 'move',
            projectPath: project,
            resourcePath: 'res://later/x.gd',
            newPath: 'res://moved.gd',
          }),
          await call('script_edit', {
            op: 'rename',
            projectPath: project,
            scriptPath: 'res://later/x.gd',
            symbol: 'X',
            newName: 'Y',
          }),
        ];
        for (const said of fromGone) {
          assert.ok(
            said.endsWith(
              "Path 'res://later/x.gd' leads out of the project through the link res://later/, and only what is inside the project is taken here.",
            ),
            said,
          );
        }
        const breakpoint = await call('debug_breakpoint', {
          op: 'set',
          projectPath: project,
          scriptPath: 'res://shared/o.gd',
          line: 1,
        });
        // The engine loads the script, so a breakpoint on one is held, with its line unchecked.
        assert.equal(
          get(JSON.parse(breakpoint) as unknown, 'lineNotChecked'),
          'Line 1 of res://shared/o.gd was not checked, since the script lies behind the link res://shared/, which leads out of the project.',
          breakpoint,
        );
        assert.ok(existsSync(join(project, 'a.gd')), 'a.gd stays where it was');
        assert.deepEqual(readdirSync(outside).toSorted(), kept, 'nothing was written outside');
        assert.deepEqual(kept, ['back', 'o.gd', 'tool']);

        const taken = [
          await call('project_export', {
            op: 'run',
            projectPath: project,
            preset: 'Windows',
            outputPath: 'res://shared/game.exe',
          }),
          await call('project_settings', {
            op: 'disable_plugin',
            projectPath: project,
            pluginName: 'tool',
          }),
        ];
        for (const answer of taken) {
          assert.doesNotMatch(answer, /through the link/, answer);
        }
        assert.match(taken[0] ?? '', /export_presets\.cfg/, `the export went past the path: ${taken[0]}`);
      },
      { GODOT_PATH: standInEngine() },
    );
    await aFileBehindALinkIsReadByTheEngine(project, outside);
  } finally {
    sweep(dirname(project));
  }
}

/** A value that makes an argument of the type [parameter] present, for a call refused before it is read. */
function placeholderFor(parameter: object | undefined): unknown {
  const choices: unknown = parameter === undefined ? undefined : Reflect.get(parameter, 'enum');
  if (Array.isArray(choices)) {
    return choices[0];
  }
  switch (parameter === undefined ? undefined : Reflect.get(parameter, 'type')) {
    case 'object': {
      // With the fields its schema requires, which the argument check asks for first.
      const fields = schemaOf(schemaOf(parameter)['properties']);
      return Object.fromEntries(
        requiredOf(schemaOf(parameter)).map((field) => [field, placeholderFor(schemaOf(fields[field]))]),
      );
    }
    case 'array':
      return [];
    case 'integer':
    case 'number':
      return 0;
    case 'boolean':
      return true;
    default:
      return 'x';
  }
}

/** What an `outside` folder holds, file by file, to compare before and after a refused write. */
function holdingOf(folder: string): string {
  return JSON.stringify(
    readdirSync(folder, { recursive: true })
      .map(String)
      .toSorted()
      .map((entry) => [
        entry,
        statSync(join(folder, entry)).isFile() ? readFileSync(join(folder, entry), 'utf8') : null,
      ]),
  );
}

/** Each op that writes a scene or a resource, with the arguments it needs, naming [scene] or [resource]. */
function writingCallsBehindTheLink(scene: string, resource: string): [string, Record<string, unknown>][] {
  const calls: [string, Record<string, unknown>][] = [];
  for (const [tool, ops] of Object.entries(EDITOR_CALLS)) {
    const spec = TOOL_SPECS.find((one) => one.name === tool);
    assert.ok(spec, `${tool} is a tool`);
    for (const [op] of Object.entries(ops).filter(([, [, effect]]) => effect === 'writes')) {
      const given: Record<string, unknown> = { op };
      for (const name of [...spec.requires, ...(spec.operations?.[op]?.requires ?? [])]) {
        given[name] = valueOfARequiredArgument(name, spec.parameters[name], { scene, resource });
      }
      delete given['projectPath'];
      calls.push([tool, given]);
    }
  }
  return calls;
}

/** The value a call gives the required argument [name]: the file it writes, or a placeholder. */
function valueOfARequiredArgument(
  name: string,
  parameter: object | undefined,
  files: { scene: string; resource: string },
): unknown {
  if (name === 'scenePath') {
    return files.scene;
  }
  return name === 'resourcePath' ? files.resource : placeholderFor(parameter);
}

/** A scene file that is itself a link out, and a project named through a link or in another case, are refused alike. */
async function theSameRefusalForAFileLinkAndANamedProject(
  call: ToolCall,
  where: { sandbox: string; project: string; fileLink: boolean },
): Promise<void> {
  const { sandbox, project, fileLink } = where;
  if (fileLink) {
    const said = await call('scene_create', {
      op: 'save',
      projectPath: project,
      scenePath: 'res://linked.tscn',
    });
    assert.ok(said.includes('through the link res://linked.tscn'), said);
  }
  const roots = [join(sandbox, 'alias')];
  if (process.platform === 'win32') {
    roots.push(project.toUpperCase());
  }
  for (const root of roots) {
    const said = await call('scene_create', {
      op: 'create',
      projectPath: root,
      scenePath: 'res://shared/s.tscn',
    });
    assert.ok(said.includes('through the link res://shared/'), `${root}: ${said}`);
  }
}

/**
 * Calls that name a file behind a link out only to read it, or a link back into the project, reach
 * the engine, which the stand-in engine's own refusal shows.
 */
async function theGatePassesWhatIsOnlyRead(call: ToolCall, project: string): Promise<void> {
  const add = { op: 'add', nodeName: 'N', nodeType: 'Node3D' };
  const passed: [string, Record<string, unknown>][] = [
    ['scene_create', { op: 'save_as', scenePath: 'res://shared/s.tscn', newPath: 'res://copy.tscn' }],
    ['scene_node', { ...add, scenePath: 'res://a.tscn', instancePath: 'res://shared/s.tscn' }],
    ['scene_node', { ...add, scenePath: 'res://link/in.tscn' }],
    ['scene_node', { ...add, scenePath: 'res://shared/back/in.tscn' }],
    ['scene_node', { op: 'get', scenePath: 'res://shared/s.tscn', nodePath: '.' }],
  ];
  for (const [name, args] of passed) {
    const said = await call(name, { projectPath: project, ...args });
    assert.match(said, /run_editor_tool failed/, `${name} ${JSON.stringify(args)}: ${said}`);
    assert.doesNotMatch(said, /through the link|does not take/, said);
  }
}

/**
 * Every op that writes a scene or a resource, and the script and import writes, are refused for a
 * file behind a link out of the project with no editor serving it, and every file outside is left
 * as it was. What a write only reads, and a link back into the project, pass.
 */
export async function testAWriteBehindALinkOutIsRefused(): Promise<void> {
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-write-link-'));
  const project = join(sandbox, 'project');
  const outside = join(sandbox, 'outside');
  const scene = '[gd_scene format=3]\n\n[node name="A" type="Node3D"]\n';
  writeTree(project, {
    'project.godot': 'config_version=5\n',
    'a.tscn': scene,
    'real/in.tscn': scene,
  });
  writeTree(outside, {
    's.tscn': scene,
    'r.tres': '[gd_resource type="Resource" format=3]\n\n[resource]\n',
    'o.gd': 'extends Node\n',
    'i.png': 'not a picture',
  });
  linkTo(outside, join(project, 'shared'));
  linkTo(join(project, 'real'), join(project, 'link'));
  linkTo(join(outside, 'later'), join(project, 'later'));
  linkTo(outside, join(project, 'my shared'));
  linkTo(join(project, 'real'), join(outside, 'back'));
  linkTo(project, join(sandbox, 'alias'));
  const fileLink = linkTo(join(outside, 's.tscn'), join(project, 'linked.tscn'), 'file');
  const kept = holdingOf(outside);
  try {
    await withStdioServer(
      async (call) => {
        const refused = async (name: string, args: Record<string, unknown>, link: string): Promise<void> => {
          const said = await call(name, { projectPath: project, ...args });
          assert.ok(said.includes(`through the link ${link}`), `${name} ${JSON.stringify(args)}: ${said}`);
          assert.doesNotMatch(said, /does not take/, said);
        };
        for (const [tool, given] of writingCallsBehindTheLink('res://shared/s.tscn', 'res://shared/r.tres')) {
          await refused(tool, given, 'res://shared/');
        }
        await refused('scene_create', { op: 'create', scenePath: 'res://shared/new.tscn' }, 'res://shared/');
        await refused('scene_create', { op: 'create', scenePath: 'res://later/new.tscn' }, 'res://later/');
        await refused('scene_create', { op: 'save', scenePath: 'res://shared/s.tscn' }, 'res://shared/');
        await refused(
          'script_edit',
          { op: 'modify', scriptPath: 'res://shared/o.gd', modifications: [] },
          'res://shared/',
        );
        await refused('script_edit', { op: 'create', scriptPath: 'res://shared/new.gd' }, 'res://shared/');
        await refused(
          'project_import',
          { op: 'set_options', resourcePath: 'res://shared/i.png', options: { mipmaps: true } },
          'res://shared/',
        );
        await refused(
          'scene_node',
          {
            op: 'save_branch',
            scenePath: 'res://a.tscn',
            nodePath: '.',
            newScenePath: 'res://shared/b.tscn',
          },
          'res://shared/',
        );
        await refused(
          'scene_create',
          { op: 'save_as', scenePath: 'res://a.tscn', newPath: 'res://shared/copy.tscn' },
          'res://shared/',
        );
        // The same file named another way: relative, through a space, a file link, and a project named
        // through a link or in another case.
        await refused(
          'scene_create',
          { op: 'create', scenePath: 'shared/../shared/s.tscn' },
          'res://shared/',
        );
        await refused(
          'scene_create',
          { op: 'create', scenePath: 'res://my shared/s.tscn' },
          'res://my shared/',
        );
        await theSameRefusalForAFileLinkAndANamedProject(call, { sandbox, project, fileLink });
        await theGatePassesWhatIsOnlyRead(call, project);
      },
      { GODOT_PATH: standInEngine() },
    );
    assert.equal(holdingOf(outside), kept, 'nothing outside was written');
  } finally {
    sweep(sandbox);
  }
}

/** An AnimationLibrary kept in a .tres of its own, holding the animation walk. */
const WALK_LIBRARY =
  '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_walk"]\n' +
  'resource_name = "walk"\nlength = 1.0\n\n[resource]\n_data = {\n&"walk": SubResource("Animation_walk")\n}\n';

/** An AnimationNodeStateMachine kept in a .tres of its own. */
const STATE_MACHINE = '[gd_resource type="AnimationNodeStateMachine" format=3]\n\n[resource]\n';

/** A plain absolute path inside the project is spelt as the folders list it, as one named through an alias is. */
export function testAnAbsolutePathInsideTheProjectIsSpeltAsTheDiskSpellsIt(): void {
  const project = tmpDir();
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n', 'real/r.gd': 'extends Node\n' });
    if (!existsSync(join(project, 'REAL', 'R.GD'))) {
      console.log('  skipped: this disk tells names apart by case');
      return;
    }
    const found = resolveWithinProject(project, join(project, 'REAL', 'R.GD'));
    assert.ok(found.ok, JSON.stringify(found));
    assert.equal(found.relativePath, 'real/r.gd');
    const named = resolveWithinProject(project, 'res://REAL/R.GD');
    assert.ok(
      named.ok && named.relativePath === 'REAL/R.GD',
      'a res:// path keeps the spelling it was given',
    );
  } finally {
    sweep(project);
  }
}

/**
 * A plain absolute path is respelt as the folders list it only where the platform names files in
 * any case. Elsewhere another case is another file, so a folder that is not there keeps the path as given.
 */
export function testAnAbsolutePathIsRespeltOnlyWhereCaseIsIgnored(): void {
  const project = tmpDir();
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n', 'Real/r.gd': 'extends Node\n' });
    const folderIgnoresCase = existsSync(join(project, 'real'));
    // Present with exactly this case: the same answer on both branches.
    for (const ignoring of [true, false]) {
      assert.equal(insideProject(project, join(project, 'Real', 'r.gd'), ignoring), 'Real/r.gd');
    }
    assert.equal(
      insideProject(project, join(project, 'real', 'new.gd'), false),
      'real/new.gd',
      'where case matters, a folder of another case is not the one named',
    );
    if (folderIgnoresCase) {
      assert.equal(insideProject(project, join(project, 'real', 'new.gd'), true), 'Real/new.gd');
    } else {
      console.log('  skipped the respelling branch: this disk tells names apart by case');
    }
  } finally {
    sweep(project);
  }
}

/** A scene whose AnimationPlayer Player plays the library kept at [library]. */
function playerOf(library: string): string {
  return (
    `[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="${library}" id="1_lib"]\n\n` +
    '[node name="A" type="Node3D"]\n\n[node name="Player" type="AnimationPlayer" parent="."]\n' +
    'libraries = {&"": ExtResource("1_lib")}\n'
  );
}

/**
 * A file the scene keeps beside it is not saved behind a link out, whether it is an animation
 * library or a navigation mesh, and the scene and the file are left as they were. Behind a link
 * into the project it is saved.
 */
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

      // Out through shared and back in through its link to real is inside, and out again is not.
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

/** With no editor, the headless engine reads a scene and a resource behind a link out, by the path as written. */
async function aFileBehindALinkIsReadByTheEngine(project: string, outside: string): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('  skipped the engine reads behind a link: Godot not found');
    return;
  }
  writeTree(outside, {
    's.tscn':
      '[gd_scene load_steps=6 format=3]\n\n' +
      '[sub_resource type="Animation" id="Animation_walk"]\n\n' +
      '[sub_resource type="AnimationLibrary" id="AnimationLibrary_a"]\n' +
      '_data = {\n&"walk": SubResource("Animation_walk")\n}\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="AnimationNodeAnimation_walk"]\nanimation = &"walk"\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="AnimationNodeStateMachine_a"]\n' +
      'states/walk/node = SubResource("AnimationNodeAnimation_walk")\n\n' +
      '[node name="S" type="Node2D"]\n\n' +
      '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries/ = SubResource("AnimationLibrary_a")\n\n' +
      '[node name="Tree" type="AnimationTree" parent="."]\n' +
      'tree_root = SubResource("AnimationNodeStateMachine_a")\nanim_player = NodePath("../Player")\n',
    'r.tres': '[gd_resource type="Gradient" format=3]\n\n[resource]\n',
  });
  writeTree(project, { 'real/Level.tscn': '[gd_scene format=3]\n\n[node name="L" type="Node2D"]\n' });
  const imported = await runImport(godotPath, project);
  assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-linked-rt-')),
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name, arguments: { projectPath: project, ...args } }, 240_000);
  try {
    await server.initialize('linked-read');
    const refused = 'must name a file inside the project';
    const tree = parseTextContent(await call('scene_tree', { scenePath: 'res://shared/s.tscn' }));
    assert.equal(get(tree, 'tree', 'name'), 'S', JSON.stringify(tree));
    if (process.platform === 'win32') {
      // The disk keeps its own case, and the engine warns of a path opened in another one.
      const cased = parseTextContent(await call('scene_tree', { scenePath: 'res://REAL/level.tscn' }));
      assert.equal(get(cased, 'tree', 'name'), 'L', JSON.stringify(cased));
      assert.equal(get(cased, 'engine_messages'), undefined, JSON.stringify(cased));
    }
    const resource = parseTextContent(
      await call('resource_edit', { op: 'read', resourcePath: 'res://shared/r.tres' }),
    );
    assert.equal(get(resource, 'resourceType'), 'Gradient', JSON.stringify(resource));
    const animations = parseTextContent(
      await call('scene_animation', {
        op: 'read',
        scenePath: 'res://shared/s.tscn',
        playerNodePath: 'Player',
      }),
    );
    assert.deepEqual(
      asArray(get(animations, 'animations')).map((entry) => get(entry, 'animationName')),
      ['walk'],
      JSON.stringify(animations),
    );
    const states = parseTextContent(
      await call('scene_animation', {
        op: 'read_states',
        scenePath: 'res://shared/s.tscn',
        animTreePath: 'Tree',
      }),
    );
    assert.ok(
      asArray(get(states, 'states')).some((state) => get(state, 'stateName') === 'walk'),
      JSON.stringify(states),
    );
    for (const answer of [tree, resource, animations, states]) {
      assert.ok(!JSON.stringify(answer).includes(refused), JSON.stringify(answer));
    }
  } finally {
    await server.stop();
  }
}
