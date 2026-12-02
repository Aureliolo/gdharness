import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planFileMove } from '../../src/file-move.js';
import type { ProjectText } from '../../src/project-scan.js';
import {
  applyRewrites,
  joinedByTheDisk,
  literalTargets,
  planMove,
  reachedAt,
  scriptsOf,
} from '../../src/rename.js';
import { renameSymbol } from '../../src/rename-symbol.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import { MOVE_FIXTURE, movedIn, moveProject } from '../support/regression/move-projects.js';
import { engineSaying, renameProjectWith } from '../support/regression/rename-projects.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { LINKED_DESK, linkTo, tmpDir, writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

/**
 * A project holding [files] and an empty newdir, with whether its file system takes [probe], a
 * spelling of a file or folder it holds in another case, for that file or folder.
 */
function caseMoveProject(files: Record<string, string>, probe: string): { project: string; folds: boolean } {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-move-case-'));
  writeTree(project, { 'project.godot': 'config_version=5\n', ...files });
  mkdirSync(join(project, 'newdir'));
  return { project, folds: existsSync(join(project, probe)) };
}

/**
 * A move of desk.tscn rewrites each string naming it in another case where the file system takes
 * that for the file: a scene's ext_resource (also with the extension in capitals), a script's
 * preload and load, and a resource, each to the new path as the move spells it. Where the file
 * system keeps the spellings apart, as Linux does, they stay as they were.
 */
export function testAMoveRewritesWhatTheFileSystemTakesForTheMovedFile(): void {
  const named = (path: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="${path}" id="1_desk"]\n\n[node name="N" type="Node3D"]\n`;
  const { project, folds } = caseMoveProject(
    {
      'desk.tscn': LINKED_DESK,
      'exact.tscn': named('res://desk.tscn'),
      'upper.tscn': named('res://DESK.tscn'),
      'ext.tscn': named('res://desk.TSCN'),
      'script.gd':
        'extends Node\n\nconst A := preload("res://Desk.tscn")\nconst B := load("res://DESK.tscn")\n',
      'made.tres':
        '[gd_resource type="Resource" format=3]\n\n[ext_resource type="PackedScene" path="res://DESK.tscn" id="1"]\n\n[resource]\n',
      'other.tscn': named('res://desks.tscn'),
    },
    'DESK.tscn',
  );
  try {
    const outcome = movedIn(project, 'desk.tscn', 'newdir/desk.tscn');
    const after = (file: string): string => readFileSync(join(project, file), 'utf8');
    const moved = 'res://newdir/desk.tscn';
    assert.ok(after('exact.tscn').includes(`path="${moved}"`), after('exact.tscn'));
    assert.ok(
      after('upper.tscn').includes(folds ? `path="${moved}"` : 'path="res://DESK.tscn"'),
      after('upper.tscn'),
    );
    assert.ok(
      after('ext.tscn').includes(folds ? `path="${moved}"` : 'path="res://desk.TSCN"'),
      after('ext.tscn'),
    );
    assert.ok(
      after('made.tres').includes(folds ? `path="${moved}"` : 'path="res://DESK.tscn"'),
      after('made.tres'),
    );
    assert.equal(
      after('script.gd'),
      folds
        ? `extends Node\n\nconst A := preload("${moved}")\nconst B := load("${moved}")\n`
        : 'extends Node\n\nconst A := preload("res://Desk.tscn")\nconst B := load("res://DESK.tscn")\n',
    );
    assert.ok(after('other.tscn').includes('path="res://desks.tscn"'), after('other.tscn'));
    assert.deepEqual(
      outcome.inPlace.map((rewrite) => rewrite.path).toSorted(),
      folds
        ? ['res://exact.tscn', 'res://ext.tscn', 'res://made.tres', 'res://script.gd', 'res://upper.tscn']
        : ['res://exact.tscn'],
    );
  } finally {
    sweep(project);
  }
}

/** That the scene at [scene] loads with [names], where an engine is there to load it. */
function assertLoads(project: string, scene: string, names: readonly string[]): void {
  const loaded = loadedNames(project, scene);
  if (loaded !== null) {
    assert.deepEqual(loaded, names, `${scene} loads after the move`);
  }
}

/**
 * What a headless engine prints running [param runner], a `SceneTree` script, in [param project],
 * or null where no engine is there to run it.
 */
function headlessOutput(project: string, runner: string): string | null {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('loading the moved scene skipped (Godot not found)');
    return null;
  }
  writeFileSync(join(project, 'runner.gd'), runner);
  const run = spawnSyncHidden(godotPath, ['--headless', '--path', project, '--script', 'res://runner.gd'], {
    encoding: 'utf8',
    timeout: 120000,
  });
  return `${run.stdout}\n${run.stderr}`;
}

/** The names of the root and the children of the scene at [scene], loaded by a headless engine. */
function loadedNames(project: string, scene: string): string[] | null {
  const output = headlessOutput(
    project,
    [
      'extends SceneTree',
      '',
      '',
      'func _init() -> void:',
      `\tvar packed: PackedScene = load("${scene}")`,
      '\tvar names: Array[String] = []',
      '\tif packed != null:',
      '\t\tvar root: Node = packed.instantiate()',
      '\t\tnames.append(str(root.name))',
      '\t\tfor child: Node in root.get_children():',
      '\t\t\tnames.append(str(child.name))',
      '\tprint("NAMES " + JSON.stringify(names))',
      '\tquit(0)',
      '',
    ].join('\n'),
  );
  if (output === null) {
    return null;
  }
  const answered = /NAMES (\[.*\])/.exec(output)?.[1];
  assert.ok(answered !== undefined, output);
  return asArray(JSON.parse(answered)).map(String);
}

/**
 * That each script of [param scripts] loads in a headless engine and can make an instance, which a
 * `preload` naming no file prevents, where an engine is there. A path of [param absent] must name
 * no file to the engine.
 */
function assertScriptsLoad(
  project: string,
  scripts: readonly string[],
  absent: readonly string[] = [],
): void {
  const output = headlessOutput(
    project,
    [
      'extends SceneTree',
      '',
      '',
      'func _init() -> void:',
      '\tvar answers: Array[String] = []',
      ...scripts.flatMap((path, at) => [
        `\tvar script${at}: Script = load("${path}")`,
        `\tanswers.append(str(script${at} != null and script${at}.can_instantiate()))`,
      ]),
      ...absent.map((path) => `\tanswers.append(str(not ResourceLoader.exists("${path}")))`),
      '\tprint("ANSWERS " + JSON.stringify(answers))',
      '\tquit(0)',
      '',
    ].join('\n'),
  );
  if (output !== null) {
    const answered = /ANSWERS (\[.*\])/.exec(output)?.[1];
    assert.ok(answered !== undefined, output);
    assert.deepEqual(
      asArray(JSON.parse(answered)).map(String),
      [...scripts, ...absent].map(() => 'true'),
      `${scripts.join(', ')} load${absent.length > 0 ? ` and ${absent.join(', ')} name no file` : ''}: ${output}`,
    );
  }
}

/**
 * A folder named in another case than the disk holds it is followed by a move of that folder: the
 * files in it are rewritten, and a string naming the folder or something below it in that case is
 * not listed, since it is no spelling of a moved file. The moved scene still loads, with its
 * children named as before and its parent="." kept. Where the file system keeps the spellings
 * apart, as Linux does, none is touched.
 */
export function testAFolderMoveRewritesAFolderSpeltInAnotherCase(): void {
  const named = (path: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="${path}" id="1_hero"]\n\n[node name="N" type="Node3D"]\n`;
  const { project, folds } = caseMoveProject(
    {
      'scenes/hero.tscn': LINKED_DESK,
      'exact.tscn': named('res://scenes/hero.tscn'),
      'folder.tscn': named('res://Scenes/hero.tscn'),
      'both.tscn': named('res://SCENES/HERO.tscn'),
      'where.gd': 'extends Node\n\nconst D := "res://Scenes/deep"\nconst E := "res://SCENES"\n',
    },
    'SCENES/hero.tscn',
  );
  try {
    const outcome = movedIn(project, 'scenes', 'stage');
    const after = (file: string): string => readFileSync(join(project, file), 'utf8');
    assert.ok(after('exact.tscn').includes('path="res://stage/hero.tscn"'), after('exact.tscn'));
    for (const file of ['folder.tscn', 'both.tscn']) {
      const wanted = folds ? 'path="res://stage/hero.tscn"' : 'path="res://';
      assert.ok(after(file).includes(wanted), after(file));
      assert.equal(after(file).includes('res://stage/hero.tscn'), folds, after(file));
    }
    const left = asArray(get(outcome.report, 'leftAlone')).filter(
      (one) => get(one, 'file') === 'res://where.gd',
    );
    assert.equal(left.length, 0, JSON.stringify(get(outcome.report, 'leftAlone')));
    assert.equal(
      after('where.gd'),
      'extends Node\n\nconst D := "res://Scenes/deep"\nconst E := "res://SCENES"\n',
    );
    assert.equal(after('stage/hero.tscn'), LINKED_DESK);
    const names = loadedNames(project, 'res://stage/hero.tscn');
    if (names !== null) {
      assert.deepEqual(names, ['Desk', 'Top', 'Leg'], 'the moved scene loads with its children');
    }
  } finally {
    sweep(project);
  }
}

