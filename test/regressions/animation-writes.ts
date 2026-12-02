import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../../src/headless.js';
import { asArray, get, text } from '../support/json.js';
import type { JsonRpcMessage } from '../support/json-rpc.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';
import { reservePort, ServerProcess } from '../support/server.js';

/** What `withAnAnimationProject` hands a fixture. */
interface AnimationStage {
  readonly server: ServerProcess;
  readonly project: string;
  /** scene_animation on moves.tscn, unless the arguments name another scene. */
  readonly call: (args: Record<string, unknown>) => Promise<JsonRpcMessage>;
  /** The same call, held to have been written by a headless engine, answered with its payload. */
  readonly written: (args: Record<string, unknown>) => Promise<unknown>;
  readonly fileOf: (file: string) => string;
}

/**
 * scene_animation's writes with no editor, through the server and a real engine, as the other scene
 * tools write. The project every animation fixture starts from, with [param files] written over
 * its own, is imported and handed to [param body], and removed after it whatever [param body] did.
 */
async function withAnAnimationProject(
  godotPath: string,
  files: Readonly<Record<string, string>>,
  body: (stage: AnimationStage) => Promise<void>,
): Promise<void> {
  const project = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-animation-engine-'));
  const runtimeDir = mkdtempSync(join(realpathSync(tmpdir()), 'gdharness-animation-engine-rt-'));
  const player = (library: string) =>
    `[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://${library}" id="1_library"]\n` +
    '[ext_resource type="Script" path="res://root.gd" id="2_root"]\n\n' +
    '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n\n' +
    '[sub_resource type="Shader" id="Glow"]\ncode = "shader_type canvas_item;\nuniform float flash = 0.0;\n"\n\n' +
    '[sub_resource type="ShaderMaterial" id="Lit"]\nshader = SubResource("Glow")\n\n' +
    '[node name="Root" type="Node2D"]\nscript = ExtResource("2_root")\n\n' +
    '[node name="Body" type="Sprite2D" parent="."]\nmaterial = SubResource("Lit")\n\n' +
    '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries = {\n&"moves": ExtResource("1_library")\n}\n\n' +
    '[node name="Tree" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
    'anim_player = NodePath("../Player")\n\n[node name="Bare" type="AnimationTree" parent="."]\n';
  const own: Record<string, string> = {
    'project.godot': 'config_version=5\n\n[application]\n\nconfig/name="Animation"\n',
    'root.gd':
      'extends Node2D\n\n\nfunc _init() -> void:\n\tposition = Vector2(9, 9)\n\n\n' +
      'func cheer(word: String, times: int = 1) -> void:\n\tprint(word.repeat(times))\n\n\n' +
      'func hold(node: Node) -> void:\n\tprint(node)\n\n\nfunc lean(by: float) -> void:\n\tprint(by)\n',
    'library.tres':
      '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_idle"]\n' +
      'resource_name = "idle"\n\n[resource]\n_data = {\n&"idle": SubResource("Animation_idle")\n}\n',
    'moves.tscn': player('library.tres'),
    'stretched.gd': 'extends Animation\n\n\nfunc _init() -> void:\n\tlength = 3.0\n',
    'stretched.tres':
      '[gd_resource type="AnimationLibrary" format=3]\n\n[ext_resource type="Script" path="res://stretched.gd" id="1_stretched"]\n\n' +
      '[sub_resource type="Animation" id="Animation_long"]\nscript = ExtResource("1_stretched")\nresource_name = "long"\n\n' +
      '[resource]\n_data = {\n&"long": SubResource("Animation_long")\n}\n',
    'stretched.tscn': `${player('stretched.tres')}\n[node name="Root" type="Node" parent="."]\n`,
    'lone.tscn': '[gd_scene format=3]\n\n[node name="Lone" type="Node2D"]\n',
    // A tree two levels from a player that is not its sibling, so the path anim_player holds is
    // joined to the tree's own before the player is read from the file.
    'treed.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://library.tres" id="1_library"]\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="Plays_idle"]\nanimation = &"moves/idle"\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="Plays_gone"]\nanimation = &"moves/gone"\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n' +
      'states/Idle/node = SubResource("Plays_idle")\nstates/Idle/position = Vector2(300, 100)\n' +
      'states/Gone/node = SubResource("Plays_gone")\nstates/Gone/position = Vector2(500, 100)\n\n' +
      '[node name="Root" type="Node2D"]\n\n[node name="Body" type="Node2D" parent="."]\n\n' +
      '[node name="Player" type="AnimationPlayer" parent="Body"]\nlibraries = {\n&"moves": ExtResource("1_library")\n}\n\n' +
      '[node name="Rig" type="Node2D" parent="."]\n\n[node name="Tree" type="AnimationTree" parent="Rig"]\n' +
      'tree_root = SubResource("StateMachine_1")\nanim_player = NodePath("../../Body/Player")\n',
    // Says where its machine is before setting the condition and after, as warnings, which a boot
    // check answers with.
    'machine.gd':
      'extends Node2D\n\nvar _frames: int = 0\n\n\nfunc _process(_delta: float) -> void:\n\t_frames += 1\n' +
      '\tvar tree: AnimationTree = $Tree\n' +
      '\tvar playback: AnimationNodeStateMachinePlayback = tree.get("parameters/playback")\n' +
      '\tif _frames == 4:\n\t\tpush_warning("in %s" % playback.get_current_node())\n' +
      '\t\ttree.set("parameters/conditions/jumped", true)\n' +
      '\telif _frames == 8:\n\t\tpush_warning("then in %s" % playback.get_current_node())\n',
    'machine.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://library.tres" id="1_library"]\n' +
      '[ext_resource type="Script" path="res://machine.gd" id="2_machine"]\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n\n' +
      '[node name="Root" type="Node2D"]\nscript = ExtResource("2_machine")\n\n' +
      '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries = {\n&"moves": ExtResource("1_library")\n}\n\n' +
      '[node name="Tree" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
      'anim_player = NodePath("../Player")\n',
    // A tree whose player is the root, which the joined path names as nothing at all.
    'held.tscn':
      '[gd_scene format=3]\n\n[sub_resource type="AnimationNodeAnimation" id="Plays_gone"]\nanimation = &"gone"\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n' +
      'states/Gone/node = SubResource("Plays_gone")\nstates/Gone/position = Vector2(300, 100)\n\n' +
      '[node name="Player" type="AnimationPlayer"]\n\n[node name="Tree" type="AnimationTree" parent="."]\n' +
      'tree_root = SubResource("StateMachine_1")\nanim_player = NodePath("..")\n',
    // Trees whose anim_player reaches nothing, and a node that is no player.
    'astray.tscn':
      '[gd_scene format=3]\n\n[sub_resource type="AnimationNodeAnimation" id="Plays_idle"]\nanimation = &"idle"\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n' +
      'states/Lost/node = SubResource("Plays_idle")\nstates/Lost/position = Vector2(300, 100)\n\n' +
      '[node name="Root" type="Node2D"]\n\n[node name="Body" type="Node2D" parent="."]\n\n' +
      '[node name="Astray" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
      'anim_player = NodePath("../Missing")\n\n' +
      '[node name="Aside" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
      'anim_player = NodePath("../Body")\n',
    'warned.gd': 'extends Node2D\n',
    'warned.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="Script" uid="uid://kwuaqmq5q26f" path="res://warned.gd" id="1_warned"]\n\n' +
      '[node name="Warned" type="Node2D"]\nscript = ExtResource("1_warned")\n',
  };
  for (const [path, content] of Object.entries({ ...own, ...files })) {
    writeFileSync(join(project, path), content);
  }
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
      { name: 'scene_animation', arguments: { projectPath: project, scenePath: 'moves.tscn', ...args } },
      240_000,
    );
  const written = async (args: Record<string, unknown>): Promise<unknown> => {
    const answer = await call(args);
    const payload = parseTextContent(answer);
    assert.match(
      text(get(payload, 'writtenBy')),
      /^a headless engine, since no editor serves this project$/,
      `${String(args['op'])}: ${textOf(answer) ?? JSON.stringify(answer)}`,
    );
    return payload;
  };
  const fileOf = (file: string): string => readFileSync(join(project, file), 'utf8');
  try {
    const imported = await runImport(godotPath, project);
    assert.ok(imported.ok, `the fixture's first import failed: ${JSON.stringify(imported)}`);
    await server.initialize('animation-engine');
    await body({ server, project, call, written, fileOf });
  } finally {
    await server.stop();
    rmSync(project, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
}

/**
 * An animation's tracks, keys and length written with no editor: each op lands in the file that
 * keeps it, and root.gd's _init (position) is not saved by a write that never asked for it.
 */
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
    // Named in the file as the editor names a new one, which the inspector shows.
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

    // A second add_track on the path keys the track that animates it, as the editor keys a property
    // it already animates, rather than laying a second track over the first. A key past the end is
    // written and named, since it never plays.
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
    // A property the node lacks is refused with the ones it has nearest, as a misspelt one usually
    // is among them.
    const rotaton = rotation([{ time: 0.1, value: 1 }]);
    assert.equal(
      textOf(await call({ ...rotaton, track: { ...rotaton.track, property: 'rotaton' } })),
      'Sprite2D has no property rotaton. The nearest it has are rotation, global_rotation.',
    );
    // Godot's own form for a property track's path names the property after a colon. A property
    // given beside it that disagrees is refused, and so is a colon on a method track.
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
    // Only the keys a call writes are judged against the length: the key at 2 s was named again on
    // every later call to the track, as though the one just written were past the end.
    const inside = await written(rotation([{ time: 0.1, value: 0.5 }]));
    assert.deepEqual(
      [get(inside, 'keys'), get(inside, 'pastLength')],
      [6, undefined],
      JSON.stringify(inside),
    );
    // replaceKeys is how one key's value changes: it takes the old key's place, which is named with
    // what it held, beside a key at a new time.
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
    // An animation keeps its length and step as 32-bit floats, as it keeps key times, so each is
    // answered as the decimal it was written as rather than the nearest double to the float:
    // neither 0.7 nor 0.3 is one.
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
    await written({ op: 'remove', playerNodePath: 'Player', animationName: 'beat' });

    // A new track is made as the editor makes one: discrete unless the editor blends the declared
    // type of the property's last name, so a bool changes at its key rather than halfway to it, and
    // as the RESET animation's track for the same property when there is one.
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
      // A shader parameter's float read as no declared type, since the engine's walk of the path
      // took the parameter into the material it reached.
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

/**
 * An animation renamed and removed with no editor, in the player's own library and in one kept
 * apart, and a library made for an animation named into it. A library in its own file whose
 * animation carries a script that is not a tool is refused, since that file is saved without being
 * compared with its text.
 */
export async function testAnAnimationIsRenamedAndRemovedWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('animation rename and removal without an editor regression skipped (Godot not found)');
    return;
  }
  // The player's own library holds spin, which Tree's Spin state plays, and the library kept apart
  // holds idle and hop, so a rename has an autoplay, a state and a second library to keep in step.
  const files = {
    'moves.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://library.tres" id="1_library"]\n' +
      '[ext_resource type="Script" path="res://root.gd" id="2_root"]\n\n' +
      '[sub_resource type="Animation" id="Animation_1"]\nresource_name = "spin"\nlength = 2.0\n\n' +
      '[sub_resource type="AnimationLibrary" id="AnimationLibrary_1"]\n_data = {\n&"spin": SubResource("Animation_1")\n}\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="Plays_1"]\nanimation = &"spin"\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n' +
      'states/Spin/node = SubResource("Plays_1")\nstates/Spin/position = Vector2(300, 100)\n\n' +
      '[node name="Root" type="Node2D"]\nscript = ExtResource("2_root")\n\n' +
      '[node name="Body" type="Sprite2D" parent="."]\n\n' +
      '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries = {\n&"": SubResource("AnimationLibrary_1"),\n' +
      '&"moves": ExtResource("1_library")\n}\n\n' +
      '[node name="Tree" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
      'anim_player = NodePath("../Player")\n\n[node name="Bare" type="AnimationTree" parent="."]\n',
    'library.tres':
      '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_idle"]\n' +
      'resource_name = "idle"\n\n[sub_resource type="Animation" id="Animation_hop"]\nresource_name = "hop"\n\n' +
      '[resource]\n_data = {\n&"hop": SubResource("Animation_hop"),\n&"idle": SubResource("Animation_idle")\n}\n',
  };
  await withAnAnimationProject(godotPath, files, async ({ server, project, call, written, fileOf }) => {
    // A rename takes the player's autoplay and the state that plays it along: a state naming an
    // animation the player lacks plays nothing.
    const autoplay = await server.request(
      'tools/call',
      {
        name: 'scene_node',
        arguments: {
          projectPath: project,
          scenePath: 'moves.tscn',
          op: 'set',
          nodePath: 'Player',
          properties: { autoplay: 'spin' },
        },
      },
      240_000,
    );
    assert.match(fileOf('moves.tscn'), /autoplay = &"spin"/, textOf(autoplay) ?? '');
    const renamed = await written({
      op: 'rename',
      playerNodePath: 'Player',
      animationName: 'spin',
      newName: 'turn',
    });
    assert.deepEqual(
      [
        get(renamed, 'animationName'),
        get(renamed, 'was'),
        get(renamed, 'autoplay'),
        get(renamed, 'statesFollowed'),
      ],
      ['turn', 'spin', 'turn', [{ animTreePath: 'Tree', state: 'Spin' }]],
      JSON.stringify(renamed),
    );
    const afterRename = fileOf('moves.tscn');
    assert.match(afterRename, /&"turn": SubResource/, afterRename);
    assert.match(afterRename, /autoplay = &"turn"/, afterRename);
    assert.match(afterRename, /animation = &"turn"/, afterRename);
    // The animation's own name too, as the editor's rename sets it: the library's key alone left
    // resource_name on the old name.
    assert.match(afterRename, /resource_name = "turn"/, afterRename);
    assert.doesNotMatch(afterRename, /"spin"/, afterRename);
    for (const [args, refusal] of [
      [
        { animationName: 'turn', newName: 'moves/turn' },
        'rename keeps an animation in its library (the default one), so newName is its name there, with no library before a slash.',
      ],
      [{ animationName: 'turn', newName: 'a:b' }, "An animation's name cannot hold : , or [, and a:b does."],
      [{ animationName: 'moves/hop', newName: 'idle' }, 'Player already has an animation moves/idle.'],
      [
        { animationName: 'spin', newName: 'twirl' },
        'Player has no animation spin. It has: moves/hop, moves/idle, turn.',
      ],
    ] as const) {
      assert.equal(textOf(await call({ op: 'rename', playerNodePath: 'Player', ...args })), refusal);
    }
    // In a library kept apart, the rename is saved in its file, and the library may be named.
    await written({
      op: 'rename',
      playerNodePath: 'Player',
      animationName: 'moves/hop',
      newName: 'moves/leap',
    });
    assert.match(fileOf('library.tres'), /&"leap": SubResource/, fileOf('library.tres'));

    const removed = await written({ op: 'remove', playerNodePath: 'Player', animationName: 'turn' });
    assert.deepEqual(
      [get(removed, 'removed'), get(removed, 'autoplayCleared'), get(removed, 'statesPlayingNothing')],
      ['turn', true, [{ animTreePath: 'Tree', state: 'Spin' }]],
      JSON.stringify(removed),
    );
    const afterRemove = fileOf('moves.tscn');
    assert.doesNotMatch(afterRemove, /&"turn": SubResource|autoplay = /, afterRemove);
    assert.equal(
      textOf(await call({ op: 'remove', playerNodePath: 'Player', animationName: 'turn' })),
      'Player has no animation turn. It has: moves/idle, moves/leap.',
    );
    // A library named before the slash that the player lacks is made, since no op makes one.
    const kit = await written({ op: 'create', playerNodePath: 'Player', animationName: 'kit/walk' });
    assert.deepEqual(
      [get(kit, 'animationName'), get(kit, 'libraryMade')],
      ['kit/walk', 'kit'],
      JSON.stringify(kit),
    );
    // The library is the call's own change, so it is not among the lines it did not ask for.
    assert.equal(get(kit, 'alsoSaved'), undefined, JSON.stringify(kit));
    assert.match(
      fileOf('moves.tscn'),
      /\nlibraries\/kit = SubResource\("AnimationLibrary_/,
      fileOf('moves.tscn'),
    );
    assert.match(fileOf('moves.tscn'), /&"walk": SubResource\("Animation_/, fileOf('moves.tscn'));
    const again = await written({ op: 'create', playerNodePath: 'Player', animationName: 'kit/run' });
    assert.equal(get(again, 'libraryMade'), undefined, JSON.stringify(again));
    assert.equal(
      get(await written({ op: 'create', playerNodePath: 'Player', animationName: 'stand' }), 'libraryMade'),
      undefined,
      'the default library the player already has is not made again',
    );
    for (const [animationName, refusal] of [
      [
        'kit/a/b',
        'kit/a/b names a library and an animation in it with one slash, as moves/walk. A library holds no libraries.',
      ],
      ['kit/a:b', "An animation's name cannot hold : , or [, and kit/a:b does."],
      ['/walk', "/walk leaves the library's or the animation's name empty."],
      ['kit/', "kit/ leaves the library's or the animation's name empty."],
    ] as const) {
      assert.equal(textOf(await call({ op: 'create', playerNodePath: 'Player', animationName })), refusal);
    }
    assert.doesNotMatch(fileOf('moves.tscn'), /libraries\/a |&"a"|&"b"/, 'and nothing of them is written');

    const before = fileOf('stretched.tres');
    const scripted =
      textOf(
        await call({
          op: 'create',
          scenePath: 'stretched.tscn',
          playerNodePath: 'Player',
          animationName: 'moves/new',
        }),
      ) ?? '';
    assert.match(
      scripted,
      /^Nothing was written: res:\/\/stretched\.tres holds a resource with a script that is not a tool/,
      scripted,
    );
    assert.equal(fileOf('stretched.tres'), before, 'and the library file is as it was');
  });
}

/**
 * A scene_animation call whose player or tree is not where its path leads, with no editor, is told
 * how paths are read, where the path left the scene, and where the scene keeps the node it wanted.
 */
export async function testAnAnimationNodeNotFoundIsToldWhereToLook(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('animation node not found without an editor regression skipped (Godot not found)');
    return;
  }
  await withAnAnimationProject(godotPath, {}, async ({ server, project, call }) => {
    // A path from the root's own name, as a tree lists the root, is answered with how paths are read:
    // by a write, by a read with no editor, and by the scene tools, which share the sentence.
    const fromRoot =
      'AnimationPlayer not found at: Root/Player. Paths go from the root, Root, whose own path is ".", so this one is "Player". The scene\'s AnimationPlayer is at "Player".';
    for (const op of ['create', 'read']) {
      assert.equal(
        textOf(await call({ op, playerNodePath: 'Root/Player', animationName: 'more' })),
        fromRoot,
        `${op} from the root's name`,
      );
    }
    assert.equal(
      textOf(await call({ op: 'read', playerNodePath: 'Nowhere/Player' })),
      'AnimationPlayer not found at: Nowhere/Player. The root, Root, has no Nowhere. Its children are Body, Player, Tree, Bare. The scene\'s AnimationPlayer is at "Player".',
      'and a path that is simply wrong is told where it leaves the scene, with no word of the root',
    );
    // A root with a child of its own name: there the path names that child, which has no player.
    for (const op of ['create', 'read']) {
      assert.equal(
        textOf(
          await call({
            op,
            scenePath: 'stretched.tscn',
            playerNodePath: 'Root/Player',
            animationName: 'more',
          }),
        ),
        'AnimationPlayer not found at: Root/Player. Root has no Player. It has no children. The scene\'s AnimationPlayer is at "Player".',
        `${op} under a child named like the root`,
      );
    }
    // A path that reaches a node of another class is told what is there and where the scene keeps
    // the kind asked for, by a write and by a read with no editor, which find the node apart.
    for (const op of ['create', 'read']) {
      assert.equal(
        textOf(await call({ op, playerNodePath: 'Body', animationName: 'more' })),
        'AnimationPlayer not found at: Body. The node at "Body" is a Sprite2D, not an AnimationPlayer. The scene\'s AnimationPlayer is at "Player".',
        `${op} at a node of another class`,
      );
      assert.equal(
        textOf(await call({ op, scenePath: 'lone.tscn', playerNodePath: '.', animationName: 'more' })),
        'AnimationPlayer not found at: . The node at "." is a Node2D, not an AnimationPlayer. The scene holds no AnimationPlayer. scene_node add with nodeType AnimationPlayer puts one in it.',
        `${op} in a scene with no player`,
      );
    }
    for (const args of [
      { op: 'add_state', stateName: 'More', animationName: 'spin' },
      { op: 'read_states' },
    ]) {
      const op = args.op;
      assert.equal(
        textOf(await call({ ...args, animTreePath: 'Player' })),
        'AnimationTree not found at: Player. The node at "Player" is an AnimationPlayer, not an AnimationTree. The scene\'s AnimationTrees are at "Tree", "Bare".',
        `${op} at a player, where a tree was asked for`,
      );
    }
    // Each load of a scene prints the engine's warnings about the file again, so a read that loaded
    // it four times repeated a stale uid four times beneath its answer.
    const warned = await call({ op: 'read', scenePath: 'warned.tscn', playerNodePath: '.' });
    const warnedContent = asArray(get(warned, 'result', 'content'));
    assert.equal(
      text(get(warnedContent[0], 'text')),
      'AnimationPlayer not found at: . The node at "." is a Node2D, not an AnimationPlayer. The scene holds no AnimationPlayer. scene_node add with nodeType AnimationPlayer puts one in it.',
      JSON.stringify(warned),
    );
    const extras: unknown = JSON.parse(text(get(warnedContent[1], 'text')));
    const warnings = asArray(get(extras, 'engine_messages')).filter((entry) =>
      text(get(entry, 'text')).includes('invalid UID: uid://kwuaqmq5q26f'),
    );
    assert.equal(warnings.length, 1, `the stale uid is told once: ${JSON.stringify(warnedContent)}`);
    const asParent = await server.request(
      'tools/call',
      {
        name: 'scene_node',
        arguments: {
          projectPath: project,
          scenePath: 'moves.tscn',
          op: 'add',
          nodeType: 'Node',
          nodeName: 'Late',
          parentNodePath: 'Root',
        },
      },
      240_000,
    );
    assert.equal(
      textOf(asParent),
      'Parent node not found: Root. Paths go from the root, Root, whose own path is ".".',
      JSON.stringify(asParent),
    );
  });
}

/**
 * A state machine written with no editor: states and transitions in and out, each state saying
 * whether the player its tree points at has the animation it plays, and a tree with no root or no
 * player told what it lacks.
 */
export async function testAStateMachineIsWrittenWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('state machine without an editor regression skipped (Godot not found)');
    return;
  }
  // Tree as a rename and a removal leave it: Spin plays turn, which the player no longer has, Idle
  // plays moves/idle, and Spin goes to Idle. The library kept apart holds idle and leap.
  const files = {
    'moves.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://library.tres" id="1_library"]\n' +
      '[ext_resource type="Script" path="res://root.gd" id="2_root"]\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="Plays_1"]\nanimation = &"turn"\n\n' +
      '[sub_resource type="AnimationNodeAnimation" id="Plays_2"]\nanimation = &"moves/idle"\n\n' +
      '[sub_resource type="AnimationNodeStateMachineTransition" id="Transition_1"]\nadvance_mode = 2\n\n' +
      '[sub_resource type="AnimationNodeStateMachine" id="StateMachine_1"]\n' +
      'states/Spin/node = SubResource("Plays_1")\nstates/Spin/position = Vector2(300, 100)\n' +
      'states/Idle/node = SubResource("Plays_2")\nstates/Idle/position = Vector2(500, 100)\n' +
      'transitions = ["Spin", "Idle", SubResource("Transition_1")]\n\n' +
      '[node name="Root" type="Node2D"]\nscript = ExtResource("2_root")\n\n' +
      '[node name="Body" type="Sprite2D" parent="."]\n\n' +
      '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries = {\n&"moves": ExtResource("1_library")\n}\n\n' +
      '[node name="Tree" type="AnimationTree" parent="."]\ntree_root = SubResource("StateMachine_1")\n' +
      'anim_player = NodePath("../Player")\n\n[node name="Bare" type="AnimationTree" parent="."]\n',
    'library.tres':
      '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_idle"]\n' +
      'resource_name = "idle"\n\n[sub_resource type="Animation" id="Animation_leap"]\nresource_name = "leap"\n\n' +
      '[resource]\n_data = {\n&"idle": SubResource("Animation_idle"),\n&"leap": SubResource("Animation_leap")\n}\n',
  };
  await withAnAnimationProject(godotPath, files, async ({ server, project, call, written, fileOf }) => {
    const bare = textOf(await call({ op: 'read_states', animTreePath: 'Bare' })) ?? '';
    assert.match(
      bare,
      /^The AnimationTree has no tree_root\. Give it one with scene_node set: tree_root \{"_type": "AnimationNodeStateMachine"\} builds one into the scene, and the res:\/\/ path of one made with resource_edit create keeps it in a file of its own\./,
      bare,
    );
    // The first remedy the refusal offers, taken as it is written.
    const rooted = await server.request(
      'tools/call',
      {
        name: 'scene_node',
        arguments: {
          projectPath: project,
          scenePath: 'moves.tscn',
          nodePath: 'Bare',
          op: 'set',
          properties: { tree_root: { _type: 'AnimationNodeStateMachine' } },
        },
      },
      240_000,
    );
    assert.ok(parseTextContent(rooted) !== null, textOf(rooted) ?? JSON.stringify(rooted));
    const lone = await written({
      op: 'add_state',
      animTreePath: 'Bare',
      stateName: 'Lone',
      animationName: 'moves/idle',
    });
    const playerless =
      'The AnimationTree has no anim_player, so no state plays anything until scene_node set points anim_player at one.';
    assert.deepEqual([get(lone, 'animationFound'), get(lone, 'animationMissing')], [false, playerless]);

    // A state whose animation the player lacks is written, as the editor writes one, and says so.
    const early = await written({
      op: 'add_state',
      animTreePath: 'Tree',
      stateName: 'Early',
      animationName: 'moves/idel',
    });
    assert.equal(get(early, 'animationFound'), false, JSON.stringify(early));
    assert.equal(
      get(early, 'animationMissing'),
      'The AnimationPlayer at Player has no animation moves/idel yet, so the state plays nothing until it has one. The nearest it has are moves/idle, moves/leap.',
    );
    const laidOut = parseTextContent(await call({ op: 'read_states', animTreePath: 'Tree' }));
    const stateOf = (read: unknown, name: string): unknown =>
      asArray(get(read, 'states')).find((state) => get(state, 'stateName') === name);
    // Read says what add_state said, as a state naming an animation the player lacks plays nothing.
    assert.deepEqual(
      stateOf(laidOut, 'Early'),
      {
        stateName: 'Early',
        type: 'AnimationNodeAnimation',
        animationName: 'moves/idel',
        animationFound: false,
        animationMissing: get(early, 'animationMissing'),
      },
      JSON.stringify(laidOut),
    );
    assert.deepEqual(
      stateOf(laidOut, 'Idle'),
      {
        stateName: 'Idle',
        type: 'AnimationNodeAnimation',
        animationName: 'moves/idle',
        animationFound: true,
      },
      JSON.stringify(laidOut),
    );
    assert.equal(get(stateOf(laidOut, 'Spin'), 'animationFound'), false, 'turn was removed');
    const loneRead = parseTextContent(await call({ op: 'read_states', animTreePath: 'Bare' }));
    assert.deepEqual(
      [get(stateOf(loneRead, 'Lone'), 'animationFound'), get(stateOf(loneRead, 'Lone'), 'animationMissing')],
      [false, playerless],
      `a tree with no player says so: ${JSON.stringify(loneRead)}`,
    );
    const until = 'so no state plays anything until scene_node set points anim_player at one.';
    for (const [tree, said] of [
      ['Astray', `The AnimationTree's anim_player ../Missing reaches no node, ${until}`],
      [
        'Aside',
        `The AnimationTree's anim_player ../Body reaches Body, a Node2D rather than an AnimationPlayer, ${until}`,
      ],
    ] as const) {
      const astray = parseTextContent(
        await call({ op: 'read_states', scenePath: 'astray.tscn', animTreePath: tree }),
      );
      assert.deepEqual(
        [get(stateOf(astray, 'Lost'), 'animationFound'), get(stateOf(astray, 'Lost'), 'animationMissing')],
        [false, said],
        JSON.stringify(astray),
      );
    }
    const treed = parseTextContent(
      await call({ op: 'read_states', scenePath: 'treed.tscn', animTreePath: 'Rig/Tree' }),
    );
    assert.deepEqual(
      [get(stateOf(treed, 'Idle'), 'animationFound'), get(stateOf(treed, 'Idle'), 'animationMissing')],
      [true, undefined],
      JSON.stringify(treed),
    );
    assert.equal(get(stateOf(treed, 'Gone'), 'animationFound'), false, JSON.stringify(treed));
    const held = parseTextContent(
      await call({ op: 'read_states', scenePath: 'held.tscn', animTreePath: 'Tree' }),
    );
    assert.equal(
      get(stateOf(held, 'Gone'), 'animationMissing'),
      'The AnimationPlayer at . has no animation gone yet, so the state plays nothing until it has one.',
      JSON.stringify(held),
    );
    assert.match(
      text(get(stateOf(treed, 'Gone'), 'animationMissing')),
      /^The AnimationPlayer at Body\/Player has no animation moves\/gone yet, so the state plays nothing until it has one\./,
      JSON.stringify(treed),
    );
    const found = await written({
      op: 'add_state',
      animTreePath: 'Tree',
      stateName: 'Rest',
      animationName: 'moves/idle',
    });
    assert.deepEqual([get(found, 'animationFound'), get(found, 'animationMissing')], [true, undefined]);
    assert.match(readFileSync(join(project, 'moves.tscn'), 'utf8'), /^states\/Lone\/node = SubResource\(/m);

    // A transition and a state come out as they went in, a state with every transition leaving or
    // reaching it, which the engine drops with it and the answer names.
    for (const [fromState, toState] of [
      ['Idle', 'Rest'],
      ['Rest', 'Idle'],
      ['Start', 'Rest'],
    ]) {
      await written({ op: 'connect_states', animTreePath: 'Tree', fromState, toState });
    }
    for (const [args, refusal] of [
      [
        { op: 'disconnect_states', fromState: 'Idle', toState: 'Early' },
        'There is no transition from Idle to Early. The ones leaving Idle go to Rest.',
      ],
      [
        { op: 'disconnect_states', fromState: 'Early', toState: 'Idle' },
        'There is no transition from Early to Idle. None leaves Early.',
      ],
      [
        { op: 'remove_state', stateName: 'Start' },
        'Start is part of every state machine, so it cannot be removed.',
      ],
      [
        { op: 'remove_state', stateName: 'End' },
        'End is part of every state machine, so it cannot be removed.',
      ],
      [
        { op: 'remove_state', stateName: 'Rets' },
        'The state machine has no state named Rets. Its states are Early, End, Idle, Rest, Spin, Start.',
      ],
    ] as const) {
      assert.equal(textOf(await call({ ...args, animTreePath: 'Tree' })), refusal, JSON.stringify(args));
    }
    const disconnected = await written({
      op: 'disconnect_states',
      animTreePath: 'Tree',
      fromState: 'Spin',
      toState: 'Idle',
    });
    assert.deepEqual(
      get(disconnected, 'removed'),
      { from: 'Spin', to: 'Idle' },
      JSON.stringify(disconnected),
    );
    assert.doesNotMatch(fileOf('moves.tscn'), /"Spin", "Idle"/, fileOf('moves.tscn'));
    assert.match(fileOf('moves.tscn'), /"Idle", "Rest"/, 'and the transitions not named stay');
    const gone = await written({ op: 'remove_state', animTreePath: 'Tree', stateName: 'Rest' });
    assert.deepEqual(
      [get(gone, 'removed'), get(gone, 'transitionsRemoved')],
      [
        'Rest',
        [
          { from: 'Idle', to: 'Rest' },
          { from: 'Rest', to: 'Idle' },
          { from: 'Start', to: 'Rest' },
        ],
      ],
      JSON.stringify(gone),
    );
    assert.doesNotMatch(fileOf('moves.tscn'), /"Rest"|states\/Rest\//, fileOf('moves.tscn'));
    const left = parseTextContent(await call({ op: 'read_states', animTreePath: 'Tree' }));
    assert.deepEqual(
      [
        asArray(get(left, 'states'))
          .map((state) => get(state, 'stateName'))
          .includes('Rest'),
        asArray(get(left, 'transitions')).length,
      ],
      [false, 0],
      JSON.stringify(left),
    );
    assert.ok(
      asArray(get(left, 'states'))
        .map((state) => get(state, 'stateName'))
        .includes('Spin'),
      'and the states not named stay',
    );
  });
}

/**
 * A track, or keys out of one, removed with no editor: by its type, node and property as read
 * gives them, the other tracks and keys kept.
 */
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
    // A track comes out by its type, node and property as read gives them, so a track read back is
    // passed as it stands. The others stay.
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
      'add_track makes property and method tracks, and track.type is bezier. remove_track takes any.',
    );
    // How a track blends is written as asked and read back as written, and a track read with it is
    // still taken out as it stands.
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

    // One key out of a track, the others kept: a key moved in time took removing the whole track.
    // Times read back as given, though the scene keeps them as 32-bit floats.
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

