import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { alive } from '../../src/alive.js';
import { cachedClasses } from '../../src/class-cache.js';
import {
  discard,
  discardWith,
  scratchDirectory,
  sweepAbandonedScratch,
  untilDiscarded,
} from '../../src/scratch.js';
import type { ChildProcess } from '../../src/spawn.js';
import { spawnHidden } from '../../src/spawn.js';
import { heldOpenByAReader, metTheHold, untilTheReaderIsInTime } from '../support/regression/held-reader.js';
import { endGame } from '../support/regression/playing-editor.js';
import { sweep } from '../support/sweep.js';

export function testACleanupThatCannotFinishStillFinishes(): void {
  const attempted: string[] = [];
  const left = discardWith(
    (path) => {
      attempted.push(path);
      if (path === 'locked') {
        throw new Error('EBUSY: resource busy or locked');
      }
    },
    ['first', null, 'locked', undefined, 'last'],
  );

  assert.deepEqual(
    attempted,
    ['first', 'locked', 'last'],
    'the path after the failing one is swept, and a path that was never made is not attempted',
  );
  assert.deepEqual(
    left.map(({ path }) => path),
    ['locked'],
    'the one that survived is the one named',
  );
  assert.match(
    left[0]?.reason ?? '',
    /EBUSY/,
    'and it carries why, because "a directory is still there" alone says nothing about what to fix',
  );
}

