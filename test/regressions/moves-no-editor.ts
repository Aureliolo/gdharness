import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../../src/headless.js';
import { get } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { standInEngine } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { withStdioServer } from '../support/regression/stdio-server.js';
import { reservePort, ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAMoveWhoseImportFailsNamesTheFieldThatSaysWhy(): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-move-unimported-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n');
  writeFileSync(join(project, 'notes.txt'), 'kept\n');
  await withStdioServer(
    async (call) => {
      const said = await call('resource_edit', {
        op: 'move',
        projectPath: project,
        resourcePath: 'res://notes.txt',
        newPath: 'res://words.txt',
      });
      const moved: unknown = JSON.parse(said);
      assert.match(String(get(moved, 'uidTable')), /^not rebuilt: /, said);
      assert.match(
        String(get(moved, 'note')),
        /^The move itself is done: .* reported under uidTable\./,
        said,
      );
    },
    { GODOT_PATH: standInEngine() },
  ).finally(() => {
    sweep(project);
  });
}

export async function testAMoveWithNoEditorLeavesTheProjectLoading(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('move without an editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-move-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-move-engine-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Move"\nrun/main_scene="res://main.tscn"\n',
  );
  mkdirSync(join(project, 'lib'));
  writeFileSync(
    join(project, 'lib', 'told.gd'),
    'class_name Told\nextends Node\n\nconst HELPER := preload("helper.gd")\n',
  );
  writeFileSync(join(project, 'lib', 'helper.gd'), 'extends RefCounted\n');
  writeFileSync(
    join(project, 'user.gd'),
    'extends Node\n\nconst SCRIPT := preload("res://lib/told.gd")\n\nvar typed: Told = SCRIPT.new()\n',
  );
  writeFileSync(
    join(project, 'main.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://lib/told.gd" id="1_told"]\n\n[node name="Main" type="Node"]\nscript = ExtResource("1_told")\n',
  );
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const move = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name: 'resource_edit', arguments: { op: 'move', projectPath: project, ...args } },
      240_000,
    );
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    const uid = readFileSync(join(project, 'lib', 'told.gd.uid'), 'utf8');
    await server.initialize('move-engine');

    const previewed = parseTextContent(
      await move({ resourcePath: 'res://lib', newPath: 'res://code/lib', preview: true }),
    );
    assert.equal(get(previewed, 'preview'), true, JSON.stringify(previewed));
    assert.deepEqual(get(previewed, 'moved'), {
      from: 'res://lib',
      to: 'res://code/lib',
      files: 4,
      paths: [
        'res://code/lib/helper.gd',
        'res://code/lib/helper.gd.uid',
        'res://code/lib/told.gd',
        'res://code/lib/told.gd.uid',
      ],
    });
    assert.ok(
      existsSync(join(project, 'lib', 'told.gd')) && !existsSync(join(project, 'code')),
      'a preview writes nothing',
    );

    writeFileSync(join(project, 'late.gd'), 'extends Node\n');
    const moved = parseTextContent(await move({ resourcePath: 'res://lib', newPath: 'res://code/lib' }));
    assert.equal(get(moved, 'ok'), true, `the move did not settle: ${JSON.stringify(moved)}`);
    assert.ok(existsSync(join(project, 'late.gd.uid')), 'the import pass wrote one');
    assert.deepEqual(get(moved, 'writtenByImport'), ['res://late.gd.uid'], JSON.stringify(moved));
    assert.equal(get(moved, 'written'), true);
    assert.deepEqual(get(moved, 'compiled', 'failed'), [], JSON.stringify(get(moved, 'compiled')));
    assert.equal(get(moved, 'uidTable'), 'rebuilt by an import pass');
    assert.equal(
      readFileSync(join(project, 'code', 'lib', 'told.gd.uid'), 'utf8'),
      uid,
      'the UID moved with it',
    );
    assert.ok(!existsSync(join(project, 'lib')));
    const cache = readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8');
    assert.match(cache, /"class": &"Told",[\s\S]*?"path": "res:\/\/code\/lib\/told\.gd"/);
    assert.doesNotMatch(cache, /"res:\/\/lib\/told\.gd"/, 'the old path is gone from the cache');
    assert.match(readFileSync(join(project, 'main.tscn'), 'utf8'), /path="res:\/\/code\/lib\/told\.gd"/);
    assert.match(readFileSync(join(project, 'user.gd'), 'utf8'), /preload\("res:\/\/code\/lib\/told\.gd"\)/);

    const outside =
      textOf(await move({ resourcePath: 'res://main.tscn', newPath: join(project, '..', 'main.tscn') })) ??
      '';
    assert.match(outside, /outside the project/, outside);
    assert.match(
      outside,
      /Give newPath inside the project, relative to it, such as "scenes\/main\.tscn" or "res:\/\/scenes\/main\.tscn"\. The file goes only where the project is, so copy it elsewhere by hand afterwards/,
      outside,
    );
    assert.doesNotMatch(outside, /Point projectPath/, outside);
    assert.ok(existsSync(join(project, 'main.tscn')), 'and nothing was moved');
  } finally {
    await server.stop();
    sweep(project);
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}
