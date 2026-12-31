import assert from 'node:assert/strict';
import { asArray, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { withAnAnimationProject } from '../support/regression/animation-projects.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

export async function testAnAnimationsKeysAndLengthAreWrittenWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('animation keys and length without an editor regression skipped (Godot not found)');
    return;
  }
  await withAnAnimationProject(godotPath, {}, async ({ call, written, fileOf }) => {
    const created = await written({
      op: 'create',
      playerNodePath: 'Player',
      animationName: 'spin',
      length: 0.5,
    });
    assert.deepEqual(
      { length: get(created, 'length'), loopMode: get(created, 'loopMode'), step: get(created, 'step') },
      { length: 0.5, loopMode: 'none', step: 0.1 },
      `create answers what it made, as set does: ${JSON.stringify(created)}`,
    );
    const track = await written({
      op: 'add_track',
      playerNodePath: 'Player',
      animationName: 'spin',
      track: {
        type: 'property',
        nodePath: 'Body',
        property: 'rotation',
        keyframes: [
          { time: 0, value: 0 },
          { time: 0.5, value: 3.14 },
        ],
      },
    });
    assert.equal(get(track, 'trackIndex'), 0, JSON.stringify(track));
    const scene = fileOf('moves.tscn');
    assert.match(
      scene,
      /\[sub_resource type="Animation" id="[^"]+"\]\nresource_name = "spin"\nlength = 0\.5\n/,
      scene,
    );
    assert.match(scene, /&"spin": SubResource/, scene);
    assert.match(scene, /tracks\/0\/path = NodePath\("Body:rotation"\)/, scene);
    const spin = parseTextContent(
      await call({ op: 'read', playerNodePath: 'Player', animationName: 'spin' }),
    );
    assert.equal(asArray(get(spin, 'tracks')).length, 1, JSON.stringify(spin));

    await written({ op: 'create', playerNodePath: 'Player', animationName: 'moves/hop' });
    assert.match(fileOf('library.tres'), /&"hop": SubResource/, fileOf('library.tres'));
    assert.doesNotMatch(
      fileOf('moves.tscn'),
      /"hop"/,
      'an animation of a library kept apart goes in its file',
    );

    await written({ op: 'add_state', animTreePath: 'Tree', stateName: 'Spin', animationName: 'spin' });
    await written({ op: 'add_state', animTreePath: 'Tree', stateName: 'Idle', animationName: 'moves/idle' });
    await written({ op: 'connect_states', animTreePath: 'Tree', fromState: 'Spin', toState: 'Idle' });
    const states = parseTextContent(await call({ op: 'read_states', animTreePath: 'Tree' }));
    const named = new Set(asArray(get(states, 'states')).map((state) => get(state, 'stateName')));
    for (const name of ['Spin', 'Idle']) {
      assert.ok(named.has(name), JSON.stringify(states));
      assert.match(fileOf('moves.tscn'), new RegExp(`states/${name}/node = SubResource`));
    }
    assert.equal(asArray(get(states, 'transitions')).length, 1, JSON.stringify(states));
    assert.doesNotMatch(fileOf('moves.tscn'), /position = Vector2\(9, 9\)/, 'what _init set is not saved');

    assert.equal(get(track, 'pastLength'), undefined, JSON.stringify(track));
    const rotation = (keyframes: unknown[]) => ({
      op: 'add_track',
      playerNodePath: 'Player',
      animationName: 'spin',
      track: { type: 'property', nodePath: 'Body', property: 'rotation', keyframes },
    });
    const more = await written(
      rotation([
        { time: 0.25, value: 1.5 },
        { time: 2, value: 6 },
      ]),
    );
    assert.deepEqual(
      [get(more, 'trackIndex'), get(more, 'existingTrack'), get(more, 'keysAdded'), get(more, 'keys')],
      [0, true, 2, 4],
      JSON.stringify(more),
    );
    assert.equal(
      get(more, 'pastLength'),
      'spin is 0.5 s long, and this key is past its end, where it never plays: Body:rotation at 2 s. It is kept, and scene_animation set with a longer length plays it.',
    );
    assert.doesNotMatch(fileOf('moves.tscn'), /tracks\/1\//, `one track: ${fileOf('moves.tscn')}`);
    assert.equal(
      textOf(await call(rotation([{ time: 0.5, value: 1 }]))),
      'Track 0 already animates Body:rotation and has a key at 0.5 s, which keyframes[0] would replace. Nothing was written. replaceKeys true replaces it.',
    );
    assert.match(
      fileOf('moves.tscn'),
      /"values": \[0\.0, 1\.5, 3\.14, 6\.0\]/,
      'the refused call wrote nothing',
    );
    const rotaton = rotation([{ time: 0.1, value: 1 }]);
    assert.equal(
      textOf(await call({ ...rotaton, track: { ...rotaton.track, property: 'rotaton' } })),
      'Sprite2D has no property rotaton. The nearest it has are rotation, global_rotation.',
    );
    const colonForm = {
      op: 'add_track',
      playerNodePath: 'Player',
      animationName: 'spin',
      track: { type: 'property', nodePath: 'Body:rotation', keyframes: [{ time: 0.05, value: 0.2 }] },
    };
    const colonKeyed = await written(colonForm);
    assert.deepEqual(
      [get(colonKeyed, 'trackIndex'), get(colonKeyed, 'existingTrack'), get(colonKeyed, 'keys')],
      [0, true, 5],
      JSON.stringify(colonKeyed),
    );
    assert.equal(
      textOf(await call({ ...colonForm, track: { ...colonForm.track, property: 'scale' } })),
      'track.nodePath names the property rotation after its colon and track.property names scale. Give one.',
    );
    assert.equal(
      textOf(
        await call({
          ...colonForm,
          track: { type: 'method', nodePath: 'Body:rotation', method: 'hide', keyframes: [{ time: 0.3 }] },
        }),
      ),
      'track.nodePath names rotation after its colon, and only a property track has a property.',
    );
    const inside = await written(rotation([{ time: 0.1, value: 0.5 }]));
    assert.deepEqual(
      [get(inside, 'keys'), get(inside, 'pastLength')],
      [6, undefined],
      JSON.stringify(inside),
    );
    const replacedKey = await written({
      ...rotation([
        { time: 0.5, value: 1 },
        { time: 0.2, value: 2 },
      ]),
      replaceKeys: true,
    });
    assert.deepEqual(
      [
        get(replacedKey, 'keysReplaced'),
        get(replacedKey, 'keysAdded'),
        get(replacedKey, 'keys'),
        get(replacedKey, 'existingTrack'),
      ],
      [[{ time: 0.5, was: 3.14 }], 1, 7, true],
      JSON.stringify(replacedKey),
    );
    assert.match(
      fileOf('moves.tscn'),
      /"times": PackedFloat32Array\(0, 0\.05, 0\.1, 0\.2, 0\.25, 0\.5, 2\),[\s\S]*?"values": \[0\.0, 0\.2, 0\.5, 2\.0, 1\.5, 1\.0, 6\.0\]/,
      fileOf('moves.tscn'),
    );

    const shorter = await written({
      op: 'set',
      playerNodePath: 'Player',
      animationName: 'spin',
      length: 0.25,
      loopMode: 'linear',
    });
    assert.deepEqual(
      [get(shorter, 'length'), get(shorter, 'loopMode')],
      [0.25, 'linear'],
      JSON.stringify(shorter),
    );
    assert.equal(get(shorter, 'step'), 0.1, 'and the step it was made with stays, as it was written');
    assert.equal(
      get(shorter, 'pastLength'),
      'spin is 0.25 s long, and these keys are past its end, where they never play: Body:rotation at 0.5 s, Body:rotation at 2 s. They are kept, and scene_animation set with a longer length plays them.',
      'set judges every key, the earlier ones too',
    );
    assert.match(fileOf('moves.tscn'), /\nlength = 0\.25\nloop_mode = 1\n/, fileOf('moves.tscn'));
    const longer = await written({ op: 'set', playerNodePath: 'Player', animationName: 'spin', length: 2 });
    assert.equal(get(longer, 'pastLength'), undefined, 'a key at the very end plays');
    assert.equal(get(longer, 'loopMode'), 'linear', 'what set was not given stays');
    for (const [args, refusal] of [
      [{}, 'set changes length, loopMode or step, and was given none of them.'],
      [{ length: 0 }, "length is the animation's length in seconds, more than 0, and 0 is not."],
      [{ step: -0.5 }, 'step is the keyframe snap in seconds, 0 or more, and -0.5 is not.'],
    ] as const) {
      assert.equal(
        textOf(await call({ op: 'set', playerNodePath: 'Player', animationName: 'spin', ...args })),
        refusal,
      );
    }
    const beat = await written({
      op: 'create',
      playerNodePath: 'Player',
      animationName: 'beat',
      length: 0.7,
    });
    assert.equal(get(beat, 'length'), 0.7, JSON.stringify(beat));
    const stepped = await written({ op: 'set', playerNodePath: 'Player', animationName: 'beat', step: 0.3 });
    assert.deepEqual([get(stepped, 'length'), get(stepped, 'step')], [0.7, 0.3], JSON.stringify(stepped));
    const beatRead = parseTextContent(
      await call({ op: 'read', playerNodePath: 'Player', animationName: 'beat' }),
    );
    assert.deepEqual([get(beatRead, 'length'), get(beatRead, 'step')], [0.7, 0.3], JSON.stringify(beatRead));
    const listed = asArray(
      get(parseTextContent(await call({ op: 'read', playerNodePath: 'Player' })), 'animations'),
    );
    assert.deepEqual(
      listed
        .filter((entry) => get(entry, 'animationName') === 'beat')
        .map((entry) => [get(entry, 'length'), get(entry, 'step')]),
      [[0.7, 0.3]],
      JSON.stringify(listed),
    );
    await written({ op: 'create', playerNodePath: 'Player', animationName: 'show', length: 1.5 });
    const keyed = async (
      property: string,
      value: unknown,
      extra: Record<string, unknown> = {},
      animationName = 'show',
    ): Promise<unknown> =>
      await written({
        op: 'add_track',
        playerNodePath: 'Player',
        animationName,
        track: { type: 'property', nodePath: 'Body', property, keyframes: [{ time: 0, value }], ...extra },
      });
    await written({ op: 'create', playerNodePath: 'Player', animationName: 'RESET' });
    assert.equal(
      get(await keyed('flip_h', false, { update: 'continuous' }, 'RESET'), 'update'),
      'continuous',
    );
    const made = [
      await keyed('visible', false),
      await keyed('modulate', { _type: 'Color', r: 1, g: 1, b: 1, a: 0 }),
      await keyed('position:x', 0),
      await keyed('frame', 0),
      await keyed('z_index', 0, { update: 'continuous' }),
      await keyed('flip_h', false),
      await keyed('material:shader_parameter/flash', 1),
      await keyed('material:resource_local_to_scene', true),
    ];
    assert.deepEqual(
      made.map((answer) => get(answer, 'update')),
      [
        'discrete',
        'continuous',
        'discrete',
        'discrete',
        'continuous',
        'continuous',
        'continuous',
        'discrete',
      ],
      JSON.stringify(made),
    );
    const show = parseTextContent(
      await call({ op: 'read', playerNodePath: 'Player', animationName: 'show' }),
    );
    assert.deepEqual(
      asArray(get(show, 'tracks')).map((each) => [get(each, 'property'), get(each, 'update')]),
      [
        ['visible', 'discrete'],
        ['modulate', 'continuous'],
        ['position:x', 'discrete'],
        ['frame', 'discrete'],
        ['z_index', 'continuous'],
        ['flip_h', 'continuous'],
        ['material:shader_parameter/flash', 'continuous'],
        ['material:resource_local_to_scene', 'discrete'],
      ],
      JSON.stringify(show),
    );
    assert.match(
      fileOf('moves.tscn'),
      /tracks\/0\/path = NodePath\("Body:visible"\)[\s\S]*?"update": 1,/,
      fileOf('moves.tscn'),
    );
    assert.equal(
      textOf(
        await call({
          op: 'add_track',
          playerNodePath: 'Player',
          animationName: 'show',
          track: { type: 'property', nodePath: 'Body', property: 'scale', update: 'smooth', keyframes: [] },
        }),
      ),
      'scene_animation takes track.update as one of continuous, discrete, capture, not "smooth".',
    );
  });
}

export async function testATrackAndItsKeysComeOutWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('track removal without an editor regression skipped (Godot not found)');
    return;
  }
  await withAnAnimationProject(godotPath, {}, async ({ call, written, fileOf }) => {
    await written({ op: 'create', playerNodePath: 'Player', animationName: 'sway' });
    for (const [property, keyframes] of [
      [
        'rotation',
        [
          { time: 0, value: 0 },
          { time: 0.5, value: 1 },
        ],
      ],
      ['position', [{ time: 0, value: { x: 1, y: 2 } }]],
    ] as const) {
      await written({
        op: 'add_track',
        playerNodePath: 'Player',
        animationName: 'sway',
        track: { type: 'property', nodePath: 'Body', property, keyframes },
      });
    }
    assert.equal(
      textOf(
        await call({
          op: 'add_track',
          playerNodePath: 'Player',
          animationName: 'sway',
          track: { type: 'property', nodePath: 'Body', property: 'scale' },
        }),
      ),
      'Missing track.keyframes',
    );
    assert.equal(
      textOf(
        await call({
          op: 'add_track',
          playerNodePath: 'Player',
          animationName: 'sway',
          track: { type: 'bezier', nodePath: 'Body', keyframes: [{ time: 0, value: 1 }] },
        }),
      ),
      'track.property is required for bezier track',
    );
    assert.equal(
      textOf(
        await call({
          op: 'add_track',
          playerNodePath: 'Player',
          animationName: 'sway',
          track: { type: 'animation', nodePath: 'Body', keyframes: [{ time: 0, value: 1 }] },
        }),
      ),
      'add_track makes property, method, bezier and audio tracks, and track.type is animation. remove_track takes any.',
    );
    const stepped = await written({
      op: 'add_track',
      playerNodePath: 'Player',
      animationName: 'sway',
      track: {
        type: 'property',
        nodePath: 'Body',
        property: 'skew',
        update: 'continuous',
        interpolation: 'nearest',
        loopWrap: false,
        keyframes: [{ time: 0, value: 0.5 }],
      },
    });
    assert.deepEqual(
      [get(stepped, 'interpolation'), get(stepped, 'loopWrap')],
      ['nearest', false],
      JSON.stringify(stepped),
    );
    assert.match(
      fileOf('moves.tscn'),
      /NodePath\("Body:skew"\)\ntracks\/\d+\/interp = 0\ntracks\/\d+\/loop_wrap = false\n/,
      fileOf('moves.tscn'),
    );
    const skewed = asArray(
      get(
        parseTextContent(await call({ op: 'read', playerNodePath: 'Player', animationName: 'sway' })),
        'tracks',
      ),
    ).find((track) => get(track, 'property') === 'skew');
    assert.deepEqual(
      [get(skewed, 'interpolation'), get(skewed, 'loopWrap')],
      ['nearest', false],
      JSON.stringify(skewed),
    );
    assert.equal(
      get(
        await written({ op: 'remove_track', playerNodePath: 'Player', animationName: 'sway', track: skewed }),
        'tracksRemoved',
      ),
      1,
    );
    assert.equal(
      textOf(
        await call({
          op: 'add_track',
          playerNodePath: 'Player',
          animationName: 'sway',
          track: {
            type: 'method',
            nodePath: 'Body',
            method: 'hide',
            loopWrap: false,
            keyframes: [{ time: 0 }],
          },
        }),
      ),
      'track.loopWrap is for property tracks. A method key is not blended.',
    );
    const sway = parseTextContent(
      await call({ op: 'read', playerNodePath: 'Player', animationName: 'sway' }),
    );
    const turning = asArray(get(sway, 'tracks'))[0];
    assert.equal(get(turning, 'property'), 'rotation', JSON.stringify(sway));
    const untracked = await written({
      op: 'remove_track',
      playerNodePath: 'Player',
      animationName: 'sway',
      track: turning,
    });
    assert.deepEqual(
      [
        get(untracked, 'removed'),
        get(untracked, 'tracksRemoved'),
        get(untracked, 'keysRemoved'),
        get(untracked, 'tracks'),
      ],
      [{ type: 'property', nodePath: 'Body', property: 'rotation' }, 1, 2, 1],
      JSON.stringify(untracked),
    );
    assert.doesNotMatch(fileOf('moves.tscn'), /NodePath\("Body:rotation"\)/, fileOf('moves.tscn'));
    assert.match(fileOf('moves.tscn'), /NodePath\("Body:position"\)/, 'and the other track stays');
    for (const [track, refusal] of [
      [turning, 'sway has no property track on Body:rotation. Its tracks are Body:position (property).'],
      [
        { type: 'method', nodePath: 'Body' },
        'sway has no method track on Body. Its tracks are Body:position (property).',
      ],
      [
        { type: 'colour', nodePath: 'Body' },
        'scene_animation takes track.type as one of property, method, position_3d, rotation_3d, scale_3d, blend_shape, bezier, audio, animation, not "colour".',
      ],
    ] as const) {
      assert.equal(
        textOf(await call({ op: 'remove_track', playerNodePath: 'Player', animationName: 'sway', track })),
        refusal,
        JSON.stringify(track),
      );
    }
    assert.equal(
      textOf(
        await call({
          op: 'remove_track',
          playerNodePath: 'Player',
          animationName: 'moves/idle',
          track: { type: 'property', nodePath: 'Body', property: 'rotation' },
        }),
      ),
      'moves/idle has no property track on Body:rotation. It has no tracks.',
    );

    const turnTrack = { type: 'property', nodePath: 'Body', property: 'rotation' };
    await written({
      op: 'add_track',
      playerNodePath: 'Player',
      animationName: 'sway',
      track: {
        ...turnTrack,
        keyframes: [
          { time: 0, value: 0 },
          { time: 0.2, value: 0.1 },
          { time: 0.6, value: -0.1 },
        ],
      },
    });
    const keyTimes = async (): Promise<unknown[]> => {
      const read = parseTextContent(
        await call({ op: 'read', playerNodePath: 'Player', animationName: 'sway' }),
      );
      const turned = asArray(get(read, 'tracks')).find((track) => get(track, 'property') === 'rotation');
      return asArray(get(turned, 'keyframes')).map((key) => get(key, 'time'));
    };
    assert.deepEqual(await keyTimes(), [0, 0.2, 0.6], 'the times as they were given');
    const unkeyed = await written({
      op: 'remove_track',
      playerNodePath: 'Player',
      animationName: 'sway',
      track: turnTrack,
      times: [0.6],
    });
    assert.deepEqual(
      [get(unkeyed, 'tracksRemoved'), get(unkeyed, 'keysRemoved'), get(unkeyed, 'tracks')],
      [0, 1, 2],
      JSON.stringify(unkeyed),
    );
    await written({
      op: 'add_track',
      playerNodePath: 'Player',
      animationName: 'sway',
      track: { ...turnTrack, keyframes: [{ time: 0.7, value: -0.1 }] },
    });
    assert.deepEqual(await keyTimes(), [0, 0.2, 0.7], 'the key moved and the others kept');
    for (const [times, refusal] of [
      [
        [0.5, 0.7],
        "sway's property track on Body:rotation has no key at 0.5 s. Its keys are at 0.0, 0.2, 0.7 s. Nothing was removed.",
      ],
      [[], 'times is a list of the key times to remove, in seconds'],
    ] as const) {
      assert.equal(
        textOf(
          await call({
            op: 'remove_track',
            playerNodePath: 'Player',
            animationName: 'sway',
            track: turnTrack,
            times: [...times],
          }),
        ),
        refusal,
        JSON.stringify(times),
      );
    }
    const unturned = await written({
      op: 'remove_track',
      playerNodePath: 'Player',
      animationName: 'sway',
      track: turnTrack,
      times: [0, 0.2, 0.7],
    });
    assert.deepEqual(
      [get(unturned, 'tracksRemoved'), get(unturned, 'keysRemoved'), get(unturned, 'tracks')],
      [1, 3, 1],
      `the track goes with its last key: ${JSON.stringify(unturned)}`,
    );
  });
}

