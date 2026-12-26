import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { get } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { ENGINE_CALL_TIMEOUT_MS } from '../support/regression/played-games.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { ServerProcess } from '../support/server.js';
import { sweep } from '../support/sweep.js';

export async function testAWriteReadsWhatThePropertyDeclares(): Promise<void> {
  const engine = resolveGodotPath();
  if (!engine) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('declared values regression skipped (Godot not found)');
    return;
  }
  const project = mkdtempSync(join(tmpdir(), 'gdharness-declared-'));
  const runtimeDir = mkdtempSync(join(tmpdir(), 'gdharness-declared-rt-'));
  writeFileSync(
    join(project, 'project.godot'),
    'config_version=5\n\n[application]\n\nconfig/name="Declared"\n',
  );
  writeFileSync(
    join(project, 'item_data.gd'),
    'class_name ItemData\nextends Resource\n\nenum Kind { SWORD, SHIELD, POTION }\n\n' +
      '@export var title: String = ""\n@export var kind: Kind = Kind.SWORD\n@export var tags: Array[String] = []\n' +
      '@export var icon: Texture2D\n@export_range(0, 10) var rarity: int = 0\n@export_range(0, 10, 1, "or_greater") var level: int = 0\n' +
      '@export var growth: Curve\n@export_range(0, 10, 0.5) var reach: float = 0.0\n' +
      '@export_file("*.png", "*.jpg") var art_path: String = ""\n@export_color_no_alpha var tint: Color = Color.WHITE\n',
  );
  writeFileSync(
    join(project, 'icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#3366ff"/></svg>\n',
  );
  writeFileSync(join(project, 'speaker.tscn'), '[gd_scene format=3]\n\n[node name="Speaker" type="Node"]\n');
  writeFileSync(join(project, 'broken.gd'), 'extends Node\n\nfunc _ready() -> void:\n\tvar x: int = (1 +\n');
  writeFileSync(
    join(project, 'default_bus_layout.tres'),
    '[gd_resource type="AudioBusLayout" format=3]\n\n[resource]\nbus/1/name = &"Music"\nbus/1/solo = false\n' +
      'bus/1/mute = false\nbus/1/bypass_fx = false\nbus/1/volume_db = 0.0\nbus/1/send = &"Master"\n',
  );
  const server = new ServerProcess({
    env: { GODOT_PATH: engine, GDHARNESS_RUNTIME_DIR: runtimeDir, GDHARNESS_PROJECT: project },
  });
  const request = async (name: string, args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await server.request(
      'tools/call',
      { name, arguments: { projectPath: project, ...args } },
      ENGINE_CALL_TIMEOUT_MS,
    );
  const modify = async (properties: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await request('resource_edit', { op: 'modify', resourcePath: 'res://sword.tres', properties });
  const written = async (properties: Record<string, unknown>): Promise<unknown> => {
    const response = await modify(properties);
    const answer = parseTextContent(response);
    assert.ok(
      answer !== null,
      `${JSON.stringify(properties)}: ${textOf(response) ?? JSON.stringify(response)}`,
    );
    return answer;
  };
  const refused = async (properties: Record<string, unknown>): Promise<string> => {
    const response = await modify(properties);
    assert.equal(get(response, 'result', 'isError'), true, `${JSON.stringify(properties)} is refused`);
    return textOf(response) ?? '';
  };
  const file = (): string => readFileSync(join(project, 'sword.tres'), 'utf8');
  try {
    await server.initialize('regression-test');
    const made = parseTextContent(
      await request('resource_edit', {
        op: 'create',
        resourcePath: 'res://sword.tres',
        resourceType: 'Resource',
        script: 'res://item_data.gd',
      }),
    );
    assert.equal(get(made, 'resourcePath'), 'res://sword.tres', JSON.stringify(made));

    const speaker = async (bus: string): Promise<JsonRpcMessage> =>
      await request('scene_node', {
        op: 'add',
        scenePath: 'res://speaker.tscn',
        parentNodePath: '.',
        nodeType: 'AudioStreamPlayer',
        nodeName: `Bus${bus}`,
        properties: { bus },
      });
    const music = await speaker('Music');
    assert.equal(get(music, 'result', 'isError'), undefined, textOf(music) ?? '');
    assert.deepEqual(
      get(parseTextContent(music), 'properties'),
      { bus: 'Music' },
      `an add says what it wrote: ${textOf(music) ?? ''}`,
    );
    assert.match(readFileSync(join(project, 'speaker.tscn'), 'utf8'), /^bus = &"Music"$/m);
    assert.equal(
      textOf(await speaker('Musik')),
      'AudioStreamPlayer.bus takes the name of one of the project\'s audio buses, and "Musik" is none of them, so it would play on Master. The nearest is Music. project_info include audio_buses lists them, and project_settings add_audio_bus adds one. Nothing was written.',
    );
    assert.match(
      textOf(await speaker('Drums')) ?? '',
      /and "Drums" is none of them, so it would play on Master\. The buses are Master, Music\. project_info/,
    );
    const speakerFile = readFileSync(join(project, 'speaker.tscn'), 'utf8');
    const broken = await request('scene_node', {
      op: 'add',
      scenePath: 'res://speaker.tscn',
      parentNodePath: '.',
      nodeType: 'Node',
      nodeName: 'Broken',
      properties: { script: 'res://broken.gd' },
    });
    assert.equal(get(broken, 'result', 'isError'), true, textOf(broken) ?? '');
    assert.match(
      textOf(broken) ?? '',
      /res:\/\/broken\.gd does not compile, or a script it uses does not, so it cannot be given to script\. script_diagnostics names its errors\./,
    );
    assert.equal(readFileSync(join(project, 'speaker.tscn'), 'utf8'), speakerFile, 'and nothing was written');

    const rarity = 'ItemData has no property rarety. The nearest it has is rarity.';
    assert.equal(await refused({ rarety: 1 }), rarity);
    assert.equal(
      await refused({ title: 'Blade', rarety: 1 }),
      `${rarity} None of the 2 properties given was written.`,
    );
    assert.equal(await refused({ 'rarety:x': 1 }), rarity);
    assert.equal(
      await refused({ zzz: 1 }),
      'ItemData has no property zzz. Its script declares art_path, growth, icon, kind, level, rarity, reach, tags, tint, title.',
    );
    assert.equal(
      await refused({ 'title:x': 1 }),
      'ItemData.title is a String, which a path does not step into: a path reaches the components of a vector, a colour, a rectangle or a transform.',
    );
    const axis = async (properties: Record<string, unknown>): Promise<string> =>
      textOf(
        await request('scene_node', {
          op: 'add',
          scenePath: 'res://speaker.tscn',
          parentNodePath: '.',
          nodeType: 'Node2D',
          nodeName: 'Spot',
          properties,
        }),
      ) ?? '';
    assert.equal(
      await axis({ 'position:z': 1 }),
      'Node2D.position is a Vector2, so it has no z. It has x, y.',
    );
    assert.equal(
      await axis({ zzz: 1 }),
      'Node2D has no property zzz. editor_classes info with className Node2D and includeInherited true lists the ones it has.',
    );
    const plain = async (properties: Record<string, unknown>): Promise<string> =>
      textOf(
        await request('scene_node', {
          op: 'add',
          scenePath: 'res://speaker.tscn',
          parentNodePath: '.',
          nodeType: 'Node',
          nodeName: 'Plain',
          properties,
        }),
      ) ?? '';
    assert.equal(
      await plain({ anchor_left: 0.5 }),
      'Node has no property anchor_left. Control declares it, and the classes under it have it too, such as BaseButton or ColorRect.',
    );
    assert.match(
      await plain({ modulate: { _type: 'Color', r: 1, g: 0, b: 0, a: 1 } }),
      /^Node has no property modulate\. CanvasItem, \w+, \w+ and \d+ more declare it\.$/,
    );
    assert.equal(
      await axis({ 'position:z': 1, visible: false }),
      'Node2D.position is a Vector2, so it has no z. It has x, y. None of the 2 properties given was written.',
    );

    const choice = async (op: 'add' | 'set', properties: Record<string, unknown>): Promise<JsonRpcMessage> =>
      await request('scene_node', {
        op,
        scenePath: 'res://speaker.tscn',
        ...(op === 'add'
          ? { parentNodePath: '.', nodeType: 'OptionButton', nodeName: 'Quality' }
          : { nodePath: 'Quality' }),
        properties,
      });
    const keptAs = (count: string, label: string, prefix: string): string =>
      `It keeps its ${label} as ${count}, how many there are, and each one's text, icon, id, disabled, separator under ${prefix}0/ for the first, ${prefix}1/ for the second and so on: give ${count} before the fields of the entries it makes.`;
    assert.equal(
      textOf(await choice('add', { items: ['Low', 'High'], selected: 1 })),
      `OptionButton has no property items. ${keptAs('item_count', 'items', 'popup/item_')} None of the 2 properties given was written.`,
    );
    const chosen = await choice('add', {
      item_count: 2,
      'popup/item_0/text': 'Low',
      'popup/item_1/text': 'High',
      'popup/item_1/id': 1,
      selected: 1,
    });
    assert.equal(get(chosen, 'result', 'isError'), undefined, textOf(chosen) ?? '');
    const options = readFileSync(join(project, 'speaker.tscn'), 'utf8');
    for (const line of [/^item_count = 2$/m, /^popup\/item_1\/text = "High"$/m, /^selected = 1$/m]) {
      assert.match(options, line, options);
    }
    assert.equal(
      textOf(await choice('set', { Items: [] })),
      `OptionButton has no property Items. ${keptAs('item_count', 'items', 'popup/item_')}`,
    );

    const fixture: DeclaredValuesFixture = { request, modify, written, refused, file, project };
    await declaredEnumsNumbersAndRanges(fixture);
    await declaredPicturesAndShaderParameters(fixture);
    const grown = await declaredResourcesBuiltIntoAFile(fixture);
    const hero = await declaredClassNamesOnNodesAndResources(fixture, grown);
    await declaredTypedListsOnNodesOfALoadedScene(fixture, hero);
    await declaredBusesRenamedAndResent(fixture);
  } finally {
    await server.stop();
    sweep(project, runtimeDir);
  }
}

interface DeclaredValuesFixture {
  request: (name: string, args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  modify: (properties: Record<string, unknown>) => Promise<JsonRpcMessage>;
  written: (properties: Record<string, unknown>) => Promise<unknown>;
  refused: (properties: Record<string, unknown>) => Promise<string>;
  file: () => string;
  project: string;
}

async function declaredEnumsNumbersAndRanges(fixture: DeclaredValuesFixture): Promise<void> {
  const { written, refused, file } = fixture;
  const potion = await written({ kind: 'POTION' });
  assert.deepEqual(
    get(potion, 'properties'),
    { kind: 2 },
    `the answer has what the engine kept: ${JSON.stringify(potion)}`,
  );
  assert.match(file(), /^kind = 2$/m, file());
  await written({ kind: 'shield' });
  assert.match(file(), /^kind = 1$/m, file());
  const unknown = await refused({ kind: 'AXE' });
  assert.match(
    unknown,
    /ItemData\.kind is an enum, and AXE is none of its values: send SWORD \(0\), SHIELD \(1\), POTION \(2\) by name or by number\.$/m,
    unknown,
  );
  const misspelt = await refused({ kind: 'SHIELDS' });
  assert.match(misspelt, /by name or by number\. The nearest is SHIELD\./, misspelt);
  assert.match(file(), /^kind = 1$/m, 'a refused name leaves the file as it was');
  const beyond = await written({ kind: 7 });
  assert.deepEqual(
    get(beyond, 'outsideDeclared'),
    { kind: '7 is none of the values kind declares: SWORD (0), SHIELD (1), POTION (2).' },
    JSON.stringify(beyond),
  );
  assert.match(file(), /^kind = 7$/m, 'a number outside the enum is still written as given');

  const listed = await refused({ tags: [1, 2] });
  assert.match(
    listed,
    /ItemData\.tags is Array and item 0 of the list given is a number, not String\. Send text as a JSON string, "1", with no quote marks inside it\. Setting it would save a different value/,
    listed,
  );
  const titled = await refused({ title: 5 });
  assert.match(
    titled,
    /ItemData\.title is String and the value given is a number, which cannot become one\. Send text as a JSON string, "5", with no quote marks inside it\./,
    titled,
  );
  await written({ tags: ['1', '2'] });
  assert.match(file(), /^tags = Array\[String\]\(\["1", "2"\]\)$/m, file());

  const together = await refused({ title: 'Sword', kind: 'AXE' });
  assert.match(together, / None of the 2 properties given was written\.$/m, together);
  assert.doesNotMatch(file(), /^title = /m, file());
  assert.doesNotMatch(
    await refused({ kind: 'AXE' }),
    /None of the/,
    'one property refused alone says nothing of others',
  );

  const ranged = await written({ rarity: 12, level: 40 });
  assert.deepEqual(
    get(ranged, 'outsideDeclared'),
    {
      rarity:
        '12 is outside the range rarity declares, 0 to 10, which the inspector holds it to. The engine stores it as given.',
    },
    JSON.stringify(ranged),
  );
  assert.match(file(), /^rarity = 12$/m, file());
  const besides = await written({
    reach: 0.3,
    art_path: 'res://sound.wav',
    tint: { r: 1, g: 0.5, b: 0, a: 0.5 },
  });
  assert.deepEqual(
    get(besides, 'outsideDeclared'),
    {
      reach:
        '0.3 is not a step of 0.5 from 0, as reach declares, which the inspector rounds it to. The engine stores it as given.',
      art_path:
        '"res://sound.wav" is none of the files art_path takes, *.png, *.jpg, which the inspector\'s file dialog holds it to. The engine stores it as given.',
      tint: 'tint is declared with no alpha, so the inspector neither shows nor sets one, and the colour given has alpha 0.5. The engine stores it as given.',
    },
    JSON.stringify(besides),
  );
  assert.equal(
    get(
      await written({ rarity: 4, reach: 7.5, art_path: 'res://Art.PNG', tint: { r: 1, g: 0.5, b: 0, a: 1 } }),
      'outsideDeclared',
    ),
    undefined,
    'a value in range, a step, a matching file and an opaque colour are noted for nothing',
  );
}

async function declaredPicturesAndShaderParameters(fixture: DeclaredValuesFixture): Promise<void> {
  const { request, written, refused, file, project } = fixture;
  const raw = await refused({ icon: 'res://icon.svg' });
  assert.match(
    raw,
    /res:\/\/icon\.svg is there, but it has never been imported, so the engine has no resource to load from it for icon\. project_import reimport with resourcePath res:\/\/icon\.svg imports it\./,
    raw,
  );
  assert.match(await refused({ icon: 'res://nowhere.svg' }), /No resource at res:\/\/nowhere\.svg for icon/);
  const imported = await request('project_import', { op: 'reimport', resourcePath: 'res://icon.svg' });
  assert.ok(existsSync(join(project, 'icon.svg.import')), textOf(imported) ?? JSON.stringify(imported));
  await written({ icon: 'res://icon.svg' });
  assert.match(file(), /path="res:\/\/icon\.svg"/, file());

  const read = parseTextContent(
    await request('resource_edit', { op: 'read', resourcePath: 'res://sword.tres' }),
  );
  assert.deepEqual(
    [get(read, 'resourceType'), get(read, 'scriptClass'), get(read, 'script')],
    ['Resource', 'ItemData', 'res://item_data.gd'],
    JSON.stringify(read),
  );

  writeFileSync(
    join(project, 'glow.gdshader'),
    'shader_type canvas_item;\n\nuniform float glow_power : hint_range(0.0, 2.0) = 1.0;\nuniform vec4 tint : source_color;\n',
  );
  const material = async (
    resourcePath: string,
    properties: Record<string, unknown>,
  ): Promise<JsonRpcMessage> => await request('resource_edit', { op: 'modify', resourcePath, properties });
  for (const [resourcePath, shader] of [
    ['res://glow.tres', { shader: 'res://glow.gdshader' }],
    ['res://bare.tres', {}],
  ] as const) {
    const created = await request('resource_edit', {
      op: 'create',
      resourcePath,
      resourceType: 'ShaderMaterial',
      properties: shader,
    });
    assert.ok(parseTextContent(created) !== null, textOf(created) ?? JSON.stringify(created));
  }
  assert.equal(
    textOf(await material('res://glow.tres', { 'shader_parameter/glow_powr': 1.5 })),
    'res://glow.gdshader declares no uniform glow_powr, which shader_parameter/glow_powr would set. The nearest it has is glow_power.',
  );
  assert.equal(
    textOf(await material('res://glow.tres', { 'shader_parameter/speed': 1.5 })),
    'res://glow.gdshader declares no uniform speed, which shader_parameter/speed would set. It has glow_power, tint.',
  );
  assert.equal(
    textOf(await material('res://bare.tres', { 'shader_parameter/glow_power': 1.5 })),
    'The ShaderMaterial has no shader, so it has no parameter glow_power yet. Set shader first.',
  );
  const lit = await material('res://glow.tres', { 'shader_parameter/glow_power': 1.5 });
  assert.ok(parseTextContent(lit) !== null, textOf(lit) ?? JSON.stringify(lit));
  assert.match(readFileSync(join(project, 'glow.tres'), 'utf8'), /^shader_parameter\/glow_power = 1\.5$/m);
  assert.equal(get(parseTextContent(lit), 'alsoSaved'), undefined, textOf(lit) ?? '');
  writeFileSync(
    join(project, 'glow.gdshader'),
    'shader_type canvas_item;\n\nuniform float glow_strength : hint_range(0.0, 2.0) = 1.0;\nuniform vec4 tint : source_color;\n',
  );
  const stale = parseTextContent(
    await request('resource_edit', { op: 'read', resourcePath: 'res://glow.tres' }),
  );
  assert.deepEqual(get(stale, 'notLoaded'), ['shader_parameter/glow_power'], JSON.stringify(stale));
  assert.equal(
    textOf(await material('res://glow.tres', { tint: { _type: 'Color', r: 1, g: 0, b: 0, a: 1 } })),
    'ShaderMaterial has no property tint. Its shader declares the uniform tint, which shader_parameter/tint sets.',
  );
  writeFileSync(
    join(project, 'note.tres'),
    '[gd_resource type="Resource" format=3]\n\n[resource]\nresource_name = "first \\"\nhidden = 1"\n',
  );
  const note = parseTextContent(
    await request('resource_edit', { op: 'read', resourcePath: 'res://note.tres' }),
  );
  assert.deepEqual(
    [get(note, 'notLoaded'), get(note, 'properties', 'resource_name')],
    [undefined, 'first "\nhidden = 1'],
    JSON.stringify(note),
  );
  const tinted = await material('res://glow.tres', {
    'shader_parameter/tint': { _type: 'Color', r: 1, g: 0, b: 0, a: 1 },
  });
  assert.deepEqual(
    get(parseTextContent(tinted), 'alsoSaved'),
    [{ property: 'shader_parameter/glow_power', was: '1.5' }],
    textOf(tinted) ?? JSON.stringify(tinted),
  );
  assert.match(
    readFileSync(join(project, 'glow.tres'), 'utf8'),
    /^shader_parameter\/tint = Color\(1, 0, 0, 1\)$/m,
  );
}

async function declaredResourcesBuiltIntoAFile(fixture: DeclaredValuesFixture): Promise<unknown> {
  const { request, written, file, project } = fixture;
  const point = { _type: 'Vector2', x: 0.5, y: 20 };
  await written({ growth: { _type: 'Curve', max_value: 50, point_count: 1, 'point_0/position': point } });
  assert.match(file(), /^growth = SubResource\("[^"]+"\)$/m);
  assert.match(file(), /^_limits = \[0\.0, 50\.0, 0\.0, 1\.0\]$/m);
  const grown = parseTextContent(
    await request('resource_edit', { op: 'read', resourcePath: 'res://sword.tres' }),
  );
  const growth = {
    _type: 'Curve',
    max_value: 50,
    point_count: 1,
    'point_0/position': point,
    'point_0/right_tangent': 0,
    'point_0/right_mode': 0,
  };
  assert.deepEqual(get(grown, 'properties', 'growth'), growth, JSON.stringify(grown));
  await written({ growth: { _type: 'Curve' } });
  await written({ growth: get(grown, 'properties', 'growth') });
  assert.deepEqual(
    get(
      parseTextContent(await request('resource_edit', { op: 'read', resourcePath: 'res://sword.tres' })),
      'properties',
      'growth',
    ),
    growth,
    'and what was read writes back as it was',
  );
  const withDefaults = parseTextContent(
    await request('resource_edit', { op: 'read', resourcePath: 'res://sword.tres', includeDefaults: true }),
  );
  assert.deepEqual(
    [
      get(withDefaults, 'properties', 'growth', 'min_value'),
      get(withDefaults, 'properties', 'growth', 'bake_resolution'),
    ],
    [0, 100],
    `includeDefaults reaches into the Curve the file builds in: ${JSON.stringify(withDefaults)}`,
  );
  writeFileSync(
    join(project, 'ease.tres'),
    '[gd_resource type="Curve" format=3]\n\n[resource]\n_data = [Vector2(0, 0), 0.0, 0.0, 0, 0, Vector2(1, 1), 0.0, 0.0, 0, 0]\npoint_count = 2\n',
  );
  assert.deepEqual(
    get(
      parseTextContent(await request('resource_edit', { op: 'read', resourcePath: 'res://ease.tres' })),
      'properties',
    ),
    {
      point_count: 2,
      'point_0/position': { x: 0, y: 0, _type: 'Vector2' },
      'point_0/right_tangent': 0,
      'point_0/right_mode': 0,
      'point_1/position': { x: 1, y: 1, _type: 'Vector2' },
      'point_1/left_tangent': 0,
      'point_1/left_mode': 0,
    },
    'a Curve file reads in the names a write takes',
  );
  rmSync(join(project, 'ease.tres'));
  writeFileSync(
    join(project, 'ramp.tres'),
    '[gd_resource type="Curve" format=3]\n\n[resource]\n_data = [Vector2(0, 0), 0.0, 0.0, 0, 0, Vector2(0.5, 1), 0.0, 0.0, 0, 0]\npoint_count = 2\n',
  );
  const pointAdded = await request('resource_edit', {
    op: 'modify',
    resourcePath: 'res://ramp.tres',
    properties: { point_count: 3, 'point_2/position': { x: 1, y: 0.2 } },
  });
  assert.deepEqual(
    [
      get(parseTextContent(pointAdded), 'alsoChanged'),
      readFileSync(join(project, 'ramp.tres'), 'utf8').split('[resource]\n')[1],
    ],
    [
      undefined,
      '_data = [Vector2(0, 0), 0.0, 0.0, 0, 0, Vector2(0.5, 1), 0.0, 0.0, 0, 0, Vector2(1, 0.2), 0.0, 0.0, 0, 0]\npoint_count = 3\n',
    ],
    textOf(pointAdded) ?? JSON.stringify(pointAdded),
  );
  rmSync(join(project, 'ramp.tres'));
  writeFileSync(join(project, 'link.gd'), 'extends Resource\n\n@export var next: Resource\n');
  writeFileSync(
    join(project, 'ring.gd'),
    'extends Resource\n\n@export var label: String = "":\n\tset(value):\n\t\tlabel = value\n\t\tnext = self\n' +
      '@export var next: Resource\n',
  );
  writeFileSync(
    join(project, 'chain.tres'),
    '[gd_resource type="Resource" load_steps=2 format=3]\n\n' +
      '[ext_resource type="Script" path="res://link.gd" id="1_link"]\n\n' +
      '[resource]\nscript = ExtResource("1_link")\n',
  );
  const ringed = await request('resource_edit', {
    op: 'modify',
    resourcePath: 'res://chain.tres',
    properties: { next: { _type: 'Resource', script: 'res://ring.gd', label: 'ring' } },
  });
  assert.ok(parseTextContent(ringed) !== null, textOf(ringed) ?? JSON.stringify(ringed));
  const chain = readFileSync(join(project, 'chain.tres'), 'utf8');
  const ring = /^\[sub_resource type="Resource" id="([^"]+)"\]$/m.exec(chain)?.[1];
  assert.ok(ring, chain);
  assert.equal(chain.split(`next = SubResource("${ring}")`).length, 3, chain);

  return grown;
}

async function declaredClassNamesOnNodesAndResources(
  fixture: DeclaredValuesFixture,
  grown: unknown,
): Promise<{ scenePath: string; nodePath: string; op: string }> {
  const { request, project } = fixture;
  assert.deepEqual(get(grown, 'properties', 'icon'), {
    path: 'res://icon.svg',
    class: 'CompressedTexture2D',
    _type: 'Resource',
  });

  writeFileSync(
    join(project, 'player.gd'),
    'class_name Player\nextends CharacterBody2D\n\n@export var speed: float = 120.0\n@export var item: Resource\n' +
      '@export var pack: Array[ItemData]\n@export var named: Dictionary[String, ItemData]\n' +
      '@export var mates: Array[Node]\n@export_enum("Day", "Night") var shift: String = "Day"\n' +
      '@export var lives: int = 3:\n\tset(value):\n\t\tlives = clampi(value, 0, 9)\n',
  );
  writeFileSync(
    join(project, 'hero.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[ext_resource type="Script" path="res://player.gd" id="1_player"]\n\n' +
      '[node name="Hero" type="CharacterBody2D"]\nscript = ExtResource("1_player")\n\n' +
      '[node name="Buddy" type="Node2D" parent="."]\n',
  );
  const classes = await request('project_import', { op: 'refresh_classes' });
  assert.match(
    readFileSync(join(project, '.godot', 'global_script_class_cache.cfg'), 'utf8'),
    /"class": &"Player"/,
    textOf(classes) ?? JSON.stringify(classes),
  );
  const hero = { scenePath: 'res://hero.tscn', nodePath: '.', op: 'set' };
  assert.equal(
    textOf(await request('scene_node', { ...hero, properties: { speed: 'fast' } })),
    'Player.speed is float and the value given is String, which cannot become one. Setting it would save a different value than the one asked for.',
  );
  const fast = await request('scene_node', { ...hero, properties: { speed: 300 } });
  assert.ok(parseTextContent(fast) !== null, textOf(fast) ?? JSON.stringify(fast));
  assert.match(readFileSync(join(project, 'hero.tscn'), 'utf8'), /^speed = 300\.0$/m);

  const floating = await request('scene_node', {
    ...hero,
    properties: { motion_mode: 'MOTION_MODE_FLOATING' },
  });
  assert.ok(parseTextContent(floating) !== null, textOf(floating) ?? JSON.stringify(floating));
  assert.match(readFileSync(join(project, 'hero.tscn'), 'utf8'), /^motion_mode = 1$/m);
  const glowing = await request('scene_node', {
    ...hero,
    properties: { material: { _type: 'CanvasItemMaterial', blend_mode: 'BLEND_MODE_ADD' } },
  });
  assert.ok(parseTextContent(glowing) !== null, textOf(glowing) ?? JSON.stringify(glowing));
  assert.match(readFileSync(join(project, 'hero.tscn'), 'utf8'), /^blend_mode = 1$/m);
  const bottom = await request('scene_node', {
    scenePath: 'res://hero.tscn',
    op: 'add',
    nodeType: 'Label',
    nodeName: 'Words',
    properties: { vertical_alignment: 'VERTICAL_ALIGNMENT_BOTTOM' },
  });
  assert.ok(parseTextContent(bottom) !== null, textOf(bottom) ?? JSON.stringify(bottom));
  assert.match(readFileSync(join(project, 'hero.tscn'), 'utf8'), /^vertical_alignment = 2$/m);
  const unstrict = readFileSync(join(project, 'project.godot'), 'utf8');
  writeFileSync(
    join(project, 'project.godot'),
    `${unstrict}\n[debug]\n\ngdscript/warnings/untyped_declaration=2\ngdscript/warnings/inferred_declaration=2\n`,
  );
  const centred = await request('scene_node', {
    scenePath: 'res://hero.tscn',
    op: 'add',
    nodeType: 'Label',
    nodeName: 'Centred',
    properties: { horizontal_alignment: 'HORIZONTAL_ALIGNMENT_CENTER' },
  });
  writeFileSync(join(project, 'project.godot'), unstrict);
  assert.ok(parseTextContent(centred) !== null, textOf(centred) ?? JSON.stringify(centred));
  assert.match(readFileSync(join(project, 'hero.tscn'), 'utf8'), /^horizontal_alignment = 1$/m);
  await request('scene_node', { ...hero, op: 'delete', nodePath: 'Centred' });
  assert.equal(
    textOf(
      await request('scene_node', {
        ...hero,
        nodePath: 'Words',
        properties: { vertical_alignment: 'VERTICAL_ALIGNMENT_BOTOM' },
      }),
    ),
    'Label.vertical_alignment is an enum, and VERTICAL_ALIGNMENT_BOTOM is none of its values: send Top (0), Center (1), Bottom (2), Fill (3) by name or by number.',
  );
  await request('scene_node', { ...hero, op: 'delete', nodePath: 'Words' });
  assert.equal(
    textOf(await request('scene_node', { ...hero, properties: { motion_mode: 'MOTION_MODE_FLYING' } })),
    "Player.motion_mode is an enum, and MOTION_MODE_FLYING is none of its values: send Grounded (0), Floating (1) by name, by number or by the engine's constant, such as MOTION_MODE_GROUNDED. The nearest are MOTION_MODE_FLOATING, MOTION_MODE_GROUNDED.",
  );
  const held = parseTextContent(
    await request('scene_node', { ...hero, properties: { item: 'res://sword.tres' } }),
  );
  assert.deepEqual(get(held, 'properties', 'item'), {
    path: 'res://sword.tres',
    class: 'Resource',
    _type: 'Resource',
    scriptClass: 'ItemData',
  });

  return hero;
}

async function declaredTypedListsOnNodesOfALoadedScene(
  fixture: DeclaredValuesFixture,
  hero: { scenePath: string; nodePath: string; op: string },
): Promise<void> {
  const { request, project } = fixture;
  const packed = await request('scene_node', {
    ...hero,
    properties: {
      pack: ['res://sword.tres', { _type: 'ItemData', title: 'Shield' }],
      named: {
        best: 'res://sword.tres',
        spare: { _type: 'Resource', script: 'res://item_data.gd', title: 'Spare' },
      },
      mates: ['Buddy'],
    },
  });
  assert.ok(parseTextContent(packed) !== null, textOf(packed) ?? JSON.stringify(packed));
  const heroListed = readFileSync(join(project, 'hero.tscn'), 'utf8');
  for (const line of [
    /^pack = Array\[ExtResource\("[^"]+"\)\]\(\[ExtResource\("[^"]+"\), SubResource\("[^"]+"\)\]\)$/m,
    /^named = Dictionary\[String, ExtResource\("[^"]+"\)\]\(\{\n"best": ExtResource\("[^"]+"\),\n"spare": SubResource\("[^"]+"\)\n\}\)$/m,
    /^mates = \[NodePath\("Buddy"\)\]$/m,
    /node_paths=PackedStringArray\("mates"\)/,
    /^title = "Shield"$/m,
    /^title = "Spare"$/m,
  ]) {
    assert.match(heroListed, line);
  }
  for (const [properties, refusal] of [
    [{ pack: [{ _type: 'Curve' }] }, 'Player.pack holds ItemData, and item 0 of the list given is Curve.'],
    [
      { pack: ['res://nothing.tres'] },
      "No resource at res://nothing.tres for item 0 of pack. The project's .tres files are res://bare.tres, res://chain.tres, res://default_bus_layout.tres, res://glow.tres, res://note.tres, res://sword.tres.",
    ],
    [{ named: { best: 'sword' } }, 'named["best"] takes a res:// or uid:// path, not sword'],
    [{ mates: ['Nobody'] }, 'item 0 of mates names Nobody, and there is no node at that path from Hero.'],
  ] as const) {
    assert.equal(textOf(await request('scene_node', { ...hero, properties })), refusal);
  }
  assert.equal(
    readFileSync(join(project, 'hero.tscn'), 'utf8'),
    heroListed,
    'and the refusals change nothing',
  );
  const night = parseTextContent(await request('scene_node', { ...hero, properties: { shift: 'Evening' } }));
  assert.deepEqual(get(night, 'outsideDeclared'), {
    shift:
      '"Evening" is none of the names shift lists: Day, Night, which the inspector holds it to. The engine stores it as given.',
  });
  const lived = textOf(await request('scene_node', { ...hero, properties: { lives: 20 } })) ?? '';
  const blocker = `editor_launch opens no editor here yet: the gdharness editor addon is not installed in ${project}.`;
  assert.ok(lived.includes(blocker), lived);
  assert.equal(
    lived.split(blocker)[0],
    "Player.lives was given 20 and holds 9 after it was set: the engine changed or refused the value, so nothing was written. res://player.gd is not a tool script, so its setter ran in the headless engine writing this as it runs in the game. An editor runs none and would have saved the value given. Open the project's editor (editor_launch with hidden: true) and ask again: the write then goes through it, and the editor runs no script that is not a tool.",
  );
}

async function declaredBusesRenamedAndResent(fixture: DeclaredValuesFixture): Promise<void> {
  const { request, project } = fixture;
  const settings = async (args: Record<string, unknown>): Promise<JsonRpcMessage> =>
    await request('project_settings', args);
  writeFileSync(join(project, 'jukebox.gd'), 'extends Node\n\nconst BUS := "Music"\n');
  writeFileSync(
    join(project, 'crlf.tscn'),
    '[gd_scene format=3]\r\n\r\n[node name="Hand" type="AudioStreamPlayer"]\r\nbus = "Music"\r\n',
  );
  const imported = '[gd_scene format=3]\n\n[node name="Hand" type="AudioStreamPlayer3D"]\nbus = "Music"\n';
  writeFileSync(join(project, 'imported.escn'), imported);
  await settings({ op: 'add_audio_bus', busName: 'Drums', parentBusIndex: 1 });
  const renamed = parseTextContent(
    await settings({ op: 'rename_audio_bus', busName: 'Music', newBusName: 'Score' }),
  );
  assert.deepEqual(get(renamed, 'renamed'), { from: 'Music', to: 'Score' }, JSON.stringify(renamed));
  assert.deepEqual(get(renamed, 'resent'), ['Drums'], JSON.stringify(renamed));
  assert.match(readFileSync(join(project, 'default_bus_layout.tres'), 'utf8'), /^bus\/2\/send = &"Score"$/m);
  assert.deepEqual(
    get(renamed, 'rewritten'),
    [
      { file: 'res://crlf.tscn', lines: [4] },
      { file: 'res://imported.escn', lines: [4] },
      { file: 'res://speaker.tscn', lines: [6] },
    ],
    JSON.stringify(renamed),
  );
  assert.equal(
    readFileSync(join(project, 'imported.escn'), 'utf8'),
    imported.replace('bus = "Music"', 'bus = &"Score"'),
    'an .escn names its bus too',
  );
  assert.equal(
    readFileSync(join(project, 'crlf.tscn'), 'utf8'),
    '[gd_scene format=3]\r\n\r\n[node name="Hand" type="AudioStreamPlayer"]\r\nbus = &"Score"\r\n',
  );
  assert.deepEqual(
    get(renamed, 'namedInScripts'),
    [{ file: 'res://jukebox.gd', line: 3, text: 'const BUS := "Music"' }],
    JSON.stringify(renamed),
  );
  assert.match(readFileSync(join(project, 'speaker.tscn'), 'utf8'), /^bus = &"Score"$/m);
  assert.doesNotMatch(readFileSync(join(project, 'speaker.tscn'), 'utf8'), /&"Music"/);
  assert.match(readFileSync(join(project, 'default_bus_layout.tres'), 'utf8'), /^bus\/1\/name = &"Score"$/m);
  const kept = parseTextContent(
    await request('scene_node', { op: 'get', scenePath: 'res://speaker.tscn', nodePath: 'BusMusic' }),
  );
  assert.equal(get(kept, 'properties', 'bus'), 'Score', JSON.stringify(kept));
  assert.equal(get(kept, 'busNote'), undefined, JSON.stringify(kept));
  for (const [args, said] of [
    [
      { busName: 'Master', newBusName: 'Main' },
      'Master is the bus every other ends in, which the editor keeps under its name.',
    ],
    [{ busName: 'Score', newBusName: 'Master' }, 'A bus named Master already exists, at index 0'],
    [{ busName: 'Musik', newBusName: 'Tunes' }, 'No bus named Musik. The buses are Master, Score, Drums.'],
  ] as const) {
    assert.equal(textOf(await settings({ op: 'rename_audio_bus', ...args })), said, JSON.stringify(args));
  }

  writeFileSync(
    join(project, 'lost.tscn'),
    '[gd_scene format=3]\n\n[node name="Lost" type="AudioStreamPlayer2D"]\nbus = &"Gone"\n',
  );
  const lost = parseTextContent(
    await request('scene_node', { op: 'get', scenePath: 'res://lost.tscn', nodePath: '.' }),
  );
  assert.equal(get(lost, 'properties', 'bus'), 'Gone', JSON.stringify(lost));
  assert.equal(
    get(lost, 'busNote'),
    "Lost names the bus Gone, which the project's bus layout does not have, so it plays on Master. The buses are Master, Score, Drums.",
    JSON.stringify(lost),
  );

  const send = async (busIndex: number, sendTo: string): Promise<JsonRpcMessage> =>
    await settings({ op: 'set_audio_bus_send', busIndex, sendTo });
  for (const [busIndex, sendTo, said] of [
    [
      1,
      'Drums',
      'Score is bus 1 and Drums is bus 2: a bus sends only to one before it, which keeps sound from going round in a loop, so Score can send to Master.',
    ],
    [2, 'Drums', 'Drums cannot send to itself. It can send to Master, Score.'],
    [2, 'Nope', 'No bus named Nope. The buses are Master, Score, Drums.'],
    [0, 'Score', 'Master sends nowhere: it is the bus every other ends in.'],
    [9, 'Master', 'No bus at index 9. The buses are 0 Master, 1 Score, 2 Drums.'],
  ] as const) {
    assert.equal(textOf(await send(busIndex, sendTo)), said, `${busIndex} to ${sendTo}`);
  }
  const sent = parseTextContent(await send(2, 'Master'));
  assert.equal(get(sent, 'bus', 'send'), 'Master', JSON.stringify(sent));
  assert.match(readFileSync(join(project, 'default_bus_layout.tres'), 'utf8'), /^bus\/2\/send = &"Master"$/m);
}
