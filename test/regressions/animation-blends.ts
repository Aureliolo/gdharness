import assert from 'node:assert/strict';
import { asArray, get } from '../support/json.js';
import { parseTextContent, textOf } from '../support/json-rpc.js';
import { withAnAnimationProject } from '../support/regression/animation-projects.js';
import { resolveGodotPath } from '../support/regression/scene-projects.js';

function godotFor(name: string): string | null {
  const godotPath = resolveGodotPath();
  if (!godotPath) {
    if (process.env['GDHARNESS_REQUIRE_GODOT']) {
      throw new Error('GDHARNESS_REQUIRE_GODOT is set and GODOT_PATH names no existing file.');
    }
    console.log(`${name} regression skipped (Godot not found)`);
  }
  return godotPath;
}

export async function testABlendTreeAndABlendSpaceAreBuiltAndReadBack(): Promise<void> {
  const godotPath = godotFor('blend tree and blend space');
  if (!godotPath) {
    return;
  }
  await withAnAnimationProject(godotPath, {}, async ({ server, project, call, written }) => {
    const rooted = await server.request(
      'tools/call',
      {
        name: 'scene_node',
        arguments: {
          projectPath: project,
          scenePath: 'moves.tscn',
          nodePath: 'Bare',
          op: 'set',
          properties: { tree_root: { _type: 'AnimationNodeBlendTree' } },
        },
      },
      240_000,
    );
    assert.ok(parseTextContent(rooted) !== null, textOf(rooted) ?? JSON.stringify(rooted));

    const at = { animTreePath: 'Bare' };
    await written({ op: 'add_blend_node', ...at, nodeName: 'Move', nodeType: 'BlendSpace2D' });
    await written({ op: 'add_blend_node', ...at, nodeName: 'Hit', animationName: 'moves/idle' });
    await written({ op: 'add_blend_node', ...at, nodeName: 'Mix', nodeType: 'OneShot' });
    const point = await written({
      op: 'add_blend_point',
      ...at,
      stateMachinePath: 'Move',
      position: { x: 0, y: -200 },
      animationName: 'moves/idle',
    });
    assert.deepEqual(
      [get(point, 'nodeName'), get(point, 'minSpace'), get(point, 'animationFound')],
      ['moves_idle', { x: -1, y: -200 }, false],
      JSON.stringify(point),
    );
    await written({ op: 'connect_blend', ...at, fromNode: 'Move', toNode: 'Mix' });
    const shot = await written({ op: 'connect_blend', ...at, fromNode: 'Hit', toNode: 'Mix', input: 'shot' });
    assert.equal(get(shot, 'input'), 1, JSON.stringify(shot));
    await written({ op: 'connect_blend', ...at, fromNode: 'Mix', toNode: 'output' });

    const again = textOf(await call({ op: 'connect_blend', ...at, fromNode: 'Hit', toNode: 'output' }));
    assert.match(again ?? '', /Hit already feeds Mix, and a node feeds one input\./);

    const tree = parseTextContent(await call({ op: 'read_states', ...at }));
    assert.deepEqual(
      asArray(get(tree, 'connections')).map((link) => [
        get(link, 'fromNode'),
        get(link, 'toNode'),
        get(link, 'inputName'),
      ]),
      [
        ['Mix', 'output', 'output'],
        ['Move', 'Mix', 'in'],
        ['Hit', 'Mix', 'shot'],
      ],
      JSON.stringify(tree),
    );
    const space = parseTextContent(await call({ op: 'read_states', ...at, stateMachinePath: 'Move' }));
    assert.deepEqual(
      asArray(get(space, 'points')).map((held) => [get(held, 'nodeName'), get(held, 'position')]),
      [['moves_idle', { x: 0, y: -200 }]],
      JSON.stringify(space),
    );
  });
}

export async function testBezierAndAudioTracksAreWrittenAndReadBack(): Promise<void> {
  const godotPath = godotFor('bezier and audio tracks');
  if (!godotPath) {
    return;
  }
  const files = {
    'sound.tres': '[gd_resource type="AudioStreamWAV" format=3]\n\n[resource]\n',
    'sounds.tscn':
      '[gd_scene format=3]\n\n[ext_resource type="AnimationLibrary" path="res://library.tres" id="1_library"]\n\n' +
      '[node name="Root" type="Node2D"]\n\n[node name="Voice" type="AudioStreamPlayer" parent="."]\n\n' +
      '[node name="Player" type="AnimationPlayer" parent="."]\nlibraries = {\n&"moves": ExtResource("1_library")\n}\n',
  };
  await withAnAnimationProject(godotPath, files, async ({ call, written }) => {
    const on = { scenePath: 'sounds.tscn', playerNodePath: 'Player', animationName: 'moves/idle' };
    const curve = [{ time: 0, value: 4, inHandle: { x: -0.1, y: 0 }, outHandle: { x: 0.2, y: 8 } }];
    const clip = [{ time: 0.5, stream: 'res://sound.tres', startOffset: 0.1, endOffset: 0 }];
    await written({
      op: 'add_track',
      ...on,
      track: { type: 'bezier', nodePath: '.', property: 'position:x', keyframes: curve },
    });
    await written({ op: 'add_track', ...on, track: { type: 'audio', nodePath: 'Voice', keyframes: clip } });

    const whole = textOf(
      await call({
        op: 'add_track',
        ...on,
        track: {
          type: 'bezier',
          nodePath: '.',
          property: 'position',
          keyframes: [{ time: 0, value: { x: 1, y: 1 } }],
        },
      }),
    );
    assert.match(whole ?? '', /A bezier track keys one number/);

    const read = parseTextContent(await call({ op: 'read', ...on }));
    assert.deepEqual(
      asArray(get(read, 'tracks')).map((track) => [get(track, 'type'), get(track, 'keyframes')]),
      [
        ['bezier', curve],
        ['audio', clip],
      ],
      JSON.stringify(read),
    );
  });
}