export async function testAMethodKeyIsJudgedAgainstItsMethodWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('method track without an editor regression skipped (Godot not found)');
    return;
  }
  await withAnAnimationProject(godotPath, {}, async ({ call, written, fileOf }) => {
    await written({ op: 'create', playerNodePath: 'Player', animationName: 'calls', length: 2 });
    const calling = (keyframes: unknown[], method = 'cheer') => ({
      op: 'add_track',
      playerNodePath: 'Player',
      animationName: 'calls',
      track: { type: 'method', nodePath: '.', method, keyframes },
    });
    const fits = await written(calling([{ time: 0.1, args: ['hi'] }]));
    assert.deepEqual(
      [get(fits, 'methodFound'), get(fits, 'argumentsFit'), get(fits, 'misfit')],
      [true, true, undefined],
      `a default fills what is not given: ${JSON.stringify(fits)}`,
    );
    const recalled = await written({ ...calling([{ time: 0.1, args: ['bye'] }]), replaceKeys: true });
    assert.deepEqual(
      [get(recalled, 'keysReplaced'), get(recalled, 'keysAdded'), get(recalled, 'keys')],
      [[{ time: 0.1, was: { method: 'cheer', args: ['hi'] } }], 0, 1],
      `a method key replaced is named with its call: ${JSON.stringify(recalled)}`,
    );
    assert.match(fileOf('moves.tscn'), /"args": \["bye"\]/, fileOf('moves.tscn'));
    for (const [keyframes, method, misfit] of [
      [
        [
          { time: 0.2, args: ['ok', 2] },
          { time: 0.3, args: [] },
          { time: 0.35, args: ['fine'] },
        ],
        'cheer',
        'keyframes[1] calls cheer with no arguments, and it needs 1, so the call fails each time the key plays.',
      ],
      [
        [{ time: 0.4, args: ['a', 2, 3] }],
        'cheer',
        'keyframes[0] calls cheer with 3 arguments, and it takes at most 2, so the call fails each time the key plays.',
      ],
      [
        [{ time: 0.5, args: [3] }],
        'hold',
        'keyframes[0] passes argument 1 as int, and hold takes node as Object, so the call fails each time the key plays.',
      ],
    ] as const) {
      const misfitting = await written(calling([...keyframes], method));
      assert.deepEqual(
        [get(misfitting, 'methodFound'), get(misfitting, 'argumentsFit'), get(misfitting, 'misfit')],
        [true, false, misfit],
        JSON.stringify(misfitting),
      );
    }
    assert.match(fileOf('moves.tscn'), /"args": \["ok", 2\]/, fileOf('moves.tscn'));
    const missing = await written(calling([{ time: 0.6, args: [1] }], 'gone'));
    assert.deepEqual(
      [
        get(missing, 'methodFound'),
        get(missing, 'argumentsFit'),
        get(missing, 'misfit'),
        get(missing, 'keys'),
      ],
      [false, undefined, undefined, 7],
      `a method that is not there has nothing to judge against: ${JSON.stringify(missing)}`,
    );
    const method = (name: string) => ({
      op: 'remove_track',
      playerNodePath: 'Player',
      animationName: 'calls',
      track: { type: 'method', nodePath: '.', method: name },
    });
    const goneKeys = await written(method('gone'));
    assert.deepEqual(
      [
        get(goneKeys, 'removed'),
        get(goneKeys, 'tracksRemoved'),
        get(goneKeys, 'keysRemoved'),
        get(goneKeys, 'tracks'),
      ],
      [{ type: 'method', nodePath: '.', method: 'gone' }, 0, 1, 1],
      JSON.stringify(goneKeys),
    );
    assert.doesNotMatch(fileOf('moves.tscn'), /&"gone"/, fileOf('moves.tscn'));
    assert.match(fileOf('moves.tscn'), /&"hold"/, 'and the keys calling the others stay');
    assert.equal(
      textOf(await call(method('gone'))),
      "calls's method track on . has no key calling gone. Its keys call cheer, hold.",
    );
    const cheers = await written(method('cheer'));
    assert.deepEqual(
      [get(cheers, 'tracksRemoved'), get(cheers, 'keysRemoved'), get(cheers, 'tracks')],
      [0, 5, 1],
      JSON.stringify(cheers),
    );
    const last = await written(method('hold'));
    assert.deepEqual(
      [get(last, 'tracksRemoved'), get(last, 'keysRemoved'), get(last, 'tracks')],
      [1, 1, 0],
      `the track goes with its last key: ${JSON.stringify(last)}`,
    );
    await written(calling([{ time: 0.1, args: [1] }], 'lean'));
    assert.match(
      fileOf('moves.tscn'),
      /"args": \[1\.0\]/,
      `unless it takes a float: ${fileOf('moves.tscn')}`,
    );
  });
}