/**
 * A folder move leaves every string that only resolves to the folder, on every platform: a node
 * named like the folder, a group, the project's name, a resource's name, and the "." of a scene
 * directly inside it, which a rewrite turned into an empty parent the engine crashes on.
 */
export function testAFolderMoveLeavesStringsThatOnlyResolveToTheFolder(): void {
  const { project } = caseMoveProject(
    {
      'enemies/bat.tscn': LINKED_DESK,
      'main.tscn':
        '[gd_scene format=3]\n\n[node name="Enemies" type="Node2D"]\ngroups = ["enemies"]\n\n[node name="Spawner" type="Node" parent="Enemies"]\n',
      'theme.tres': '[gd_resource type="Theme" format=3]\n\n[resource]\nresource_name = "Enemies"\n',
      'use.gd':
        'extends Node\n\nfunc _ready() -> void:\n\tget_node("Enemies")\n\tadd_to_group("enemies")\n\tget_node(".")\n',
    },
    'ENEMIES/bat.tscn',
  );
  try {
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\n\nconfig/name="Enemies"\n',
    );
    const before = new Map(
      ['main.tscn', 'theme.tres', 'use.gd', 'project.godot'].map((file) => [
        file,
        readFileSync(join(project, file), 'utf8'),
      ]),
    );
    movedIn(project, 'enemies', 'actors');
    for (const [file, written] of before) {
      assert.equal(readFileSync(join(project, file), 'utf8'), written, file);
    }
    assert.equal(readFileSync(join(project, 'actors/bat.tscn'), 'utf8'), LINKED_DESK);
  } finally {
    sweep(project);
  }
}

/**
 * Each entry is looked at once: a moved file and each distinct spelling a reference gives, however
 * many files move and however many names have a character the disk must judge. A project of 300
 * moved files named with an umlaut and 300 references into them took the disk 180,000 questions.
 */
export function testAMoveLooksAtEachEntryOnce(): void {
  const names = Array.from({ length: 300 }, (_unused, at) => `res://bühne/f${at}.gd`);
  const texts: ProjectText[] = names.map((path, at) => ({
    path: `res://user${at}.gd`,
    absolute: `/project/user${at}.gd`,
    text: `extends Node\nconst A := preload("${path.toUpperCase().replace('RES://', 'res://')}")\n`,
  }));
  const references = new Map(names.map((path) => [path, path.replace('bühne', 'stage')]));
  let asked = 0;
  let entries = 0;
  joinedByTheDisk({
    projectPath: '/project',
    targets: literalTargets(texts, scriptsOf(texts)),
    references,
    resolve: (absolute) => {
      asked += 1;
      return absolute.toLowerCase();
    },
    entry: (absolute) => {
      entries += 1;
      return absolute.toLowerCase();
    },
  });
  assert.ok(entries <= 300 + 300 + 2, `the entries were asked ${entries} times`);
  assert.equal(references.size, 600, 'each upper-case spelling joins the file it names');
  assert.ok(asked <= 300 + 300 + 2, `the disk was asked ${asked} times`);
}

/**
 * A second name of the moved file, a hard link, is another directory entry and keeps pointing at
 * the file it is, whether any name in the move has a character the disk must judge or not. The
 * exact spelling and, where the file system takes it for the file, a spelling in another case are
 * rewritten.
 */
