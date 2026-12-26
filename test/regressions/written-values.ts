import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../../src/headless.js';
import { autoloadIsOurs } from '../../src/setup.js';
import { asArray, asNumber, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { writeTree } from '../support/regression/scene-trees.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testParametersReachTheEngine(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('engine parameter regression skipped (Godot not found)');
    return;
  }

  const projectDir = mkdtempSync(join(tmpdir(), 'gdharness-engine-params-'));
  try {
    writeFileSync(
      join(projectDir, 'project.godot'),
      '; Engine configuration file.\nconfig_version=5\n\n[application]\nconfig/name="ParamsRegression"\n',
    );
    mkdirSync(join(projectDir, 'chain'));
    writeFileSync(join(projectDir, 'chain', 'leaf.gd'), 'extends Node\n');
    writeFileSync(
      join(projectDir, 'chain', 'middle.gd'),
      'extends Node\n\nconst Leaf = preload("res://chain/leaf.gd")\n',
    );
    writeFileSync(
      join(projectDir, 'chain', 'top.gd'),
      'extends Node\n\nconst Middle = preload("res://chain/middle.gd")\n',
    );

    await withStdioServer(
      async (call) => {
        const updated = await call(
          'project_settings',
          {
            projectPath: projectDir,
            op: 'set',
            setting: 'fixture/anchor',
            value: { _type: 'Vector2', x: 3, y: 4 },
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.equal(get(JSON.parse(updated), 'saved'), true, updated);
        const written = readFileSync(join(projectDir, 'project.godot'), 'utf8');
        assert.match(
          written,
          /\[fixture\]\s+anchor=Vector2\(3, 4\)/,
          `the tagged value should land as an engine value:\n${written}`,
        );

        const namesAt = async (depth: number): Promise<string[]> => {
          const answer = await call(
            'project_dependencies',
            { projectPath: projectDir, resourcePath: 'chain/top.gd', depth },
            ENGINE_CALL_TIMEOUT_MS,
          );
          const walk: unknown = JSON.parse(answer);
          const names: string[] = [];
          const collect = (entries: unknown): void => {
            for (const entry of asArray(entries)) {
              names.push(text(get(entry, 'path')));
              collect(get(entry, 'dependencies') ?? []);
            }
          };
          collect(get(walk, 'dependencies', 'res://chain/top.gd'));
          return names;
        };

        const shallow = await namesAt(1);
        assert.ok(shallow.includes('res://chain/middle.gd'), `depth 1 reaches middle: ${shallow.join(', ')}`);
        assert.ok(
          !shallow.includes('res://chain/leaf.gd'),
          `depth 1 stops before leaf: ${shallow.join(', ')}`,
        );

        const deep = await namesAt(3);
        assert.ok(deep.includes('res://chain/leaf.gd'), `depth 3 reaches leaf: ${deep.join(', ')}`);

        const complaint = async (detail: string): Promise<unknown> =>
          JSON.parse(
            await call(
              'project_info',
              { projectPath: projectDir, include: ['validation'], detail },
              ENGINE_CALL_TIMEOUT_MS,
            ),
          );
        const finding = (report: unknown): unknown =>
          asArray(get(report, 'validation', 'issues')).find((issue) => get(issue, 'check') === 'main_scene');
        const summarised = finding(await complaint('summary'));
        const full = finding(await complaint('full'));
        assert.ok(summarised, 'a project with no main scene should be an issue at either detail');
        assert.equal(get(summarised, 'suggestion'), undefined, 'summary should stop at the finding');
        assert.match(text(get(full, 'suggestion')), /Main Scene/, 'and full should say what to do');

        const presets: unknown = JSON.parse(
          await call('project_export', { projectPath: projectDir, op: 'list' }, ENGINE_CALL_TIMEOUT_MS),
        );
        assert.equal(get(presets, 'presets_file_exists'), false, JSON.stringify(presets));
        assert.match(text(get(presets, 'note')), /No export_presets\.cfg/);

        // With no main scene the engine blocks on a modal box rather than exit.
        const noScene = await call(
          'editor_run',
          { projectPath: projectDir, op: 'check' },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.match(noScene, /no main scene/, `a project with nothing to run is refused: ${noScene}`);

        writeFileSync(
          join(projectDir, 'main.tscn'),
          '[gd_scene format=3]\n\n[node name="Main" type="Node"]\n',
        );
        const chosen = await call(
          'project_settings',
          { projectPath: projectDir, op: 'set_main_scene', scenePath: 'main.tscn' },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.equal(get(JSON.parse(chosen), 'new_main_scene'), 'res://main.tscn', chosen);
        const clean: unknown = JSON.parse(
          await call('editor_run', { projectPath: projectDir, op: 'check' }, ENGINE_CALL_TIMEOUT_MS),
        );
        assert.equal(get(clean, 'booted'), true, `a bare project boots clean: ${JSON.stringify(clean)}`);
        assert.equal(get(clean, 'exitCode'), 0);
        assert.equal(get(clean, 'errors'), 0);
        assert.equal(get(clean, 'hung'), false);

        const bus: unknown = JSON.parse(
          await call(
            'project_settings',
            { projectPath: projectDir, op: 'add_audio_bus', busName: 'Music' },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(get(bus, 'bus', 'name'), 'Music', JSON.stringify(bus));
        const busIndex = asNumber(get(bus, 'bus', 'index'));
        const quieter: unknown = JSON.parse(
          await call(
            'project_settings',
            { projectPath: projectDir, op: 'set_audio_bus_volume', busIndex, volumeDb: -6 },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.equal(get(quieter, 'bus', 'name'), 'Music', JSON.stringify(quieter));
        const muted: unknown = JSON.parse(
          await call(
            'project_settings',
            {
              projectPath: projectDir,
              op: 'set_audio_bus_volume',
              busIndex,
              mute: true,
              bypassEffects: true,
            },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        assert.deepEqual(
          ['volume_db', 'mute', 'solo', 'bypass_effects'].map((field) => get(muted, 'bus', field)),
          [-6, true, false, true],
          JSON.stringify(muted),
        );
        assert.match(
          await call(
            'project_settings',
            { projectPath: projectDir, op: 'set_audio_bus_volume', busIndex },
            ENGINE_CALL_TIMEOUT_MS,
          ),
          /Give volumeDb, mute, solo or bypassEffects: nothing to set was given\./,
        );
        const jump = await call(
          'project_settings',
          {
            projectPath: projectDir,
            op: 'add_input_action',
            actionName: 'jump',
            events: [{ type: 'key', keycode: 'Space' }],
          },
          ENGINE_CALL_TIMEOUT_MS,
        );
        assert.equal(get(JSON.parse(jump), 'events_count'), 1, jump);
        const listed: unknown = JSON.parse(
          await call(
            'project_info',
            { projectPath: projectDir, include: ['audio_buses', 'input_actions'] },
            ENGINE_CALL_TIMEOUT_MS,
          ),
        );
        const actions = asArray(get(listed, 'input_actions', 'actions'));
        assert.deepEqual(
          actions.map((entry) => [get(entry, 'name'), get(entry, 'events', 0, 'keycode')]),
          [['jump', 32]],
          `the action a fresh process reads is the one written, and no engine action is left at its default:\n${JSON.stringify(listed, null, 2)}`,
        );
        const music = asArray(get(listed, 'audio_buses', 'buses')).find(
          (entry) => get(entry, 'name') === 'Music',
        );
        assert.ok(music, `the bus is still there in a fresh process:\n${JSON.stringify(listed, null, 2)}`);
        assert.equal(asNumber(get(music, 'volume_db')), -6, 'and so is its volume');
        assert.deepEqual(
          ['mute', 'solo', 'bypass_effects'].map((field) => get(music, field)),
          [true, false, true],
          `and its toggles: ${JSON.stringify(music)}`,
        );
        assert.equal(get(listed, 'mainScene'), 'res://main.tscn');

        writeFileSync(
          join(projectDir, 'broken.gd'),
          'extends Node\n\nfunc _ready() -> void:\n\tthis is not gdscript\n',
        );
        writeFileSync(
          join(projectDir, 'project.godot'),
          `${readFileSync(join(projectDir, 'project.godot'), 'utf8')}\n[autoload]\n\nBroken="*res://broken.gd"\n`,
        );
        const broken: unknown = JSON.parse(
          await call('editor_run', { projectPath: projectDir, op: 'check' }, ENGINE_CALL_TIMEOUT_MS),
        );
        assert.equal(
          get(broken, 'booted'),
          false,
          `a broken autoload fails the boot: ${JSON.stringify(broken)}`,
        );
        assert.ok(asNumber(get(broken, 'errors')) > 0, 'the parse error is counted');
        const mentions = asArray(get(broken, 'entries')).filter(
          (entry) =>
            get(entry, 'severity') === 'error' &&
            [text(get(entry, 'text')), ...asArray(get(entry, 'detail')).map(text)].some((line) =>
              line.includes('broken.gd'),
            ),
        );
        assert.ok(mentions.length > 0, `the error names the script:\n${JSON.stringify(broken, null, 2)}`);
      },
      { GODOT_PATH: godotPath },
    );
  } finally {
    sweep(projectDir);
  }
}

export function testOnlyOurOwnAutoloadIsRewritten(): void {
  assert.equal(autoloadIsOurs('res://gdharness/loader.gd'), true, 'the loader gdharness writes');
  assert.equal(
    autoloadIsOurs('res://addons/gdharness_runtime/runtime_autoload.gd'),
    true,
    'and the old entry',
  );
  assert.equal(autoloadIsOurs(null), true, 'nothing registered is ours to register');
  assert.equal(
    autoloadIsOurs('res://boot/gdharness_loader.gd'),
    false,
    'a project that brings the runtime up its own way owns that line',
  );
  assert.equal(
    autoloadIsOurs('res://addons/gdharness_runtime/runtime_autoload.gd.uid'),
    false,
    'and a path that merely starts the same is not the same path',
  );
}

export async function testANullTakesAMetadataEntryOff(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('metadata removal regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-meta-off-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-meta-off-rt-'));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="MetaOff"\n',
    'widget.tscn':
      '[gd_scene format=3]\n\n[node name="Widget" type="Node2D"]\nmetadata/_stale = []\nmetadata/kept = 3\n',
    'stats.tres':
      '[gd_resource type="Resource" format=3]\n\n[resource]\nmetadata/old = "x"\nmetadata/kept = 4\n',
  });
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (tool: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name: tool, arguments: { projectPath: project, ...args } }, 240_000);
  const answered = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    const answer = await call(tool, args);
    assert.notEqual(get(answer, 'result', 'isError'), true, textOf(answer) ?? JSON.stringify(answer));
    return parseTextContent(answer);
  };
  const file = (name: string): string => readFileSync(join(project, name), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('regression-test');

    const set = await answered('scene_node', {
      op: 'set',
      scenePath: 'widget.tscn',
      nodePath: '.',
      properties: { 'metadata/_stale': null, 'metadata/kept': 5 },
    });
    assert.deepEqual(get(set, 'metadataRemoved'), ['metadata/_stale'], JSON.stringify(set));
    assert.deepEqual(get(set, 'properties'), { 'metadata/kept': 5 }, JSON.stringify(set));
    assert.equal(get(set, 'alsoChanged'), undefined, JSON.stringify(set));
    assert.doesNotMatch(file('widget.tscn'), /_stale/, file('widget.tscn'));
    assert.match(file('widget.tscn'), /metadata\/kept = 5\n/, file('widget.tscn'));

    const modified = await answered('resource_edit', {
      op: 'modify',
      resourcePath: 'res://stats.tres',
      properties: { 'metadata/old': null },
    });
    assert.deepEqual(get(modified, 'metadataRemoved'), ['metadata/old'], JSON.stringify(modified));
    assert.doesNotMatch(file('stats.tres'), /metadata\/old/, file('stats.tres'));
    assert.match(file('stats.tres'), /metadata\/kept = 4\n/, file('stats.tres'));

    const added = await answered('scene_node', {
      op: 'set',
      scenePath: 'widget.tscn',
      nodePath: '.',
      properties: {
        'metadata/count': 2,
        'metadata/tags': ['a', 'b'],
        'metadata/at': { _type: 'Vector2', x: 1, y: 2 },
      },
    });
    assert.deepEqual(
      get(added, 'properties'),
      { 'metadata/count': 2, 'metadata/tags': ['a', 'b'], 'metadata/at': { _type: 'Vector2', x: 1, y: 2 } },
      JSON.stringify(added),
    );
    assert.equal(get(added, 'metadataRemoved'), undefined, JSON.stringify(added));
    assert.equal(get(added, 'alsoChanged'), undefined, JSON.stringify(added));
    assert.match(file('widget.tscn'), /metadata\/count = 2\n/, file('widget.tscn'));
    assert.match(file('widget.tscn'), /metadata\/tags = \["a", "b"\]\n/, file('widget.tscn'));
    assert.match(file('widget.tscn'), /metadata\/at = Vector2\(1, 2\)\n/, file('widget.tscn'));
    const read = await answered('scene_node', { op: 'get', scenePath: 'widget.tscn', nodePath: '.' });
    assert.equal(get(read, 'properties', 'metadata/count'), 2, JSON.stringify(read));
    const tagged = await answered('scene_node', {
      op: 'set',
      scenePath: 'widget.tscn',
      nodePath: '.',
      properties: {
        'metadata/whole': { _type: 'int', value: 6 },
        'metadata/ratio': { _type: 'float', value: 2 },
      },
    });
    assert.deepEqual(
      get(tagged, 'properties'),
      { 'metadata/whole': 6, 'metadata/ratio': 2 },
      JSON.stringify(tagged),
    );
    assert.match(file('widget.tscn'), /metadata\/whole = 6\n/, file('widget.tscn'));
    assert.match(file('widget.tscn'), /metadata\/ratio = 2\.0\n/, file('widget.tscn'));
    const shaped = await call('scene_node', {
      op: 'set',
      scenePath: 'widget.tscn',
      nodePath: '.',
      properties: { 'metadata/kept': { value: 7 } },
    });
    assert.equal(get(shaped, 'result', 'isError'), true, textOf(shaped) ?? JSON.stringify(shaped));
    assert.match(file('widget.tscn'), /metadata\/kept = 5\n/, file('widget.tscn'));

    const made = await answered('resource_edit', {
      op: 'modify',
      resourcePath: 'res://stats.tres',
      properties: { 'metadata/fresh': 'y' },
    });
    assert.deepEqual(get(made, 'properties'), { 'metadata/fresh': 'y' }, JSON.stringify(made));
    assert.match(file('stats.tres'), /metadata\/fresh = "y"\n/, file('stats.tres'));
    await answered('resource_edit', {
      op: 'create',
      resourcePath: 'made.tres',
      resourceType: 'Resource',
      properties: { 'metadata/a': 1, 'metadata/b': 'two' },
    });
    assert.match(file('made.tres'), /metadata\/a = 1\nmetadata\/b = "two"\n/, file('made.tres'));

    const before = file('widget.tscn');
    const absent = await call('scene_node', {
      op: 'set',
      scenePath: 'widget.tscn',
      nodePath: '.',
      properties: { 'metadata/kept': 9, 'metadata/absent': null },
    });
    assert.equal(
      textOf(absent),
      'Node2D has no metadata entry absent, so there is nothing to remove. None of the 2 properties given was written.',
    );
    const unnamed = await call('scene_node', {
      op: 'set',
      scenePath: 'widget.tscn',
      nodePath: '.',
      properties: { 'metadata/2nd': 1 },
    });
    assert.equal(
      textOf(unnamed),
      'metadata/2nd is not a name a metadata entry can have: letters, digits and underscores, not starting with a digit.',
    );
    assert.equal(file('widget.tscn'), before);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

export async function testAWholeNumberInAnUntypedDictionaryKeepsItsType(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('untyped numbers regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-untyped-numbers-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-untyped-numbers-rt-'));
  writeTree(project, {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="UntypedNumbers"\n',
    'sample.gd':
      'extends Node\n\n@export var sample: Dictionary = {}\n@export var copy: Dictionary = {}\n' +
      '@export var counts: Array[int] = []\n@export var ratios: Array[float] = []\n' +
      '@export var marks: Array = []\n@export_storage var loose = 1.5\n@export_storage var empty\n',
    'sample.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://sample.gd" id="1_s"]\n\n' +
      '[node name="Sample" type="Node"]\nscript = ExtResource("1_s")\n' +
      'sample = {\n"lines": 7,\n"ratio": 7.0,\n"rows": [["186", false, 1, 2.0]]\n}\n' +
      'counts = Array[int]([1, 2])\nratios = Array[float]([1.0, 2.5])\nmarks = [3, 3.0, 2.5, [4.0]]\n' +
      'loose = 7.0\n',
  });
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const answered = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
    const answer = await server.request(
      'tools/call',
      { name: tool, arguments: { projectPath: project, ...args } },
      240_000,
    );
    assert.notEqual(get(answer, 'result', 'isError'), true, textOf(answer) ?? JSON.stringify(answer));
    return parseTextContent(answer);
  };
  const file = (): string => readFileSync(join(project, 'sample.tscn'), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('regression-test');

    const read = await answered('scene_node', { op: 'get', scenePath: 'sample.tscn', nodePath: '.' });
    const sample = get(read, 'properties', 'sample');
    assert.deepEqual(
      sample,
      {
        lines: 7,
        ratio: { _type: 'float', value: 7 },
        rows: [['186', false, 1, { _type: 'float', value: 2 }]],
      },
      JSON.stringify(read),
    );
    assert.deepEqual(get(read, 'properties', 'counts'), [1, 2], JSON.stringify(read));
    assert.deepEqual(get(read, 'properties', 'ratios'), [1, 2.5], JSON.stringify(read));
    const marks = get(read, 'properties', 'marks');
    assert.deepEqual(
      marks,
      [3, { _type: 'float', value: 3 }, 2.5, [{ _type: 'float', value: 4 }]],
      JSON.stringify(read),
    );

    await answered('scene_node', {
      op: 'set',
      scenePath: 'sample.tscn',
      nodePath: '.',
      properties: { copy: sample, marks },
    });
    assert.match(file(), /^marks = \[3, 3\.0, 2\.5, \[4\.0\]\]$/m, file());
    const saved = file();
    const copied = /^copy = \{\n([^}]*)\}\n/m.exec(saved)?.[1];
    assert.equal(copied, '"lines": 7,\n"ratio": 7.0,\n"rows": [["186", false, 1, 2.0]]\n', saved);

    await answered('scene_node', {
      op: 'set',
      scenePath: 'sample.tscn',
      nodePath: '.',
      properties: { copy: { n: 3, half: 0.5, list: [4, { _type: 'float', value: 4 }] } },
    });
    const bare = (/^copy = \{\n([^}]*)\}\n/m.exec(file())?.[1] ?? '').split(/,?\n/).filter(Boolean);
    assert.deepEqual(bare.toSorted(), ['"half": 0.5', '"list": [4, 4.0]', '"n": 3'], file());

    assert.equal(get(read, 'properties', 'loose'), 7, JSON.stringify(read));
    await answered('scene_node', {
      op: 'set',
      scenePath: 'sample.tscn',
      nodePath: '.',
      properties: { loose: 9, empty: 3 },
    });
    assert.deepEqual(
      [/^loose = (.*)$/m.exec(file())?.[1], /^empty = (.*)$/m.exec(file())?.[1]],
      ['9.0', '3'],
      file(),
    );
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}

export async function testATypedSettingKeepsItsType(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('typed setting regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-typed-setting-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-typed-setting-rt-'));
  writeTree(project, {
    'project.godot':
      'config_version=5\n\n[application]\n\nconfig/name="TypedSetting"\n\n[gdunit4]\n\n' +
      'hooks/session_hooks=Dictionary[String, bool]({\n"res://a.gd": true\n})\n' +
      'hooks/order=Array[int]([1, 2])\n',
  });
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
      { name: 'project_settings', arguments: { projectPath: project, op: 'set', ...args } },
      240_000,
    );
  const settings = (): string => readFileSync(join(project, 'project.godot'), 'utf8');
  try {
    await server.initialize('regression-test');

    const hooks = await call({
      setting: 'gdunit4/hooks/session_hooks',
      value: { 'res://a.gd': true, 'res://b.gd': true },
    });
    assert.notEqual(get(hooks, 'result', 'isError'), true, textOf(hooks) ?? JSON.stringify(hooks));
    assert.match(
      settings(),
      /^hooks\/session_hooks=Dictionary\[String, bool\]\(\{\n"res:\/\/a\.gd": true,\n"res:\/\/b\.gd": true\n\}\)$/m,
      settings(),
    );

    const order = await call({ setting: 'gdunit4/hooks/order', value: [3, 4] });
    assert.notEqual(get(order, 'result', 'isError'), true, textOf(order) ?? JSON.stringify(order));
    assert.match(settings(), /^hooks\/order=Array\[int\]\(\[3, 4\]\)$/m, settings());

    const before = settings();
    const misfit = await call({ setting: 'gdunit4/hooks/session_hooks', value: { 'res://c.gd': 'yes' } });
    assert.equal(
      textOf(misfit),
      'gdunit4/hooks/session_hooks holds a Dictionary[String, bool], and "yes" does not fit it, so nothing was written.',
    );
    assert.equal(settings(), before);
  } finally {
    await server.stop();
    sweep(project);
    sweep(runtimeDir);
  }
}
