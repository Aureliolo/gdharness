import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { docCacheCrash, editorCacheDirectory } from '../../src/doc-cache.js';
import type { EngineRun } from '../../src/engine-run.js';
import { runEngine } from '../../src/engine-run.js';
import { GameLog } from '../../src/game-log.js';
import { judgeImport, librariesNotCopied, runImport } from '../../src/headless.js';
import { staleImports } from '../../src/import-freshness.js';
import { listingFailure } from '../../src/process-children.js';
import { forceNextImport, importRecord } from '../../src/reimport.js';
import { uidsLeftNote } from '../../src/server/reimport.js';
import { settingsNamedBy } from '../../src/server/settings-write.js';
import { runHidden } from '../../src/spawn.js';
import type { EngineEnd } from '../../src/suite-judge.js';
import { importStartOf, suiteImport } from '../../src/suite-run.js';
import { askWindows } from '../../src/windows-ask.js';
import { crashingAfterTheRealEngine } from '../support/crashing-engine.js';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { contentOf, parseTextContent, textOf } from '../support/json-rpc.js';
import { solidPng } from '../support/png.js';
import { writeImported } from '../support/regression/imported-files.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * An import pass that could not copy a GDExtension library runs a second time, and says so.
 *
 * #776: `refresh_uids` straight after an editor restart printed four GodotSteam errors and ran
 * without the extension, and the same call a minute later was clean. Measured on 4.7.2 with a
 * headless editor on a copy of that addon: the first import started beside the editor fails the
 * same way, whenever it is started, and the next one loads the extension, because the failed
 * attempt moves the editor's `~` copy of the library aside. It needs Windows and a real extension,
 * which no CI leg has, so the engine is stood in for with the measured output, and what is held is
 * the decision: a collision is read from those exact lines, the pass is run once more, the answer is
 * the second run's with the libraries named, and a pass without the lines runs once.
 */
export async function testAnImportThatCouldNotCopyAnExtensionRunsAgain(): Promise<void> {
  const library =
    'C:/Users/someone/AppData/Local/Temp/gdharness-steam-probe/addons/godotsteam/win64/libgodotsteam.windows.template_debug.x86_64.dll';
  const measured = [
    `ERROR: Failed to open 'C:/Users/someone/AppData/Local/Temp/gdharness-steam-probe/addons/godotsteam/win64/~libgodotsteam.windows.template_debug.x86_64.dll'.`,
    '   at: copy (core/io/dir_access.cpp:429)',
    `ERROR: Error copying library: ${library}`,
    '   at: open_dynamic_library (platform/windows/os_windows.cpp:502)',
    "ERROR: Can't open GDExtension dynamic library: 'res://addons/godotsteam/godotsteam.gdextension'.",
    "ERROR: Error loading extension: 'res://addons/godotsteam/godotsteam.gdextension'.",
    '',
  ].join('\n');
  const log = new GameLog();
  log.append('stderr', measured);
  log.finish();
  const collided = log.select({ severity: 'warning', sinceLastCall: false, limit: 200 }).entries;
  assert.deepEqual(librariesNotCopied(collided), [library], 'the library is read from the engine’s own line');
  assert.deepEqual(librariesNotCopied([]), [], 'and nothing is read from a clean pass');

  const passes: string[] = [];
  const stand = (outcomes: EngineRun[]) => (): Promise<EngineRun> => {
    passes.push('pass');
    const next = outcomes.shift();
    assert.ok(next !== undefined, 'no more passes were expected');
    return Promise.resolve(next);
  };
  const clean = anImportRun('');

  // A resource the caller forces is armed before every pass: the first imported it without the
  // extension, and it reads as up to date to the second otherwise. Read from the sidecar each pass
  // meets, which the stand-in leaves as a failed import does, with `valid=false` in it.
  const project = mkdtempSync(join(tmpdir(), 'gdharness-import-retry-'));
  const sidecar = join(project, 'good.png.import');
  const importedWithoutIt = (): void => {
    writeFileSync(sidecar, 'valid=false\n[remap]\n');
  };
  const armed: boolean[] = [];
  const reading = (outcomes: EngineRun[]) => (): Promise<EngineRun> => {
    armed.push(!readFileSync(sidecar, 'utf8').includes('valid=false'));
    importedWithoutIt();
    return stand(outcomes)();
  };
  try {
    importedWithoutIt();
    const retried = await runImport('godot', project, {
      engine: reading([anImportRun(measured), clean]),
      forcing: ['res://good.png'],
    });
    assert.equal(passes.length, 2, 'a pass that could not copy the library is run again');
    assert.deepEqual(armed, [true, true], 'with the forced resource armed again before it');
    const { extensionNote: loadedNote, ...answer } = retried;
    assert.deepEqual(
      answer,
      { ok: true, messages: [], librariesRetried: [library] },
      'and the answer is the second pass, naming the library the first could not load',
    );
    assert.match(loadedNote ?? '', /the import was run again and loaded the extension/, String(loadedNote));

    passes.length = 0;
    armed.length = 0;
    const single = await runImport('godot', project, {
      engine: reading([anImportRun('')]),
      forcing: ['res://good.png'],
    });
    assert.deepEqual(
      [passes.length, single.librariesRetried, armed],
      [1, undefined, [true]],
      'a clean pass runs once, armed once',
    );
  } finally {
    sweep(project);
  }

  // The measured first pass also crashed on its way out, so a failed pass is run again as well.
  passes.length = 0;
  const afterACrash = await runImport('godot', 'project', {
    engine: stand([anImportRun(measured, 139), anImportRun('')]),
  });
  assert.deepEqual([passes.length, afterACrash.ok, afterACrash.librariesRetried], [2, true, [library]]);

  // A second pass that could not copy it either is said to have run without it, not to have loaded it.
  passes.length = 0;
  const twice = await runImport('godot', 'project', {
    engine: stand([anImportRun(measured), anImportRun(measured)]),
  });
  assert.deepEqual(
    [twice.librariesRetried, twice.librariesNotLoaded],
    [[library], [library]],
    'the library the second pass could not load either is named',
  );
  const failedTwice = twice.extensionNote ?? '';
  assert.match(failedTwice, /still could not load .*this answer is from an import without it/, failedTwice);
  assert.doesNotMatch(failedTwice, /loaded the extension/, 'and not said to have loaded it');

  const quiet = await runImport('godot', 'project', { engine: stand([clean]) });
  assert.equal(quiet.extensionNote, undefined, 'and a clean pass has no note');

  const both = await runImport('godot', 'project', {
    engine: stand([
      anImportRun('ERROR: Error copying library: a.dll\nERROR: Error copying library: b.dll\n'),
      anImportRun(''),
    ]),
  });
  assert.match(
    both.extensionNote ?? '',
    /^The first import could not load a\.dll and b\.dll: on Windows/,
    String(both.extensionNote),
  );
}

