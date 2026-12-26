import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { createProject } from '../support/engine/project.js';
import { runOperation, runRefusedOperation, runScript } from '../support/engine/scripts.js';
import { asArray, asString, get } from '../support/json.js';
import { solidPng } from '../support/png.js';
import { sweep } from '../support/sweep.js';

export function testAnImportIsJudgedByWhatItWasBuiltFrom(godotPath: string, _projectDir: string): void {
  const dir = createProject(godotPath);
  const operation = (name: string, params: unknown): unknown => runOperation(godotPath, dir, name, params);
  const importAll = (): void => {
    const run = spawnSyncHidden(godotPath, ['--headless', '--path', dir, '--import'], {
      encoding: 'utf8',
      timeout: 180_000,
    });
    assert.equal(run.status, 0, `the project should import: ${run.stdout}\n${run.stderr}`);
  };
  const statusOf = (resource: string): unknown =>
    get(operation('get_import_status', { resource_path: resource }), 'resources', 0);
  try {
    mkdirSync(join(dir, 'models', 'tex'), { recursive: true });
    const wall = join(dir, 'models', 'tex', 'wall.png');
    writeFileSync(wall, solidPng(200, 40, 40));
    writeFileSync(join(dir, 'models', 'hut.gltf'), JSON.stringify(triangleUsing('tex/wall.png')));
    writeFileSync(join(dir, 'models', 'shack.gltf'), JSON.stringify(triangleUsing('tex/later.png')));
    writeFileSync(join(dir, 'models', 'tex', 'stone.png'), solidPng(120, 120, 120));
    mkdirSync(join(dir, 'materials'));
    const material = (image: string): string =>
      `[gd_resource type="StandardMaterial3D" load_steps=2 format=3]\n\n[ext_resource type="Texture2D" path="res://models/tex/${image}" id="1"]\n\n[resource]\nalbedo_texture = ExtResource("1")\n`;
    writeFileSync(join(dir, 'materials', 'trim.tres'), material('wall.png'));
    writeFileSync(join(dir, 'materials', 'stone.tres'), material('stone.png'));
    writeFileSync(join(dir, 'models', 'shed.gltf'), JSON.stringify(triangleUsing('tex/wall.png')));
    writeFileSync(
      join(dir, 'models', 'shed.gltf.import'),
      '[remap]\n\nimporter="scene"\ntype="PackedScene"\n\n[params]\n\n_subresources={\n"materials": {\n"Trim": {\n"use_external/enabled": true,\n"use_external/path": "res://materials/trim.tres"\n}\n}\n}\n',
    );
    writeFileSync(
      join(dir, 'kit_import.gd'),
      '@tool\nextends EditorScenePostImport\n\n\nfunc _post_import(scene: Node) -> Object:\n\tvar swapped: Material = load("res://materials/stone.tres")\n\tfor found: Node in scene.find_children("*", "MeshInstance3D", true, false):\n\t\tvar mesh: MeshInstance3D = found as MeshInstance3D\n\t\tmesh.mesh.surface_set_material(0, swapped)\n\treturn scene\n',
    );
    writeFileSync(join(dir, 'models', 'kit.gltf'), JSON.stringify(triangleUsing('tex/wall.png')));
    writeFileSync(
      join(dir, 'models', 'kit.gltf.import'),
      '[remap]\n\nimporter="scene"\ntype="PackedScene"\n\n[params]\n\nimport_script/path="res://kit_import.gd"\n',
    );
    writeFileSync(join(dir, 'models', 'barn.gltf'), JSON.stringify(triangleUsing('tex/wall.png', 'Barn')));
    mkdirSync(join(dir, 'meshes'));
    writeFileSync(
      join(dir, 'models', 'barn.gltf.import'),
      '[remap]\n\nimporter="scene"\ntype="PackedScene"\n\n[params]\n\n_subresources={\n"meshes": {\n"barn_Barn": {\n"save_to_file/enabled": true,\n"save_to_file/path": "res://meshes/barn.mesh"\n}\n}\n}\n',
    );
    const chain = 201;
    mkdirSync(join(dir, 'materials', 'chain'));
    for (let link = 0; link < chain; link++) {
      const last = link === chain - 1;
      const uses = last
        ? 'Texture2D" path="res://models/tex/wall.png'
        : `Material" path="res://materials/chain/${link + 1}.tres`;
      writeFileSync(
        join(dir, 'materials', 'chain', `${link}.tres`),
        `[gd_resource type="StandardMaterial3D" load_steps=2 format=3]\n\n[ext_resource type="${uses}" id="1"]\n\n[resource]\n${last ? 'albedo_texture' : 'next_pass'} = ExtResource("1")\n`,
      );
    }
    writeFileSync(join(dir, 'models', 'yard.gltf'), JSON.stringify(triangleUsing('tex/wall.png')));
    writeFileSync(
      join(dir, 'models', 'yard.gltf.import'),
      '[remap]\n\nimporter="scene"\ntype="PackedScene"\n\n[params]\n\n_subresources={\n"materials": {\n"Trim": {\n"use_external/enabled": true,\n"use_external/path": "res://materials/chain/0.tres"\n}\n}\n}\n',
    );
    const tex = join(dir, 'models', 'tex');
    for (const [name, red] of [
      ['tint', 30],
      ['bare', 60],
      ['rug', 90],
      ['dropped', 150],
      ['plain', 180],
      ['held', 210],
    ] as const) {
      writeFileSync(join(tex, `${name}.png`), solidPng(red, 90, 90));
    }
    writeFileSync(join(tex, 'held.png.import'), '[remap]\n\nimporter="keep"\n');
    writeFileSync(join(tex, 'broken.png'), 'not an image at all');
    importAll();
    assert.ok(existsSync(join(dir, 'meshes', 'barn.mesh')), 'the barn import should save its mesh to a file');
    writeFileSync(join(dir, 'models', 'tex', 'later.png'), solidPng(40, 200, 40));
    importAll();

    const hut = statusOf('models/hut.gltf');
    assert.equal(
      get(hut, 'status'),
      'up_to_date',
      `a scene imported with its texture is current: ${JSON.stringify(hut)}`,
    );
    const shed = statusOf('models/shed.gltf');
    assert.equal(
      get(shed, 'status'),
      'up_to_date',
      `a scene using its image through a saved material is current: ${JSON.stringify(shed)}`,
    );
    const kit = statusOf('models/kit.gltf');
    assert.equal(
      get(kit, 'status'),
      'up_to_date',
      `a scene an import script gave other images is current: ${JSON.stringify(kit)}`,
    );
    const barn = statusOf('models/barn.gltf');
    assert.equal(
      get(barn, 'status'),
      'up_to_date',
      `a scene using its image through a saved mesh is current: ${JSON.stringify(barn)}`,
    );
    const yard = statusOf('models/yard.gltf');
    assert.equal(
      get(yard, 'status'),
      'up_to_date',
      `a scene using its image at the end of a long chain of resources is current: ${JSON.stringify(yard)}`,
    );
    const shack = statusOf('models/shack.gltf');
    assert.equal(
      get(shack, 'status'),
      'needs_reimport',
      `a scene imported before its texture existed was built without it: ${JSON.stringify(shack)}`,
    );
    assert.deepEqual(get(shack, 'imported_without'), ['res://models/tex/later.png'], JSON.stringify(shack));

    const later = Math.floor(Date.now() / 1000) + 60;
    writeFileSync(wall, readFileSync(wall));
    utimesSync(wall, later, later);
    const same = statusOf('models/tex/wall.png');
    assert.equal(
      get(same, 'status'),
      'up_to_date',
      `a source rewritten unchanged is current: ${JSON.stringify(same)}`,
    );
    writeFileSync(wall, solidPng(10, 10, 200));
    const edited = statusOf('models/tex/wall.png');
    assert.equal(
      get(edited, 'status'),
      'needs_reimport',
      `a source that changed is not: ${JSON.stringify(edited)}`,
    );
    assert.match(asString(get(edited, 'reason')), /source changed/, JSON.stringify(edited));

    const imported = asArray(
      get(operation('get_import_options', { resource_path: 'models/tex/later.png' }), 'deps', 'dest_files'),
    );
    const output = asString(imported[0]);
    rmSync(join(dir, output.replace('res://', '')));
    const gone = statusOf('models/tex/later.png');
    assert.equal(
      get(gone, 'status'),
      'needs_reimport',
      `a resource whose output is gone: ${JSON.stringify(gone)}`,
    );
    assert.deepEqual(get(gone, 'missing_outputs'), [output], JSON.stringify(gone));

    const expectStale = (resource: string, status: string, reason: RegExp, what: string): void => {
      const found = statusOf(resource);
      assert.equal(get(found, 'status'), status, `${what}: ${JSON.stringify(found)}`);
      assert.match(asString(get(found, 'reason')), reason, `${what}: ${JSON.stringify(found)}`);
    };
    const held = statusOf('models/tex/held.png');
    assert.equal(get(held, 'status'), 'up_to_date', `a resource kept as it is: ${JSON.stringify(held)}`);
    expectStale('models/tex/broken.png', 'failed', /last import failed/, 'an image that would not import');

    const tintSidecar = join(tex, 'tint.png.import');
    const tintText = readFileSync(tintSidecar, 'utf8');
    assert.match(tintText, /compress\/mode=0/, 'the fixture should change an option the sidecar holds');
    writeFileSync(tintSidecar, tintText.replace('compress/mode=0', 'compress/mode=1'));
    expectStale(
      'models/tex/tint.png',
      'needs_reimport',
      /import file changed/,
      'an option set without a reimport',
    );

    const rugOutput = asString(
      asArray(
        get(operation('get_import_options', { resource_path: 'models/tex/rug.png' }), 'deps', 'dest_files'),
      )[0],
    );
    const rugFile = join(dir, rugOutput.replace('res://', ''));
    writeFileSync(rugFile, Buffer.concat([readFileSync(rugFile), Buffer.from([0])]));
    expectStale(
      'models/tex/rug.png',
      'needs_reimport',
      /output changed/,
      'an output changed after its import',
    );

    writeFileSync(join(tex, 'twin.png'), readFileSync(join(tex, 'plain.png')));
    writeFileSync(join(tex, 'twin.png.import'), readFileSync(join(tex, 'plain.png.import')));
    expectStale(
      'models/tex/twin.png',
      'needs_reimport',
      /written for res:\/\/models\/tex\/plain\.png/,
      'a copied sidecar',
    );

    const plainRecord = join(
      dir,
      '.godot',
      'imported',
      `plain.png-${createHash('md5').update('res://models/tex/plain.png').digest('hex')}.md5`,
    );
    assert.ok(existsSync(plainRecord), `the import should record its hashes at ${plainRecord}`);
    rmSync(plainRecord);
    expectStale(
      'models/tex/plain.png',
      'needs_reimport',
      /no hash/,
      'an import with no record of its hashes',
    );

    const cacheDir = join(dir, '.godot', 'editor');
    const caches = readdirSync(cacheDir).filter((name) => name.startsWith('filesystem_cache'));
    assert.ok(
      caches.length > 0,
      `the import should write the editor's filesystem cache: ${readdirSync(cacheDir).join(', ')}`,
    );
    for (const cache of caches) {
      rmSync(join(cacheDir, cache));
    }
    const bareSidecar = join(tex, 'bare.png.import');
    const bareText = readFileSync(bareSidecar, 'utf8');
    assert.match(bareText, /^uid=/m, 'the fixture should remove a uid the sidecar holds');
    writeFileSync(bareSidecar, bareText.replace(/^uid=.*\n/m, ''));
    expectStale('models/tex/bare.png', 'needs_reimport', /no uid/, 'a sidecar without a uid');

    rmSync(join(tex, 'dropped.png'));
    writeFileSync(join(tex, 'fresh.bmp'), solidBmp());
    const walked = asArray(get(operation('get_import_status', {}), 'resources'));
    const entry = (path: string): unknown => walked.find((one) => get(one, 'path') === path);
    const dropped = entry('res://models/tex/dropped.png');
    assert.equal(
      get(dropped, 'status'),
      'missing_source',
      `a sidecar left behind: ${JSON.stringify(walked)}`,
    );
    assert.equal(get(dropped, 'import_file_exists'), true, JSON.stringify(dropped));
    const fresh = entry('res://models/tex/fresh.bmp');
    assert.equal(
      get(fresh, 'status'),
      'needs_reimport',
      `a bitmap never imported: ${JSON.stringify(walked)}`,
    );
    const summary = get(operation('get_import_status', {}), 'summary');
    assert.equal(
      get(summary, 'failed'),
      1,
      `the failed import should be counted: ${JSON.stringify(summary)}`,
    );
  } finally {
    sweep(dir);
  }
}