export async function testAHeldScratchDirectoryGoesOnceLetGo(): Promise<void> {
  if (process.platform !== 'win32' && process.getuid?.() === 0) {
    console.log('held scratch directory regression skipped (root removes what it likes)');
    return;
  }
  const parent = mkdtempSync(join(tmpdir(), 'gdharness-held-scratch-'));
  const held = join(parent, 'scratch');
  mkdirSync(held);
  const file = join(held, 'godot.log');
  writeFileSync(file, 'x');
  let holder: ChildProcess | null = null;
  try {
    if (process.platform === 'win32') {
      holder = spawnHidden(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `$f = [System.IO.File]::Open('${file}', 'Open', 'Read', 'None'); [Console]::Out.WriteLine('holding'); Start-Sleep -Milliseconds 1500; $f.Close()`,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const holding = holder;
      await new Promise<void>((settle, reject) => {
        holding.stdout?.once('data', () => {
          settle();
        });
        holding.once('exit', () => {
          reject(new Error('the process meant to hold the file exited before it held it'));
        });
      });
    } else {
      chmodSync(parent, 0o555);
      setTimeout(() => {
        chmodSync(parent, 0o755);
      }, 1500);
    }

    const left = discard(held);
    assert.equal(
      left.length,
      1,
      `the first attempt should be refused while the directory is held: ${JSON.stringify(left)}`,
    );
    await untilDiscarded(10_000);
    assert.equal(existsSync(held), false, 'and the directory should be gone once it is let go of');
  } finally {
    if (process.platform !== 'win32') {
      chmodSync(parent, 0o755);
    }
    await endGame(holder);
    sweep(parent);
  }
}

export async function testAClassCacheHeldShutIsReadOnceLetGo(): Promise<void> {
  if (process.platform !== 'win32' && process.getuid?.() === 0) {
    console.log('held class cache regression skipped (root reads what it likes)');
    return;
  }
  await untilTheReaderIsInTime(readPastAHeldClassCache);
}

async function readPastAHeldClassCache(): Promise<boolean> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-held-cache-'));
  mkdirSync(join(project, '.godot'));
  const cache = join(project, '.godot', 'global_script_class_cache.cfg');
  writeFileSync(
    cache,
    'list=[{\n"base": &"Node",\n"class": &"Held",\n"icon": "",\n"is_abstract": false,\n"is_tool": false,\n"language": &"GDScript",\n"path": "res://held.gd"\n}]\n',
  );
  let holder: ChildProcess | null = null;
  try {
    const read = (): void => {
      assert.deepEqual([...(cachedClasses(project) ?? [])], [['Held', 'res://held.gd']]);
    };
    const plain = (): void => {
      assert.throws(() => readFileSync(cache, 'utf8'), 'a plain read is refused while the cache is held');
    };
    if (process.platform === 'win32') {
      const reader = await heldOpenByAReader(cache, 'Read', 0, 'None', { releases: {} });
      plain();
      if (!(await metTheHold(reader, read))) {
        return false;
      }
    } else {
      const letGo = join(project, 'let-go');
      holder = spawnHidden(
        'sh',
        [
          '-c',
          `chmod 000 '${cache}'; echo holding; i=0; while [ ! -e '${letGo}' ] && [ $i -lt 3000 ]; do sleep 0.01; i=$((i+1)); done; chmod 644 '${cache}'`,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const holding = holder;
      await new Promise<void>((settle, reject) => {
        holding.stdout?.once('data', () => {
          settle();
        });
        holding.once('exit', () => {
          reject(new Error('the process meant to hold the cache exited before it held it'));
        });
      });
      plain();
      writeFileSync(letGo, '');
      read();
    }
    return true;
  } finally {
    await endGame(holder);
    sweep(project);
  }
}

export async function testAnAbandonedScratchDirectoryIsSweptAndNothingElse(): Promise<void> {
  const parent = mkdtempSync(join(tmpdir(), 'gdharness-abandoned-scratch-'));
  try {
    const exited = spawnHidden(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise((settle) => {
      exited.once('exit', settle);
    });
    const gone = exited.pid ?? 0;
    assert.equal(alive(gone), false, 'the owner stood in for has to have gone');
    const running = process.ppid;
    assert.equal(alive(running), true, 'and the live owner has to be running');

    const abandoned = join(parent, `gdharness-tests-${gone}-aB3dE9`);
    const kept = [
      `gdharness-tests-${running}-aB3dE9`,
      `gdharness-played-over-${gone}-aB3dE9`,
      'gdharness-tests-aB3dE9',
    ].map((name) => join(parent, name));
    for (const path of [abandoned, ...kept]) {
      mkdirSync(join(path, 'Godot'), { recursive: true });
    }
    const library = join(parent, 'gdharness-desktop-1c0454b3e7c20635.exe');
    writeFileSync(library, 'x');

    sweepAbandonedScratch(parent);
    assert.equal(existsSync(abandoned), false, 'the directory whose process is gone is swept');
    for (const path of [...kept, library]) {
      assert.equal(existsSync(path), true, `and ${basename(path)} is left where it is`);
    }

    const made = scratchDirectory('tests');
    try {
      assert.match(basename(made), new RegExp(`^gdharness-tests-${process.pid}-[A-Za-z0-9]{6}$`));
    } finally {
      discard(made);
    }
  } finally {
    sweep(parent);
  }
}

export async function testAKeepersScratchFoldersAreSweptWhenItIsGone(): Promise<void> {
  const parent = mkdtempSync(join(tmpdir(), 'gdharness-abandoned-keeper-'));
  const kinds = ['keeper', 'keeper-exit', 'keeper-stop'] as const;
  try {
    const exited = spawnHidden(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise((settle) => {
      exited.once('exit', settle);
    });
    const gone = exited.pid ?? 0;
    assert.equal(alive(gone), false, 'the owner stood in for has to have gone');
    const running = process.ppid;
    assert.equal(alive(running), true, 'and the live owner has to be running');

    const abandoned = kinds.map((kind) => join(parent, `gdharness-${kind}-${gone}-aB3dE9`));
    const live = kinds.map((kind) => join(parent, `gdharness-${kind}-${running}-aB3dE9`));
    for (const path of [...abandoned, ...live]) {
      mkdirSync(join(path, 'inner'), { recursive: true });
    }
    sweepAbandonedScratch(parent);
    for (const path of abandoned) {
      assert.equal(existsSync(path), false, `${basename(path)} is swept`);
    }
    for (const path of live) {
      assert.equal(existsSync(path), true, `${basename(path)} of a running keeper stays`);
    }

    for (const kind of kinds) {
      const made = scratchDirectory(kind);
      try {
        assert.match(basename(made), new RegExp(`^gdharness-${kind}-${process.pid}-[A-Za-z0-9]{6}$`));
      } finally {
        discard(made);
      }
    }
  } finally {
    sweep(parent);
  }
}
