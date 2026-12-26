import assert from 'node:assert/strict';
import { get } from '../support/json.js';
import { PROBE_SCENE_HEAD, withAHeadlessProbeGame } from '../support/regression/probe-game.js';

export async function testAQueryObjectIsBuiltFromItsProperties(): Promise<void> {
  await withAHeadlessProbeGame(
    'query-object',
    '[gd_scene load_steps=2 format=3]\n\n[sub_resource type="RectangleShape2D" id="box"]\nsize = Vector2(32, 32)\n\n' +
      '[node name="Main" type="Node2D"]\n\n' +
      '[node name="Wall" type="StaticBody2D" parent="."]\nposition = Vector2(100, 100)\n\n' +
      '[node name="Shape" type="CollisionShape2D" parent="Wall"]\nshape = SubResource("box")\n',
    { 'wide.tres': '[gd_resource type="CircleShape2D" format=3]\n\n[resource]\nradius = 200.0\n' },
    async (call, said) => {
      await call('runtime_wait', { op: 'frames', frames: 3 });
      const asked = (argument: unknown): Record<string, unknown> => ({
        op: 'call',
        nodePath: '/root/Main',
        method: 'get_world_2d():direct_space_state:intersect_point',
        args: [argument],
      });
      const at = (position: unknown): Record<string, unknown> =>
        asked({ _type: 'PhysicsPointQueryParameters2D', position });
      const hit = await call('runtime_invoke', at({ x: 100, y: 100 }));
      const hits = get(hit, 'result');
      assert.ok(Array.isArray(hits) && hits.length === 1, JSON.stringify(hit));
      assert.match(JSON.stringify(hits), /\/root\/Main\/Wall/, JSON.stringify(hit));
      const missed = await call('runtime_invoke', at({ x: 300, y: 300 }));
      assert.deepEqual(get(missed, 'result'), [], JSON.stringify(missed));

      const misnamed = await said(
        'runtime_invoke',
        asked({ _type: 'PhysicsPointQueryParameters2D', place: { x: 1, y: 1 } }),
      );
      assert.match(misnamed, /argument 1: PhysicsPointQueryParameters2D has no property place/, misnamed);
      const unfitting = await said('runtime_invoke', at('left'));
      assert.match(unfitting, /argument 1: PhysicsPointQueryParameters2D\.position holds Vector2/, unfitting);
      const bare = await said('runtime_invoke', asked({ position: { x: 1, y: 1 } }));
      assert.match(bare, /is built from \{"_type": its class, and its properties\}/, bare);
      const node = await said('runtime_invoke', asked({ _type: 'Node2D' }));
      assert.match(
        node,
        /a node is named by its path, such as \/root\/Main\/Player, and the Node2D given has none/,
        node,
      );
      const shape = await said('runtime_invoke', asked({ _type: 'RectangleShape2D', size: { x: 1, y: 1 } }));
      assert.match(
        shape,
        /a resource is named by the res:\/\/ path of its file, and the RectangleShape2D given has none/,
        shape,
      );

      const overlapping = (circle: unknown): Record<string, unknown> => ({
        op: 'call',
        nodePath: '/root/Main',
        method: 'get_world_2d():direct_space_state:intersect_shape',
        args: [{ _type: 'PhysicsShapeQueryParameters2D', shape: circle }],
      });
      const reaching = await call('runtime_invoke', overlapping({ _type: 'CircleShape2D', radius: 200 }));
      assert.match(JSON.stringify(get(reaching, 'result')), /\/root\/Main\/Wall/, JSON.stringify(reaching));
      const short = await call('runtime_invoke', overlapping({ _type: 'CircleShape2D', radius: 50 }));
      assert.deepEqual(get(short, 'result'), [], JSON.stringify(short));
      const filed = await call('runtime_invoke', overlapping({ _type: 'Resource', path: 'res://wide.tres' }));
      assert.match(JSON.stringify(get(filed, 'result')), /\/root\/Main\/Wall/, JSON.stringify(filed));
      const typed = await call(
        'runtime_invoke',
        overlapping({ _type: 'CircleShape2D', path: 'res://wide.tres' }),
      );
      assert.match(JSON.stringify(get(typed, 'result')), /\/root\/Main\/Wall/, JSON.stringify(typed));
      const mistyped = await said(
        'runtime_invoke',
        overlapping({ _type: 'RectangleShape2D', path: 'res://wide.tres' }),
      );
      assert.match(
        mistyped,
        /res:\/\/wide\.tres holds a CircleShape2D, not the RectangleShape2D given/,
        mistyped,
      );
    },
  );
}

export async function testAWaitForWordsCountsHiddenNodesOnlyWhenAsked(): Promise<void> {
  await withAHeadlessProbeGame(
    'wait-hidden',
    PROBE_SCENE_HEAD +
      '[node name="Shown" type="Label" parent="."]\ntext = "Plainly visible"\n\n' +
      '[node name="Tucked" type="Label" parent="."]\nvisible = false\ntext = "Tucked away"\n',
    { 'main.gd': 'extends Control\n' },
    async (call) => {
      const wait = (says: string, extra: Record<string, unknown>): Promise<unknown> =>
        call('runtime_wait', { op: 'until', nodePath: '/root/Main', says, timeoutMs: 1500, ...extra });
      const shown = await wait('Plainly visible', {});
      assert.equal(get(shown, 'met'), true, `words on a shown node are met: ${JSON.stringify(shown)}`);
      const unseen = await wait('Tucked away', {});
      assert.equal(get(unseen, 'met'), false, `a hidden node's words are not met: ${JSON.stringify(unseen)}`);
      assert.match(String(get(unseen, 'unseen_note')), /Tucked away|hidden/u, JSON.stringify(unseen));
      const counted = await wait('Tucked away', { includeHidden: true });
      assert.equal(get(counted, 'met'), true, `with includeHidden they are: ${JSON.stringify(counted)}`);
    },
  );
}

export async function testACallReadsThePropertiesOfWhatItReturned(): Promise<void> {
  await withAHeadlessProbeGame(
    'call-properties',
    PROBE_SCENE_HEAD,
    {
      'main.gd': 'extends Control\n\nfunc make_lamp() -> Object:\n\treturn preload("res://lamp.gd").new()\n',
      'lamp.gd': 'extends RefCounted\n\nvar label: String = "lamp"\nvar weight: int = 3\n',
    },
    async (call) => {
      const make = (extra: Record<string, unknown>): Promise<unknown> =>
        call('runtime_invoke', { op: 'call', nodePath: '/root/Main', method: 'make_lamp', ...extra });
      const bare = await make({});
      assert.equal(get(bare, 'type'), 'method_result', JSON.stringify(bare));
      assert.equal(
        get(bare, 'result_properties'),
        undefined,
        `without properties none are read: ${JSON.stringify(bare)}`,
      );
      const some = await make({ properties: ['weight'] });
      assert.deepEqual(get(some, 'result_properties'), { weight: 3 }, JSON.stringify(some));
      const every = await make({ properties: true });
      assert.deepEqual(
        get(every, 'result_properties'),
        { label: 'lamp', weight: 3 },
        `true reads every variable the script declares: ${JSON.stringify(every)}`,
      );
      const missing = await make({ properties: ['weight', 'colour'] });
      assert.equal(get(missing, 'result_properties', 'weight'), 3, JSON.stringify(missing));
      assert.match(
        JSON.stringify(get(missing, 'result_properties_missing')),
        /colour/u,
        JSON.stringify(missing),
      );
    },
  );
}
