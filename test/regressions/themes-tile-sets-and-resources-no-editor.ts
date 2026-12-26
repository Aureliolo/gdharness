import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { pixelPng, solidPng } from '../support/png.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';

export async function testAThemeAndATilesetWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('theme and tile set without an editor regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-theme-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-theme-engine-rt-'));
  writeFileSync(join(project, 'project.godot'), 'config_version=5\n\n[application]\n\nconfig/name="Theme"\n');
  const server = new ServerProcess({
    env: {
      GODOT_PATH: godotPath,
      GDHARNESS_PROJECT: project,
      GDHARNESS_BRIDGE_PORT: String(await reservePort()),
      GDHARNESS_LSP_PORT: String(await reservePort()),
      GDHARNESS_RUNTIME_DIR: runtimeDir,
    },
  });
  const call = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request('tools/call', { name, arguments: { projectPath: project, ...args } }, 240_000);
  const theme = { resourcePath: 'res://theme.tres' };
  const fontSize = async (size: unknown): Promise<JsonRpcMessage> =>
    await call('resource_edit', {
      ...theme,
      op: 'set_theme_font_size',
      controlType: 'Label',
      fontSizeName: 'font_size',
      size,
    });
  const colour = async (controlType: string): Promise<unknown> =>
    parseTextContent(
      await call('resource_edit', {
        ...theme,
        op: 'set_theme_color',
        controlType,
        colorName: 'font_color',
        color: { r: 1, g: 0, b: 0, a: 1 },
      }),
    );
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  try {
    await server.initialize('theme-engine');

    await call('resource_edit', { ...theme, op: 'create', resourceType: 'Theme' });
    const sized = parseTextContent(await fontSize(12));
    assert.deepEqual([get(sized, 'size'), get(sized, 'resourcePath')], [12, 'res://theme.tres']);
    for (const [size, said] of [
      [
        -3,
        'size must be 1 or more, not -3: the theme would hold it, and Godot reads a size of 0 or less as unset and draws the default size instead.',
      ],
      [
        0,
        'size must be 1 or more, not 0: the theme would hold it, and Godot reads a size of 0 or less as unset and draws the default size instead.',
      ],
      [12.5, 'size is a whole number of pixels, and 12.5 is not one.'],
    ] as const) {
      assert.equal(textOf(await fontSize(size)), said, `size ${JSON.stringify(size)}`);
    }
    assert.match(fileOf('theme.tres'), /\nLabel\/font_sizes\/font_size = 12\n/, 'and the size set is kept');

    for (const kind of ['Button', 'PopupMenu']) {
      const set = await colour(kind);
      assert.deepEqual([get(set, 'controlType'), get(set, 'resourcePath')], [kind, 'res://theme.tres']);
      assert.equal(get(set, 'note'), undefined, `${kind} is a class a theme styles: ${JSON.stringify(set)}`);
    }
    const variation = await colour('Buton');
    assert.match(
      text(get(variation, 'note')),
      /^Buton is not a Control or Window class, so this is a type variation: it styles only a control whose theme_type_variation is Buton\. If a class was meant, the nearest (?:is|are) Button(?:, [A-Za-z]+)*, and remove_theme_item with controlType Buton takes this out\.$/,
      JSON.stringify(variation),
    );
    assert.match(fileOf('theme.tres'), /\nButon\/colors\/font_color = Color\(1, 0, 0, 1\)\n/);
    const misspelt = parseTextContent(
      await call('resource_edit', {
        ...theme,
        op: 'set_theme_color',
        controlType: 'Button',
        colorName: 'font_colour',
        color: { r: 0, g: 0, b: 1, a: 1 },
      }),
    );
    assert.match(
      text(get(misspelt, 'note')),
      /^The engine's theme gives Button no colour font_colour, so only a script asking for it by name reads it\. The nearest it has (?:is|are) font_color(?:, [a-z_]+)*\. remove_theme_item with item colors\/font_colour takes it out\.$/,
      JSON.stringify(misspelt),
    );
    const oddSize = parseTextContent(
      await call('resource_edit', {
        ...theme,
        op: 'set_theme_font_size',
        controlType: 'Button',
        fontSizeName: 'font_sise',
        size: 20,
      }),
    );
    assert.match(
      text(get(oddSize, 'note')),
      /^The engine's theme gives Button no font size font_sise, so only a script asking for it by name reads it\. The nearest it has is font_size\. remove_theme_item with item font_sizes\/font_sise takes it out\.$/,
      JSON.stringify(oddSize),
    );
    const coded = parseTextContent(
      await call('resource_edit', {
        ...theme,
        op: 'set_theme_color',
        controlType: 'Label',
        colorName: 'font_color',
        color: '#ff8000',
      }),
    );
    assert.deepEqual(
      [
        get(coded, 'color', 'r'),
        Math.round(Number(get(coded, 'color', 'g')) * 255),
        get(coded, 'color', 'b'),
      ],
      [1, 128, 0],
      JSON.stringify(coded),
    );
    assert.equal(
      textOf(
        await call('resource_edit', {
          ...theme,
          op: 'set_theme_color',
          controlType: 'Label',
          colorName: 'font_color',
          color: 'orange',
        }),
      ),
      'color is {"r": .., "g": .., "b": .., "a": ..} from 0 to 1, a optional, or an html code such as "#ff8000" or "#ff800080". "orange" is neither.',
    );
    const remove = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
      await call('resource_edit', { ...theme, op: 'remove_theme_item', ...args });
    const gone = parseTextContent(await remove({ controlType: 'Buton' }));
    assert.deepEqual(get(gone, 'removed'), ['Buton/colors/font_color'], JSON.stringify(gone));
    assert.doesNotMatch(fileOf('theme.tres'), /^Buton\//m, fileOf('theme.tres'));
    assert.match(fileOf('theme.tres'), /\nButton\/colors\/font_color = Color\(1, 0, 0, 1\)\n/);
    const one = parseTextContent(await remove({ controlType: 'Label', item: 'colors/font_color' }));
    assert.deepEqual(get(one, 'removed'), ['Label/colors/font_color'], JSON.stringify(one));
    assert.doesNotMatch(fileOf('theme.tres'), /^Label\/colors\//m, fileOf('theme.tres'));
    assert.match(fileOf('theme.tres'), /\nLabel\/font_sizes\/font_size = 12\n/, 'and its other item stays');
    assert.equal(
      textOf(await remove({ controlType: 'Labl' })),
      'res://theme.tres holds no type Labl. The nearest it has is Label',
    );
    assert.equal(
      textOf(await remove({ controlType: 'Label', item: 'font_sizes/font_szie' })),
      'Label has no item font_sizes/font_szie. The nearest it has is font_sizes/font_size',
    );
    writeFileSync(
      join(project, 'variant.tres'),
      '[gd_resource type="Theme" format=3]\n\n[resource]\nFancy/base_type = &"Button"\nFancy/colors/font_color = Color(0, 1, 0, 1)\n',
    );
    const variant = { resourcePath: 'res://variant.tres', op: 'remove_theme_item', controlType: 'Fancy' };
    const itemOut = parseTextContent(await call('resource_edit', { ...variant, item: 'colors/font_color' }));
    assert.deepEqual(get(itemOut, 'removed'), ['Fancy/colors/font_color'], JSON.stringify(itemOut));
    assert.match(fileOf('variant.tres'), /^Fancy\/base_type = &"Button"$/m, fileOf('variant.tres'));
    assert.equal(
      textOf(await call('resource_edit', { ...variant, item: 'colors/font_color' })),
      'Fancy holds no items, only the type it varies, Button. Without item, remove_theme_item takes it out.',
    );
    const typeOut = parseTextContent(await call('resource_edit', variant));
    assert.deepEqual(get(typeOut, 'removed'), ['Fancy/base_type'], JSON.stringify(typeOut));
    assert.doesNotMatch(fileOf('variant.tres'), /^Fancy\//m, fileOf('variant.tres'));
    await call('resource_edit', {
      op: 'create',
      resourcePath: 'res://box.tres',
      resourceType: 'StyleBoxFlat',
    });
    const corners =
      textOf(
        await call('resource_edit', {
          op: 'modify',
          resourcePath: 'res://box.tres',
          properties: { corner_radius: 6 },
        }),
      ) ?? '';
    for (const corner of ['top_left', 'top_right', 'bottom_right', 'bottom_left']) {
      assert.match(corners, new RegExp(`\\bcorner_radius_${corner}\\b`), corners);
    }

    const fixture: ThemeEngineFixture = { call, fileOf, project };
    const made = await themeEngineTileSets(fixture);
    await themeEngineBlankCells(fixture, made);
    await themeEngineTilemapCells(fixture);
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

interface ThemeEngineFixture {
  call: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  fileOf: (file: string) => string;
  project: string;
}

async function themeEngineTileSets(fixture: ThemeEngineFixture): Promise<unknown> {
  const { call, fileOf, project } = fixture;
  writeFileSync(join(project, 'late.png'), solidPng(200, 60, 60));
  writeFileSync(
    join(project, 'atlas.png'),
    pixelPng(10, 4, (x) => (x >= 4 && x < 8 ? [0, 0, 0, 0] : [200, 40, 40, 255])),
  );
  const tileset = {
    op: 'create_tileset',
    resourcePath: 'res://set.tres',
    sources: [{ texture: 'res://late.png', tileSize: { x: 2, y: 2 } }],
  };
  assert.equal(
    textOf(await call('resource_edit', tileset)),
    'sources[0].texture: res://late.png has not been imported, so the engine has no texture for it yet. project_import reimport with resourcePath res://late.png imports it.',
  );
  assert.ok(!existsSync(join(project, 'set.tres')), 'and no tile set is written');
  const reimported = await call('project_import', { op: 'reimport', resourcePath: 'res://late.png' });
  assert.ok(existsSync(join(project, 'late.png.import')), textOf(reimported) ?? JSON.stringify(reimported));
  const made = parseTextContent(await call('resource_edit', tileset));
  assert.equal(asArray(get(made, 'sources')).length, 1, JSON.stringify(made));
  assert.deepEqual(get(made, 'tileSize'), { x: 2, y: 2 }, JSON.stringify(made));
  const wide = parseTextContent(
    await call('resource_edit', {
      ...tileset,
      resourcePath: 'res://wide.tres',
      sources: [{ texture: 'res://late.png', tileSize: { x: 2, y: 1 } }],
    }),
  );
  assert.deepEqual(get(wide, 'tileSize'), { x: 2, y: 1 }, JSON.stringify(wide));
  assert.match(fileOf('set.tres'), /\[gd_resource type="TileSet"/);
  assert.equal(
    textOf(await call('resource_edit', tileset)),
    'res://set.tres already exists, and create_tileset builds a whole new TileSet, which would replace everything in it, the tiles a scene paints with among them. Give resourcePath a path nothing is at.',
  );

  const set = { op: 'modify', resourcePath: 'res://set.tres' };
  const square = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ];
  assert.equal(
    textOf(await call('resource_edit', { ...set, properties: { 'physics_layer_1/collision_layer': 1 } })),
    'TileSet has 0 physics layers, and a new one goes after the last, so physics_layer_1 cannot be written yet: write physics_layer_0 first.',
  );
  const layered = await call('resource_edit', {
    ...set,
    properties: {
      'physics_layer_0/collision_layer': 2,
      'sources/0/0:0/0/physics_layer_0/polygon_0/points': square,
    },
  });
  assert.equal(get(parseTextContent(layered), 'resourcePath'), 'res://set.tres', textOf(layered) ?? '');
  assert.match(fileOf('set.tres'), /^physics_layer_0\/collision_layer = 2$/m, fileOf('set.tres'));
  assert.match(
    fileOf('set.tres'),
    /^0:0\/0\/physics_layer_0\/polygon_0\/points = PackedVector2Array\(-1, -1, 1, -1, 1, 1, -1, 1\)$/m,
    fileOf('set.tres'),
  );
  await call('resource_edit', {
    ...set,
    properties: { 'custom_data_layer_0/name': 'damage', 'custom_data_layer_0/type': 'int' },
  });
  await call('resource_edit', { ...set, properties: { 'sources/0/1:0/0/custom_data_0': 5 } });
  assert.match(fileOf('set.tres'), /^custom_data_layer_0\/type = 2$/m, fileOf('set.tres'));
  const atlasId = /\[sub_resource type="TileSetAtlasSource" id="([^"]+)"\]/.exec(fileOf('set.tres'))?.[1];
  const atlasRead = parseTextContent(
    await call('resource_edit', { op: 'read', resourcePath: `res://set.tres::${atlasId}` }),
  );
  assert.deepEqual(
    [
      get(atlasRead, 'properties', '0:0/0/physics_layer_0/polygon_0/points', 0),
      get(atlasRead, 'properties', '1:0/0/custom_data_0'),
    ],
    [{ x: -1, y: -1, _type: 'Vector2' }, 5],
    JSON.stringify(atlasRead),
  );
  const terrains = await call('resource_edit', {
    ...set,
    properties: { 'terrain_set_0/mode': 1, 'terrain_set_0/terrain_0/name': 'Grass' },
  });
  assert.equal(get(parseTextContent(terrains), 'resourcePath'), 'res://set.tres', textOf(terrains) ?? '');
  assert.match(fileOf('set.tres'), /^terrain_set_0\/terrain_0\/name = "Grass"$/m, fileOf('set.tres'));
  const peering =
    textOf(
      await call('resource_edit', {
        ...set,
        properties: {
          'sources/0/0:0/0/terrain_set': 0,
          'sources/0/0:0/0/terrain_peering_bits/top_left_corner': 0,
        },
      }),
    ) ?? '';
  assert.match(
    peering,
    /^TileSetAtlasSource has no property 0:0\/0\/terrain_peering_bits\/top_left_corner\. The nearest it has (?:is|are) 0:0\/0\/terrains_peering_bit\/top_left_corner\b/,
    peering,
  );
  assert.equal(
    textOf(
      await call('resource_edit', {
        ...set,
        properties: { 'sources/0/1:0/0/physics_layer_0/polygon_1/points': square },
      }),
    ),
    '1:0/0/physics_layer_0 has 0 polygons, and a new one goes after the last, so 1:0/0/physics_layer_0/polygon_1 cannot be written yet: write 1:0/0/physics_layer_0/polygon_0 first.',
  );
  return made;
}

async function themeEngineBlankCells(fixture: ThemeEngineFixture, made: unknown): Promise<void> {
  const { call } = fixture;
  const spaced = parseTextContent(
    await call('resource_edit', {
      op: 'create_tileset',
      resourcePath: 'res://spaced.tres',
      sources: [{ texture: 'res://atlas.png', tileSize: { x: 4, y: 4 } }],
    }),
  );
  assert.deepEqual(
    get(spaced, 'sources', 0),
    {
      sourceId: 0,
      texture: 'res://atlas.png',
      tiles: 1,
      leftBlank: [{ x: 1, y: 0 }],
      notInAnyTile: 'res://atlas.png is 10 by 4, so 2 px on the right is in no 4 by 4 tile.',
    },
    JSON.stringify(spaced),
  );
  assert.equal(get(made, 'sources', 0, 'leftBlank'), undefined, 'a picture with no blank cell names none');
  assert.equal(get(made, 'sources', 0, 'notInAnyTile'), undefined, 'and one the tiles divide has no strip');
}

async function themeEngineTilemapCells(fixture: ThemeEngineFixture): Promise<void> {
  const { call, fileOf, project } = fixture;
  writeFileSync(
    join(project, 'map.tscn'),
    '[gd_scene format=3]\n\n[node name="Map" type="Node2D"]\n\n[node name="Ground" type="TileMapLayer" parent="."]\n\n' +
      '[node name="Built" type="TileMapLayer" parent="."]\n\n[node name="Bare" type="TileMapLayer" parent="."]\n',
  );
  const bare = { scenePath: 'res://map.tscn', nodePath: 'Bare' };
  const cell = { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } };
  assert.equal(
    textOf(await call('scene_node', { ...bare, op: 'set_tilemap_cells', cells: [cell] })),
    'Bare has no TileSet, so no cell can name a source. scene_node set with properties {"tile_set": "res://..."} on Bare gives it one, a TileSet file such as resource_edit create_tileset makes.',
  );
  await call('scene_node', { ...bare, op: 'set', properties: { tile_set: 'res://set.tres' } });
  const given = parseTextContent(
    await call('scene_node', { ...bare, op: 'set_tilemap_cells', cells: [cell] }),
  );
  assert.equal(
    get(given, 'placed'),
    1,
    `and the call it names lets the paint through: ${JSON.stringify(given)}`,
  );
  const map = { scenePath: 'res://map.tscn', nodePath: 'Ground' };
  await call('scene_node', { ...map, op: 'set', properties: { tile_set: 'res://set.tres' } });
  assert.equal(
    textOf(
      await call('scene_node', {
        ...map,
        op: 'set',
        properties: { 'tile_set/physics_layer_1/collision_layer': 4 },
      }),
    ),
    'TileMapLayer.tile_set is res://set.tres, a file of its own, so physics_layer_1/collision_layer is written there, with resource_edit modify on res://set.tres.',
  );
  assert.equal(
    textOf(
      await call('scene_node', {
        ...map,
        op: 'set',
        properties: { 'tile_set:physics_layer_1/collision_layer': 4 },
      }),
    ),
    'TileMapLayer.tile_set is an Object, which a path does not step into: a path reaches the components of a vector, a colour, a rectangle or a transform. A property of the resource it holds is reached with a slash: tile_set/physics_layer_1/collision_layer.',
  );
  const built = { scenePath: 'res://map.tscn', nodePath: 'Built', op: 'set' };
  await call('scene_node', { ...built, properties: { tile_set: { _type: 'TileSet' } } });
  const reachedIn = await call('scene_node', {
    ...built,
    properties: { 'tile_set/physics_layer_0/collision_layer': 8 },
  });
  assert.deepEqual(
    get(parseTextContent(reachedIn), 'properties'),
    { 'tile_set/physics_layer_0/collision_layer': 8 },
    textOf(reachedIn) ?? '',
  );
  assert.match(
    fileOf('map.tscn'),
    /\[sub_resource type="TileSet" id="[^"]+"\]\nphysics_layer_0\/collision_layer = 8\n/,
    fileOf('map.tscn'),
  );
  const paint = async (cells: unknown[]): Promise<JsonRpcMessage> =>
    await call('scene_node', { ...map, op: 'set_tilemap_cells', cells });
  assert.equal(
    textOf(
      await paint([
        { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
        { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 5, y: 5 } },
        { coords: { x: 2, y: -1 }, sourceId: 3, atlasCoords: { x: 0, y: 0 } },
      ]),
    ),
    'cells[1] at (1, 0): source 0 has no tile at (5, 5). It has tiles at (0, 0), (0, 1), (1, 0), (1, 1). cells[2] at (2, -1) names source 3, and the TileSet has source 0. sourceId -1 erases a cell. Nothing was placed.',
  );
  const painted = parseTextContent(
    await paint([
      { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
      { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 1, y: 1 } },
    ]),
  );
  assert.deepEqual([get(painted, 'placed'), get(painted, 'erased')], [2, 0], JSON.stringify(painted));
  const erased = parseTextContent(await paint([{ coords: { x: 0, y: 0 }, sourceId: -1 }]));
  assert.deepEqual([get(erased, 'placed'), get(erased, 'erased')], [0, 1], JSON.stringify(erased));
  const twice = await paint([
    { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
    { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 1, y: 1 } },
    { coords: { x: 2, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
    { coords: { x: 2, y: 0 }, sourceId: -1 },
  ]);
  const ended = parseTextContent(twice);
  assert.deepEqual([get(ended, 'placed'), get(ended, 'erased')], [1, 1], textOf(twice) ?? '');
  assert.ok(
    fileOf('map.tscn').includes(
      'tile_map_data = PackedByteArray(0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0)\n',
    ),
    `the erased cell is gone from the file, as the editor saves it: ${fileOf('map.tscn')}`,
  );
  const ground = parseTextContent(await call('scene_node', { ...map, op: 'get' }));
  assert.deepEqual(
    get(ground, 'cells'),
    [{ coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 1, y: 1 }, alternativeTile: 0 }],
    JSON.stringify(ground),
  );
  const tree = parseTextContent(
    await call('scene_tree', { scenePath: 'res://map.tscn', includeProperties: true }),
  );
  assert.deepEqual(
    asArray(get(tree, 'tree', 'children')).map((child) => [
      get(child, 'name'),
      get(child, 'cellCount'),
      get(child, 'cellsListedBy'),
    ]),
    [
      ['Ground', 1, 'scene_node get with nodePath Ground, which lists them as set_tilemap_cells takes them'],
      ['Built', undefined, undefined],
      ['Bare', 1, 'scene_node get with nodePath Bare, which lists them as set_tilemap_cells takes them'],
    ],
    JSON.stringify(tree),
  );
  writeFileSync(
    join(project, 'old.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="TileSet" path="res://set.tres" id="1_set"]\n\n' +
      '[node name="Old" type="TileMap"]\ntile_set = ExtResource("1_set")\n',
  );
  const old = { scenePath: 'res://old.tscn', nodePath: '.', op: 'set_tilemap_cells' };
  await call('scene_node', {
    ...old,
    cells: [
      { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
      { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 1, y: 1 } },
    ],
  });
  const oldErased = parseTextContent(
    await call('scene_node', { ...old, cells: [{ coords: { x: 0, y: 0 }, sourceId: -1 }] }),
  );
  assert.deepEqual([get(oldErased, 'placed'), get(oldErased, 'erased')], [0, 1], JSON.stringify(oldErased));
  assert.ok(
    fileOf('old.tscn').includes('layer_0/tile_data = PackedInt32Array(1, 65536, 1)\n'),
    `the erased cell is gone from the TileMap's file: ${fileOf('old.tscn')}`,
  );
  assert.equal(
    textOf(await call('scene_node', { ...map, op: 'set', properties: { tile_set: 'res://missing.tres' } })),
    "No resource at res://missing.tres for tile_set. The project's .tres files are res://box.tres, res://set.tres, res://spaced.tres, res://theme.tres, res://variant.tres, res://wide.tres.",
  );

  const buses = { resourcePath: 'res://buses.tres', op: 'modify' };
  await call('resource_edit', { ...buses, op: 'create', resourceType: 'AudioBusLayout' });
  const skipped =
    textOf(await call('resource_edit', { ...buses, properties: { 'bus/2/name': 'Music' } })) ?? '';
  assert.match(
    skipped,
    /^Setting bus\/2\/name would also make bus\/1, which nothing was given for: write bus\/1 first\./,
    skipped,
  );
  const sfx =
    textOf(
      await call('resource_edit', {
        ...buses,
        properties: {
          'bus/1/name': 'Sfx',
          'bus/1/send': 'Master',
          'bus/1/effect/0/effect': { _type: 'AudioEffectReverb' },
          'bus/1/effect/0/enabled': true,
        },
      }),
    ) ?? '';
  assert.match(sfx, /^\{/, sfx);
  const layout = fileOf('buses.tres');
  for (const line of [
    /\[sub_resource type="AudioEffectReverb" id="([^"]+)"\]/,
    /\nbus\/1\/name = &"Sfx"\n/,
    /\nbus\/1\/send = &"Master"\n/,
    /\nbus\/1\/effect\/0\/effect = SubResource\("[^"]+"\)\n/,
    /\nbus\/1\/effect\/0\/enabled = true\n/,
  ]) {
    assert.match(layout, line, layout);
  }
  assert.doesNotMatch(layout, /bus\/2\//, `the refused write made no bus 2: ${layout}`);

  const frames = { resourcePath: 'res://frames.tres', op: 'modify' };
  await call('resource_edit', { ...frames, op: 'create', resourceType: 'SpriteFrames' });
  const animated =
    textOf(
      await call('resource_edit', {
        ...frames,
        properties: {
          animations: [
            {
              name: 'rest',
              speed: 8,
              loop: true,
              frames: [{ texture: { _type: 'Resource', path: 'res://late.png' }, duration: 1 }],
            },
            { name: 'idle', speed: 5, loop: false, frames: [] },
          ],
        },
      }),
    ) ?? '';
  assert.match(animated, /^\{/, animated);
  assert.match(
    fileOf('frames.tres'),
    /"loop": 0,\n"name": &"idle",[\s\S]*"texture": ExtResource\("[^"]+"\)[\s\S]*"loop": 1,\n"name": &"rest",/,
    fileOf('frames.tres'),
  );
  writeFileSync(join(project, 'kept.png'), solidPng(4, 4, 4));
  writeFileSync(join(project, 'kept.png.import'), '[remap]\n\nimporter="keep"\n');
  const kept =
    textOf(
      await call('resource_edit', {
        ...frames,
        properties: {
          animations: [
            {
              name: 'rest',
              speed: 8,
              loop: true,
              frames: [{ texture: { _type: 'Resource', path: 'res://kept.png' } }],
            },
          ],
        },
      }),
    ) ?? '';
  assert.match(
    kept,
    /res:\/\/kept\.png is imported with importer keep, which makes no resource of it for the value\. Set importer in res:\/\/kept\.png\.import to the one wanted, such as texture for an image, then project_import reimport with resourcePath res:\/\/kept\.png imports it\./,
    kept,
  );
}