function solidBmp(): Buffer {
  const bytes = Buffer.alloc(58);
  bytes.write('BM', 0, 'ascii');
  bytes.writeUInt32LE(58, 2);
  bytes.writeUInt32LE(54, 10);
  bytes.writeUInt32LE(40, 14);
  bytes.writeInt32LE(1, 18);
  bytes.writeInt32LE(1, 22);
  bytes.writeUInt16LE(1, 26);
  bytes.writeUInt16LE(24, 28);
  bytes.writeUInt32LE(4, 34);
  bytes.writeUInt8(200, 54);
  return bytes;
}

function triangleUsing(uri: string, meshName?: string): Record<string, unknown> {
  const data = Buffer.alloc(60);
  const values = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1];
  for (const [index, value] of values.entries()) {
    data.writeFloatLE(value, index * 4);
  }
  return {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        ...(meshName ? { name: meshName } : {}),
        primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }],
      },
    ],
    materials: [{ name: 'Trim', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ source: 0 }],
    images: [{ uri }],
    buffers: [{ byteLength: 60, uri: `data:application/octet-stream;base64,${data.toString('base64')}` }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 24 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC2' },
    ],
  };
}

function pastTheImportsSecond(sidecar: string, importedAt: number): void {
  const at = new Date((Math.floor(importedAt / 1000) + 2) * 1000);
  utimesSync(sidecar, at, at);
}

