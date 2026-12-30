import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hook } from '../support/editor/hook.js';
import type { Editor } from '../support/editor/session.js';
import { get } from '../support/json.js';

const UNDO_WAIT_MS = 30_000;

async function comesTrue(what: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + UNDO_WAIT_MS;
  while (!check() && Date.now() < deadline) {
    await delay(100);
  }
  assert.ok(check(), what);
}

export async function testCtrlZTakesBackAWriteAndPutsItAgain({ call, project }: Editor): Promise<void> {
  const scene = join(project, 'main.tscn');
  const note = join(project, 'undo-note.md');
  const before = readFileSync(scene, 'utf8');
  await call('scene_node', {
    op: 'add',
    projectPath: project,
    scenePath: 'res://main.tscn',
    nodeName: 'Undone',
    nodeType: 'Node',
  });
  const added = readFileSync(scene, 'utf8');
  assert.match(added, /name="Undone"/);

  await hook(project, { op: 'press_undo' });
  await comesTrue('Ctrl+Z took the node back out', () => readFileSync(scene, 'utf8') === before);
  await hook(project, { op: 'press_redo' });
  await comesTrue('Ctrl+Shift+Z put it again', () => readFileSync(scene, 'utf8') === added);

  await call('resource_edit', {
    op: 'write_text',
    projectPath: project,
    resourcePath: 'res://undo-note.md',
    content: 'kept\n',
  });
  await hook(project, { op: 'press_undo' });
  await comesTrue('Ctrl+Z removed the written file', () => !existsSync(note));

  const listed = await call('resource_edit', { op: 'history', projectPath: project });
  assert.equal(
    get(listed, 'changes', 0, 'call'),
    'resource_edit write_text res://undo-note.md',
    JSON.stringify(listed),
  );
  await hook(project, { op: 'press_undo' });
  await comesTrue('the step before it is undone next', () => readFileSync(scene, 'utf8') === before);

  await call('resource_edit', {
    op: 'write_text',
    projectPath: project,
    resourcePath: 'res://undo-note.md',
    content: 'kept\n',
  });
  const written = await call('resource_edit', { op: 'history', projectPath: project });
  const restored = await call('resource_edit', {
    op: 'restore',
    projectPath: project,
    id: get(written, 'changes', 0, 'id'),
  });
  assert.deepEqual([get(restored, 'ok'), existsSync(note)], [true, false], JSON.stringify(restored));
}