/**
 * Forcing a reimport does three things to one resource and touches nothing else: it takes the
 * failed-import line out of the sidecar, moves the sidecar's time on by two seconds and removes the
 * record of the import's hashes. Each is read back, with a second resource beside it as the closest
 * thing that must stay as it is.
 */
export function testForcingAReimportTouchesOnlyThatResource(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-force-import-'));
  try {
    const imported = join(project, '.godot', 'imported');
    mkdirSync(imported, { recursive: true });
    const sidecarOf = (name: string): string => join(project, `${name}.import`);
    const fixed = new Date(1_700_000_000_000);
    for (const name of ['good.png', 'other.png']) {
      writeFileSync(sidecarOf(name), 'valid=false\r\n[remap]\r\nimporter="texture"\r\nvalid=false\r\n');
      utimesSync(sidecarOf(name), fixed, fixed);
      writeFileSync(importRecord(project, `res://${name}`), 'source_md5="abc"\n');
    }

    forceNextImport(project, 'res://good.png');

    assert.equal(
      readFileSync(sidecarOf('good.png'), 'utf8'),
      '[remap]\r\nimporter="texture"\r\nvalid=false\r\n',
      'only the first line, which stops the pass, goes',
    );
    assert.equal(
      statSync(sidecarOf('good.png')).mtimeMs - fixed.getTime(),
      2000,
      "the sidecar's time moves on by two seconds",
    );
    assert.equal(existsSync(importRecord(project, 'res://good.png')), false, 'the hash record is removed');

    assert.equal(
      readFileSync(sidecarOf('other.png'), 'utf8'),
      'valid=false\r\n[remap]\r\nimporter="texture"\r\nvalid=false\r\n',
      'another resource keeps its sidecar',
    );
    assert.equal(statSync(sidecarOf('other.png')).mtimeMs, fixed.getTime(), 'and its time');
    assert.equal(existsSync(importRecord(project, 'res://other.png')), true, 'and its record');

    forceNextImport(project, 'res://never.png');
    assert.deepEqual(
      readdirSync(imported).toSorted(),
      [basename(importRecord(project, 'res://other.png'))],
      'a resource never imported is left for the pass to import, and nothing is made for it',
    );
  } finally {
    sweep(project);
  }
}

/**
 * An import or an export that crashed on its way out over a stale class reference cache runs again,
 * and says so.
 *
 * Godot keys `editor_doc_cache-<major>.<minor>.res` on the exact build, so a 4.7.1 and a 4.7.2 on one
 * machine each leave the other a stale cache, and an import or an export that meets one does its
 * work, writes a fresh cache and crashes as it exits. The headless write fixture's first import
 * failed that way three times in ten minutes while another session ran 4.7.1, reported under Bun as
 * exit code 5, the low byte of an access violation. And project_export answered that it had not
 * produced a pack it had written in full. The stale cache is made here by rewriting a real one's
 * key, in a cache directory the fixture owns.
 */
export async function testAnImportOrExportOverAStaleDocCacheRunsAgain(): Promise<void> {
  assertACrashOverAStaleDocCacheIsNamed();
  assertTheEditorCacheDirectoryIsFoundWhereTheEngineLooks();
  await assertAnImportThatCrashedOverAStaleDocCacheRunsAgain();
  await assertAnImportOverAStaleDocCacheRunsAgainOnARealEngine();
}

/** A run that rebuilt the doc cache and then crashed is named, and one that did not rebuild it, or was ended here, is not. */
function assertACrashOverAStaleDocCacheIsNamed(): void {
  const ran = (
    exitCode: number | null,
    exitSignal: string | null = null,
    failure: string | null = null,
    printed = '',
  ) => {
    const log = new GameLog();
    log.append('stdout', printed);
    log.finish();
    return { exitCode, exitSignal, failure, log };
  };
  const cache = join('cache', 'editor_doc_cache-4.7.res');
  const before = new Map([[cache, 1]]);
  const rewritten = new Map([[cache, 2]]);
  assert.deepEqual(
    [
      docCacheCrash(ran(0), before, rewritten, 'import'),
      docCacheCrash(ran(0xc0000005), before, before, 'import'),
      docCacheCrash(ran(null, 'SIGTERM', 'it ran past its minute'), before, rewritten, 'import'),
    ],
    [null, null, null],
    'a clean run that rebuilt the cache, a crash that left it alone and a run this server ended are not this',
  );
  const crashed = docCacheCrash(ran(0xc0000005), before, rewritten, 'export') ?? '';
  assert.ok(
    crashed.startsWith(
      `The first export ended badly (exit code 0xC0000005, a crash on an access violation) after rebuilding the editor's class reference cache, ${cache}. `,
    ) && crashed.endsWith('So the export was run again, and this answer is from that second run.'),
    crashed || 'a crash that rewrote the cache gave no note',
  );
  const fromNone = docCacheCrash(ran(null, 'SIGSEGV'), new Map(), rewritten, 'import') ?? '';
  assert.ok(
    fromNone.startsWith(
      `The first import ended badly (ended by SIGSEGV) after rebuilding the editor's class reference cache, ${cache}. `,
    ),
    `a cache written where there was none counts, and a signal is named: ${fromNone}`,
  );
  // As an import crashes on macOS: the crash handler reports it and the engine exits 0.
  const handled = 'handle_crash: Program crashed with signal 11';
  const exitedZero =
    docCacheCrash(ran(0, null, null, `${handled}\nEngine version: Godot\n`), before, rewritten, 'import') ??
    '';
  assert.ok(
    exitedZero.startsWith(
      `The first import ended badly (exit code 0, and its crash handler printed "${handled}") after rebuilding the editor's class reference cache, ${cache}. `,
    ),
    exitedZero || 'a crash the handler reported, followed by exit code 0, gave no note',
  );
}

