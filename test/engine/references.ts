import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSyncHidden } from '../../src/spawn.js';
import { createProject } from '../support/engine/project.js';
import { runOperation, runRefusedOperation } from '../support/engine/scripts.js';
import { asArray, get } from '../support/json.js';
import { sweep } from '../support/sweep.js';

export function testDependencyWalk(godotPath: string, projectDir: string): void {
  mkdirSync(join(projectDir, 'chain'), { recursive: true });

  writeFileSync(join(projectDir, 'chain', 'leaf.gd'), 'extends Node\n');
  writeFileSync(
    join(projectDir, 'chain', 'middle.gd'),
    'extends Node\n\nconst Leaf = preload("res://chain/leaf.gd")\n',
  );
  writeFileSync(
    join(projectDir, 'chain', 'top.gd'),
    'extends Node\n\nconst Middle = preload("res://chain/middle.gd")\n',
  );
  writeFileSync(
    join(projectDir, 'chain', 'ouro.gd'),
    'extends Node\n\nconst Boros = preload("res://chain/boros.gd")\n',
  );
  writeFileSync(
    join(projectDir, 'chain', 'boros.gd'),
    'extends Node\n\nconst Ouro = preload("res://chain/ouro.gd")\n',
  );

  const payload = runOperation(godotPath, projectDir, 'get_dependencies', {
    resource_path: 'res://chain/top.gd',
    depth: 5,
  });

  const top = asArray(get(payload, 'dependencies', 'res://chain/top.gd'), 'the walk result');

  const middle = top.find((dep) => get(dep, 'path') === 'res://chain/middle.gd');
  assert.ok(middle, 'top should depend on middle');
  assert.ok(get(middle, 'exists'), 'middle should be reported as existing');

  const leaf = asArray(get(middle, 'dependencies') ?? []).find(
    (dep) => get(dep, 'path') === 'res://chain/leaf.gd',
  );
  assert.ok(leaf, 'the walk should recurse from middle into leaf');

  assert.equal(get(payload, 'summary', 'total_resources'), 1, 'one resource was asked for');
  assert.equal(get(payload, 'summary', 'total_dependencies'), 2, 'the chain has two dependencies');

  const cyclicPayload = runOperation(godotPath, projectDir, 'get_dependencies', {
    resource_path: 'res://chain/ouro.gd',
  });
  assert.ok(
    asArray(get(cyclicPayload, 'circular_references')).length > 0,
    'the walk should report the cycle it found rather than silently stopping',
  );
  assert.deepEqual(
    [get(cyclicPayload, 'summary', 'total_dependencies'), get(cyclicPayload, 'summary', 'total_references')],
    [1, 2],
    `ouro depends on boros alone: ${JSON.stringify(get(cyclicPayload, 'summary'))}`,
  );
  assert.deepEqual(
    get(cyclicPayload, 'dependencies', 'res://chain/ouro.gd'),
    [
      {
        path: 'res://chain/boros.gd',
        exists: true,
        kind: 'preload',
        dependencies: [{ path: 'res://chain/ouro.gd', exists: true, kind: 'preload', circular: true }],
      },
    ],
    'ouro is not a dependency of itself',
  );
  assert.deepEqual(
    get(
      runOperation(godotPath, projectDir, 'get_dependencies', {
        resource_path: 'res://chain/ouro.gd',
        depth: 1,
      }),
      'dependencies',
      'res://chain/ouro.gd',
    ),
    [{ path: 'res://chain/boros.gd', exists: true, kind: 'preload', beyond_depth: 1 }],
    'boros names one file the depth kept out',
  );
  mkdirSync(join(projectDir, 'twice'), { recursive: true });
  for (const [name, loads] of [
    ['both', ['far', 'b']],
    ['far', ['far2']],
    ['far2', ['a']],
    ['a', ['b']],
    ['b', ['a', 'tail1']],
    ['tail1', ['tail2']],
    ['tail2', ['tail3']],
    ['tail3', []],
  ] as const) {
    const lines = loads.map((other, at) => `const L${at} = preload("res://twice/${other}.gd")\n`);
    writeFileSync(join(projectDir, 'twice', `${name}.gd`), `extends Node\n\n${lines.join('')}`);
  }
  assert.deepEqual(
    get(
      runOperation(godotPath, projectDir, 'get_dependencies', {
        resource_path: 'res://twice/both.gd',
        depth: 6,
      }),
      'circular_references',
    ),
    [['res://twice/a.gd', 'res://twice/b.gd', 'res://twice/a.gd']],
    'the cycle through a and b is listed once',
  );

  writeFileSync(join(projectDir, 'chain', 'loaded.gd'), 'extends Node\n');
  writeFileSync(
    join(projectDir, 'chain', 'kinds.gd'),
    'extends "res://chain/leaf.gd"\n\nconst Middle = preload("res://chain/middle.gd")\n' +
      'const NAMED: String = "res://chain/top.gd"\n\n' +
      'var both: Array = [preload("res://chain/boros.gd"), "res://chain/ouro.gd"]\n\n\n' +
      'func _later() -> Resource:\n\treturn load("res://chain/loaded.gd")\n',
  );
  let kinds: unknown;
  try {
    kinds = runOperation(godotPath, projectDir, 'get_dependencies', {
      resource_path: 'res://chain/kinds.gd',
      depth: 1,
    });
  } finally {
    rmSync(join(projectDir, 'chain', 'kinds.gd'));
    rmSync(join(projectDir, 'chain', 'loaded.gd'));
  }
  assert.deepEqual(
    Object.fromEntries(
      asArray(get(kinds, 'dependencies', 'res://chain/kinds.gd')).map((dep) => [
        get(dep, 'path'),
        get(dep, 'kind'),
      ]),
    ),
    {
      'res://chain/leaf.gd': 'extends',
      'res://chain/middle.gd': 'preload',
      'res://chain/top.gd': 'path',
      'res://chain/boros.gd': 'preload',
      'res://chain/ouro.gd': 'path',
      'res://chain/loaded.gd': 'load',
    },
    `each file by how it is named: ${JSON.stringify(kinds)}`,
  );

  mkdirSync(join(projectDir, 'addons', 'fixture'), { recursive: true });
  writeFileSync(join(projectDir, 'addons', 'fixture', 'helper.gd'), 'extends Node\n');
  writeFileSync(
    join(projectDir, 'chain', 'shipping.gd'),
    'extends Node\n\nconst Helper = preload("res://addons/fixture/helper.gd")\n\n\nfunc _cache() -> Variant:\n\treturn load("res://.godot/fixture_cache.gd")\n',
  );
  let shipping: unknown;
  try {
    shipping = runOperation(godotPath, projectDir, 'get_dependencies', {
      resource_path: 'res://chain/shipping.gd',
      depth: 3,
    });
  } finally {
    rmSync(join(projectDir, 'chain', 'shipping.gd'));
  }
  const shippingDeps = asArray(get(shipping, 'dependencies', 'res://chain/shipping.gd')).map((dep) =>
    get(dep, 'path'),
  );
  assert.ok(
    shippingDeps.includes('res://addons/fixture/helper.gd'),
    `addons are walked: ${shippingDeps.join(', ')}`,
  );
  assert.ok(
    !shippingDeps.includes('res://.godot/fixture_cache.gd'),
    `res://. is skipped: ${shippingDeps.join(', ')}`,
  );
}

