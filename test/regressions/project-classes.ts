import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { declaredClassLines } from '../../src/class-declarations.js';
import { get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testEditorClassesAnswersTheProjectsClasses(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('project classes regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-own-classes-'));
  writeFileSync(
    join(project, 'project.godot'),
    '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Own classes"\n',
  );
  writeFileSync(join(project, 'creature.gd'), 'class_name Creature\nextends Node2D\n');
  writeFileSync(join(project, 'dragon.gd'), 'class_name Dragon\nextends Creature\n');
  const server = new ServerProcess({ env: { GODOT_PATH: engine, GDHARNESS_PROJECT: project } });
  try {
    await server.initialize('regression-test');
    const asked = await server.request(
      'tools/call',
      { name: 'editor_classes', arguments: { projectPath: project, op: 'inheritance', className: 'Node2D' } },
      ENGINE_CALL_TIMEOUT_MS,
    );
    const said = textOf(asked) ?? '';
    assert.deepEqual(
      get(parseTextContent(asked), 'project_descendants'),
      [
        { name: 'Creature', path: 'res://creature.gd', extends: 'Node2D', abstract: false },
        { name: 'Dragon', path: 'res://dragon.gd', extends: 'Creature', abstract: false },
      ],
      said,
    );
  } finally {
    await server.stop();
    sweep(project);
  }
}

export function testWhatADeclaredClassExtendsIsReadFromItsScript(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-class-lines-'));
  try {
    mkdirSync(join(project, 'sub'));
    const scripts: Record<string, string> = {
      'a.gd': '@tool\nclass_name A\nextends "res://sub/b.gd"\n',
      'sub/b.gd': 'extends "c.gd"\n',
      'sub/c.gd': 'class_name C\nextends Node\n',
      'd.gd': 'class_name D\n\n\n@abstract\nfunc f() -> void\n',
      'e.gd': '@abstract\n@icon("res://e.svg")\nclass_name E\nextends Resource\n',
      'f.gd': '# @abstract\n@icon("res://@abstract.svg")\nclass_name F extends Node  # @abstract\n',
      'loop1.gd': 'extends "loop2.gd"\n',
      'loop2.gd': 'extends "loop1.gd"\n',
      'g.gd': 'class_name G\nextends "loop1.gd"\n',
      'h.gd': 'class_name H\nextends C.Inner\n',
    };
    for (const [file, source] of Object.entries(scripts)) {
      writeFileSync(join(project, file), source);
    }
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    const lines = declaredClassLines(project);
    assert.deepEqual(
      [...lines.entries()].toSorted(([one], [other]) => one.localeCompare(other)),
      [
        ['A', { path: 'res://a.gd', extends: 'C', abstract: false }],
        ['C', { path: 'res://sub/c.gd', extends: 'Node', abstract: false }],
        ['D', { path: 'res://d.gd', extends: 'RefCounted', abstract: false }],
        ['E', { path: 'res://e.gd', extends: 'Resource', abstract: true }],
        ['F', { path: 'res://f.gd', extends: 'Node', abstract: false }],
        ['G', { path: 'res://g.gd', extends: '"loop1.gd"', abstract: false }],
        ['H', { path: 'res://h.gd', extends: 'C.Inner', abstract: false }],
      ],
    );
  } finally {
    sweep(project);
  }
}
