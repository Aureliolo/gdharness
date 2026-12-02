import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, join, resolve, sep } from 'node:path';
import { alive } from '../../src/alive.js';
import type { ToolResponse } from '../../src/answer-json.js';
import { docCacheCrash, editorCacheDirectory } from '../../src/doc-cache.js';
import type { EngineRun } from '../../src/engine-run.js';
import { runEngine } from '../../src/engine-run.js';
import { GameLog } from '../../src/game-log.js';
import { judgeImport, librariesNotCopied, runImport } from '../../src/headless.js';
import { importedIntoTheProject, staleImports } from '../../src/import-freshness.js';
import { HIDDEN_WINDOW_FPS } from '../../src/launch.js';
import { freeLibraryCopies } from '../../src/library-copies.js';
import { exportedBuild, resolveWithinProject } from '../../src/paths.js';
import { listingFailure } from '../../src/process-children.js';
import { forceNextImport, importRecord } from '../../src/reimport.js';
import { readRunRecord } from '../../src/run-record.js';
import { bakingRenderer, exportAnswer, exportPresetRefusal, writtenBeside } from '../../src/server/export.js';
import { scanWaitAnswer } from '../../src/server/import-scan.js';
import { uidsLeftNote } from '../../src/server/reimport.js';
import { settingsNamedBy } from '../../src/server/settings-write.js';
import type { ChildProcess } from '../../src/spawn.js';
import { runHidden, spawnHidden, spawnSyncHidden } from '../../src/spawn.js';
import type { EngineEnd } from '../../src/suite-judge.js';
import { importStartOf, suiteImport } from '../../src/suite-run.js';
import { askWindows } from '../../src/windows-ask.js';
import { containedEngine } from '../support/contained-engine.js';
import { crashingAfterTheRealEngine } from '../support/crashing-engine.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { contentOf, parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { solidPng } from '../support/png.js';
import { writeImported } from '../support/regression/imported-files.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

/**
 * A release export leaves gdharness out: the runtime's autoload entry, its loader and the addons,
 * none of which does anything in a release build, while a debug export keeps them all and
 * `project.godot` is left as it was. A pack only, which needs no template. The debug one checks that
 * a template is there without using it, so the fixture's data folder holds empty ones.
 */
export function testAReleaseExportLeavesGdharnessOut(): void {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('release export regression skipped (Godot not found)');
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-release-export-'));
  try {
    const project = join(root, 'game');
    const data = join(root, 'data');
    const version = spawnSyncHidden(godotPath, ['--version'], { encoding: 'utf8' }).stdout.trim();
    const templates = join(
      data,
      process.platform === 'win32'
        ? join('Godot', 'export_templates')
        : process.platform === 'darwin'
          ? join('Library', 'Application Support', 'Godot', 'export_templates')
          : join('godot', 'export_templates'),
      version.split('.').slice(0, 4).join('.'),
    );
    mkdirSync(templates, { recursive: true });
    for (const name of [
      'linux_debug.x86_64',
      'linux_release.x86_64',
      'linux_debug.arm64',
      'linux_release.arm64',
    ]) {
      writeFileSync(join(templates, name), '');
    }
    const env = {
      ...process.env,
      APPDATA: data,
      XDG_DATA_HOME: data,
      ...(process.platform === 'darwin' ? { HOME: data } : {}),
    };
    writeTree(project, {
      'project.godot':
        'config_version=5\n\n[application]\nconfig/name="ReleaseExport"\nrun/main_scene="res://tests/main.tscn"\n\n' +
        '[autoload]\n\nFirst="*res://first.gd"\nGdharnessRuntime="*res://gdharness/loader.gd"\nLast="*res://last.gd"\n\n' +
        '[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n\n' +
        '[gdharness]\n\nruntime/quiet_scenes_under=PackedStringArray("res://tests/")\n',
      'first.gd': 'extends Node\n',
      'last.gd': 'extends Node\n',
      'tests/main.gd': [
        'extends Node',
        '',
        '',
        'func _ready() -> void:',
        '\tvar found: Dictionary = {',
        '\t\t"node": get_node_or_null("/root/GdharnessRuntime") != null,',
        '\t\t"loader": ResourceLoader.exists("res://gdharness/loader.gd"),',
        '\t\t"runtime": ResourceLoader.exists("res://addons/gdharness_runtime/runtime_autoload.gd"),',
        '\t\t"editor": ResourceLoader.exists("res://addons/gdharness_editor/plugin.gd"),',
        '\t\t"tests": ResourceLoader.exists("res://addons/gdharness_tests/wait.gd"),',
        '\t\t"own": ResourceLoader.exists("res://first.gd"),',
        '\t\t"autoloads": [',
        '\t\t\tProjectSettings.has_setting("autoload/First"),',
        '\t\t\tProjectSettings.has_setting("autoload/GdharnessRuntime"),',
        '\t\t\tProjectSettings.has_setting("autoload/Last"),',
        '\t\t],',
        '\t}',
        '\tprint("found ", JSON.stringify(found))',
        '\tget_tree().quit()',
        '',
      ].join('\n'),
      'tests/main.tscn':
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://tests/main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      'export_presets.cfg':
        '[preset.0]\n\nname="Pack"\nplatform="Linux"\nrunnable=true\nexport_filter="all_resources"\n' +
        'include_filter=""\nexclude_filter=""\nexport_path=""\n\n[preset.0.options]\n\nbinary_format/architecture="x86_64"\n',
    });
    for (const addon of ['gdharness_editor', 'gdharness_runtime', 'gdharness_tests']) {
      cpSync(join('src', 'godot', 'addons', addon), join(project, 'addons', addon), { recursive: true });
    }
    mkdirSync(join(project, 'gdharness'));
    cpSync(join('src', 'godot', 'loader', 'loader.gd'), join(project, 'gdharness', 'loader.gd'));
    const settings = readFileSync(join(project, 'project.godot'), 'utf8');
    const engine = (args: string[]): string => {
      const ran = spawnSyncHidden(godotPath, ['--headless', ...args], {
        encoding: 'utf8',
        env,
        timeout: 180_000,
      });
      return `${ran.stdout}${ran.stderr}`;
    };
    engine(['--path', project, '--import']);
    const runs: Record<string, string> = {};
    const found = (kind: string, flag: string): unknown => {
      const pack = join(root, `${kind}.pck`);
      const said = engine(['--path', project, flag, 'Pack', pack]);
      assert.ok(existsSync(pack), `the ${kind} pack, exported: ${said}`);
      const ran = engine(['--main-pack', pack]);
      runs[kind] = ran;
      const line = /^found (\{.*\})$/m.exec(ran)?.[1];
      assert.ok(line !== undefined, `what the ${kind} pack holds, said: ${ran}`);
      return JSON.parse(line);
    };
    // The test helpers' addon shipped in every player's build, since only the other three were left
    // out.
    assert.deepEqual(
      found('release', '--export-pack'),
      {
        node: false,
        loader: false,
        runtime: false,
        editor: false,
        tests: false,
        own: true,
        autoloads: [true, false, true],
      },
      "a release pack without gdharness's entry, loader or addons, and with the game's own",
    );
    // The project's class list still names the test helpers' classes, which the pack does not hold.
    const released = runs['release'] ?? '';
    assert.doesNotMatch(released, /gdharness_tests|Gdh[A-Z]/, released);
    assert.deepEqual(
      found('debug', '--export-debug'),
      {
        node: true,
        loader: true,
        runtime: true,
        editor: true,
        tests: true,
        own: true,
        autoloads: [true, true, true],
      },
      'a debug pack with all of them',
    );
    assert.equal(
      readFileSync(join(project, 'project.godot'), 'utf8'),
      settings,
      'and project.godot as it was',
    );
  } finally {
    sweep(root);
  }
}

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

/**
 * A run imports what changed on disk since its last import before it starts, and names it.
 *
 * Issue #1166, from game-b: a picture redrawn by a script, then `project_test` and `editor_run
 * start`, and both ran on the old import while project_import status called it needs_reimport.
 * The check that decides whether to import reads files, so it is held to agree with status both
 * ways: nothing on a project just imported, which would otherwise cost every run an import pass,
 * and the same files and reasons once a picture is overwritten and another added. A rewrite byte
 * for byte is current, as the editor judges it. Then a boot check and a test run each import first,
 * and status reads every file current after.
 */