/**
 * A method track written with no editor: each key judged against the method root.gd declares, and
 * its keys removed by the method they call.
 */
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
    // A method key whose arguments the method cannot take is written, as one calling a missing
    // method is, and says why. add_track puts every method called on a node in one track.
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
    // JSON gives every number as a float. A whole one is saved as the int the method takes.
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

/** A state machine written with no editor moves as it was written when the engine runs it. */
export async function testAStateMachineWrittenWithNoEditorRunsAsWritten(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('state machine run without an editor regression skipped (Godot not found)');
    return;
  }
  await withAnAnimationProject(godotPath, {}, async ({ server, project, call, written, fileOf }) => {
    // A machine written here is run, since the mode the engine reads is what decides whether it
    // moves: written as the default enabled, it sat in Start with its condition true.
    const machine = { scenePath: 'machine.tscn', animTreePath: 'Tree' };
    for (const stateName of ['Idle', 'Hop']) {
      await written({ ...machine, op: 'add_state', stateName, animationName: 'moves/idle' });
    }
    const started = await written({ ...machine, op: 'connect_states', fromState: 'Start', toState: 'Idle' });
    assert.equal(get(started, 'advanceMode'), 'auto', JSON.stringify(started));
    const conditioned = await written({
      ...machine,
      op: 'connect_states',
      fromState: 'Idle',
      toState: 'Hop',
      advanceCondition: 'jumped',
    });
    assert.deepEqual(
      ['transitionType', 'advanceMode', 'advanceCondition'].map((key) => get(conditioned, key)),
      ['immediate', 'auto', 'jumped'],
      `the answer says what was written: ${JSON.stringify(conditioned)}`,
    );
    // The tree lists a parameter for each condition, and the write that made the condition holds it.
    assert.match(
      fileOf('machine.tscn'),
      /^parameters\/conditions\/jumped = false$/m,
      `the condition's parameter is written with the transition: ${fileOf('machine.tscn')}`,
    );
    const kept = await written({
      ...machine,
      op: 'connect_states',
      fromState: 'Hop',
      toState: 'Idle',
      advanceMode: 'disabled',
    });
    assert.equal(get(kept, 'advanceMode'), 'disabled', JSON.stringify(kept));
    assert.equal(
      textOf(
        await call({
          ...machine,
          op: 'connect_states',
          fromState: 'Hop',
          toState: 'Idle',
          advanceMode: 'often',
        }),
      ),
      'scene_animation takes advanceMode as one of auto, enabled, disabled, not "often".',
    );
    assert.equal(
      textOf(
        await call({
          ...machine,
          op: 'connect_states',
          fromState: 'Idle',
          toState: 'Hop',
          advanceCondition: 'jumped',
          advanceMode: 'enabled',
        }),
      ),
      'advanceCondition jumped would never advance a transition whose advanceMode is enabled: the engine checks a condition only on an auto one. Leave advanceMode out, or give auto',
    );
    const modes = parseTextContent(await call({ ...machine, op: 'read_states' }));
    assert.deepEqual(
      asArray(get(modes, 'transitions')).map(
        (one) => `${text(get(one, 'from'))} to ${text(get(one, 'to'))} ${text(get(one, 'advanceMode'))}`,
      ),
      ['Start to Idle auto', 'Idle to Hop auto', 'Hop to Idle disabled'],
      JSON.stringify(modes),
    );
    const ran = parseTextContent(
      await server.request(
        'tools/call',
        {
          name: 'editor_run',
          arguments: { projectPath: project, op: 'check', scene: 'machine.tscn', frames: 12 },
        },
        240_000,
      ),
    );
    const said = JSON.stringify(get(ran, 'entries'));
    assert.match(said, /in Idle.*then in Hop/, JSON.stringify(ran));

    const cut = await written({ ...machine, op: 'disconnect_states', fromState: 'Idle', toState: 'Hop' });
    assert.deepEqual(get(cut, 'removed'), { from: 'Idle', to: 'Hop' }, JSON.stringify(cut));
    assert.doesNotMatch(
      fileOf('machine.tscn'),
      /parameters\/conditions\/jumped/,
      `and goes with the last transition reading it: ${fileOf('machine.tscn')}`,
    );
  });
}