export function testAMoveLeavesAHardLinkedSecondNameAlone(): void {
  const named = (path: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="${path}" id="1_desk"]\n\n[node name="N" type="Node3D"]\n`;
  const { project, folds } = caseMoveProject(
    {
      'bühne.tscn': LINKED_DESK,
      'exact.tscn': named('res://bühne.tscn'),
      'upper.tscn': named('res://BÜHNE.tscn'),
      'alias.tscn': '',
      'älias.tscn': '',
      'a.tscn': named('res://alias.tscn'),
      'b.tscn': named('res://älias.tscn'),
    },
    'BÜHNE.tscn',
  );
  try {
    for (const alias of ['alias.tscn', 'älias.tscn']) {
      rmSync(join(project, alias));
      linkSync(join(project, 'bühne.tscn'), join(project, alias));
    }
    movedIn(project, 'bühne.tscn', 'newdir/bühne.tscn');
    const after = (file: string): string => readFileSync(join(project, file), 'utf8');
    assert.ok(after('exact.tscn').includes('path="res://newdir/bühne.tscn"'), after('exact.tscn'));
    assert.equal(after('upper.tscn').includes('path="res://newdir/bühne.tscn"'), folds, after('upper.tscn'));
    assert.ok(after('a.tscn').includes('path="res://alias.tscn"'), after('a.tscn'));
    assert.ok(after('b.tscn').includes('path="res://älias.tscn"'), after('b.tscn'));
  } finally {
    sweep(project);
  }
}

/**
 * A relative string in another case that names no file the move touches stays as it was: a file
 * of its own, a word that is no file and a name nothing holds.
 */
export function testAMoveLeavesARelativeStringNamingAFileItDoesNotMove(): void {
  const script =
    'extends Node\n\nconst A := "OTHER.tscn"\nconst B := "desk"\nconst C := "NOPE.tscn"\nconst D := "sub/OTHER.tscn"\n';
  const { project } = caseMoveProject(
    { 'desk.tscn': LINKED_DESK, 'other.tscn': LINKED_DESK, 'sub/other.tscn': LINKED_DESK, 'use.gd': script },
    'DESK.tscn',
  );
  try {
    movedIn(project, 'desk.tscn', 'newdir/desk.tscn');
    assert.equal(readFileSync(join(project, 'use.gd'), 'utf8'), script);
  } finally {
    sweep(project);
  }
}

/**
 * The text a scene holds is no path: a label, a tooltip, a node name and a group naming the moved
 * file in another case stay as written, beside a code string and an absolute path that follow.
 */
export function testAMoveLeavesASceneTextInAnotherCaseBesideCodeThatFollows(): void {
  const label = [
    '[gd_scene format=3]',
    '',
    '[node name="DESK.tscn" type="Label" groups=["DESK.tscn"]]',
    'text = "DESK.tscn"',
    'tooltip_text = "Open DESK.tscn"',
    '',
  ].join('\n');
  const say = 'extends Node\n\nfunc _ready() -> void:\n\tprint("DESK.tscn")\n\t# "DESK.tscn"\n';
  const { project, folds } = caseMoveProject(
    {
      'desk.tscn': LINKED_DESK,
      'abs.gd': 'extends Node\n\nconst A := preload("res://DESK.tscn")\n',
      'label.tscn': label,
      'say.gd': say,
      'sub/inner.tscn': label,
    },
    'DESK.tscn',
  );
  try {
    movedIn(project, 'desk.tscn', 'newdir/desk.tscn');
    const after = (file: string): string => readFileSync(join(project, file), 'utf8');
    assert.ok(
      after('abs.gd').includes(folds ? 'preload("res://newdir/desk.tscn")' : 'preload("res://DESK.tscn")'),
      after('abs.gd'),
    );
    assert.equal(after('label.tscn'), label);
    assert.equal(after('sub/inner.tscn'), label);
    assert.equal(
      after('say.gd'),
      folds ? say.replace('print("DESK.tscn")', 'print("newdir/desk.tscn")') : say,
      'a code string follows and a comment does not',
    );
  } finally {
    sweep(project);
  }
}

/** A scene with a root that instances each of [param paths], as nodes N1, N2 and so on. */
function sceneInstancing(paths: readonly string[]): string {
  const resources = paths.map(
    (path, at) => `[ext_resource type="PackedScene" path="${path}" id="${at + 1}_s"]\n`,
  );
  const nodes = paths.map(
    (_path, at) => `[node name="N${at + 1}" parent="." instance=ExtResource("${at + 1}_s")]\n`,
  );
  return `[gd_scene format=3]\n\n${resources.join('')}\n[node name="Root" type="Node3D"]\n${nodes.join('')}`;
}

/**
 * A relative string in another case follows a moved file where the file system joins it, in a
 * script and in a scene's ext_resource: `DESK.tscn`, `./DESK.tscn` and, for a file in a folder,
 * `SUB/desk.tscn`, each to the new place in the style it was written. A load reads from the root.
 * The scene still loads after the move.
 */
export function testAMoveFollowsARelativePathInAnotherCase(): void {
  const up = caseMoveProject(
    {
      'desk.tscn': LINKED_DESK,
      'use.gd': 'extends Node\n\nconst A := preload("DESK.tscn")\nconst B := preload("./DESK.tscn")\n',
      'deep/use.gd': 'extends Node\n\nconst A := preload("../DESK.tscn")\nconst B := load("DESK.tscn")\n',
      'use.tscn': sceneInstancing(['DESK.tscn', './DESK.tscn']),
    },
    'DESK.tscn',
  );
  const down = caseMoveProject(
    {
      'sub/desk.tscn': LINKED_DESK,
      'use.gd': 'extends Node\n\nconst A := preload("SUB/desk.tscn")\nconst B := preload("sub/DESK.tscn")\n',
      'use.tscn': sceneInstancing(['SUB/desk.tscn']),
    },
    'SUB/desk.tscn',
  );
  try {
    const read = (project: string, file: string): string => readFileSync(join(project, file), 'utf8');
    movedIn(up.project, 'desk.tscn', 'newdir/desk.tscn');
    assert.equal(
      read(up.project, 'use.gd'),
      up.folds
        ? 'extends Node\n\nconst A := preload("newdir/desk.tscn")\nconst B := preload("newdir/desk.tscn")\n'
        : 'extends Node\n\nconst A := preload("DESK.tscn")\nconst B := preload("./DESK.tscn")\n',
    );
    assert.equal(
      read(up.project, 'deep/use.gd'),
      up.folds
        ? 'extends Node\n\nconst A := preload("../newdir/desk.tscn")\nconst B := load("newdir/desk.tscn")\n'
        : 'extends Node\n\nconst A := preload("../DESK.tscn")\nconst B := load("DESK.tscn")\n',
    );
    assert.equal(
      read(up.project, 'use.tscn'),
      up.folds
        ? sceneInstancing(['newdir/desk.tscn', 'newdir/desk.tscn'])
        : sceneInstancing(['DESK.tscn', './DESK.tscn']),
    );
    movedIn(down.project, 'sub/desk.tscn', 'newdir/desk.tscn');
    assert.equal(
      read(down.project, 'use.gd'),
      down.folds
        ? 'extends Node\n\nconst A := preload("newdir/desk.tscn")\nconst B := preload("newdir/desk.tscn")\n'
        : 'extends Node\n\nconst A := preload("SUB/desk.tscn")\nconst B := preload("sub/DESK.tscn")\n',
    );
    assert.equal(
      read(down.project, 'use.tscn'),
      down.folds ? sceneInstancing(['newdir/desk.tscn']) : sceneInstancing(['SUB/desk.tscn']),
    );
    if (up.folds) {
      assertLoads(up.project, 'res://use.tscn', ['Root', 'N1', 'N2']);
    }
    if (down.folds) {
      assertLoads(down.project, 'res://use.tscn', ['Root', 'N1']);
    }
  } finally {
    sweep(up.project);
    sweep(down.project);
  }
}

/**
 * A spelling the file system reaches the moved file by is rewritten whatever it is spelt like, not
 * only one in another case: a trailing slash and an NTFS stream suffix reach the file on Windows,
 * and Godot loads the first. Where the file system refuses a spelling, as Linux does, it stays.
 */
export function testAMoveRewritesAnyAbsoluteSpellingTheFileSystemReaches(): void {
  const spellings = ['res://desk.tscn/', 'res://DESK.tscn/', 'res://desk.tscn::$DATA'];
  const files: Record<string, string> = { 'desk.tscn': LINKED_DESK };
  for (const [at, spelling] of spellings.entries()) {
    files[`user${at}.gd`] = `extends Node\n\nconst A := preload("${spelling}")\n`;
  }
  const { project } = caseMoveProject(files, 'DESK.tscn');
  try {
    const reaches = spellings.map((spelling) => existsSync(join(project, spelling.slice('res://'.length))));
    movedIn(project, 'desk.tscn', 'newdir/desk.tscn');
    for (const [at, spelling] of spellings.entries()) {
      const after = readFileSync(join(project, `user${at}.gd`), 'utf8');
      assert.ok(
        after.includes(reaches[at] ? 'preload("res://newdir/desk.tscn")' : `preload("${spelling}")`),
        `${spelling}: ${after}`,
      );
    }
  } finally {
    sweep(project);
  }
}

/**
 * A path through another link to the file a link carries away is no spelling of the moved path,
 * though both reach one entry and have as many parts: `pack/lnk` leads to `q/zz`, and the folder
 * `pack` moves, so `res://q/zz/a.gd` stays where it is.
 */
export function testAFolderMoveLeavesAPathThroughAnotherLinkOfTheSameDepth(): void {
  const root = tmpDir();
  const project = join(root, 'project');
  const scene = (paths: string[]): string =>
    `[gd_scene format=3]\n\n${paths.map((path, index) => `[ext_resource type="Script" path="${path}" id="${String(index + 1)}"]\n`).join('')}\n[node name="Main" type="Node"]\n`;
  writeTree(project, {
    'project.godot': '',
    'pack/p.gd': 'extends Node\n',
    'q/zz/a.gd': 'extends Node\n',
    'main.tscn': scene(['res://pack/lnk/a.gd', 'res://q/zz/a.gd', 'res://Q/ZZ/a.gd']),
  });
  try {
    assert.ok(linkTo(join(project, 'q', 'zz'), join(project, 'pack', 'lnk')), 'the platform makes a link');
    const outcome = planFileMove(project, join(project, 'pack'), join(project, 'newpack'));
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const scened = outcome.inPlace.find((one) => one.path === 'res://main.tscn')?.after ?? '';
    assert.match(scened, /path="res:\/\/newpack\/lnk\/a\.gd"/, 'the path through the link follows');
    assert.match(scened, /path="res:\/\/q\/zz\/a\.gd"/, 'the path to the real place stays');
    assert.match(scened, /path="res:\/\/Q\/ZZ\/a\.gd"/, 'and so does that spelt in another case');
  } finally {
    sweep(root);
  }
}

/** A scene with one ext_resource at [param path], written as it is, and a root N. */
function sceneNaming(path: string): string {
  return `[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="${path}" id="1_desk"]\n\n[node name="N" type="Node3D"]\n`;
}

/**
 * A backslash is a separator in a path Godot reads, on every platform, so a move follows
 * `res://sub\..\desk.tscn` and `res://SUB\desk.tscn` as it follows the slashes. A scene writes each
 * backslash doubled, as does a script, and a raw string writes it single. The new path keeps the
 * separator written, and the scene and the script still load.
 */
export function testABackslashIsASeparatorInAPathGodotReads(): void {
  const up = caseMoveProject(
    {
      'desk.tscn': LINKED_DESK,
      'sub/x.gd': '',
      'up.tscn': sceneNaming('res://sub\\\\..\\\\DESK.tscn'),
      'up.gd': 'extends Node\n\nconst A := preload(r"res://sub\\..\\desk.tscn")\n',
    },
    'DESK.tscn',
  );
  const down = caseMoveProject(
    { 'sub/desk.tscn': LINKED_DESK, 'back.tscn': sceneNaming('res://SUB\\\\desk.tscn') },
    'SUB',
  );
  try {
    movedIn(up.project, 'desk.tscn', 'newdir/desk.tscn');
    const read = (project: string, file: string): string => readFileSync(join(project, file), 'utf8');
    assert.equal(
      read(up.project, 'up.tscn'),
      sceneNaming(up.folds ? 'res://newdir\\\\desk.tscn' : 'res://sub\\\\..\\\\DESK.tscn'),
    );
    assert.equal(
      read(up.project, 'up.gd'),
      'extends Node\n\nconst A := preload(r"res://newdir\\desk.tscn")\n',
    );
    movedIn(down.project, 'sub/desk.tscn', 'newdir/desk.tscn');
    assert.equal(
      read(down.project, 'back.tscn'),
      sceneNaming(down.folds ? 'res://newdir\\\\desk.tscn' : 'res://SUB\\\\desk.tscn'),
    );
    assertScriptsLoad(up.project, ['res://up.gd']);
    if (up.folds) {
      assertLoads(up.project, 'res://up.tscn', ['N']);
    }
    if (down.folds) {
      assertLoads(down.project, 'res://back.tscn', ['N']);
    }
  } finally {
    sweep(up.project);
    sweep(down.project);
  }
}

/**
 * A scene's `\\\\` is two backslashes once read, which Godot folds into one separator: a move
 * follows `res://sub\\\\desk.tscn` and writes the new path with the same two, as the scene loads.
 */
export function testADoubledBackslashInASceneIsOneSeparator(): void {
  const { project } = caseMoveProject(
    { 'sub/desk.tscn': LINKED_DESK, 'use.tscn': sceneNaming('res://sub\\\\\\\\desk.tscn') },
    'SUB',
  );
  try {
    movedIn(project, 'sub/desk.tscn', 'newdir/desk.tscn');
    assert.equal(
      readFileSync(join(project, 'use.tscn'), 'utf8'),
      sceneNaming('res://newdir\\\\\\\\desk.tscn'),
    );
    assertLoads(project, 'res://use.tscn', ['N']);
  } finally {
    sweep(project);
  }
}

/**
 * A folder move leaves a moved script's own `"sub\\b.tres"` and `r"sub\b.tres"` as written: they
 * name the same file beside it afterwards. The script still loads.
 */
export function testAFolderMoveKeepsABackslashPathBetweenItsFiles(): void {
  const script = 'extends Node\n\nconst S := preload("sub\\\\b.tres")\nconst R := preload(r"sub\\b.tres")\n';
  const { project } = caseMoveProject(
    { 'a/sub/b.tres': '[gd_resource type="Resource" format=3]\n\n[resource]\n', 'a/x.gd': script },
    'A/x.gd',
  );
  try {
    movedIn(project, 'a', 'newdir/a');
    assert.equal(readFileSync(join(project, 'newdir', 'a', 'x.gd'), 'utf8'), script);
    assertScriptsLoad(project, ['res://newdir/a/x.gd']);
  } finally {
    sweep(project);
  }
}

/**
 * A relative `"ART\\desk.tscn"` in another case follows a move of `art/desk.tscn` as the slash
 * spelling does, with the backslash it was written with, and the script still loads. Where the
 * file system keeps case, the other case stays.
 */
export function testAMoveFollowsABackslashPathInAnotherCase(): void {
  const { project, folds } = caseMoveProject(
    {
      'art/desk.tscn': LINKED_DESK,
      'use.gd':
        'extends Node\n\nconst A := preload("ART\\\\desk.tscn")\nconst B := preload("art\\\\desk.tscn")\n',
    },
    'ART/desk.tscn',
  );
  try {
    movedIn(project, 'art/desk.tscn', 'newdir/desk.tscn');
    assert.equal(
      readFileSync(join(project, 'use.gd'), 'utf8'),
      `extends Node\n\nconst A := preload("${folds ? 'newdir\\\\desk.tscn' : 'ART\\\\desk.tscn'}")\nconst B := preload("newdir\\\\desk.tscn")\n`,
    );
    if (folds) {
      assertScriptsLoad(project, ['res://use.gd']);
    }
  } finally {
    sweep(project);
  }
}

/**
 * An absolute `"res://\tdesk.tscn"` reads a tab where a name starts and names no file, though the
 * disk would take its backslash for a separator and reach `tdesk.tscn`. It stays when that file
 * moves, and Godot finds nothing at the path.
 */
export function testAMoveLeavesAnAbsoluteStringReadWithATab(): void {
  const use = 'extends Node\n\nconst A := "res://\\tdesk.tscn"\nconst B := "\\tdesk.tscn"\n';
  const { project } = caseMoveProject({ 'tdesk.tscn': LINKED_DESK, 'use.gd': use }, 'TDESK.tscn');
  try {
    movedIn(project, 'tdesk.tscn', 'newdir/tdesk.tscn');
    assert.equal(readFileSync(join(project, 'use.gd'), 'utf8'), use);
    assertScriptsLoad(project, ['res://use.gd'], ['res://\\tdesk.tscn']);
  } finally {
    sweep(project);
  }
}

/**
 * A raw string has no escapes, so `r"levels\tutorial.tscn"` is `levels/tutorial.tscn` and follows a
 * move, while `"levels\tutorial.tscn"` beside it holds a tab and stays. The script still loads.
 */
export function testAMoveFollowsARawStringAndLeavesTheEscapeBesideIt(): void {
  const { project } = caseMoveProject(
    {
      'levels/tutorial.tscn': LINKED_DESK,
      'use.gd':
        'extends Node\n\nconst A := "levels\\tutorial.tscn"\nconst R := preload(r"levels\\tutorial.tscn")\n',
    },
    'LEVELS/tutorial.tscn',
  );
  try {
    movedIn(project, 'levels/tutorial.tscn', 'newdir/tutorial.tscn');
    assert.equal(
      readFileSync(join(project, 'use.gd'), 'utf8'),
      'extends Node\n\nconst A := "levels\\tutorial.tscn"\nconst R := preload(r"newdir\\tutorial.tscn")\n',
    );
    assertScriptsLoad(project, ['res://use.gd']);
  } finally {
    sweep(project);
  }
}

/**
 * A class rename that moves its script reads a path written with backslashes as Godot does: the
 * raw `r"sub\..\player.gd"` follows, and the string naming a tab before `player.gd` stays.
 */
export async function testARenameThatMovesItsScriptReadsBackslashesAsGodotDoes(): Promise<void> {
  const { project } = caseMoveProject(
    {
      'player.gd': 'class_name Player\nextends Node\n',
      'sub/x.gd': '',
      'user.gd':
        'extends Node\n\nconst A := preload(r"sub\\..\\player.gd")\nconst B := "res://\\tplayer.gd"\n',
    },
    'PLAYER.gd',
  );
  try {
    await renamePlayerAndMoveItsScript(project);
    assert.equal(
      readFileSync(join(project, 'user.gd'), 'utf8'),
      'extends Node\n\nconst A := preload(r"hero.gd")\nconst B := "res://\\tplayer.gd"\n',
    );
  } finally {
    sweep(project);
  }
}

/**
 * The texts of [param files], by project-relative name, once [param moves] are planned, with no
 * disk behind them. A relative path of a moved file names a file wherever [param exists] says so.
 */
function plannedTexts(
  files: Readonly<Record<string, string>>,
  moves: readonly (readonly [string, string])[],
  exists: (path: string) => boolean = () => true,
): Record<string, string> {
  const texts: ProjectText[] = Object.entries(files).map(([name, written]) => ({
    path: `res://${name}`,
    absolute: `/project/${name}`,
    text: written,
  }));
  const plan = planMove(
    {
      projectPath: '/project',
      texts,
      scripts: scriptsOf(texts),
      moves: new Map(moves),
      named: [],
      exists,
    },
    { edits: [], mentions: [] },
  );
  return Object.fromEntries(
    texts.map((file) => [
      file.path.slice('res://'.length),
      plan.edits
        .filter((edit) => edit.file === file.path)
        .toSorted((a, b) => b.offset - a.offset)
        .reduce(
          (source, edit) =>
            source.slice(0, edit.offset) + edit.replacement + source.slice(edit.offset + edit.length),
          file.text,
        ),
    ]),
  );
}

/** That a headless engine finds a resource at each of [param paths] in [param project], where one is there. */
function assertResourcesExist(project: string, paths: readonly string[]): void {
  const output = headlessOutput(
    project,
    [
      'extends SceneTree',
      '',
      '',
      'func _init() -> void:',
      `\tvar paths: Array = JSON.parse_string(${JSON.stringify(JSON.stringify(paths))})`,
      '\tvar answers: Array[String] = []',
      '\tfor path: String in paths:',
      '\t\tanswers.append(str(ResourceLoader.exists(path)))',
      '\tprint("ANSWERS " + JSON.stringify(answers))',
      '\tquit(0)',
      '',
    ].join('\n'),
  );
  if (output !== null) {
    const answered = /ANSWERS (\[.*\])/.exec(output)?.[1];
    assert.ok(answered !== undefined, output);
    assert.deepEqual(
      asArray(JSON.parse(answered)).map(String),
      paths.map(() => 'true'),
      `${paths.join(', ')} name a file: ${output}`,
    );
  }
}

/**
 * A path starting with a slash or a backslash is absolute to Godot, not relative to the project or
 * the file: `"\\sub\\desk.tscn"`, `"/sub/desk.tscn"` and `r"\sub\desk.tscn"` name the root of the
 * disk's drive. A move of the project's `sub/desk.tscn` leaves all three as they are, and unlisted.
 */
export function testAStringStartingWithASlashNamesNoFileOfTheProject(): void {
  const use =
    'extends Node\n\nconst A := "\\\\sub\\\\desk.tscn"\nconst B := "/sub/desk.tscn"\nconst C := r"\\sub\\desk.tscn"\n';
  const { project } = caseMoveProject({ 'sub/desk.tscn': LINKED_DESK, 'use.gd': use }, 'SUB');
  try {
    const outcome = movedIn(project, 'sub/desk.tscn', 'newdir/desk.tscn');
    assert.equal(readFileSync(join(project, 'use.gd'), 'utf8'), use);
    assert.deepEqual(
      outcome.inPlace.map((rewrite) => rewrite.path),
      [],
    );
    assert.deepEqual(
      asArray(get(outcome.report, 'leftAlone')).filter((one) => get(one, 'file') === 'res://use.gd'),
      [],
    );
    assertScriptsLoad(project, ['res://use.gd'], ['/sub/desk.tscn', '\\\\sub\\\\desk.tscn']);
  } finally {
    sweep(project);
  }
}

/**
 * A path written from the disk's root that leads into the project is the file's `res://` path to
 * Godot (`ProjectSettings.localize_path`), so a move follows it in the form written: slashes,
 * backslashes, a raw string and the other case of the drive letter. Godot finds the file at each
 * new path.
 */
export function testAnAbsolutePathInsideTheProjectFollowsAMove(): void {
  const { project } = caseMoveProject({ 'sub/desk.tscn': LINKED_DESK }, 'SUB');
  const slash = project.replaceAll('\\', '/');
  const forms: [string, string][] = [[`"${slash}/sub/desk.tscn"`, `"${slash}/newdir/desk.tscn"`]];
  const named = [`${slash}/newdir/desk.tscn`];
  if (process.platform === 'win32') {
    const back = slash.replaceAll('/', '\\');
    const doubled = back.replaceAll('\\', '\\\\');
    const letter = slash.slice(0, 1);
    const other =
      (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()) + slash.slice(1);
    forms.push(
      [`"${doubled}\\\\sub\\\\desk.tscn"`, `"${doubled}\\\\newdir\\\\desk.tscn"`],
      [`r"${back}\\sub\\desk.tscn"`, `r"${back}\\newdir\\desk.tscn"`],
      [`"${other}/sub/desk.tscn"`, `"${other}/newdir/desk.tscn"`],
    );
    named.push(`${back}\\newdir\\desk.tscn`, `${other}/newdir/desk.tscn`);
  }
  const script = (texts: readonly string[]): string =>
    `extends Node\n\n${texts.map((literal, at) => `const P${at} := ${literal}`).join('\n')}\n`;
  try {
    writeTree(project, { 'use.gd': script(forms.map(([before]) => before)) });
    const outcome = movedIn(project, 'sub/desk.tscn', 'newdir/desk.tscn');
    assert.equal(readFileSync(join(project, 'use.gd'), 'utf8'), script(forms.map(([, after]) => after)));
    assert.deepEqual(
      outcome.inPlace.map((rewrite) => rewrite.path),
      ['res://use.gd'],
    );
    assert.ok(
      asArray(get(outcome.report, 'changed')).some((one) => get(one, 'file') === 'res://use.gd'),
      JSON.stringify(outcome.report),
    );
    assertResourcesExist(project, named);
  } finally {
    sweep(project);
  }
}

/**
 * An absolute disk path into the project, written in another letter case than the file and folder
 * on disk, follows a file move and a rename that moves its script where the file system joins the
 * spellings, and stays where it keeps them apart.
 */
export async function testAnAbsolutePathInAnotherCaseFollowsWhereTheFileSystemJoinsIt(): Promise<void> {
  const move = caseMoveProject({ 'sub/desk.tscn': LINKED_DESK }, 'SUB/DESK.tscn');
  const rename = caseMoveProject(
    { 'player.gd': 'class_name Player\nextends Node\n', 'user.gd': '' },
    'PLAYER.gd',
  );
  try {
    const slash = (project: string): string => project.replaceAll('\\', '/');
    writeTree(move.project, {
      'use.gd': `extends Node\n\nconst A := "${slash(move.project)}/SUB/DESK.tscn"\n`,
    });
    writeTree(rename.project, {
      'user.gd': `extends Node\n\nconst A := "${slash(rename.project)}/PLAYER.gd"\n`,
    });
    movedIn(move.project, 'sub/desk.tscn', 'newdir/desk.tscn');
    assert.equal(
      readFileSync(join(move.project, 'use.gd'), 'utf8'),
      `extends Node\n\nconst A := "${slash(move.project)}/${move.folds ? 'newdir/desk.tscn' : 'SUB/DESK.tscn'}"\n`,
    );
    await renamePlayerAndMoveItsScript(rename.project);
    assert.equal(
      readFileSync(join(rename.project, 'user.gd'), 'utf8'),
      `extends Node\n\nconst A := "${slash(rename.project)}/${rename.folds ? 'hero.gd' : 'PLAYER.gd'}"\n`,
    );
  } finally {
    sweep(move.project);
    sweep(rename.project);
  }
}

/**
 * A raw string cannot hold its own quote, so a move to a folder named `it's` writes `r'...'` with
 * the other quote, and drops the `r` and escapes where the path holds both quotes. The script
 * loads, nothing is listed as left alone, and a string that was not raw keeps its escapes.
 */
export function testARawStringThatCannotHoldTheNewPathIsRewrittenToLoad(): void {
  const use =
    'extends Node\n\nconst S := preload(r\'res://desk.tscn\')\nconst D := preload(r"res://desk.tscn")\nconst C := preload("res://desk.tscn")\n';
  const { project } = caseMoveProject({ 'desk.tscn': LINKED_DESK, 'use.gd': use }, 'DESK.tscn');
  try {
    mkdirSync(join(project, "it's"));
    const outcome = movedIn(project, 'desk.tscn', "it's/desk.tscn");
    assert.equal(
      readFileSync(join(project, 'use.gd'), 'utf8'),
      'extends Node\n\nconst S := preload(r"res://it\'s/desk.tscn")\nconst D := preload(r"res://it\'s/desk.tscn")\nconst C := preload("res://it\'s/desk.tscn")\n',
    );
    assert.deepEqual(get(outcome.report, 'leftAlone'), []);
    assertScriptsLoad(project, ['res://use.gd']);
  } finally {
    sweep(project);
  }
  const both = plannedTexts(
    { 'use.gd': 'const S := preload(r\'res://desk.tscn\')\nconst D := preload(r"res://desk.tscn")\n' },
    [['res://desk.tscn', 'res://it\'s"s/desk.tscn']],
  );
  assert.equal(
    both['use.gd'],
    'const S := preload(\'res://it\\\'s"s/desk.tscn\')\nconst D := preload("res://it\'s\\"s/desk.tscn")\n',
  );
}

/**
 * A class rename that moves its script into a folder named `it's` rewrites a raw `r'...'` preload of
 * the script so that it still loads, and lists nothing as left alone.
 */
export async function testARenameThatMovesItsScriptRewritesARawStringThatCannotHoldThePath(): Promise<void> {
  const { project } = caseMoveProject(
    {
      'player.gd': 'class_name Player\nextends Node\n',
      'sub/x.gd': '',
      'user.gd': "extends Node\n\nconst D := preload(r'res://sub\\..\\player.gd')\n",
    },
    'PLAYER.gd',
  );
  try {
    const outcome = await renamePlayerAndMoveItsScript(project, "it's/hero.gd");
    assert.equal(
      readFileSync(join(project, 'user.gd'), 'utf8'),
      'extends Node\n\nconst D := preload(r"res://it\'s\\hero.gd")\n',
    );
    assert.deepEqual(get(outcome.report, 'leftAlone'), []);
    assertScriptsLoad(project, ['res://user.gd']);
  } finally {
    sweep(project);
  }
}

/**
 * Godot takes a file's kind from its extension in any case, so a scene in `.TSCN` is read as the
 * text of a scene: its backslash path follows a move as the one in a `.tscn` does, and a script in
 * `.GD` is read as GDScript. A `;` comment in `.TRES` and a relative string in `.IMPORT` name no
 * file, as in their lower case spellings.
 */
export function testAnExtensionInCapitalsIsReadAsTheEngineReadsIt(): void {
  const { project } = caseMoveProject(
    {
      'my sub/desk.tscn': LINKED_DESK,
      'a.TSCN': sceneNaming('res://my sub\\\\desk.tscn'),
      'b.tscn': sceneNaming('res://my sub\\\\desk.tscn'),
      'c.TSCN': sceneNaming('res://my sub/desk.tscn'),
      'Use.GD': 'extends Node\n\nconst A := preload(r"res://my sub\\desk.tscn")\n',
    },
    'A.tscn',
  );
  try {
    const outcome = movedIn(project, 'my sub/desk.tscn', 'newdir/desk.tscn');
    for (const file of ['a.TSCN', 'b.tscn']) {
      assert.equal(readFileSync(join(project, file), 'utf8'), sceneNaming('res://newdir\\\\desk.tscn'), file);
      assertLoads(project, `res://${file}`, ['N']);
    }
    assert.equal(readFileSync(join(project, 'c.TSCN'), 'utf8'), sceneNaming('res://newdir/desk.tscn'));
    assert.equal(
      readFileSync(join(project, 'Use.GD'), 'utf8'),
      'extends Node\n\nconst A := preload(r"res://newdir\\desk.tscn")\n',
    );
    assert.deepEqual(outcome.scriptsInOrder, ['res://Use.GD']);
  } finally {
    sweep(project);
  }
  const comment = '[gd_resource type="Resource" format=3]\n; "desk.tscn"\n';
  const note = '[remap]\n"desk.tscn"\n';
  const files = {
    'sub/note.tres': comment,
    'sub/note.TRES': comment,
    'sub/image.png.import': note,
    'sub/image.png.IMPORT': note,
  };
  assert.deepEqual(plannedTexts(files, [['res://sub/desk.tscn', 'res://newdir/desk.tscn']]), files);
}

/**
 * A `.UID` file beside a script is the script's uid sidecar as `.uid` is, so a scene naming the
 * script only by that uid is followed by a member rename, and a move of the sidecar is refused as
 * a move of the script's own file is.
 */
export async function testAUidSidecarInCapitalsIsReadLikeOneInLowerCase(): Promise<void> {
  const scene =
    '[gd_scene format=3]\n\n[ext_resource type="Script" uid="uid://kidscript" id="1"]\n\n[node name="Kid" type="Node"]\nscript = ExtResource("1")\nlevel = 9\n';
  const project = renameProjectWith({
    'kid.gd': 'extends Told\n',
    'kid.gd.UID': 'uid://kidscript\n',
    'kid.tscn': scene,
  });
  try {
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'told.gd'),
        symbol: 'level',
        newName: 'power',
        newScriptPath: null,
      },
      {
        namesTaken: engineSaying(),
        references: async (absolute, _text, position) =>
          await Promise.resolve([{ file: absolute, ...position }]),
        definitions: async () => await Promise.resolve([]),
      },
    );
    assert.ok(outcome.ok, JSON.stringify(outcome));
    applyRewrites(outcome.rewrites);
    assert.equal(readFileSync(join(project, 'kid.tscn'), 'utf8'), scene.replace('level = ', 'power = '));
    const refused = planFileMove(project, join(project, 'kid.gd.UID'), join(project, 'newdir', 'kid.gd.UID'));
    assert.ok(!refused.ok && refused.reason.includes('belongs to res://kid.gd'), JSON.stringify(refused));
  } finally {
    sweep(project);
  }
}

