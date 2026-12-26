import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cachedClasses,
  cacheWrittenAt,
  heldButGone,
  staleClassNames,
  unknownTypeIn,
  unloadedTypes,
  unseenByEditor,
} from '../../src/class-cache.js';
import { sweep } from '../support/sweep.js';

export function testStaleClassesAreReadFromDisk(): void {
  const sandbox = mkdtempSync(join(tmpdir(), 'gdharness-class-cache-'));
  const cache = join(sandbox, '.godot', 'global_script_class_cache.cfg');
  const entry = (name: string, path: string): string =>
    `list=[{\n"base": &"Node",\n"class": &"${name}",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "${path}"\n}]\n`;
  try {
    mkdirSync(join(sandbox, 'scripts'), { recursive: true });
    writeFileSync(join(sandbox, 'scripts', 'hero.gd'), 'class_name Hero\nextends Node\n');
    writeFileSync(join(sandbox, 'scripts', 'plain.gd'), 'extends Node\n');

    assert.deepEqual(
      staleClassNames(sandbox),
      ['Hero'],
      'with no cache at all the engine knows no class_name, so every declaration is stale',
    );

    mkdirSync(join(sandbox, '.godot'), { recursive: true });
    writeFileSync(cache, entry('Hero', 'res://scripts/hero.gd'));
    assert.deepEqual(staleClassNames(sandbox), [], 'a cache listing it where it is is current');

    writeFileSync(cache, entry('Hero', 'res://old/hero.gd'));
    assert.deepEqual(
      staleClassNames(sandbox),
      ['Hero'],
      'a cache recording it at a path it has left is stale, not current',
    );

    writeFileSync(join(sandbox, 'scripts', 'squire.gd'), 'class_name Squire\nextends Hero\n');
    writeFileSync(cache, entry('Hero', 'res://scripts/hero.gd'));
    assert.deepEqual(staleClassNames(sandbox), ['Squire'], 'and a declaration written since is too');
  } finally {
    sweep(sandbox);
  }
}

export function testClassesAnEditorIsNotHolding(): void {
  const sandbox = mkdtempSync(join(tmpdir(), 'gdharness-editor-classes-'));
  try {
    mkdirSync(join(sandbox, 'scripts'), { recursive: true });
    mkdirSync(join(sandbox, '.godot'), { recursive: true });
    writeFileSync(join(sandbox, 'scripts', 'hero.gd'), 'class_name Hero\nextends Node\n');
    writeFileSync(join(sandbox, 'scripts', 'squire.gd'), 'class_name Squire\nextends Node\n');
    writeFileSync(
      join(sandbox, '.godot', 'global_script_class_cache.cfg'),
      'list=[{\n"class": &"Hero",\n"path": "res://scripts/hero.gd"\n}, {\n"class": &"Squire",\n"path": "res://scripts/squire.gd"\n}]\n',
    );

    assert.deepEqual(staleClassNames(sandbox), [], 'the disk agrees with itself, which is the trap');
    assert.deepEqual(
      unseenByEditor(sandbox, ['Hero', 'Squire']),
      [],
      'an editor holding both has nothing to report',
    );
    assert.deepEqual(
      unseenByEditor(sandbox, ['Hero']),
      [{ className: 'Squire', path: 'res://scripts/squire.gd' }],
      'and one holding only the older class names the newer one, with the script that declares it',
    );

    writeFileSync(
      join(sandbox, '.godot', 'global_script_class_cache.cfg'),
      'list=[{\n"class": &"Hero",\n"path": "res://scripts/hero.gd"\n}]\n',
    );
    assert.deepEqual(
      unseenByEditor(sandbox, ['Hero']),
      [{ className: 'Squire', path: 'res://scripts/squire.gd' }],
      'a declaration missing from the cache and from the editor is still named',
    );
    writeFileSync(
      join(sandbox, '.godot', 'global_script_class_cache.cfg'),
      'list=[{\n"class": &"Hero",\n"path": "res://scripts/hero.gd"\n}, {\n"class": &"Squire",\n"path": "res://scripts/squire.gd"\n}]\n',
    );

    assert.deepEqual(
      unseenByEditor(sandbox, ['Hero', 'Squire', 'Departed']),
      [],
      'a name only the editor has is not a class it cannot see',
    );

    mkdirSync(join(sandbox, 'vendor'), { recursive: true });
    writeFileSync(join(sandbox, 'vendor', '.gdignore'), '');
    writeFileSync(join(sandbox, 'vendor', 'stowaway.gd'), 'class_name Stowaway\nextends Node\n');
    assert.deepEqual(
      unseenByEditor(sandbox, ['Hero', 'Squire']),
      [],
      'a declaration the engine itself skips is not one the editor is missing',
    );
    assert.deepEqual(staleClassNames(sandbox), [], 'and it is not missing from the cache either');

    const cache = join(sandbox, '.godot', 'global_script_class_cache.cfg');
    const before = cachedClasses(sandbox);
    assert.deepEqual(
      [...(before?.keys() ?? [])],
      ['Hero', 'Squire'],
      'the cache reader should name what the file holds, in the order it holds it',
    );
    const wasWritten = cacheWrittenAt(sandbox);
    assert.ok(typeof wasWritten === 'number' && wasWritten > 0, 'and say when it was written');

    writeFileSync(cache, 'list=[{\n"class": &"Hero",\n"path": "res://scripts/hero.gd"\n}]\n');
    const after = cachedClasses(sandbox);
    assert.deepEqual(
      [...(before?.keys() ?? [])].filter((name) => !after?.has(name)),
      ['Squire'],
      'and a class that was there before and is not now is the one to name',
    );
    assert.equal(cachedClasses(join(sandbox, 'nowhere')), null, 'a project with no cache has no list');
    assert.equal(cacheWrittenAt(join(sandbox, 'nowhere')), null, 'and no time it was written');
  } finally {
    sweep(sandbox);
  }
}

