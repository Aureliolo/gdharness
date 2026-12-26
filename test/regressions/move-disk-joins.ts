import assert from 'node:assert/strict';
import { existsSync, linkSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { scriptsOf } from '../../src/class-graph.js';
import { planFileMove } from '../../src/file-move.js';
import { joinedByTheDisk, reachedAt } from '../../src/path-joins.js';
import { literalTargets } from '../../src/path-literals.js';
import type { ProjectText } from '../../src/project-scan.js';
import { movedIn } from '../support/regression/move-projects.js';
import { caseMoveProject } from '../support/regression/move-spellings.js';
import { LINKED_DESK, linkTo, tmpDir, writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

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
