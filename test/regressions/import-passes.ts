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
import type { EngineEnd } from '../../src/engine-end.js';
import type { EngineRun } from '../../src/engine-run.js';
import { GameLog } from '../../src/game-log.js';
import { judgeImport, librariesNotCopied, runImport } from '../../src/headless.js';
import { staleImports } from '../../src/import-freshness.js';
import { forceNextImport, importRecord } from '../../src/reimport.js';
import { importStartOf, suiteImport } from '../../src/suite-import.js';
import { anImportRun } from '../support/regression/import-runs.js';
import { writeImported } from '../support/regression/imported-files.js';
import { sweep } from '../support/sweep.js';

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

  passes.length = 0;
  const afterACrash = await runImport('godot', 'project', {
    engine: stand([anImportRun(measured, 139), anImportRun('')]),
  });
  assert.deepEqual([passes.length, afterACrash.ok, afterACrash.librariesRetried], [2, true, [library]]);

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
    const project = join(root, 'stale');
    mkdirSync(project, { recursive: true });
    writeImported(project, 'picture.png', 'one');
    writeFileSync(join(project, 'picture.png'), 'two');
    assert.deepEqual(
      (await staleImports(project)).map((one) => one.path),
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

    const stopped = await runImport('godot', project, {
      engine: () => Promise.resolve(anImportRun('ERROR: Blender path is invalid or not set\n')),
    });
    assert.ok(
      !stopped.ok && stopped.message.startsWith('the import pass stopped at a .blend file'),
      `the Blender stop is a failure: ${JSON.stringify(stopped)}`,
    );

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