/** A class rename that moves its script to `hero.GD` is taken, and the script is among those written. */
export async function testARenameMayMoveItsScriptToACapitalExtension(): Promise<void> {
  const { project } = caseMoveProject(
    { 'player.gd': 'class_name Player\nextends Node\n', 'user.gd': '' },
    'PLAYER.gd',
  );
  try {
    const outcome = await renamePlayerAndMoveItsScript(project, 'hero.GD');
    assert.ok(outcome.scriptsInOrder.includes('res://hero.GD'), JSON.stringify(outcome.scriptsInOrder));
    assert.ok(existsSync(join(project, 'hero.GD')));
  } finally {
    sweep(project);
  }
}

/**
 * A rewrite changes only the part of the path that moves. A `\u` or `\U` escape and a line
 * continuation outside it stay as written, and the new part takes the separator the path used, so
 * `"..\\c.tres"` of a script one folder down reads `"..\\..\\c.tres"`. The scripts load.
 */
export function testARewriteLeavesWhatIsOutsideTheMovedPartAsWritten(): void {
  const resource = '[gd_resource type="Resource" format=3]\n\n[resource]\n';
  const escapes =
    'extends Node\n\nconst A := preload("res://sub/d\\u0065sk.tscn")\nconst B := preload("res://sub/des\\U00006B.tscn")\nconst C := preload("res://sub/\\\ndesk.tscn")\n';
  const down =
    'extends Node\n\nconst A := preload("..\\\\c.tres")\nconst B := preload(r"..\\c.tres")\nconst S := preload("sub\\\\b.tres")\n';
  const { project } = caseMoveProject(
    {
      'sub/desk.tscn': LINKED_DESK,
      'esc.gd': escapes,
      'c.tres': resource,
      'a/sub/b.tres': resource,
      'a/x.gd': down,
      'a/deep/note.txt': '',
    },
    'SUB/desk.tscn',
  );
  try {
    movedIn(project, 'sub/desk.tscn', 'newdir/desk.tscn');
    assert.equal(
      readFileSync(join(project, 'esc.gd'), 'utf8'),
      escapes.replaceAll('res://sub/', 'res://newdir/'),
    );
    assertScriptsLoad(project, ['res://esc.gd']);
    movedIn(project, 'a/x.gd', 'a/deep/x.gd');
    assert.equal(
      readFileSync(join(project, 'a', 'deep', 'x.gd'), 'utf8'),
      'extends Node\n\nconst A := preload("..\\\\..\\\\c.tres")\nconst B := preload(r"..\\..\\c.tres")\nconst S := preload("..\\\\sub\\\\b.tres")\n',
    );
    assertScriptsLoad(project, ['res://a/deep/x.gd']);
  } finally {
    sweep(project);
  }
}

