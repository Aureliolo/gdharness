import assert from 'node:assert/strict';
import {
  chmodSync,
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
import { dirname, join } from 'node:path';
import { applyFileMove, planFileMove } from '../../src/file-move.js';
import type { ProjectText } from '../../src/project-scan.js';
import { ignoredTexts, linksOut, projectTexts, VERSION_MARKER } from '../../src/project-scan.js';
import {
  applyRewrites,
  joinedByTheDisk,
  literalTargets,
  planMove,
  reachedAt,
  scriptsOf,
} from '../../src/rename.js';
import type { RenameServices } from '../../src/rename-symbol.js';
import { renameSymbol } from '../../src/rename-symbol.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, get, text } from '../support/json.js';
import { engineProbe, MOVE_FIXTURE, moveProject } from '../support/regression/move-projects.js';
import {
  engineSaying,
  NO_LANGUAGE_SERVER,
  renameProjectWith,
  renameReadings,
} from '../support/regression/rename-projects.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { LINKED_DESK, linkTo, writeTree } from '../support/regression/scene-trees.js';
import { tmpDir } from '../support/regression/temp-folders.js';
import { sweep } from '../support/sweep.js';

function movedIn(
  project: string,
  from: string,
  to: string,
): Extract<ReturnType<typeof planFileMove>, { ok: true }> {
  const outcome = planFileMove(project, join(project, from), join(project, to));
  assert.ok(outcome.ok, `the move of ${from} was refused: ${JSON.stringify(outcome)}`);
  applyFileMove(outcome);
  return outcome;
}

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

/**
 * Text that says the name of a file without the engine reading it as a path: a label, a resource
 * name, a print argument, a dictionary key, a call that is not a load, and a note and a text file.
 * [param spelling] is how each writes the name.
 */
function nonReferencesTo(spelling: string): Record<string, string> {
  return {
    'label.tscn': `[gd_scene format=3]\n\n[node name="L" type="Label"]\ntext = "${spelling}"\n`,
    'theme.tres': `[gd_resource type="Theme" format=3]\n\n[resource]\nresource_name = "${spelling}"\n`,
    'say.gd': [
      'extends Node',
      '',
      `# "${spelling}" in a comment`,
      'func _ready() -> void:',
      `\tprint("${spelling}")`,
      `\tvar names := {"${spelling}": 1}`,
      `\tvar config := ConfigFile.new().load("${spelling}")`,
      '',
    ].join('\n'),
    'notes.md': `The file "${spelling}" holds the desk.\n`,
    'notes.txt': `"${spelling}"\n`,
  };
}

/** A project with `scenes/desk.tscn`, text that only names it and text that references it. */
function referencesProject(): string {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-references-'));
  const files: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nrun/main_scene="res://scenes/desk.tscn"\n',
    'scenes/desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'scenes/relative.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="desk.tscn" id="1"]\n\n[node name="R" type="Node"]\n',
    'scenes/absolute.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://scenes/desk.tscn" id="1"]\n\n[node name="A" type="Node"]\ntext = "res://scenes/desk.tscn"\n',
    'scenes/relative.tres':
      '[gd_resource type="Resource" format=3]\n\n[ext_resource type="PackedScene" path="desk.tscn" id="1"]\n\n[resource]\n',
    'scenes/absolute.tres':
      '[gd_resource type="Resource" format=3]\n\n[ext_resource type="PackedScene" path="res://scenes/desk.tscn" id="1"]\n\n[resource]\n',
    'scenes/loads.gd': [
      'extends Node',
      '',
      'const A := preload("desk.tscn")',
      'const B := load("desk.tscn")',
      'const C := ResourceLoader.load("desk.tscn")',
      'const D := "res://scenes/desk.tscn"',
      'const E := load("scenes/desk.tscn")',
      'const F := ResourceLoader.load("scenes/desk.tscn")',
      '',
    ].join('\n'),
    'scenes/refs.json': '{"scene": "res://scenes/desk.tscn"}\n',
    'scenes/data.json': '{"name": "desk.tscn"}\n',
    ...Object.fromEntries(
      Object.entries(nonReferencesTo('desk.tscn')).map(([name, content]) => [`scenes/${name}`, content]),
    ),
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  }
  return project;
}

/**
 * A move rewrites a path the engine reads and nothing else. A relative path is read against the
 * file holding it in `preload` and an `ext_resource` path, and from the root in `load` and
 * `ResourceLoader.load`, which stay as written when the root names nothing that moved. A label, a
 * resource name spelling the same relative word stay as written. A note, a text file, a data
 * file and any other code string follow the one file they name.
 */
