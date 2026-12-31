import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withStdioServer } from '../support/regression/stdio-server.js';

export async function testAReadOnlyServerRefusesWritesAndStillReads(): Promise<void> {
  await withStdioServer(
    async (call) => {
      const refused = await call('script_edit', {
        op: 'create',
        projectPath: '/nowhere',
        scriptPath: 'a.gd',
      });
      assert.match(refused, /script_edit create changes something.*GDHARNESS_READ_ONLY/);
      assert.match(
        await call('editor_capture', {
          projectPath: '/nowhere',
          scenePath: 'main.tscn',
          baseline: join(tmpdir(), 'gdharness-absent.png'),
          createMissing: true,
        }),
        /createMissing saves a picture.*GDHARNESS_READ_ONLY/,
      );
      assert.doesNotMatch(await call('editor_status', {}), /read-only/);
    },
    { GDHARNESS_READ_ONLY: '1' },
  );
}

export async function testAPausedProjectIsReadAndNotWritten(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-paused-'));
  const marker = join(project, '.godot', 'gdharness', 'paused');
  const create = { op: 'create', projectPath: project, scriptPath: 'new.gd' };
  const refusal = /the user paused the agent in the editor/;
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, '.godot', 'gdharness'), { recursive: true });
    writeFileSync(marker, '');
    await withStdioServer(async (call) => {
      assert.match(await call('script_edit', create), refusal);
      assert.doesNotMatch(await call('project_info', { projectPath: project }), refusal);
    });
    await withStdioServer(
      async (call) => {
        assert.match(await call('editor_run', { op: 'stop' }), refusal);
        assert.match(await call('script_edit', create), refusal);
        rmSync(marker);
        assert.doesNotMatch(await call('script_edit', create), refusal);
      },
      { GDHARNESS_PROJECT: project },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export async function testAProtectedFolderIsNotWrittenByAWriteOrAMove(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-protect-'));
  try {
    writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
    mkdirSync(join(project, 'vendor'));
    writeFileSync(join(project, 'vendor', 'kept.gd'), 'extends Node\n');
    writeFileSync(join(project, 'mine.gd'), 'extends Node\n');
    writeFileSync(join(project, 'vendor', 'uses.gd'), 'const M = preload("res://mine.gd")\n');
    await withStdioServer(
      async (call) => {
        const refusal = /is in res:\/\/vendor, which GDHARNESS_PROTECT/;
        assert.match(
          await call('script_edit', { op: 'create', projectPath: project, scriptPath: 'vendor/new.gd' }),
          refusal,
        );
        assert.equal(existsSync(join(project, 'vendor', 'new.gd')), false);
        // The move itself is outside the folder, and the reference it repairs is inside.
        assert.match(
          await call('resource_edit', {
            op: 'move',
            projectPath: project,
            resourcePath: 'mine.gd',
            newPath: 'theirs.gd',
          }),
          refusal,
        );
        assert.match(
          await call('runtime_input', { op: 'record', projectPath: project, file: 'res://vendor/run.jsonl' }),
          refusal,
        );
        assert.match(
          await call('runtime_input', { op: 'record', file: 'res://vendor/run.jsonl' }),
          /pass projectPath with record/,
        );
        // Opening a tab writes nothing, so the folder does not refuse it.
        assert.doesNotMatch(
          await call('editor_launch', {
            op: 'open_script',
            projectPath: project,
            scriptPath: 'vendor/kept.gd',
          }),
          /GDHARNESS_PROTECT/,
        );
        // Copying out of the folder writes nothing in it, and a replace is judged by the files it finds.
        const replace = { op: 'replace', projectPath: project, resourcePath: 'res://', replacement: 'other' };
        assert.match(await call('resource_edit', { ...replace, query: 'mine', write: true }), refusal);
        assert.doesNotMatch(
          await call('resource_edit', { ...replace, query: 'extends Node2D', write: true }),
          /GDHARNESS_PROTECT/,
        );
        assert.match(
          await call('project_import', {
            op: 'fetch_asset',
            projectPath: project,
            asset: 'polyhaven/brick',
            into: 'res://vendor/brick',
          }),
          refusal,
        );
        assert.match(
          await call('editor_capture', {
            projectPath: project,
            scenePath: 'main.tscn',
            baseline: join(project, 'vendor', 'menu.png'),
            createMissing: true,
          }),
          refusal,
        );
        assert.match(await call('editor_rescan', { projectPath: project }), /An import writes beside/);
        assert.equal(existsSync(join(project, 'mine.gd')), true);
        assert.match(readFileSync(join(project, 'vendor', 'uses.gd'), 'utf8'), /res:\/\/mine\.gd/);
      },
      { GDHARNESS_PROTECT: 'vendor' },
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
