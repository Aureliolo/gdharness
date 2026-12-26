import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readClassNote } from '../../src/class-note.js';
import { asArray, get, text } from '../support/json.js';
import { withAnEngineBesideAnEditorOfAnotherProject } from '../support/regression/editor-beside-project.js';

export async function testAClassCreatedBesideAnotherProjectsEditorIsNotScannedThere(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async ({ otherProject, toolsAsked, call, openEditor }) => {
    await openEditor();
    const created = await call('script_edit', {
      projectPath: otherProject,
      op: 'create',
      scriptPath: 'res://beside_class.gd',
      className: 'BesideClass',
      extends: 'RefCounted',
    });
    assert.deepEqual(
      [
        get(created.answer, 'registered'),
        get(created.answer, 'editorRescanned'),
        get(created.answer, 'editorRescanNote'),
      ],
      [true, undefined, undefined],
      created.said,
    );
    assert.match(text(get(created.answer, 'classesUnchecked')), /open on .*not this one/, created.said);
    assert.deepEqual(toolsAsked, [], 'the editor was asked nothing');
  });
}

export async function testAClassRenamedBesideAnotherProjectsEditorIsSettledOnDisk(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async ({ otherProject, toolsAsked, call, openEditor }) => {
    await openEditor();
    writeFileSync(
      join(otherProject, 'told.gd'),
      'class_name Told\nextends RefCounted\n\n\nfunc say() -> String:\n\treturn "told"\n',
    );
    writeFileSync(join(otherProject, 'teller.gd'), 'extends Node\n\nvar typed: Told = Told.new()\n');
    const renamed = await call('script_edit', {
      projectPath: otherProject,
      op: 'rename',
      scriptPath: 'res://told.gd',
      symbol: 'Told',
      newName: 'Phrasing',
    });
    assert.deepEqual(
      [
        get(renamed.answer, 'ok'),
        get(renamed.answer, 'editor'),
        get(renamed.answer, 'classCache', 'added'),
        get(renamed.answer, 'compiled', 'failed'),
      ],
      [true, undefined, ['Phrasing'], []],
      renamed.said,
    );
    assert.equal(
      readFileSync(join(otherProject, 'teller.gd'), 'utf8'),
      'extends Node\n\nvar typed: Phrasing = Phrasing.new()\n',
    );
    assert.deepEqual(toolsAsked, [], 'the editor was asked nothing');
  });
}

export async function testAClassLostBesideAnotherProjectsEditorIsNotLaidOnThatEditor(): Promise<void> {
  await withAnEngineBesideAnEditorOfAnotherProject(async ({ otherProject, toolsAsked, call, openEditor }) => {
    await openEditor();
    const refresh = async (): Promise<{ said: string; answer: unknown }> =>
      await call('project_import', { projectPath: otherProject, op: 'refresh_classes' });
    const cache = join(otherProject, '.godot', 'global_script_class_cache.cfg');
    await refresh();
    const withoutSquire = readFileSync(cache, 'utf8');
    writeFileSync(join(otherProject, 'squire.gd'), 'class_name Squire\nextends RefCounted\n');
    const first = await refresh();
    assert.deepEqual(asArray(get(first.answer, 'added') ?? []).map(String), ['Squire'], first.said);

    writeFileSync(cache, withoutSquire);
    const second = await refresh();
    assert.deepEqual(asArray(get(second.answer, 'added') ?? []).map(String), ['Squire'], second.said);
    assert.deepEqual(
      [
        get(second.answer, 'lostSinceLastRebuild'),
        get(second.answer, 'note'),
        readClassNote(otherProject)?.shortListEditorPid,
      ],
      [undefined, undefined, undefined],
      second.said,
    );
    assert.deepEqual(toolsAsked, [], 'the editor was asked nothing');
  });
}
