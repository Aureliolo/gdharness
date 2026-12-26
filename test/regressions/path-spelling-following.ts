import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get } from '../support/json.js';
import {
  deskHeir,
  deskKin,
  followedOf,
  type LinkedProject,
  lampParent,
  renameTheTop,
  withLinksOut,
} from '../support/regression/scene-link-fixtures.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { LINKED_DESK, linkTo, writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

export async function testFilesWhoseNamesOnlyLoweringJoinsAreEachFollowed(): Promise<void> {
  await eachFollowedApart('names lowering joins', ['k.tscn', 'K.tscn', 'i.tscn', 'İ.tscn']);
}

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

async function renameTopIn(at: LinkedProject, scene: string): Promise<unknown> {
  return await at.call('scene_node', {
    op: 'set',
    scenePath: scene,
    nodePath: 'Top',
    properties: { name: 'Surface' },
  });
}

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