export function testTheImporterIsAskedFirst(godotPath: string): void {
  const dir = createProject(godotPath);
  const operation = (name: string, params: unknown): unknown => runOperation(godotPath, dir, name, params);
  const statusOf = (resource: string): unknown[] => {
    const one = get(operation('get_import_status', { resource_path: resource }), 'resources', 0);
    return [get(one, 'status'), get(one, 'reason')];
  };
  const importAll = (): void => {
    const run = spawnSyncHidden(godotPath, ['--headless', '--path', dir, '--import'], {
      encoding: 'utf8',
      timeout: 180_000,
    });
    assert.equal(run.status, 0, `the project should import: ${run.stdout}\n${run.stderr}`);
  };
  const imported = (name: string): number =>
    Math.max(
      ...readdirSync(join(dir, '.godot', 'imported'))
        .filter((file) => file.startsWith(`${name}-`) && !file.endsWith('.md5'))
        .map((file) => statSync(join(dir, '.godot', 'imported', file)).mtimeMs),
    );
  try {
    writeFileSync(join(dir, 'thing.gltf'), JSON.stringify(triangleUsing('none.png')));
    writeFileSync(join(dir, 'tex.png'), solidPng(40, 160, 40));
    writeFileSync(
      join(dir, 'tex.png.import'),
      '[remap]\n\nimporter="texture"\n\n[params]\n\ncompress/mode=2\n',
    );
    importAll();
    assert.deepEqual(statusOf('thing.gltf')[0], 'up_to_date', 'a fresh import is current');
    assert.deepEqual(statusOf('tex.png')[0], 'up_to_date', 'a fresh import is current');

    const sidecarPath = join(dir, 'thing.gltf.import');
    const sidecar = readFileSync(sidecarPath, 'utf8');
    const written = /^importer_version=(\d+)$/m.exec(sidecar)?.[1];
    assert.ok(written !== undefined, `the scene importer writes its version: ${sidecar}`);
    const cachePath = join(dir, '.godot', 'editor', 'filesystem_cache10');
    const md5 = (contents: string): string => createHash('md5').update(contents).digest('hex');
    const older = sidecar.replace(/^importer_version=\d+\n/m, '');
    const importedAt = statSync(sidecarPath).mtimeMs;
    writeFileSync(sidecarPath, older);
    writeFileSync(cachePath, readFileSync(cachePath, 'utf8').replace(md5(sidecar), md5(older)));
    pastTheImportsSecond(sidecarPath, importedAt);
    assert.deepEqual(statusOf('thing.gltf'), [
      'needs_reimport',
      `it was imported at version 0 of the scene importer, and this engine imports at version ${written}`,
    ]);
    const sceneBefore = imported('thing.gltf');
    importAll();
    assert.ok(
      imported('thing.gltf') > sceneBefore,
      'and the engine reimports it, which is the verdict held to',
    );
    assert.deepEqual(statusOf('thing.gltf')[0], 'up_to_date');

    operation('set_project_setting', {
      setting: 'rendering/textures/vram_compression/import_etc2_astc',
      value: true,
    });
    assert.deepEqual(statusOf('tex.png'), [
      'needs_reimport',
      'the project now asks for etc2_astc textures, and this import did not write them',
    ]);
    const textureBefore = imported('tex.png');
    importAll();
    assert.ok(imported('tex.png') > textureBefore, 'and the engine reimports it, in the format asked for');
    assert.deepEqual(statusOf('tex.png')[0], 'up_to_date');

    operation('set_project_setting', {
      setting: 'rendering/textures/vram_compression/import_etc2_astc',
      value: false,
    });
    assert.deepEqual(statusOf('tex.png')[0], 'up_to_date');
  } finally {
    sweep(dir);
  }
}