export async function testARunImportsWhatChangedFirst(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('import-first regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-import-first-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="ImportFirst"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    writeFileSync(join(project, 'picture.png'), solidPng(40, 160, 40));
    // Walked past by both: never imported, and never counted as behind.
    mkdirSync(join(project, 'ignored'));
    writeFileSync(join(project, 'ignored', '.gdignore'), '');
    writeFileSync(join(project, 'ignored', 'raw.png'), solidPng(1, 2, 3));
    mkdirSync(join(project, '.hidden'));
    writeFileSync(join(project, '.hidden', 'raw.png'), solidPng(1, 2, 3));
    // An import that fails: behind only once its source changes, since importing the same bytes
    // again fails again.
    writeFileSync(join(project, 'broken.png'), 'not an image');
    cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(project, 'test'));
    writeFileSync(
      join(project, 'test', 'picture_test.gd'),
      'extends GdUnitTestSuite\n\n\nfunc test_the_picture_loads() -> void:\n\tassert_object(load("res://picture.png")).is_not_null()\n',
    );
    await withStdioServer(async (_call, request) => {
      const answer = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
        const response = await request(
          'tools/call',
          { name, arguments: { projectPath: project, ...args } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const blocks = asArray(get(response, 'result', 'content')).map((block) => String(get(block, 'text')));
        assert.notEqual(get(response, 'result', 'isError'), true, `${name} refused: ${blocks.join('\n')}`);
        return JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
      };
      const behindByStatus = async (): Promise<{ path: string; reason: string }[]> =>
        asArray(get(await answer('project_import', { op: 'status' }), 'resources'))
          .filter((one) => get(one, 'status') === 'needs_reimport')
          .map((one) => ({ path: text(get(one, 'path')), reason: text(get(one, 'reason')) }))
          .toSorted((one, other) => one.path.localeCompare(other.path));

      const imported = await answer('project_import', { op: 'reimport' });
      assert.ok(asArray(get(imported, 'reimported')).includes('res://picture.png'), JSON.stringify(imported));
      assert.deepEqual(await behindByStatus(), [], 'status reads the imported project current');
      assert.deepEqual(staleImports(project), [], 'and so does the check, or every run would import');
      const current = await answer('editor_run', { op: 'check' });
      assert.equal(get(current, 'booted'), true, JSON.stringify(current));
      assert.deepEqual(
        [get(current, 'importedFirst'), get(current, 'importTookMs')],
        [undefined, undefined],
        `nothing was behind, and so nothing was timed: ${JSON.stringify(current)}`,
      );

      writeFileSync(join(project, 'picture.png'), solidPng(160, 40, 40));
      writeFileSync(join(project, 'added.png'), solidPng(40, 40, 160));
      const flagged = staleImports(project);
      assert.deepEqual(
        flagged,
        [
          { path: 'res://added.png', reason: 'it has not been imported' },
          { path: 'res://picture.png', reason: 'the source changed after it was imported' },
        ],
        JSON.stringify(flagged),
      );
      assert.deepEqual(
        await behindByStatus(),
        flagged,
        'the check and status name the same files, for the same reasons',
      );
      // An addon's own files are counted rather than named: a first run after gdUnit4 was copied in
      // named every one of its two hundred scripts.
      writeFileSync(join(project, 'addons', 'gdUnit4', 'probe_icon.png'), solidPng(40, 160, 40));
      writeFileSync(join(project, 'addons', 'gdUnit4', 'probe_extra.gd'), 'extends RefCounted\n');

      const checked = await answer('editor_run', { op: 'check' });
      assert.equal(get(checked, 'booted'), true, JSON.stringify(checked));
      assert.deepEqual(
        asArray(get(checked, 'importedFirst')).map(String).toSorted(),
        ['res://added.png', 'res://picture.png'],
        `the boot check imported both first: ${JSON.stringify(checked)}`,
      );
      assert.deepEqual(
        [
          get(checked, 'importedInAddons'),
          get(checked, 'uidsWrittenInAddons'),
          get(checked, 'uidsWrittenFirst'),
        ],
        [{ gdUnit4: 1 }, { gdUnit4: 1 }, undefined],
        `and counted the addon's picture and script by addon: ${JSON.stringify(checked)}`,
      );
      // An engine's import pass takes seconds, and a reading of none would say the time was not taken.
      assert.ok(
        Number(get(checked, 'importTookMs')) > 0,
        `and says how long the import took: ${JSON.stringify(checked)}`,
      );
      // The import retries the failed one too, as project_import reimport does, and says it stayed.
      assert.deepEqual(
        asArray(get(checked, 'notImportedFirst', 0, 'paths')),
        ['res://broken.png'],
        JSON.stringify(checked),
      );
      assert.match(
        text(get(checked, 'importNote')),
        /^The files under notImportedFirst are still on their previous import, so this run shows what they held before\./,
        JSON.stringify(checked),
      );
      assert.deepEqual(await behindByStatus(), [], 'and status reads them current after it');

      const same = readFileSync(join(project, 'picture.png'));
      writeFileSync(join(project, 'picture.png'), same);
      assert.deepEqual(staleImports(project), [], 'a rewrite byte for byte is current');

      // The failed one mended, alone, which is the change that lets its import succeed.
      writeFileSync(join(project, 'broken.png'), solidPng(160, 40, 160));
      const mended = await answer('editor_run', { op: 'check' });
      assert.deepEqual(
        asArray(get(mended, 'importedFirst')).map(String),
        ['res://broken.png'],
        `a failed import whose source was mended is imported first: ${JSON.stringify(mended)}`,
      );
      assert.equal(get(mended, 'notImportedFirst'), undefined, JSON.stringify(mended));

      // Translations, which the engine imports from a CSV as it does a picture, and alone: anything
      // else changed would start the import pass that takes the CSV in with it.
      writeFileSync(join(project, 'lines.csv'), 'keys,en\nHELLO,Hello\n');
      const translated = await answer('project_test', { path: 'res://test' });
      assert.deepEqual(
        asArray(get(translated, 'importedFirst')).map(String),
        ['res://lines.csv'],
        `a new CSV is imported first: ${JSON.stringify(translated)}`,
      );

      writeFileSync(join(project, 'picture.png'), solidPng(160, 160, 40));
      // A suite with no .uid yet, which the import gives it, as the editor's scan would.
      writeFileSync(
        join(project, 'test', 'second_test.gd'),
        'extends GdUnitTestSuite\n\n\nfunc test_true() -> void:\n\tassert_bool(true).is_true()\n',
      );
      const tested = await answer('project_test', { path: 'res://test' });
      assert.equal(get(tested, 'passed'), true, JSON.stringify(tested));
      assert.deepEqual(
        asArray(get(tested, 'importedFirst')).map(String),
        ['res://picture.png'],
        `the test run imported the picture first: ${JSON.stringify(tested)}`,
      );
      assert.deepEqual(
        asArray(get(tested, 'uidsWrittenFirst')).map(String),
        ['res://test/second_test.gd'],
        `and named the sidecar the import wrote: ${JSON.stringify(tested)}`,
      );
      assert.equal(get(tested, 'uidsMissing'), undefined, JSON.stringify(tested));
      assert.deepEqual(await behindByStatus(), [], 'and status reads it current after the test run');

      // Issue #1361: the sidecar changed and the source did not, first as setting an option does,
      // then as a tool writes one for the engine to import from, with no output named, in a
      // checkout without the editor's cache, where the record of the last import still matches.
      const sidecar = join(project, 'picture.png.import');
      const sidecarShapes = [
        {
          reason: 'its import file changed after it was imported, as setting an option does',
          rewrite: (): void => {
            writeFileSync(
              sidecar,
              readFileSync(sidecar, 'utf8').replace('mipmaps/generate=false', 'mipmaps/generate=true'),
            );
          },
        },
        {
          reason:
            'its import file names no imported output, as one written before the engine imports from it does',
          rewrite: (): void => {
            writeFileSync(
              sidecar,
              readFileSync(sidecar, 'utf8')
                .replace(/^path=.*\r?\n/m, '')
                .replace(/\[deps\][\s\S]*?(?=\r?\n\[|$)/, ''),
            );
            for (const name of readdirSync(join(project, '.godot', 'editor'))) {
              if (name.startsWith('filesystem_cache')) {
                rmSync(join(project, '.godot', 'editor', name));
              }
            }
          },
        },
      ];
      for (const { reason, rewrite } of sidecarShapes) {
        const before = readFileSync(sidecar, 'utf8');
        rewrite();
        assert.notEqual(readFileSync(sidecar, 'utf8'), before, `the rewrite changed the sidecar: ${reason}`);
        const behindNow = staleImports(project);
        assert.deepEqual(behindNow, [{ path: 'res://picture.png', reason }], JSON.stringify(behindNow));
        assert.deepEqual(await behindByStatus(), behindNow, 'status names it for the same reason');
        const ran = await answer('project_test', { path: 'res://test' });
        assert.equal(get(ran, 'passed'), true, `the suite loads the picture: ${JSON.stringify(ran)}`);
        assert.deepEqual(
          asArray(get(ran, 'importedFirst')).map(String),
          ['res://picture.png'],
          `the test run imported it first: ${JSON.stringify(ran)}`,
        );
        assert.match(
          readFileSync(sidecar, 'utf8'),
          /^path="res:\/\/\.godot\/imported\//m,
          'its sidecar names its output',
        );
        assert.deepEqual(staleImports(project), [], `and it reads current after: ${reason}`);
      }

      // Asked for directly, the reimport writes the same sidecars, and names them as the run does.
      writeFileSync(join(project, 'picture.png'), solidPng(40, 160, 160));
      writeFileSync(join(project, 'helper.gd'), 'extends Node\n');
      const reimported = await answer('project_import', { op: 'reimport' });
      assert.deepEqual(
        [asArray(get(reimported, 'reimported')).map(String), get(reimported, 'uidsWritten')],
        [['res://picture.png'], ['res://helper.gd']],
        `a reimport names the picture it imported and the sidecar it wrote: ${JSON.stringify(reimported)}`,
      );
      assert.ok(existsSync(join(project, 'helper.gd.uid')), 'and the sidecar is on disk');
    });
  } finally {
    sweep(project);
  }
}

/**
 * Each reason a source's import is behind it, read off the files with no engine: the output gone, a
 * sidecar written for another file or without a uid or an output, no hash of the source, a source
 * that changed, a sidecar changed since the editor read it, and a file never imported. What is
 * current, kept, skipped or a failed import on unchanged bytes is not behind. Names starting with a
 * dot, folders holding `.gdignore` and addons gdharness installed are not walked.
 */
export function testStaleImportsNameEachReason(): void {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-stale-reasons-'));
  try {
    writeImported(project, 'a_current.png', 'A');
    writeImported(project, 'b_no_output.png', 'B', { output: false });
    writeImported(project, 'c_other_source.png', 'C', { sourceFile: 'res://elsewhere.png' });
    writeImported(project, 'd_no_uid.png', 'D', { uid: false });
    writeImported(project, 'e_nothing_imported.png', 'E', { listed: false });
    writeImported(project, 'f_no_record.png', 'F', { record: false });
    writeImported(project, 'g_changed.png', 'G', { record: 'before' });
    writeImported(project, 'i_kept.png', 'I', { importer: 'keep', output: false, record: false });
    writeImported(project, 'j_skipped.png', 'J', { importer: 'skip', uid: false });
    writeImported(project, 'k_failed.png', 'K', { valid: false, uid: false, listed: false, output: false });
    writeImported(project, 'l_failed_then_changed.png', 'L', {
      valid: false,
      uid: false,
      listed: false,
      output: false,
      record: 'before',
    });
    writeFileSync(join(project, 'h_never.png'), 'H');
    writeFileSync(join(project, 'm_not_an_import.json'), '{}');
    mkdirSync(join(project, 'ignored'));
    writeFileSync(join(project, 'ignored', '.gdignore'), '');
    writeFileSync(join(project, 'ignored', 'raw.png'), 'R');
    mkdirSync(join(project, '.hidden'));
    writeFileSync(join(project, '.hidden', 'raw.png'), 'R');
    mkdirSync(join(project, 'addons', 'ours'), { recursive: true });
    writeFileSync(join(project, 'addons', 'ours', '.gdharness-version'), '1');
    writeFileSync(join(project, 'addons', 'ours', 'raw.png'), 'R');
    writeFileSync(join(project, 'orphan.png.import'), '[remap]\n');
    const changed = 'the source changed after it was imported';
    assert.deepEqual(staleImports(project), [
      { path: 'res://b_no_output.png', reason: 'its imported output is not on disk' },
      { path: 'res://c_other_source.png', reason: 'its import file was written for res://elsewhere.png' },
      { path: 'res://d_no_uid.png', reason: 'its import file has no uid, which the import writes' },
      {
        path: 'res://e_nothing_imported.png',
        reason:
          'its import file names no imported output, as one written before the engine imports from it does',
      },
      { path: 'res://f_no_record.png', reason: 'its import recorded no hash of its source' },
      { path: 'res://g_changed.png', reason: changed },
      { path: 'res://h_never.png', reason: 'it has not been imported' },
      { path: 'res://l_failed_then_changed.png', reason: changed },
    ]);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }

  // A sidecar changed after the editor read it, by the hash the editor's cache keeps of it.
  const edited = mkdtempSync(join(tmpdir(), 'gdharness-stale-sidecar-'));
  try {
    writeImported(edited, 'a.png', 'A');
    const sidecar = readFileSync(join(edited, 'a.png.import'), 'utf8');
    const cache = (md5: string): void => {
      mkdirSync(join(edited, '.godot', 'editor'), { recursive: true });
      writeFileSync(
        join(edited, '.godot', 'editor', 'filesystem_cache10'),
        `1\n::res://::0\na.png::Texture2D::uid://b1::0::0::0::0::x<>x<>x<>x<>x<>${md5}<>x::\n`,
      );
    };
    cache(createHash('md5').update(sidecar).digest('hex'));
    assert.deepEqual(staleImports(edited), [], 'a sidecar as the editor imported it');
    cache('0'.repeat(32));
    assert.deepEqual(staleImports(edited), [
      {
        path: 'res://a.png',
        reason: 'its import file changed after it was imported, as setting an option does',
      },
    ]);
  } finally {
    rmSync(edited, { recursive: true, force: true });
  }

  // What an import wrote into the project itself, apart from what it kept under .godot.
  const wrote = mkdtempSync(join(tmpdir(), 'gdharness-imported-into-'));
  try {
    writeFileSync(
      join(wrote, 'words.csv.import'),
      '[remap]\n\nimporter="csv_translation"\n\n[deps]\n\nsource_file="res://words.csv"\n' +
        'dest_files=["res://words.en.translation", "res://words.de.translation", "res://.godot/imported/x.md5"]\n',
    );
    writeFileSync(join(wrote, 'plain.png.import'), '[deps]\n\ndest_files=["res://.godot/imported/p.ctex"]\n');
    assert.deepEqual(
      importedIntoTheProject(wrote, ['res://words.csv', 'res://plain.png', 'res://never.png']),
      { 'res://words.csv': ['res://words.en.translation', 'res://words.de.translation'] },
      'a source that wrote nothing there, or has no sidecar, is left out',
    );
  } finally {
    rmSync(wrote, { recursive: true, force: true });
  }
}

/**
 * A source rewritten at the same size, with its modification time put back, is read again: the
 * hash kept for a file is kept by the change time too, which only a write moves. On a volume that
 * stamps whole seconds a second write inside the step leaves the modification time as it was.
 */
export async function testASourceRewrittenInTheSameClockStepIsSeen(): Promise<void> {
  const project = mkdtempSync(join(tmpdir(), 'gdharness-stale-clock-'));
  try {
    writeImported(project, 'a.bmp', 'AAAA');
    const file = join(project, 'a.bmp');
    const tick = new Date('2026-11-09T10:00:00Z');
    utimesSync(file, tick, tick);
    assert.deepEqual(staleImports(project), [], 'as imported');
    await delay(60);
    writeFileSync(file, 'BBBB');
    utimesSync(file, tick, tick);
    assert.equal(
      statSync(file).mtimeMs,
      tick.getTime(),
      'the fixture leaves the modification time as it was',
    );
    assert.deepEqual(
      staleImports(project),
      [{ path: 'res://a.bmp', reason: 'the source changed after it was imported' }],
      'the same size and the same time, other bytes',
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

/**
 * The walk finds what the engine's walk finds: a source whose sidecar the file system opens under
 * another spelling has one, and a folder behind a link is walked, a link back up the tree once.
 */
export function testStaleImportsWalkLinksAndSpellingsAsTheFileSystemDoes(): void {
  const root = mkdtempSync(join(tmpdir(), 'gdharness-stale-walk-'));
  try {
    const project = join(root, 'project');
    writeImported(project, 'Hero.png', 'PNG', { sidecarName: 'hero.png.import' });
    const opensAsOne = existsSync(join(project, 'Hero.png.import'));
    assert.deepEqual(
      staleImports(project),
      opensAsOne ? [] : [{ path: 'res://Hero.png', reason: 'it has not been imported' }],
      `a sidecar spelled in another case, which this file system ${opensAsOne ? 'opens as one file' : 'keeps apart'}`,
    );

    const outside = join(root, 'shared-art');
    mkdirSync(outside);
    writeFileSync(join(outside, 'new.png'), 'PNG2');
    writeFileSync(join(outside, 'kept.png'), 'PNG3');
    writeFileSync(
      join(outside, 'kept.png.import'),
      '[remap]\n\nimporter="keep"\n\n[deps]\n\nsource_file="res://art/kept.png"\n',
    );
    mkdirSync(join(project, 'plain'));
    writeFileSync(join(project, 'plain', 'new.png'), 'PNG2');
    symlinkSync(outside, join(project, 'art'), 'junction');
    symlinkSync(project, join(project, 'plain', 'back'), 'junction');
    const stale = staleImports(project).filter((one) => one.path !== 'res://Hero.png');
    assert.deepEqual(
      stale,
      [
        { path: 'res://art/new.png', reason: 'it has not been imported' },
        { path: 'res://plain/new.png', reason: 'it has not been imported' },
      ],
      'a folder behind a link is walked as a folder, and a link back up the tree is entered once',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/**
 * A project other than the server's own runs the engine its own harness config names, and the
 * answer names that engine.
 *
 * Issue #1425: a server configured for one checkout of a game ran `project_test` on a second
 * checkout pinned to an older engine, and its suites ran on the server's newer engine with nothing
 * naming it. Here the second project's config names a link to the same Godot under another name,
 * and its suite asserts the executable it runs in. A third names an empty file, which is no engine,
 * so a call on it is refused naming the config and the file, where one run on the server's engine
 * would succeed. The server's own project names that empty file too, and is still run on the
 * server's engine.
 */
export async function testAnotherCheckoutRunsTheEngineItsConfigNames(): Promise<void> {
  const godotPath = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (!godotPath || !gdunit || !existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
    }
    console.log('per-checkout engine regression skipped (Godot or gdUnit4 not found)');
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-checkout-engine-'));
  try {
    const project = (name: string, engine: string): string => {
      const path = join(root, name);
      mkdirSync(join(path, 'engine'), { recursive: true });
      writeFileSync(
        join(path, 'project.godot'),
        `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="${name}"\n`,
      );
      writeFileSync(
        join(path, '.mcp.json'),
        JSON.stringify({
          mcpServers: { gdharness: { command: 'npx', env: { GODOT_PATH: `engine/${engine}` } } },
        }),
      );
      return path;
    };
    const empty = `empty${extname(godotPath)}`;
    const own = project('own', empty);
    writeFileSync(join(own, 'engine', empty), '');
    const unstartable = project('unstartable', empty);
    writeFileSync(join(unstartable, 'engine', empty), '');
    const pinnedName = `pinned-${basename(godotPath)}`;
    const pinned = project('pinned', pinnedName);
    const pinnedEngine = join(pinned, 'engine', pinnedName);
    try {
      linkSync(godotPath, pinnedEngine);
    } catch {
      cpSync(godotPath, pinnedEngine);
    }
    cpSync(gdunit, join(pinned, 'addons', 'gdUnit4'), { recursive: true });
    mkdirSync(join(pinned, 'test'));
    writeFileSync(
      join(pinned, 'test', 'engine_test.gd'),
      `extends GdUnitTestSuite\n\n\nfunc test_the_pinned_engine_runs() -> void:\n\tassert_str(OS.get_executable_path().get_file()).is_equal("${pinnedName}")\n`,
    );

    await withStdioServer(
      async (_call, request) => {
        const answer = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
          const response = await request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS);
          const blocks = asArray(get(response, 'result', 'content')).map((block) =>
            String(get(block, 'text')),
          );
          assert.notEqual(get(response, 'result', 'isError'), true, `${name} refused: ${blocks.join('\n')}`);
          return JSON.parse(blocks.find((one) => one.trimStart().startsWith('{')) ?? '{}') as unknown;
        };

        const ownInfo = await answer('project_info', { projectPath: own, include: ['classes'] });
        assert.equal(
          get(ownInfo, 'classes', 'error'),
          undefined,
          `the own project ran: ${JSON.stringify(ownInfo)}`,
        );
        assert.equal(
          get(ownInfo, 'engineNote'),
          undefined,
          `on the server's engine: ${JSON.stringify(ownInfo)}`,
        );

        const refused = await request(
          'tools/call',
          { name: 'project_info', arguments: { projectPath: unstartable, include: ['classes'] } },
          ENGINE_CALL_TIMEOUT_MS,
        );
        const refusedText = asArray(get(refused, 'result', 'content'))
          .map((block) => String(get(block, 'text')))
          .join('\n');
        assert.equal(
          get(refused, 'result', 'isError'),
          true,
          `a record that is no engine is refused: ${refusedText}`,
        );
        assert.ok(
          refusedText.includes(
            `The harness config of ${unstartable} names ${join(unstartable, 'engine', empty)} under GODOT_PATH, which `,
          ),
          refusedText,
        );

        const tested = await answer('project_test', { projectPath: pinned, path: 'res://test' });
        assert.equal(
          get(tested, 'passed'),
          true,
          `the suite ran in the pinned engine: ${JSON.stringify(tested)}`,
        );
        assert.match(
          text(get(tested, 'engineNote')),
          /^This ran Godot 4\.\S+ at .+, which the harness config of .+ names, rather than this server's engine at .+\.$/,
          JSON.stringify(tested),
        );
        assert.ok(text(get(tested, 'engineNote')).includes(pinnedEngine), JSON.stringify(tested));
      },
      { GDHARNESS_PROJECT: own, GDHARNESS_BRIDGE_PORT: String(await reservePort()) },
    );
  } finally {
    sweep(root);
  }
}

/**
 * project_import uid answers the uid a resource holds and the file it was read from.
 *
 * One of each place the engine keeps one: a script's `.uid` sidecar, an imported image's `.import`
 * file, which the import pass writes, and a scene's own header. Each answer is compared with the
 * text of that file, so a uid read from somewhere else or made up fails.
 */
export async function testTheUidOfAResourceIsWhatItsFileHolds(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('uid regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-uid-'));
  const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Uid"\n',
    );
    writeFileSync(join(project, 'tool.gd'), 'extends Node\n');
    writeFileSync(join(project, 'tool.gd.uid'), 'uid://btoolsidecar\n');
    writeFileSync(join(project, 'icon.png'), solidPng(40, 160, 40));
    writeFileSync(
      join(project, 'level.tscn'),
      '[gd_scene format=3 uid="uid://blevelheader"]\n\n[node name="Level" type="Node"]\n',
    );
    await server.initialize('regression-test');
    const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
      parseTextContent(
        await server.request(
          'tools/call',
          { name, arguments: { projectPath: project, ...args } },
          ENGINE_CALL_TIMEOUT_MS,
        ),
      );
    const imported = await call('project_import', { op: 'reimport' });
    assert.deepEqual(asArray(get(imported, 'reimported')), ['res://icon.png'], JSON.stringify(imported));

    const script = await call('project_import', { op: 'uid', resourcePath: 'res://tool.gd' });
    assert.equal(get(script, 'uid'), 'uid://btoolsidecar', JSON.stringify(script));
    assert.equal(get(script, 'from'), 'res://tool.gd.uid', JSON.stringify(script));

    const sidecar = readFileSync(join(project, 'icon.png.import'), 'utf8');
    const fromImport = /^uid="(uid:\/\/[^"]+)"/m.exec(sidecar)?.[1];
    assert.ok(fromImport !== undefined, `the import should have written a uid: ${sidecar}`);
    const image = await call('project_import', { op: 'uid', resourcePath: 'icon.png' });
    assert.equal(get(image, 'uid'), fromImport, JSON.stringify(image));
    assert.equal(get(image, 'from'), 'res://icon.png.import', JSON.stringify(image));

    const scene = await call('project_import', { op: 'uid', resourcePath: 'res://level.tscn' });
    assert.equal(get(scene, 'uid'), 'uid://blevelheader', JSON.stringify(scene));
  } finally {
    await server.stop();
    sweep(project);
  }
}

