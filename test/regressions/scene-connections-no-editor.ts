import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asArray, get, text } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { withASceneProject } from '../support/regression/scene-projects.js';

const wiredScript =
  'extends Node2D\n\nsignal died(points: int)\n\n\nfunc take(amount: int) -> void:\n\tprint(amount)\n\n\n' +
  'func take_node(node: Node2D) -> void:\n\tprint(node)\n\n\nfunc scale_by(factor: float) -> void:\n\tprint(factor)\n\n\n' +
  'func keep(first: Variant, second: Variant) -> void:\n\tprint(first, second)\n';

const wiresScene =
  '[gd_scene format=3]\n\n[ext_resource type="Script" path="res://wired.gd" id="1_wired"]\n\n' +
  '[node name="Wires" type="Node2D"]\n\n[node name="Emitter" type="Node2D" parent="."]\nscript = ExtResource("1_wired")\n\n' +
  '[node name="Taker" type="Node2D" parent="."]\nscript = ExtResource("1_wired")\n\n' +
  '[connection signal="visibility_changed" from="Emitter" to="Taker" method="take" binds= [5]]\n' +
  '[connection signal="child_entered_tree" from="Emitter" to="Taker" method="queue_free" unbinds=1]\n';

export async function testAConnectionIsWrittenAndJudgedAgainstItsMethodWithNoEditor(): Promise<void> {
  await withASceneProject(
    'connect judged against its method',
    { 'wired.gd': wiredScript, 'wires.tscn': wiresScene },
    async ({ call, written, fileOf }) => {
      const wire = async (signalName: string, methodName: string, flags?: number): Promise<unknown> =>
        await written('scene_signal', {
          op: 'connect',
          scenePath: 'wires.tscn',
          sourceNodePath: 'Emitter',
          signalName,
          targetNodePath: 'Taker',
          methodName,
          ...(flags === undefined ? {} : { flags }),
        });
      const fails = ', so every emission fails to call it.';
      for (const [signalName, methodName, flags, misfit] of [
        ['died', 'take', undefined, undefined],
        ['child_entered_tree', 'take_node', undefined, undefined],
        ['visibility_changed', 'take_node', 16, undefined],
        [
          'child_entered_tree',
          'take',
          undefined,
          `child_entered_tree passes argument 1 as Node, and take takes it as amount: int${fails}`,
        ],
        [
          'visibility_changed',
          'set_scale',
          undefined,
          `visibility_changed passes no arguments, and set_scale needs 1${fails} Connect it with binds holding 1 value, passed after the signal's own.`,
        ],
        [
          'child_entered_tree',
          'hide',
          undefined,
          `child_entered_tree passes 1 argument, and hide takes none${fails} Connect it with unbinds 1 to leave out the last argument the signal passes.`,
        ],
        [
          'child_entered_tree',
          'set_material',
          undefined,
          `child_entered_tree passes argument 1 as Node, and set_material takes it as material: Material${fails}`,
        ],
      ] as const) {
        const made = await wire(signalName, methodName, flags);
        assert.deepEqual(
          [get(made, 'methodFound'), get(made, 'argumentsFit'), get(made, 'misfit')],
          [true, misfit === undefined, misfit],
          `${signalName} to ${methodName}: ${JSON.stringify(made)}`,
        );
        assert.ok(
          fileOf('wires.tscn').includes(
            `[connection signal="${signalName}" from="Emitter" to="Taker" method="${methodName}"`,
          ),
          `and the connection is written all the same:\n${fileOf('wires.tscn')}`,
        );
      }
      const overBound = await written('scene_signal', {
        op: 'connect',
        scenePath: 'wires.tscn',
        sourceNodePath: 'Emitter',
        signalName: 'visibility_changed',
        targetNodePath: 'Taker',
        methodName: 'hide',
        binds: [1],
      });
      assert.equal(
        get(overBound, 'misfit'),
        `visibility_changed passes no arguments and the connection binds 1, so hide is called with 1 argument, and takes none${fails}`,
        JSON.stringify(overBound),
      );
      const boundOver = await written('scene_signal', {
        op: 'connect',
        scenePath: 'wires.tscn',
        sourceNodePath: 'Emitter',
        signalName: 'died',
        targetNodePath: 'Taker',
        methodName: 'scale_by',
        binds: ['gold'],
      });
      assert.equal(
        get(boundOver, 'misfit'),
        `died passes 1 argument and the connection binds 1, so scale_by is called with 2 arguments, and takes at most 1${fails} Connect it with unbinds 1 to leave out the last argument the signal passes, or give scale_by 1 more parameter.`,
        JSON.stringify(boundOver),
      );
      await written('scene_signal', {
        op: 'disconnect',
        scenePath: 'wires.tscn',
        sourceNodePath: 'Emitter',
        signalName: 'died',
        targetNodePath: 'Taker',
        methodName: 'scale_by',
      });
      const boundShort = await written('scene_signal', {
        op: 'connect',
        scenePath: 'wires.tscn',
        sourceNodePath: 'Emitter',
        signalName: 'tree_entered',
        targetNodePath: 'Taker',
        methodName: 'set_meta',
        binds: ['key'],
      });
      assert.equal(
        get(boundShort, 'misfit'),
        `tree_entered passes no arguments and the connection binds 1, so set_meta is called with 1 argument, and needs 2${fails} Connect it with binds holding 2 values, passed after the signal's own.`,
        JSON.stringify(boundShort),
      );
      const boundWrong = await written('scene_signal', {
        op: 'connect',
        scenePath: 'wires.tscn',
        sourceNodePath: 'Emitter',
        signalName: 'tree_entered',
        targetNodePath: 'Taker',
        methodName: 'take_node',
        binds: [1],
      });
      assert.equal(
        get(boundWrong, 'misfit'),
        `the connection binds argument 1 as int, and take_node takes it as node: Node2D${fails}`,
        JSON.stringify(boundWrong),
      );
      const unwritten = await wire('died', 'not_yet_written');
      assert.deepEqual(
        [get(unwritten, 'methodFound'), get(unwritten, 'argumentsFit'), get(unwritten, 'misfit')],
        [false, undefined, undefined],
        `a method not there is not judged: ${JSON.stringify(unwritten)}`,
      );
      const wires = parseTextContent(await call('scene_signal', { op: 'list', scenePath: 'wires.tscn' }));
      const listedFit = Object.fromEntries(
        asArray(get(wires, 'connections')).map((one) => [
          `${text(get(one, 'signalName'))} ${text(get(one, 'methodName'))}`,
          [get(one, 'methodFound'), get(one, 'misfit') ?? 'fits'],
        ]),
      );
      assert.deepEqual(
        [
          listedFit['visibility_changed take'],
          listedFit['child_entered_tree queue_free'],
          listedFit['child_entered_tree take'],
          listedFit['died not_yet_written'],
        ],
        [
          [true, 'fits'],
          [true, 'fits'],
          [true, `child_entered_tree passes argument 1 as Node, and take takes it as amount: int${fails}`],
          [false, 'fits'],
        ],
        `a list judges a bound and an unbound argument as the call meets them: ${JSON.stringify(wires)}`,
      );
      const carried = Object.fromEntries(
        asArray(get(wires, 'connections')).map((one) => [
          `${text(get(one, 'signalName'))} ${text(get(one, 'methodName'))}`,
          [get(one, 'binds'), get(one, 'unbinds')],
        ]),
      );
      assert.deepEqual(
        [carried['visibility_changed take'], carried['child_entered_tree queue_free'], carried['died take']],
        [
          [[5], undefined],
          [undefined, 1],
          [undefined, undefined],
        ],
        `and says what each binds and unbinds: ${JSON.stringify(wires)}`,
      );
    },
  );
}