/**
 * New text takes the separator the changed part of the path used most, the first of those that tie,
 * and where that part held none, the one the whole path used most.
 */
export function testANewPathTakesTheSeparatorTheOldOneUsedMost(): void {
  const preloading = (path: string): string => `const A := preload("${path}")\n`;
  const moved = (file: string, written: string, from: string, to: string): string | undefined =>
    plannedTexts({ [file]: preloading(written) }, [[from, to]])[file];
  assert.equal(
    moved('use.gd', String.raw`res://a/b\\c\\desk.tscn`, 'res://a/b/c/desk.tscn', 'res://x/y/z/w/desk.tscn'),
    preloading(String.raw`res://x\\y\\z\\w\\desk.tscn`),
  );
  assert.equal(
    moved('use.gd', String.raw`res://a/b\\desk.tscn`, 'res://a/b/desk.tscn', 'res://x/y/desk.tscn'),
    preloading('res://x/y/desk.tscn'),
  );
  assert.equal(
    moved('a/x.gd', String.raw`s1/s2\\s3/b.tres`, 'res://a/x.gd', 'res://a/deep/x.gd'),
    preloading(String.raw`../s1/s2\\s3/b.tres`),
  );
}

/**
 * A control character is no part of a path: `"res://a\tb.tscn"` and `"a\nb.tscn"` name no file, so a
 * move of a file whose name holds the tab or the newline leaves both the absolute and the relative
 * string as written.
 */
