import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { docCacheCrash, editorCacheDirectory } from '../../src/doc-cache.js';
import { type EngineRun, runEngine } from '../../src/engine-run.js';
import { GameLog } from '../../src/game-log.js';
import { runImport } from '../../src/headless.js';
import { crashingAfterTheRealEngine } from '../support/crashing-engine.js';
import { get, text } from '../support/json.js';
import { contentOf, type JsonRpcMessage, parseTextContent } from '../support/json-rpc.js';
import { anImportRun } from '../support/regression/import-runs.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAnImportOrExportOverAStaleDocCacheRunsAgain(): Promise<void> {
  assertACrashOverAStaleDocCacheIsNamed();
  assertTheEditorCacheDirectoryIsFoundWhereTheEngineLooks();
  await assertAnImportThatCrashedOverAStaleDocCacheRunsAgain();
  await assertAnImportOverAStaleDocCacheRunsAgainOnARealEngine();
}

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

async function assertAnImportThatCrashedOverAStaleDocCacheRunsAgain(): Promise<void> {
  const sc = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-sc-'));
  try {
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
    assert.ok([0, 1].includes(Number(get(verdict, 'exitCode'))), `the answer's exit code: ${shownExport}`);
    if (get(added, 'templates_installed') === true) {
      assert.equal(get(verdict, 'exported'), true, `and its export is made: ${shownExport}`);
    }
    await server.stop();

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