export function testAClassTheEditorHoldsAfterItsScriptIsGoneIsNamed(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-held-'));
  try {
    writeFileSync(join(project, 'kept.gd'), 'class_name Kept\nextends Node\n');
    writeFileSync(join(project, 'plain.gd'), 'extends Node\n');
    writeFileSync(join(project, 'assert.gd'), '@abstract class_name GdUnitAssert\nextends RefCounted\n');
    writeFileSync(join(project, 'stage.gd'), '@tool @abstract class_name IGdUnitExecutionStage\n');
    writeFileSync(join(project, 'iconed.gd'), '@icon("res://icon.svg") class_name Iconed\nextends Node\n');
    writeFileSync(join(project, 'own_line.gd'), '@abstract\nclass_name OnItsOwnLine\nextends Node\n');

    const annotated = ['GdUnitAssert', 'IGdUnitExecutionStage', 'Iconed', 'OnItsOwnLine'];
    assert.deepEqual(
      heldButGone(project, ['Kept', ...annotated]),
      [],
      'an annotated declaration is a declaration, and none of these is gone',
    );
    assert.deepEqual(
      heldButGone(project, ['Kept', 'Gone']),
      ['Gone'],
      'the one with no declaration left is the one the editor will write back over the cache',
    );
    assert.deepEqual(
      heldButGone(project, ['Kept']),
      [],
      'and an editor holding exactly what is declared has nothing to report',
    );
    assert.deepEqual(
      heldButGone(project, ['Gone', 'AlsoGone', 'Kept']),
      ['AlsoGone', 'Gone'],
      'several are named, sorted, so the note reads the same whatever order the editor listed them',
    );

    assert.deepEqual(
      unseenByEditor(project, ['Gone']).map((one) => one.className),
      ['GdUnitAssert', 'IGdUnitExecutionStage', 'Iconed', 'Kept', 'OnItsOwnLine'],
      'the editor missing a declared class is still the other answer, and still separate from this one',
    );
  } finally {
    sweep(project);
  }
}

export function testAClassTheEditorHasNotLoadedIsToldApartFromOneTheCacheLacks(): void {
  for (const message of [
    'Could not find base class "ClosingLine".',
    'Identifier "ClosingLines" not declared in the current scope.',
    'Could not find type "Game" in the current scope.',
    'Cannot find class "Game"',
  ]) {
    assert.ok(unknownTypeIn(message) !== null, `${message} names a type this can check`);
  }
  assert.equal(unknownTypeIn('Could not find base class "ClosingLine".'), 'ClosingLine');
  assert.equal(unknownTypeIn('Identifier "ClosingLines" not declared in the current scope.'), 'ClosingLines');
  assert.equal(
    unknownTypeIn('The method "is_finished()" is not present on the inferred type "Game".'),
    null,
    'the member shape is the other check, and reading it here would answer it twice',
  );

  const declared = new Map([
    ['ClosingLine', 'res://scripts/closing_line.gd'],
    ['ClosingLines', 'res://scripts/closing_lines.gd'],
    ['Settled', 'res://scripts/settled.gd'],
  ]);
  const cached = new Map([['Settled', 'res://scripts/settled.gd']]);

  const found = unloadedTypes(
    [
      'Could not find base class "ClosingLine".',
      'Identifier "ClosingLines" not declared in the current scope.',
      'Identifier "ClosingLines" not declared in the current scope.',
      'Could not find base class "Settled".',
      'Identifier "some_local" not declared in the current scope.',
    ],
    declared,
    cached,
  );

  assert.deepEqual(
    found,
    [
      { type: 'ClosingLine', declaredIn: 'res://scripts/closing_line.gd', inTheClassCache: false },
      { type: 'ClosingLines', declaredIn: 'res://scripts/closing_lines.gd', inTheClassCache: false },
      { type: 'Settled', declaredIn: 'res://scripts/settled.gd', inTheClassCache: true },
    ],
    'each declared class once, with the cache answer that picks the remedy',
  );

  assert.equal(
    found.some((type) => type.type === 'some_local'),
    false,
    'a name the project declares nowhere is left alone',
  );
  assert.deepEqual(
    unloadedTypes(['Could not find base class "ClosingLine".'], new Map(), null),
    [],
    'and a project that declares nothing yields nothing rather than everything',
  );
}