/** The cache directory is the platform's folder, or beside a self-contained engine or its app bundle. */
function assertTheEditorCacheDirectoryIsFoundWhereTheEngineLooks(): void {
  const home = join('home', 'someone');
  const sc = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-sc-'));
  try {
    writeFileSync(join(sc, '._sc_'), '');
    mkdirSync(join(sc, 'mac', 'Godot.app', 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(sc, 'mac', '_sc_'), '');
    assert.deepEqual(
      [
        editorCacheDirectory(join('opt', 'godot'), 'linux', {}, home),
        editorCacheDirectory(join('opt', 'godot'), 'linux', { XDG_CACHE_HOME: join(sc, 'xdg') }, home),
        editorCacheDirectory(join('opt', 'godot'), 'linux', { XDG_CACHE_HOME: 'relative' }, home),
        editorCacheDirectory(join('opt', 'godot.exe'), 'win32', { LOCALAPPDATA: join(sc, 'local') }, home),
        editorCacheDirectory(
          join('opt', 'godot.exe'),
          'win32',
          { LOCALAPPDATA: '', TEMP: join(sc, 'temp') },
          home,
        ),
        editorCacheDirectory(join('Godot.app', 'Contents', 'MacOS', 'Godot'), 'darwin', {}, home),
        editorCacheDirectory(join(sc, 'godot.exe'), 'win32', { LOCALAPPDATA: join(sc, 'local') }, home),
        editorCacheDirectory(join(sc, 'mac', 'Godot.app', 'Contents', 'MacOS', 'Godot'), 'darwin', {}, home),
        editorCacheDirectory(join(sc, 'mac', 'Godot.app', 'Contents', 'MacOS', 'Godot'), 'linux', {}, home),
      ],
      [
        join(home, '.cache', 'godot'),
        join(sc, 'xdg', 'godot'),
        join(home, '.cache', 'godot'),
        join(sc, 'local', 'Godot'),
        join(sc, 'temp', 'Godot'),
        join(home, 'Library', 'Caches', 'Godot'),
        join(sc, 'editor_data', 'cache'),
        join(sc, 'mac', 'editor_data', 'cache'),
        join(home, '.cache', 'godot'),
      ],
      'the cache directory is found where the engine looks: the platform folder, or beside a self-contained engine or its app bundle',
    );
  } finally {
    sweep(sc);
  }
}

/** An import pass that failed over a stale doc cache is run again, and its note is carried to the answer. */
async function assertAnImportThatCrashedOverAStaleDocCacheRunsAgain(): Promise<void> {
  const sc = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-sc-'));
  try {
    // A self-contained engine keeps its doc cache beside itself, so the crash is made in a folder of its own.
    writeFileSync(join(sc, '._sc_'), '');
    const godot = join(sc, 'godot.exe');
    const cache = join(sc, 'editor_data', 'cache', 'editor_doc_cache-4.6.res');
    let written = 0;
    const rebuildCache = (): void => {
      mkdirSync(dirname(cache), { recursive: true });
      writeFileSync(cache, 'cache');
      written += 1;
      const at = new Date(1_700_000_000_000 + written * 10_000);
      utimesSync(cache, at, at);
    };
    const calls: string[][] = [];
    const answering =
      (steps: ReadonlyArray<() => EngineRun>) =>
      (args: readonly string[]): Promise<EngineRun> => {
        calls.push([...args]);
        const step = steps[calls.length - 1];
        assert.ok(step !== undefined, 'no more passes were expected');
        return Promise.resolve(step());
      };
    const crashing = (): EngineRun => {
      rebuildCache();
      return anImportRun('Godot Engine v4.6\n', 5);
    };
    const crashedAgain = await runImport(godot, 'project', {
      engine: answering([crashing, () => anImportRun('', 0)]),
    });
    assert.equal(calls.length, 2, 'a pass that crashed over a stale doc cache is run again');
    assert.equal(crashedAgain.ok, true, 'and the second pass answers');
    assert.match(
      crashedAgain.docCacheNote ?? '',
      /^The first import ended badly \(exit code 5\) after rebuilding the editor's class reference cache/,
      'with the first pass’s note',
    );

    calls.length = 0;
    const brokeAgain = await runImport(godot, 'project', {
      engine: answering([crashing, () => anImportRun('ERROR: it broke.\n', 1)]),
    });
    assert.equal(calls.length, 2, 'each was run twice');
    const refused = brokeAgain.ok ? '' : brokeAgain.message;
    assert.match(
      refused,
      /^the import pass failed \(exit code 1\): it broke\. The first import ended badly/,
      'and a second pass that fails carries the note in the message it is answered with',
    );
  } finally {
    sweep(sc);
  }
}

/**
 * The server and a suite run import through one pass and hand it how the engine starts. Each road of
 * the pass is walked here with a stand-in start: the judge, the skip rule's text, the forced marks,
 * the Blender stop, the extension seed, the library retry through a suite's start, the three ends a
 * watched engine can have, the doc cache crash through a suite's start and an engine this server ended.
 */
export async function testOneImportPassServesTheServerAndASuiteRun(): Promise<void> {
  const printedError = anImportRun('ERROR: Failed loading resource: res://a.png\n');
  const judged = judgeImport(printedError, null);
  assert.deepEqual(
    [judged.ok, judged.messages.length],
    [true, 1],
    'a pass that printed an error and exited 0 is not refused by the judge',
  );

  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-one-pass-'));
  try {
    // A resource changed since its import is named stale, and the suite's pass forces it.
    const project = join(root, 'stale');
    mkdirSync(project, { recursive: true });
    writeImported(project, 'picture.png', 'one');
    writeFileSync(join(project, 'picture.png'), 'two');
    assert.deepEqual(
      staleImports(project).map((one) => one.path),
      ['res://picture.png'],
      'the changed picture is stale',
    );
    const sidecar = join(project, 'picture.png.import');
    const written = statSync(sidecar).mtimeMs;
    let seen = 0;
    const suiteOutcome = await suiteImport('godot', project, () => {
      seen = statSync(sidecar).mtimeMs;
      return Promise.resolve(anImportRun(''));
    });
    assert.ok(suiteOutcome.ok, 'the suite pass answers');
    assert.equal(
      Math.floor(seen),
      Math.floor(written) + 2000,
      'a stale import is marked for the pass before the engine starts',
    );

    // The Blender stop, with the line at the severity the judge reads.
    const stopped = await runImport('godot', project, {
      engine: () => Promise.resolve(anImportRun('ERROR: Blender path is invalid or not set\n')),
    });
    assert.ok(
      !stopped.ok && stopped.message.startsWith('the import pass stopped at a .blend file'),
      `the Blender stop is a failure: ${JSON.stringify(stopped)}`,
    );

    // A fresh clone with an extension is listed before the engine starts, and a list there is left alone.
    const clone = join(root, 'clone');
    mkdirSync(join(clone, 'a'), { recursive: true });
    writeFileSync(join(clone, 'a', 'x.gdextension'), '');
    const list = join(clone, '.godot', 'extension_list.cfg');
    const argumentsGiven: string[][] = [];
    let listAtStart: string | null = null;
    const listing = (args: readonly string[]): Promise<EngineRun> => {
      argumentsGiven.push([...args]);
      listAtStart = existsSync(list) ? readFileSync(list, 'utf8') : null;
      return Promise.resolve(anImportRun(''));
    };
    const seeded = await runImport('godot', clone, { engine: listing });
    assert.equal(listAtStart, 'res://a/x.gdextension\n', 'the list is there when the engine starts');
    assert.deepEqual(seeded.extensionsListed, ['res://a/x.gdextension'], 'and the pass says it wrote it');
    writeFileSync(list, 'res://other.gdextension\n');
    const kept = await runImport('godot', clone, { engine: listing });
    assert.deepEqual(
      [kept.extensionsListed, readFileSync(list, 'utf8')],
      [undefined, 'res://other.gdextension\n'],
      'a list the engine wrote is left as it is',
    );
    for (const args of argumentsGiven) {
      assert.deepEqual(
        args,
        ['--headless', '--path', clone, '--import'],
        'every start is handed the same arguments',
      );
    }

    // The library retry marks before each pass.
    const marked = join(root, 'marked');
    mkdirSync(marked, { recursive: true });
    const second = join(marked, 'b.png.import');
    writeFileSync(second, '[remap]\n');
    const base = new Date(1_700_000_000_000);
    utimesSync(second, base, base);
    const marks: number[] = [];
    const outputs = ['ERROR: Error copying library: res://a/x.dll\n', ''];
    const retried = await runImport('godot', marked, {
      forcing: ['res://b.png'],
      engine: () => {
        marks.push(statSync(second).mtimeMs);
        utimesSync(second, base, base);
        return Promise.resolve(anImportRun(outputs.shift() ?? ''));
      },
    });
    assert.deepEqual(
      [marks, retried.ok, retried.librariesRetried],
      [[base.getTime() + 2000, base.getTime() + 2000], true, ['res://a/x.dll']],
      'two passes, and a mark is written before each',
    );

    // A suite's start: the same retry, with the engine's lines read from the run's log.
    const log = join(root, 'import.log');
    let starts = 0;
    const printing =
      (lines: readonly string[], end: EngineEnd = { code: 0, signal: null, ended: null }) =>
      (): Promise<EngineEnd> => {
        starts += 1;
        writeFileSync(log, lines[starts - 1] ?? '');
        return Promise.resolve(end);
      };
    const suiteRetried = await runImport('godot', marked, {
      engine: importStartOf(printing(['ERROR: Error copying library: res://a/x.dll\n', '']), log),
    });
    assert.deepEqual(
      [suiteRetried.ok, suiteRetried.librariesRetried, starts],
      [true, ['res://a/x.dll'], 2],
      'a suite run beside an open editor retries the pass that could not copy a library',
    );

    // The three ends a watched engine can have.
    const hushed = await importStartOf(
      () => Promise.resolve({ code: 0, signal: null, ended: 'the engine was silent for 60 s' }),
      log,
    )(['--import']);
    assert.equal(hushed.failure, 'the engine was silent for 60 s', 'an engine gdharness ended is a failure');
    const exited = await importStartOf(
      () => Promise.resolve({ code: 5, signal: null, ended: null }),
      log,
    )([]);
    const signalled = await importStartOf(
      () => Promise.resolve({ code: null, signal: 'SIGSEGV', ended: null }),
      log,
    )([]);
    assert.deepEqual(
      [
        exited.exitCode,
        exited.exitSignal,
        exited.failure,
        signalled.exitCode,
        signalled.exitSignal,
        signalled.failure,
      ],
      [5, null, null, null, 'SIGSEGV', null],
      'a crash stays an exit code or a signal, for the doc cache check',
    );

    // A crash over a stale doc cache, through a suite's start.
    const engineHome = join(root, 'engine');
    mkdirSync(engineHome, { recursive: true });
    writeFileSync(join(engineHome, '._sc_'), '');
    const cache = join(engineHome, 'editor_data', 'cache', 'editor_doc_cache-4.6.res');
    starts = 0;
    const crashed = await runImport(join(engineHome, 'godot.exe'), marked, {
      engine: importStartOf(() => {
        starts += 1;
        mkdirSync(dirname(cache), { recursive: true });
        writeFileSync(cache, 'cache');
        writeFileSync(log, starts === 1 ? 'Godot Engine v4.6\n' : '');
        return Promise.resolve({ code: starts === 1 ? 5 : 0, signal: null, ended: null });
      }, log),
    });
    assert.deepEqual(
      [starts, crashed.ok, (crashed.docCacheNote ?? '').startsWith('The first import ended badly')],
      [2, true, true],
      'a suite pass that crashed over a stale doc cache runs again',
    );

    // An engine this server ended is not started again.
    starts = 0;
    const killed = await runImport(join(engineHome, 'godot.exe'), marked, {
      engine: () => {
        starts += 1;
        mkdirSync(dirname(cache), { recursive: true });
        writeFileSync(cache, 'rebuilt');
        const later = new Date(Date.now() + 60_000);
        utimesSync(cache, later, later);
        return Promise.resolve(anImportRun('Godot Engine v4.6\n', null, 'the engine was ended by SIGKILL'));
      },
    });
    assert.ok(
      !killed.ok && killed.message.includes('the engine was ended by SIGKILL') && starts === 1,
      `an engine gdharness ended runs once: ${JSON.stringify(killed)} after ${String(starts)}`,
    );
  } finally {
    sweep(root);
  }
}

/** An engine run that printed [param printed] to stderr and ended as [param exitCode] and [param failure] say. */
function anImportRun(printed: string, exitCode: number | null = 0, failure: string | null = null): EngineRun {
  const log = new GameLog();
  log.append('stderr', printed);
  log.finish();
  return { log, exitCode, exitSignal: null, failure };
}

/** A real engine over a cache whose key was rewritten crashes on its way out, and the import and the export run again. */
async function assertAnImportOverAStaleDocCacheRunsAgainOnARealEngine(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('stale doc cache regression skipped (Godot not found)');
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-doc-cache-'));
  const project = join(root, 'project');
  const owned = join(root, 'cache-home');
  // Each platform's engine finds its cache folder through one variable, so the fixture's own
  // folder takes the place of the user's.
  const cacheEnv: Record<string, string> =
    process.platform === 'win32'
      ? { LOCALAPPDATA: owned }
      : process.platform === 'darwin'
        ? { HOME: owned }
        : { XDG_CACHE_HOME: owned };
  const cacheDir = editorCacheDirectory(godotPath, process.platform, { ...process.env, ...cacheEnv }, owned);
  if (!cacheDir.startsWith(owned)) {
    sweep(root);
    const why = `GODOT_PATH is a self-contained engine, whose cache at ${cacheDir} this fixture would make stale`;
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error(`GDHARNESS_REQUIRE_GODOT is set and ${why}.`);
    }
    console.log(`stale doc cache regression skipped (${why})`);
    return;
  }
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Stale"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  writeFileSync(join(project, 'first.gd'), 'extends Node\n');
  const staler = join(root, 'staler');
  mkdirSync(staler);
  writeFileSync(join(staler, 'project.godot'), 'config_version=5\n');
  writeFileSync(
    join(staler, 'stale.gd'),
    'extends SceneTree\n\n\nfunc _init() -> void:\n' +
      '\tvar path: String = OS.get_cmdline_user_args()[0]\n' +
      '\tvar cache: Resource = ResourceLoader.load(path, "", ResourceLoader.CACHE_MODE_IGNORE)\n' +
      '\tcache.set_meta("version_hash", "stale")\n' +
      '\tprint("saved ", ResourceSaver.save(cache, path, ResourceSaver.FLAG_COMPRESS))\n' +
      '\tquit()\n',
  );
  const docCacheFile = (): string => {
    const found = existsSync(cacheDir)
      ? readdirSync(cacheDir).find((name) => /^editor_doc_cache-\d+\.\d+\.res$/.test(name))
      : undefined;
    assert.ok(found !== undefined, `the editor wrote its class reference cache in ${cacheDir}`);
    return join(cacheDir, found);
  };
  const makeStale = async (): Promise<number> => {
    const file = docCacheFile();
    const made = await runEngine(godotPath, [
      '--headless',
      '--path',
      staler,
      '-s',
      'res://stale.gd',
      '--',
      file,
    ]);
    assert.ok(
      made.log.all.some((entry) => entry.text === 'saved 0'),
      `the cache's key was rewritten: ${made.log.all.map((entry) => entry.text).join(' | ')}`,
    );
    return statSync(file).mtimeMs;
  };

  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: join(root, 'runtime'),
      ...cacheEnv,
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name, arguments: { projectPath: project, ...args } }, 300_000);
  try {
    await server.initialize('stale-doc-cache');
    const fresh = parseTextContent(await call('project_import', { op: 'refresh_uids' }));
    assert.deepEqual(
      [get(fresh, 'uidsCreated'), get(fresh, 'docCacheNote')],
      [['first.gd'], undefined],
      `an import that made the cache where there was none ran once and cleanly: ${JSON.stringify(fresh)}`,
    );

    const staleAt = await makeStale();
    writeFileSync(join(project, 'second.gd'), 'extends Node\n');
    const importedRaw = await call('project_import', { op: 'refresh_uids' });
    const imported = parseTextContent(importedRaw);
    const importNote = text(get(imported, 'docCacheNote'));
    const shownImport = JSON.stringify(importedRaw);
    assert.deepEqual(get(imported, 'uidsCreated'), ['second.gd'], shownImport);
    // Whether the engine crashes as it quits after rebuilding the cache is a race inside it, so
    // either end is right: a crash is run again and says so, and a clean exit says nothing.
    assert.ok(
      importNote === ''
        ? get(imported, 'docCacheNote') === undefined
        : importNote.startsWith('The first import ended badly (') &&
            importNote.includes(`after rebuilding the editor's class reference cache, ${docCacheFile()}.`),
      `the import over a stale cache ran again with a note, or ran once cleanly: ${shownImport}`,
    );
    assert.ok(statSync(docCacheFile()).mtimeMs > staleAt, 'and the run left a fresh cache');

    const added = parseTextContent(
      await call('project_export', {
        op: 'add_preset',
        preset: 'Penguin',
        platform: 'Linux',
        outputPath: 'res://build/game.x86_64',
      }),
    );
    const staleAtExport = await makeStale();
    const exported = await call('project_export', {
      op: 'run',
      preset: 'Penguin',
      outputPath: 'build/game.x86_64',
    });
    const shownExport = JSON.stringify(exported);
    const verdict = (contentOf(exported) ?? [])
      .map((block) => {
        try {
          return JSON.parse(block.text ?? '') as unknown;
        } catch {
          return undefined;
        }
      })
      .find((parsed) => get(parsed, 'exported') !== undefined);
    const exportNote = get(verdict, 'docCacheNote');
    assert.ok(
      exportNote === undefined || text(exportNote).startsWith('The first export ended badly ('),
      `the export over a stale cache ran again with a note, or ran once cleanly: ${shownExport}`,
    );
    assert.ok(statSync(docCacheFile()).mtimeMs > staleAtExport, 'and the run left a fresh cache');
    // Exported with templates and refused without them, the answer's run ends in 0 or 1.
    assert.ok([0, 1].includes(Number(get(verdict, 'exitCode'))), `the answer's exit code: ${shownExport}`);
    if (get(added, 'templates_installed') === true) {
      assert.equal(get(verdict, 'exported'), true, `and its export is made: ${shownExport}`);
    }
    await server.stop();

    // The crash itself is forced, so the second run is covered whatever the engine's timing. The
    // stand-in runs the real engine to its end, which rewrites the cache, and then reports a crash.
    const standIn = await crashingAfterTheRealEngine();
    const crashed = async (
      when: string,
      call_: (
        call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>,
      ) => Promise<void>,
    ): Promise<void> => {
      const forced = new ServerProcess({
        env: {
          GODOT_PATH: standIn,
          GDH_REAL_ENGINE: godotPath,
          GDH_CRASH_AFTER_REAL: '1',
          GDH_CRASH_WHEN: when,
          // An access violation on Windows. A status is one byte elsewhere, so 139 stands for a SIGSEGV.
          GDH_CRASH_STATUS: process.platform === 'win32' ? '3221225477' : '139',
          GDH_CRASH_MARKER: join(root, `crash${when}`),
          GDHARNESS_PROJECT: project,
          GDHARNESS_BRIDGE_PORT: String(await reservePort()),
          GDHARNESS_LSP_PORT: String(await reservePort()),
          GDHARNESS_RUNTIME_DIR: join(root, 'runtime-forced'),
          ...cacheEnv,
        },
      });
      try {
        await forced.initialize('stale-doc-cache-forced');
        await call_(
          async (name, args) =>
            await forced.request(
              'tools/call',
              { name, arguments: { projectPath: project, ...args } },
              300_000,
            ),
        );
      } finally {
        await forced.stop();
      }
    };
    const staleForImport = await makeStale();
    writeFileSync(join(project, 'third.gd'), 'extends Node\n');
    await crashed('--import', async (forcedCall) => {
      const raw = await forcedCall('project_import', { op: 'refresh_uids' });
      const answer = parseTextContent(raw);
      const note = text(get(answer, 'docCacheNote'));
      assert.deepEqual(get(answer, 'uidsCreated'), ['third.gd'], JSON.stringify(raw));
      assert.ok(
        note.startsWith('The first import ended badly (exit code ') &&
          note.includes(`after rebuilding the editor's class reference cache, ${docCacheFile()}.`),
        `a crashed import is run again and says so: ${JSON.stringify(raw)}`,
      );
      assert.ok(statSync(docCacheFile()).mtimeMs > staleForImport, 'and the crashed run left a fresh cache');
    });
    const staleForExport = await makeStale();
    await crashed('--export', async (forcedCall) => {
      const raw = await forcedCall('project_export', {
        op: 'run',
        preset: 'Penguin',
        outputPath: 'build/game.x86_64',
      });
      const answer = (contentOf(raw) ?? [])
        .map((block) => {
          try {
            return JSON.parse(block.text ?? '') as unknown;
          } catch {
            return undefined;
          }
        })
        .find((parsed) => get(parsed, 'exported') !== undefined);
      assert.ok(
        text(get(answer, 'docCacheNote')).startsWith('The first export ended badly (exit code '),
        `a crashed export is run again and says so: ${JSON.stringify(raw)}`,
      );
      assert.ok(
        [0, 1].includes(Number(get(answer, 'exitCode'))),
        `the answer is the second run's: ${JSON.stringify(raw)}`,
      );
      if (get(added, 'templates_installed') === true) {
        assert.equal(get(answer, 'exported'), true, `and its export is made: ${JSON.stringify(raw)}`);
      }
      assert.ok(statSync(docCacheFile()).mtimeMs > staleForExport, 'and the crashed run left a fresh cache');
    });
  } finally {
    await server.stop();
    sweep(root);
  }
}

