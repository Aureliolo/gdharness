import assert from 'node:assert/strict';
import { SCENE } from '../support/editor/project.js';
import { fileText, nodeBody } from '../support/editor/scene-reads.js';
import type { Editor } from '../support/editor/session.js';
import { asArray, get, text } from '../support/json.js';

export async function testSceneAnimation({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: SCENE };

  await call('scene_node', { ...scene, op: 'add', nodeType: 'AnimationPlayer', nodeName: 'Anim' });
  await call('scene_animation', {
    ...scene,
    op: 'create',
    playerNodePath: 'Anim',
    animationName: 'fade',
    length: 2,
    loopMode: 'linear',
  });

  const track = await call('scene_animation', {
    ...scene,
    op: 'add_track',
    playerNodePath: 'Anim',
    animationName: 'fade',
    track: {
      type: 'property',
      nodePath: 'Press',
      property: 'modulate:a',
      keyframes: [
        { time: 0, value: 1, transition: 0.5 },
        { time: 2, value: 0 },
      ],
    },
  });
  assert.equal(get(track, 'trackIndex'), 0, 'the first track should be index 0');

  const saved = fileText(project, 'fixture.tscn');
  assert.match(saved, /"transitions": PackedFloat32Array\(0\.5, 1\)/, 'each key keeps its easing');
  const fade = await call('scene_animation', {
    ...scene,
    op: 'read',
    playerNodePath: 'Anim',
    animationName: 'fade',
  });
  assert.deepEqual(
    get(fade, 'tracks', 0, 'keyframes'),
    [
      { time: 0, value: 1, transition: 0.5 },
      { time: 2, value: 0 },
    ],
    'a read names an easing that is not linear, as add_track takes it',
  );
  assert.match(
    await refusal('scene_animation', {
      ...scene,
      op: 'add_track',
      playerNodePath: 'Anim',
      animationName: 'fade',
      track: {
        type: 'method',
        nodePath: '.',
        method: 'queue_redraw',
        keyframes: [{ time: 0.5, transition: 2 }],
      },
    }),
    /keyframes\[0\]\.transition is for property tracks\. A method key is not eased\./,
  );
  assert.match(saved, /\[sub_resource type="Animation"/, 'the animation should be in the scene');
  assert.match(saved, /length = 2\.0/);
  assert.match(saved, /loop_mode = 1/, 'linear is loop mode 1');
  assert.match(saved, /tracks\/0\/path = NodePath\("Press:modulate:a"\)/);
  assert.match(saved, /"times": PackedFloat32Array\(0, 2\)/);
  assert.match(saved, /&"fade": SubResource/, 'and be in the player library under its name');

  const method = await call('scene_animation', {
    ...scene,
    op: 'add_track',
    playerNodePath: 'Anim',
    animationName: 'fade',
    track: {
      type: 'method',
      nodePath: '.',
      method: 'queue_redraw',
      keyframes: [{ time: 1, args: [] }],
    },
  });
  assert.equal(get(method, 'trackIndex'), 1, 'the second track should be index 1');

  const withMethod = fileText(project, 'fixture.tscn');
  assert.match(withMethod, /tracks\/1\/type = "method"/, 'the track type should be in the scene');
  assert.match(withMethod, /"method": &"queue_redraw"/, 'with the method it calls');

  await call('scene_animation', {
    ...scene,
    op: 'add_track',
    playerNodePath: 'Anim',
    animationName: 'fade',
    track: {
      type: 'method',
      nodePath: '.',
      method: 'set_quaternion',
      keyframes: [{ time: 0, args: [{ _type: 'Quaternion', x: 0, y: 0, z: 0, w: 1 }] }],
    },
  });
  assert.match(
    fileText(project, 'fixture.tscn'),
    /Quaternion\(0, 0, 0, 1\)/,
    'a tagged value should reach the scene as the value, not as its dictionary',
  );
}

export async function testAnimationEditsLandWhereKept({ call, refusal, project }: Editor): Promise<void> {
  const scene = { projectPath: project, scenePath: 'res://moves/player.tscn', playerNodePath: 'Player' };
  await call('scene_animation', { ...scene, op: 'create', animationName: 'moves/walk' });
  assert.match(
    fileText(project, 'moves/library.tres'),
    /&"walk"/,
    'the library file should hold the new animation',
  );

  const track = (keyframes: unknown[], property = 'position') => ({
    ...scene,
    op: 'add_track',
    animationName: 'moves/idle',
    track: { type: 'property', nodePath: 'Sprite', property, keyframes },
  });
  const added = await call(
    'scene_animation',
    track([
      { time: 0, value: [1, 2] },
      { time: 0.5, value: { x: 3, y: 4 } },
    ]),
  );
  assert.equal(get(added, 'keys'), 2);
  const library = fileText(project, 'moves/library.tres');
  assert.match(library, /NodePath\("Sprite:position"\)/, `the track is in the library file: ${library}`);
  assert.match(library, /Vector2\(1, 2\), Vector2\(3, 4\)/, `each key a Vector2: ${library}`);

  await call('scene_animation', {
    ...scene,
    op: 'add_track',
    animationName: 'moves/idle',
    track: {
      type: 'method',
      nodePath: 'Sprite',
      method: 'set_visible',
      keyframes: [{ time: 0.25, args: [false] }],
    },
  });
  const idle = await call('scene_animation', { ...scene, op: 'read', animationName: 'moves/idle' });
  const tracks = asArray(get(idle, 'tracks'), 'tracks');
  assert.deepEqual(
    tracks,
    [
      {
        type: 'property',
        nodePath: 'Sprite',
        property: 'position',
        update: 'continuous',
        interpolation: 'linear',
        loopWrap: true,
        keyframes: [
          { time: 0, value: { _type: 'Vector2', x: 1, y: 2 } },
          { time: 0.5, value: { _type: 'Vector2', x: 3, y: 4 } },
        ],
      },
      {
        type: 'method',
        nodePath: 'Sprite',
        method: 'set_visible',
        keyframes: [{ time: 0.25, args: [false] }],
      },
    ],
    JSON.stringify(idle),
  );
  for (const each of tracks) {
    await call('scene_animation', { ...scene, op: 'add_track', animationName: 'moves/walk', track: each });
  }
  const walk = await call('scene_animation', { ...scene, op: 'read', animationName: 'moves/walk' });
  assert.deepEqual(get(walk, 'tracks'), tracks, 'and the tracks it read add to another animation unchanged');
  assert.equal(get(walk, 'loopMode'), 'none', JSON.stringify(walk));
  const listed = asArray(
    get(await call('scene_animation', { ...scene, op: 'read' }), 'animations'),
    'animations',
  );
  const walked = listed.find((one) => get(one, 'animationName') === 'moves/walk');
  assert.deepEqual(
    walked,
    { animationName: 'moves/walk', length: 1, loopMode: 'none', step: 0.1, tracks: 2 },
    `without an animationName the player's animations are listed: ${JSON.stringify(listed)}`,
  );
  assert.match(
    await refusal('scene_animation', { ...scene, op: 'read', animationName: 'moves/run' }),
    /has no animation moves\/run\. It has: .*moves\/walk/,
  );
  const untracked = await call('scene_animation', {
    ...scene,
    op: 'remove_track',
    animationName: 'moves/idle',
    track: tracks[1],
  });
  assert.deepEqual(
    [get(untracked, 'removed'), get(untracked, 'keysRemoved'), get(untracked, 'tracks')],
    [{ type: 'method', nodePath: 'Sprite', method: 'set_visible' }, 1, 1],
    JSON.stringify(untracked),
  );
  assert.deepEqual(
    get(await call('scene_animation', { ...scene, op: 'read', animationName: 'moves/idle' }), 'tracks'),
    [tracks[0]],
    "and the track goes from the editor's scene",
  );

  const later = await call('scene_animation', {
    ...scene,
    op: 'add_track',
    animationName: 'moves/walk',
    track: {
      type: 'property',
      nodePath: 'Sprite',
      property: 'position',
      keyframes: [{ time: 0.75, value: [5, 6] }],
    },
  });
  assert.deepEqual(
    [get(later, 'trackIndex'), get(later, 'existingTrack'), get(later, 'keys')],
    [0, true, 3],
    JSON.stringify(later),
  );
  const shorter = await call('scene_animation', {
    ...scene,
    op: 'set',
    animationName: 'moves/walk',
    length: 0.5,
  });
  assert.match(
    String(get(shorter, 'pastLength')),
    /past its end, where it never plays: Sprite:position at 0\.75 s\./,
  );
  assert.match(fileText(project, 'moves/library.tres'), /\nlength = 0\.5\n/);
  await call('scene_animation', { ...scene, op: 'rename', animationName: 'moves/walk', newName: 'stroll' });
  assert.match(fileText(project, 'moves/library.tres'), /&"stroll"/);
  assert.doesNotMatch(fileText(project, 'moves/library.tres'), /&"walk"/);
  await call('scene_animation', { ...scene, op: 'remove', animationName: 'moves/stroll' });
  assert.doesNotMatch(fileText(project, 'moves/library.tres'), /&"stroll"/);
  assert.match(fileText(project, 'moves/library.tres'), /&"idle"/, 'and the rest of the library stays');

  assert.match(
    await refusal('scene_animation', track([{ value: [1, 2] }])),
    /^scene_animation takes track\.keyframes\[0\] with its time, which is missing\./,
  );
  assert.match(await refusal('scene_animation', track([], 'colour')), /Sprite2D has no property colour/);
  assert.match(
    await refusal('scene_animation', {
      ...track([]),
      track: { type: 'property', nodePath: 'Nowhere', property: 'position', keyframes: [] },
    }),
    /No node at Nowhere from the player's root node/,
  );

  const states = { projectPath: project, scenePath: 'res://states.tscn', animTreePath: 'Tree' };
  assert.match(
    await refusal('scene_animation', {
      ...states,
      op: 'add_state',
      stateName: 'Start',
      animationName: 'any',
    }),
    /already has a state named Start/,
  );
  const waiting = await call('scene_animation', {
    ...states,
    op: 'add_state',
    stateName: 'Waiting',
    animationName: 'any',
  });
  assert.equal(
    get(waiting, 'animationFound'),
    false,
    'a tree with no player cannot say the animation is there',
  );
  assert.match(
    await refusal('scene_animation', {
      ...states,
      op: 'connect_states',
      fromState: 'Waiting',
      toState: 'Wiating',
    }),
    /has no state named Wiating/,
  );
  assert.match(
    await refusal('scene_animation', {
      ...states,
      op: 'connect_states',
      fromState: 'End',
      toState: 'Waiting',
    }),
    /No transition can leave End/,
  );
  await call('scene_animation', { ...states, op: 'connect_states', fromState: 'Start', toState: 'Waiting' });
  assert.equal(
    await refusal('scene_animation', {
      ...states,
      op: 'disconnect_states',
      fromState: 'Start',
      toState: 'End',
    }),
    'The editor answered scene_animation disconnect_states with an error: There is no transition from Start to End. The ones leaving Start go to Waiting.',
  );
  const dropped = await call('scene_animation', { ...states, op: 'remove_state', stateName: 'Waiting' });
  assert.deepEqual(
    [get(dropped, 'removed'), get(dropped, 'transitionsRemoved')],
    ['Waiting', [{ from: 'Start', to: 'Waiting' }]],
    JSON.stringify(dropped),
  );
  const lost = await call('scene_animation', {
    projectPath: project,
    scenePath: 'res://moves/treed.tscn',
    animTreePath: 'Tree',
    op: 'add_state',
    stateName: 'Lost',
    animationName: 'moves/missing',
  });
  assert.equal(get(lost, 'animationFound'), false, JSON.stringify(lost));
  assert.match(
    String(get(lost, 'animationMissing')),
    /^The AnimationPlayer at Body\/Player has no animation moves\/missing yet, so the state plays nothing until it has one\./,
  );
  const treed = await call('scene_animation', {
    projectPath: project,
    scenePath: 'res://moves/treed.tscn',
    animTreePath: 'Tree',
    op: 'read_states',
  });
  const lostRead = asArray(get(treed, 'states'), 'states').find(
    (state) => get(state, 'stateName') === 'Lost',
  );
  assert.deepEqual(
    [get(lostRead, 'animationFound'), get(lostRead, 'animationMissing')],
    [false, get(lost, 'animationMissing')],
    JSON.stringify(treed),
  );

  for (const [inner, type] of [
    ['res://moves/library.tres::Animation_idle', 'Animation'],
    ['res://states.tscn::StateMachine_1', 'AnimationNodeStateMachine'],
  ] as const) {
    const kept = await call('resource_edit', { projectPath: project, op: 'read', resourcePath: inner });
    assert.equal(get(kept, 'resourceType'), type, JSON.stringify(kept));
    assert.equal(get(kept, 'resourcePath'), inner, JSON.stringify(kept));
  }
}

export async function testTilesDrawWhatTheyName({ call, refusal, project }: Editor): Promise<void> {
  await call('editor_rescan', { projectPath: project });
  const tileset = { projectPath: project, resourcePath: 'res://tiles/set.tres', op: 'create_tileset' };
  const made = await call('resource_edit', {
    ...tileset,
    sources: [{ texture: 'res://tiles/atlas.png', tileSize: { x: 4, y: 4 } }],
  });
  assert.deepEqual(
    get(made, 'sources'),
    [{ sourceId: 0, texture: 'res://tiles/atlas.png', tiles: 1, leftBlank: [{ x: 1, y: 0 }] }],
    'one tile, for the one cell of the atlas that is not clear, and that cell named',
  );
  assert.match(
    await refusal('resource_edit', {
      ...tileset,
      sources: [{ texture: 'res://tiles/atlas.png', tileSize: { x: 4, y: 4 } }],
    }),
    /res:\/\/tiles\/set\.tres already exists/,
  );
  assert.match(
    await refusal('resource_edit', {
      ...tileset,
      resourcePath: 'res://tiles/other.tres',
      sources: [{ texture: 'res://tiles/nothing.png', tileSize: { x: 4, y: 4 } }],
    }),
    /no texture at res:\/\/tiles\/nothing\.png\. .*resource_edit create with resourceType PlaceholderTexture2D and properties \{"size": \{"x": 64, "y": 32\}\} makes a stand-in of that size\./,
  );
  await call('resource_edit', {
    projectPath: project,
    op: 'create',
    resourcePath: 'res://tiles/stand_in.tres',
    resourceType: 'PlaceholderTexture2D',
    properties: { size: { x: 64, y: 32 } },
  });
  const stoodIn = await call('resource_edit', {
    ...tileset,
    resourcePath: 'res://tiles/stood_in.tres',
    sources: [{ texture: 'res://tiles/stand_in.tres', tileSize: { x: 32, y: 32 } }],
  });
  assert.equal(
    get(asArray(get(stoodIn, 'sources'), 'sources')[0], 'texture'),
    'res://tiles/stand_in.tres',
    JSON.stringify(stoodIn),
  );
  const outside = await refusal('resource_edit', {
    ...tileset,
    resourcePath: 'res://tiles/other.tres',
    sources: [{ texture: '../../outside.png', tileSize: { x: 4, y: 4 } }],
  });
  assert.match(outside, /outside the project/, `a texture outside the project is refused: ${outside}`);

  const map = { projectPath: project, scenePath: 'res://tiles/map.tscn' };
  await call('scene_node', {
    ...map,
    op: 'set',
    nodePath: 'Ground',
    properties: { tile_set: 'res://tiles/set.tres' },
  });
  const cell = (atlasCoords: unknown) => ({
    ...map,
    op: 'set_tilemap_cells',
    nodePath: 'Ground',
    cells: [{ coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords }],
  });
  assert.equal(
    get(await call('scene_node', cell({ x: 0, y: 0 })), 'placed'),
    1,
    'a TileMapLayer takes cells',
  );
  assert.match(nodeBody(fileText(project, 'tiles/map.tscn'), 'Ground'), /tile_map_data = PackedByteArray/);
  assert.match(
    await refusal('scene_node', cell({ x: 1, y: 0 })),
    /cells\[0\] at \(0, 0\): source 0 has no tile at \(1, 0\)\. It has tiles at \(0, 0\)\. Nothing was placed\./,
  );
  const ground = await call('scene_node', { ...map, op: 'get', nodePath: 'Ground' });
  assert.deepEqual(
    { count: get(ground, 'cellCount'), cells: get(ground, 'cells') },
    {
      count: 1,
      cells: [{ coords: { x: 0, y: 0 }, sourceId: 0, atlasCoords: { x: 0, y: 0 }, alternativeTile: 0 }],
    },
    text(ground),
  );
  assert.match(
    await refusal('scene_node', { ...cell({ x: 0, y: 0 }), layer: 1 }),
    /TileMapLayer, which is one layer/,
  );
}
