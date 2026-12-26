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
import { tryOsLock } from '../../../src/os-lock.js';
import { type spawnHidden, spawnSyncHidden } from '../../../src/spawn.js';
import { delay } from './waiting.js';

export async function cameTrue(condition: () => boolean, patienceMs = 2000): Promise<boolean> {
  const deadline = Date.now() + patienceMs;
  while (!condition()) {
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(20);
  }
  return true;
}

export function isHeld(lock: string): boolean {
  if (!existsSync(lock)) {
    return false;
  }
  const taken = tryOsLock(lock);
  taken?.release();
  return taken === null;
}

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

export function lockIsHeld(path: string): boolean {
  const taken = tryOsLock(path);
  taken?.release();
  return taken === null;
}

let memoryEngineBuilt: string | null = null;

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
      // A running stand-in holds its file, so the folder is left to the temp sweep.
    }
  });
  memoryEngineBuilt = program;
  return program;
}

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

export async function untilTrue(done: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  for (const until = Date.now() + ms; Date.now() < until; ) {
    if (await done()) {
      return true;
    }
    await delay(100);
  }
  return await done();
}

export function startsNoted(marker: string, part: string): number {
  return existsSync(`${marker}.log`)
    ? readFileSync(`${marker}.log`, 'utf8')
        .split('\n')
        .filter((line) => line.includes(part)).length
    : 0;
}