export function testAFontsFeaturesAreWrittenAsTheEngineReadsThem(
  godotPath: string,
  _projectDir: string,
): void {
  const dir = createProject(godotPath);
  const operation = (name: string, params: unknown): unknown => runOperation(godotPath, dir, name, params);
  const importAll = (): void => {
    const run = spawnSyncHidden(godotPath, ['--headless', '--path', dir, '--import'], {
      encoding: 'utf8',
      timeout: 180_000,
    });
    assert.equal(run.status, 0, `the project should import: ${run.stdout}\n${run.stderr}`);
  };
  const glyphs = (): number => {
    const run = runScript(godotPath, dir, 'res://shape.gd');
    const counted = /glyphs (\d+)/.exec(run.stdout)?.[1];
    assert.ok(counted !== undefined, `the font should be shaped: ${run.stdout}\n${run.stderr}`);
    return Number(counted);
  };
  try {
    writeFileSync(
      join(dir, 'write_font.gd'),
      'extends SceneTree\n\n\nfunc _init() -> void:\n\tvar font: FontFile = ThemeDB.fallback_font as FontFile\n' +
        '\tvar file: FileAccess = FileAccess.open("res://fallback.ttf", FileAccess.WRITE)\n' +
        '\tvar _stored: bool = file.store_buffer(font.data)\n\tfile.close()\n\tquit(0)\n',
    );
    writeFileSync(
      join(dir, 'shape.gd'),
      'extends SceneTree\n\n\nfunc _init() -> void:\n\tvar font: FontFile = load("res://fallback.ttf")\n' +
        '\tvar server: TextServer = TextServerManager.get_primary_interface()\n' +
        '\tvar shaped: RID = server.create_shaped_text()\n' +
        '\tvar _added: bool = server.shaped_text_add_string(shaped, "fi fl ff", font.get_rids(), 16)\n' +
        '\tvar _shaped: bool = server.shaped_text_shape(shaped)\n' +
        '\tprint("glyphs %d" % server.shaped_text_get_glyph_count(shaped))\n' +
        '\tserver.free_rid(shaped)\n\tquit(0)\n',
    );
    const written = runScript(godotPath, dir, 'res://write_font.gd');
    assert.equal(written.status, 0, `the fallback font should be written out: ${written.stderr}`);
    importAll();
    assert.equal(
      glyphs(),
      5,
      'the font forms fi, fl and ff, so the five characters and two spaces are five glyphs',
    );

    const sidecarPath = join(dir, 'fallback.ttf.import');
    const importedAt = statSync(sidecarPath).mtimeMs;
    const set = operation('set_import_options', {
      resource_path: 'fallback.ttf',
      options: { opentype_features: { liga: 0, '1668049255': 0 } },
    });
    assert.deepEqual(get(set, 'updated_options'), ['opentype_features'], JSON.stringify(set));
    pastTheImportsSecond(sidecarPath, importedAt);
    const sidecar = readFileSync(sidecarPath, 'utf8');
    assert.match(sidecar, /^1818847073: 0,?$/m, `liga is written by its tag as an int: ${sidecar}`);
    assert.match(sidecar, /^1668049255: 0,?$/m, `and clig: ${sidecar}`);
    importAll();
    assert.equal(glyphs(), 8, 'with ligatures off, every character is a glyph of its own');

    const kept = readFileSync(join(dir, 'fallback.ttf.import'), 'utf8');
    const long = runRefusedOperation(godotPath, dir, 'set_import_options', {
      resource_path: 'fallback.ttf',
      options: { opentype_features: { ligatures: 0 } },
    });
    assert.equal(long.answer, null, 'a feature named by no tag is refused');
    assert.match(
      long.stderr,
      /opentype_features is keyed by OpenType tags, by name such as "liga" or as the number TextServer\.name_to_tag gives, and "ligatures" is not one/,
      long.stderr,
    );
    assert.equal(readFileSync(join(dir, 'fallback.ttf.import'), 'utf8'), kept, 'and nothing is written');

    const sidecarFile = join(dir, 'fallback.ttf.import');
    writeFileSync(sidecarFile, kept.replace('[params]\n', '[params]\n\nnumbered={\n1: 2\n}\n'));
    operation('set_import_options', { resource_path: 'fallback.ttf', options: { numbered: { '3': 4 } } });
    assert.match(
      readFileSync(sidecarFile, 'utf8'),
      /^numbered=\{\n3: 4\n\}$/m,
      readFileSync(sidecarFile, 'utf8'),
    );
    const named = runRefusedOperation(godotPath, dir, 'set_import_options', {
      resource_path: 'fallback.ttf',
      options: { numbered: { three: 4 } },
    });
    assert.match(named.stderr, /numbered is keyed by ints, and "three" is not one/, named.stderr);
  } finally {
    sweep(dir);
  }
}
