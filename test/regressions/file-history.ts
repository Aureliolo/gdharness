import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pruneHistory } from '../../src/history.js';
import { beginRecording, endRecording, noteWrite } from '../../src/recording.js';
import { asArray, get } from '../support/json.js';
import { type ToolCall, withStdioServer } from '../support/regression/stdio-server.js';
import { sweep } from '../support/sweep.js';

async function answered(call: ToolCall, args: Record<string, unknown>): Promise<unknown> {
  const said = await call('resource_edit', args);
  assert.ok(said.startsWith('{'), said);
  return JSON.parse(said);
}

export async function testAFileTheAgentChangedIsListedComparedAndRestoredWithNoEngine(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-history-'));
  const projectPath = join(root, 'game');
  const notes = join(projectPath, 'notes.md');
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(join(projectPath, 'project.godot'), 'config_version=5\n');
  writeFileSync(notes, 'one\ntwo\n');
  try {
    await withStdioServer(
      async (call) => {
        const writing = { op: 'write_text', projectPath, resourcePath: 'res://notes.md', overwrite: true };
        await answered(call, { ...writing, content: 'one\nthree\n' });
        await answered(call, { op: 'write_text', projectPath, resourcePath: 'res://new.md', content: 'x' });

        const listed = asArray(get(await answered(call, { op: 'history', projectPath }), 'changes'));
        assert.deepEqual(
          listed.map((one) => [get(one, 'call'), get(one, 'files')]),
          [
            ['resource_edit write_text res://new.md', [{ path: 'res://new.md', change: 'added' }]],
            ['resource_edit write_text res://notes.md', [{ path: 'res://notes.md', change: 'changed' }]],
          ],
        );
        const [added, changed] = listed.map((one) => String(get(one, 'id')));

        const compared = await answered(call, { op: 'history', projectPath, id: changed });
        assert.deepEqual(get(compared, 'files', 0, 'diff'), ['-2: two', '+2: three']);

        writeFileSync(notes, 'the user wrote this\n');
        const refused = await call('resource_edit', { op: 'restore', projectPath, id: changed });
        assert.match(refused, /Nothing was restored: res:\/\/notes\.md changed since that call/);
        assert.equal(readFileSync(notes, 'utf8'), 'the user wrote this\n');

        const restored = await answered(call, { op: 'restore', projectPath, id: changed, overwrite: true });
        assert.deepEqual(get(restored, 'overwrote'), ['res://notes.md']);
        assert.equal(readFileSync(notes, 'utf8'), 'one\ntwo\n');

        await answered(call, { op: 'restore', projectPath, id: added });
        assert.equal(existsSync(join(projectPath, 'new.md')), false);

        const again = asArray(get(await answered(call, { op: 'history', projectPath }), 'changes'));
        const overwritten = String(get(again, 1, 'id'));
        await answered(call, { op: 'restore', projectPath, id: overwritten });
        assert.equal(readFileSync(notes, 'utf8'), 'the user wrote this\n');
      },
      { XDG_CACHE_HOME: join(root, 'cache') },
    );
  } finally {
    sweep(root);
  }
}

export async function testACopiedFolderIsTakenBackWithItsPicturesAndAProtectedFileIsNot(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-history-'));
  const projectPath = join(root, 'game');
  const picture = join(projectPath, 'twin', 'art.png');
  const environment = { XDG_CACHE_HOME: join(root, 'cache') };
  mkdirSync(join(projectPath, 'art'), { recursive: true });
  writeFileSync(join(projectPath, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(projectPath, 'art', 'art.png'), 'not really a picture');
  let id = '';
  try {
    await withStdioServer(async (call) => {
      await answered(call, { op: 'copy', projectPath, resourcePath: 'res://art', newPath: 'res://twin' });
      id = String(get(await answered(call, { op: 'history', projectPath }), 'changes', 0, 'id'));
    }, environment);
    await withStdioServer(
      async (call) => {
        const refused = await call('resource_edit', { op: 'restore', projectPath, id });
        assert.match(refused, /res:\/\/twin\/art\.png is in res:\/\/twin, which GDHARNESS_PROTECT/);
        assert.equal(existsSync(picture), true);
      },
      { ...environment, GDHARNESS_PROTECT: 'twin' },
    );
    await withStdioServer(async (call) => {
      await answered(call, { op: 'restore', projectPath, id });
      assert.equal(existsSync(picture), false);
    }, environment);
  } finally {
    sweep(root);
  }
}

export async function testAFileWrittenUnannouncedIsListedWithoutItsEarlierContent(): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-history-'));
  const projectPath = join(root, 'game');
  const cache = process.env['XDG_CACHE_HOME'];
  process.env['XDG_CACHE_HOME'] = join(root, 'cache');
  mkdirSync(join(projectPath, 'sub'), { recursive: true });
  writeFileSync(join(projectPath, 'project.godot'), 'config_version=5\n');
  for (const name of ['named.md', 'noted.md', 'sub/other.md', 'gone.md', 'read.md']) {
    writeFileSync(join(projectPath, name), 'before');
  }
  try {
    await delay(200);
    const recording = beginRecording(projectPath, 'call', ['res://named.md']);
    noteWrite(join(projectPath, 'noted.md'));
    for (const name of ['named.md', 'noted.md', 'sub/other.md', 'new.md']) {
      writeFileSync(join(projectPath, name), 'after');
    }
    rmSync(join(projectPath, 'gone.md'));
    readFileSync(join(projectPath, 'read.md'));
    const change = await endRecording(recording);

    assert.deepEqual(
      change?.files.map((file) => [file.path, file.before === null, file.unknownBefore === true]),
      [
        ['res://gone.md', true, true],
        ['res://named.md', false, false],
        ['res://new.md', true, false],
        ['res://noted.md', false, false],
        ['res://sub/other.md', true, true],
      ],
    );
    assert.equal(change.othersMayBeMissing, undefined);
  } finally {
    if (cache === undefined) {
      delete process.env['XDG_CACHE_HOME'];
    } else {
      process.env['XDG_CACHE_HOME'] = cache;
    }
    sweep(root);
  }
}

export function testHistoryPastItsSizeOrAgeIsForgotten(): void {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-history-'));
  const history = join(root, 'history', 'a');
  const long = new Date(Date.now() - 90 * 60 * 1000);
  const keep = (id: string, at: number): void => {
    writeFileSync(join(history, 'blobs', id), 'x'.repeat(100));
    utimesSync(join(history, 'blobs', id), long, long);
    writeFileSync(
      join(history, 'changes', `${id}.json`),
      JSON.stringify({ at, call: 'c', files: [{ path: 'res://a', before: id, after: null }] }),
    );
  };
  try {
    mkdirSync(join(history, 'blobs'), { recursive: true });
    mkdirSync(join(history, 'changes'), { recursive: true });
    const now = Date.now();
    keep('1-000000', now - 100_000);
    keep('2-000000', now - 2_000);
    keep('3-000000', now - 1_000);
    const left = (): string[] =>
      ['1-000000', '2-000000', '3-000000'].filter((id) => existsSync(join(history, 'blobs', id)));
    pruneHistory(history, { bytes: 10_000, ageMs: 50_000 });
    assert.deepEqual(left(), ['2-000000', '3-000000']);
    pruneHistory(history, { bytes: 150, ageMs: 50_000 });
    assert.deepEqual(left(), ['3-000000']);
  } finally {
    sweep(root);
  }
}
