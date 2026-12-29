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
      assert.doesNotMatch(await call('editor_status', {}), /read-only/);
    },
    { GDHARNESS_READ_ONLY: '1' },
  );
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
