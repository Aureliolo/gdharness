import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { endingWithRunner, heldToCores } from '../../src/engine-launch.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import {
  encodedUidCache,
  mendAgainNextStart,
  mendBeforeStart,
  programArgumentsOf,
  shareMends,
} from '../../src/uid-cache.js';
import { writeTree } from '../support/regression/scene-trees.js';

export function testAWrappedEngineIsReadByItsOwnArguments(): void {
  const engine = ['--headless', '--path', '/p', '-s', 'r.gd', '--', '--path', '/game'];
  const ended = endingWithRunner('/g/godot', engine, 'linux', '/usr/bin/setpriv');
  const held = heldToCores(4, ended.command, ended.args, 'linux');
  assert.equal(held.command, 'taskset', 'the case starts under both wrappers');
  assert.deepEqual(programArgumentsOf(held.command, held.args), engine);
  assert.deepEqual(programArgumentsOf(ended.command, ended.args), engine);
  const pinned = heldToCores(2, '/g/godot', engine, 'linux');
  assert.deepEqual(programArgumentsOf(pinned.command, pinned.args), engine);
  assert.deepEqual(programArgumentsOf('/g/godot', engine), engine, 'an unwrapped start is its own');
  assert.deepEqual(programArgumentsOf('C:\\g\\godot.exe', ['--path', 'C:\\p', '--', 'x']), [
    '--path',
    'C:\\p',
    '--',
    'x',
  ]);
}

export function testAStartMendsOnlyTheProjectItsOwnArgumentsName(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-uid-path-'));
  try {
    writeTree(project, { 'project.godot': 'config_version=5\n' });
    mkdirSync(join(project, '.godot'));
    const cache = join(project, '.godot', 'uid_cache.bin');
    const stale = encodedUidCache([[7n, 'res://moved_away.gd']]);
    writeFileSync(cache, stale);
    const started = (...args: string[]): void => {
      spawnSyncHidden(process.execPath, ['-e', '0', ...args], { encoding: 'utf8', timeout: 60000 });
    };
    started('--', '--path', project);
    assert.deepEqual(readFileSync(cache), stale, 'a --path after the bare -- is left alone');
    started('--path', project);
    assert.deepEqual(readFileSync(cache), encodedUidCache([]), 'one before it is mended, so the case ran');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function testEnginesStartedTogetherShareOneMend(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-uid-shared-'));
  try {
    writeTree(project, {
      'project.godot': 'config_version=5\n',
      'kept.gd': 'extends Node\n',
      '.godot/keep': '',
    });
    const cache = join(project, '.godot', 'uid_cache.bin');
    const stale = encodedUidCache([
      [1n, 'res://kept.gd'],
      [2n, 'res://gone.gd'],
    ]);
    const mended = encodedUidCache([[1n, 'res://kept.gd']]);
    const afterAStart = (): Buffer => {
      writeFileSync(cache, stale);
      mendBeforeStart(['--headless', '--path', project], undefined);
      return readFileSync(cache);
    };
    const release = shareMends(project);
    assert.deepEqual(afterAStart(), mended, 'the first engine of a run mends');
    assert.deepEqual(afterAStart(), stale, 'one started beside it uses that mend');
    mendAgainNextStart(project);
    assert.deepEqual(afterAStart(), mended, 'one started after an engine ended mends again');
    release();
    assert.deepEqual(afterAStart(), mended, 'the run over, each start mends');
    assert.deepEqual(afterAStart(), mended);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}
