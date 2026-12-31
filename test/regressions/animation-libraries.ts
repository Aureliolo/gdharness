import assert from 'node:assert/strict';
import { asArray, get, text } from '../support/json.js';
import { textOf } from '../support/json-rpc.js';
import { withAnAnimationProject } from '../support/regression/animation-projects.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

export async function testAnAnimationIsRenamedAndRemovedWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('animation rename and removal without an editor regression skipped (Godot not found)');
    return;
  }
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
    const kit = await written({ op: 'create', playerNodePath: 'Player', animationName: 'kit/walk' });
    assert.deepEqual(
      [get(kit, 'animationName'), get(kit, 'libraryMade')],
      ['kit/walk', 'kit'],
      JSON.stringify(kit),
    );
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

export async function testALibraryFileIsAttachedToAPlayerAndTakenOff(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('animation library attach regression skipped (Godot not found)');
    return;
  }
  const files = {
    'extra.tres':
      '[gd_resource type="AnimationLibrary" format=3]\n\n[sub_resource type="Animation" id="Animation_hop"]\nresource_name = "hop"\n\n' +
      '[resource]\n_data = {\n&"hop": SubResource("Animation_hop")\n}\n',
  };
  await withAnAnimationProject(godotPath, files, async ({ server, project, fileOf }) => {
    const set = async (args: Record<string, unknown>) => {
      const answered = await server.request(
        'tools/call',
        {
          name: 'scene_node',
          arguments: {
            projectPath: project,
            scenePath: 'moves.tscn',
            op: 'set',
            nodePath: 'Player',
            ...args,
          },
        },
        240_000,
      );
      return textOf(answered) ?? '';
    };
    const old = await set({ unset: ['libraries/moves'] });
    assert.doesNotMatch(fileOf('moves.tscn'), /library\.tres|libraries/, old);
    const attached = await set({ properties: { 'libraries/extra': 'res://extra.tres' } });
    assert.match(fileOf('moves.tscn'), /\nlibraries\/extra = ExtResource\(/, attached);
    const detached = await set({ unset: ['libraries/extra'] });
    assert.doesNotMatch(fileOf('moves.tscn'), /extra\.tres|libraries/, detached);
  });
}