export async function testAReconnectKeepsBindsAndFlagsWithNoEditor(): Promise<void> {
  await withASceneProject(
    'reconnect',
    { 'wired.gd': wiredScript, 'wires.tscn': wiresScene },
    async ({ call, written, fileOf, project }) => {
      const fails = ', so every emission fails to call it.';
      const lineOf = (signalName: string, methodName: string): string =>
        fileOf('wires.tscn')
          .split('\n')
          .find((line) =>
            line.startsWith(
              `[connection signal="${signalName}" from="Emitter" to="Taker" method="${methodName}"`,
            ),
          ) ?? '';
      const rewire = async (
        signalName: string,
        methodName: string,
        more: Record<string, unknown>,
      ): Promise<unknown> =>
        await written('scene_signal', {
          op: 'connect',
          scenePath: 'wires.tscn',
          sourceNodePath: 'Emitter',
          signalName,
          targetNodePath: 'Taker',
          methodName,
          ...more,
        });
      const rewired = await rewire('visibility_changed', 'take', { flags: 4 });
      assert.deepEqual(
        [
          get(rewired, 'alreadyConnected'),
          get(rewired, 'flagsBefore'),
          get(rewired, 'binds'),
          get(rewired, 'bindsBefore'),
          get(rewired, 'argumentsFit'),
        ],
        [true, ['persist'], [5], undefined, true],
        `a reconnect keeps the binds: ${JSON.stringify(rewired)}`,
      );
      assert.equal(
        lineOf('visibility_changed', 'take'),
        '[connection signal="visibility_changed" from="Emitter" to="Taker" method="take" flags=6 binds= [5]]',
      );
      const bare = await rewire('visibility_changed', 'take', { binds: [] });
      assert.deepEqual(
        [get(bare, 'binds'), get(bare, 'bindsBefore'), get(bare, 'argumentsFit'), get(bare, 'flagNames')],
        [undefined, [5], false, ['persist', 'one_shot']],
        `binds [] takes them off, the method then misses its argument, and the flags stay: ${JSON.stringify(bare)}`,
      );
      assert.equal(get(bare, 'flagsBefore'), undefined, JSON.stringify(bare));
      assert.equal(
        lineOf('visibility_changed', 'take'),
        '[connection signal="visibility_changed" from="Emitter" to="Taker" method="take" flags=6]',
      );
      const placed = await rewire('visibility_changed', 'take', { binds: [{ _type: 'int', value: '7' }] });
      assert.deepEqual(
        [get(placed, 'binds'), get(placed, 'bindsBefore'), get(placed, 'argumentsFit')],
        [[7], [], true],
        `binds are read as a read answers them: ${JSON.stringify(placed)}`,
      );
      assert.equal(
        lineOf('visibility_changed', 'take'),
        '[connection signal="visibility_changed" from="Emitter" to="Taker" method="take" flags=6 binds= [7]]',
      );
      const unbound = await rewire('child_entered_tree', 'queue_free', { unbinds: 0 });
      assert.deepEqual(
        [get(unbound, 'unbinds'), get(unbound, 'unbindsBefore'), get(unbound, 'misfit')],
        [
          undefined,
          1,
          `child_entered_tree passes 1 argument, and queue_free takes none${fails} Connect it with unbinds 1 to leave out the last argument the signal passes.`,
        ],
        JSON.stringify(unbound),
      );
      const rebound = await rewire('child_entered_tree', 'queue_free', { unbinds: 1, binds: [3] });
      assert.deepEqual(
        [
          get(rebound, 'unbinds'),
          get(rebound, 'binds'),
          get(rebound, 'unbindsBefore'),
          get(rebound, 'misfit'),
        ],
        [
          1,
          [3],
          0,
          `child_entered_tree passes 1 argument and the connection unbinds 1 and binds 1, so queue_free is called with 1 argument, and takes none${fails}`,
        ],
        JSON.stringify(rebound),
      );
      assert.equal(
        lineOf('child_entered_tree', 'queue_free'),
        '[connection signal="child_entered_tree" from="Emitter" to="Taker" method="queue_free" unbinds=1 binds= [3]]',
      );
      // JSON cannot tell 2 from 2.0, so a number takes the type its parameter declares.
      const scaled = await rewire('visibility_changed', 'scale_by', { binds: [2] });
      assert.deepEqual(
        [get(scaled, 'binds'), get(scaled, 'argumentsFit')],
        [[{ _type: 'float', value: 2 }], true],
        JSON.stringify(scaled),
      );
      assert.equal(
        lineOf('visibility_changed', 'scale_by'),
        '[connection signal="visibility_changed" from="Emitter" to="Taker" method="scale_by" binds= [2.0]]',
      );
      const untyped = await rewire('renamed', 'keep', { binds: [{ _type: 'float', value: 2 }, 3] });
      assert.deepEqual(
        [get(untyped, 'binds'), get(untyped, 'argumentsFit')],
        [[{ _type: 'float', value: 2 }, 3], true],
        JSON.stringify(untyped),
      );
      assert.equal(
        lineOf('renamed', 'keep'),
        '[connection signal="renamed" from="Emitter" to="Taker" method="keep" binds= [2.0, 3]]',
      );
      const dropped = await rewire('child_entered_tree', 'scale_by', { unbinds: 1, binds: [2] });
      assert.equal(get(dropped, 'argumentsFit'), true, JSON.stringify(dropped));
      assert.equal(
        lineOf('child_entered_tree', 'scale_by'),
        '[connection signal="child_entered_tree" from="Emitter" to="Taker" method="scale_by" unbinds=1 binds= [2.0]]',
      );
      await rewire('tree_exited', 'scale_by', { flags: 16, binds: [2] });
      assert.equal(
        lineOf('tree_exited', 'scale_by'),
        '[connection signal="tree_exited" from="Emitter" to="Taker" method="scale_by" flags=18 binds= [2]]',
      );
      // The engine puts the source after what unbinds leaves.
      const sourced = await rewire('child_entered_tree', 'take_node', { flags: 16, unbinds: 1 });
      assert.deepEqual(
        [get(sourced, 'argumentsFit'), get(sourced, 'misfit')],
        [true, undefined],
        JSON.stringify(sourced),
      );
      const overfull = await rewire('visibility_changed', 'take_node', { flags: 16, binds: [3] });
      assert.equal(
        get(overfull, 'misfit'),
        `visibility_changed passes no arguments and the connection appends its source and binds 1, so take_node is called with 2 arguments, and takes at most 1${fails} Give take_node 1 more parameter.`,
        JSON.stringify(overfull),
      );
      const sourceWrong = await rewire('ready', 'take', { flags: 16 });
      assert.equal(
        get(sourceWrong, 'misfit'),
        `the connection appends its source, argument 1, as Node2D, and take takes it as amount: int${fails}`,
        JSON.stringify(sourceWrong),
      );
      await rewire('died', 'take', { binds: [1e20] });
      assert.equal(
        lineOf('died', 'take'),
        '[connection signal="died" from="Emitter" to="Taker" method="take" binds= [1e+20]]',
      );
      const wiresBefore = fileOf('wires.tscn');
      for (const [more, refusal] of [
        [
          { flags: 64 },
          /^flags 64 holds bits no flag a scene connects with has: they are deferred 1, persist 2, one_shot 4, reference_counted 8, append_source_object 16, added together\./,
        ],
        [{ flags: 32 }, /^flags 32 holds bits no flag a scene connects with has/],
        [{ binds: 'x' }, /^scene_signal takes binds as array, not a string\.$/],
        [{ unbinds: 1.5 }, /^scene_signal takes unbinds as /],
        [{ unbinds: -1 }, /^scene_signal takes unbinds of 0 or more, not -1\.$/],
      ] as const) {
        const said =
          textOf(
            await call('scene_signal', {
              op: 'connect',
              scenePath: 'wires.tscn',
              sourceNodePath: 'Emitter',
              signalName: 'died',
              targetNodePath: 'Taker',
              methodName: 'take',
              ...more,
            }),
          ) ?? '';
        assert.match(said, refusal, `${JSON.stringify(more)}: ${said}`);
      }
      assert.equal(fileOf('wires.tscn'), wiresBefore, 'and nothing is written for any of them');
      const kept = await rewire('child_entered_tree', 'queue_free', { flags: 1 });
      assert.deepEqual(
        [get(kept, 'unbinds'), get(kept, 'binds'), get(kept, 'unbindsBefore'), get(kept, 'bindsBefore')],
        [1, [3], undefined, undefined],
        JSON.stringify(kept),
      );
      const cut = await written('scene_signal', {
        op: 'disconnect',
        scenePath: 'wires.tscn',
        sourceNodePath: 'Emitter',
        signalName: 'child_entered_tree',
        targetNodePath: 'Taker',
        methodName: 'queue_free',
      });
      assert.deepEqual(
        [get(cut, 'removed'), get(cut, 'binds'), get(cut, 'unbinds')],
        [true, [3], 1],
        `a disconnect says what went: ${JSON.stringify(cut)}`,
      );
      assert.equal(lineOf('child_entered_tree', 'queue_free'), '', fileOf('wires.tscn'));
      assert.notEqual(
        lineOf('visibility_changed', 'take'),
        '',
        `and nothing else went: ${fileOf('wires.tscn')}`,
      );
      writeFileSync(
        join(project, 'odd.tscn'),
        '[gd_scene format=3]\n\n[node name="Odd" type="Node2D"]\n\n' +
          '[connection signal="visibility_changed" from="." to="." method="queue_free" flags=1026]\n',
      );
      const odd = asArray(
        get(
          parseTextContent(await call('scene_signal', { op: 'list', scenePath: 'odd.tscn' })),
          'connections',
        ),
      );
      assert.deepEqual(
        odd.map((one) => get(one, 'flagNames')),
        [['persist', '1024']],
        JSON.stringify(odd),
      );
      writeFileSync(
        join(project, 'nest.tscn'),
        '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://wires.tscn" id="1_wires"]\n\n' +
          '[node name="Nest" type="Node2D"]\n\n[node name="Wires" parent="." instance=ExtResource("1_wires")]\n',
      );
      const nested = asArray(
        get(
          parseTextContent(await call('scene_signal', { op: 'list', scenePath: 'nest.tscn' })),
          'connections',
        ),
      ).find((one) => get(one, 'methodName') === 'take' && get(one, 'signalName') === 'visibility_changed');
      assert.deepEqual(
        [get(nested, 'flagNames'), get(nested, 'editable'), get(nested, 'binds')],
        [['persist', 'one_shot', 'inherited'], false, [7]],
        JSON.stringify(nested),
      );
    },
  );
}