/**
 * A process listing that failed says which way it failed.
 *
 * The record kept only the error's message, "Command failed:" and the command, which a listing
 * killed at its budget and one the system refused both produce. A suite failed on a loaded machine
 * with that and nothing else, and the cause could not be named from it. Real failures of each kind
 * are rendered here: a child killed at a short budget, one exiting with a code and a line on stderr,
 * and on Windows the helper that asks PowerShell running out of time and being refused.
 */
export async function testAListingFailureSaysWhichFailureItWas(): Promise<void> {
  const run = runHidden;
  const failureOf = async (args: string[], timeout: number): Promise<unknown> => {
    try {
      await run(process.execPath, args, { timeout });
    } catch (error) {
      return error;
    }
    throw new Error(`the child should have failed: ${args.join(' ')}`);
  };
  const executable = basename(process.execPath);
  const killed = listingFailure(await failureOf(['-e', 'setTimeout(() => {}, 10000)'], 200));
  assert.match(
    killed,
    new RegExp(`^${executable.replace('.', '\\.')} was killed after the \\d+ms budget`),
    `a listing killed at its budget names what was asked and says so: ${killed}`,
  );
  const refused = listingFailure(
    await failureOf(['-e', 'console.error("the query was refused"); process.exit(3)'], 10_000),
  );
  assert.match(
    refused,
    /exited with 3, and stderr held: the query was refused$/,
    `one that failed says how: ${refused}`,
  );
  assert.doesNotMatch(refused, /killed/, `and is not called a timeout: ${refused}`);

  if (process.platform === 'win32') {
    const outOfTime = await askWindows('Start-Sleep -Seconds 5', 300).catch((error: unknown) => error);
    assert.equal(
      listingFailure(outOfTime),
      'PowerShell did not answer within 300ms',
      `a question that outlasts its budget says so: ${String(outOfTime)}`,
    );
    const turnedDown = await askWindows('throw "not this one"', 15_000).catch((error: unknown) => error);
    assert.equal(
      listingFailure(turnedDown),
      'PowerShell refused the question: not this one',
      `one PowerShell refuses says what it said: ${String(turnedDown)}`,
    );
    // And the helper answers after both, the timed-out one having been ended and replaced.
    assert.equal((await askWindows('"still here"', 15_000)).trim(), 'still here');

    // A budget is the question's own, counted from when it is sent. Behind a question that takes a
    // second and a half, one given a second is still answered, and the slow one is not taken down
    // by it: counted from when it was asked, the quick one ran out in the queue and ended the helper
    // with the slow one in it.
    const [slow, quick] = await Promise.allSettled([
      askWindows('Start-Sleep -Milliseconds 1500; "slow"', 15_000),
      askWindows('"quick"', 1_000),
    ]);
    assert.deepEqual(
      [slow, quick].map((one) => (one.status === 'fulfilled' ? one.value.trim() : String(one.reason))),
      ['slow', 'quick'],
      'each question has its budget from when it is sent',
    );
  }
}