export function testAControlCharacterInAStringNamesNoFile(): void {
  const use =
    'const A := "res://a\\tb.tscn"\nconst B := "a\\tb.tscn"\nconst C := "res://a\\nb.tscn"\nconst D := "a\\nb.tscn"\n';
  const after = plannedTexts({ 'use.gd': use }, [
    ['res://a\tb.tscn', 'res://newdir/a\tb.tscn'],
    ['res://a\nb.tscn', 'res://newdir/a\nb.tscn'],
  ]);
  assert.equal(after['use.gd'], use);
}

/**
 * A target is asked of the disk only when its folder is where a moved file is: 500 references in
 * fifty other folders cost one question per folder, not one per reference.
 */
export function testReferencesInOtherFoldersCostOneQuestionEachFolder(): void {
  const texts: ProjectText[] = Array.from({ length: 500 }, (_unused, at) => ({
    path: `res://user${at}.gd`,
    absolute: `/project/user${at}.gd`,
    text: `extends Node\nconst A := preload("res://d${at % 50}/f${at}.gd")\n`,
  }));
  const references = new Map([['res://desk.tscn', 'res://newdir/desk.tscn']]);
  let asked = 0;
  let entries = 0;
  joinedByTheDisk({
    projectPath: '/project',
    targets: literalTargets(texts, scriptsOf(texts)),
    references,
    resolve: (absolute) => {
      asked += 1;
      return absolute.toLowerCase();
    },
    entry: (absolute) => {
      entries += 1;
      return absolute.toLowerCase();
    },
  });
  assert.equal(references.size, 1, 'nothing joins');
  assert.ok(asked <= 1 + 50, `the disk was asked ${asked} times`);
  assert.equal(entries, 0, 'no target in another folder is looked at');
}

