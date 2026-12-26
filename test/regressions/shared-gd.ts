import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { text as pipedText } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import { sharedCopies, syncRecordPath, syncSharedGdscript } from '../../scripts/sync-shared-gd.js';
import { exitOf } from '../../src/alive.js';
import { installAddons } from '../../src/setup.js';
import { spawnHidden } from '../../src/spawn.js';

// An addon cannot preload out of its directory, so each shared helper is copied byte for byte and drift would make the editor and an exported game disagree.
export function testTheHelperCopiesAreWrittenFromTheirOriginals(): void {
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-helper-copies-'));
  const restoreCache = pointTheCacheAt(scratch);
  try {
    const godot = join(scratch, 'godot');
    cpSync(join('src', 'godot', 'operations'), join(godot, 'operations'), { recursive: true });
    for (const addon of ['gdharness_editor', 'gdharness_runtime']) {
      mkdirSync(join(godot, 'addons', addon), { recursive: true });
    }
    const copies = sharedCopies(godot);
    assert.notEqual(copies.length, 0);
    const held = (path: string): string => readFileSync(path, 'utf8');
    const copyOf = (addon: string, file: string): string => join(godot, 'addons', addon, file);

    assert.deepEqual(syncSharedGdscript(godot).toSorted(), copies.map(({ copy }) => copy).toSorted());
    for (const { original, copy } of copies) {
      assert.equal(held(copy), held(original), `${copy} should equal ${original}`);
    }
    const uids = readdirSync(join(godot, 'addons'), { recursive: true }).filter((entry) =>
      String(entry).endsWith('.uid'),
    );
    assert.deepEqual(uids, [], 'the sync should write no .uid');

    const before = copies.map(({ copy }) => statSync(copy).mtimeMs);
    assert.deepEqual(syncSharedGdscript(godot), []);
    assert.deepEqual(
      copies.map(({ copy }) => statSync(copy).mtimeMs),
      before,
    );

    const reading = join(godot, 'operations', 'reading.gd');
    writeFileSync(reading, `${held(reading)}# edited\n`);
    assert.deepEqual(
      syncSharedGdscript(godot).toSorted(),
      [copyOf('gdharness_editor', 'reading.gd'), copyOf('gdharness_runtime', 'reading.gd')].toSorted(),
    );
    assert.equal(held(copyOf('gdharness_editor', 'reading.gd')), held(reading));

    const edited = copyOf('gdharness_editor', 'reading.gd');
    writeFileSync(edited, 'extends RefCounted\n# by hand\n');
    assert.throws(
      () => syncSharedGdscript(godot),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(edited) &&
        error.message.includes(reading) &&
        error.message.includes('make the change there'),
    );
    assert.equal(held(edited), 'extends RefCounted\n# by hand\n');
    rmSync(edited);
    assert.deepEqual(syncSharedGdscript(godot), [edited]);
    assert.equal(held(edited), held(reading));

    const runtimeReading = copyOf('gdharness_runtime', 'reading.gd');
    rmSync(runtimeReading);
    writeFileSync(`${runtimeReading}.uid`, 'uid://kept');
    assert.deepEqual(syncSharedGdscript(godot), [runtimeReading]);
    assert.equal(held(`${runtimeReading}.uid`), 'uid://kept');
  } finally {
    restoreCache();
    rmSync(scratch, { recursive: true, force: true });
  }

  // Line endings are LF as the repository keeps them, since gdformat on Windows writes CRLF, which would read as drift.
  const repository = sharedCopies();
  assert.ok(repository.length >= 17, `only ${repository.length} copies were listed, so this proved little`);
  const committed = (path: string): string => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  for (const { original, copy } of repository) {
    const wanted = committed(original);
    assert.match(wanted, /^(?:static )?func /m, `${original} should hold the code this compares`);
    assert.ok(wanted.split('\n').length >= 30, `${original} is ${wanted.split('\n').length} lines`);
    assert.equal(committed(copy), wanted, `${copy} has drifted from ${original}`);
    assert.ok(existsSync(`${copy}.uid`), `${copy} ships without the .uid that names it`);
  }

  const bundle = join('build', 'godot');
  assert.ok(existsSync(bundle), 'build/godot is missing: run bun run build first');
  for (const { original, copy } of sharedCopies(bundle)) {
    assert.equal(committed(copy), committed(original), `${copy} should equal ${original}`);
    assert.equal(
      readFileSync(`${copy}.uid`, 'utf8'),
      readFileSync(`${join('src', 'godot', relative(bundle, copy))}.uid`, 'utf8'),
      `${copy}.uid should be the tracked one`,
    );
  }

  for (const [from, godot] of [
    [undefined, join('src', 'godot')],
    [join(bundle, 'addons'), bundle],
  ] as const) {
    const project = mkdtempSync(join(tmpdir(), 'gdharness-helper-install-'));
    try {
      if (from === undefined) installAddons(project);
      else installAddons(project, from);
      for (const { original, copy } of sharedCopies(godot)) {
        const installed = join(project, 'addons', relative(join(godot, 'addons'), copy));
        assert.equal(committed(installed), committed(original), `${installed} should equal ${original}`);
        assert.ok(existsSync(`${installed}.uid`), `${installed} should arrive with its .uid`);
      }
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }
}

function pointTheCacheAt(scratch: string): () => void {
  const before = process.env['XDG_CACHE_HOME'];
  process.env['XDG_CACHE_HOME'] = join(scratch, 'cache');
  return () => {
    if (before === undefined) delete process.env['XDG_CACHE_HOME'];
    else process.env['XDG_CACHE_HOME'] = before;
  };
}

function scratchGodotForTheHelperCopies(scratch: string): string {
  const godot = join(scratch, 'godot');
  cpSync(join('src', 'godot', 'operations'), join(godot, 'operations'), { recursive: true });
  for (const addon of ['gdharness_editor', 'gdharness_runtime']) {
    mkdirSync(join(godot, 'addons', addon), { recursive: true });
  }
  return godot;
}

export async function testTwoSyncsAtOnceAfterAnOriginalChangedBothSucceed(): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-helper-race-'));
  const restoreCache = pointTheCacheAt(scratch);
  try {
    const godot = scratchGodotForTheHelperCopies(scratch);
    syncSharedGdscript(godot);
    const copies = sharedCopies(godot);
    const script = pathToFileURL(resolve('scripts', 'sync-shared-gd.ts')).href;
    const code = [
      `import(process.env.SYNC_SCRIPT).then(({ syncSharedGdscript }) => {`,
      `  const wait = Number(process.env.SYNC_START) - Date.now();`,
      `  if (wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);`,
      `  syncSharedGdscript(process.env.SYNC_GODOT);`,
      `}).catch((error) => { console.error(String(error.message)); process.exit(1); });`,
    ].join('\n');
    const refusals: string[] = [];
    for (let round = 0; round < 16; round++) {
      for (const original of new Set(copies.map((entry) => entry.original))) {
        writeFileSync(original, `${readFileSync(original, 'utf8')}# round ${round}\n`);
      }
      const start = Date.now() + 400;
      const runs = [0, 1].map(async () => {
        const child = spawnHidden(process.execPath, ['-e', code], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, SYNC_SCRIPT: script, SYNC_START: String(start), SYNC_GODOT: godot },
        });
        const said = pipedText(child.stderr);
        const { code: status } = await exitOf(child);
        return status === 0 ? '' : `exit ${String(status)}: ${await said}`;
      });
      refusals.push(...(await Promise.all(runs)).filter((line) => line !== ''));
      for (const { original, copy } of copies) {
        assert.equal(
          readFileSync(copy, 'utf8'),
          readFileSync(original, 'utf8'),
          `${copy} should equal ${original}`,
        );
      }
    }
    assert.deepEqual(refusals, []);
  } finally {
    restoreCache();
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function testAnOriginalChangingTwiceDuringTwoSyncsLeavesNoFalseRefusal(): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-helper-twice-'));
  const restoreCache = pointTheCacheAt(scratch);
  try {
    const godot = scratchGodotForTheHelperCopies(scratch);
    syncSharedGdscript(godot);
    const script = pathToFileURL(resolve('scripts', 'sync-shared-gd.ts')).href;
    const code = [
      `import(process.env.SYNC_SCRIPT).then(({ syncSharedGdscript }) => {`,
      `  const wait = Number(process.env.SYNC_START) - Date.now();`,
      `  if (wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);`,
      `  const until = Date.now() + 1200;`,
      `  while (Date.now() < until) syncSharedGdscript(process.env.SYNC_GODOT);`,
      `}).catch((error) => { console.error(String(error.message)); process.exit(1); });`,
    ].join('\n');
    const originals = [...new Set(sharedCopies(godot).map((entry) => entry.original))];
    const stopped: string[] = [];
    const rounds = 6;
    for (let round = 0; round < rounds; round++) {
      const start = Date.now() + 400;
      const runs = [0, 1].map(async () => {
        const child = spawnHidden(process.execPath, ['-e', code], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, SYNC_SCRIPT: script, SYNC_START: String(start), SYNC_GODOT: godot },
        });
        const said = pipedText(child.stderr);
        const { code: status } = await exitOf(child);
        return status === 0 ? '' : `exit ${String(status)}: ${await said}`;
      });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      for (let edit = 0; edit < 120; edit++) {
        for (const original of originals) {
          writeFileSync(original, `${readFileSync(original, 'utf8')}# round ${round} edit ${edit}\n`);
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8);
      }
      stopped.push(...(await Promise.all(runs)).filter((line) => line !== ''));
      syncSharedGdscript(godot);
    }
    assert.deepEqual(stopped, []);
  } finally {
    restoreCache();
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function testTheHelperCopiesAreJudgedByTheirTextNotTheirTimes(): void {
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-helper-text-'));
  const restoreCache = pointTheCacheAt(scratch);
  try {
    const godot = scratchGodotForTheHelperCopies(scratch);
    const held = (path: string): string => readFileSync(path, 'utf8');
    const copyOf = (addon: string, file: string): string => join(godot, 'addons', addon, file);
    const editorReading = copyOf('gdharness_editor', 'reading.gd');
    const runtimeReading = copyOf('gdharness_runtime', 'reading.gd');
    const reading = join(godot, 'operations', 'reading.gd');
    const all = sharedCopies(godot).map(({ copy }) => copy);
    syncSharedGdscript(godot);

    writeFileSync(reading, `${held(reading)}# from another tree\n`);
    const anHourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(reading, anHourAgo, anHourAgo);
    assert.deepEqual(syncSharedGdscript(godot).toSorted(), [editorReading, runtimeReading].toSorted());
    assert.equal(held(editorReading), held(reading));
    assert.equal(held(runtimeReading), held(reading));

    writeFileSync(reading, `${held(reading)}# changed again\n`);
    writeFileSync(editorReading, 'extends RefCounted\n# by hand\n');
    assert.throws(
      () => syncSharedGdscript(godot),
      (error: unknown) =>
        error instanceof Error && error.message.includes(editorReading) && error.message.includes(reading),
    );
    assert.equal(held(editorReading), 'extends RefCounted\n# by hand\n');
    rmSync(editorReading);
    assert.deepEqual(syncSharedGdscript(godot).toSorted(), [editorReading, runtimeReading].toSorted());
    assert.equal(held(editorReading), held(reading));
    assert.equal(held(runtimeReading), held(reading));

    const record = syncRecordPath();
    assert.ok(existsSync(record), 'the sync should keep its record in the cache folder');
    rmSync(record, { recursive: true });
    assert.deepEqual(syncSharedGdscript(godot), []);
    assert.ok(existsSync(record), 'a sync with all copies equal should write the record again');
    rmSync(record, { recursive: true });
    writeFileSync(reading, `${held(reading)}# changed with no record\n`);
    assert.deepEqual(syncSharedGdscript(godot).toSorted(), [editorReading, runtimeReading].toSorted());
    assert.equal(held(editorReading), held(reading));
    for (const copy of all) assert.ok(existsSync(copy), `${copy} should exist`);
    assert.deepEqual(syncSharedGdscript(godot), []);
    writeFileSync(runtimeReading, 'extends RefCounted\n# by hand\n');
    assert.throws(() => syncSharedGdscript(godot), /make the change there/);
  } finally {
    restoreCache();
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function testACleanRecordNotesTheCopiesAlreadyEqualToTheirOriginals(): void {
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-helper-equal-'));
  const restoreCache = pointTheCacheAt(scratch);
  try {
    const godot = scratchGodotForTheHelperCopies(scratch);
    const reading = join(godot, 'operations', 'reading.gd');
    syncSharedGdscript(godot);
    rmSync(syncRecordPath(), { recursive: true });
    assert.deepEqual(syncSharedGdscript(godot), []);
    writeFileSync(reading, `${readFileSync(reading, 'utf8')}# edited after the record was made\n`);
    assert.equal(syncSharedGdscript(godot).length, 2);
  } finally {
    restoreCache();
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function testAGodotFolderCopiedFromATreeWithStaleCopiesIsNotRefused(): void {
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-helper-trees-'));
  const restoreCache = pointTheCacheAt(scratch);
  try {
    const treeA = scratchGodotForTheHelperCopies(join(scratch, 'a', 'src'));
    const treeB = scratchGodotForTheHelperCopies(join(scratch, 'b', 'src'));
    syncSharedGdscript(treeB);
    const reading = join(treeA, 'operations', 'reading.gd');
    const original = readFileSync(reading, 'utf8');
    syncSharedGdscript(treeA);
    writeFileSync(reading, `${original}# edited in the other tree\n`);
    syncSharedGdscript(treeA);
    writeFileSync(reading, original);
    cpSync(treeA, treeB, { recursive: true });
    const stale = join(treeB, 'addons', 'gdharness_editor', 'reading.gd');
    assert.notEqual(readFileSync(stale, 'utf8'), original, 'the copied copy should be stale');
    assert.deepEqual(
      syncSharedGdscript(treeB).toSorted(),
      [stale, join(treeB, 'addons', 'gdharness_runtime', 'reading.gd')].toSorted(),
    );
    assert.equal(readFileSync(stale, 'utf8'), original);
  } finally {
    restoreCache();
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function testAnUnwritableCacheFolderStillWritesTheHelperCopies(): void {
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-helper-nocache-'));
  const restoreCache = pointTheCacheAt(scratch);
  try {
    const godot = scratchGodotForTheHelperCopies(scratch);
    const reading = join(godot, 'operations', 'reading.gd');
    const copy = join(godot, 'addons', 'gdharness_editor', 'reading.gd');
    writeFileSync(join(scratch, 'cache'), 'not a folder\n');
    assert.equal(syncSharedGdscript(godot).length, sharedCopies(godot).length);
    assert.equal(readFileSync(copy, 'utf8'), readFileSync(reading, 'utf8'));
    writeFileSync(reading, `${readFileSync(reading, 'utf8')}# edited with no record\n`);
    assert.equal(syncSharedGdscript(godot).length, 2);
    assert.equal(readFileSync(copy, 'utf8'), readFileSync(reading, 'utf8'));
  } finally {
    restoreCache();
    rmSync(scratch, { recursive: true, force: true });
  }
}
