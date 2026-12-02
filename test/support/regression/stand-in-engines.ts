import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tryOsLock } from '../../../src/os-lock.js';
import { type spawnHidden, spawnSyncHidden } from '../../../src/spawn.js';
import { delay } from './waiting.js';

/** Whether [condition] comes true within [patienceMs], for a state that arrives over a socket. */
export async function cameTrue(condition: () => boolean, patienceMs = 2000): Promise<boolean> {
  const deadline = Date.now() + patienceMs;
  while (!condition() && Date.now() < deadline) {
    await delay(20);
  }
  return condition();
}

/**
 * A played game whose worker announces too is still the run's, and its errors are read.
 *
 * A played run's report is found by the game it is tied to, and the announcements tied it only
 * when one game of the project could be the run's. A worker the game starts that loads the runtime
 * inherits the editor's mark and announces it as well. Inside the start's wait the first
 * announcement in the directory's order was taken, which was the worker's as often as the game's.
 * After the wait there were two, nothing was tied, and the run answered with its errors unread.
 * The process tree tells them apart: the worker has the game between it and the editor. The
 * stand-in editor is this process, so a game it spawns is under it in the tree, and the game spawns
 * the worker. Two rounds, one announcing inside the start's wait and one after it, since the tie is
 * made in each.
 */
/** Whether another holder has the lock at [param lock] now, which a try for it answers. */
export function isHeld(lock: string): boolean {
  if (!existsSync(lock)) {
    return false;
  }
  const taken = tryOsLock(lock);
  taken?.release();
  return taken === null;
}

/** What [param child] has printed so far, and whether it has exited. */
export function sayingOf(child: ReturnType<typeof spawnHidden>): {
  text: () => string;
  exited: Promise<number | null>;
} {
  let said = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
  }
  const exited = new Promise<number | null>((done) => {
    child.on('close', (code) => {
      done(code);
    });
  });
  return { text: () => said, exited };
}

/** Whether a process holds the OS lock on [param path]. */
export function lockIsHeld(path: string): boolean {
  const taken = tryOsLock(path);
  taken?.release();
  return taken === null;
}

let memoryEngineBuilt: string | null = null;

/**
 * A program a server accepts as an engine that holds memory on request (test/support/memory-engine.ts).
 * Compiled once per run into the OS temp folder.
 */
export function memoryEngine(): string {
  if (memoryEngineBuilt !== null) {
    return memoryEngineBuilt;
  }
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-memory-engine-'));
  const program = join(directory, process.platform === 'win32' ? 'godot-memory.exe' : 'godot-memory');
  const built = spawnSyncHidden(
    process.execPath,
    ['build', '--compile', join(import.meta.dirname, '..', 'memory-engine.ts'), '--outfile', program],
    { encoding: 'utf8' },
  );
  assert.equal(built.status, 0, `the memory engine is compiled: ${built.stdout}${built.stderr}`);
  process.once('exit', () => {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // A stand-in still running holds its file, so the folder is left for the temp sweep.
    }
  });
  memoryEngineBuilt = program;
  return program;
}

/** A project project_test, editor_run start and editor_launch open accept with the memory engine. */
export function memoryProject(): string {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-memory-project-'));
  const addons = join(project, 'addons');
  mkdirSync(join(addons, 'gdharness_editor'), { recursive: true });
  mkdirSync(join(addons, 'gdUnit4', 'src', 'core', 'runners'), { recursive: true });
  mkdirSync(join(project, 'tests'));
  writeFileSync(
    join(addons, 'gdUnit4', 'plugin.cfg'),
    '[plugin]\nname="GdUnit4"\nversion="6.0.0"\nscript="plugin.gd"\n',
  );
  writeFileSync(join(addons, 'gdUnit4', 'src', 'core', 'runners', 'GdUnitTestCIRunner.gd'), 'extends Node\n');
  writeFileSync(
    join(project, 'project.godot'),
    [
      'config_version=5',
      '',
      '[application]',
      'config/name="Memory"',
      'run/main_scene="res://main.tscn"',
      '',
      '[editor_plugins]',
      'enabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")',
      '',
    ].join('\n'),
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  writeFileSync(
    join(project, 'tests', 'held_test.gd'),
    'extends GdUnitTestSuite\n\n\nfunc test_one() -> void:\n\tpass\n',
  );
  return project;
}

/** Waits up to [param ms] for [param done], reading it every 100 ms, and answers its last reading. */
export async function untilTrue(done: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  for (const until = Date.now() + ms; Date.now() < until; ) {
    if (await done()) {
      return true;
    }
    await delay(100);
  }
  return await done();
}
