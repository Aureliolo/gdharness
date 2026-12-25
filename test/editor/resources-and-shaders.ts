import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hook } from '../support/editor/hook.js';
import { SCENE } from '../support/editor/project.js';
import { fileText } from '../support/editor/scene-reads.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, asNumber, asObject, get, text } from '../support/json.js';

export async function testAShaderParameterIsUnsetInTheEditor({
  call,
  refusal,
  project,
}: Editor): Promise<void> {
  mkdirSync(join(project, 'unset'), { recursive: true });
  writeFileSync(
    join(project, 'unset', 'frost.gdshader'),
    'shader_type canvas_item;\n\nuniform vec4 tint : source_color = vec4(0.86, 0.92, 0.98, 1.0);\nuniform float amount = 0.5;\n',
  );
  writeFileSync(
    join(project, 'unset', 'frost.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="Shader" path="res://unset/frost.gdshader" id="1_shader"]\n\n' +
      '[sub_resource type="ShaderMaterial" id="ShaderMaterial_1"]\nshader = ExtResource("1_shader")\n' +
      'shader_parameter/tint = null\nshader_parameter/amount = 0.25\n\n' +
      '[node name="Frost" type="Sprite2D"]\nmaterial = SubResource("ShaderMaterial_1")\n',
  );
  const scene = { projectPath: project, scenePath: 'res://unset/frost.tscn', op: 'set', nodePath: '.' };
  const parameters = (): string[] =>
    fileText(project, 'unset/frost.tscn')
      .split('\n')
      .filter((line) => line.startsWith('shader_parameter/'));
  try {
    await call('editor_rescan', { projectPath: project });
    const unset = await call('scene_node', {
      ...scene,
      unset: ['material/shader_parameter/tint', 'material/shader_parameter/amount'],
    });
    assert.deepEqual(
      [get(unset, 'writtenBy'), get(unset, 'unset')],
      ['the editor', { 'material/shader_parameter/tint': null, 'material/shader_parameter/amount': null }],
      text(unset),
    );
    assert.deepEqual(parameters(), [], fileText(project, 'unset/frost.tscn'));
    assert.match(
      fileText(project, 'unset/frost.tscn'),
      /\[sub_resource type="ShaderMaterial" id="[^"]+"\]\nshader = ExtResource\(/,
      'the material keeps its shader',
    );
    assert.equal(
      await refusal('scene_node', { ...scene, unset: ['material/shader_parameter/amount'] }),
      'The editor answered scene_node set with an error: res://unset/frost.tscn holds no line for material/shader_parameter/amount, so there is nothing to unset. It sets material/shader.',
    );
  } finally {
    rmSync(join(project, 'unset'), { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

const INCLUDE_WITH_LIT = 'float lit() { return 1.0; }\n';
const INCLUDE_WITHOUT_LIT = 'float other() { return 1.0; }\n';

async function withAShaderIncludeHeldByTheEditor(
  { call, project }: Editor,
  firstInclude: string,
  body: (read: () => Promise<unknown>, writeInclude: (code: string) => void) => Promise<void>,
): Promise<void> {
  mkdirSync(join(project, 'inc'), { recursive: true });
  const shader = join(project, 'inc', 'a.gdshader');
  const include = join(project, 'inc', 'lib.gdshaderinc');
  writeFileSync(
    shader,
    'shader_type canvas_item;\n#include "res://inc/lib.gdshaderinc"\n\nvoid fragment() {\n\tCOLOR = vec4(lit());\n}\n',
  );
  writeFileSync(include, firstInclude);
  writeFileSync(
    join(project, 'inc', 'holder.tscn'),
    '[gd_scene format=3]\n\n[ext_resource type="Shader" path="res://inc/a.gdshader" id="1_shader"]\n\n' +
      '[sub_resource type="ShaderMaterial" id="ShaderMaterial_1"]\nshader = ExtResource("1_shader")\n\n' +
      '[node name="Holder" type="Sprite2D"]\nmaterial = SubResource("ShaderMaterial_1")\n',
  );
  const read = async (): Promise<unknown> =>
    await call('resource_edit', { projectPath: project, op: 'read', resourcePath: 'res://inc/a.gdshader' });
  try {
    await call('editor_rescan', { projectPath: project });
    await hook(project, { op: 'open', path: 'res://inc/holder.tscn' });
    await body(read, (code) => {
      writeFileSync(include, code);
    });
  } finally {
    rmSync(join(project, 'inc'), { recursive: true, force: true });
    await call('editor_rescan', { projectPath: project });
  }
}

function compileMessagesOf(answer: unknown): string[] {
  return asArray(get(answer, 'compileErrors') ?? []).map((error) => String(get(error, 'message')));
}

export async function testAShaderReadSeesAGainedIncludeFunctionInTheEditor(editor: Editor): Promise<void> {
  await withAShaderIncludeHeldByTheEditor(editor, INCLUDE_WITHOUT_LIT, async (read, writeInclude) => {
    const missing = await read();
    assert.deepEqual(
      [get(missing, 'readBy'), get(missing, 'compiles')],
      ['the editor', false],
      text(missing),
    );
    assert.match(compileMessagesOf(missing).join('\n'), /No matching function found for: 'lit'/);
    writeInclude(INCLUDE_WITH_LIT);
    const gained = await read();
    assert.deepEqual([get(gained, 'compiles'), compileMessagesOf(gained)], [true, []], text(gained));
  });
}

export async function testAShaderReadSeesALostIncludeFunctionInTheEditor(editor: Editor): Promise<void> {
  await withAShaderIncludeHeldByTheEditor(editor, INCLUDE_WITH_LIT, async (read, writeInclude) => {
    const present = await read();
    assert.deepEqual([get(present, 'compiles'), compileMessagesOf(present)], [true, []], text(present));
    writeInclude(INCLUDE_WITHOUT_LIT);
    const lost = await read();
    assert.equal(get(lost, 'compiles'), false, text(lost));
    assert.match(compileMessagesOf(lost).join('\n'), /No matching function found for: 'lit'/);
  });
}

export async function testResources({ call, refusal, project }: Editor): Promise<void> {
  const label = { projectPath: project, resourcePath: 'res://label.tres' };
  await call('resource_edit', { ...label, op: 'create', resourceType: 'LabelSettings' });
  await call('resource_edit', { ...label, op: 'modify', properties: { font_size: 24 } });
  assert.match(fileText(project, 'label.tres'), /font_size = 24/, 'the property should be in the file');

  assert.match(
    await refusal('resource_edit', { ...label, op: 'modify', properties: { font_size: 'big' } }),
    /font_size is int and the value given is String, which cannot become one/,
    'a value the property cannot hold should be refused',
  );
  assert.match(
    await refusal('resource_edit', { ...label, op: 'modify', properties: { nonesuch: 1 } }),
    /has no property nonesuch/,
    'and a property the resource has not should be refused rather than ignored',
  );
  assert.match(
    fileText(project, 'label.tres'),
    /font_size = 24/,
    'and the file should still say what it said before either of them',
  );

  const hull = { projectPath: project, resourcePath: 'res://hull.tres' };
  await call('resource_edit', {
    ...hull,
    op: 'create',
    resourceType: 'ConvexPolygonShape2D',
    properties: {
      points: [
        [0, 0],
        [8, 0],
        [8, 8],
      ],
    },
  });
  assert.match(
    fileText(project, 'hull.tres'),
    /points = PackedVector2Array\(0, 0, 8, 0, 8, 8\)/,
    'the pairs should be saved as the points they name',
  );
  assert.match(
    await refusal('resource_edit', { ...hull, op: 'modify', properties: { points: [[0, 0], 'corner'] } }),
    /item 1 of the list given is String, not Vector2/,
    'and an element that is not a point should be refused, naming which one',
  );

  await call('resource_edit', {
    projectPath: project,
    resourcePath: 'res://look.gdshader',
    op: 'create_shader',
    shaderType: 'canvas_item',
  });
  assert.match(fileText(project, 'look.gdshader'), /^shader_type canvas_item;/, 'the shader type');

  await call('resource_edit', {
    projectPath: project,
    resourcePath: 'res://fx/deep/sky.gdshader',
    op: 'create_shader',
    shaderType: 'sky',
  });
  assert.equal(fileText(project, 'fx/deep/sky.gdshader'), 'shader_type sky;\n\nvoid sky() {\n}\n');
  await call('resource_edit', {
    projectPath: project,
    resourcePath: 'res://data/new/stuff.tres',
    op: 'create',
    resourceType: 'Resource',
  });
  assert.ok(
    existsSync(join(project, 'data', 'new', 'stuff.tres')),
    'a resource goes into a folder made for it',
  );
  await call('scene_create', { projectPath: project, scenePath: 'res://levels/one/start.tscn' });
  assert.ok(existsSync(join(project, 'levels', 'one', 'start.tscn')), 'and so does a scene');

  const missing = await refusal('resource_edit', {
    projectPath: project,
    resourcePath: 'res://absent.tres',
    op: 'set_theme_color',
    controlType: 'Button',
    colorName: 'font_color',
    color: { r: 1, g: 0, b: 0 },
  });
  assert.match(missing, /No Theme at/, 'a theme op should refuse a path with no theme');
  assert.ok(!existsSync(join(project, 'absent.tres')), 'and write nothing there');

  const theme = { projectPath: project, resourcePath: 'res://theme.tres' };
  await call('resource_edit', { ...theme, op: 'create', resourceType: 'Theme' });

  const coloured = await call('resource_edit', {
    ...theme,
    op: 'set_theme_color',
    controlType: 'Button',
    colorName: 'font_color',
    color: { r: 1, g: 0, b: 0 },
  });
  assert.equal(get(coloured, 'color', 'r'), 1, 'the colour should be read back off the saved theme');
  assert.equal(get(coloured, 'color', 'a'), 1, 'with the alpha it was stored with');

  const sized = await call('resource_edit', {
    ...theme,
    op: 'set_theme_font_size',
    controlType: 'Button',
    fontSizeName: 'font_size',
    size: 21,
  });
  assert.equal(get(sized, 'size'), 21, 'and the font size likewise');

  const written = fileText(project, 'theme.tres');
  assert.match(written, /Button\/colors\/font_color = Color\(1, 0, 0, 1\)/);
  assert.match(written, /Button\/font_sizes\/font_size = 21/);

  const read = await call('resource_edit', { ...theme, op: 'read' });
  assert.equal(get(read, 'resourceType'), 'Theme', JSON.stringify(read));
  const held = asObject(get(read, 'properties'), 'properties');
  assert.deepEqual(
    held,
    {
      'Button/colors/font_color': { _type: 'Color', r: 1, g: 0, b: 0, a: 1 },
      'Button/font_sizes/font_size': 21,
    },
    'the two items the ops above set, and nothing still at its default',
  );
  const copy = { projectPath: project, resourcePath: 'res://theme_copy.tres' };
  await call('resource_edit', { ...copy, op: 'create', resourceType: 'Theme' });
  await call('resource_edit', { ...copy, op: 'modify', properties: held });
  assert.deepEqual(get(await call('resource_edit', { ...copy, op: 'read' }), 'properties'), held);
  const everything = get(
    await call('resource_edit', { ...theme, op: 'read', includeDefaults: true }),
    'properties',
  );
  assert.ok(
    'default_base_scale' in asObject(everything, 'properties with defaults') &&
      !('default_base_scale' in held),
    `includeDefaults adds what the file leaves at its default: ${JSON.stringify(everything)}`,
  );
  assert.match(
    await refusal('resource_edit', { ...theme, op: 'read', properties: {} }),
    /resource_edit read does not take properties/,
  );

  const varied = { projectPath: project, resourcePath: 'res://theme_variation.tres' };
  await call('resource_edit', { ...varied, op: 'create', resourceType: 'Theme' });
  await call('resource_edit', {
    ...varied,
    op: 'modify',
    properties: { 'NewType/base_type': 'PanelContainer' },
  });
  assert.match(fileText(project, 'theme_variation.tres'), /^NewType\/base_type = &"PanelContainer"$/m);
  assert.deepEqual(get(await call('resource_edit', { ...varied, op: 'read' }), 'properties'), {
    'NewType/base_type': 'PanelContainer',
  });
}

export async function testABuiltInResourceIsReadWithWhatItHolds({ call, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };
  writeFileSync(
    join(project, 'tally_made.gd'),
    'extends Resource\n\n@export var count: int = 1\n\n\nfunc _init() -> void:\n\tresource_name = "made by _init"\n',
  );
  writeFileSync(join(project, 'tally_holder.gd'), 'extends Node\n\n@export var tally: Resource\n');
  await call('editor_rescan', { projectPath: project });
  await call('scene_node', {
    ...scene,
    op: 'add',
    nodeType: 'Node',
    nodeName: 'Tallied',
    properties: { script: 'res://tally_holder.gd' },
  });
  const set = await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Tallied',
    properties: { tally: { _type: 'Resource', script: 'res://tally_made.gd', count: 3 } },
  });
  const read = await call('scene_node', { ...scene, op: 'get', nodePath: 'Tallied' });
  assert.equal(get(set, 'properties', 'tally', 'count'), 3, `the set answers what it built: ${text(set)}`);
  const tally = get(read, 'properties', 'tally');
  assert.ok(
    typeof tally === 'object' && tally !== null,
    `the resource is read: ${text(read)}\n${fileText(project, 'fixture.tscn')}`,
  );
  assert.deepEqual(
    [
      get(tally, '_type'),
      get(tally, 'script', 'path'),
      get(tally, 'count'),
      Object.keys(asObject(tally)).toSorted(),
    ],
    ['Resource', 'res://tally_made.gd', 3, ['_type', 'count', 'script']],
    `the resource is read with what it holds, and no _init ran for its defaults: ${JSON.stringify(tally)}`,
  );
  await call('scene_node', { ...scene, op: 'delete', nodePath: 'Tallied' });
}

export async function testAThemeBaseTheEngineRefusesIsRefusedWithItsReasonInTheEditor({
  call,
  refusal,
  project,
}: Editor): Promise<void> {
  const themed = { projectPath: project, resourcePath: 'res://theme_refused.tres' };
  const modify = (properties: Record<string, unknown>) => ({ ...themed, op: 'modify', properties });
  await call('resource_edit', { ...themed, op: 'create', resourceType: 'Theme' });
  const empty = fileText(project, 'theme_refused.tres');
  assert.equal(
    await refusal('resource_edit', modify({ 'NewType/base_type': 'Panel Container' })),
    `The editor answered resource_edit modify with an error: Theme.NewType/base_type was given "Panel Container" and holds "" after it was set: the engine changed or refused the value, so nothing was written. The engine said: Invalid type name: 'Panel Container'.`,
  );
  assert.equal(fileText(project, 'theme_refused.tres'), empty);
  const emptyRefused = (holder: string, property: string, held: string, steps: string): string =>
    `The editor answered ${holder === 'Theme' ? 'resource_edit modify' : 'scene_node set'} with an error: ${holder}.${property} was given "" and holds ${held} after it was set: the engine takes no empty base. ${steps}Nothing was written. The engine said: An empty theme type cannot be the base type of a variation. Use clear_type_variation() instead if you want to unmark 'NewType' as a variation.`;
  assert.equal(
    await refusal('resource_edit', modify({ 'NewType/base_type': '' })),
    emptyRefused('Theme', 'NewType/base_type', '""', 'No base is held, so there is none to take out. '),
  );
  assert.equal(fileText(project, 'theme_refused.tres'), empty);

  await call('resource_edit', modify({ 'NewType/base_type': 'PanelContainer' }));
  const held = fileText(project, 'theme_refused.tres');
  assert.equal(
    await refusal('resource_edit', modify({ 'NewType/base_type': '' })),
    emptyRefused(
      'Theme',
      'NewType/base_type',
      '"PanelContainer"',
      'unset takes a base out, and remove_theme_item without item takes it out with its type. ',
    ),
  );
  assert.equal(fileText(project, 'theme_refused.tres'), held);
  await call('resource_edit', { ...themed, op: 'modify', unset: ['NewType/base_type'] });
  assert.doesNotMatch(fileText(project, 'theme_refused.tres'), /base_type/);
  await call('resource_edit', modify({ 'NewType/base_type': 'PanelContainer' }));
  await call('resource_edit', { ...themed, op: 'remove_theme_item', controlType: 'NewType' });
  assert.doesNotMatch(fileText(project, 'theme_refused.tres'), /base_type/);

  writeFileSync(
    join(project, 'theme_holder.tscn'),
    '[gd_scene load_steps=2 format=3]\n\n[sub_resource type="Theme" id="Theme_1"]\nNewType/base_type = &"PanelContainer"\nNewType/constants/margin = 4\n\n[node name="Root" type="Control"]\ntheme = SubResource("Theme_1")\n',
  );
  await call('editor_rescan', { projectPath: project });
  const scene = { projectPath: project, scenePath: 'res://theme_holder.tscn', op: 'set', nodePath: '.' };
  const holding = fileText(project, 'theme_holder.tscn');
  assert.equal(
    await refusal('scene_node', { ...scene, properties: { 'theme/NewType/base_type': '' } }),
    emptyRefused('Control', 'theme/NewType/base_type', '"PanelContainer"', 'unset takes a base out. '),
  );
  assert.equal(fileText(project, 'theme_holder.tscn'), holding);
  await call('scene_node', { ...scene, unset: ['theme/NewType/base_type'] });
  const unset = fileText(project, 'theme_holder.tscn');
  assert.doesNotMatch(unset, /base_type/, unset);
  assert.match(unset, /^NewType\/constants\/margin = 4$/m, unset);
}

export async function testResourcesOnNodes({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };

  await call('resource_edit', {
    projectPath: project,
    resourcePath: 'res://dot.tres',
    op: 'create',
    resourceType: 'PlaceholderTexture2D',
    properties: { size: { _type: 'Vector2', x: 8, y: 8 } },
  });

  await call('scene_node', { ...scene, op: 'add', nodeType: 'Sprite2D', nodeName: 'Dot' });
  await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Dot',
    properties: { texture: 'res://dot.tres' },
  });
  assert.match(fileText(project, 'fixture.tscn'), /dot\.tres/, 'the texture should be on the sprite');

  assert.match(
    await refusal('scene_node', {
      ...scene,
      op: 'set',
      nodePath: 'Dot',
      properties: { texture: 'user://elsewhere.tres' },
    }),
    /res:\/\/ or uid:\/\//,
    'a resource outside the project is refused',
  );

  const tiles = { projectPath: project, resourcePath: 'res://tiles.tres' };
  await call('resource_edit', {
    ...tiles,
    op: 'create_tileset',
    sources: [{ texture: 'res://dot.tres', tileSize: { x: 8, y: 8 } }],
  });
  assert.match(fileText(project, 'tiles.tres'), /TileSetAtlasSource/, 'the atlas should be in the tile set');

  await call('scene_node', { ...scene, op: 'add', nodeType: 'TileMap', nodeName: 'Map' });
  await call('scene_node', {
    ...scene,
    op: 'set',
    nodePath: 'Map',
    properties: { tile_set: 'res://tiles.tres' },
  });
  assert.match(fileText(project, 'fixture.tscn'), /tile_set = ExtResource/, 'and on the tile map');

  const placed = await call('scene_node', {
    ...scene,
    op: 'set_tilemap_cells',
    nodePath: 'Map',
    cells: [
      { coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
      { coords: { x: 1, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 } },
    ],
  });
  assert.equal(get(placed, 'placed'), 2, 'both cells should be on the map afterwards');

  assert.match(
    await refusal('scene_node', {
      ...scene,
      op: 'set_tilemap_cells',
      nodePath: 'Map',
      cells: [{ coords: { x: 5, y: 5 }, sourceId: 7, atlasCoords: { x: 0, y: 0 } }],
    }),
    /names source 7, and the TileSet has source 0\. sourceId -1 erases a cell\. Nothing was placed\./,
    'a cell from a source the tile set has not should be refused',
  );

  assert.match(
    await refusal('scene_node', { ...scene, op: 'set', nodePath: 'Map', properties: { nonesuch: 1 } }),
    /has no property nonesuch/,
    'a property the node has not should be refused rather than ignored',
  );
  assert.match(
    await refusal('scene_node', {
      ...scene,
      op: 'set',
      nodePath: 'Map',
      properties: { tile_set: 'res://absent.tres' },
    }),
    /No resource at res:\/\/absent\.tres/,
    'and so should a resource path with nothing at it',
  );

  const states = { projectPath: project, scenePath: 'res://states.tscn' };
  const idleAdded = await call('scene_animation', {
    ...states,
    op: 'add_state',
    animTreePath: 'Tree',
    stateName: 'idle',
    animationName: 'stand',
  });
  const walkAdded = await call('scene_animation', {
    ...states,
    op: 'add_state',
    animTreePath: 'Tree',
    stateName: 'walk',
    animationName: 'step',
  });
  const across = (answer: unknown): number => asNumber(get(answer, 'position', 'x'));
  assert.ok(across(idleAdded) > 0, JSON.stringify(idleAdded));
  assert.ok(
    across(walkAdded) > across(idleAdded),
    `${JSON.stringify(idleAdded)} ${JSON.stringify(walkAdded)}`,
  );
  assert.match(fileText(project, 'states.tscn'), /states\/walk\/position = Vector2\([1-9]/);
  await call('scene_animation', {
    ...states,
    op: 'connect_states',
    animTreePath: 'Tree',
    fromState: 'idle',
    toState: 'walk',
  });

  const written = fileText(project, 'states.tscn');
  assert.match(written, /states\/idle\/node = SubResource/, 'the state should be in the machine');
  assert.match(written, /states\/walk\/node = SubResource/);
  assert.match(written, /transitions = \[/, 'and the transition with it');

  await call('scene_animation', {
    ...states,
    op: 'connect_states',
    animTreePath: 'Tree',
    fromState: 'walk',
    toState: 'idle',
    transitionType: 'at_end',
    advanceCondition: 'stopped',
  });

  const machine = await call('scene_animation', { ...states, op: 'read_states', animTreePath: 'Tree' });
  const named = (name: string) =>
    asArray(get(machine, 'states'), 'states').find((state) => get(state, 'stateName') === name);
  assert.deepEqual(
    named('walk'),
    {
      stateName: 'walk',
      type: 'AnimationNodeAnimation',
      animationName: 'step',
      animationFound: false,
      animationMissing:
        'The AnimationTree has no anim_player, so no state plays anything until scene_node set points anim_player at one.',
    },
    JSON.stringify(machine),
  );
  assert.equal(
    get(named('Start'), 'type'),
    'AnimationNodeStartState',
    "the machine's own states are listed too",
  );
  assert.deepEqual(
    asArray(get(machine, 'transitions'), 'transitions').find((one) => get(one, 'from') === 'idle'),
    { from: 'idle', to: 'walk', transitionType: 'immediate', advanceMode: 'enabled' },
    JSON.stringify(machine),
  );
  assert.deepEqual(
    asArray(get(machine, 'transitions'), 'transitions').find((one) => get(one, 'from') === 'walk'),
    { from: 'walk', to: 'idle', transitionType: 'at_end', advanceMode: 'auto', advanceCondition: 'stopped' },
    JSON.stringify(machine),
  );
  assert.match(
    await refusal('scene_animation', {
      ...states,
      op: 'read_states',
      animTreePath: 'Tree',
      stateMachinePath: 'idle',
    }),
    /The state idle in the root state machine is not a state machine: its type is AnimationNodeAnimation\./,
  );
}
