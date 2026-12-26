import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { planFileMove } from '../../src/file-move.js';
import { renameSymbol } from '../../src/rename-symbol.js';
import { applyRewrites } from '../../src/rewrites.js';
import { asArray, get } from '../support/json.js';
import { movedIn } from '../support/regression/move-projects.js';
import { caseMoveProject, plannedTexts, sceneNaming } from '../support/regression/move-spellings.js';
import { assertLoads, loadedNames } from '../support/regression/moved-loads.js';
import { engineSaying, renameProjectWith } from '../support/regression/rename-projects.js';
import { LINKED_DESK } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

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

function sceneInstancing(paths: readonly string[]): string {
  const resources = paths.map(
    (path, at) => `[ext_resource type="PackedScene" path="${path}" id="${at + 1}_s"]\n`,
  );
  const nodes = paths.map(
    (_path, at) => `[node name="N${at + 1}" parent="." instance=ExtResource("${at + 1}_s")]\n`,
  );
  return `[gd_scene format=3]\n\n${resources.join('')}\n[node name="Root" type="Node3D"]\n${nodes.join('')}`;
}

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
