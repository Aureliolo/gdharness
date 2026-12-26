import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { planFileMove } from '../../src/file-move.js';
import { asArray, get, text } from '../support/json.js';
import { MOVE_FIXTURE, movedIn, moveProject } from '../support/regression/move-projects.js';
import { caseMoveProject } from '../support/regression/move-spellings.js';
import { assertResourcesExist, assertScriptsLoad } from '../support/regression/moved-loads.js';
import { LINKED_DESK, writeTree } from '../support/regression/scene-trees.js';
import { sweep } from '../support/sweep.js';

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

export function testAMoveNamesAPathFromTheRootItLeftAlone(): void {
  const project = moveProject();
  try {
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