export async function testATrackNamingWhatTheSceneLacksIsMarked(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('missing animation track regression skipped (Godot not found)');
    return;
  }
  const paths = [
    'Body:position',
    'Body:position:x',
    'Body:material:shader_parameter/flash',
    'Body:script_speed',
    '.:position',
    'Body:sped',
    'Body:material:shader_parameter/gone',
    'Bare:material:shader_parameter/flash',
    'Gone:position',
  ];
  const tracks = paths
    .map(
      (path, at) =>
        `tracks/${at}/type = "value"\ntracks/${at}/path = NodePath("${path}")\ntracks/${at}/keys = {\n"times": PackedFloat32Array(0),\n"transitions": PackedFloat32Array(1),\n"update": 1,\n"values": [0]\n}\n`,
    )
    .join('');
  const files = {
    'body.gd': 'extends Sprite2D\n\n@export var script_speed: float = 1.0\n',
    'walk.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://body.gd" id="1_body"]\n\n' +
      '[sub_resource type="Shader" id="Glow"]\ncode = "shader_type canvas_item;\nuniform float flash = 0.0;\n"\n\n' +
      '[sub_resource type="ShaderMaterial" id="Lit"]\nshader = SubResource("Glow")\n\n' +
      `[sub_resource type="Animation" id="Walk"]\n${tracks}\n` +
      '[sub_resource type="AnimationLibrary" id="Library"]\n_data = {\n&"walk": SubResource("Walk")\n}\n\n' +
      '[node name="Root" type="Node2D"]\n\n[node name="Body" type="Sprite2D" parent="."]\n' +
      'material = SubResource("Lit")\nscript = ExtResource("1_body")\n\n[node name="Bare" type="Sprite2D" parent="."]\n\n' +
      '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries/ = SubResource("Library")\n',
  };
  await withAnAnimationProject(godotPath, files, async ({ server, project }) => {
    const answered = await server.request(
      'tools/call',
      {
        name: 'scene_animation',
        arguments: {
          projectPath: project,
          scenePath: 'walk.tscn',
          op: 'read',
          playerNodePath: 'Player',
          animationName: 'walk',
        },
      },
      240_000,
    );
    assert.deepEqual(
      asArray(get(parseTextContent(answered), 'tracks')).map((track) => get(track, 'missing')),
      [
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        'property sped on Body',
        'property material:shader_parameter/gone on Body',
        'property material:shader_parameter/flash on Bare',
        'node Gone',
      ],
      textOf(answered) ?? '',
    );
  });
}
