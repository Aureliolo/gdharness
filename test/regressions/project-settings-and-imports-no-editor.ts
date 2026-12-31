import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, asString, get } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAProjectsFilesAndLayersAreNamedWithNoEditor(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('project files and layers regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-named-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-named-rt-'));
  writeTree(project, {
    'project.godot':
      '; Engine configuration file.\n; The icon was "res://old_icon.png".\nconfig_version=5\n\n[application]\n\nconfig/name="Named"\nrun/main_scene="res://main.tscn"\n',
    'main.tscn':
      '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n\n[node name="Hero" type="CharacterBody2D" parent="."]\n',
    'text/strings.csv': 'keys,en,de\nGREETING,Hello,Hallo\n',
    'shaders/blur.glsl': '#[compute]\n#version 450\nlayout(local_size_x = 1) in;\nvoid main() {}\n',
  });
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const setting = async (name: string, value: unknown): Promise<JsonRpcMessage> =>
    await call('project_settings', { op: 'set', setting: name, value });
  const references = async (): Promise<string[]> => {
    const read = await call('project_info', { include: ['validation'] });
    const issues = asArray(get(parseTextContent(read), 'validation', 'issues'), 'validation issues');
    return issues
      .filter((issue) => get(issue, 'check') === 'references')
      .map((issue) => asString(get(issue, 'message'), 'a validation issue message'));
  };
  const statusOf = async (path: string): Promise<unknown> =>
    get(parseTextContent(await call('project_import', { op: 'status', resourcePath: path })), 'resources', 0);
  try {
    await server.initialize('regression-test');
    assert.deepEqual(await references(), [], 'nothing missing before a setting names anything');

    const folder = await setting('editor/script/templates_search_path', 'res://shaders');
    assert.equal(get(parseTextContent(folder), 'saved'), true, textOf(folder) ?? '');
    assert.equal(get(parseTextContent(folder), 'missing_files'), undefined, textOf(folder) ?? '');

    const translations = await setting('internationalization/locale/translations', [
      'res://text/strings.en.translation',
      'res://text/strings.de.translation',
    ]);
    assert.deepEqual(
      get(parseTextContent(translations), 'missing_files'),
      ['res://text/strings.en.translation', 'res://text/strings.de.translation'],
      textOf(translations) ?? '',
    );
    assert.equal(
      get(parseTextContent(translations), 'note'),
      'res://text/strings.en.translation, res://text/strings.de.translation do not exist, and the engine reports them on every boot until they do. project_import reimport makes the translation files from res://text/strings.csv.',
    );
    const texts = await setting('internationalization/locale/translations', ['res://text/strings.de.tres']);
    assert.equal(
      get(parseTextContent(texts), 'note'),
      'res://text/strings.de.tres does not exist, and the engine reports it on every boot until it does. The engine cannot load res://text/strings.de.tres as the game starts: it reports "No loader found" for a .tres translation, and the game shows its keys. The same translation saved as .res loads, as does one imported from a .csv or .po. resource_edit create writes a Translation to a .res path.',
      textOf(texts) ?? '',
    );
    const checked = await call('project_info', { include: ['validation', 'health'] });
    const issues = asArray(get(parseTextContent(checked), 'validation', 'issues'), 'validation issues');
    assert.deepEqual(
      issues.filter((issue) => get(issue, 'check') === 'translations').map((issue) => get(issue, 'message')),
      [
        'The engine cannot load res://text/strings.de.tres as the game starts: it reports "No loader found" for a .tres translation, and the game shows its keys. The same translation saved as .res loads, as does one imported from a .csv or .po',
      ],
      textOf(checked) ?? '',
    );
    assert.match(
      textOf(checked) ?? '',
      /"details":\s*\[[^\]]*No loader found/,
      'and health counts it under its configuration',
    );
    await setting('internationalization/locale/translations', [
      'res://text/strings.en.translation',
      'res://text/strings.de.translation',
    ]);
    const ghost = await setting('autoload/Ghost', '*res://ghost.gd');
    assert.equal(
      get(parseTextContent(ghost), 'note'),
      'res://ghost.gd does not exist, and the engine reports it on every boot until it does.',
      textOf(ghost) ?? '',
    );
    await setting('application/run/main_scene', 'res://gone.tscn');
    assert.deepEqual(await references(), [
      'res://ghost.gd does not exist, and res://project.godot refers to it',
      'res://text/strings.de.translation does not exist, and res://project.godot refers to it',
      'res://text/strings.en.translation does not exist, and res://project.godot refers to it',
    ]);
    await call('project_settings', { op: 'unset', setting: 'autoload/Ghost' });
    await setting('application/run/main_scene', 'res://main.tscn');

    const fixture: ProjectFilesFixture = { call, setting, references, statusOf, project };
    await settingsThatNameFilesNotYetThere(fixture);
    await aBlendFileStopsTheImportPassUntilItIsLeftOut(fixture);
    await layerMasksReadWithTheProjectsLayerNames(fixture);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

interface ProjectFilesFixture {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  setting: (name: string, value: unknown) => Promise<JsonRpcMessage>;
  references: () => Promise<string[]>;
  statusOf: (path: string) => Promise<unknown>;
  project: string;
}

async function settingsThatNameFilesNotYetThere(fixture: ProjectFilesFixture): Promise<void> {
  const { call, setting, references, statusOf, project } = fixture;
  for (const [name, value, path] of [
    ['gdharness/tests/not_searched', ['res://tests/timing'], 'res://tests/timing'],
    ['application/config/icon', 'res://gone_icon.png', 'res://gone_icon.png'],
  ] as const) {
    const unread = await setting(name, value);
    assert.deepEqual(get(parseTextContent(unread), 'missing_files'), [path], textOf(unread) ?? '');
    assert.equal(get(parseTextContent(unread), 'note'), `${path} does not exist.`, textOf(unread) ?? '');
    await call('project_settings', { op: 'unset', setting: name });
  }
  const layout = await setting('audio/buses/default_bus_layout', 'res://buses.tres');
  assert.equal(
    get(parseTextContent(layout), 'note'),
    'res://buses.tres does not exist. resource_edit create makes res://buses.tres.',
    textOf(layout) ?? '',
  );
  await call('project_settings', { op: 'unset', setting: 'audio/buses/default_bus_layout' });

  assert.equal(get(await statusOf('res://text/strings.csv'), 'status'), 'needs_reimport');
  const imported = await call('project_import', { op: 'reimport' });
  assert.deepEqual(
    get(parseTextContent(imported), 'reimported'),
    ['res://shaders/blur.glsl', 'res://text/strings.csv'],
    textOf(imported) ?? '',
  );
  assert.ok(existsSync(join(project, 'text', 'strings.de.translation')), 'the import made the translations');
  assert.deepEqual(await references(), [], 'and once they are made nothing is missing');
  const translated = parseTextContent(
    await call('resource_edit', { op: 'read', resourcePath: 'res://text/strings.de.translation' }),
  );
  assert.equal(
    get(translated, 'messagesNote'),
    'An OptimizedTranslation keeps a hash of each key rather than the key, so it lists no messages. res://text/strings.csv, which it was imported from, holds them.',
    JSON.stringify(translated),
  );
}

async function aBlendFileStopsTheImportPassUntilItIsLeftOut(fixture: ProjectFilesFixture): Promise<void> {
  const { call, setting, statusOf, project } = fixture;
  rmSync(join(project, 'text', 'strings.csv.import'));
  writeFileSync(join(project, 'model.blend'), 'not really a blend\n');
  assert.equal(
    get(await statusOf('res://model.blend'), 'reason'),
    'the engine imports .blend files through Blender, which it finds through the editor setting filesystem/import/blender/blender_path. An editor with it set imports them on its scan. An import pass with it unset stops at the first one and imports nothing, and setting filesystem/import/blender/enabled to false has the engine leave them unimported',
  );
  const stopped = await call('project_import', { op: 'reimport' });
  assert.ok(
    (textOf(stopped) ?? '').includes(
      'the import pass stopped at a .blend file and imported nothing: the engine imports .blend files through Blender, which the editor setting filesystem/import/blender/blender_path names, and here it names none. Set it in an editor, or set the project setting filesystem/import/blender/enabled to false with project_settings set, which has the engine leave .blend files unimported.',
    ),
    textOf(stopped) ?? '',
  );
  assert.ok(!existsSync(join(project, 'text', 'strings.csv.import')), 'and nothing was imported');
  await setting('filesystem/import/blender/enabled', false);
  const past = await call('project_import', { op: 'reimport' });
  assert.deepEqual(get(parseTextContent(past), 'reimported'), ['res://text/strings.csv'], textOf(past) ?? '');
  assert.equal(
    get(await statusOf('res://model.blend'), 'reason'),
    'the project sets filesystem/import/blender/enabled to false, so the engine leaves them unimported',
  );
}

async function layerMasksReadWithTheProjectsLayerNames(fixture: ProjectFilesFixture): Promise<void> {
  const { call, setting, project } = fixture;
  await setting('layer_names/2d_physics/layer_1', 'World');
  await setting('layer_names/2d_physics/layer_2', 'Player');
  const node = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await call('scene_node', { scenePath: 'res://main.tscn', nodePath: 'Hero', ...args });
  await node({ op: 'set', properties: { collision_layer: 2, collision_mask: 5 } });
  const read = await node({ op: 'get' });
  assert.deepEqual(
    get(parseTextContent(read), 'layers'),
    {
      collision_layer: [{ layer: 2, name: 'Player' }],
      collision_mask: [{ layer: 1, name: 'World' }, { layer: 3 }],
    },
    textOf(read) ?? '',
  );
  const before = readFileSync(join(project, 'main.tscn'), 'utf8');
  const past32 = await node({ op: 'set', properties: { collision_layer: 2 ** 32 } });
  assert.equal(
    textOf(past32),
    'CharacterBody2D.collision_layer was given 4294967296 and holds 0 after it was set: it is a mask of the 2d_physics layers, one bit each from layer 1 (1) to layer 32 (2147483648), so it takes 0 to 4294967295 and the engine keeps only those bits. Nothing was written.',
  );
  assert.equal(readFileSync(join(project, 'main.tscn'), 'utf8'), before, 'and the scene is as it was');
}
