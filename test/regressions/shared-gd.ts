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

/**
 * Each shared helper is byte for byte the original it was copied from.
 *
 * `reading.gd` and `serialisation.gd` each live beside the operations and again inside both addons,
 * because an addon is installed as a directory and cannot preload out of one. Copies of one
 * conversion with nothing holding them together is how an argument comes back as a number in the
 * editor and as zero in an exported game, and the call that exposes it is the one that went to the
 * copy nobody edited. The serialiser matters twice over, because the same setting can be asked of
 * the editor or of the file and the two answers compared: spelled one way here and another there,
 * they would read as a disagreement about a value the two sides agree about.
 *
 * Git does not track the copies. The build and every suite that reads the source addons write them,
 * so what this asks is that the writer makes each one equal to its original, in the source tree, in
 * the bundle and in an install, and that it leaves every `.uid` and every edit alone.
 */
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
    assert.equal(copies.length, 17);
    const held = (path: string): string => readFileSync(path, 'utf8');
    const copyOf = (addon: string, file: string): string => join(godot, 'addons', addon, file);

    // Every copy is written, byte for byte, and no identity comes with it.
    assert.deepEqual(syncSharedGdscript(godot).toSorted(), copies.map(({ copy }) => copy).toSorted());
    for (const { original, copy } of copies) {
      assert.equal(held(copy), held(original), `${copy} should equal ${original}`);
    }
    const uids = readdirSync(join(godot, 'addons'), { recursive: true }).filter((entry) =>
      String(entry).endsWith('.uid'),
    );
    assert.deepEqual(uids, [], 'the sync should write no .uid');

    // A tree that is whole gets no write, which a suite starting on a built tree relies on.
    const before = copies.map(({ copy }) => statSync(copy).mtimeMs);
    assert.deepEqual(syncSharedGdscript(godot), []);
    assert.deepEqual(
      copies.map(({ copy }) => statSync(copy).mtimeMs),
      before,
    );

    // An original edited later is copied again, and only into its own copies.
    const reading = join(godot, 'operations', 'reading.gd');
    writeFileSync(reading, `${held(reading)}# edited\n`);
    assert.deepEqual(
      syncSharedGdscript(godot).toSorted(),
      [copyOf('gdharness_editor', 'reading.gd'), copyOf('gdharness_runtime', 'reading.gd')].toSorted(),
    );
    assert.equal(held(copyOf('gdharness_editor', 'reading.gd')), held(reading));

    // A copy edited by hand is refused and kept, with the original named.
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

    // An identity is never written over.
    const runtimeReading = copyOf('gdharness_runtime', 'reading.gd');
    rmSync(runtimeReading);
    writeFileSync(`${runtimeReading}.uid`, 'uid://kept');
    assert.deepEqual(syncSharedGdscript(godot), [runtimeReading]);
    assert.equal(held(`${runtimeReading}.uid`), 'uid://kept');
  } finally {
    restoreCache();
    rmSync(scratch, { recursive: true, force: true });
  }

  // The repository's own tree, which the suites copy addons out of and the typed gate reads. The
  // suite wrote it at its start. Line endings as the repository keeps them, LF: gdformat on Windows
  // wrote CRLF, and a copy the formatter touched read as drifted with nothing changed.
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

  // The bundle, which the package is cut from.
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

  // An install from either tree puts every copy and its identity into the project.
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

/**
 * Points gdharness's cache folder at one under [scratch] for this process and the children it
 * starts, so no sync here writes the real record. Answers the call that puts the old value back.
 */
function pointTheCacheAt(scratch: string): () => void {
  const before = process.env['XDG_CACHE_HOME'];
  process.env['XDG_CACHE_HOME'] = join(scratch, 'cache');
  return () => {
    if (before === undefined) delete process.env['XDG_CACHE_HOME'];
    else process.env['XDG_CACHE_HOME'] = before;
  };
}

