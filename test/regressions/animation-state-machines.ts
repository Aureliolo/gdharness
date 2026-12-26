import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { asArray, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { withAnAnimationProject } from '../support/regression/animation-projects.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

export async function testAStateMachineIsWrittenWithNoEditor(): Promise<void> {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log('state machine without an editor regression skipped (Godot not found)');
    return;
  }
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