export function testAReferenceIsMissingOnlyWhereTheEngineMissesIt(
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
  try {
    writeFileSync(join(dir, 'leaf.gd'), 'extends Node\n');
    importAll();
    const uid = readFileSync(join(dir, 'leaf.gd.uid'), 'utf8').trim();
    assert.match(uid, /^uid:\/\/[a-z0-9]+$/, 'the import mints the script a uid');
    mkdirSync(join(dir, 'moved'));
    for (const name of ['leaf.gd', 'leaf.gd.uid']) {
      writeFileSync(join(dir, 'moved', name), readFileSync(join(dir, name)));
      rmSync(join(dir, name));
    }
    writeFileSync(
      join(dir, 'stage.tscn'),
      `[gd_scene format=3]\n\n[ext_resource type="Script" uid="${uid}" path="res://leaf.gd" id="1_leaf"]\n[ext_resource type="Texture2D" path="res://gone.png" id="2_gone"]\n\n[node name="Stage" type="Node"]\nscript = ExtResource("1_leaf")\n`,
    );
    writeFileSync(
      join(dir, 'top.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://stage.tscn" id="1_stage"]\n\n[node name="Top" type="Node"]\n\n[node name="Stage" parent="." instance=ExtResource("1_stage")]\n',
    );
    writeFileSync(
      join(dir, 'walker.gd'),
      'extends Node\n\nconst Leaf = preload("res://moved/leaf.gd")\n\n\nfunc level(n: int) -> String:\n\treturn "res://levels/" + str(n) + ".tscn"\n',
    );
    importAll();

    const stage = operation('get_dependencies', { resource_path: 'res://stage.tscn' });
    assert.deepEqual(
      asArray(get(stage, 'dependencies', 'res://stage.tscn')).map((dep) => [
        get(dep, 'path'),
        get(dep, 'exists'),
      ]),
      [
        ['res://moved/leaf.gd', true],
        ['res://gone.png', false],
      ],
      `the moved script is followed by its uid and the gone image is missing: ${JSON.stringify(stage)}`,
    );
    assert.equal(
      get(asArray(get(stage, 'dependencies', 'res://stage.tscn'))[0], 'stale_path'),
      'res://leaf.gd',
      'with the path the scene still writes',
    );
    const old = operation('find_resource_usages', { resource_path: 'res://leaf.gd' });
    assert.deepEqual(
      [
        get(old, 'exists'),
        asArray(get(old, 'usages')).map((usage) => [get(usage, 'file'), get(usage, 'references')]),
        get(old, 'summary', 'in_code'),
      ],
      [
        false,
        [
          [
            'res://stage.tscn',
            [
              {
                line: 3,
                kind: 'stale_path',
                text: `[ext_resource type="Script" uid="${uid}" path="res://leaf.gd" id="1_leaf"]`,
                loads: 'res://moved/leaf.gd',
              },
            ],
          ],
        ],
        0,
      ],
      JSON.stringify(old),
    );
    const moved = operation('find_resource_usages', { resource_path: 'res://moved/leaf.gd' });
    const fromStage = asArray(get(moved, 'usages')).find(
      (usage) => get(usage, 'file') === 'res://stage.tscn',
    );
    assert.deepEqual(
      asArray(get(fromStage, 'references')).map((reference) => [
        get(reference, 'kind'),
        get(reference, 'stale_path'),
      ]),
      [['ext_resource', 'res://leaf.gd']],
      `the moved file is used by its uid, under a path that is stale: ${JSON.stringify(moved)}`,
    );
    writeFileSync(join(dir, 'leaf.gd'), 'extends Node2D\n');
    assert.deepEqual(
      asArray(
        get(
          operation('get_dependencies', { resource_path: 'res://stage.tscn' }),
          'dependencies',
          'res://stage.tscn',
        ),
      ).map((dep) => [get(dep, 'path'), get(dep, 'stale_path')]),
      [
        ['res://moved/leaf.gd', 'res://leaf.gd'],
        ['res://gone.png', undefined],
      ],
      'a file back at the old path is not what the scene loads',
    );
    rmSync(join(dir, 'leaf.gd'));
    const top = operation('get_dependencies', { resource_path: 'res://top.tscn' });
    assert.deepEqual(
      get(top, 'summary', 'missing'),
      [{ path: 'res://gone.png', referenced_by: ['res://stage.tscn'] }],
      `the summary names the missing file and the scene that refers to it, not the one asked about: ${JSON.stringify(top)}`,
    );
    const walker = operation('get_dependencies', { resource_path: 'res://walker.gd' });
    assert.deepEqual(
      asArray(get(walker, 'dependencies', 'res://walker.gd')).map((dep) => get(dep, 'path')),
      ['res://moved/leaf.gd'],
      `a path built at run time is no dependency: ${JSON.stringify(walker)}`,
    );
    assert.deepEqual(get(walker, 'summary', 'missing'), [], 'and nothing is missing from it');

    writeFileSync(
      join(dir, 'old.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="Script" uid="uid://c0ld0ldst4le1" path="res://moved/leaf.gd" id="1_leaf"]\n\n[node name="Old" type="Node"]\nscript = ExtResource("1_leaf")\n',
    );
    writeFileSync(
      join(dir, 'badge.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tvar badge: Texture2D = load("uid://b4dn0th1ngh3r")\n\tprint(badge)\n',
    );
    const oldScene = operation('get_dependencies', { resource_path: 'res://old.tscn' });
    assert.deepEqual(
      asArray(get(oldScene, 'dependencies', 'res://old.tscn')).map((dep) => [
        get(dep, 'path'),
        get(dep, 'exists'),
        get(dep, 'unknown_uid'),
      ]),
      [['res://moved/leaf.gd', true, 'uid://c0ld0ldst4le1']],
      `followed by its path, with the uid that names nothing: ${JSON.stringify(oldScene)}`,
    );
    const fromOld = asArray(
      get(operation('find_resource_usages', { resource_path: 'res://moved/leaf.gd' }), 'usages'),
    ).find((usage) => get(usage, 'file') === 'res://old.tscn');
    assert.deepEqual(
      asArray(get(fromOld, 'references')).map((reference) => [
        get(reference, 'kind'),
        get(reference, 'unknown_uid'),
      ]),
      [['ext_resource', 'uid://c0ld0ldst4le1']],
      `and asked what uses the file, the same line says so: ${JSON.stringify(fromOld)}`,
    );
    const badge = operation('get_dependencies', { resource_path: 'res://badge.gd' });
    assert.deepEqual(
      [
        asArray(get(badge, 'dependencies', 'res://badge.gd')).map((dep) => [
          get(dep, 'path'),
          get(dep, 'exists'),
        ]),
        get(badge, 'summary', 'missing'),
      ],
      [
        [['uid://b4dn0th1ngh3r', false]],
        [{ path: 'uid://b4dn0th1ngh3r', referenced_by: ['res://badge.gd'] }],
      ],
      `a load of a uid nothing has is missing: ${JSON.stringify(badge)}`,
    );
    assert.match(
      JSON.stringify(operation('validate_project', {})),
      /uid:\/\/b4dn0th1ngh3r does not exist, and res:\/\/badge\.gd refers to it/,
      'and validation names it with the script loading it',
    );
    rmSync(join(dir, 'old.tscn'));
    rmSync(join(dir, 'badge.gd'));

    for (const [name, asked] of [
      ['get_dependencies', 'res://moved'],
      ['find_resource_usages', 'res://moved/'],
    ] as const) {
      assert.match(
        runRefusedOperation(godotPath, dir, name, { resource_path: asked }).stderr,
        /res:\/\/moved is a folder, and project_dependencies follows one file: name a file in it\./,
        `${name} on a folder`,
      );
    }

    assert.match(
      runRefusedOperation(godotPath, dir, 'get_dependencies', { resource_path: 'res://stagee.tscn' }).stderr,
      /Resource file does not exist: res:\/\/stagee\.tscn\. The nearest \.tscn file is res:\/\/stage\.tscn\./,
    );
    assert.match(
      runRefusedOperation(godotPath, dir, 'get_import_status', { resource_path: 'res://qq.tscn' }).stderr,
      /Nothing is at res:\/\/qq\.tscn, and no import sidecar names it\. The project's \.tscn files are res:\/\/stage\.tscn, res:\/\/top\.tscn\./,
    );
    assert.match(
      runRefusedOperation(godotPath, dir, 'find_resource_usages', { resource_path: 'res://glow.gdshader' })
        .stderr,
      /Resource file does not exist: res:\/\/glow\.gdshader, and nothing in the project refers to it\. The project holds no \.gdshader file\./,
    );
    const gone = operation('find_resource_usages', { resource_path: 'res://gone.png' });
    assert.deepEqual(
      [
        get(gone, 'exists'),
        asArray(get(gone, 'usages')).map((usage) => [
          get(usage, 'file'),
          asArray(get(usage, 'references')).map((reference) => get(reference, 'kind')),
        ]),
      ],
      [false, [['res://stage.tscn', ['ext_resource']]]],
      JSON.stringify(gone),
    );
    writeFileSync(join(dir, 'zebra_pen.gd'), 'extends Node\n');
    writeFileSync(join(dir, 'keeper.gd'), 'class_name Keeper\nextends Node\n');
    importAll();
    const nearStage = 'The nearest .tscn file is res://stage.tscn.';
    const nearZebra = 'The nearest .gd file is res://zebra_pen.gd.';
    for (const [name, params, said] of [
      [
        'set_main_scene',
        { scene_path: 'res://stagee.tscn' },
        `Scene file does not exist: res://stagee.tscn. ${nearStage}`,
      ],
      [
        'get_uid',
        { resource_path: 'res://stagee.tscn' },
        `File does not exist: res://stagee.tscn. ${nearStage}`,
      ],
      [
        'get_uid',
        { resource_path: 'res://stage.tcsn' },
        'File does not exist: res://stage.tcsn. res://stage.tscn has that name with another extension.',
      ],
      [
        'get_uid',
        { resource_path: 'res://stage.tscnn' },
        'File does not exist: res://stage.tscnn. res://stage.tscn has that name with another extension.',
      ],
      [
        'read_resource',
        { resource_path: 'res://stage.tcsn' },
        'No resource at res://stage.tcsn. res://stage.tscn has that name with another extension.',
      ],
      [
        'add_autoload',
        { name: 'Zebra', path: 'res://zebra_pn.gd' },
        `Autoload file does not exist: res://zebra_pn.gd. ${nearZebra}`,
      ],
      [
        'get_script_info',
        { script_path: 'res://zebra_pn.gd' },
        `Script file does not exist: res://zebra_pn.gd. ${nearZebra}`,
      ],
      [
        'get_script_info',
        { script_path: 'res://stage.tscn' },
        "res://stage.tscn is not a GDScript file, and script_info reads .gd files only: scene_tree reads a scene's nodes, and with properties the script each carries.",
      ],
      [
        'get_script_info',
        { script_path: 'kept.tres' },
        'res://kept.tres is not a GDScript file, and script_info reads .gd files only: resource_edit read reads a resource.',
      ],
      [
        'get_script_info',
        { script_path: 'res://notes.txt' },
        'res://notes.txt is not a GDScript file, and script_info reads .gd files only.',
      ],
      [
        'get_script_info',
        { script_path: 'Timer' },
        'res://Timer is not a GDScript file, and script_info reads .gd files only: Timer is an engine class. Call editor_classes info for its members.',
      ],
      [
        'get_script_info',
        { script_path: 'Keeper' },
        'res://Keeper is not a GDScript file, and script_info reads .gd files only: Keeper is the class_name of res://keeper.gd. Call script_info with that path.',
      ],
      [
        'get_script_info',
        { script_path: 'Nobody' },
        'res://Nobody is not a GDScript file, and script_info reads .gd files only.',
      ],
      [
        'modify_script',
        { script_path: 'res://zebra_pn.gd', modifications: [{ type: 'add_signal', name: 'went' }] },
        `Script file does not exist: res://zebra_pn.gd. ${nearZebra}`,
      ],
    ] as const) {
      const refused = runRefusedOperation(godotPath, dir, name, params).stderr;
      assert.ok(refused.includes(said), `${name}: ${refused}`);
    }
    mkdirSync(join(dir, 'pile'));
    for (let at = 0; at < 13; at += 1) {
      writeFileSync(
        join(dir, 'pile', `p${at}.tres`),
        '[gd_resource type="Resource" format=3]\n\n[resource]\n',
      );
    }
    assert.match(
      runRefusedOperation(godotPath, dir, 'get_dependencies', { resource_path: 'res://zzzz.tres' }).stderr,
      /Resource file does not exist: res:\/\/zzzz\.tres\. None of the project's 13 \.tres files is named like it\./,
    );
  } finally {
    sweep(dir);
  }
}

export function testAFileClaimingTheSameUidIsNoUse(godotPath: string, _projectDir: string): void {
  const dir = createProject(godotPath);
  const operation = (name: string, params: unknown): unknown => runOperation(godotPath, dir, name, params);
  try {
    const look = '[gd_resource type="StyleBoxFlat" format=3 uid="uid://bl00kc0py5h4r"]\n\n[resource]\n';
    writeFileSync(join(dir, 'look.tres'), look);
    writeFileSync(join(dir, 'look_copy.tres'), look);
    writeFileSync(join(dir, 'badge.png'), 'not read as an image here\n');
    writeFileSync(
      join(dir, 'badge.png.import'),
      '[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\nuid="uid://bl00kc0py5h4r"\n',
    );
    writeFileSync(
      join(dir, 'panel.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="StyleBox" uid="uid://bl00kc0py5h4r" path="res://look.tres" id="1_look"]\n\n[node name="Panel" type="PanelContainer"]\ntheme_override_styles/panel = ExtResource("1_look")\n',
    );
    for (const [asked, sharing] of [
      ['res://look.tres', ['res://look_copy.tres', 'res://badge.png.import']],
      ['res://look_copy.tres', ['res://look.tres', 'res://badge.png.import']],
    ] as const) {
      const used = operation('find_resource_usages', { resource_path: asked });
      assert.deepEqual(
        [
          asArray(get(used, 'usages')).map((usage) => [
            get(usage, 'file'),
            asArray(get(usage, 'references')).map((reference) => get(reference, 'line')),
          ]),
          asArray(get(used, 'shares_uid'))
            .map(String)
            .toSorted((a, b) => a.localeCompare(b)),
        ],
        [[['res://panel.tscn', [3]]], sharing.toSorted((a, b) => a.localeCompare(b))],
        `${asked}: used by the scene alone, with the files claiming its uid named apart: ${JSON.stringify(used)}`,
      );
    }
    writeFileSync(join(dir, 'look_copy.tres'), '[gd_resource type="StyleBoxFlat" format=3]\n\n[resource]\n');
    rmSync(join(dir, 'badge.png.import'));
    const alone = operation('find_resource_usages', { resource_path: 'res://look.tres' });
    assert.equal(get(alone, 'shares_uid'), undefined, JSON.stringify(alone));
    assert.equal(get(alone, 'summary', 'in_code'), 1, JSON.stringify(alone));
  } finally {
    sweep(dir);
  }
}

export function testAUidIsFollowedBeforeAnyImport(godotPath: string, _projectDir: string): void {
  const dir = createProject(godotPath);
  const operation = (name: string, params: unknown): unknown => runOperation(godotPath, dir, name, params);
  try {
    mkdirSync(join(dir, 'items'));
    writeFileSync(
      join(dir, 'items', 'chest.tscn'),
      '[gd_scene format=3 uid="uid://bm0v3dch3st"]\n\n[node name="Chest" type="Node"]\n',
    );
    writeFileSync(
      join(dir, 'hall.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" uid="uid://bm0v3dch3st" path="res://old/chest.tscn" id="1_chest"]\n\n[node name="Hall" type="Node"]\n\n[node name="Chest" parent="." instance=ExtResource("1_chest")]\n',
    );
    writeFileSync(join(dir, 'coin.gd'), 'extends Node\n');
    writeFileSync(join(dir, 'coin.gd.uid'), 'uid://c01ns1d3c4r\n');
    writeFileSync(join(dir, 'badge.png'), 'not read as an image here\n');
    writeFileSync(
      join(dir, 'badge.png.import'),
      '[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\nuid="uid://b4dg3s1d3c4r"\n',
    );
    writeFileSync(
      join(dir, 'bank.gd'),
      'extends Node\n\n\nfunc _ready() -> void:\n\tprint(load("uid://c01ns1d3c4r"), load("uid://b4dg3s1d3c4r"))\n',
    );

    const hall = operation('get_dependencies', { resource_path: 'res://hall.tscn' });
    assert.deepEqual(
      [
        asArray(get(hall, 'dependencies', 'res://hall.tscn')).map((dep) => [
          get(dep, 'path'),
          get(dep, 'exists'),
          get(dep, 'stale_path'),
          get(dep, 'unknown_uid'),
        ]),
        get(hall, 'summary', 'missing'),
      ],
      [[['res://items/chest.tscn', true, 'res://old/chest.tscn', undefined]], []],
      `the scene's uid leads to the file whose header declares it: ${JSON.stringify(hall)}`,
    );
    const old = operation('find_resource_usages', { resource_path: 'res://old/chest.tscn' });
    assert.deepEqual(
      asArray(get(old, 'usages')).map((usage) =>
        asArray(get(usage, 'references')).map((reference) => [
          get(usage, 'file'),
          get(reference, 'kind'),
          get(reference, 'loads'),
        ]),
      ),
      [[['res://hall.tscn', 'stale_path', 'res://items/chest.tscn']]],
      `asked what uses the old path, the line loads the moved scene: ${JSON.stringify(old)}`,
    );
    const bank = operation('get_dependencies', { resource_path: 'res://bank.gd' });
    assert.deepEqual(
      [
        asArray(get(bank, 'dependencies', 'res://bank.gd')).map((dep) => [
          get(dep, 'path'),
          get(dep, 'exists'),
        ]),
        get(bank, 'summary', 'missing'),
      ],
      [
        [
          ['res://coin.gd', true],
          ['res://badge.png', true],
        ],
        [],
      ],
      `a load by uid reaches the files their sidecars declare it for: ${JSON.stringify(bank)}`,
    );
    assert.ok(
      !existsSync(join(dir, '.godot', 'uid_cache.bin')),
      'the operations ran on a project the engine has never imported',
    );

    const run = spawnSyncHidden(godotPath, ['--headless', '--path', dir, '--import'], {
      encoding: 'utf8',
      timeout: 180_000,
    });
    assert.equal(run.status, 0, `the project should import: ${run.stdout}\n${run.stderr}`);
    assert.ok(existsSync(join(dir, '.godot', 'uid_cache.bin')), 'the import writes the uid cache');
    mkdirSync(join(dir, 'moved'));
    for (const name of ['coin.gd', 'coin.gd.uid']) {
      writeFileSync(join(dir, 'moved', name), readFileSync(join(dir, name)));
      rmSync(join(dir, name));
    }
    const movedBank = operation('get_dependencies', { resource_path: 'res://bank.gd' });
    assert.deepEqual(
      asArray(get(movedBank, 'dependencies', 'res://bank.gd')).map((dep) => [
        get(dep, 'path'),
        get(dep, 'exists'),
      ]),
      [
        ['res://moved/coin.gd', true],
        ['res://badge.png', true],
      ],
      `a cached path with no file gives way to the file declaring the uid: ${JSON.stringify(movedBank)}`,
    );
  } finally {
    sweep(dir);
  }
}
