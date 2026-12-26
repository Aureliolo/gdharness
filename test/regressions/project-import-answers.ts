import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { uidsLeftNote } from '../../src/server/reimport.js';
import { asArray, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { solidPng } from '../support/png.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { withAPlayingEditor } from '../support/regression/playing-editor.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testRefreshingUidsMakesTheSidecarAndWritesNoScene(): Promise<void> {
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
    const scene =
      '[gd_scene load_steps=2 format=3 uid="uid://b3gdharnessuids"]\n\n' +
      '[ext_resource type="Script" path="res://hero.gd" id="1_hero"]\n\n' +
      '[node name="Main" type="Node2D"]\n' +
      'script = ExtResource("1_hero")\n';
    writeFileSync(join(project, 'main.tscn'), scene);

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