/**
 * The native realpath, which the move asks, gives one answer for a path in another case and the
 * stored one where the file system takes them for one entry, and none where it does not: on
 * Windows always, on macOS on a default volume, never on Linux.
 */
export function testTheNativeRealpathAnswersWithTheStoredSpelling(): void {
  const { project, folds } = caseMoveProject({ 'Stored/Desk.tscn': LINKED_DESK }, 'STORED/desk.tscn');
  try {
    const stored = join(project, 'Stored', 'Desk.tscn');
    const other = join(project, 'STORED', 'desk.TSCN');
    if (process.platform === 'win32') {
      assert.ok(folds, 'NTFS and ReFS take STORED for Stored');
    }
    if (process.platform === 'linux') {
      assert.ok(!folds, 'Linux keeps STORED and Stored apart');
    }
    assert.equal(reachedAt(other), folds ? reachedAt(stored) : null);
    assert.equal(reachedAt(stored), realpathSync.native(stored));
    if (folds) {
      assert.ok(reachedAt(other)?.endsWith(join('Stored', 'Desk.tscn')), String(reachedAt(other)));
    }
  } finally {
    sweep(project);
  }
}

/**
 * A reference through a link spelt in another case is rewritten where the file system joins it to
 * the moved file, as the exact link spelling is. inner is a junction to real, and real/mid.tscn
 * moves. Where the platform refuses a junction, or keeps case, it skips or leaves them.
 */
export function testAMoveRewritesAReferenceThroughALinkSpeltInAnotherCase(): void {
  const named = (path: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="${path}" id="1_mid"]\n\n[node name="N" type="Node3D"]\n`;
  const { project, folds } = caseMoveProject(
    {
      'real/mid.tscn': LINKED_DESK,
      'a.tscn': named('res://inner/mid.tscn'),
      'b.tscn': named('res://INNER/mid.tscn'),
      'c.tscn': named('res://Inner/MID.tscn'),
      'd.tscn': named('res://REAL/mid.tscn'),
    },
    'REAL/mid.tscn',
  );
  try {
    if (!linkTo(join(project, 'real'), join(project, 'inner'))) {
      console.log('link spelt in another case skipped (the platform refused a link)');
      return;
    }
    movedIn(project, 'real/mid.tscn', 'moved.tscn');
    const after = (file: string): string => readFileSync(join(project, file), 'utf8');
    assert.ok(after('a.tscn').includes('path="res://moved.tscn"'), after('a.tscn'));
    for (const file of ['b.tscn', 'c.tscn', 'd.tscn']) {
      assert.equal(after(file).includes('path="res://moved.tscn"'), folds, `${file}: ${after(file)}`);
    }
  } finally {
    sweep(project);
  }
}

/**
 * Renames `Player` of player.gd to `Hero` in [param project] and moves the script to [param target],
 * writing the rewrites. The words searched are those of `player.gd` and `user.gd`.
 */
async function renamePlayerAndMoveItsScript(
  project: string,
  target = 'hero.gd',
): Promise<Extract<Awaited<ReturnType<typeof renameSymbol>>, { ok: true }>> {
  const wordsIn = (word: string): { file: string; line: number; character: number }[] =>
    ['player.gd', 'user.gd'].flatMap((file) =>
      readFileSync(join(project, file), 'utf8')
        .split('\n')
        .flatMap((source, line) =>
          [...source.matchAll(new RegExp(`\\b${word}\\b`, 'g'))].map((hit) => ({
            file: join(project, file),
            line,
            character: hit.index,
          })),
        ),
    );
  const outcome = await renameSymbol(
    {
      projectPath: project,
      scriptPath: join(project, 'player.gd'),
      symbol: 'Player',
      newName: 'Hero',
      newScriptPath: join(project, target),
    },
    {
      namesTaken: engineSaying(),
      references: async () => await Promise.resolve(wordsIn('Player')),
      definitions: async () => await Promise.resolve(wordsIn('Player')),
    },
  );
  assert.ok(outcome.ok, JSON.stringify(outcome));
  applyRewrites(outcome.rewrites);
  return outcome;
}

/**
 * A class rename that moves its script rewrites a preload of the script in another case where the
 * file system joins it, as a move of the file does, and leaves it where the disk keeps it apart.
 */
export async function testARenameThatMovesItsScriptRewritesWhatTheFileSystemJoins(): Promise<void> {
  const { project, folds } = caseMoveProject(
    {
      'player.gd': 'class_name Player\nextends Node\n',
      'user.gd':
        'extends Node\n\nconst A := preload("res://player.gd")\nconst B := preload("res://PLAYER.gd")\n',
    },
    'PLAYER.gd',
  );
  try {
    await renamePlayerAndMoveItsScript(project);
    const user = readFileSync(join(project, 'user.gd'), 'utf8');
    assert.ok(user.includes('preload("res://hero.gd")'), user);
    assert.equal(user.includes('preload("res://PLAYER.gd")'), !folds, user);
  } finally {
    sweep(project);
  }
}

/**
 * A class rename that moves its script follows a relative preload in another case, in the style it
 * was written, and keeps a word in a scene's text.
 */
export async function testARenameThatMovesItsScriptFollowsARelativePathInAnotherCase(): Promise<void> {
  const label = '[gd_scene format=3]\n\n[node name="L" type="Label"]\ntext = "PLAYER.gd"\n';
  const { project, folds } = caseMoveProject(
    {
      'player.gd': 'class_name Player\nextends Node\n',
      'user.gd': 'extends Node\n\nconst A := preload("player.gd")\nconst B := preload("PLAYER.gd")\n',
      'label.tscn': label,
    },
    'PLAYER.gd',
  );
  try {
    await renamePlayerAndMoveItsScript(project);
    assert.equal(
      readFileSync(join(project, 'user.gd'), 'utf8'),
      folds
        ? 'extends Node\n\nconst A := preload("hero.gd")\nconst B := preload("hero.gd")\n'
        : 'extends Node\n\nconst A := preload("hero.gd")\nconst B := preload("PLAYER.gd")\n',
    );
    assert.equal(readFileSync(join(project, 'label.tscn'), 'utf8'), label);
  } finally {
    sweep(project);
  }
}

/**
 * A folder move takes the relative strings in another case between the files it carries to the
 * new place, never to the folder that is gone: `B.tscn` beside, and `../LIB/b.tscn` and
 * `../lib/B.tscn` back into the folder, from a scene in it. The moved scene still loads.
 */
export function testAFolderMoveFollowsRelativePathsInAnotherCaseBetweenItsFiles(): void {
  const { project, folds } = caseMoveProject(
    {
      'lib/a.tscn': sceneInstancing(['B.tscn', '../LIB/b.tscn', '../lib/B.tscn']),
      'lib/b.tscn': LINKED_DESK,
    },
    'LIB/B.tscn',
  );
  try {
    movedIn(project, 'lib', 'stage');
    assert.equal(
      readFileSync(join(project, 'stage/a.tscn'), 'utf8'),
      folds
        ? sceneInstancing(['b.tscn', 'b.tscn', 'b.tscn'])
        : sceneInstancing(['B.tscn', '../LIB/b.tscn', '../lib/B.tscn']),
    );
    if (folds) {
      assertLoads(project, 'res://stage/a.tscn', ['Root', 'N1', 'N2', 'N3']);
    }
  } finally {
    sweep(project);
  }
}

/**
 * A string GDScript reads with an escape names no file of the disk's: `levels\tutorial.tscn` is a
 * tab inside a name, and `\tdesk.tscn` is a tab before one, though the disk takes the backslash
 * for a separator and so reaches `tdesk.tscn`. Both stay as written.
 */
export function testAMoveLeavesAStringReadWithAnEscape(): void {
  const levels = 'extends Node\n\nconst A := "levels\\tutorial.tscn"\n';
  const tab = 'extends Node\n\nconst A := "\\tdesk.tscn"\n';
  const down = caseMoveProject(
    { 'levels/tutorial.tscn': LINKED_DESK, 'use.gd': levels },
    'LEVELS/tutorial.tscn',
  );
  const up = caseMoveProject({ 'tdesk.tscn': LINKED_DESK, 'use.gd': tab }, 'TDESK.tscn');
  try {
    movedIn(down.project, 'levels/tutorial.tscn', 'newdir/tutorial.tscn');
    assert.equal(readFileSync(join(down.project, 'use.gd'), 'utf8'), levels);
    movedIn(up.project, 'tdesk.tscn', 'newdir/tdesk.tscn');
    assert.equal(readFileSync(join(up.project, 'use.gd'), 'utf8'), tab);
  } finally {
    sweep(down.project);
    sweep(up.project);
  }
}

/**
 * A moved script's own relative strings follow it as they always have, a backslash among them: a
 * raw string has no escapes, and Godot on every platform reads a backslash in a path as a
 * separator, so `r"sub\b.tres"` still reaches `sub/b.tres` once the script moves.
 */
export function testAMovedScriptKeepsItsRawStringReaching(): void {
  const { project } = caseMoveProject(
    {
      'sub/b.tres': '[gd_resource type="Resource" format=3]\n\n[resource]\n',
      'a.gd': 'extends Node\n\nconst B := preload(r"sub\\b.tres")\n',
    },
    'A.gd',
  );
  try {
    movedIn(project, 'a.gd', 'newdir/a.gd');
    assert.equal(
      readFileSync(join(project, 'newdir', 'a.gd'), 'utf8'),
      'extends Node\n\nconst B := preload(r"..\\sub\\b.tres")\n',
    );
    assertScriptsLoad(project, ['res://newdir/a.gd']);
  } finally {
    sweep(project);
  }
}

/**
 * A reference to a file that only Godot's case folding joins to the moved one stays: s and the long
 * s are two files, and the move of s.tscn rewrites res://S.tscn and leaves res://ſ.tscn. Where the
 * platform keeps fewer files than were written, it skips.
 */
export function testAMoveLeavesAFileOnlyGodotsFoldJoins(): void {
  const named = (path: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="${path}" id="1_s"]\n\n[node name="N" type="Node3D"]\n`;
  const { project, folds } = caseMoveProject(
    {
      's.tscn': LINKED_DESK,
      'ſ.tscn': LINKED_DESK,
      'long.tscn': named('res://ſ.tscn'),
      'upper.tscn': named('res://S.tscn'),
    },
    'S.tscn',
  );
  try {
    if (!readdirSync(project).includes('ſ.tscn') || !readdirSync(project).includes('s.tscn')) {
      console.log('s and the long s: the platform keeps only one of them');
      return;
    }
    movedIn(project, 's.tscn', 'newdir/s.tscn');
    const after = (file: string): string => readFileSync(join(project, file), 'utf8');
    assert.ok(after('long.tscn').includes('path="res://ſ.tscn"'), after('long.tscn'));
    assert.equal(after('upper.tscn').includes('path="res://newdir/s.tscn"'), folds, after('upper.tscn'));
    assert.ok(existsSync(join(project, 'ſ.tscn')));
  } finally {
    sweep(project);
  }
}

