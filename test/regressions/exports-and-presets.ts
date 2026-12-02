import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ToolResponse } from '../../src/answer-json.js';
import type { EngineRun } from '../../src/engine-run.js';
import { GameLog } from '../../src/game-log.js';
import { bakingRenderer, exportAnswer, exportPresetRefusal, writtenBeside } from '../../src/server/export.js';
import { spawnSyncHidden } from '../../src/spawn.js';
import { containedEngine } from '../support/contained-engine.js';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { contentOf, parseTextContent, textOf } from '../support/json-rpc.js';
import { solidPng } from '../support/png.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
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