/**
 * project_import reimport reimports, without an editor, through the engine's own import pass.
 *
 * It answered "requested" and did nothing, and set_options said reimport_triggered over a sidecar
 * it had only written. The pass reimports only what it judges stale, and it never tries a failed
 * import again, so each case here is one the pass would skip on its own: a failed import whose
 * source has since been fixed, and a current resource reimported with force, once with the editor's
 * filesystem cache and once without it, since the two reach the reimport by different checks.
 * The output's time is read before and after, because an answer built from a status read alone
 * would pass on a resource nothing touched.
 */
export async function testAReimportReimportsThroughTheEngine(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('reimport regression skipped (Godot not found)');
    return;
  }

  const project = mkdtempSync(join(tmpdir(), 'gdharness-reimport-'));
  try {
    writeFileSync(
      join(project, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="Reimport"\n',
    );
    writeFileSync(join(project, 'good.png'), solidPng(40, 160, 40));
    writeFileSync(join(project, 'broken.png'), 'not an image yet');

    const server = new ServerProcess({ env: { GODOT_PATH: godotPath } });
    try {
      await server.initialize('regression-test');
      const call = async (args: Record<string, unknown>): Promise<unknown> =>
        parseTextContent(
          await server.request(
            'tools/call',
            { name: 'project_import', arguments: { projectPath: project, ...args } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
      const outputOf = (resource: string): string => {
        const sidecar = readFileSync(join(project, `${resource}.import`), 'utf8');
        const path = /^path="res:\/\/([^"]+)"/m.exec(sidecar)?.[1];
        assert.ok(path !== undefined, `${resource} should name its output: ${sidecar}`);
        return join(project, path);
      };

      // Nothing imported yet: the pass imports what it has never seen, and says what failed.
      const first = await call({ op: 'reimport' });
      assert.equal(get(first, 'via'), 'engine', JSON.stringify(first));
      assert.deepEqual(asArray(get(first, 'reimported')), ['res://good.png'], JSON.stringify(first));
      assert.equal(
        get(first, 'notReimported', 0, 'status'),
        'failed',
        `the image that is not one should be reported failed: ${JSON.stringify(first)}`,
      );

      // Fixed, which the editor never retries on its own.
      writeFileSync(join(project, 'broken.png'), solidPng(160, 40, 40));
      const fixed = await call({ op: 'reimport' });
      assert.deepEqual(
        asArray(get(fixed, 'reimported')),
        ['res://broken.png'],
        `a failed import whose source was fixed should be reimported: ${JSON.stringify(fixed)}`,
      );
      assert.deepEqual(asArray(get(fixed, 'notReimported')), [], JSON.stringify(fixed));
      // Said empty rather than left out, so a project with none reads as looked at.
      assert.deepEqual(get(fixed, 'missingSource'), [], JSON.stringify(fixed));

      const nothing = await call({ op: 'reimport' });
      assert.deepEqual(asArray(get(nothing, 'reimported')), [], JSON.stringify(nothing));
      assert.match(String(get(nothing, 'note')), /Nothing needed reimporting/, JSON.stringify(nothing));
      assert.deepEqual(get(nothing, 'missingSource'), [], JSON.stringify(nothing));

      // A sidecar whose source is gone is named when nothing needs reimporting too, which was the
      // one answer that left it off.
      writeFileSync(join(project, 'gone.png.import'), '[remap]\n\nimporter="texture"\n');
      try {
        const orphaned = await call({ op: 'reimport' });
        assert.match(String(get(orphaned, 'note')), /Nothing needed reimporting/, JSON.stringify(orphaned));
        assert.deepEqual(
          get(orphaned, 'missingSource'),
          ['res://gone.png'],
          `a sourceless sidecar is named on a reimport with nothing to do: ${JSON.stringify(orphaned)}`,
        );
      } finally {
        rmSync(join(project, 'gone.png.import'), { force: true });
      }

      // Current, with and then without the cache.
      await assertAForcedReimportOfACurrentResourceRewritesItsOutput(project, call, outputOf('good.png'));

      // Two new files and one asked for: the engine's pass imports both, so the answer names the
      // other, which the next reimport of it answered as current with nothing to show what had.
      writeFileSync(join(project, 'hero.png'), solidPng(40, 40, 160));
      writeFileSync(join(project, 'villain.png'), solidPng(160, 160, 40));
      const one = await call({ op: 'reimport', resourcePath: 'hero.png' });
      assert.deepEqual(asArray(get(one, 'reimported')), ['res://hero.png'], JSON.stringify(one));
      assert.deepEqual(get(one, 'alsoImported'), ['res://villain.png'], JSON.stringify(one));
      const villain = await call({ op: 'status', resourcePath: 'villain.png' });
      assert.equal(get(villain, 'resources', 0, 'status'), 'up_to_date', JSON.stringify(villain));
      // With nothing else behind, nothing is named beside it.
      writeFileSync(join(project, 'lone.png'), solidPng(90, 90, 90));
      const alone = await call({ op: 'reimport', resourcePath: 'lone.png' });
      assert.deepEqual(asArray(get(alone, 'reimported')), ['res://lone.png'], JSON.stringify(alone));
      assert.equal(get(alone, 'alsoImported'), undefined, JSON.stringify(alone));
      // A texture's import goes under .godot, so nothing is named as written into the project.
      assert.equal(get(one, 'wroteInProject'), undefined, JSON.stringify(one));

      // A translation's import writes one file per language beside its CSV (probe 186), which
      // version control sees and the translations setting has to name.
      writeFileSync(join(project, 'strings.csv'), 'keys,en,de\nGREETING,Hello,Hallo\n');
      const translated = await call({ op: 'reimport', resourcePath: 'strings.csv' });
      assert.deepEqual(
        asArray(get(translated, 'reimported')),
        ['res://strings.csv'],
        JSON.stringify(translated),
      );
      assert.deepEqual(
        get(translated, 'wroteInProject'),
        { 'res://strings.csv': ['res://strings.en.translation', 'res://strings.de.translation'] },
        `the translations the import wrote are named: ${JSON.stringify(translated)}`,
      );
      for (const made of ['strings.en.translation', 'strings.de.translation']) {
        assert.ok(existsSync(join(project, made)), `and ${made} is there`);
      }

      // An option, applied by the reimport that follows it.
      const set = await call({
        op: 'set_options',
        resourcePath: 'good.png',
        options: { 'compress/mode': 1 },
      });
      assert.deepEqual(asArray(get(set, 'updated_options')), ['compress/mode'], JSON.stringify(set));
      assert.deepEqual(asArray(get(set, 'reimport', 'reimported')), ['res://good.png'], JSON.stringify(set));
      const kept = readFileSync(join(project, 'good.png.import'), 'utf8');
      assert.match(kept, /^compress\/mode=1$/m, `the import should keep the option it was given:\n${kept}`);
      const current = await call({ op: 'status', resourcePath: 'good.png' });
      assert.equal(get(current, 'resources', 0, 'status'), 'up_to_date', JSON.stringify(current));
      // The same value again changes nothing, and was answered as updated and reimported.
      const again = await call({
        op: 'set_options',
        resourcePath: 'good.png',
        options: { 'compress/mode': 1 },
      });
      assert.deepEqual(
        [get(again, 'updated_options'), get(again, 'unchanged_options'), get(again, 'reimport')],
        [[], ['compress/mode'], undefined],
        JSON.stringify(again),
      );
      assert.equal(
        get(again, 'note'),
        'Not reimported: every option given already held that value, so the import file was not written.',
      );
      assert.equal(readFileSync(join(project, 'good.png.import'), 'utf8'), kept);

      // A name the importer has no option for is said to be one, after the reimport that left it
      // out: a probe gave a texture `filter`, was told it was updated, and the texture filtered as
      // before. The option beside it that is real is said to have been applied, which it was.
      const unknownOption = await server.request(
        'tools/call',
        {
          name: 'project_import',
          arguments: {
            projectPath: project,
            op: 'set_options',
            resourcePath: 'good.png',
            options: { filter: 0, 'compress/mode': 0 },
          },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      const refusedText = textOf(unknownOption) ?? '';
      assert.equal(get(unknownOption, 'result', 'isError'), true, refusedText);
      assert.match(
        refusedText,
        /^filter is not an option of this resource's importer: the reimport left it out of the import file, so it changed nothing\. compress\/mode was applied\. Its options are: [^.]*compress\/mode[^.]*\./,
        refusedText,
      );
      const after = readFileSync(join(project, 'good.png.import'), 'utf8');
      assert.match(after, /^compress\/mode=0$/m, `the real option was applied:\n${after}`);
      assert.doesNotMatch(after, /^filter=/m, `and the import file holds no filter:\n${after}`);
      // With no reimport there is nothing to judge it by, and a probe's misspelt option was
      // answered as written like the real one beside it.
      const unjudged = await call({
        op: 'set_options',
        resourcePath: 'good.png',
        options: { filter: 0, 'compress/mode': 1 },
        reimport: false,
      });
      assert.equal(
        get(unjudged, 'note'),
        'Not reimported: the editor imports it with these options on its next scan, or project_import reimport does now. filter was not in the import file before, so only that reimport can tell whether the importer has it: one it lacks is dropped from the file then, and the reimport through set_options says which.',
        JSON.stringify(unjudged),
      );
      assert.deepEqual(
        get(unjudged, 'changed', 'compress/mode'),
        { was: 0, now: 1 },
        JSON.stringify(unjudged),
      );

      // importer is no option: written under params, it changed nothing and was called updated.
      // The importer argument switches it, as the Import dock's Import As does.
      const said = async (args: Record<string, unknown>): Promise<string> =>
        textOf(
          await server.request(
            'tools/call',
            { name: 'project_import', arguments: { projectPath: project, ...args } },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        ) ?? '';
      const sidecar = (): string => readFileSync(join(project, 'good.png.import'), 'utf8');
      const misplaced = await said({
        op: 'set_options',
        resourcePath: 'good.png',
        options: { importer: 'image' },
      });
      assert.match(
        misplaced,
        /importer is not an import option, and the import file's params hold only those\. importer switches the importer the file is imported with/,
        misplaced,
      );
      assert.doesNotMatch(sidecar(), /^importer="image"$/m, sidecar());
      const lacked = await said({ op: 'set_options', resourcePath: 'good.png', importer: 'nonsense' });
      assert.match(
        lacked,
        /^The engine has no importer nonsense for res:\/\/good\.png, so it imported the file with texture instead\. The import file was put back as it was, on texture, and imported again\./,
        lacked,
      );
      assert.match(sidecar(), /^importer="texture"$/m, sidecar());
      assert.match(
        sidecar(),
        /^compress\/mode=1$/m,
        `the options cleared for the switch came back:\n${sidecar()}`,
      );
      const switched = await call({ op: 'set_options', resourcePath: 'good.png', importer: 'image' });
      assert.deepEqual(get(switched, 'importer'), { was: 'texture', now: 'image' }, JSON.stringify(switched));
      assert.match(sidecar(), /^importer="image"\ntype="Image"$/m, sidecar());
      assert.doesNotMatch(
        sidecar(),
        /^compress\/mode=/m,
        `the texture's options went with it:\n${sidecar()}`,
      );
      // From another importer than the default, the refusal names both: the one the engine fell
      // back to and the one the file is back on.
      const fellBack = await said({ op: 'set_options', resourcePath: 'good.png', importer: 'nonsense' });
      assert.match(
        fellBack,
        /^The engine has no importer nonsense for res:\/\/good\.png, so it imported the file with texture instead\. The import file was put back as it was, on image, and imported again\./,
        fellBack,
      );
      assert.match(sidecar(), /^importer="image"$/m, sidecar());
      assert.equal(
        get(await call({ op: 'options', resourcePath: 'good.png' }), 'remap', 'importer'),
        'image',
      );
      writeFileSync(
        join(project, 'loads.gd'),
        'extends SceneTree\n\nfunc _init() -> void:\n\tprint(load("res://good.png").get_class())\n\tquit()\n',
      );
      const loaded = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://loads.gd'], {
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.match(loaded.stdout, /^Image$/m, `${loaded.stdout}\n${loaded.stderr}`);
      // The switch cleared the options, so the file held none to have been anything.
      const back = await call({
        op: 'set_options',
        resourcePath: 'good.png',
        importer: 'texture',
        options: { 'compress/mode': 1 },
      });
      assert.deepEqual(get(back, 'changed'), { 'compress/mode': { now: 1 } }, JSON.stringify(back));

      // A font's fallbacks hold fonts. Written as the path given, the import could not convert it,
      // printed an error and made a font with none, while the answer called the option updated.
      writeFileSync(join(project, 'glyphs.png'), solidPng(200, 200, 200));
      writeFileSync(join(project, 'plain.tres'), '[gd_resource type="SystemFont" format=3]\n\n[resource]\n');
      await call({ op: 'reimport', resourcePath: 'glyphs.png' });
      const glyphs = (): string => readFileSync(join(project, 'glyphs.png.import'), 'utf8');
      const unloaded = await said({
        op: 'set_options',
        resourcePath: 'glyphs.png',
        importer: 'font_data_image',
        options: { fallbacks: ['res://gone.tres'] },
      });
      assert.match(
        unloaded,
        /fallbacks names res:\/\/gone\.tres, which does not load as a resource/,
        unloaded,
      );
      for (const fallback of ['res://plain.tres', { _type: 'Resource', path: 'res://plain.tres' }]) {
        await call({
          op: 'set_options',
          resourcePath: 'glyphs.png',
          importer: 'font_data_image',
          options: { fallbacks: [fallback] },
        });
        assert.match(glyphs(), /^fallbacks=\[Resource\("res:\/\/plain\.tres"\)\]$/m, glyphs());
        await call({ op: 'set_options', resourcePath: 'glyphs.png', options: { fallbacks: [] } });
      }
      await call({
        op: 'set_options',
        resourcePath: 'glyphs.png',
        options: { fallbacks: ['res://plain.tres'] },
      });
      writeFileSync(
        join(project, 'falls.gd'),
        'extends SceneTree\n\nfunc _init() -> void:\n\tvar font: Font = load("res://glyphs.png")\n' +
          '\tprint(font.fallbacks[0].get_class())\n\tquit()\n',
      );
      const fell = spawnSyncHidden(godotPath, ['--headless', '--path', project, '-s', 'res://falls.gd'], {
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.match(fell.stdout, /^SystemFont$/m, `${fell.stdout}\n${fell.stderr}`);

      // A scene is loaded as it is and never imported. Asked for by name, it ran a pass and came
      // back as not reimported, which reads as its import failing.
      writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
      const scene = await server.request(
        'tools/call',
        {
          name: 'project_import',
          arguments: { projectPath: project, op: 'reimport', resourcePath: 'main.tscn' },
        },
        ENGINE_CALL_TIMEOUT_MS,
      );
      assert.match(
        textOf(scene) ?? '',
        /res:\/\/main\.tscn is not something the engine imports: the engine loads \.tscn files as they are/,
        String(textOf(scene)),
      );
    } finally {
      await server.stop();
    }
  } finally {
    sweep(project);
  }
}

/** A current resource reimported with force rewrites its output, with the filesystem cache there and then removed. */
async function assertAForcedReimportOfACurrentResourceRewritesItsOutput(
  project: string,
  call: (args: Record<string, unknown>) => Promise<unknown>,
  goodOutput: string,
): Promise<void> {
  for (const cached of [true, false]) {
    if (!cached) {
      const editorDir = join(project, '.godot', 'editor');
      const caches = readdirSync(editorDir).filter((name) => name.startsWith('filesystem_cache'));
      assert.ok(
        caches.length > 0,
        `the pass should have written the cache: ${readdirSync(editorDir).join(', ')}`,
      );
      for (const cache of caches) {
        rmSync(join(editorDir, cache));
      }
    }
    const past = new Date(Date.now() - 60_000);
    utimesSync(goodOutput, past, past);
    const forced = await call({ op: 'reimport', resourcePath: 'good.png', force: true });
    assert.deepEqual(
      asArray(get(forced, 'reimported')),
      ['res://good.png'],
      `a current resource reimported with force (cache ${cached}): ${JSON.stringify(forced)}`,
    );
    assert.equal(
      get(forced, 'missingSource'),
      undefined,
      `one resourcePath walks nothing else, so it says nothing of the rest: ${JSON.stringify(forced)}`,
    );
    assert.ok(
      statSync(goodOutput).mtimeMs > past.getTime() + 1000,
      `the import should have rewritten ${goodOutput} (cache ${cached})`,
    );
  }
}

export function testAnExportIsJudgedByTheFileItWrote(): void {
  const clean = (): EngineRun => {
    const log = new GameLog();
    log.finish();
    return { log, exitCode: 0, exitSignal: null, failure: null };
  };
  const asked = { preset: 'Linux', outputPath: 'builds/game.x86_64', debug: false };
  const said = (response: ToolResponse): unknown[] => [
    response.isError === true,
    String(response.content[0]?.text).split('\n')[0],
  ];

  assert.deepEqual(
    said(exportAnswer(clean(), asked, 1000, 1000)),
    [
      true,
      "Export with preset 'Linux' did not produce builds/game.x86_64. The builds/game.x86_64 there is from before this export, which did not write it.",
    ],
    'an untouched file from before is not this export',
  );
  assert.equal(get(parseTextContent({ result: exportAnswer(clean(), asked, 1000, 2000) }), 'exported'), true);
  assert.equal(get(parseTextContent({ result: exportAnswer(clean(), asked, null, 5) }), 'exported'), true);
  // Exported says the file was written, and only its size says whether a filter left it near empty.
  assert.deepEqual(
    [
      get(parseTextContent({ result: exportAnswer(clean(), asked, 1000, 2000, [], null, 4096) }), 'bytes'),
      get(parseTextContent({ result: exportAnswer(clean(), asked, 1000, 2000) }), 'bytes'),
    ],
    [4096, undefined],
  );
  assert.deepEqual(
    said(exportAnswer(clean(), asked, null, null)),
    [true, "Export with preset 'Linux' did not produce builds/game.x86_64."],
    'and with no file at all there is nothing from before to mention',
  );
  // A file this run did write is named as written, with what kept it from counting.
  const errored = (): EngineRun => {
    const log = new GameLog();
    log.append('stderr', 'ERROR: Sentry requires the minimum macOS version to be 12.0 or higher.\n');
    log.finish();
    return { log, exitCode: 0, exitSignal: null, failure: null };
  };
  assert.deepEqual(said(exportAnswer(errored(), asked, 1000, 2000)), [
    true,
    "Export with preset 'Linux' wrote builds/game.x86_64, but it is not counted as exported, as it printed 1 error, under entries.",
  ]);
  assert.deepEqual(said(exportAnswer({ ...errored(), exitCode: 3 }, asked, null, 5)), [
    true,
    "Export with preset 'Linux' wrote builds/game.x86_64, but it is not counted as exported, as the engine ended with exit code 3 and it printed 1 error, under entries.",
  ]);
  assert.deepEqual(
    said(
      exportAnswer(
        { ...clean(), exitCode: null, exitSignal: 'SIGTERM', failure: 'it ran past its five minutes' },
        asked,
        null,
        5,
      ),
    ),
    [
      true,
      "Export with preset 'Linux' wrote builds/game.x86_64, but it is not counted as exported, as the engine was ended by SIGTERM, because it ran past its five minutes.",
    ],
  );
  assert.deepEqual(said(exportAnswer({ ...clean(), exitCode: 1 }, asked, null, 5)), [
    true,
    "Export with preset 'Linux' wrote builds/game.x86_64, but it is not counted as exported, as the engine ended with exit code 1.",
  ]);

  // What else the export wrote beside the build: a pack new or rewritten, and not a file it left
  // alone or the build itself.
  const before = new Map([
    ['game.x86_64', 10],
    ['game.pck', 10],
    ['notes.txt', 10],
  ]);
  const after = new Map([
    ['game.x86_64', 20],
    ['game.pck', 20],
    ['notes.txt', 10],
    ['libgame.so', 20],
  ]);
  assert.deepEqual(writtenBeside(before, after, 'game.x86_64', 'builds'), [
    'builds/game.pck',
    'builds/libgame.so',
  ]);
  assert.deepEqual(writtenBeside(new Map(), new Map([['game.pck', 5]]), 'game.exe', '.'), ['game.pck']);
  assert.deepEqual(
    get(
      parseTextContent({ result: exportAnswer(clean(), asked, 1000, 2000, ['builds/game.pck']) }),
      'alsoWritten',
    ),
    ['builds/game.pck'],
  );
  assert.equal(
    get(parseTextContent({ result: exportAnswer(clean(), asked, 1000, 2000) }), 'alsoWritten'),
    undefined,
  );
}

/**
 * An export names its preset's absence before the engine is started.
 *
 * The engine refused a project with no export_presets.cfg by naming the file, never the preset, and
 * only after importing the project. A preset's options section can hold keys of its own, so a name
 * there must not be read as a preset's.
 */
export function testAnExportOfAMissingPresetIsRefusedFirst(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-presets-'));
  try {
    assert.match(
      exportPresetRefusal(project, 'Windows Desktop') ?? '',
      /^This project has no export_presets\.cfg, so it has no preset 'Windows Desktop' to export with\./,
    );
    writeFileSync(
      join(project, 'export_presets.cfg'),
      '[preset.0]\n\nname="Windows Desktop"\nplatform="Windows Desktop"\n\n[preset.0.options]\n\n' +
        'name="Not a preset"\n\n[preset.1]\n\nname="The \\"Quoted\\" build"\nplatform="Linux"\n',
    );
    assert.equal(exportPresetRefusal(project, 'Windows Desktop'), null);
    assert.equal(exportPresetRefusal(project, 'The "Quoted" build'), null);
    assert.equal(
      exportPresetRefusal(project, 'Not a preset'),
      `This project has no export preset named 'Not a preset'. Its presets are 'Windows Desktop', 'The "Quoted" build'.`,
    );
    writeFileSync(join(project, 'export_presets.cfg'), '');
    assert.match(exportPresetRefusal(project, 'Linux') ?? '', /^export_presets\.cfg names no preset/);
  } finally {
    sweep(project);
  }
}

/**
 * A preset that bakes its shaders is exported by an editor drawing with its platform's renderer,
 * since a headless editor bakes none and says nothing. A game's export stalled 219 s at its first
 * start compiling them. The renderer is the preset's platform's, by the project's overrides and the
 * engine's own defaults for mobile and web, and Compatibility bakes nothing.
 */
export async function testABakingPresetIsExportedDrawn(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-baking-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-baking-rt-'));
  const presets = (entries: readonly (readonly [string, string, boolean])[]): string =>
    entries
      .map(
        ([name, platform, bakes], index) =>
          `[preset.${String(index)}]\n\nname="${name}"\nplatform="${platform}"\n\n` +
          `[preset.${String(index)}.options]\n\nshader_baker/enabled=${String(bakes)}\n`,
      )
      .join('\n');
  const godot = (rendering: string): void => {
    writeFileSync(
      join(project, 'project.godot'),
      `config_version=5\n\n[application]\n\nconfig/name="Baking"\n${rendering === '' ? '' : `\n[rendering]\n\n${rendering}\n`}`,
    );
  };
  writeFileSync(
    join(project, 'export_presets.cfg'),
    presets([
      ['Win', 'Windows Desktop', true],
      ['Plain', 'Windows Desktop', false],
      ['Phone', 'Android', true],
      ['Site', 'Web', true],
      ['Mac', 'macOS', true],
    ]),
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: join(tmpdir(), 'gdharness-no-such-godot'),
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  try {
    const renderers = (): (string | null)[] =>
      ['Win', 'Plain', 'Phone', 'Site', 'Mac'].map((preset) => bakingRenderer(project, preset));
    godot('');
    assert.deepEqual(renderers(), ['forward_plus', null, 'mobile', null, 'forward_plus'], 'the defaults');
    godot(
      'renderer/rendering_method="gl_compatibility"\nrenderer/rendering_method.mobile="gl_compatibility"',
    );
    assert.deepEqual(renderers(), [null, null, null, null, null], 'Compatibility everywhere bakes nothing');
    godot('renderer/rendering_method="gl_compatibility"\nrenderer/rendering_method.windows="mobile"');
    assert.deepEqual(
      renderers(),
      ['mobile', null, 'mobile', null, null],
      'the most particular override wins',
    );

    // Only Windows has a desktop out of sight to draw on, so elsewhere the export needs showWindow.
    // Without it the export is refused before any engine starts, and the refusal names it.
    if (process.platform !== 'win32') {
      await server.initialize('baking');
      const exported = async (more: Record<string, unknown>): Promise<string> =>
        textOf(
          await server.request(
            'tools/call',
            {
              name: 'project_export',
              arguments: {
                projectPath: project,
                op: 'run',
                preset: 'Win',
                outputPath: 'build/game.exe',
                ...more,
              },
            },
            60_000,
          ),
        ) ?? '';
      const refused = await exported({});
      assert.match(
        refused,
        /^Win bakes its shaders \(shader_baker\/enabled\), which needs an editor drawing with mobile rather than a headless one\. On this system that editor shows its window while it exports\. Give showWindow true to allow the window\./,
        refused,
      );
      // Allowed, the export goes on to look for its engine, which this server has none of.
      const allowed = await exported({ showWindow: true });
      assert.match(allowed, /^GODOT_PATH is set to .*gdharness-no-such-godot/, allowed);
    }
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * A self-contained engine's export templates are looked for beside it, and judged per platform.
 *
 * Run here as well as in the engine fixtures because the engine legs run those on Linux and Windows
 * only, and macOS is where the marker is looked for in a second place: beside the read-only bundle.
 */
export async function testASelfContainedEngineKeepsItsTemplates(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('self-contained templates regression skipped (Godot not found)');
    return;
  }
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-contained-'));
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-contained-project-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-contained-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Contained"\n',
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: containedEngine(godotPath, home),
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (args: Record<string, unknown>): Promise<unknown> =>
    parseTextContent(
      await server.request(
        'tools/call',
        { name: 'project_export', arguments: { projectPath: project, ...args } },
        ENGINE_CALL_TIMEOUT_MS,
      ),
    );
  try {
    await server.initialize('contained');
    const added = await call({ op: 'add_preset', preset: 'Penguin', platform: 'Linux' });
    const templates = text(get(added, 'templates'));
    assert.ok(
      resolve(templates).startsWith(resolve(home, 'editor_data', 'export_templates')),
      `the templates are looked for beside the engine: ${JSON.stringify(added)}`,
    );
    assert.equal(get(added, 'templates_installed'), false, JSON.stringify(added));

    mkdirSync(templates, { recursive: true });
    writeFileSync(join(templates, 'windows_release_x86_64.exe'), '');
    const windowsOnly = await call({ op: 'list' });
    assert.deepEqual(
      [get(windowsOnly, 'templates'), get(windowsOnly, 'presets', 0, 'templates_installed')],
      [templates, false],
      `the Windows templates are not the Linux ones: ${JSON.stringify(windowsOnly)}`,
    );
    writeFileSync(join(templates, 'linux_release.x86_64'), '');
    const both = await call({ op: 'list' });
    assert.equal(get(both, 'presets', 0, 'templates_installed'), true, JSON.stringify(both));
  } finally {
    await server.stop();
    sweep(project, runtimeDir, home);
  }
}

/**
 * A preset add_preset writes is one the engine's exporter takes, and the answer's word on export
 * templates is the one the export bears out.
 *
 * No tool wrote a preset, so a project without export_presets.cfg could not be exported at all, and
 * every refusal sent the caller to the editor's Export dialog. Linux on every host, because the
 * engine exports for any platform it has templates of and a Linux build needs no signing.
 */
export async function testAnAddedPresetExports(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('added preset regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-add-preset-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-add-preset-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Preset"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'project_export', arguments: { projectPath: project, ...args } },
      300_000,
    );
  try {
    await server.initialize('add-preset');
    const before =
      textOf(await call({ op: 'run', preset: 'Penguin', outputPath: 'build/game.x86_64' })) ?? '';
    assert.match(before, /project_export add_preset writes one/, before);

    const added = parseTextContent(
      await call({
        op: 'add_preset',
        preset: 'Penguin',
        platform: 'Linux',
        outputPath: 'res://build/game.x86_64',
      }),
    );
    assert.deepEqual(
      [
        get(added, 'preset'),
        get(added, 'platform'),
        get(added, 'runnable'),
        get(added, 'export_path'),
        get(added, 'editorNote'),
      ],
      ['Penguin', 'Linux', true, 'build/game.x86_64', undefined],
      `no editor is open, so none is warned about: ${JSON.stringify(added)}`,
    );
    const outside =
      textOf(await call({ op: 'add_preset', preset: 'Out', platform: 'Linux', outputPath: '../out.bin' })) ??
      '';
    assert.match(outside, /resolves outside the project directory/, outside);
    assert.match(
      outside,
      /Give outputPath inside the project, relative to it, such as "build\/game\.exe"/,
      outside,
    );
    const listed = parseTextContent(await call({ op: 'list' }));
    assert.deepEqual(
      asArray(get(listed, 'presets'), 'presets').map((preset) => get(preset, 'name')),
      ['Penguin'],
      `the refused preset was not written: ${JSON.stringify(listed)}`,
    );

    const exported = await call({ op: 'run', preset: 'Penguin', outputPath: 'build/game.x86_64' });
    const blocks = contentOf(exported) ?? [];
    const verdict = blocks
      .map((block) => {
        try {
          return JSON.parse(block.text ?? '') as unknown;
        } catch {
          return undefined;
        }
      })
      .find((parsed) => get(parsed, 'exported') !== undefined);
    const shown = JSON.stringify(exported);
    if (get(added, 'templates_installed') === true) {
      assert.equal(
        get(verdict, 'exported'),
        true,
        `templates are installed, so the export is made: ${shown}`,
      );
      assert.ok(existsSync(join(project, 'build', 'game.x86_64')), shown);
      // The pack the build cannot start without, written beside it, is named with it.
      assert.ok(existsSync(join(project, 'build', 'game.pck')), shown);
      assert.deepEqual(get(verdict, 'alsoWritten'), ['build/game.pck'], shown);
      const again = await call({ op: 'run', preset: 'Penguin', outputPath: 'build/game.x86_64' });
      assert.deepEqual(
        get(parseTextContent(again), 'alsoWritten'),
        ['build/game.pck'],
        `a second export rewrites the pack and says so: ${JSON.stringify(again)}`,
      );
    } else {
      assert.equal(get(verdict, 'exported'), false, shown);
      assert.match(
        shown,
        /No export template found at the expected path:[^\]]*linux_release\.x86_64/,
        `with no templates, the export fails for want of them, and says which: ${shown}`,
      );
      assert.match(
        text(get(added, 'templates_note')),
        /No Linux export templates for this engine are at /,
        shown,
      );
    }
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * A presets file saved before the editor named each platform's runnable preset in a section of its
 * own marks it with a key in the preset, which the editor still reads. Read from the section alone,
 * such a platform had nothing to run: a preset added for it took the place of the one it ran, and
 * removing that one passed the mark to nobody. Found by a probe on a game whose file is of that age.
 */
export async function testAnOldPresetFileKeepsThePresetItRuns(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('old preset file regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-old-presets-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-old-presets-rt-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\n\nconfig/name="Old"\n');
  const preset = (index: number, name: string, runnable: boolean): string =>
    `[preset.${String(index)}]\n\nname="${name}"\nplatform="Linux"\nrunnable=${String(runnable)}\n` +
    `dedicated_server=false\ncustom_features=""\nexport_filter="all_resources"\ninclude_filter=""\n` +
    `exclude_filter=""\nexport_path=""\n\n[preset.${String(index)}.options]\n\n`;
  writeFileSync(join(project, 'export_presets.cfg'), preset(0, 'Old', true) + preset(1, 'Spare', false));
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (args: Record<string, unknown>): Promise<unknown> =>
    parseTextContent(
      await server.request(
        'tools/call',
        { name: 'project_export', arguments: { projectPath: project, ...args } },
        300_000,
      ),
    );
  const file = (): string => readFileSync(join(project, 'export_presets.cfg'), 'utf8');
  const runs = async (): Promise<unknown[]> =>
    asArray(get(await call({ op: 'list' }), 'presets')).map((one) => [
      get(one, 'name'),
      get(one, 'runnable'),
    ]);
  try {
    await server.initialize('old-presets');
    const added = await call({ op: 'add_preset', preset: 'New', platform: 'Linux' });
    assert.equal(get(added, 'runnable'), false, `Linux already runs Old: ${JSON.stringify(added)}`);
    assert.doesNotMatch(file(), /Linux="New"/, file());
    assert.deepEqual(
      await runs(),
      [
        ['Old', true],
        ['Spare', false],
        ['New', false],
      ],
      file(),
    );

    const removed = await call({ op: 'remove_preset', preset: 'Old' });
    assert.deepEqual(
      [get(removed, 'runnableNow'), get(removed, 'presets')],
      ['Spare', ['Spare', 'New']],
      `the next preset of the platform becomes the one it runs: ${JSON.stringify(removed)}`,
    );
    assert.match(file(), /\[runnable_presets\]\s*\n\s*Linux="Spare"/, file());
    assert.deepEqual(
      await runs(),
      [
        ['Spare', true],
        ['New', false],
      ],
      file(),
    );
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * project_export set_preset, remove_preset and run with pack.
 *
 * Found by probe 150: nothing could set a preset's export path, its filters or its platform's
 * options, nothing could take a preset out, and there was no export of the resources alone. The
 * option names are the exporter's own, read from an editor-mode engine on an empty project, so a
 * misspelt or foreign one is refused rather than written into a file the exporter ignores it in.
 *
 * Probe 151 of those ops found a value already held answered as changed, a missing icon written
 * without a word (the Windows export then fails on an invalid icon path), and a new preset written
 * with two of its options. An exporter lists an option only while the others show it, so the list
 * is read with the preset's own options and the asked ones applied. A secret such as a signing
 * password goes where the editor keeps it, numbered with the preset, and never into an answer.
 */
export async function testAPresetIsSetRemovedAndPacked(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('preset options regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-set-preset-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-set-preset-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Presets"\nrun/main_scene="res://main.tscn"\n',
  );
  writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
  writeFileSync(join(project, 'notes.txt'), 'kept out\n');
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'project_export', arguments: { projectPath: project, ...args } },
      300_000,
    );
  const set = async (args: Record<string, unknown>): Promise<unknown> =>
    parseTextContent(await call({ op: 'set_preset', ...args }));
  const refused = async (args: Record<string, unknown>): Promise<string> => textOf(await call(args)) ?? '';
  const file = (): string => readFileSync(join(project, 'export_presets.cfg'), 'utf8');
  const credentials = (): string => readFileSync(join(project, '.godot', 'export_credentials.cfg'), 'utf8');
  try {
    await server.initialize('set-preset');
    for (const [preset, platform] of [
      ['Penguin', 'Linux'],
      ['Tux', 'Linux'],
      ['Win', 'Windows Desktop'],
      ['Droid', 'Android'],
    ]) {
      await call({ op: 'add_preset', preset, platform });
    }
    assert.match(
      file(),
      /\[preset\.0\.options\][^[]*binary_format\/architecture="x86_64"[^[]*custom_template\/debug=""/,
      `a new preset holds every option it shows at its default, as the editor writes one: ${file()}`,
    );
    // A new Android preset shows its keystore, whose secrets the editor never writes into this file.
    assert.match(file(), /\[preset\.3\.options\][^[]*gradle_build\/use_gradle_build=false/, file());
    assert.doesNotMatch(file(), /keystore\/release_password/, file());

    const options = await set({
      preset: 'Penguin',
      outputPath: 'res://build/p.x86_64',
      options: { 'binary_format/embed_pck': true, 'binary_format/architecture': 'arm64' },
    });
    assert.deepEqual(
      get(options, 'changed'),
      {
        export_path: { before: '', now: 'build/p.x86_64' },
        'binary_format/embed_pck': { before: false, now: true },
        'binary_format/architecture': { before: 'x86_64', now: 'arm64' },
      },
      `each change is answered with what it held before, the defaults among them: ${JSON.stringify(options)}`,
    );
    assert.equal(get(options, 'saved'), true, `a write says it saved: ${JSON.stringify(options)}`);
    assert.match(file(), /\[preset\.0\.options\][^[]*binary_format\/embed_pck=true/, file());
    assert.match(file(), /\[preset\.0\.options\][^[]*binary_format\/architecture="arm64"/, file());

    const wrapper = await set({ preset: 'Win', options: { 'debug/export_console_wrapper': 'No' } });
    assert.deepEqual(
      get(wrapper, 'changed', 'debug/export_console_wrapper'),
      { before: 1, now: 0 },
      `an enum is given by the name the dialog shows and written as its number: ${JSON.stringify(wrapper)}`,
    );

    const hidden = await refused({
      op: 'set_preset',
      preset: 'Win',
      options: { 'codesign/identity': 'ABC' },
    });
    assert.ok(
      hidden.startsWith(
        'A Windows Desktop preset lists codesign/identity only while codesign/enable is true, as the Export dialog shows it, and this one would not: give codesign/enable true in the same call, or set it first.',
      ),
      `an option hidden while what shows it is off is refused naming what shows it: ${hidden}`,
    );
    const signed = await set({
      preset: 'Win',
      options: {
        'codesign/enable': true,
        'codesign/identity': 'ABC',
        'codesign/password': 'pw-kept-out',
        'application/icon': 'res://nope.ico',
      },
    });
    assert.deepEqual(
      [
        get(signed, 'changed', 'codesign/identity'),
        get(signed, 'changed', 'codesign/password'),
        get(signed, 'missing_files'),
      ],
      [{ secret: true }, { secret: true }, ['res://nope.ico']],
      `an option codesign/enable shows is taken beside it, a secret's value is not answered, and a missing file is named: ${JSON.stringify(signed)}`,
    );
    assert.ok(!JSON.stringify(signed).includes('pw-kept-out'), JSON.stringify(signed));
    const secretNote = get(signed, 'secretNote');
    assert.match(
      typeof secretNote === 'string' ? secretNote : '',
      /^codesign\/identity and codesign\/password are secret, so they are written to res:\/\/\.godot\/export_credentials\.cfg,/,
      JSON.stringify(signed),
    );
    assert.ok(!file().includes('pw-kept-out'), `the secret stays out of export_presets.cfg: ${file()}`);
    assert.match(credentials(), /\[preset\.2\.options\][^[]*codesign\/password="pw-kept-out"/, credentials());
    const shown = await set({ preset: 'Win', options: { 'codesign/timestamp_server_url': 'http://t.test' } });
    assert.equal(
      get(shown, 'changed', 'codesign/timestamp_server_url', 'now'),
      'http://t.test',
      `an option shown by what the preset already holds is taken alone: ${JSON.stringify(shown)}`,
    );
    const signing = file();
    const turnedOff = await refused({
      op: 'set_preset',
      preset: 'Win',
      options: { 'codesign/enable': false, 'codesign/identity': 'XYZ' },
    });
    assert.ok(
      turnedOff.startsWith(
        'A Windows Desktop preset lists codesign/identity only while codesign/enable is true',
      ),
      `a call that hides an option it also sets is refused naming what shows it: ${turnedOff}`,
    );
    assert.equal(file(), signing, 'and nothing is written');

    const warned = async (preset: string): Promise<unknown[]> => {
      const validated = parseTextContent(
        await server.request(
          'tools/call',
          { name: 'project_info', arguments: { projectPath: project, include: ['validation'], preset } },
          300_000,
        ),
      );
      return asArray(get(validated, 'validation', 'warnings'))
        .filter((warning) => get(warning, 'check') === 'export_preset_files')
        .map((warning) => get(warning, 'message'));
    };
    assert.deepEqual(await warned('Win'), [
      'The preset Win names files that are not there: application/icon: res://nope.ico',
    ]);
    const keyed = await set({
      preset: 'Droid',
      options: { 'keystore/release': 'res://keys/none.keystore', 'keystore/release_password': 'droid-pw' },
    });
    assert.deepEqual(
      [get(keyed, 'secretsNamingNoFile'), get(keyed, 'missing_files')],
      [['keystore/release'], undefined],
      `a secret naming no file is named by its option: ${JSON.stringify(keyed)}`,
    );
    assert.ok(
      !JSON.stringify(keyed).includes('none.keystore'),
      `and its path is not answered: ${JSON.stringify(keyed)}`,
    );
    assert.deepEqual(await warned('Droid'), [
      'The preset Droid names files that are not there: keystore/release (a secret, so its path is left out)',
    ]);

    const written = file();
    for (const [args, expected] of [
      [
        { preset: 'Penguin', options: { 'binary_format/embed_pk': true } },
        'A Linux preset has no option binary_format/embed_pk. The nearest it has are binary_format/embed_pck',
      ],
      [
        { preset: 'Penguin', options: { 'application/icon': 'res://icon.svg' } },
        'A Linux preset has no option application/icon',
      ],
      [
        { preset: 'Penguin', options: { 'binary_format/architecture': 'mips' } },
        'binary_format/architecture is one of x86_64, x86_32, arm64',
      ],
      [
        { preset: 'Penguin', options: { 'binary_format/embed_pck': 'yes' } },
        'binary_format/embed_pck is true or false, not "yes".',
      ],
      [
        { preset: 'Penguin', options: { 'binary_format/embed_pck': 1.5 } },
        'binary_format/embed_pck is true or false, not 1.5.',
      ],
      [
        { preset: 'Penguin', exportFilter: 'scenes', files: ['res://notes.txt'] },
        'export_filter scenes lists scenes, and res://notes.txt is not one',
      ],
      [
        { preset: 'Penguin', exportFilter: 'resources', files: ['res://gone.tres'] },
        'res://gone.tres is not in the project',
      ],
      [
        { preset: 'Penguin', files: ['res://main.tscn'] },
        'this one exports all_resources: give exportFilter too',
      ],
      [{ preset: 'Penguin', exportFilter: 'scenes' }, 'it lists none: give them in files'],
      [{ preset: 'Pengin', excludeFilter: '*.txt' }, 'There is no export preset Pengin. The nearest it has'],
    ] as const) {
      const said = await refused({ op: 'set_preset', ...args });
      assert.ok(said.includes(expected), `${JSON.stringify(args)} is refused: ${said}`);
      assert.equal(file(), written, `and nothing was written for ${JSON.stringify(args)}`);
    }
    // A whole number is shown as it was sent, though it reaches the engine as a float.
    const one = await refused({
      op: 'set_preset',
      preset: 'Penguin',
      options: { 'binary_format/embed_pck': 1 },
    });
    assert.match(one, /binary_format\/embed_pck is true or false, not 1\.(?!\d)/, one);

    const filtered = await set({
      preset: 'Penguin',
      exportFilter: 'scenes',
      files: ['main.tscn', 'res://main.tscn'],
      excludeFilter: '*.txt',
    });
    assert.deepEqual(
      get(filtered, 'changed', 'export_files'),
      { before: null, now: ['res://main.tscn'] },
      JSON.stringify(filtered),
    );
    assert.match(file(), /export_filter="scenes"/, file());
    assert.match(file(), /export_files=PackedStringArray\("res:\/\/main\.tscn"\)/, file());
    assert.match(file(), /exclude_filter="\*\.txt"/, file());

    const template = `${project.replaceAll('\\', '/')}/no-such-template.zip`;
    const tux = await set({
      preset: 'Tux',
      options: { 'binary_format/embed_pck': true, 'custom_template/release': template },
    });
    assert.deepEqual(
      [get(tux, 'changed', 'custom_template/release', 'now'), get(tux, 'missing_files')],
      [template, [template]],
      `a custom template, listed only behind Advanced Options, is taken, and a missing one named: ${JSON.stringify(tux)}`,
    );
    const held = file();
    const heldSince = statSync(join(project, 'export_presets.cfg')).mtimeMs;
    const again = await set({
      preset: 'Tux',
      excludeFilter: '',
      options: { 'binary_format/embed_pck': true },
    });
    assert.deepEqual(
      [get(again, 'changed'), get(again, 'unchanged'), get(again, 'saved')],
      [{}, ['exclude_filter', 'binary_format/embed_pck'], false],
      `a value already held is no change: ${JSON.stringify(again)}`,
    );
    assert.equal(file(), held, 'and the file is left alone');
    assert.equal(
      statSync(join(project, 'export_presets.cfg')).mtimeMs,
      heldSince,
      'not even saved again, which an editor watching the file would take for a change',
    );
    const removed = parseTextContent(await call({ op: 'remove_preset', preset: 'Penguin' }));
    assert.deepEqual(
      [get(removed, 'removed'), get(removed, 'runnableNow'), get(removed, 'presets')],
      ['Penguin', 'Tux', ['Tux', 'Win', 'Droid']],
      `the next preset of the platform becomes the one it runs: ${JSON.stringify(removed)}`,
    );
    assert.match(file(), /\[preset\.0\]\s*\n\s*name="Tux"/, file());
    assert.match(
      file(),
      /\[preset\.0\.options\][^[]*binary_format\/embed_pck=true/,
      `Tux keeps its options: ${file()}`,
    );
    assert.match(file(), /\[preset\.1\]\s*\n\s*name="Win"/, file());
    assert.match(file(), /\[preset\.2\]\s*\n\s*name="Droid"/, file());
    assert.doesNotMatch(file(), /\[preset\.3/, file());
    assert.match(file(), /Linux="Tux"/, file());
    assert.match(
      credentials(),
      /\[preset\.1\.options\][^[]*codesign\/password="pw-kept-out"/,
      `Win's secrets move down with it: ${credentials()}`,
    );
    assert.match(
      credentials(),
      /\[preset\.2\.options\][^[]*keystore\/release_password="droid-pw"/,
      credentials(),
    );
    assert.doesNotMatch(credentials(), /\[preset\.3/, credentials());
    const listed = parseTextContent(await call({ op: 'list' }));
    assert.deepEqual(
      asArray(get(listed, 'presets')).map((preset) => [get(preset, 'name'), get(preset, 'runnable')]),
      [
        ['Tux', true],
        ['Win', true],
        ['Droid', true],
      ],
      JSON.stringify(listed),
    );

    const pack = parseTextContent(
      await call({ op: 'run', preset: 'Tux', outputPath: 'build/tux.pck', pack: true }),
    );
    assert.deepEqual(
      [get(pack, 'exported'), get(pack, 'pack'), get(pack, 'debug')],
      [true, true, false],
      `a pack needs no templates: ${JSON.stringify(pack)}`,
    );
    // A pack opens with the engine's pack header, where a build given a .pck name would be a program.
    assert.equal(
      readFileSync(join(project, 'build', 'tux.pck'))
        .subarray(0, 4)
        .toString('latin1'),
      'GDPC',
      'and the file written is a pack',
    );
    assert.equal(
      get(pack, 'bytes'),
      statSync(join(project, 'build', 'tux.pck')).size,
      `its size is the file's: ${JSON.stringify(pack)}`,
    );
    // What changed on disk is imported before the export and named, as before a run: a picture
    // never imported, then its sidecar as a tool writes one, naming no output, in a checkout
    // without the editor's cache, which the export's own scan passes over.
    writeFileSync(join(project, 'dot.png'), solidPng(40, 160, 40));
    const withNew = parseTextContent(
      await call({ op: 'run', preset: 'Tux', outputPath: 'build/tux.pck', pack: true }),
    );
    assert.deepEqual(
      [get(withNew, 'exported'), get(withNew, 'importedFirst')],
      [true, ['res://dot.png']],
      JSON.stringify(withNew),
    );
    const dotSidecar = join(project, 'dot.png.import');
    writeFileSync(
      dotSidecar,
      readFileSync(dotSidecar, 'utf8')
        .replace(/^path=.*\r?\n/m, '')
        .replace(/\[deps\][\s\S]*?(?=\r?\n\[|$)/, ''),
    );
    assert.doesNotMatch(readFileSync(dotSidecar, 'utf8'), /^path=/m, 'the sidecar names no output');
    for (const name of readdirSync(join(project, '.godot', 'editor'))) {
      if (name.startsWith('filesystem_cache')) {
        rmSync(join(project, '.godot', 'editor', name));
      }
    }
    const unnamed = parseTextContent(
      await call({ op: 'run', preset: 'Tux', outputPath: 'build/tux.pck', pack: true }),
    );
    assert.deepEqual(
      [get(unnamed, 'exported'), get(unnamed, 'importedFirst')],
      [true, ['res://dot.png']],
      JSON.stringify(unnamed),
    );
    assert.match(readFileSync(dotSidecar, 'utf8'), /^path="res:\/\/\.godot\/imported\/dot\.png-/m);
    assert.match(
      await refused({ op: 'run', preset: 'Tux', outputPath: 'build/tux.pck', pack: true, debug: true }),
      /^A pack is exported as a release/,
    );
    assert.match(
      await refused({ op: 'run', preset: 'Tux', outputPath: 'build/tux.x86_64', pack: true }),
      /^A pack is written as a \.pck or a \.zip, and build\/tux\.x86_64 is neither/,
    );
    // A refused run has made nothing, and one that goes ahead still makes the folder it needs.
    assert.match(
      await refused({ op: 'run', preset: 'Tux', outputPath: 'fresh/a/tux.pck', pack: true, debug: true }),
      /^A pack is exported as a release/,
    );
    assert.match(
      await refused({ op: 'run', preset: 'Tux', outputPath: 'fresh/b/tux.x86_64', pack: true }),
      /^A pack is written as a \.pck or a \.zip/,
    );
    assert.equal(existsSync(join(project, 'fresh')), false, 'neither refusal left a folder');
    const made = parseTextContent(
      await call({ op: 'run', preset: 'Tux', outputPath: 'made/new/tux.pck', pack: true }),
    );
    assert.equal(get(made, 'exported'), true, JSON.stringify(made));
    assert.ok(existsSync(join(project, 'made', 'new', 'tux.pck')), 'an accepted run makes its folder');

    const last = parseTextContent(await call({ op: 'remove_preset', preset: 'Droid' }));
    assert.deepEqual(
      [get(last, 'runnableNow'), get(last, 'presets')],
      [null, ['Tux', 'Win']],
      `a platform's last preset leaves it nothing to run: ${JSON.stringify(last)}`,
    );
    assert.doesNotMatch(credentials(), /keystore/, `its secrets go with it: ${credentials()}`);
    assert.match(credentials(), /codesign\/password="pw-kept-out"/, `and Win's stay: ${credentials()}`);
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

/**
 * The exported build editor_run starts is a file inside the project, judged where it really is.
 *
 * It is a file this server runs, so a link inside the project leading to any program on the machine
 * must not pass for the game: a directory junction to a folder outside holds that, and the plain
 * containment check, which does not follow links, passes it.
 */
export function testAnExportedBuildIsFoundInsideTheProject(): void {
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-'));
  const project = join(sandbox, 'project');
  const outside = join(sandbox, 'outside');
  try {
    mkdirSync(join(project, 'export'), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(project, 'export', 'game.exe'), 'a build', { mode: 0o755 });
    writeFileSync(join(outside, 'game.exe'), 'another program', { mode: 0o755 });
    symlinkSync(outside, join(project, 'linked'), 'junction');

    const found = exportedBuild(project, 'export/game.exe');
    assert.deepEqual(found, {
      ok: true,
      absolutePath: realpathSync.native(join(project, 'export', 'game.exe')),
      shownAs: 'export/game.exe',
    });
    const reason = (candidate: string): string => {
      const judged = exportedBuild(project, candidate);
      return judged.ok ? `accepted ${judged.absolutePath}` : judged.reason;
    };
    assert.match(reason('export/missing.exe'), /^There is no export\/missing\.exe in the project to start/);
    assert.match(reason('export'), /^export is not a file/);
    // A link inside the project that leads out of it is refused as for any file there, while a path
    // climbing out of it names a program outside, as its absolute path does.
    assert.match(reason('linked/game.exe'), /leads out of the project through the link res:\/\/linked\//);
    const climbing = exportedBuild(project, '../outside/game.exe');
    assert.equal(climbing.ok && climbing.absolutePath, realpathSync.native(join(outside, 'game.exe')));
  } finally {
    sweep(sandbox);
  }
}

/**
 * A project is judged as a project wherever it is opened from, and a link inside it that leads out
 * is refused however the program is spelt: the volume path of the project starts its export, and a
 * link to a share is answered as a link out of the project. Needs the right to make links.
 */
function projectsAreJudgedWhereTheyAreOpened(at: {
  project: string;
  builds: string;
  onShare: (path: string) => string;
}): void {
  const { project, builds, onShare } = at;
  const volume = spawnSyncHidden('mountvol', [project.slice(0, 2), '/L'], { encoding: 'utf8' });
  const named = /\\\\\?\\Volume\{[^}]+\}\\/.exec(volume.stdout)?.[0];
  if (named !== undefined) {
    const opened = exportedBuild(`${named}${project.slice(3)}`, 'export/game.exe');
    assert.equal(opened.ok && opened.shownAs, 'export/game.exe', JSON.stringify(opened));
  }
  try {
    symlinkSync(onShare(builds), join(project, 'netlink-in'), 'dir');
  } catch {
    return;
  }
  const plain = join(project, 'netlink-in', 'game.exe');
  for (const spelling of [plain, `\\\\?\\${plain}`, 'res://netlink-in/game.exe', 'netlink-in/game.exe']) {
    const judged = exportedBuild(project, spelling);
    assert.ok(!judged.ok, `${spelling}: ${JSON.stringify(judged)}`);
    assert.match(judged.reason, /leads out of the project through the link res:\/\/netlink-in\//, spelling);
  }
}

/** How a Windows path is judged by its spelling alone. */
function windowsProgramPathsAreJudged(at: { project: string; builds: string; there: string }): void {
  const { project, builds, there } = at;
  const reason = (candidate: string, folder = project): string => {
    const judged = exportedBuild(folder, candidate);
    return judged.ok ? `accepted ${judged.absolutePath}` : judged.reason;
  };
  // A rooted path with no drive is the project's when it lands inside it, and is refused with the
  // project's own suggestion when it does not, never looked up on the server's current drive.
  const rooted = reason('/export/game.exe');
  assert.match(rooted, /^Path '\/export\/game\.exe' is absolute and outside the project/, rooted);
  assert.match(rooted, /such as 'export\/game\.exe'/, rooted);
  assert.match(reason('\\export\\game.exe'), /such as 'export\/game\.exe'/);
  // A path with no drive resolves on the drive of the working directory, so this runs from the
  // project's own drive.
  const startedIn = process.cwd();
  process.chdir(project);
  try {
    for (const inside of [project.slice(2).replaceAll('\\', '/'), project.slice(2)]) {
      const own = exportedBuild(project, `${inside}/export/game.exe`);
      assert.equal(own.ok && own.shownAs, 'export/game.exe', JSON.stringify(own));
    }
  } finally {
    process.chdir(startedIn);
  }
  assert.match(reason(`${there}:inner.exe`), /contains ':'/);
  const onShare = (path: string): string => `\\\\localhost\\${path.replace(':', '$')}`;
  for (const form of [
    onShare(there),
    `\\\\?\\UNC\\localhost\\${there.replace(':', '$')}`,
    `\\\\.\\UNC\\localhost\\${there.replace(':', '$')}`,
    `\\\\?\\GLOBALROOT\\Device\\Mup\\localhost\\${there.replace(':', '$')}`,
    `\\\\.\\GLOBALROOT\\Device\\Mup\\localhost\\${there.replace(':', '$')}`,
  ]) {
    assert.match(reason(form), /is a network or device path/, form);
  }
  for (const form of [`\\\\?\\${there}`, `\\\\.\\${there}`]) {
    assert.match(reason(form), /is a network or device path/, form);
  }
  for (const resource of ['res://../builds/game.exe', 'res:///scratch/game.exe', `res://${there}`]) {
    const refused = reason(resource);
    assert.match(
      refused,
      /^Path 'res:\/\/[^']*' (resolves outside|is absolute and outside|contains ':')/,
      refused,
    );
  }
  const shared = onShare(project);
  if (existsSync(shared)) {
    const own = exportedBuild(shared, 'export/game.exe');
    assert.equal(own.ok && own.shownAs, 'export/game.exe', JSON.stringify(own));
    const resource = exportedBuild(shared, 'res://export/game.exe');
    assert.equal(resource.ok && resource.shownAs, 'export/game.exe', JSON.stringify(resource));
  }
  projectsAreJudgedWhereTheyAreOpened({ project, builds, onShare });
}

/**
 * An executable names a program to run, so one kept outside the project is taken, as one inside is.
 * A path that is not there, a folder and a file the platform cannot run are refused by what is
 * wrong with them, never by the rule for files inside the project.
 */
export function testAnExecutableOutsideTheProjectIsJudgedAsAProgram(): void {
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-outside-'));
  const project = join(sandbox, 'project');
  const builds = join(sandbox, 'builds');
  try {
    mkdirSync(join(project, 'export'), { recursive: true });
    mkdirSync(join(builds, 'folder'), { recursive: true });
    const program = process.platform === 'win32' ? 'game.exe' : 'game';
    const there = join(builds, program);
    writeFileSync(there, 'a build', { mode: 0o755 });
    writeFileSync(join(project, 'export', program), 'a build', { mode: 0o755 });
    writeFileSync(join(builds, 'notes.txt'), 'text', { mode: 0o644 });
    writeFileSync(join(project, 'export', `${program}.bin`), 'data', { mode: 0o644 });

    const real = realpathSync.native(there);
    assert.deepEqual(exportedBuild(project, there), {
      ok: true,
      absolutePath: real,
      shownAs: real.split(sep).join('/'),
    });
    assert.deepEqual(exportedBuild(project, `export/${program}`), {
      ok: true,
      absolutePath: realpathSync.native(join(project, 'export', program)),
      shownAs: `export/${program}`,
    });
    const reason = (candidate: string): string => {
      const judged = exportedBuild(project, candidate);
      return judged.ok ? `accepted ${judged.absolutePath}` : judged.reason;
    };
    const missing = reason(join(builds, 'missing', program));
    assert.match(missing, /^There is no file at .* to start\./, missing);
    const folder = reason(join(builds, 'folder'));
    assert.match(folder, /is not a file, so there is nothing to start\./, folder);
    for (const refused of [missing, folder]) {
      assert.doesNotMatch(refused, /outside the project/, refused);
    }
    // Any existing file is a build to start, inside the project or outside it: whether it can run
    // is the start's to report.
    const notes = exportedBuild(project, join(builds, 'notes.txt'));
    assert.equal(notes.ok && notes.absolutePath, realpathSync.native(join(builds, 'notes.txt')));
    const climbing = exportedBuild(project, `../builds/${program}`);
    assert.equal(climbing.ok && climbing.absolutePath, real, JSON.stringify(climbing));
    assert.match(reason('../builds/missing'), /^There is no file at .*builds[\\/]missing to start/);
    // Each guard of "outside": a res:// path is the project's even when it climbs, and the project's
    // own directory and its named streams are answered as the project answers them.
    assert.match(
      reason('res://../../builds/game.exe'),
      /^Path 'res:\/\/\.\.\/\.\.\/builds\/game\.exe' resolves outside/,
    );
    assert.match(reason('.'), /is the project directory itself/);
    assert.equal(exportedBuild(project, join(project, 'export', `${program}.bin`)).ok, true);
    assert.match(reason(`${join(project, 'export', program)}:inner.exe`), /contains ':'/);
    // Only the refusal for lying outside is lifted. Every other one keeps the project's text and cause.
    for (const spelling of [
      'uid://abc',
      'user://save.dat',
      'http://example.com/game.exe',
      'file:///builds/game.exe',
      'RES://export/game.exe',
      'res:/../../builds/game.exe',
      'export/game.exe:stream/../..',
      'X:../builds',
      'C:Windows\\System32\\whoami.exe',
      'C:game.exe',
      'C:',
      'export/game\0.exe',
    ]) {
      const refusal = resolveWithinProject(project, spelling);
      assert.ok(!refusal.ok, spelling);
      assert.equal(reason(spelling), refusal.reason, spelling);
    }
    if (process.platform === 'win32') {
      // Windows opens a colon a ".." step cancels as the folder it leaves, so it names no stream.
      const cancelled = exportedBuild(project, `${builds}\\x:y\\..\\${program}`);
      assert.equal(cancelled.ok && cancelled.absolutePath, real, JSON.stringify(cancelled));
    } else {
      // A colon is an ordinary character elsewhere, and a backslash is part of a relative name.
      mkdirSync(join(builds, 'night:ly'));
      writeFileSync(join(builds, 'night:ly', program), 'a build', { mode: 0o755 });
      const colonDir = exportedBuild(project, join(builds, 'night:ly', program));
      assert.equal(
        colonDir.ok && colonDir.absolutePath,
        realpathSync.native(join(builds, 'night:ly', program)),
      );
      const backslashed = resolveWithinProject(project, '\\export\\missing');
      assert.ok(!backslashed.ok);
      assert.equal(reason('\\export\\missing'), backslashed.reason);
    }
    assert.match(reason('C:game.exe'), /contains ':'/);
    assert.match(reason('export/game\0.exe'), /null byte/);

    if (process.platform === 'win32') {
      windowsProgramPathsAreJudged({ project, builds, there });
    }
  } finally {
    sweep(sandbox);
  }
}

/**
 * An exported build kept in a folder beside the project is started and stopped as one inside it is.
 * It is a copy of Node, which starts no window and writes where it is told.
 */
export async function testAnExportedBuildOutsideTheProjectIsStarted(): Promise<void> {
  const node = spawnSyncHidden('node', ['-p', 'process.execPath'], { encoding: 'utf8' });
  const nodePath = node.status === 0 ? node.stdout.trim() : '';
  if (nodePath === '' || process.platform !== 'win32') {
    console.log('outside exported build regression skipped (needs a copy of node as a Windows build)');
    return;
  }
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-beside-'));
  const project = join(sandbox, 'project');
  const builds = join(sandbox, 'builds');
  const runtimeDir = join(sandbox, 'runtime');
  mkdirSync(project);
  mkdirSync(builds);
  mkdirSync(runtimeDir);
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="Beside"\n');
  const build = join(builds, 'game.exe');
  cpSync(nodePath, build);
  const script = join(builds, 'game-stand-in.js');
  writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtimeDir, GODOT_PATH: '' },
  });
  const met = new MetProcesses();
  try {
    await server.initialize('regression-test');
    const call = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: project, ...args } },
        60_000,
      );
    const refused = textOf(await call({ op: 'start', executable: join(builds, 'missing.exe') })) ?? '';
    assert.match(refused, /^There is no file at .* to start\./, refused);
    assert.doesNotMatch(refused, /scenes\/main\.tscn|Point projectPath/, refused);
    const answered = await call({
      op: 'start',
      executable: build,
      headless: false,
      silent: false,
      visible: true,
      args: [script],
    });
    const started = parseTextContent(answered);
    const shown = textOf(answered) ?? JSON.stringify(answered);
    const pid = asNumber(get(started, 'pid'), shown);
    await met.meet(pid);
    assert.equal(get(started, 'executable'), realpathSync.native(build).split(sep).join('/'), shown);
    assert.ok(alive(pid), 'it runs until stopped');
    const stopped = parseTextContent(await call({ op: 'stop' }));
    assert.equal(get(stopped, 'stopped'), true, JSON.stringify(stopped));
    assert.equal(await met.gone(pid, 15_000), true, `stop ended it: ${JSON.stringify(stopped)}`);
  } finally {
    await met.end();
    await server.stop();
    sweep(sandbox);
  }
}

/**
 * A build kept outside the project, started by a server that has since gone, is still its run to the
 * server that took the project over: it reads as running, and a stop ends it. An export runs with no
 * `--path`, so the run is told by its absolute path and its start, not by the project.
 */
export async function testAnOutsideBuildStartedByAnEarlierServerIsStoppedByTheNext(): Promise<void> {
  await anOutsideBuildAcrossAReconnect('next');
}

/**
 * The same with the keeper gone too, so the stop has only the process to go on: it ends the build by
 * signal, once the run's note, its absolute path and its start show the process to be the build.
 * Asked of the server that started it as well, whose own record of the run says the same.
 */
export async function testAnOutsideBuildWhoseKeeperIsGoneIsStoppedBySignal(): Promise<void> {
  await anOutsideBuildAcrossAReconnect('keeperGone');
  await anOutsideBuildAcrossAReconnect('sameServer');
}

/** Starts an outside build from one server and stops it through the next or the same, with or without its keeper. */
async function anOutsideBuildAcrossAReconnect(mode: 'next' | 'keeperGone' | 'sameServer'): Promise<void> {
  const node = spawnSyncHidden('node', ['-p', 'process.execPath'], { encoding: 'utf8' });
  const nodePath = node.status === 0 ? node.stdout.trim() : '';
  if (nodePath === '' || process.platform !== 'win32') {
    console.log(
      'outside exported build reconnect regression skipped (needs a copy of node as a Windows build)',
    );
    return;
  }
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-reconnect-'));
  const project = join(sandbox, 'project');
  const builds = join(sandbox, 'builds');
  const runtimeDir = join(sandbox, 'runtime');
  mkdirSync(project);
  mkdirSync(builds);
  mkdirSync(runtimeDir);
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="Beside"\n');
  const build = join(builds, 'game.exe');
  cpSync(nodePath, build);
  const script = join(builds, 'game-stand-in.js');
  writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  const env = { GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtimeDir, GODOT_PATH: '' };
  const callOn =
    (server: ServerProcess) =>
    async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
      await server.request('tools/call', { name, arguments: { projectPath: project, ...args } }, 60_000);
  const met = new MetProcesses();
  let pid = 0;
  const first = new ServerProcess({ env });
  let next: ServerProcess | null = null;
  try {
    await first.initialize('regression-test');
    const started = parseTextContent(
      await callOn(first)('editor_run', {
        op: 'start',
        executable: build,
        headless: false,
        silent: false,
        visible: true,
        args: [script],
      }),
    );
    pid = asNumber(get(started, 'pid'), JSON.stringify(started));
    await met.meet(pid);
    if (mode !== 'sameServer') {
      await first.stop();
    }
    assert.ok(alive(pid), 'the build outlives the server that started it');
    if (mode !== 'next') {
      const keeperPid = readRunRecord(project, [runtimeDir])?.keeperPid ?? 0;
      assert.ok(keeperPid > 0 && alive(keeperPid), 'the run has a keeper to end');
      process.kill(keeperPid);
      for (let waited = 0; waited < 15_000 && alive(keeperPid); waited += 100) {
        await delay(100);
      }
      assert.ok(!alive(keeperPid), 'the keeper is gone');
      assert.ok(alive(pid), 'and the build is still going');
    }

    next = mode === 'sameServer' ? first : new ServerProcess({ env });
    if (mode !== 'sameServer') {
      await next.initialize('regression-test');
    }
    const output = parseTextContent(await callOn(next)('editor_output', {}));
    assert.equal(
      get(output, 'running'),
      true,
      `the next server finds the build running: ${JSON.stringify(output)}`,
    );
    const stopped = parseTextContent(await callOn(next)('editor_run', { op: 'stop' }));
    assert.equal(get(stopped, 'exitedBeforeStop'), false, JSON.stringify(stopped));
    assert.equal(
      get(stopped, 'endedThrough'),
      mode === 'next' ? 'keeper' : 'signal',
      JSON.stringify(stopped),
    );
    assert.equal(await met.gone(pid, 15_000), true, `the stop ended it: ${JSON.stringify(stopped)}`);
  } finally {
    await met.end();
    await first.stop();
    await next?.stop();
    sweep(sandbox);
  }
}

/**
 * A build inside the project starts on a machine where no process can be asked about its path:
 * PowerShell is not on the server's PATH, and nothing is spawned to judge the path.
 */
export async function testAnExportedBuildInsideTheProjectStartsWithNoPowerShell(): Promise<void> {
  const node = spawnSyncHidden('node', ['-p', 'process.execPath'], { encoding: 'utf8' });
  const nodePath = node.status === 0 ? node.stdout.trim() : '';
  if (nodePath === '' || process.platform !== 'win32') {
    console.log('no-PowerShell regression skipped (needs a copy of node as a Windows build)');
    return;
  }
  const sandbox = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-nops-'));
  const project = join(sandbox, 'project');
  const runtimeDir = join(sandbox, 'runtime');
  mkdirSync(join(project, 'export'), { recursive: true });
  mkdirSync(runtimeDir);
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\nconfig/name="Inside"\n');
  cpSync(nodePath, join(project, 'export', 'game.exe'));
  writeFileSync(join(project, 'export', 'game-stand-in.js'), 'setInterval(() => {}, 1000);\n');
  const system = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
  const server = new ServerProcess({
    env: {
      GDHARNESS_PROJECT: project,
      GDHARNESS_RUNTIME_DIR: runtimeDir,
      GODOT_PATH: '',
      Path: [dirname(nodePath), system].join(delimiter),
      PATH: [dirname(nodePath), system].join(delimiter),
    },
  });
  const met = new MetProcesses();
  try {
    await server.initialize('regression-test');
    const started = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: {
            projectPath: project,
            op: 'start',
            executable: 'export/game.exe',
            headless: false,
            silent: false,
            visible: true,
            args: [join(project, 'export', 'game-stand-in.js')],
          },
        },
        60_000,
      ),
    );
    const pid = asNumber(get(started, 'pid'), JSON.stringify(started));
    await met.meet(pid);
    assert.equal(get(started, 'executable'), 'export/game.exe', JSON.stringify(started));
    await server.request(
      'tools/call',
      { name: 'editor_run', arguments: { projectPath: project, op: 'stop' } },
      60_000,
    );
    assert.equal(await met.gone(pid, 15_000), true, 'stop ended it');
  } finally {
    await met.end();
    await server.stop();
    sweep(sandbox);
  }
}

/**
 * An exported build is started on its own, with no project, no Godot and no debugger, and stopped.
 *
 * Asked by game-c to measure what a release costs a player, on the desktop of its own a
 * windowed run gets. The build is Node running a script, which needs no export template:
 * it writes what it was given and what it reads of its saves, and it would refuse the debugger's
 * --remote-debug and never write, which is what holds that none was given. The project names no
 * main scene, which a project run would be refused for.
 */
export async function testAnExportedBuildIsStartedAndStopped(): Promise<void> {
  const node = spawnSyncHidden('node', ['-p', 'process.execPath'], { encoding: 'utf8' });
  const nodePath = node.status === 0 ? node.stdout.trim() : '';
  if (nodePath === '') {
    console.log('exported build regression skipped (no node on PATH to stand in for a build)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-run-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-run-rt-'));
  const saves = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-exported-run-saves-'));
  const build = process.platform === 'win32' ? 'export/game.exe' : 'export/game';
  // Named after the build, so the process the script becomes still names it on its command line, as
  // a real export does and as the check before a stop signals it asks.
  const script = join(project, 'export', 'game-stand-in.js');
  const said = join(project, 'export', 'said.json');
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\nconfig/name="Exported"\n',
  );
  mkdirSync(join(project, 'export'));
  // A real executable on Windows, which starts no script. Elsewhere a script handing on to Node,
  // since a copy of Node was no build: Homebrew's finds its library beside where it was installed,
  // and the copy on macOS exited at once without a word.
  if (process.platform === 'win32') {
    cpSync(nodePath, join(project, ...build.split('/')));
  } else {
    writeFileSync(join(project, ...build.split('/')), `#!/bin/sh\nexec "${nodePath}" "$@"\n`, {
      mode: 0o755,
    });
  }
  writeFileSync(
    script,
    "const { renameSync, writeFileSync } = require('node:fs');\n" +
      'const [, , saves, out] = process.argv;\n' +
      'const holding = Object.entries(process.env).filter(([, value]) => value.includes(saves)).map(([name]) => name);\n' +
      // Renamed into place, as the wait below is for the file and it exists before its content.
      "writeFileSync(out + '.part', JSON.stringify({ argv: process.argv.slice(2), holding }));\n" +
      "renameSync(out + '.part', out);\n" +
      'setInterval(() => {}, 1000);\n',
  );
  const server = new ServerProcess({
    env: { GDHARNESS_PROJECT: project, GDHARNESS_RUNTIME_DIR: runtimeDir, GODOT_PATH: '' },
  });
  let pid = 0;
  const met = new MetProcesses();
  try {
    await server.initialize('regression-test');
    const call = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
      await server.request(
        'tools/call',
        { name: 'editor_run', arguments: { projectPath: project, ...args } },
        60_000,
      );

    const withScene = textOf(await call({ op: 'start', executable: build, scene: 'main.tscn' })) ?? '';
    assert.match(
      withScene,
      /^An exported build runs the main scene its pack holds, and takes no scene/,
      withScene,
    );
    const profiled = textOf(await call({ op: 'start', executable: build, profile: true })) ?? '';
    assert.match(
      profiled,
      /^An exported build is started without the debugger, because a release build quits on --remote-debug\. A profile needs the debugger/,
    );

    // Silent unless asked otherwise, as every run is: the engine flag goes before the build's own
    // arguments. The stand-in is Node, which refuses the flag, so the build that has to run below is
    // given sound instead.
    const silentStart = parseTextContent(
      await call({
        op: 'start',
        executable: build,
        headless: false,
        args: [script, saves, `${said}.silent`],
      }),
    );
    // On Windows a window goes on the hidden desktop, which has no refresh for vsync to wait on.
    assert.deepEqual(
      get(silentStart, 'arguments'),
      [
        '--audio-driver',
        'Dummy',
        ...(process.platform === 'win32'
          ? ['--screen', '0', '--disable-vsync', '--max-fps', String(HIDDEN_WINDOW_FPS)]
          : []),
        '--',
        script,
        saves,
        `${said}.silent`,
      ],
      `an exported build is silent by default: ${JSON.stringify(silentStart)}`,
    );
    await call({ op: 'stop' });

    // Visible as well, so nothing goes before the build's own arguments on Windows either.
    const answered = await call({
      op: 'start',
      executable: build,
      headless: false,
      silent: false,
      visible: true,
      savesIn: saves,
      args: [script, saves, said],
    });
    const started = parseTextContent(answered);
    const shown = textOf(answered) ?? JSON.stringify(answered);
    pid = asNumber(get(started, 'pid'), shown);
    await met.meet(pid);
    assert.deepEqual(
      [
        get(started, 'started'),
        get(started, 'through'),
        get(started, 'executable'),
        get(started, 'arguments'),
        get(started, 'scene'),
      ],
      [true, 'gdharness', build, ['--', script, saves, said], undefined],
      `the build is started with no --path and its own arguments: ${shown}`,
    );
    assert.match(text(get(started, 'message')), /started without a debugger/, shown);
    assert.equal(get(started, 'runtime'), undefined, shown);

    const deadline = Date.now() + 30_000;
    while (!existsSync(said) && Date.now() < deadline) {
      await delay(100);
    }
    const transcript = text(get(started, 'transcript'));
    assert.ok(
      existsSync(said),
      `the build ran and wrote what it was given, so no debugger flag reached it: ${shown}\nIt printed: ${existsSync(transcript) ? readFileSync(transcript, 'utf8') : 'nothing'}`,
    );
    const read: unknown = JSON.parse(readFileSync(said, 'utf8'));
    assert.deepEqual(get(read, 'argv'), [saves, said], JSON.stringify(read));
    assert.ok(
      asArray(get(read, 'holding')).length > 0,
      `its saves are moved to savesIn: ${JSON.stringify(read)}`,
    );
    assert.ok(alive(pid), 'it runs until stopped');

    const stopped = parseTextContent(await call({ op: 'stop' }));
    assert.equal(get(stopped, 'stopped'), true, JSON.stringify(stopped));
    assert.equal(await met.gone(pid, 15_000), true, `stop ended it: ${JSON.stringify(stopped)}`);
  } finally {
    await met.end();
    await server.stop();
    sweep(project, runtimeDir, saves);
  }
}

/**
 * An export that could not copy an extension library says which and why, for one and for two.
 * Reported from game-d, whose export straight after an editor restart failed with eight errors
 * and nothing saying the open editor's copies were the cause.
 */
export function testAnExportThatCouldNotCopyALibrarySaysSo(): void {
  const ran = (...libraries: string[]): unknown => {
    const log = new GameLog();
    for (const library of libraries) {
      log.append('stderr', `ERROR: Error copying library: ${library}\n`);
    }
    log.finish();
    const answer = exportAnswer(
      { log, exitCode: 0, exitSignal: null, failure: null },
      { preset: 'Windows Desktop', outputPath: 'export/game.exe', debug: false },
      null,
      null,
    );
    // An export that wrote nothing says so in prose first and gives its verdict after.
    return JSON.parse(String(answer.content.at(-1)?.text)) as unknown;
  };
  const one = ran('D:/game/bin/game.dll');
  assert.deepEqual(get(one, 'librariesNotLoaded'), ['D:/game/bin/game.dll'], JSON.stringify(one));
  assert.match(
    String(get(one, 'extensionNote')),
    /^The export could not load D:\/game\/bin\/game\.dll: on Windows .* ~ copy beside the library/,
    JSON.stringify(one),
  );
  const two = ran('D:/game/bin/game.dll', 'D:/game/bin/sandbox.dll');
  assert.match(
    String(get(two, 'extensionNote')),
    /could not load D:\/game\/bin\/game\.dll and D:\/game\/bin\/sandbox\.dll:/,
    JSON.stringify(two),
  );
  const none = ran();
  assert.equal(
    get(none, 'extensionNote'),
    undefined,
    `an export that copied everything: ${JSON.stringify(none)}`,
  );
  assert.equal(get(none, 'errors'), 0, JSON.stringify(none));
}

/**
 * Before an engine runs as the editor, each Windows library's ~ copy is moved aside and what is
 * named after it is swept, for the libraries the project's extensions list and no others.
 *
 * The manifest names a library by res:// and another by a path beside it, and has a Linux library
 * and a dependency the sweep must leave alone. Asked as Linux, nothing is touched, since there a
 * mapped copy can be replaced.
 */
export function testLibraryCopiesAreMovedAsideAndSwept(): void {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-library-copies-'));
  try {
    mkdirSync(join(project, '.godot'));
    mkdirSync(join(project, 'bin'));
    mkdirSync(join(project, 'ext'));
    writeFileSync(join(project, '.godot', 'extension_list.cfg'), 'res://ext/game.gdextension\n');
    writeFileSync(
      join(project, 'ext', 'game.gdextension'),
      '[configuration]\n\nentry_symbol = "init"\nreloadable = true\n\n[libraries]\n\n' +
        'windows.debug.x86_64 = "res://bin/game.dll"\nwindows.release.x86_64 = "res://bin/game.dll"\n' +
        'linux.debug.x86_64 = "res://bin/libgame.so"\nwindows.debug.arm64 = "beside.dll"\n\n' +
        '[dependencies]\n\nwindows.debug.x86_64 = { "res://bin/dep.dll": "" }\n',
    );
    const files = [
      'bin/game.dll',
      'bin/~game.dll',
      'bin/~game.dll~RF1a2b3c.TMP',
      'bin/~game.dll.aside-1-2',
      'bin/~libgame.so',
      'bin/~dep.dll',
      'bin/~other.dll',
      'ext/beside.dll',
      'ext/~beside.dll',
    ];
    for (const file of files) {
      writeFileSync(join(project, file), 'library');
    }
    const left = (): string[] =>
      ['bin', 'ext']
        .flatMap((folder) => readdirSync(join(project, folder)).map((name) => `${folder}/${name}`))
        .toSorted();

    const elsewhere = freeLibraryCopies(project, 'linux');
    assert.deepEqual([elsewhere.setAside, elsewhere.swept], [[], []]);
    assert.deepEqual(
      left(),
      [...files, 'ext/game.gdextension'].toSorted(),
      'nothing is touched outside Windows',
    );

    const freed = freeLibraryCopies(project, 'win32');
    assert.deepEqual(
      freed.setAside.map((path) => basename(path).replace(/-\d+-\d+$/, '')).toSorted(),
      ['~beside.dll.aside', '~game.dll.aside'],
      JSON.stringify(freed),
    );
    assert.deepEqual(
      left(),
      [
        'bin/game.dll',
        'bin/~dep.dll',
        'bin/~libgame.so',
        'bin/~other.dll',
        'ext/beside.dll',
        'ext/game.gdextension',
      ],
      `each copy moved aside, and with nothing holding them every leftover swept: ${JSON.stringify(freed)}`,
    );
    assert.equal(freed.swept.length, 4, JSON.stringify(freed));
  } finally {
    sweep(project);
  }
}

/**
 * A copy an engine has loaded is moved aside, kept while it is held, and swept once it is not.
 *
 * The open editor's copy is a mapped image, which Windows lets be renamed and not deleted, and a
 * plain file stands in for neither: here a child process loads the copy with LoadLibrary, as the
 * engine does. That the copy set aside is still there while held is what shows the hold was real.
 */
export async function testAHeldLibraryCopyIsSetAsideAndSweptLater(): Promise<void> {
  if (process.platform !== 'win32') {
    console.log(
      'held library copy regression skipped (Windows only: elsewhere a mapped copy can be replaced)',
    );
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-held-copy-'));
  let holder: ChildProcess | null = null;
  try {
    mkdirSync(join(project, '.godot'));
    mkdirSync(join(project, 'bin'));
    writeFileSync(join(project, '.godot', 'extension_list.cfg'), 'res://game.gdextension\n');
    writeFileSync(
      join(project, 'game.gdextension'),
      '[libraries]\n\nwindows.debug.x86_64 = "res://bin/game.dll"\n',
    );
    const system = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
    cpSync(join(system, 'version.dll'), join(project, 'bin', 'game.dll'));
    const copy = join(project, 'bin', '~game.dll');
    cpSync(join(system, 'version.dll'), copy);
    holder = spawnHidden(
      join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$k = Add-Type -Name Loader -Namespace Held -PassThru -MemberDefinition '[DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)] public static extern IntPtr LoadLibraryW(string path);'; ` +
          `$h = $k::LoadLibraryW('${copy.replace(/'/g, "''")}'); "handle $h"; Start-Sleep -Seconds 120`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let said = '';
    holder.stdout?.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    holder.stderr?.on('data', (chunk: Buffer) => {
      said += chunk.toString();
    });
    const deadline = Date.now() + 60_000;
    while (!/handle \d+/.test(said) && Date.now() < deadline) {
      await delay(100);
    }
    assert.match(said, /handle [1-9]\d*/, `the copy is loaded: ${said}`);

    const held = freeLibraryCopies(project);
    assert.equal(held.setAside.length, 1, JSON.stringify(held));
    const aside = held.setAside[0] ?? '';
    assert.equal(existsSync(copy), false, 'the name is free for the next engine to make its own copy');
    assert.equal(
      existsSync(aside),
      true,
      `the loaded copy is kept while it is held: ${JSON.stringify(held)}`,
    );
    assert.deepEqual(held.swept, [], JSON.stringify(held));

    const exited = new Promise<void>((done) => {
      holder?.once('exit', () => {
        done();
      });
    });
    holder.kill();
    await exited;
    holder = null;
    const after = freeLibraryCopies(project);
    assert.deepEqual([after.setAside, after.swept], [[], [aside]], JSON.stringify(after));
    assert.equal(existsSync(aside), false, 'and swept once nothing holds it');
  } finally {
    holder?.kill();
    sweep(project);
  }
}

/**
 * The note on a scan still running names what started and where its complaints are.
 *
 * A headless operation's answer once carried the game's note: it spoke of a game that never
 * existed and sent the caller to editor_output, which holds nothing from that engine, while the
 * engine's own complaints were in the same answer under engine_messages.
 */
export function testTheScanNoteNamesWhatStarted(): void {
  const running = { waitedMs: 30_000, stillScanning: true };
  const game = scanWaitAnswer(running).scanNote ?? '';
  assert.match(game, /this game started during the scan/, game);
  assert.match(game, /If editor_output shows "Could not find type"/, game);

  const engine = scanWaitAnswer(running, 'engine').scanNote ?? '';
  assert.match(engine, /the engine answering this started during the scan/, engine);
  assert.match(engine, /If engine_messages shows "Could not find type"/, engine);
  assert.match(engine, /a class cache it wrote can be written over when the scan finishes/, engine);
  assert.doesNotMatch(engine, /\bgame\b|editor_output/, engine);

  assert.deepEqual(
    scanWaitAnswer({ waitedMs: 1_200, stillScanning: false }, 'engine'),
    { waitedForEditorScanMs: 1_200, scanNote: undefined },
    'a scan that finished in time is a wait and no note',
  );
}