export function testAMoveRewritesOnlyReferences(): void {
  const project = referencesProject();
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  const kept = Object.fromEntries(
    Object.keys(nonReferencesTo('')).map((name) => [name, read(`scenes/${name}`)]),
  );
  try {
    const outcome = movedIn(project, 'scenes/desk.tscn', 'stage/desk.tscn');
    assert.equal(read('scenes/label.tscn'), kept['label.tscn'], 'a label keeps its text');
    assert.equal(read('scenes/theme.tres'), kept['theme.tres'], 'a resource name stays');
    assert.equal(
      read('scenes/say.gd'),
      (kept['say.gd'] ?? '')
        .replaceAll('("desk.tscn")', '("../stage/desk.tscn")')
        .replace('{"desk.tscn"', '{"../stage/desk.tscn"'),
      'a code string that names the file beside the script is followed, a comment is not',
    );
    assert.equal(
      read('scenes/notes.md'),
      (kept['notes.md'] ?? '').replace('"desk.tscn"', '"../stage/desk.tscn"'),
      'a quoted word in prose follows, as it always has',
    );
    assert.equal(
      read('scenes/notes.txt'),
      (kept['notes.txt'] ?? '').replace('"desk.tscn"', '"../stage/desk.tscn"'),
      'and so does one in a text file',
    );
    assert.equal(
      read('scenes/refs.json'),
      '{"scene": "res://stage/desk.tscn"}\n',
      'a data file names the new place',
    );
    const loads = read('scenes/loads.gd');
    assert.match(loads, /const A := preload\("\.\.\/stage\/desk\.tscn"\)/, 'preload is followed');
    assert.match(
      loads,
      /const B := load\("desk\.tscn"\)\nconst C := ResourceLoader\.load\("desk\.tscn"\)/,
      'a load that names nothing from the root stays, since the engine never reads it beside the script',
    );
    assert.equal(
      read('scenes/data.json'),
      '{"name": "../stage/desk.tscn"}\n',
      'a data string naming the one file beside it follows',
    );
    assert.match(loads, /const E := load\("stage\/desk\.tscn"\)/, 'load from the root is followed');
    assert.match(
      loads,
      /const F := ResourceLoader\.load\("stage\/desk\.tscn"\)/,
      'ResourceLoader.load from the root is followed',
    );
    assert.match(loads, /const D := "res:\/\/stage\/desk\.tscn"/, 'an absolute path in a script is followed');
    assert.match(
      read('scenes/relative.tscn'),
      /path="\.\.\/stage\/desk\.tscn"/,
      'a relative ext_resource in a scene is followed',
    );
    assert.match(
      read('scenes/relative.tres'),
      /path="\.\.\/stage\/desk\.tscn"/,
      'a relative ext_resource in a resource is followed',
    );
    assert.match(
      read('scenes/absolute.tscn'),
      /path="res:\/\/stage\/desk\.tscn"/,
      'an absolute ext_resource is followed',
    );
    assert.match(
      read('scenes/absolute.tscn'),
      /text = "res:\/\/stage\/desk\.tscn"/,
      'an absolute path in a scene property is followed',
    );
    assert.match(
      read('scenes/absolute.tres'),
      /path="res:\/\/stage\/desk\.tscn"/,
      'an absolute ext_resource in a resource is followed',
    );
    assert.match(
      read('project.godot'),
      /run\/main_scene="res:\/\/stage\/desk\.tscn"/,
      'project.godot is followed',
    );
    assert.deepEqual(
      asArray(get(outcome.report, 'changed'))
        .map((one) => text(get(one, 'file')))
        .toSorted(),
      [
        'res://project.godot',
        'res://scenes/absolute.tres',
        'res://scenes/absolute.tscn',
        'res://scenes/data.json',
        'res://scenes/loads.gd',
        'res://scenes/notes.md',
        'res://scenes/notes.txt',
        'res://scenes/refs.json',
        'res://scenes/relative.tres',
        'res://scenes/relative.tscn',
        'res://scenes/say.gd',
      ],
      'only a file holding a reference is listed as changed',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function kindsProject(files: Record<string, string>): string {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-kinds-'));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  }
  return project;
}

/**
 * Each kind of file has its own rule for what a path in it is read against, which the engine's own
 * source sets. `project.godot` and every code string go through `ResourceLoader`, so they read a
 * relative path from the root. A shader `#include` reads against the shader. A data file is read
 * from the root, quoted prose against the file holding it.
 */
export function testEachKindOfFileFollowsItsOwnBase(): void {
  const project = kindsProject({
    'project.godot':
      'config_version=5\n\n[application]\n\nrun/main_scene="content/desk.tscn"\nconfig/icon="content/icon.svg"\n\n[autoload]\n\nGame="*content/game.gd"\n\n[internationalization]\n\nlocale/translations=PackedStringArray("content/fr.po")\n',
    'content/desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'content/game.gd': 'extends Node\n',
    'content/icon.svg': '<svg/>\n',
    'content/fr.po': 'msgid ""\n',
    'top.gd':
      'extends Node\n\nfunc _ready() -> void:\n\tget_tree().change_scene_to_file("content/desk.tscn")\n\tResourceLoader.load_threaded_request("content/desk.tscn")\n\tResourceLoader.load_threaded_get_status("content/desk.tscn")\n\tResourceLoader.load_threaded_get("content/desk.tscn")\n\tprint("content/desk.tscn")\n',
    'Top.cs': 'class Top { void Run() { GD.Load<Godot.PackedScene>("content/desk.tscn"); } }\n',
    'data.json': '{"scene": "content/desk.tscn"}\n',
    'list.csv': 'key,path\nA,"content/desk.tscn"\n',
    'tool.cfg': '[a]\nscene="content/desk.tscn"\n',
    'notes.md': 'Quoted "res://content/desk.tscn" and the word "content/desk.tscn" in prose.\n',
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    const outcome = movedIn(project, 'content', 'stuff');
    const settings = read('project.godot');
    assert.match(settings, /run\/main_scene="stuff\/desk\.tscn"/, 'the main scene is read from the root');
    assert.match(settings, /config\/icon="stuff\/icon\.svg"/, 'the icon is read from the root');
    assert.match(settings, /Game="\*stuff\/game\.gd"/, 'an autoload is read from the root');
    assert.match(settings, /PackedStringArray\("stuff\/fr\.po"\)/, 'a translation is read from the root');
    const top = read('top.gd');
    assert.match(
      top,
      /change_scene_to_file\("stuff\/desk\.tscn"\)/,
      'change_scene_to_file is read from the root',
    );
    assert.match(top, /load_threaded_request\("stuff\/desk\.tscn"\)/, 'a threaded request follows');
    assert.match(top, /load_threaded_get_status\("stuff\/desk\.tscn"\)/, 'a threaded status follows');
    assert.match(
      top,
      /load_threaded_get\("stuff\/desk\.tscn"\)/,
      'a threaded get follows, or the load is lost',
    );
    assert.match(
      top,
      /print\("stuff\/desk\.tscn"\)/,
      'a string that reads as the moved path from the root follows',
    );
    assert.match(read('Top.cs'), /GD\.Load<Godot\.PackedScene>\("stuff\/desk\.tscn"\)/, 'GD.Load follows');
    assert.match(read('data.json'), /"scene": "stuff\/desk\.tscn"/, 'a data file read from the root follows');
    assert.match(read('list.csv'), /A,"stuff\/desk\.tscn"/, 'a table read from the root follows');
    assert.match(read('tool.cfg'), /scene="stuff\/desk\.tscn"/, 'a settings file read from the root follows');
    assert.equal(
      read('notes.md'),
      'Quoted "res://stuff/desk.tscn" and the word "stuff/desk.tscn" in prose.\n',
      'prose takes an absolute path and a quoted relative one',
    );
    const left = asArray(get(outcome.report, 'leftAlone')).map((one) => text(get(one, 'file')));
    assert.equal(left.includes('res://project.godot'), false, `no setting is left alone: ${left.join(', ')}`);
    assert.equal(left.includes('res://top.gd'), false, 'nor a string the root reads');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** A shader `#include` is read against the shader, in a `.gdshader` and in a `.gdshaderinc`. */
export function testAShaderIncludeIsFollowedAgainstTheShader(): void {
  const project = kindsProject({
    'fx/a.gdshader': 'shader_type canvas_item;\n#include "../lib/common.gdshaderinc"\n',
    'lib/common.gdshaderinc': 'float one() { return 1.0; }\n',
    'lib/more.gdshaderinc': '#include "common.gdshaderinc"\nfloat two() { return 2.0; }\n',
    'fx/b.gdshader': 'shader_type canvas_item;\n// see "../lib/common.gdshaderinc"\n',
    'shared.gdshaderinc': 'float root_one() { return 1.0; }\n',
    'fx/shared.gdshaderinc': 'float beside_one() { return 1.0; }\n',
    'fx/c.gdshader': 'shader_type canvas_item;\n#include "shared.gdshaderinc"\n',
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    movedIn(project, 'fx/shared.gdshaderinc', 'fx/lib/shared.gdshaderinc');
    assert.match(
      read('fx/c.gdshader'),
      /#include "lib\/shared\.gdshaderinc"/,
      'an include is read beside the shader even where the root holds a file of that name',
    );
    movedIn(project, 'lib/common.gdshaderinc', 'core/common.gdshaderinc');
    assert.match(read('fx/a.gdshader'), /#include "\.\.\/core\/common\.gdshaderinc"/, 'a shader follows');
    assert.match(
      read('lib/more.gdshaderinc'),
      /#include "\.\.\/core\/common\.gdshaderinc"/,
      'an include file is read as text and follows',
    );
    assert.match(read('fx/b.gdshader'), /\/\/ see "\.\.\/core\/common\.gdshaderinc"/, 'a comment follows');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A URL or a colour string before a reference must not hide it. GDScript knows its comments from
 * its tokens, so a string in one is not a reference there.
 */
export function testAStringBeforeAReferenceDoesNotHideIt(): void {
  const project = kindsProject({
    'content/desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'Top.cs':
      'class Top {\n  void Run() { var u = "http://x"; GD.Load("content/desk.tscn"); }\n  void Two() { var v = @"a ""//"" b"; GD.Load("content/desk.tscn"); } // "content/desk.tscn"\n  /* "content/desk.tscn" */ void Three() { GD.Load("content/desk.tscn"); }\n}\n',
    'fx/a.gdshader':
      'shader_type canvas_item;\nvoid fragment() { load_it("http://x", "../content/desk.tscn"); } // "../content/desk.tscn"\n',
    'top.gd':
      'extends Node\n\nfunc _ready() -> void:\n\tvar c := "#ff0000"; load("content/desk.tscn")\n\t# "content/desk.tscn"\n',
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    movedIn(project, 'content/desk.tscn', 'stuff/desk.tscn');
    assert.equal(
      read('Top.cs'),
      'class Top {\n  void Run() { var u = "http://x"; GD.Load("stuff/desk.tscn"); }\n  void Two() { var v = @"a ""//"" b"; GD.Load("stuff/desk.tscn"); } // "stuff/desk.tscn"\n  /* "stuff/desk.tscn" */ void Three() { GD.Load("stuff/desk.tscn"); }\n}\n',
      'every call is followed, a comment in C# as well, since no comment is told from code there',
    );
    assert.equal(
      read('fx/a.gdshader'),
      'shader_type canvas_item;\nvoid fragment() { load_it("http://x", "../stuff/desk.tscn"); } // "../stuff/desk.tscn"\n',
      'a shader string after a URL is followed',
    );
    assert.equal(
      read('top.gd'),
      'extends Node\n\nfunc _ready() -> void:\n\tvar c := "#ff0000"; load("stuff/desk.tscn")\n\t# "content/desk.tscn"\n',
      'a script string after a colour is followed',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** A plugin's script and an extension's libraries and icons are joined to the file's own folder. */
export function testAPluginAndAnExtensionFollowTheirFolder(): void {
  const project = kindsProject({
    'addons/kit/plugin.cfg': '[plugin]\n\nname="Kit"\nscript="plugin.gd"\n',
    'addons/kit/plugin.gd': '@tool\nextends EditorPlugin\n',
    'addons/kit/kit.gdextension':
      '[configuration]\nentry_symbol = "kit_init"\n\n[libraries]\nlinux.x86_64 = "bin/libkit.so"\n\n[icons]\nKit = "kit.svg"\n',
    'addons/kit/kit.svg': '<svg/>\n',
    'addons/kit/bin/libkit.so': 'elf',
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    movedIn(project, 'addons/kit/plugin.gd', 'addons/kit/src/plugin.gd');
    movedIn(project, 'addons/kit/kit.svg', 'addons/kit/icons/kit.svg');
    movedIn(project, 'addons/kit/bin', 'addons/kit/lib');
    assert.match(read('addons/kit/plugin.cfg'), /script="src\/plugin\.gd"/, 'the plugin script follows');
    const extension = read('addons/kit/kit.gdextension');
    assert.match(extension, /Kit = "icons\/kit\.svg"/, 'an icon follows');
    assert.match(extension, /linux\.x86_64 = "lib\/libkit\.so"/, 'a library follows');
    assert.match(extension, /entry_symbol = "kit_init"/, 'and a symbol is not a path');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A constant that feeds a `preload` is read against the script. Where the root names no file, the
 * one reading that names one is followed, and the engine still loads the preload.
 */
export function testAConstantForAPreloadIsFollowedAgainstTheScript(): void {
  const project = kindsProject({
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Constant"\n',
    'scenes/desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'scenes/s.gd': 'extends RefCounted\n\nconst DESK_PATH := "desk.tscn"\nconst DESK := preload(DESK_PATH)\n',
    'probe.gd':
      'extends SceneTree\n\nfunc _initialize() -> void:\n\tvar script := load("res://scenes/s.gd") as GDScript\n\tvar desk: Variant = script.get_script_constant_map().get("DESK") if script != null else null\n\tprint("PROBE preload through a constant: ", desk.resource_path if desk != null else "nothing")\n\tquit()\n',
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    const outcome = movedIn(project, 'scenes/desk.tscn', 'stage/desk.tscn');
    assert.match(read('scenes/s.gd'), /DESK_PATH := "\.\.\/stage\/desk\.tscn"/, 'the constant follows');
    assert.deepEqual(
      asArray(get(outcome.report, 'leftAlone')).filter((one) => get(one, 'file') === 'res://scenes/s.gd'),
      [],
      'and nothing is listed for it',
    );
    const godot = process.env['GODOT_PATH'];
    if (godot !== undefined) {
      const loaded = spawnSyncHidden(godot, ['--headless', '--path', project, '-s', 'res://probe.gd'], {
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.match(
        `${loaded.stdout}${loaded.stderr}`,
        /PROBE preload through a constant: res:\/\/stage\/desk\.tscn/,
        'the engine still loads the preload after the move',
      );
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A code string that is not the argument of a load is read against its file, as a move always has,
 * whatever a file of that name at the root is. A script at the root that moves, a constant that
 * climbs out of its folder to the root file and a constant beside a root namesake all keep the
 * `preload` they feed loading.
 */
export function testAPlainCodeStringIsReadAgainstItsFile(): void {
  const resource = '[gd_resource type="Resource" format=3]\n\n[resource]\n';
  const constant = (path: string): string =>
    `extends RefCounted\n\nconst P := "${path}"\nconst Q := preload(P)\n`;
  const project = kindsProject({
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Plain"\n',
    'x.tres': resource,
    'a/x.tres': resource,
    's.gd': constant('x.tres'),
    'scenes/up.gd': constant('../x.tres'),
    'a/s.gd': constant('x.tres'),
    'probe.gd': [
      'extends SceneTree',
      '',
      'func _initialize() -> void:',
      '\tfor path in ["res://moved/s.gd", "res://scenes/up.gd", "res://a/s.gd"]:',
      '\t\tvar loaded := load(path) as GDScript',
      '\t\tvar kept: Variant = loaded.get_script_constant_map().get("Q") if loaded != null else null',
      '\t\tprint("PROBE ", path, " ", kept.resource_path if kept != null else "nothing")',
      '\tquit()',
      '',
    ].join('\n'),
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    movedIn(project, 's.gd', 'moved/s.gd');
    assert.equal(read('moved/s.gd'), constant('../x.tres'), 'a script that leaves the root keeps its file');
    movedIn(project, 'x.tres', 'top/x.tres');
    assert.equal(read('moved/s.gd'), constant('../top/x.tres'), 'and follows it when it moves');
    assert.equal(read('scenes/up.gd'), constant('../top/x.tres'), 'a constant climbing to the file follows');
    assert.equal(read('a/s.gd'), constant('x.tres'), 'a constant naming the file beside the script stays');
    const printed = engineProbe(project);
    if (printed !== null) {
      for (const [script, file] of [
        ['moved/s.gd', 'top/x.tres'],
        ['scenes/up.gd', 'top/x.tres'],
        ['a/s.gd', 'a/x.tres'],
      ] as const) {
        assert.match(printed, new RegExp(`PROBE res://${script} res://${file}\\b`), `${script} still loads`);
      }
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * `load` and the `ResourceLoader` methods that take a path read a relative one from the project's
 * root, whichever script calls them. A move follows it there, and a script that moves keeps it as
 * it was, since it does not depend on the script's folder.
 */
export function testALoadIsFollowedFromTheProjectRoot(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-root-loads-'));
  const files: Record<string, string> = {
    'desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'art.png': 'png',
    'scenes/art.png': 'beside',
    'scenes/a.gd':
      'extends Node\n\nconst A := load("desk.tscn")\nconst B := ResourceLoader.load("desk.tscn")\nconst C := ResourceLoader.exists("desk.tscn")\nconst D := preload("desk.tscn")\nconst E := load("art.png")\n',
    'top.gd': 'extends Node\n\nconst A := load("desk.tscn")\nconst B := ResourceLoader.load("desk.tscn")\n',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), content);
  }
  try {
    const read = (path: string): string => readFileSync(join(project, path), 'utf8');
    movedIn(project, 'desk.tscn', 'stage/desk.tscn');
    const there = read('scenes/a.gd');
    assert.match(there, /const A := load\("stage\/desk\.tscn"\)/, 'load in another folder follows');
    assert.match(
      there,
      /const B := ResourceLoader\.load\("stage\/desk\.tscn"\)/,
      'ResourceLoader.load in another folder follows',
    );
    assert.match(
      there,
      /const C := ResourceLoader\.exists\("stage\/desk\.tscn"\)/,
      'a ResourceLoader method that takes a path follows',
    );
    assert.match(there, /const D := preload\("desk\.tscn"\)/, 'preload names the file beside the script');
    assert.match(
      read('top.gd'),
      /load\("stage\/desk\.tscn"\)\nconst B := ResourceLoader\.load\("stage\/desk\.tscn"\)/,
    );
    movedIn(project, 'scenes/a.gd', 'other/a.gd');
    assert.match(read('other/a.gd'), /const E := load\("art\.png"\)/, 'a moved script keeps its root path');
    assert.match(
      read('other/a.gd'),
      /const A := load\("stage\/desk\.tscn"\)/,
      'and the one already followed',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A kind of file nobody listed reads a relative string against its own folder, as a move always
 * has: a glTF `uri`, a bitmap font page and an `.escn` resource. Text a scene holds is no path, and
 * any other string in it still follows.
 */
export function testAKindNobodyListedReadsAgainstItsFile(): void {
  const project = kindsProject({
    'models/tri.gltf': '{"buffers":[{"uri":"tri.bin"}],"images":[{"uri":"tex/skin.png"}]}\n',
    'models/tri.bin': 'bin',
    'models/tex/skin.png': 'png',
    'fonts/f.fnt': 'info face="x"\npage id=0 file="f_0.png"\n',
    'fonts/f_0.png': 'png',
    'models/mat.tres': '[gd_resource type="Material" format=3]\n\n[resource]\n',
    'models/scene.escn':
      '[gd_scene format=3]\n\n[ext_resource type="Material" path="mat.tres" id="1"]\n\n[node name="N" type="Node3D"]\n',
    'scenes/desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'scenes/text.tscn': [
      '[gd_scene format=3]',
      '',
      '[node name="desk.tscn" type="Label" groups=["a", "desk.tscn"]]',
      'text = "desk.tscn"',
      'tooltip_text = "desk.tscn"',
      'placeholder_text = "desk.tscn"',
      'target = "desk.tscn"',
      '',
    ].join('\n'),
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    movedIn(project, 'models/tri.gltf', 'models/sub/tri.gltf');
    assert.equal(
      read('models/sub/tri.gltf'),
      '{"buffers":[{"uri":"../tri.bin"}],"images":[{"uri":"../tex/skin.png"}]}\n',
      'a glTF uri follows its file',
    );
    movedIn(project, 'fonts/f_0.png', 'fonts/pages/f_0.png');
    assert.match(read('fonts/f.fnt'), /file="pages\/f_0\.png"/, 'a font page follows');
    movedIn(project, 'models/mat.tres', 'models/materials/mat.tres');
    assert.match(read('models/scene.escn'), /path="materials\/mat\.tres"/, 'an .escn resource follows');
    movedIn(project, 'scenes/desk.tscn', 'stage/desk.tscn');
    assert.equal(
      read('scenes/text.tscn'),
      [
        '[gd_scene format=3]',
        '',
        '[node name="desk.tscn" type="Label" groups=["a", "desk.tscn"]]',
        'text = "desk.tscn"',
        'tooltip_text = "desk.tscn"',
        'placeholder_text = "desk.tscn"',
        'target = "../stage/desk.tscn"',
        '',
      ].join('\n'),
      'a node name, its groups and its text stay, and any other string follows',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A relative string handed to `load` is read from the root, so a file of the same name beside the
 * script that moves is no reason to change it, and nothing is listed. The engine still loads it.
 */
export function testARootLoadBesideAMovedNamesakeStays(): void {
  const resource = '[gd_resource type="Resource" format=3]\n\n[resource]\n';
  const loads =
    'extends RefCounted\n\nfunc thing() -> Resource:\n\treturn load("thing.tres")\n\nfunc scene() -> void:\n\tvar tree := Engine.get_main_loop() as SceneTree\n\ttree.change_scene_to_file("thing.tscn")\n';
  const csLoader =
    'class Loader {\n  object A = GD.Load("thing.tres");\n  object B = GD.Load<Godot.Resource>("thing.tres");\n  object C = ResourceLoader.Load<Godot.Resource>("thing.tres");\n  object D = ResourceLoader.Load<System.Collections.Generic.List<int>>("thing.tres");\n}\n';
  const project = kindsProject({
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Root"\n',
    'thing.tres': resource,
    'thing.tscn': '[gd_scene format=3]\n\n[node name="T" type="Node"]\n',
    'scenes/thing.tres': resource,
    'scenes/thing.tscn': '[gd_scene format=3]\n\n[node name="T" type="Node"]\n',
    'scenes/a.gd': loads,
    'scenes/Loader.cs': csLoader,
    'probe.gd':
      'extends SceneTree\n\nfunc _initialize() -> void:\n\tvar loaded := load("res://scenes/a.gd") as GDScript\n\tvar thing: Resource = loaded.new().thing()\n\tprint("PROBE root load: ", thing.resource_path)\n\tquit()\n',
  });
  try {
    const first = movedIn(project, 'scenes/thing.tres', 'art/thing.tres');
    movedIn(project, 'scenes/thing.tscn', 'art/thing.tscn');
    assert.equal(readFileSync(join(project, 'scenes/a.gd'), 'utf8'), loads, 'a load and a scene change stay');
    assert.equal(
      readFileSync(join(project, 'scenes/Loader.cs'), 'utf8'),
      csLoader,
      'GD.Load, GD.Load<T> and ResourceLoader.Load<T> stay',
    );
    assert.deepEqual(asArray(get(first.report, 'leftAlone')), [], 'and nothing is listed');
    const printed = engineProbe(project);
    if (printed !== null) {
      assert.match(printed, /PROBE root load: res:\/\/thing\.tres/, 'the engine loads it from the root');
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A load whose string has a raw, StringName, NodePath or verbatim prefix, or sits on the line after
 * the bracket, is read from the root like any other. A file of that name beside the script that
 * moves is no reason to change it, and the engine still loads it.
 */
export function testALoadSpelledWithAPrefixOrALineBreakIsReadFromTheRoot(): void {
  const resource = '[gd_resource type="Resource" format=3]\n\n[resource]\n';
  const script = [
    'extends RefCounted',
    '',
    'func a() -> Resource:',
    '\treturn load(r"thing.tres")',
    '',
    'func b() -> Resource:',
    '\treturn load(&"thing.tres")',
    '',
    'func c() -> Resource:',
    '\treturn load(',
    '\t\t"thing.tres")',
    '',
    'func d() -> Resource:',
    '\treturn ResourceLoader.load(',
    '\t\t^"thing.tres")',
    '',
    'func e() -> void:',
    '\tvar tree := Engine.get_main_loop() as SceneTree',
    '\ttree.change_scene_to_file(',
    '\t\t"thing.tscn")',
    '',
  ].join('\n');
  const csharp =
    'class Loader {\n  object A = GD.Load(@"thing.tres");\n  object B = ResourceLoader.Load(\n    "thing.tres");\n  object C = GD.Load<Godot.Resource>(\n    @"thing.tres");\n}\n';
  const project = kindsProject({
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Spelling"\n',
    'thing.tres': resource,
    'thing.tscn': '[gd_scene format=3]\n\n[node name="T" type="Node"]\n',
    'scenes/thing.tres': resource,
    'scenes/thing.tscn': '[gd_scene format=3]\n\n[node name="T" type="Node"]\n',
    'scenes/a.gd': script,
    'scenes/Loader.cs': csharp,
    'probe.gd': [
      'extends SceneTree',
      '',
      'func _initialize() -> void:',
      '\tvar loaded := load("res://scenes/a.gd") as GDScript',
      '\tvar holder: Object = loaded.new()',
      '\tfor name in ["a", "b", "c", "d"]:',
      '\t\tvar thing: Resource = holder.call(name)',
      '\t\tprint("PROBE ", name, " ", thing.resource_path)',
      '\tquit()',
      '',
    ].join('\n'),
  });
  try {
    movedIn(project, 'scenes/thing.tres', 'art/thing.tres');
    movedIn(project, 'scenes/thing.tscn', 'art/thing.tscn');
    assert.equal(readFileSync(join(project, 'scenes/a.gd'), 'utf8'), script, 'every GDScript spelling stays');
    assert.equal(readFileSync(join(project, 'scenes/Loader.cs'), 'utf8'), csharp, 'every C# spelling stays');
    const printed = engineProbe(project);
    if (printed !== null) {
      for (const name of ['a', 'b', 'c', 'd']) {
        assert.match(printed, new RegExp(`PROBE ${name} res://thing\\.tres`), `${name} loads from the root`);
      }
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * The direct argument of `preload`, `extends` and `@icon` is read against the script, so a file of
 * the same name at the root is no second reading, and the one beside the script is followed.
 */
export function testAPreloadAnExtendsAndAnIconAreReadBesideTheScript(): void {
  const project = kindsProject({
    'base.gd': 'extends Node\n',
    'scenes/base.gd': 'extends Node\n',
    'tool.gd': 'extends Node\n',
    'scenes/tool.gd': 'extends Node\n',
    'icon.svg': '<svg/>\n',
    'scenes/icon.svg': '<svg/>\n',
    'scenes/a.gd':
      '@icon("icon.svg")\nextends "base.gd"\n\nconst T := preload("tool.gd")\n# res://scenes/base.gd and "res://scenes/base.gd"\n',
  });
  try {
    movedIn(project, 'scenes/base.gd', 'stage/base.gd');
    movedIn(project, 'scenes/tool.gd', 'stage/tool.gd');
    movedIn(project, 'scenes/icon.svg', 'stage/icon.svg');
    assert.equal(
      readFileSync(join(project, 'scenes/a.gd'), 'utf8'),
      '@icon("../stage/icon.svg")\nextends "../stage/base.gd"\n\nconst T := preload("../stage/tool.gd")\n# res://scenes/base.gd and "res://scenes/base.gd"\n',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * An export preset reads `export_path` and `exclude_filter` from the project root, so a move
 * follows them. An `.import` file holds absolute paths only, whatever relative word it spells.
 */
export function testExportPresetsFollowAndImportFilesTakeAbsolutePathsOnly(): void {
  const project = kindsProject({
    'desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'export_presets.cfg':
      '[preset.0]\n\nexport_path="desk.tscn"\nexclude_filter="desk.tscn"\nexport_files=PackedStringArray("res://desk.tscn")\n',
    'other.import': '[remap]\n\nsource_file="desk.tscn"\nuse="res://desk.tscn"\n',
    'data.cfg': '[a]\n\nscene="desk.tscn"\n',
  });
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    movedIn(project, 'desk.tscn', 'stage/desk.tscn');
    assert.equal(
      read('export_presets.cfg'),
      '[preset.0]\n\nexport_path="stage/desk.tscn"\nexclude_filter="stage/desk.tscn"\nexport_files=PackedStringArray("res://stage/desk.tscn")\n',
      'a preset follows its export path, its exclude filter and an absolute path',
    );
    assert.equal(
      read('other.import'),
      '[remap]\n\nsource_file="desk.tscn"\nuse="res://stage/desk.tscn"\n',
      'an import file follows an absolute path only',
    );
    assert.match(read('data.cfg'), /scene="stage\/desk\.tscn"/, 'any other settings file follows');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A quoted relative path in prose, a CMake list and a Markdown image follows, as it always has. A
 * `;` comment line of Godot's text formats holds no relative path, and the line that is no comment,
 * in the same file, still follows. An `.escn` scene keeps its names and text as a `.tscn` does.
 */
export function testAProseFollowsAndACommentLineHoldsNoRelativePath(): void {
  const comment = '; "desk.tscn" and "../scenes/desk.tscn"';
  const files: Record<string, string> = {
    'scenes/desk.tscn': '[gd_scene format=3]\n\n[node name="Desk" type="Node2D"]\n',
    'scenes/NOTES.MD': 'The file "desk.tscn" holds the desk.\n',
    'scenes/NOTES.TXT': '"desk.tscn"\n',
    'scenes/notes.rst': 'The file "desk.tscn" holds the desk.\n',
    'scenes/CMakeLists.txt': 'target_sources(app PRIVATE "desk.tscn")\n',
    'scenes/README.md': '<img src="desk.tscn">\n',
    'scenes/s.tscn': `[gd_scene format=3]\n\n${comment}\n[ext_resource type="PackedScene" path="desk.tscn" id="1"]\n`,
    'scenes/e.escn': `[gd_scene format=3]\n\n${comment}\n[ext_resource type="PackedScene" path="desk.tscn" id="1"]\n\n[node name="desk.tscn" type="Label" groups=["desk.tscn"]]\ntext = "desk.tscn"\n`,
    'scenes/plugin.cfg': `[plugin]\n\n  ${comment}\nscript="desk.tscn"\n`,
    'scenes/k.gdextension': `[icons]\n\n${comment}\nKit = "desk.tscn"\n`,
    'scenes/data.cfg': `[a]\n\n${comment}\nscene="desk.tscn"\n`,
    'project.godot':
      'config_version=5\n\n[application]\n\n; run/main_scene="scenes/desk.tscn"\nrun/main_scene="scenes/desk.tscn"\n',
  };
  const project = kindsProject(files);
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    movedIn(project, 'scenes/desk.tscn', 'stage/desk.tscn');
    for (const name of [
      'scenes/NOTES.MD',
      'scenes/NOTES.TXT',
      'scenes/notes.rst',
      'scenes/CMakeLists.txt',
      'scenes/README.md',
    ]) {
      assert.equal(
        read(name),
        files[name]?.replace('"desk.tscn"', '"../stage/desk.tscn"'),
        `${name} follows the quoted path`,
      );
    }
    assert.equal(
      read('scenes/s.tscn'),
      files['scenes/s.tscn']?.replace('path="desk.tscn"', 'path="../stage/desk.tscn"'),
    );
    assert.equal(
      read('scenes/e.escn'),
      files['scenes/e.escn']?.replace('path="desk.tscn"', 'path="../stage/desk.tscn"'),
      'an .escn keeps its comment, node name, group and text, and its ext_resource follows',
    );
    assert.equal(
      read('scenes/plugin.cfg'),
      files['scenes/plugin.cfg']?.replace('script="desk.tscn"', 'script="../stage/desk.tscn"'),
    );
    assert.equal(
      read('scenes/k.gdextension'),
      files['scenes/k.gdextension']?.replace('Kit = "desk.tscn"', 'Kit = "../stage/desk.tscn"'),
    );
    assert.equal(
      read('scenes/data.cfg'),
      files['scenes/data.cfg']?.replace('scene="desk.tscn"', 'scene="../stage/desk.tscn"'),
    );
    assert.equal(
      read('project.godot'),
      'config_version=5\n\n[application]\n\n; run/main_scene="scenes/desk.tscn"\nrun/main_scene="stage/desk.tscn"\n',
      'a comment line stays and the setting follows',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** The same split for a folder: the files outside naming it, and the files inside reaching out. */
export function testAFolderMoveRewritesOnlyReferences(): void {
  const project = referencesProject();
  try {
    mkdirSync(join(project, 'game'));
    const outside = nonReferencesTo('../scenes/desk.tscn');
    for (const [name, content] of Object.entries(outside)) {
      writeFileSync(join(project, 'game', name), content);
    }
    writeFileSync(
      join(project, 'game', 'loads.gd'),
      'extends Node\n\nconst A := preload("../scenes/desk.tscn")\nconst B := load("../scenes/desk.tscn")\nconst C := ResourceLoader.load("../scenes/desk.tscn")\nconst D := "res://scenes/desk.tscn"\nconst E := load("scenes/desk.tscn")\nconst F := ResourceLoader.load("scenes/desk.tscn")\n',
    );
    writeFileSync(
      join(project, 'game', 'rel.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="../scenes/desk.tscn" id="1"]\n\n[node name="R" type="Node"]\n',
    );
    writeFileSync(join(project, 'art.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]));
    writeFileSync(
      join(project, 'scenes', 'reaches.gd'),
      'extends Node\n\nconst A := preload("../art.png")\nconst NAME := "../art.png"\n',
    );
    const read = (path: string): string => readFileSync(join(project, path), 'utf8');
    movedIn(project, 'scenes', 'ui/stage');
    for (const [name, content] of Object.entries(outside)) {
      if (name.startsWith('notes.')) {
        assert.equal(
          read(`game/${name}`),
          content.replace('"../scenes/desk.tscn"', '"../ui/stage/desk.tscn"'),
          `${name} outside follows the quoted word`,
        );
      } else if (name !== 'say.gd') {
        assert.equal(read(`game/${name}`), content, `${name} outside keeps the relative name as text`);
      }
    }
    assert.match(
      read('game/say.gd'),
      /print\("\.\.\/ui\/stage\/desk\.tscn"\)/,
      'a code string beside is followed',
    );
    assert.match(read('game/say.gd'), /# "\.\.\/scenes\/desk\.tscn" in a comment/, 'a comment is not');
    const loads = read('game/loads.gd');
    assert.match(loads, /const A := preload\("\.\.\/ui\/stage\/desk\.tscn"\)/, 'preload outside is followed');
    assert.match(
      loads,
      /const B := load\("\.\.\/scenes\/desk\.tscn"\)\nconst C := ResourceLoader\.load\("\.\.\/scenes\/desk\.tscn"\)/,
      'a load that names nothing from the root stays',
    );
    assert.match(loads, /const E := load\("ui\/stage\/desk\.tscn"\)/, 'load from the root is followed');
    assert.match(
      loads,
      /const F := ResourceLoader\.load\("ui\/stage\/desk\.tscn"\)/,
      'ResourceLoader.load from the root is followed',
    );
    assert.match(loads, /const D := "res:\/\/ui\/stage\/desk\.tscn"/, 'an absolute path outside is followed');
    assert.match(
      read('game/rel.tscn'),
      /path="\.\.\/ui\/stage\/desk\.tscn"/,
      'a relative ext_resource outside is followed',
    );
    const reaches = read('ui/stage/reaches.gd');
    assert.match(reaches, /preload\("\.\.\/\.\.\/art\.png"\)/, 'a load inside reaching out is followed');
    assert.match(
      reaches,
      /NAME := "\.\.\/\.\.\/art\.png"/,
      'a code string inside naming a file beside the script follows the script',
    );
    assert.match(read('ui/stage/label.tscn'), /text = "desk\.tscn"/, 'a label inside keeps its text');
    assert.match(
      read('ui/stage/loads.gd'),
      /preload\("desk\.tscn"\)/,
      'a path between files that moved together reads the same',
    );
    assert.match(
      read('ui/stage/absolute.tscn'),
      /path="res:\/\/ui\/stage\/desk\.tscn"/,
      'an absolute path inside is followed',
    );
    assert.match(
      read('project.godot'),
      /run\/main_scene="res:\/\/ui\/stage\/desk\.tscn"/,
      'project.godot is followed',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A class rename that moves its script follows references only, and leaves nothing under leftAlone
 * for a scene line whose class-name word the new path took away.
 */
export async function testARenameThatMovesAScriptFollowsOnlyReferences(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-rename-references-'));
  const files: Record<string, string> = {
    'Player.gd': 'class_name Player\nextends Node\n',
    'Player.gd.uid': 'uid://bplayer\n',
    'relative.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="Player.gd" id="1"]\n\n[node name="N" type="Node"]\nscript = ExtResource("1")\n',
    'absolute.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://Player.gd" id="1"]\n\n[node name="N" type="Node"]\nscript = ExtResource("1")\n',
    'label.tscn': '[gd_scene format=3]\n\n[node name="L" type="Label"]\ntext = "Player.gd"\n',
    'say.gd':
      'extends Node\n\nconst A := preload("Player.gd")\nconst B := load("Player.gd")\n\nfunc _ready() -> void:\n\tprint("Player.gd")\n',
    'notes.md': 'The file "Player.gd" holds the player.\n',
  };
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(project, path), content);
  }
  try {
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'Player.gd'),
        symbol: 'Player',
        newName: 'Hero',
        newScriptPath: join(project, 'heroes', 'hero.gd'),
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(outcome.ok, `the rename was refused: ${JSON.stringify(outcome)}`);
    applyRewrites(outcome.rewrites);
    const read = (path: string): string => readFileSync(join(project, path), 'utf8');
    assert.match(read('relative.tscn'), /path="heroes\/hero\.gd"/, 'a relative ext_resource is followed');
    assert.match(
      read('absolute.tscn'),
      /path="res:\/\/heroes\/hero\.gd"/,
      'an absolute ext_resource is followed',
    );
    assert.equal(read('label.tscn'), files['label.tscn'], 'a label keeps its text');
    assert.match(read('say.gd'), /preload\("heroes\/hero\.gd"\)/, 'preload is followed');
    assert.match(read('say.gd'), /const B := load\("heroes\/hero\.gd"\)/, 'load is followed');
    assert.match(
      read('say.gd'),
      /print\("heroes\/hero\.gd"\)/,
      'a string that names the file from the root is followed, print argument or not',
    );
    assert.equal(
      read('notes.md'),
      (files['notes.md'] ?? '').replace('"Player.gd"', '"heroes/hero.gd"'),
      'a quoted word in a note follows',
    );
    const left = asArray(get(outcome.report, 'leftAlone')).map(
      (one) => `${text(get(one, 'file'))}:${text(get(one, 'line'))}`,
    );
    assert.deepEqual(
      left.filter((one) => one.startsWith('res://relative.tscn') || one.startsWith('res://absolute.tscn')),
      [],
      `no scene line the path edit took the word from is left alone: ${JSON.stringify(left)}`,
    );
    assert.ok(
      left.some((one) => one.startsWith('res://label.tscn')),
      `a label that still says the word is: ${JSON.stringify(left)}`,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A file goes with its .import and its .uid, and a path inside a sidecar naming the file is
 * rewritten with it: an image whose .import still named the old source would be imported from a
 * file that is not there.
 */
export function testAMovedFileTakesItsSidecars(): void {
  const project = moveProject();
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    const image = movedIn(project, 'art/hero.png', 'art/heroes/hero.png');
    assert.ok(
      !existsSync(join(project, 'art', 'hero.png')) && !existsSync(join(project, 'art', 'hero.png.import')),
    );
    assert.deepEqual(readFileSync(join(project, 'art', 'heroes', 'hero.png')), MOVE_FIXTURE['art/hero.png']);
    assert.match(read('art/heroes/hero.png.import'), /source_file="res:\/\/art\/heroes\/hero\.png"/);
    assert.match(read('art/heroes/hero.png.import'), /uid="uid:\/\/bart"/);
    assert.match(read('scenes/hero.tscn'), /path="res:\/\/art\/heroes\/hero\.png"/);
    assert.deepEqual(get(image.report, 'moved', 'alongside'), ['res://art/heroes/hero.png.import']);

    const script = movedIn(project, 'game.gd', 'autoload/game.gd');
    assert.equal(read('autoload/game.gd.uid'), MOVE_FIXTURE['game.gd.uid']);
    assert.ok(!existsSync(join(project, 'game.gd.uid')));
    assert.match(read('project.godot'), /^Game="\*res:\/\/autoload\/game\.gd"$/m);
    assert.deepEqual(get(script.report, 'moved', 'alongside'), ['res://autoload/game.gd.uid']);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A directory goes with everything in it, and is gone from where it was. Paths between two files
 * that moved together are rewritten to the new place, and a relative one between them is left as
 * it was, since it still names the same file.
 */
export function testAMovedDirectoryTakesEverythingInIt(): void {
  const project = moveProject();
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    const outcome = movedIn(project, 'scenes', 'levels');
    assert.ok(!existsSync(join(project, 'scenes')), 'the directory is gone from where it was');
    assert.deepEqual(readdirSync(join(project, 'levels')).toSorted(), [
      'hero.tscn',
      'main.tscn',
      'old.scn',
      'spawner.gd',
      'spawner.gd.uid',
    ]);
    assert.deepEqual(get(outcome.report, 'moved'), {
      from: 'res://scenes',
      to: 'res://levels',
      files: 5,
      paths: [
        'res://levels/hero.tscn',
        'res://levels/main.tscn',
        'res://levels/old.scn',
        'res://levels/spawner.gd',
        'res://levels/spawner.gd.uid',
      ],
    });
    assert.match(read('project.godot'), /^run\/main_scene="res:\/\/levels\/main\.tscn"$/m);
    assert.match(read('levels/main.tscn'), /path="res:\/\/levels\/hero\.tscn"/);
    assert.equal(read('levels/spawner.gd'), MOVE_FIXTURE['scenes/spawner.gd']);
    assert.match(read('game.gd'), /"res:\/\/levels\/hero\.tscn"/);
    assert.deepEqual(
      asArray(get(outcome.report, 'leftAlone')).filter((one) => get(one, 'file') === 'res://game.gd'),
      [],
      'a longer name only beginning with the moved one is not a mention of it',
    );
    const binary = asArray(get(outcome.report, 'leftAlone')).find((one) => get(one, 'kind') === 'binary');
    assert.equal(
      get(binary, 'file'),
      'res://levels/old.scn',
      'a binary scene that moved with what it names still names the old path, at its new place',
    );
    assert.deepEqual(
      asArray(get(outcome.report, 'changed'))
        .map((one) => text(get(one, 'file')))
        .toSorted(),
      ['res://game.gd', 'res://levels/main.tscn', 'res://project.godot'],
      'a changed file is named where it now is, and one whose relative path still reads the same is not changed',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** Each move that cannot be made is refused before anything is written, and says why. */
export function testAMoveThatCannotBeMadeIsRefused(): void {
  const project = moveProject();
  try {
    mkdirSync(join(project, '.hidden'));
    mkdirSync(join(project, '.godot'));
    writeFileSync(join(project, '.godot', 'uid_cache.bin'), '');
    mkdirSync(join(project, 'kit'));
    writeFileSync(join(project, 'kit', '.gdignore'), '');
    mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(join(project, 'addons', 'gdharness_editor', VERSION_MARKER), '1.0.0\n');
    writeFileSync(join(project, 'addons', 'gdharness_editor', 'plugin.gd'), 'extends Node\n');
    const refusals: [string, string, RegExp][] = [
      ['.', 'elsewhere', /The project directory itself cannot be moved/],
      ['scenes/gone.tscn', 'levels/gone.tscn', /There is nothing at res:\/\/scenes\/gone\.tscn to move/],
      ['scenes/hero.tscn', 'scenes/main.tscn', /res:\/\/scenes\/main\.tscn already exists/],
      ['scenes', 'scenes/inner', /res:\/\/scenes cannot be moved into itself/],
      [
        'project.godot',
        'config/project.godot',
        /belongs to the engine where it is: it marks the project's root/,
      ],
      ['.godot', 'cache', /belongs to the engine where it is: \.godot is the engine's own cache/],
      ['.godot/uid_cache.bin', 'uid_cache.bin', /belongs to the engine where it is: \.godot is the engine's/],
      ['scenes/hero.tscn', '.hidden/hero.tscn', /under \.hidden, and the engine passes over/],
      ['scenes/hero.tscn', 'kit/hero.tscn', /holding a \.gdignore/],
      [
        'scenes/hero.tscn',
        'scenes/hero.scn',
        /picks how to read a file by its extension: give newPath the extension it has, \.tscn/,
      ],
      ['game.gd.uid', 'other.gd.uid', /res:\/\/game\.gd\.uid belongs to res:\/\/game\.gd and moves with it/],
      ['art/hero.png.import', 'hero.png.import', /belongs to res:\/\/art\/hero\.png/],
      [
        'addons/gdharness_editor/plugin.gd',
        'plugin.gd',
        /inside res:\/\/addons\/gdharness_editor, which gdharness installs/,
      ],
    ];
    for (const [from, to, reason] of refusals) {
      const outcome = planFileMove(project, join(project, from), join(project, to));
      assert.ok(!outcome.ok, `${from} to ${to} should be refused`);
      assert.match(outcome.reason, reason, `${from} to ${to}`);
    }
    const outside = planFileMove(project, join(project, 'game.gd'), join(project, '..', 'game.gd'));
    assert.ok(!outside.ok);
    assert.match(outside.reason, /newPath must be a path inside the project/);
    for (const [path, content] of Object.entries(MOVE_FIXTURE)) {
      assert.deepEqual(readFileSync(join(project, path)), Buffer.from(content), `${path} is as it was`);
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A move writes every file or none: one changed on disk since the plan stops it before anything is
 * written, and a write failing part of the way puts back what was already done.
 */
export function testAMoveWritesEveryFileOrNone(): void {
  const project = moveProject();
  const read = (path: string): string => readFileSync(join(project, path), 'utf8');
  try {
    const stale = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'actors', 'hero.tscn'),
    );
    assert.ok(stale.ok);
    writeFileSync(join(project, 'game.gd'), `${String(MOVE_FIXTURE['game.gd'])}# edited meanwhile\n`);
    assert.throws(() => {
      applyFileMove(stale);
    }, /res:\/\/game\.gd changed on disk while the move was being worked out, so nothing was written/);
    assert.equal(read('scenes/main.tscn'), MOVE_FIXTURE['scenes/main.tscn'], 'nothing was written');
    assert.ok(existsSync(join(project, 'scenes', 'hero.tscn')));

    // A read-only script whose own text changes, which fails the move after the rewrites.
    writeFileSync(
      join(project, 'scenes', 'hero.gd'),
      'extends Node\n\nconst SELF := preload("res://scenes/hero.gd")\n',
    );
    const blocked = planFileMove(
      project,
      join(project, 'scenes', 'hero.gd'),
      join(project, 'actors', 'deep', 'hero.gd'),
    );
    assert.ok(blocked.ok, JSON.stringify(blocked));
    chmodSync(join(project, 'scenes', 'hero.gd'), 0o444);
    try {
      assert.throws(
        () => {
          applyFileMove(blocked);
        },
        /EPERM|EACCES/,
        'the write into the read-only file fails',
      );
    } finally {
      chmodSync(join(project, 'scenes', 'hero.gd'), 0o666);
    }
    assert.equal(read('scenes/main.tscn'), MOVE_FIXTURE['scenes/main.tscn'], 'the rewrites were put back');
    assert.ok(existsSync(join(project, 'scenes', 'hero.gd')), 'and the file is where it was');
    assert.ok(!existsSync(join(project, 'actors')), 'the directories made for it are gone');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A file that already sits where a moved file or its sidecar would land stops the move. A sidecar's
 * target is found at planning, and a file that appears at the target after the plan is found when
 * the plan is applied.
 */
export function testAMoveStopsAtAFileAlreadyAtItsTarget(): void {
  const project = moveProject();
  try {
    mkdirSync(join(project, 'sprites'));
    writeFileSync(join(project, 'sprites', 'hero.png.import'), 'taken\n');
    const sidecar = planFileMove(
      project,
      join(project, 'art', 'hero.png'),
      join(project, 'sprites', 'hero.png'),
    );
    assert.ok(!sidecar.ok, 'the import file is in the way');
    assert.match(
      sidecar.reason,
      /res:\/\/sprites\/hero\.png\.import already exists, so nothing was moved there/,
    );

    const planned = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'actors', 'hero.tscn'),
    );
    assert.ok(planned.ok, JSON.stringify(planned));
    mkdirSync(join(project, 'actors'));
    writeFileSync(join(project, 'actors', 'hero.tscn'), 'taken\n');
    assert.throws(() => {
      applyFileMove(planned);
    }, /res:\/\/actors\/hero\.tscn already exists, so nothing was written/);
    assert.equal(readFileSync(join(project, 'actors', 'hero.tscn'), 'utf8'), 'taken\n');
    assert.ok(existsSync(join(project, 'scenes', 'hero.tscn')), 'the file is where it was');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** A move that fails halfway leaves no staging file behind. */
export function testAFailedMoveLeavesNoStagingFile(): void {
  const project = moveProject();
  try {
    const outcome = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'actors', 'hero.tscn'),
    );
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.ok(outcome.inPlace.some((rewrite) => rewrite.path === 'res://game.gd'));
    // Windows refuses a rename over a read-only file, so there the staged copy is written and the
    // rename fails. Linux and macOS allow that rename, so there the folder refuses the staged copy.
    const onWindows = process.platform === 'win32';
    const held = onWindows ? join(project, 'game.gd') : project;
    chmodSync(held, onWindows ? 0o444 : 0o555);
    try {
      assert.throws(() => {
        applyFileMove(outcome);
      }, /EPERM|EACCES/);
    } finally {
      chmodSync(held, onWindows ? 0o666 : 0o755);
    }
    assert.equal(readFileSync(join(project, 'game.gd'), 'utf8'), MOVE_FIXTURE['game.gd']);
    const left = readdirSync(project, { recursive: true }).map(String);
    assert.deepEqual(
      left.filter((path) => path.endsWith('.gdharness-move')),
      [],
    );
    assert.ok(left.includes('game.gd'), 'the move ran far enough to rewrite and fail');
    assert.ok(!existsSync(join(project, 'actors')));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** A plan refuses what it already knows the writes cannot do, and names why. */
export function testAMovePlanRefusesATargetTheWritesCannotUse(): void {
  const project = moveProject();
  try {
    writeFileSync(join(project, 'blocked'), 'a file where a directory has to be');
    const below = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'blocked', 'hero.tscn'),
    );
    assert.ok(!below.ok);
    assert.match(
      below.reason,
      /res:\/\/blocked is a file, so res:\/\/blocked\/hero\.tscn cannot go below it/,
    );

    writeFileSync(join(project, 'art', 'new.png.import'), 'an orphan sidecar');
    const sidecar = planFileMove(project, join(project, 'art', 'hero.png'), join(project, 'art', 'new.png'));
    assert.ok(!sidecar.ok);
    assert.match(sidecar.reason, /res:\/\/art\/new\.png\.import already exists/);

    mkdirSync(join(project, 'addons', 'gdharness_editor'), { recursive: true });
    writeFileSync(join(project, 'addons', 'gdharness_editor', '.gdharness-version'), '1.0.0\n');
    const addons = planFileMove(project, join(project, 'addons'), join(project, 'vendor'));
    assert.ok(!addons.ok);
    assert.match(addons.reason, /res:\/\/addons holds res:\/\/addons\/gdharness_editor/);
    assert.ok(existsSync(join(project, 'addons', 'gdharness_editor')));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** A rewritten file is refused when a byte outside the edit is not UTF-8, since it would be replaced. */
export function testAMoveRefusesToRewriteAFileThatIsNotUtf8(): void {
  const project = moveProject();
  try {
    const latin = Buffer.concat([
      Buffer.from('extends Node\n# caf', 'ascii'),
      Buffer.from([0xe9]),
      Buffer.from('\nconst HERO := preload("res://scenes/hero.tscn")\n', 'ascii'),
    ]);
    writeFileSync(join(project, 'menu.gd'), latin);
    const outcome = planFileMove(
      project,
      join(project, 'scenes', 'hero.tscn'),
      join(project, 'actors', 'hero.tscn'),
    );
    assert.ok(!outcome.ok);
    assert.match(outcome.reason, /res:\/\/menu\.gd is not valid UTF-8/);
    assert.deepEqual(readFileSync(join(project, 'menu.gd')), latin);
    assert.ok(existsSync(join(project, 'scenes', 'hero.tscn')));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** A target whose name starts with two dots is inside the project, and is judged as any other name. */
export function testAMoveTargetNamedWithTwoLeadingDotsIsInsideTheProject(): void {
  const project = moveProject();
  try {
    const outcome = planFileMove(project, join(project, 'game.gd'), join(project, '..game.gd'));
    assert.ok(!outcome.ok);
    assert.doesNotMatch(outcome.reason, /newPath must be a path inside the project/);
    assert.match(outcome.reason, /res:\/\/\.\.game\.gd is under \.\.game\.gd/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * A rename that changes only the case of a name is made, on a file system that does not tell the
 * two apart as on one that does, and the file then has the name asked for.
 */
export function testAMoveCanChangeOnlyTheCase(): void {
  const project = moveProject();
  try {
    movedIn(project, 'scenes/hero.tscn', 'scenes/Hero.tscn');
    assert.ok(
      readdirSync(join(project, 'scenes')).includes('Hero.tscn'),
      String(readdirSync(join(project, 'scenes'))),
    );
    assert.ok(!readdirSync(join(project, 'scenes')).includes('hero.tscn'));
    assert.match(
      readFileSync(join(project, 'scenes', 'main.tscn'), 'utf8'),
      /path="res:\/\/scenes\/Hero\.tscn"/,
    );
    movedIn(project, 'art', 'Art');
    assert.ok(readdirSync(project).includes('Art'), String(readdirSync(project)));
    assert.match(readFileSync(join(project, 'scenes', 'Hero.tscn'), 'utf8'), /path="res:\/\/Art\/hero\.png"/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/** A binary resource in a nested project is not one a move has to leave alone, and the project's own is. */
export function testAMoveListsNoBinaryResourceOfAFolderHoldingAProject(): void {
  const project = moveProject();
  try {
    writeTree(project, {
      'game_copy/project.godot': 'config_version=5\n',
      'game_copy/baked.scn': 'RSCN res://game.gd',
      'baked.scn': 'RSCN res://game.gd',
    });
    const outcome = planFileMove(project, join(project, 'game.gd'), join(project, 'moved_game.gd'));
    assert.ok(outcome.ok, `the move was refused: ${JSON.stringify(outcome)}`);
    const said = JSON.stringify(get(outcome.report, 'leftAlone'));
    assert.ok(said.includes('res://baked.scn'), `the project's own binary resource is listed: ${said}`);
    assert.ok(!said.includes('game_copy'), `and the nested project's is not: ${said}`);
  } finally {
    sweep(project);
  }
}

/** A rename lists a nested project's copy under leftAlone, in its own words, and does not change it. */
export async function testANestedProjectIsListedAndLeftUnchangedByARename(): Promise<void> {
  const mod = ['extends "res://told.gd"', '', 'var made: Told = Told.new()', ''].join('\n');
  const project = renameProjectWith({
    'game_copy/project.godot': 'config_version=5\n',
    'game_copy/mod.gd': mod,
    'kit/.gdignore': '',
    'kit/mod.gd': mod,
  });
  try {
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
    const { changed, left } = renameReadings(outcome.report);
    assert.ok(changed.includes('res://told.gd:1'), `the declaration is changed: ${JSON.stringify(changed)}`);
    assert.ok(
      !changed.some((one) => one.startsWith('res://game_copy/') || one.startsWith('res://kit/')),
      `nothing in the nested project or under the .gdignore is changed: ${JSON.stringify(changed)}`,
    );
    assert.deepEqual(
      left.filter((one) => one.startsWith('res://game_copy/') || one.startsWith('res://kit/')),
      ['res://game_copy/mod.gd:3:ignored', 'res://kit/mod.gd:3:ignored'],
    );
    const why = asArray(get(outcome.report, 'leftAlone'))
      .filter((one) => text(get(one, 'kind')) === 'ignored')
      .map((one) => text(get(one, 'why')));
    assert.deepEqual(why, [
      'in a folder holding a project.godot of its own, which the engine does not load as part of this project, so it was not changed',
      'under a directory holding a .gdignore, which the engine does not load, so it was not changed',
    ]);
    applyRewrites(outcome.rewrites);
    assert.equal(readFileSync(join(project, 'game_copy', 'mod.gd'), 'utf8'), mod);
  } finally {
    sweep(project);
  }
}

/** A script in a nested project is no script the engine sees, so a rename of it is refused saying so. */
export async function testARenameOfAScriptInANestedProjectIsRefused(): Promise<void> {
  const project = renameProjectWith({
    'game_copy/project.godot': 'config_version=5\n',
    'game_copy/ghost.gd': 'class_name Ghost\nextends Node\n',
  });
  try {
    const outcome = await renameSymbol(
      {
        projectPath: project,
        scriptPath: join(project, 'game_copy', 'ghost.gd'),
        symbol: 'Ghost',
        newName: 'Spirit',
        newScriptPath: null,
      },
      { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
    );
    assert.ok(!outcome.ok, 'the rename is refused');
    assert.match(outcome.reason, /is not among the scripts the engine sees: .* a project\.godot of its own/);
  } finally {
    sweep(project);
  }
}

/** A move into a nested project is refused, and one into an installed addon is not refused for that reason. */
export function testAMoveIntoAFolderHoldingAProjectIsRefused(): void {
  const project = moveProject();
  try {
    writeTree(project, {
      'game_copy/project.godot': 'config_version=5\n',
      'addons/gdharness_editor/plugin.gd': 'extends Node\n',
      [`addons/gdharness_editor/${VERSION_MARKER}`]: '1.0.0\n',
    });
    const outcome = planFileMove(
      project,
      join(project, 'scenes/hero.tscn'),
      join(project, 'game_copy/hero.tscn'),
    );
    assert.ok(!outcome.ok, 'the move is refused');
    assert.match(outcome.reason, /under a directory holding a project\.godot of its own/);
    assert.ok(existsSync(join(project, 'scenes', 'hero.tscn')), 'nothing moved');
    writeTree(project, { 'kit/.gdignore': '' });
    const ignored = planFileMove(project, join(project, 'scenes/hero.tscn'), join(project, 'kit/hero.tscn'));
    assert.ok(!ignored.ok, 'a move under a .gdignore is refused');
    assert.match(ignored.reason, /under a directory holding a \.gdignore, which the engine does not load/);
    const toAddon = planFileMove(
      project,
      join(project, 'scenes/hero.tscn'),
      join(project, 'addons/gdharness_editor/hero.tscn'),
    );
    assert.ok(
      toAddon.ok || !toAddon.reason.includes('the engine does not'),
      `an installed addon is loaded: ${JSON.stringify(toAddon)}`,
    );
  } finally {
    sweep(project);
  }
}

const HERO = 'class_name Hero\nextends Node\n\nvar speed: int = 1\n';

const USES_HERO = (head: string): string =>
  `${head}extends Node\n\nvar h: Hero = Hero.new()\n\n\nfunc f() -> int:\n\treturn h.speed\n`;

const KIT_HEAD = 'class_name Kit\nconst SELF := preload("res://kit/sub/s.gd")\n';

/** The paths of the files a rename reported as changed. */
function filesReported(report: Record<string, unknown>): string[] {
  const lines = renameReadings(report).changed;
  return [...new Set(lines.map((line) => line.slice(0, line.lastIndexOf(':'))))].toSorted();
}

/**
 * A script moved by a rename or a move takes along every path that names it, whichever path the
 * caller named it by: its real place, and each link to it. Named through one link, the move left
 * the scene and the preload naming another path pointing at nothing.
 */
export async function testAMoveFollowsEveryPathItsFileIsReachedBy(): Promise<void> {
  const root = tmpDir();
  const project = join(root, 'project');
  const scene = (path: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="Script" path="${path}" id="1"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n`;
  writeTree(project, {
    'project.godot': '',
    'real/r.gd': 'class_name Runner\nextends Node\n',
    'main.tscn': scene('res://real/r.gd'),
    'user.gd': 'extends Node\nconst R = preload("res://real/r.gd")\nvar r: Runner\n',
    'link_user.gd': 'extends Node\nconst R = preload("res://link/r.gd")\n',
    'kit/.gdignore': '',
    'kit/sub/s.gd': 'class_name Kit\nextends Node\n',
    'kit.tscn': scene('res://via1/s.gd'),
    'kit_user.gd': 'extends Node\nconst K = preload("res://via1/s.gd")\nvar k: Kit\n',
  });
  try {
    const made = [
      linkTo(join(project, 'real'), join(project, 'link')),
      linkTo(join(project, 'kit', 'sub'), join(project, 'via1')),
      linkTo(join(project, 'kit', 'sub'), join(project, 'via2')),
    ];
    assert.ok(!made.includes(false), 'the platform makes a link to a folder');
    const renamedTo = async (script: string, symbol: string, to: string, path: string): Promise<string[]> => {
      const outcome = await renameSymbol(
        { projectPath: project, scriptPath: script, symbol, newName: to, newScriptPath: join(project, path) },
        { namesTaken: engineSaying(), ...NO_LANGUAGE_SERVER },
      );
      assert.ok(outcome.ok, JSON.stringify(outcome));
      return filesReported(outcome.report);
    };
    assert.deepEqual(
      await renamedTo(join(project, 'link', 'r.gd'), 'Runner', 'Racer', 'racer.gd'),
      ['res://link/r.gd', 'res://link_user.gd', 'res://main.tscn', 'res://user.gd'],
      'named through the link, the paths naming its real place follow it',
    );
    const real = planFileMove(project, join(project, 'link', 'r.gd'), join(project, 'moved.gd'));
    assert.ok(real.ok, JSON.stringify(real));
    assert.deepEqual(
      filesReported(real.report),
      ['res://link_user.gd', 'res://main.tscn', 'res://user.gd'],
      'a move named through the link takes the path through it as well as the real one',
    );
    assert.deepEqual(
      await renamedTo(join(project, 'via2', 's.gd'), 'Kit', 'Gear', 'gear.gd'),
      ['res://kit.tscn', 'res://kit_user.gd', 'res://via2/s.gd'],
      'named through one link, the paths through the other follow it',
    );
    const moved = planFileMove(project, join(project, 'via2', 's.gd'), join(project, 'gear.gd'));
    assert.ok(moved.ok, JSON.stringify(moved));
    assert.deepEqual(
      filesReported(moved.report),
      ['res://kit.tscn', 'res://kit_user.gd'],
      'a move named through one link takes the paths through the other',
    );
    assert.deepEqual(
      moved.moved.map((file) => file.from),
      ['res://kit/sub/s.gd'],
      'and moves the file once',
    );
  } finally {
    sweep(root);
  }
}

/**
 * A binary file moved by a file or a folder move takes every path that names it along, the link
 * spelling too, though the scan reads no text of it. Its `.import` sidecar moves once.
 */
export function testAMovedBinaryIsNamedByEveryPathItIsReachedBy(): void {
  const root = tmpDir();
  const project = join(root, 'project');
  const scene = (path: string): string =>
    `[gd_scene format=3]\n\n[ext_resource type="Texture2D" path="${path}" id="1"]\n\n[node name="Main" type="Sprite2D"]\ntexture = ExtResource("1")\n`;
  writeTree(project, {
    'project.godot': '',
    'real/icon.png': 'not really a png',
    'real/icon.png.import': '[deps]\nsource_file="res://real/icon.png"\n',
    'main.tscn': scene('res://link/icon.png'),
    'other.tscn': scene('res://real/icon.png'),
  });
  try {
    assert.ok(linkTo(join(project, 'real'), join(project, 'link')), 'the platform makes a link to a folder');
    const mentioning = (outcome: ReturnType<typeof planFileMove>, path: string): string => {
      assert.ok(outcome.ok, JSON.stringify(outcome));
      const rewrite = outcome.inPlace.find((one) => one.path === path);
      assert.ok(rewrite !== undefined, `${path} is rewritten`);
      return rewrite.after;
    };
    for (const through of ['link', 'real']) {
      const outcome = planFileMove(project, join(project, through, 'icon.png'), join(project, 'moved.png'));
      assert.ok(outcome.ok, JSON.stringify(outcome));
      assert.match(mentioning(outcome, 'res://main.tscn'), /path="res:\/\/moved\.png"/, `through ${through}`);
      assert.match(
        mentioning(outcome, 'res://other.tscn'),
        /path="res:\/\/moved\.png"/,
        `through ${through}`,
      );
      assert.deepEqual(
        outcome.moved.map((file) => file.from).toSorted(),
        ['res://real/icon.png', 'res://real/icon.png.import'],
        'the file and its sidecar move once each',
      );
    }
    const folder = planFileMove(project, join(project, 'link'), join(project, 'gone'));
    assert.match(mentioning(folder, 'res://main.tscn'), /path="res:\/\/gone\/icon\.png"/);
    assert.match(mentioning(folder, 'res://other.tscn'), /path="res:\/\/gone\/icon\.png"/);
  } finally {
    sweep(root);
  }
}

/**
 * A link inside a moved folder goes with it in the one rename, and the paths through it follow. What
 * it leads to does not move.
 */
export function testALinkInsideAMovedFolderMovesWithIt(): void {
  const root = tmpDir();
  const project = join(root, 'project');
  const scene = (paths: string[]): string =>
    `[gd_scene format=3]\n\n${paths.map((path, index) => `[ext_resource type="Script" path="${path}" id="${String(index + 1)}"]\n`).join('')}\n[node name="Main" type="Node"]\n`;
  writeTree(project, {
    'project.godot': '',
    'pack/p.gd': 'extends Node\n',
    'shared/a.gd': 'extends Node\n',
    'main.tscn': scene(['res://pack/lnk/a.gd', 'res://shared/a.gd', 'res://pack/p.gd']),
  });
  try {
    assert.ok(linkTo(join(project, 'shared'), join(project, 'pack', 'lnk')), 'the platform makes a link');
    const outcome = planFileMove(project, join(project, 'pack'), join(project, 'newpack'));
    assert.ok(outcome.ok, JSON.stringify(outcome));
    assert.deepEqual(
      outcome.moved.map((file) => `${file.from} -> ${file.to}`),
      ['res://pack/p.gd -> res://newpack/p.gd'],
      'the files behind the link do not move, and nothing garbled is listed',
    );
    const scened = outcome.inPlace.find((one) => one.path === 'res://main.tscn')?.after ?? '';
    assert.match(
      scened,
      /path="res:\/\/newpack\/lnk\/a\.gd"/,
      'the path through the link follows the folder',
    );
    assert.match(scened, /path="res:\/\/shared\/a\.gd"/, 'the path to the real place stays');
    assert.match(scened, /path="res:\/\/newpack\/p\.gd"/);
    assert.deepEqual(outcome.report['leftAlone'] ?? [], [], 'nothing is left naming the old folder');
  } finally {
    sweep(root);
  }
}

/**
 * A script only links reach resolves its relative paths against the path the engine loads it by.
 * Moved, `preload("h.gd")` names a path the walk reaches, not one under the `.gdignore`.
 */
export function testAMovedScriptKeepsItsRelativePathsOnAWalkedRoute(): void {
  const root = tmpDir();
  const project = join(root, 'project');
  writeTree(project, {
    'project.godot': '',
    'kit/.gdignore': '',
    'kit/sub/s.gd': 'extends Node\nconst H = preload("h.gd")\n',
    'kit/sub/h.gd': 'extends Node\n',
  });
  try {
    const made = [
      linkTo(join(project, 'kit', 'sub'), join(project, 'via1')),
      linkTo(join(project, 'kit', 'sub'), join(project, 'via2')),
    ];
    assert.ok(!made.includes(false), 'the platform makes a link to a folder');
    const outcome = planFileMove(project, join(project, 'via2', 's.gd'), join(project, 'gear.gd'));
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const after = outcome.moved.find((file) => file.from === 'res://kit/sub/s.gd')?.text?.after ?? '';
    assert.match(after, /preload\("via[12]\/h\.gd"\)/, after);
    assert.ok(!after.includes('kit/'), `no path under the .gdignore: ${after}`);
  } finally {
    sweep(root);
  }
}

/** A project where `real` is reached by the link `link`, and `kit/sub` by `via1` and `via2` below a `.gdignore`. */
function projectWithTwoPaths(): { root: string; project: string } {
  const root = tmpDir();
  const project = join(root, 'project');
  writeTree(project, {
    'project.godot': '',
    'hero.gd': HERO,
    'real/r.gd': USES_HERO(''),
    'kit/.gdignore': '',
    'kit/sub/s.gd': USES_HERO(KIT_HEAD),
    'other/.gdignore': '',
    'other/x.gd': 'extends Node\n# Hero\n',
    'kit/deep/project.godot': '',
    'kit/deep/d.gd': 'extends Node\n',
  });
  writeTree(root, { 'outside/o.gd': USES_HERO('') });
  const made = [
    linkTo(join(project, 'real'), join(project, 'link')),
    linkTo(join(project, 'kit', 'sub'), join(project, 'via1')),
    linkTo(join(project, 'kit', 'sub'), join(project, 'via2')),
    linkTo(join(project, 'other'), join(project, 'kit', 'lnk')),
    linkTo(join(project, 'kit'), join(project, 'other', 'back')),
    linkTo(join(project, 'other'), join(project, 'aaa')),
    linkTo(join(root, 'outside'), join(project, 'shared')),
    linkTo(join(root, 'outside'), join(project, 'kit', 'far')),
  ];
  assert.ok(!made.includes(false), 'the platform makes a link to a folder');
  return { root, project };
}

async function renamedIn(
  project: string,
  request: { script: string; symbol: string; to: string },
  services: Pick<RenameServices, 'references' | 'definitions'> = NO_LANGUAGE_SERVER,
): Promise<Extract<Awaited<ReturnType<typeof renameSymbol>>, { ok: true }>> {
  const outcome = await renameSymbol(
    {
      projectPath: project,
      scriptPath: request.script,
      symbol: request.symbol,
      newName: request.to,
      newScriptPath: null,
    },
    { namesTaken: engineSaying(), ...services },
  );
  assert.ok(outcome.ok, `the rename of ${request.symbol} was refused: ${JSON.stringify(outcome)}`);
  return outcome;
}

/** A language server that answers the references of `Hero.speed` with a place in each of three files. */
function referencesToSpeed(project: string): Pick<RenameServices, 'references' | 'definitions'> {
  const place = (file: string, source: string): { file: string; line: number; character: number } => {
    const lines = source.split('\n');
    const line = lines.findIndex((one) => one.includes('speed'));
    return { file, line, character: lines[line]?.indexOf('speed') ?? 0 };
  };
  const answer = [
    place(join(project, 'hero.gd'), HERO),
    place(join(project, 'real', 'r.gd'), USES_HERO('')),
    place(join(project, 'kit', 'sub', 's.gd'), USES_HERO(KIT_HEAD)),
  ];
  return {
    references: async () => await Promise.resolve(answer),
    definitions: async () => await Promise.resolve([]),
  };
}

export async function testAFileTwoPathsReachIsRenamedOnce(): Promise<void> {
  const { root, project } = projectWithTwoPaths();
  try {
    const kitPath = (spelling: string): string => join(project, spelling, 's.gd');
    const kitRename = async (script: string): Promise<string[]> =>
      filesReported((await renamedIn(project, { script, symbol: 'Kit', to: 'Gear' })).report);

    // A file two paths reach is one text, under the path the caller named or its own.
    assert.deepEqual(
      [
        projectTexts(project).find((file) => file.path === 'res://real/r.gd')?.realPath,
        projectTexts(project).some((file) => file.path === 'res://link/r.gd'),
      ],
      [undefined, false],
      'the file under its own path, and not under the link',
    );
    const named = projectTexts(project, ['res://link/r.gd']);
    assert.deepEqual(
      [
        named.find((file) => file.path === 'res://link/r.gd')?.realPath,
        named.some((file) => file.path === 'res://real/r.gd'),
      ],
      ['res://real/r.gd', false],
      'the file under the path named, which says where it lives',
    );

    // A file only links reach, named through one of them or by its real place.
    assert.deepEqual(await kitRename(kitPath('via2')), ['res://via2/s.gd'], 'the path the caller gave');
    assert.deepEqual(
      await kitRename(join(project, 'kit', 'sub', 's.gd')),
      ['res://via1/s.gd'],
      'the first link path when the caller named the real one',
    );
    const viaOne = projectTexts(project).find((file) => file.path === 'res://via1/s.gd');
    assert.equal(viaOne?.realPath, 'res://kit/sub/s.gd');
    assert.ok(
      !ignoredTexts(project).some((file) => file.path === 'res://kit/sub/s.gd'),
      'a file the project reaches is no copy left alone',
    );

    // Where the file system ignores case, a name in another case stands for the path the walk holds.
    if (process.platform === 'win32' || process.platform === 'darwin') {
      assert.deepEqual(await kitRename(kitPath('Via2')), ['res://via2/s.gd']);
      assert.ok(
        projectTexts(project, ['res://Via2/s.gd']).some((file) => file.path === 'res://via2/s.gd'),
        'the walk spells the path, not the caller',
      );
    } else {
      console.log('skipped: this file system tells case apart, so no path in another case opens');
    }

    // A member rename, whose places the language server spells by the real path.
    const member = await renamedIn(
      project,
      { script: join(project, 'hero.gd'), symbol: 'speed', to: 'pace' },
      referencesToSpeed(project),
    );
    assert.deepEqual(filesReported(member.report), ['res://hero.gd', 'res://real/r.gd', 'res://via1/s.gd']);

    // Nothing behind a link out is read, and the left-out copies are listed once.
    const files = [...projectTexts(project), ...ignoredTexts(project)].map((file) => file.path);
    assert.ok(!files.some((path) => path.endsWith('/o.gd')), `nothing outside is read: ${files.join(', ')}`);
    assert.deepEqual(
      ignoredTexts(project)
        .filter((file) => file.path.endsWith('x.gd') || file.path.endsWith('d.gd'))
        .map((file) => [file.path, file.why, file.folder]),
      [
        ['res://other/x.gd', 'gdignore', 'res://other/'],
        ['res://kit/deep/d.gd', 'gdignore', 'res://kit/'],
      ],
      'each copy once, with the topmost left-out folder above it and its reason',
    );
    writeTree(root, { 'outside/f.gd': '' });
    const fileLinked = linkTo(join(root, 'outside', 'f.gd'), join(project, 'flink.gd'), 'file');
    assert.deepEqual(linksOut(project), fileLinked ? ['res://flink.gd', 'res://shared/'] : ['res://shared/']);
    if (!fileLinked) {
      console.log('skipped: this platform refuses a link to a file');
    }

    // A move spells its source by the real path, and a file only a link reaches is the file it moves.
    const moved = planFileMove(project, join(project, 'kit', 'sub', 's.gd'), join(project, 't.gd'));
    assert.ok(moved.ok, JSON.stringify(moved));
    assert.deepEqual(
      [moved.inPlace.length, filesReported(moved.report), moved.moved.map((one) => one.to)],
      [0, ['res://t.gd'], ['res://t.gd']],
    );

    // The class rename, last since it writes: the file two paths reach is changed and counted once.
    const outcome = await renamedIn(project, {
      script: join(project, 'hero.gd'),
      symbol: 'Hero',
      to: 'Champion',
    });
    const left = JSON.stringify(get(outcome.report, 'leftAlone') ?? []);
    assert.deepEqual(filesReported(outcome.report), ['res://hero.gd', 'res://real/r.gd', 'res://via1/s.gd']);
    assert.equal(get(get(outcome.report, 'summary'), 'filesChanged'), 3);
    assert.ok(!/real\/r\.gd|link\/r\.gd/.test(left), `left alone names neither path: ${left}`);
    applyRewrites(outcome.rewrites);
    assert.match(readFileSync(join(project, 'real', 'r.gd'), 'utf8'), /var h: Champion = Champion\.new\(\)/);
  } finally {
    sweep(root);
  }
}