/**
 * Refreshing UIDs makes the missing sidecar and writes no scene.
 *
 * The op must not load every scene and save it again. Outside the editor that round trip rebuilds the
 * header from what the engine could see, so `load_steps` went, and so did the scene's own `uid=`:
 * an op whose entire purpose is keeping UID references resolvable was deleting the UID that other
 * resources point at, in every scene in the project, on a call that named no scene at all. A project
 * with 47 scenes got a 31-file diff to revert. It also reported `scripts_resaved: 1` for a script
 * whose sidecar it had not made, because `ResourceSaver.save` on a script answers OK headlessly and
 * writes nothing, and the count was taken from the return rather than from the disk.
 *
 * Both halves are asserted together on purpose, and the scene is compared byte for byte rather than
 * by `load_steps` alone, because the uid line was the half nobody noticed. The made sidecar is the
 * positive that keeps the untouched scene meaningful: an op that had stopped running at all would
 * leave every scene alone just as well.
 */
export async function testRefreshingUidsMakesTheSidecarAndWritesNoScene(): Promise<void> {
  // The sentence for files the engine declined, rendered for each count, since the branch only
  // runs when an engine refuses a file and no fixture here has one it refuses.
  assert.match(uidsLeftNote(0), /^No scene was written: this reads the project and imports it/);
  assert.match(
    uidsLeftNote(1),
    /^One file still has no \.uid, named under stillWithoutUid, which is the engine declining to import it rather than this op skipping it\. No scene was written\.$/,
    uidsLeftNote(1),
  );
  assert.match(
    uidsLeftNote(3),
    /^3 files still have no \.uid, named under stillWithoutUid, which is the engine declining to import them rather than this op skipping them\. No scene was written\.$/,
    uidsLeftNote(3),
  );

  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('refresh_uids regression skipped (Godot not found)');
    return;
  }

  const project = mkdtempSync(join(tmpdir(), 'gdharness-uids-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Uids"\n',
    );
    writeFileSync(join(project, 'hero.gd'), 'extends Node2D\n\n\nfunc _ready() -> void:\n\tpass\n');
    // A header carrying both of the things the resave used to throw away.
    const scene =
      '[gd_scene load_steps=2 format=3 uid="uid://b3gdharnessuids"]\n\n' +
      '[ext_resource type="Script" path="res://hero.gd" id="1_hero"]\n\n' +
      '[node name="Main" type="Node2D"]\n' +
      'script = ExtResource("1_hero")\n';
    writeFileSync(join(project, 'main.tscn'), scene);

    // Nothing here has been imported, which is the state a script added since the last import is
    // in: the engine has never walked it, so nothing has minted its sidecar.
    mkdirSync(join(project, 'tests'), { recursive: true });
    writeFileSync(join(project, 'tests', 'late.gd'), 'extends Node\n\n\nfunc _ready() -> void:\n\tpass\n');
    const sidecar = join(project, 'tests', 'late.gd.uid');
    assert.equal(existsSync(sidecar), false, 'the fixture starts with the sidecar genuinely absent');

    const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
    try {
      await server.initialize('regression-test');
      const answered: unknown = parseTextContent(
        await server.request(
          'tools/call',
          { name: 'project_import', arguments: { projectPath: project, op: 'refresh_uids' } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );

      assert.deepEqual(
        asArray(get(answered, 'uidsCreated')),
        ['hero.gd', 'tests/late.gd'],
        `the sidecars the op made are the ones that were missing: ${JSON.stringify(answered)}`,
      );
      assert.ok(existsSync(sidecar), 'and it is on disk, which is where the caller will look for it');
      assert.deepEqual(asArray(get(answered, 'stillWithoutUid')), [], JSON.stringify(answered));
      assert.equal(get(answered, 'note'), uidsLeftNote(0), JSON.stringify(answered));

      assert.equal(
        readFileSync(join(project, 'main.tscn'), 'utf8'),
        scene,
        'no scene is rewritten, header and uid included',
      );
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
  }
}

export async function testOptionsWrittenAreSaidWhenTheirReimportFails(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('options-written regression skipped (Godot not found)');
    return;
  }
  await withAPlayingEditor(
    () => (tool) => (tool === 'reimport_files' ? { ok: false, error: 'the disk is full' } : { ok: true }),
    async ({ server, project }) => {
      writeFileSync(join(project, 'art.png'), solidPng(40, 160, 40));
      writeFileSync(
        join(project, 'art.png.import'),
        '[remap]\n\nimporter="texture"\n\n[params]\n\ncompress/mode=0\n',
      );
      const set = await server.request(
        'tools/call',
        {
          name: 'project_import',
          arguments: {
            projectPath: project,
            op: 'set_options',
            resourcePath: 'art.png',
            options: { 'compress/mode': 1 },
          },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const said = String(textOf(set));
      assert.equal(get(set, 'result', 'isError'), true, said);
      // The write happened whatever the reimport did, and the refusal alone read as the whole call
      // failing, so a caller would set the options again or take them as not kept.
      assert.match(
        said,
        /^compress\/mode was written to the import file, and the reimport that applies them failed, so the resource is still imported the old way[\s\S]*The editor answered reimport_files with an error: the disk is full/,
        said,
      );
      assert.match(
        readFileSync(join(project, 'art.png.import'), 'utf8'),
        /^compress\/mode=1$/m,
        'and it was written',
      );
    },
    { engine },
  );
}

/**
 * The setting each project_settings write names, handed to the editor whether or not the file
 * changed: every op that writes a setting, and none for an op without the argument it needs.
 */
export function testEachSettingsWriteNamesItsSetting(): void {
  assert.deepEqual(settingsNamedBy('set', { setting: 'threading/worker_pool/low_priority_thread_ratio' }), [
    'threading/worker_pool/low_priority_thread_ratio',
  ]);
  assert.deepEqual(settingsNamedBy('add_autoload', { name: 'Thing' }), ['autoload/Thing']);
  assert.deepEqual(settingsNamedBy('remove_autoload', { name: 'Thing' }), ['autoload/Thing']);
  assert.deepEqual(settingsNamedBy('set_main_scene', { scenePath: 'res://main.tscn' }), [
    'application/run/main_scene',
  ]);
  assert.deepEqual(settingsNamedBy('add_input_action', { actionName: 'jump' }), ['input/jump']);
  assert.deepEqual(settingsNamedBy('enable_plugin', { pluginName: 'x' }), ['editor_plugins/enabled']);
  assert.deepEqual(settingsNamedBy('disable_plugin', { pluginName: 'x' }), ['editor_plugins/enabled']);
  assert.deepEqual(settingsNamedBy('set', {}), [], 'no setting named, none handed over');
  assert.deepEqual(
    settingsNamedBy('add_audio_bus', { busName: 'Voices' }),
    [],
    'a bus is reloaded, not named',
  );
}

/**
 * A project_settings write under an open editor is handed to the editor to take from the file.
 *
 * Written to the file alone, the editor went on holding the old value, answered it when asked, and
 * would save it back over the new one, and the answer said nothing. What the editor is told is read
 * off the file either side of the write, so it is asked here with a write that changes a setting, a
 * write that changes nothing, a removal, a bus layout, and an editor that refuses. The fake editor
 * records what it was sent. The editor leg holds what a real one then answers.
 */
export async function testASettingsWriteIsTakenUpByTheEditor(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('settings adoption regression skipped (Godot not found)');
    return;
  }
  const sent: { tool: string; args: Record<string, unknown> }[] = [];
  const editor = { refuses: false, passOver: [] as string[], unsaved: false };
  await withAPlayingEditor(
    () => (tool, args) => answerAsAnEditorTakingSettings(tool, args, sent, editor),
    async ({ server, project }) => {
      const call = async (args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request(
            'tools/call',
            { name: 'project_settings', arguments: { projectPath: project, ...args } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
      const named = 'application/config/description';

      // The engine's first save of a project also writes the features it was saved with, which is a
      // change to the file like any other, so the setting is looked for among what was taken.
      const set = await call({ op: 'set', setting: named, value: 'first' });
      const adopted = asArray(get(set, 'editorAdopted') ?? []);
      assert.ok(adopted.includes(named), JSON.stringify(set));
      assert.deepEqual(sent.splice(0), [{ tool: 'adopt_project_settings', args: { settings: adopted } }]);

      // The file put back behind the editor, as a checkout does, and the value it already holds set
      // again: the write changes nothing in the file, and the editor, still holding the later value,
      // is told all the same, or its next save of the settings writes that value back.
      const holdingFirst = readFileSync(join(project, 'project.godot'), 'utf8');
      await call({ op: 'set', setting: named, value: 'second' });
      sent.splice(0);
      writeFileSync(join(project, 'project.godot'), holdingFirst);
      const same = await call({ op: 'set', setting: named, value: 'first' });
      assert.equal(
        readFileSync(join(project, 'project.godot'), 'utf8'),
        holdingFirst,
        'the file is unchanged',
      );
      assert.ok(asArray(get(same, 'editorAdopted') ?? []).includes(named), JSON.stringify(same));
      assert.deepEqual(
        sent.splice(0),
        [{ tool: 'adopt_project_settings', args: { settings: [named] } }],
        'the setting the write names is handed to the editor though the file did not change',
      );

      writeFileSync(join(project, 'thing.gd'), 'extends Node\n');
      const added = await call({ op: 'add_autoload', name: 'Thing', path: 'res://thing.gd' });
      assert.deepEqual(asArray(get(added, 'editorAdopted') ?? []), ['autoload/Thing'], JSON.stringify(added));
      assert.deepEqual([get(added, 'action'), get(added, 'old_path')], ['added', undefined]);
      // Added again under the same name, the entry is replaced as the editor's Add replaces it, and the
      // script that no longer loads is named.
      writeFileSync(join(project, 'other_thing.gd'), 'extends Node\n');
      const replaced = await call({ op: 'add_autoload', name: 'Thing', path: 'res://other_thing.gd' });
      assert.deepEqual(
        [get(replaced, 'action'), get(replaced, 'path'), get(replaced, 'old_path')],
        ['updated', 'res://other_thing.gd', 'res://thing.gd'],
        JSON.stringify(replaced),
      );
      // Only a scene or a script whose instances are nodes, as the editor's Autoload tab takes them:
      // a RefCounted one saved, and every start of the game failed to instantiate it.
      const refusal = async (path: string): Promise<string> =>
        textOf(
          await server.request(
            'tools/call',
            {
              name: 'project_settings',
              arguments: { projectPath: project, op: 'add_autoload', name: 'Model', path },
            },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        ) ?? '';
      writeFileSync(join(project, 'model.gd'), 'extends RefCounted\n');
      writeFileSync(join(project, 'notes.txt'), 'notes\n');
      const holding = readFileSync(join(project, 'project.godot'), 'utf8');
      assert.match(
        await refusal('res://model.gd'),
        /res:\/\/model\.gd extends RefCounted, which is not a Node, .*\. Nothing was written\./,
      );
      assert.match(
        await refusal('res://notes.txt'),
        /res:\/\/notes\.txt is a file Godot does not load, and an autoload is a scene or a script extending Node\. Nothing was written\./,
      );
      assert.equal(readFileSync(join(project, 'project.godot'), 'utf8'), holding, 'neither was written');
      // A node through another script is a node.
      writeFileSync(join(project, 'mover.gd'), 'extends "res://thing.gd"\n');
      const inherited = await call({ op: 'add_autoload', name: 'Mover', path: 'res://mover.gd' });
      assert.equal(get(inherited, 'action'), 'added', JSON.stringify(inherited));
      await call({ op: 'remove_autoload', name: 'Mover' });
      sent.splice(0);
      const removed = await call({ op: 'remove_autoload', name: 'Thing' });
      assert.deepEqual(
        asArray(get(removed, 'editorAdopted') ?? []),
        ['autoload/Thing'],
        `a setting the write took out is one the editor has to drop: ${JSON.stringify(removed)}`,
      );
      sent.splice(0);

      // The answer is what the editor says it took, which is not always what it was sent.
      editor.passOver = [named];
      const partly = await call({ op: 'set', setting: named, value: 'passed over' });
      assert.ok(!asArray(get(partly, 'editorAdopted') ?? []).includes(named), JSON.stringify(partly));
      assert.deepEqual(asArray(get(partly, 'editorPassedOver') ?? []), [named], JSON.stringify(partly));
      editor.passOver = [];
      sent.splice(0);

      const bus = await call({ op: 'add_audio_bus', busName: 'Voices' });
      assert.equal(get(bus, 'editorNote'), undefined, JSON.stringify(bus));
      assert.deepEqual(
        sent.splice(0).map((one) => one.tool),
        ['adopt_audio_bus_layout'],
        'a bus layout is reloaded rather than read as settings',
      );

      // A rename rewrites the scenes naming the bus, and the editor reads them again, or saves the
      // old bus back over them. One with unsaved edits is named instead. An imported .escn is
      // rewritten but never sent, since the editor closes one it is told to reload.
      writeFileSync(
        join(project, 'choir.tscn'),
        '[gd_scene format=3]\n\n[node name="Choir" type="AudioStreamPlayer"]\nbus = &"Voices"\n',
      );
      const imported =
        '[gd_scene format=3]\n\n[node name="Sung" type="AudioStreamPlayer"]\nbus = &"Voices"\n';
      writeFileSync(join(project, 'sung.escn'), imported);
      const renamed = await call({ op: 'rename_audio_bus', busName: 'Voices', newBusName: 'Choir' });
      assert.equal(
        readFileSync(join(project, 'sung.escn'), 'utf8'),
        imported.replace('&"Voices"', '&"Choir"'),
        'the .escn is rewritten',
      );
      assert.deepEqual(
        sent.splice(0),
        [
          { tool: 'adopt_audio_bus_layout', args: {} },
          { tool: 'files_moved', args: { moved: [], changed: ['res://choir.tscn'] } },
        ],
        JSON.stringify(renamed),
      );
      assert.deepEqual(
        get(renamed, 'editor'),
        { reloadedScenes: ['res://choir.tscn'] },
        JSON.stringify(renamed),
      );
      assert.equal(get(renamed, 'note'), undefined, JSON.stringify(renamed));
      editor.unsaved = true;
      const unsaved = await call({ op: 'rename_audio_bus', busName: 'Choir', newBusName: 'Chorus' });
      sent.splice(0);
      editor.unsaved = false;
      assert.deepEqual(
        get(unsaved, 'editor'),
        { reloadedScenes: [], unsavedScenes: ['res://choir.tscn'] },
        JSON.stringify(unsaved),
      );
      assert.equal(
        get(unsaved, 'note'),
        'res://choir.tscn is open in the editor with unsaved edits, so it was not read again from the file and still gives the old bus. Saving there writes it back.',
      );
      writeFileSync(
        join(project, 'hymn.tscn'),
        '[gd_scene format=3]\n\n[node name="Hymn" type="AudioStreamPlayer"]\nbus = &"Chorus"\n',
      );
      editor.unsaved = true;
      const both = await call({ op: 'rename_audio_bus', busName: 'Chorus', newBusName: 'Psalm' });
      sent.splice(0);
      editor.unsaved = false;
      assert.equal(
        get(both, 'note'),
        'res://choir.tscn, res://hymn.tscn are open in the editor with unsaved edits, so they were not read again from the file and still give the old bus. Saving there writes it back.',
        JSON.stringify(both),
      );
      const resent = await call({ op: 'set_audio_bus_send', busIndex: 1, sendTo: 'Master' });
      assert.deepEqual(
        sent.splice(0).map((one) => one.tool),
        ['adopt_audio_bus_layout'],
        `a send is a change to the layout too: ${JSON.stringify(resent)}`,
      );

      editor.refuses = true;
      const refused = await call({ op: 'set', setting: named, value: 'second' });
      assert.equal(get(refused, 'editorAdopted'), undefined, JSON.stringify(refused));
      assert.match(
        String(get(refused, 'editorNote')),
        /could not take the change \(.*Unknown tool: adopt_project_settings.*\).*still holds the old values.*editor_launch restart/,
        JSON.stringify(refused),
      );
      assert.equal(
        get(refused, 'saved'),
        true,
        `the file is written all the same: ${JSON.stringify(refused)}`,
      );
    },
    { engine },
  );
}

/** The fake editor's answer to one tool call of the settings case, recording the ones it is sent. */
function answerAsAnEditorTakingSettings(
  tool: string,
  args: Record<string, unknown>,
  sent: { tool: string; args: Record<string, unknown> }[],
  editor: { readonly refuses: boolean; readonly passOver: readonly string[]; readonly unsaved: boolean },
): Record<string, unknown> {
  if (tool === 'files_moved') {
    sent.push({ tool, args });
    const changed = asArray(args['changed'] ?? []).map(String);
    return editor.unsaved
      ? { ok: true, reloadedScenes: [], unsavedScenes: changed }
      : { ok: true, reloadedScenes: changed, unsavedScenes: [] };
  }
  if (tool.startsWith('adopt_')) {
    sent.push({ tool, args });
    if (editor.refuses) {
      return { ok: false, error: `Unknown tool: ${tool}` };
    }
  }
  // What the addon answers: each name it could place in a section, which is every name with one,
  // less any the case has it pass over.
  if (tool === 'adopt_project_settings') {
    return {
      ok: true,
      adopted: asArray(args['settings'] ?? []).filter(
        (name) => String(name).includes('/') && !editor.passOver.includes(String(name)),
      ),
    };
  }
  return { ok: true };
}
