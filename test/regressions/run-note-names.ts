import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRecordPath } from '../../src/run-record.js';
import { sweep } from '../support/sweep.js';

export function testANoteIsNamedTheSameBeforeAndAfterItsProjectExists(): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gdharness-note-name-')));
  try {
    const real = join(root, 'real');
    const link = join(root, 'link');
    mkdirSync(real);
    symlinkSync(real, link, 'junction');
    const before = runRecordPath(join(link, 'project'), root);
    mkdirSync(join(real, 'project'));
    assert.equal(
      runRecordPath(join(link, 'project'), root),
      before,
      'the note is the same file once the project directory exists',
    );
    assert.equal(
      runRecordPath(join(real, 'project'), root),
      before,
      'and the same file whichever spelling reaches the directory',
    );
  } finally {
    sweep(root);
  }
}
