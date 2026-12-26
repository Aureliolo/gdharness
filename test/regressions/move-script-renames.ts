import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renameSymbol } from '../../src/rename-symbol.js';
import { applyRewrites } from '../../src/rewrites.js';
import { get } from '../support/json.js';
import { movedIn } from '../support/regression/move-projects.js';
import { caseMoveProject } from '../support/regression/move-spellings.js';
import { assertScriptsLoad } from '../support/regression/moved-loads.js';
import { engineSaying } from '../support/regression/rename-projects.js';
import { LINKED_DESK, writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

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
