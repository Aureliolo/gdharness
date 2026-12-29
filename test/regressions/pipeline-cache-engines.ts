import assert from 'node:assert/strict';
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
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { watchedEngine } from '../../src/engine-launch.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { get, text } from '../support/json.js';
import { jsonOf } from '../support/regression/other-project-editor.js';
import { ENGINE_CALL_TIMEOUT_MS, windowedRunRefused } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { type ToolCall, withStdioServer } from '../support/regression/stdio-server.js';
import { delay } from '../support/regression/waiting.js';
import { sweep } from '../support/sweep.js';

export async function testATestRunsEngineStartsWithTheLastRunsPipelineCache(): Promise<void> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-pipeline-run-'));
  const before = process.env['XDG_CACHE_HOME'];
  process.env['XDG_CACHE_HOME'] = join(scratch, 'cache');
  try {
    const project = join(scratch, 'game');
    mkdirSync(project);
    const lock = join(scratch, '0.held');
    writeFileSync(lock, '');
    const windows = process.platform === 'win32';
    const shell = windows
      ? join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'cmd.exe')
      : '/bin/sh';
    const cache = windows
      ? '%APPDATA%\\Godot\\app_userdata\\Game\\shader_cache'
      : '$XDG_DATA_HOME/godot/app_userdata/Game/shader_cache';
    const script = (line: string): string[] => (windows ? ['/d', '/c', line] : ['-c', line]);
    const engine = async (name: string, line: string, more: string[] = []): Promise<string> => {
      const directory = join(scratch, name);
      mkdirSync(join(directory, 'user'), { recursive: true });
      const log = join(directory, 'engine.log');
      await watchedEngine(
        { godotPath: shell, projectPath: project, deadlineSeconds: 60, running: new Set(), cores: null },
        lock,
        [...script(line), ...more],
        directory,
        log,
        30,
      );
      return readFileSync(log, 'utf8').trim();
    };
    const found = windows
      ? `if exist ${cache}\\pipelines.cache (echo seeded) else (echo cold)`
      : `if [ -f ${cache}/pipelines.cache ]; then echo seeded; else echo cold; fi`;
    const write = windows
      ? `mkdir ${cache} & echo built> ${cache}\\pipelines.cache`
      : `mkdir -p ${cache} && echo built > ${cache}/pipelines.cache`;
    const then = windows ? ' & ' : '; ';
    assert.equal(await engine('first', `${found}${then}${write}`), 'cold');
    assert.equal(
      await engine('second', found),
      'seeded',
      'the next run starts with the cache the first left',
    );
    assert.equal(
      await engine('headless', `${found}${then}${windows ? 'rem' : ':'}`, ['--headless']),
      'cold',
      'an engine that draws nothing is not given it',
    );
  } finally {
    if (before === undefined) {
      delete process.env['XDG_CACHE_HOME'];
    } else {
      process.env['XDG_CACHE_HOME'] = before;
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

interface CacheRig {
  readonly root: string;
  readonly project: string;
  readonly home: string;
  readonly env: Record<string, string>;
  readonly godot: string;
}

function cacheEngine(what: string): { godot: string; gdunit: string } | null {
  const refused = windowedRunRefused();
  if (refused !== null) {
    console.log(`${what} skipped (${refused})`);
    return null;
  }
  const godot = resolveGodotPath();
  const gdunit = process.env['GDUNIT4_PATH'];
  if (godot && gdunit && existsSync(join(gdunit, 'bin', 'GdUnitCmdTool.gd'))) {
    return { godot, gdunit };
  }
  if (process.env['GDHARNESS_REQUIRE_GODOT']) {
    throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH or GDUNIT4_PATH names nothing usable.');
  }
  console.log(`${what} skipped (Godot or gdUnit4 not found)`);
  return null;
}

const CACHE_PROBE_FOLDER = [
  '\tvar folder: String = OS.get_environment("APPDATA") + "/Godot/app_userdata/CacheProbe/shader_cache"',
  '\tvar marker: String = folder + "/marker.bin"',
];

const CACHE_PROBE_WRITE = [
  '\tDirAccess.make_dir_recursive_absolute(folder)',
  '\tvar file: FileAccess = FileAccess.open(marker, FileAccess.WRITE)',
  '\tfile.store_string("built")',
  '\tfile.close()',
];

function cacheProbeSuite(
  expects: 'empty' | 'kept' | 'either',
  then: 'write' | 'leave' | 'linger' | 'fail',
): string {
  return [
    'extends GdUnitTestSuite',
    '',
    'const GDHARNESS_NEEDS_WINDOW: bool = true',
    '',
    '',
    'func test_cache() -> void:',
    ...CACHE_PROBE_FOLDER,
    ...(expects === 'either'
      ? []
      : [
          '\tvar seen: bool = FileAccess.file_exists(marker)',
          `\tassert_bool(seen).is_equal(${expects === 'kept' ? 'true' : 'false'})`,
        ]),
    ...(then === 'leave' ? [] : CACHE_PROBE_WRITE),
    ...(then === 'linger' ? ['\tOS.delay_msec(120000)'] : []),
    ...(then === 'fail' ? ['\tassert_bool(false).is_true()'] : []),
    ...(then === 'leave' ? ['\tassert_bool(true).is_true()'] : []),
    '',
  ].join('\n');
}

function cacheRig(
  gdunit: string,
  godot: string,
  suites: Readonly<Record<string, string>>,
  autoloads = '',
): CacheRig {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-project-test-cache-'));
  const project = join(root, 'game');
  mkdirSync(project);
  writeFileSync(
    join(project, 'project.godot'),
    `; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="CacheProbe"\n\n${autoloads}[debug]\n\nfile_logging/enable_file_logging=false\n\n[rendering]\n\nrenderer/rendering_method="gl_compatibility"\n`,
  );
  cpSync(gdunit, join(project, 'addons', 'gdUnit4'), { recursive: true });
  for (const [name, source] of Object.entries(suites)) {
    mkdirSync(join(project, name), { recursive: true });
    writeFileSync(join(project, name, `${name}_test.gd`), source);
  }
  const home = join(root, 'cache');
  return { root, project, home, env: { XDG_CACHE_HOME: home }, godot };
}

function keptCache(rig: CacheRig): { engine: unknown; bytes: unknown; marker: string | null } | null {
  const kept = join(rig.home, 'gdharness', 'pipeline-caches');
  const folders = existsSync(kept) ? readdirSync(kept).filter((name) => /^[0-9a-f]{16}$/.test(name)) : [];
  const folder = folders[0];
  if (folder === undefined) {
    return null;
  }
  const record: unknown = JSON.parse(readFileSync(join(kept, folder, 'kept.json'), 'utf8'));
  const marker = join(kept, folder, 'shader_cache', 'marker.bin');
  return {
    engine: get(record, 'engine'),
    bytes: get(record, 'bytes'),
    marker: existsSync(marker) ? readFileSync(marker, 'utf8') : null,
  };
}

async function cacheRun(
  call: ToolCall,
  rig: CacheRig,
  path: string,
  extra: Record<string, unknown> = {},
): Promise<unknown> {
  const said = await call(
    'project_test',
    { projectPath: rig.project, path, ...extra },
    ENGINE_CALL_TIMEOUT_MS * 3,
  );
  return jsonOf(said.slice(Math.max(0, said.indexOf('{\n'))), path);
}

export async function testProjectTestKeepsTheCacheAndSeedsTheNextRun(): Promise<void> {
  const engine = cacheEngine('project_test cache regression');
  if (engine === null) {
    return;
  }
  const rig = cacheRig(engine.gdunit, engine.godot, {
    cold: cacheProbeSuite('empty', 'write'),
    warm: cacheProbeSuite('kept', 'write'),
  });
  try {
    await withStdioServer(async (call) => {
      const first = await cacheRun(call, rig, 'cold');
      assert.equal(get(first, 'passed'), true, `the first run starts cold: ${JSON.stringify(first)}`);
      assert.equal(
        keptCache(rig)?.marker,
        'built',
        'the first run keeps what it left, whole, under the project',
      );
      const second = await cacheRun(call, rig, 'warm');
      assert.equal(
        get(second, 'passed'),
        true,
        `the second run's user folder held the kept cache before its engine started: ${JSON.stringify(second)}`,
      );
    }, rig.env);
  } finally {
    sweep(rig.root);
  }
}

export async function testProjectTestHeadlessLeavesTheKeptCacheAlone(): Promise<void> {
  const engine = cacheEngine('project_test headless cache regression');
  if (engine === null) {
    return;
  }
  const rig = cacheRig(engine.gdunit, engine.godot, {
    quiet: cacheProbeSuite('either', 'leave').replace('= true', '= false'),
    cold: cacheProbeSuite('empty', 'write'),
  });
  try {
    await withStdioServer(async (call) => {
      const bare = await cacheRun(call, rig, 'quiet');
      assert.equal(get(bare, 'passed'), true, JSON.stringify(bare));
      assert.equal(keptCache(rig), null, 'a run that built no cache keeps none');
      const first = await cacheRun(call, rig, 'cold');
      assert.equal(get(first, 'passed'), true, JSON.stringify(first));
      const before = keptCache(rig);
      assert.equal(before?.marker, 'built', 'a cache is kept to be left alone');
      const again = await cacheRun(call, rig, 'quiet');
      assert.equal(get(again, 'passed'), true, JSON.stringify(again));
      assert.deepEqual(keptCache(rig), before, 'the kept cache is as it was after a headless run');
    }, rig.env);
  } finally {
    sweep(rig.root);
  }
}

export async function testProjectTestOnTheEngineAtAnotherPathStartsWithTheKeptCache(): Promise<void> {
  const engine = cacheEngine('project_test cache engine regression');
  if (engine === null) {
    return;
  }
  const rig = cacheRig(engine.gdunit, engine.godot, {
    first: cacheProbeSuite('empty', 'write'),
    copied: cacheProbeSuite('kept', 'write'),
  });
  const checkout = join(rig.root, 'checkout');
  mkdirSync(checkout);
  const copy = join(checkout, basename(engine.godot));
  // A copied macOS engine is killed at start, while a link runs.
  try {
    linkSync(engine.godot, copy);
  } catch {
    cpSync(engine.godot, copy);
  }
  try {
    await withStdioServer(async (call) => {
      const first = await cacheRun(call, rig, 'first');
      assert.equal(get(first, 'passed'), true, JSON.stringify(first));
      assert.equal(keptCache(rig)?.marker, 'built', 'the first engine keeps its cache');
    }, rig.env);
    await withStdioServer(
      async (elsewhere) => {
        const copied = await cacheRun(elsewhere, rig, 'copied');
        assert.equal(
          get(copied, 'passed'),
          true,
          `the copy's run held the kept cache before its engine started: ${JSON.stringify(copied)}`,
        );
      },
      { ...rig.env, GODOT_PATH: copy },
    );
  } finally {
    sweep(rig.root);
  }
}

export async function testProjectTestKeepsTheCacheOfARunThatEndedBadly(): Promise<void> {
  const engine = cacheEngine('project_test cache ending regression');
  if (engine === null) {
    return;
  }
  const rig = cacheRig(
    engine.gdunit,
    engine.godot,
    {
      slow: cacheProbeSuite('either', 'linger'),
      failing: cacheProbeSuite('either', 'fail'),
      steady: cacheProbeSuite('either', 'leave'),
    },
    '[autoload]\n\nSeed="*res://boot/seed.gd"\nGuard="*res://boot/guard.gd"\n\n',
  );
  mkdirSync(join(rig.project, 'boot'));
  writeFileSync(
    join(rig.project, 'boot', 'seed.gd'),
    ['extends Node', '', '', 'func _init() -> void:', ...CACHE_PROBE_FOLDER, ...CACHE_PROBE_WRITE, ''].join(
      '\n',
    ),
  );
  writeFileSync(
    join(rig.project, 'boot', 'guard.gd'),
    'extends Node\n\n\nfunc greet() -> String:\n\treturn elsewhere\n',
  );
  const forgetKept = (): void => {
    rmSync(join(rig.home, 'gdharness'), { recursive: true, force: true });
  };
  try {
    await withStdioServer(async (call) => {
      const stopped = await cacheRun(call, rig, 'steady');
      assert.match(
        text(get(stopped, 'verdict')),
        /the autoload Guard .* did not compile/,
        `the run was stopped for the autoload: ${JSON.stringify(stopped)}`,
      );
      assert.equal(keptCache(rig)?.marker, 'built', 'a run stopped for an autoload keeps its cache');

      writeFileSync(
        join(rig.project, 'project.godot'),
        readFileSync(join(rig.project, 'project.godot'), 'utf8').replace(/\[autoload\][\s\S]*?\n\n/, ''),
      );
      forgetKept();
      const failed = await cacheRun(call, rig, 'failing');
      assert.equal(get(failed, 'passed'), false, JSON.stringify(failed));
      assert.equal(keptCache(rig)?.marker, 'built', 'a run that failed keeps its cache');

      forgetKept();
      const cut = await cacheRun(call, rig, 'slow', { timeoutMs: 20_000 });
      assert.equal(get(cut, 'timedOut'), true, `the limit cut the run off: ${JSON.stringify(cut)}`);
      assert.equal(keptCache(rig)?.marker, 'built', 'a run the limit cut off keeps its cache');
    }, rig.env);
  } finally {
    sweep(rig.root);
  }
}

export async function testProjectTestRunsAtOnceEachSeedFromTheKeptCache(): Promise<void> {
  const engine = cacheEngine('project_test cache concurrent regression');
  if (engine === null) {
    return;
  }
  const rig = cacheRig(engine.gdunit, engine.godot, {
    cold: cacheProbeSuite('empty', 'write'),
    left: cacheProbeSuite('kept', 'write'),
    right: cacheProbeSuite('kept', 'write'),
  });
  try {
    await withStdioServer(async (call) => {
      const first = await cacheRun(call, rig, 'cold');
      assert.equal(get(first, 'passed'), true, JSON.stringify(first));
      const [left, right] = await Promise.all([cacheRun(call, rig, 'left'), cacheRun(call, rig, 'right')]);
      assert.deepEqual(
        [get(left, 'passed'), get(right, 'passed')],
        [true, true],
        `both started with the kept cache: ${JSON.stringify(left)} ${JSON.stringify(right)}`,
      );
      assert.equal(keptCache(rig)?.marker, 'built', 'and it is still whole');
    }, rig.env);
  } finally {
    sweep(rig.root);
  }
}

function shaderStandIn(scratch: string): string {
  const source = join(scratch, 'shader-stand-in.ts');
  const program = join(scratch, process.platform === 'win32' ? 'godot-shader.exe' : 'godot-shader');
  writeFileSync(
    source,
    [
      "import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "if (process.argv.includes('--version')) {",
      "  process.stdout.write('4.7.2.stable.custom_build\\n');",
      '  process.exit(0);',
      '}',
      "const user = process.platform === 'win32' ? process.env['APPDATA'] : process.env['XDG_DATA_HOME'];",
      "const folder = join(user ?? '', 'Godot', 'app_userdata', 'Game', 'shader_cache');",
      "const file = join(folder, 'variants.bin');",
      "const report = process.env['STANDIN_REPORT'] ?? '';",
      "writeFileSync(report + '.part', existsSync(file) ? 'seeded' : 'cold');",
      "renameSync(report + '.part', report);",
      'mkdirSync(folder, { recursive: true });',
      "writeFileSync(file, 'built');",
      'setInterval(() => undefined, 1000);',
      '',
    ].join('\n'),
  );
  const built = spawnSyncHidden(process.execPath, ['build', '--compile', source, '--outfile', program], {
    encoding: 'utf8',
  });
  assert.equal(built.status, 0, `the stand-in engine is compiled: ${built.stdout}${built.stderr}`);
  return program;
}

function hasKept(home: string): boolean {
  return (
    existsSync(home) &&
    readdirSync(home).some((entry) => !entry.includes('.') && existsSync(join(home, entry, 'kept.json')))
  );
}

async function shaderStandInRuns(
  extra: (scratch: string) => Record<string, unknown>[],
  ended: (scratch: string) => Promise<void> = () => Promise.resolve(),
): Promise<{ reports: string[]; kept: boolean; player: string }> {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-saves-cache-'));
  const before = process.env['XDG_CACHE_HOME'];
  try {
    const project = join(scratch, 'game');
    const runtime = join(scratch, 'runtime');
    const player = join(scratch, 'player');
    mkdirSync(project);
    mkdirSync(runtime);
    mkdirSync(player);
    writeFileSync(
      join(project, 'project.godot'),
      'config_version=5\n\n[application]\nconfig/name="Game"\nrun/main_scene="res://main.tscn"\n',
    );
    writeFileSync(join(project, 'main.tscn'), '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n');
    const keptHome = join(scratch, 'cache', 'gdharness', 'pipeline-caches');
    const reports: string[] = [];
    await withStdioServer(
      async (call) => {
        for (const [index, more] of extra(scratch).entries()) {
          const report = join(scratch, `report-${String(index)}`);
          const answer = await call(
            'editor_run',
            {
              projectPath: project,
              op: 'start',
              headless: true,
              runtimeWaitMs: 0,
              env: { STANDIN_REPORT: report },
              ...more,
            },
            ENGINE_CALL_TIMEOUT_MS,
          );
          assert.match(answer, /"started":\s*true/, answer);
          const deadline = Date.now() + 30_000;
          while (!existsSync(report) && Date.now() < deadline) {
            await delay(50);
          }
          reports.push(existsSync(report) ? readFileSync(report, 'utf8') : 'none');
          const stopped = await call(
            'editor_run',
            { op: 'stop', pid: Number(/"pid":\s*(\d+)/.exec(answer)?.[1]) },
            ENGINE_CALL_TIMEOUT_MS,
          );
          assert.match(stopped, /"stopped":\s*true/, stopped);
          const kept = Date.now() + 15_000;
          while (!hasKept(keptHome) && Date.now() < kept) {
            await delay(50);
          }
          await ended(scratch);
        }
      },
      {
        GODOT_PATH: shaderStandIn(scratch),
        GDHARNESS_PROJECT: project,
        GDHARNESS_RUNTIME_DIR: runtime,
        GODOT_ENGINE_SLOTS: join(scratch, 'slots'),
        GODOT_ENGINE_SLOT_COUNT: '2',
        XDG_CACHE_HOME: join(scratch, 'cache'),
        APPDATA: player,
        XDG_DATA_HOME: player,
      },
    );
    return { reports, kept: hasKept(keptHome), player };
  } finally {
    if (before === undefined) {
      delete process.env['XDG_CACHE_HOME'];
    } else {
      process.env['XDG_CACHE_HOME'] = before;
    }
    sweep(scratch);
  }
}

export async function testAGameStartedWithSavesInStartsWithTheLastGamesShaderCache(): Promise<void> {
  const { reports, kept } = await shaderStandInRuns((scratch) => [
    { savesIn: join(scratch, 'saves-a') },
    { savesIn: join(scratch, 'saves-b') },
  ]);
  assert.deepEqual(reports, ['cold', 'seeded'], 'the second fresh savesIn starts with what the first built');
  assert.ok(kept, 'the shader cache is kept');
}

export async function testAnEndedGameLeavesNoShaderCacheInItsSavesInFolder(): Promise<void> {
  const left: boolean[] = [];
  const { reports } = await shaderStandInRuns(
    (scratch) => [{ savesIn: join(scratch, 'saves') }, { savesIn: join(scratch, 'saves') }],
    async (scratch) => {
      const built = join(scratch, 'saves', 'Godot', 'app_userdata', 'Game', 'shader_cache', 'variants.bin');
      const deadline = Date.now() + 15_000;
      while (existsSync(built) && Date.now() < deadline) {
        await delay(50);
      }
      left.push(existsSync(built));
    },
  );
  assert.deepEqual(left, [false, false], 'the folder gives the cache back');
  assert.deepEqual(reports, ['cold', 'seeded'], 'the second start in the same folder is seeded');
}

export async function testAGameStartedWithoutSavesInSeedsNothingIntoThePlayersFolder(): Promise<void> {
  const { reports } = await shaderStandInRuns((scratch) => [{ savesIn: join(scratch, 'saves-a') }, {}]);
  assert.deepEqual(reports, ['cold', 'cold'], 'the players own user folder keeps its own cache');
}