export async function testAConnectionMadeByAnInstancedSceneIsNotEditableWhereItIsInstanced(): Promise<void> {
  await withASceneProject('instanced connection', {}, async ({ call, fileOf, project }) => {
    writeFileSync(
      join(project, 'ring.tscn'),
      '[gd_scene format=3]\n\n[node name="Ring" type="Node2D"]\n\n' +
        '[connection signal="visibility_changed" from="." to="." method="queue_free"]\n',
    );
    writeFileSync(
      join(project, 'rings.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://ring.tscn" id="1_ring"]\n\n' +
        '[node name="Rings" type="Node2D"]\n\n[node name="Ring" parent="." instance=ExtResource("1_ring")]\n\n' +
        '[connection signal="visibility_changed" from="Ring" to="." method="hide"]\n',
    );
    writeFileSync(
      join(project, 'big_ring.tscn'),
      '[gd_scene format=3]\n\n[ext_resource type="PackedScene" path="res://ring.tscn" id="1_ring"]\n\n' +
        '[node name="BigRing" instance=ExtResource("1_ring")]\n',
    );
    const ringed = (listed: Parameters<typeof parseTextContent>[0]): unknown[] =>
      asArray(get(parseTextContent(listed), 'connections')).map((one) => [
        get(one, 'sourceNodePath'),
        get(one, 'methodName'),
        get(one, 'editable'),
        get(one, 'madeIn'),
      ]);
    assert.deepEqual(ringed(await call('scene_signal', { op: 'list', scenePath: 'rings.tscn' })), [
      ['Ring', 'queue_free', false, 'res://ring.tscn'],
      ['Ring', 'hide', true, undefined],
    ]);
    assert.deepEqual(ringed(await call('scene_signal', { op: 'list', scenePath: 'big_ring.tscn' })), [
      ['.', 'queue_free', false, 'res://ring.tscn'],
    ]);
    const ringBefore = fileOf('ring.tscn');
    assert.equal(
      textOf(
        await call('scene_signal', {
          op: 'disconnect',
          scenePath: 'rings.tscn',
          sourceNodePath: 'Ring',
          signalName: 'visibility_changed',
          targetNodePath: 'Ring',
          methodName: 'queue_free',
        }),
      ),
      'The connection from Ring.visibility_changed to Ring.queue_free is made by res://ring.tscn, and this scene saves nothing about it: disconnect it there, which changes every scene using it.',
    );
    assert.equal(fileOf('ring.tscn'), ringBefore, 'and the scene that makes it is left alone');
  });
}

// The engine makes a binding connection only to a method its target has, so a save drops one a file holds.
export async function testAWriteKeepsConnectionsTheEngineCannotMakeWithNoEditor(): Promise<void> {
  await withASceneProject(
    'write keeps unmakeable connections',
    {
      'wired.gd': wiredScript,
      'wires.tscn': wiresScene,
      // The engine refuses to make a connection to a method the root lacks as the scene loads.
      'quits.tscn':
        '[gd_scene format=3]\n\n[node name="Menu" type="Control"]\n\n[node name="Quit" type="Button" parent="."]\n\n' +
        '[connection signal="pressed" from="Quit" to="." method="_on_quit" binds= [3]]\n' +
        '[connection signal="toggled" from="Quit" to="." method="_on_toggle" unbinds=1]\n' +
        '[connection signal="pressed" from="Quit" to="." method="queue_free"]\n',
    },
    async ({ call, written, fileOf }) => {
      assert.equal(
        textOf(
          await call('scene_signal', {
            op: 'connect',
            scenePath: 'wires.tscn',
            sourceNodePath: 'Emitter',
            signalName: 'died',
            targetNodePath: 'Taker',
            methodName: 'not_there',
            binds: [1],
          }),
        ),
        "Taker has no method not_there, and the engine connects a signal that binds or unbinds arguments only to a method its target has, so the scene would load without the connection. Add the method to the target's script first, or connect without binds and unbinds.",
      );
      const connectionsOf = (file: string): string[] =>
        fileOf(file)
          .split('\n')
          .filter((line) => line.startsWith('[connection'))
          .toSorted();
      const unmadeBefore = connectionsOf('quits.tscn');
      const relabelled = await written('scene_node', {
        op: 'set',
        scenePath: 'quits.tscn',
        nodePath: 'Quit',
        properties: { text: 'Quit' },
      });
      assert.equal(
        get(relabelled, 'unmadeConnections'),
        "res://quits.tscn holds connections the engine cannot make as it loads the scene, Quit.pressed to Menu._on_quit with binds [3]; Quit.toggled to Menu._on_toggle with unbinds 1, since Menu has no method _on_quit, Menu has no method _on_toggle. This write kept them as the file held them, and they do nothing until the method exists. The engine connects a signal that binds or unbinds arguments only to a method its target has: add the method to the target's script, or scene_signal disconnect takes the connection out.",
        JSON.stringify(relabelled),
      );
      assert.deepEqual(connectionsOf('quits.tscn'), unmadeBefore, fileOf('quits.tscn'));
      assert.match(fileOf('quits.tscn'), /text = "Quit"/, 'and the set was written');
      await written('scene_node', {
        op: 'set',
        scenePath: 'quits.tscn',
        nodePath: 'Quit',
        properties: { name: 'Exit' },
      });
      assert.deepEqual(
        connectionsOf('quits.tscn'),
        [
          '[connection signal="pressed" from="Exit" to="." method="_on_quit" binds= [3]]',
          '[connection signal="pressed" from="Exit" to="." method="queue_free"]',
          '[connection signal="toggled" from="Exit" to="." method="_on_toggle" unbinds=1]',
        ],
        fileOf('quits.tscn'),
      );
      const taken = await written('scene_signal', {
        op: 'disconnect',
        scenePath: 'quits.tscn',
        sourceNodePath: 'Exit',
        signalName: 'pressed',
        targetNodePath: '.',
        methodName: '_on_quit',
      });
      assert.deepEqual([get(taken, 'removed'), get(taken, 'binds')], [true, [3]], JSON.stringify(taken));
      const replaced = await written('scene_signal', {
        op: 'connect',
        scenePath: 'quits.tscn',
        sourceNodePath: 'Exit',
        signalName: 'toggled',
        targetNodePath: '.',
        methodName: '_on_toggle',
        unbinds: 0,
      });
      assert.deepEqual(
        [get(replaced, 'methodFound'), get(replaced, 'unmadeConnections')],
        [false, undefined],
        JSON.stringify(replaced),
      );
      assert.deepEqual(
        connectionsOf('quits.tscn'),
        [
          '[connection signal="pressed" from="Exit" to="." method="queue_free"]',
          '[connection signal="toggled" from="Exit" to="." method="_on_toggle"]',
        ],
        fileOf('quits.tscn'),
      );
    },
  );
}
