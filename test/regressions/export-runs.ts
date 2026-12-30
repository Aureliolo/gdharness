import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ToolResponse } from '../../src/answer-json.js';
import type { EngineRun } from '../../src/engine-run.js';
import { GameLog } from '../../src/game-log.js';
import { bakingRenderer, exportAnswer, exportPresetRefusal, writtenBeside } from '../../src/server/export.js';
import { SERVER_VERSION } from '../../src/server-version.js';
import { shippedRuntimeDigest } from '../../src/setup.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { MetProcesses } from '../support/met.js';
import { PACK_PRESET, withBlankTemplates } from '../support/regression/export-templates.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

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
    const env = withBlankTemplates(godotPath, data);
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
        '\t\t"marker": FileAccess.file_exists("res://addons/gdharness_runtime/.gdharness-version"),',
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
      'export_presets.cfg': PACK_PRESET,
      'addons/gdharness_runtime/.gdharness-version': '0.0.0\n',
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
    assert.deepEqual(
      found('release', '--export-pack'),
      {
        node: false,
        loader: false,
        runtime: false,
        editor: false,
        tests: false,
        own: true,
        marker: false,
        autoloads: [true, false, true],
      },
      "a release pack without gdharness's entry, loader or addons, and with the game's own",
    );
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
        marker: true,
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

export async function testAnExportedDebugBuildIsReadThroughItsRuntime(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('exported runtime regression skipped (Godot not found)');
    return;
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-driven-export-'));
  const games = new MetProcesses();
  let server: ServerProcess | undefined;
  try {
    const project = join(root, 'game');
    writeTree(project, {
      'project.godot':
        'config_version=5\n\n[application]\nconfig/name="DrivenExport"\nrun/main_scene="res://main.tscn"\n\n' +
        '[autoload]\n\nGdharnessRuntime="*res://gdharness/loader.gd"\n\n' +
        '[editor_plugins]\n\nenabled=PackedStringArray("res://addons/gdharness_editor/plugin.cfg")\n',
      'main.tscn':
        '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://main.gd" id="1"]\n\n' +
        '[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
      // A relative path is written into the game's working folder.
      'main.gd':
        'extends Node\n\n\nfunc _ready() -> void:\n\tFileAccess.open("working-folder.probe", FileAccess.WRITE).close()\n',
      'export_presets.cfg': PACK_PRESET,
    });
    for (const addon of ['gdharness_editor', 'gdharness_runtime']) {
      cpSync(join('src', 'godot', 'addons', addon), join(project, 'addons', addon), { recursive: true });
    }
    cpSync(join('src', 'godot', 'loader', 'loader.gd'), join(project, 'gdharness', 'loader.gd'));
    writeTree(project, {
      'addons/gdharness_runtime/.gdharness-version': `${SERVER_VERSION}\n`,
      'addons/gdharness_runtime/.gdharness-digest': `${shippedRuntimeDigest()}\n`,
    });
    // An exported game's FileAccess falls through to its working folder, here or the server's.
    const elsewhere = join(root, 'elsewhere');
    for (const folder of [elsewhere, join(root, 'builds')]) {
      writeTree(folder, { 'addons/gdharness_runtime/.gdharness-version': '99.99.99\n' });
    }

    // A pack run with the engine as the executable, since the engine legs have no export templates.
    const env = withBlankTemplates(godotPath, join(root, 'data'));
    const build = join(root, 'builds', process.platform === 'win32' ? 'game.exe' : 'game.x86_64');
    mkdirSync(dirname(build), { recursive: true });
    const engine = (args: readonly string[]): void => {
      const ran = spawnSyncHidden(godotPath, ['--headless', '--path', project, ...args], {
        encoding: 'utf8',
        env,
        timeout: 180_000,
      });
      assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
    };
    engine(['--import']);
    engine(['--export-debug', 'Pack', join(root, 'builds', 'game.pck')]);
    cpSync(godotPath, build);
    if (process.platform === 'darwin') {
      // macOS kills a binary copied out of its app bundle: its signature covers the bundle's Info.plist.
      const signed = spawnSyncHidden('codesign', ['--force', '--sign', '-', build], { encoding: 'utf8' });
      assert.equal(signed.status, 0, `${signed.stdout}${signed.stderr}`);
    }

    server = new ServerProcess({
      cwd: elsewhere,
      env: {
        GODOT_PATH: godotPath,
        GDHARNESS_PROJECT: project,
        GDHARNESS_BRIDGE_PORT: String(await reservePort()),
        GDHARNESS_LSP_PORT: String(await reservePort()),
      },
    });
    await server.initialize('regression-test');
    const talking = server;
    const call = async (name: string, args: Record<string, unknown>): Promise<unknown> =>
      parseTextContent(
        await talking.request('tools/call', { name, arguments: args }, ENGINE_CALL_TIMEOUT_MS),
      );

    const started = await call('editor_run', {
      projectPath: project,
      op: 'start',
      executable: build,
      headless: true,
      runtimeWaitMs: 60_000,
    });
    const shown = JSON.stringify(started);
    await games.meet(asNumber(get(started, 'pid'), shown));
    if (get(started, 'runtime', 'listening') !== true) {
      const ran = await call('editor_output', {});
      const transcript = text(get(started, 'transcript'));
      assert.fail(
        [
          shown,
          `It ended with exit code ${JSON.stringify(get(ran, 'exitCode'))} and signal ${JSON.stringify(get(ran, 'exitSignal'))}.`,
          `It printed: ${existsSync(transcript) ? readFileSync(transcript, 'utf8') : 'nothing'}`,
        ].join('\n'),
      );
    }
    assert.equal(get(started, 'runtime', 'addonIsStale'), undefined, shown);
    const pid = asNumber(get(started, 'runtime', 'pid'), shown);
    await games.meet(pid);
    for (const chosen of [{ projectPath: project }, { pid }]) {
      const tree = JSON.stringify(await call('runtime_inspect', { op: 'tree', depth: 1, ...chosen }));
      assert.match(tree, /"GdharnessRuntime".*"Main"/s, `${JSON.stringify(chosen)}: ${tree}`);
    }
    assert.ok(
      existsSync(join(root, 'builds', 'working-folder.probe')),
      'the game runs in the folder of its build',
    );
    const status = await call('editor_status', {});
    assert.deepEqual(
      asArray(get(status, 'game', 'runtimes')).map((game) => get(game, 'addonVersion')),
      [SERVER_VERSION],
      JSON.stringify(status),
    );
    const stopped = await call('editor_run', { projectPath: project, op: 'stop' });
    assert.equal(get(stopped, 'stopped'), true, JSON.stringify(stopped));
    assert.equal(await games.gone(pid, 15_000), true, `stop ended it: ${JSON.stringify(stopped)}`);
  } finally {
    await games.end();
    await server?.stop();
    sweep(root);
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

    // Only Windows has a hidden desktop to draw on, so elsewhere the export is refused without showWindow.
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
      const allowed = await exported({ showWindow: true });
      assert.match(allowed, /^GODOT_PATH is set to .*gdharness-no-such-godot/, allowed);
    }
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}