/** A `godot` folder holding the operations and two empty addon folders, for a sync to fill. */
function scratchGodotForTheHelperCopies(scratch: string): string {
  const godot = join(scratch, 'godot');
  cpSync(join('src', 'godot', 'operations'), join(godot, 'operations'), { recursive: true });
  for (const addon of ['gdharness_editor', 'gdharness_runtime']) {
    mkdirSync(join(godot, 'addons', addon), { recursive: true });
  }
  return godot;
}

/**
 * Two suites starting together after an original changed both succeed.
 *
 * Both find the same copies due. One reads a copy and finds it differs, the other writes it, and a
 * judgement that looked at the copy's time then took the other's fresh write for a hand edit and
 * stopped the suite with a refusal nobody earned. The processes here are real ones started on the
 * same instant, because a call in one process cannot interleave with itself.
 */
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

/**
 * A copy holding text a sync wrote is stale however later syncs went, so it is rewritten.
 *
 * Two syncs running while an original changes twice can note an older text after a newer one was
 * written, so a record that keeps only the latest note names an older text than the copy holds. The
 * next change then read the copy as a hand edit. Real syncs run here in a loop while the originals
 * change often, and every sync must succeed.
 */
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

/**
 * Whether a copy is stale or edited is a question about its text, never about file times.
 *
 * A copy that keeps its source's time (`cp -p`, `Copy-Item`, an unpacked backup) puts an original
 * older than the copy last written, and that is no edit of the copy. A copy edited by hand differs
 * from its original and from what the sync last wrote, and is the only one refused. With no record
 * of what was written, a copy that differs is taken for stale: the trees an earlier sync left and a
 * clone built on another branch have no record and must not stop a suite.
 */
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

    // An original put in place with an old time is still the original.
    writeFileSync(reading, `${held(reading)}# from another tree\n`);
    const anHourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(reading, anHourAgo, anHourAgo);
    assert.deepEqual(syncSharedGdscript(godot).toSorted(), [editorReading, runtimeReading].toSorted());
    assert.equal(held(editorReading), held(reading));
    assert.equal(held(runtimeReading), held(reading));

    // An edit by hand is refused, kept, and costs one delete: the sibling is stale, not edited.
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

    // No record: a tree an older sync left, or a clone after a build elsewhere, has copies that differ
    // with nobody having edited them.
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
    // The record now guards the copies again.
    writeFileSync(runtimeReading, 'extends RefCounted\n# by hand\n');
    assert.throws(() => syncSharedGdscript(godot), /make the change there/);
  } finally {
    restoreCache();
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * A record made fresh from copies already equal to their originals still guards them.
 *
 * With no record, a sync that finds every copy equal has nothing to write, and the texts the copies
 * hold are the only ones a later sync can tell from a hand edit. Left unnoted, the next edit of an
 * original makes those copies refused as edited by hand, though nobody touched them.
 */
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

/**
 * A `godot` folder copied in from a tree whose copies are stale is not refused.
 *
 * Tree A had an original edited, a sync, and the edit undone with no sync since, so its copies hold
 * a text its original no longer does. Copying only its `godot` folder into tree B brings those
 * copies, and the text is one a sync on this machine wrote, so B's sync rewrites them.
 */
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

/**
 * A cache folder that cannot be written stops neither the build nor a suite.
 *
 * A read-only home, or a container run with no home of its own, leaves nowhere to keep the record.
 * The copies are still written, and a stale one is taken for stale, since a record nobody can keep
 * current cannot tell an edit from an old sync.
 */
export function testAnUnwritableCacheFolderStillWritesTheHelperCopies(): void {
  const scratch = mkdtempSync(join(tmpdir(), 'gdharness-helper-nocache-'));
  const restoreCache = pointTheCacheAt(scratch);
  try {
    const godot = scratchGodotForTheHelperCopies(scratch);
    const reading = join(godot, 'operations', 'reading.gd');
    const copy = join(godot, 'addons', 'gdharness_editor', 'reading.gd');
    // A file where the cache folder belongs makes every write under it fail on every platform.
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