/**
 * A path from the project's root without res://, the way a build script or a note names a file, is
 * answered under leftAlone. Reported from a folder move in a game whose own check listed the moved
 * scripts as `"src/ui/badge.gd"`. Nothing was changed or named, and the check broke.
 */
export function testAMoveNamesAPathFromTheRootItLeftAlone(): void {
  const project = moveProject();
  try {
    // In a folder of its own, where it does not resolve as a path relative to the file holding it.
    mkdirSync(join(project, 'tools'));
    writeFileSync(
      join(project, 'tools', 'gate.py'),
      'CHECKED = [\n    "scenes/hero.tscn",\n    "old/scenes/hero.tscn",\n    "scenes/hero.tscn.bak",\n]\n',
    );
    writeFileSync(join(project, 'PLAN.md'), 'The scenes/ folder holds the hero.\n');
    const scene = planFileMove(project, join(project, 'scenes/hero.tscn'), join(project, 'actors/hero.tscn'));
    assert.ok(scene.ok, JSON.stringify(scene));
    const named = asArray(get(scene.report, 'leftAlone')).filter(
      (one) => get(one, 'file') === 'res://tools/gate.py',
    );
    assert.deepEqual(
      named.map((one) => [get(one, 'line'), get(one, 'text'), get(one, 'why')]),
      [
        [
          2,
          '"scenes/hero.tscn",',
          "names res://scenes/hero.tscn as scenes/hero.tscn, a path from the project's root without res://, which the engine does not read as one",
        ],
      ],
      `the root path alone, not a longer path ending in it or a longer name: ${JSON.stringify(get(scene.report, 'leftAlone'))}`,
    );
    assert.equal(
      readFileSync(join(project, 'tools', 'gate.py'), 'utf8').includes('"scenes/hero.tscn"'),
      true,
      'left as it was',
    );
    // A folder is named the same way, in prose too.
    const folder = planFileMove(project, join(project, 'scenes'), join(project, 'stage'));
    assert.ok(folder.ok, JSON.stringify(folder));
    assert.ok(
      asArray(get(folder.report, 'leftAlone')).some(
        (one) => get(one, 'file') === 'res://PLAN.md' && get(one, 'line') === 1,
      ),
      JSON.stringify(get(folder.report, 'leftAlone')),
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A file moved is named by its new path everywhere a path the engine reads names it, in the style
 * it was written in. A relative path is worked out again from the file holding it. A note in prose
 * and a scene saved in binary keep the old path and say so.
 */
export function testAMovedFileIsNamedByItsNewPathEverywhere(): void {
  const project = moveProject();
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    const outcome = movedIn(project, 'scenes/hero.tscn', 'actors/hero.tscn');
    assert.ok(!existsSync(join(project, 'scenes', 'hero.tscn')));
    assert.equal(read('actors/hero.tscn'), MOVE_FIXTURE['scenes/hero.tscn'], 'it names nothing that moved');
    assert.match(read('scenes/main.tscn'), /uid="uid:\/\/bhero" path="res:\/\/actors\/hero\.tscn"/);
    assert.match(
      read('scenes/spawner.gd'),
      /preload\("\.\.\/actors\/hero\.tscn"\)/,
      'a relative path stays relative',
    );
    assert.match(read('game.gd'), /HERO_PATH := "res:\/\/actors\/hero\.tscn"/);
    assert.equal(read('notes.md'), MOVE_FIXTURE['notes.md'], 'prose keeps the old path');
    assert.deepEqual(get(outcome.report, 'moved'), {
      from: 'res://scenes/hero.tscn',
      to: 'res://actors/hero.tscn',
      alongside: [],
    });
    assert.deepEqual(
      asArray(get(outcome.report, 'changed'))
        .map((one) => text(get(one, 'file')))
        .toSorted(),
      ['res://game.gd', 'res://scenes/main.tscn', 'res://scenes/spawner.gd'],
    );
    const binary = asArray(get(outcome.report, 'leftAlone')).find((one) => get(one, 'kind') === 'binary');
    assert.equal(
      get(binary, 'file'),
      'res://scenes/old.scn',
      JSON.stringify(get(outcome.report, 'leftAlone')),
    );
    assert.match(text(get(binary, 'why')), /saved in binary/);
    assert.ok(
      asArray(get(outcome.report, 'leftAlone')).some(
        (one) =>
          get(one, 'file') === 'res://notes.md' &&
          text(get(one, 'why')).includes('names res://scenes/hero.tscn outside a string'),
      ),
      'a path ending a sentence is still named',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
