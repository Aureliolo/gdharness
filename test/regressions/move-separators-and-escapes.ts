import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { get } from '../support/json.js';
import { movedIn } from '../support/regression/move-projects.js';
import { caseMoveProject, plannedTexts, sceneNaming } from '../support/regression/move-spellings.js';
import { assertLoads, assertScriptsLoad } from '../support/regression/moved-loads.js';
import { LINKED_DESK } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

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

export function testAControlCharacterInAStringNamesNoFile(): void {
  const use =
    'const A := "res://a\\tb.tscn"\nconst B := "a\\tb.tscn"\nconst C := "res://a\\nb.tscn"\nconst D := "a\\nb.tscn"\n';
  const after = plannedTexts({ 'use.gd': use }, [
    ['res://a\tb.tscn', 'res://newdir/a\tb.tscn'],
    ['res://a\nb.tscn', 'res://newdir/a\nb.tscn'],
  ]);
  assert.equal(after['use.gd'], use);
}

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
