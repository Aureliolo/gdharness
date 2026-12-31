import assert from 'node:assert/strict';
import { asArray, get, text } from '../support/json.js';
import { PROBE_SCENE_HEAD, withAHeadlessProbeGame } from '../support/regression/probe-game.js';

const RIG = `extends Control

func _ready() -> void:
	var skeleton: Skeleton3D = _skeleton("Skeleton")
	var other: Skeleton3D = _skeleton("Other")
	var box: Node3D = Node3D.new()
	box.name = "Box"
	add_child(box)
	_mesh("Fine", skeleton, NodePath("../Skeleton"), "arm")
	_mesh("Lost", skeleton, NodePath("../Nowhere"), "arm")
	_mesh("Elsewhere", other, NodePath("../Other"), "arm")
	_mesh("Wrong", skeleton, NodePath("../Skeleton"), "tail")
	var walk: Animation = Animation.new()
	walk.length = 1.0
	walk.loop_mode = Animation.LOOP_LINEAR
	_key(walk, Animation.TYPE_POSITION_3D, "Skeleton:arm", Vector3.ZERO, Vector3.ONE)
	_key(walk, Animation.TYPE_POSITION_3D, "Skeleton:leg", Vector3.ZERO, Vector3.ONE)
	_key(walk, Animation.TYPE_VALUE, "Box:position", Vector3.ONE, Vector3.ONE)
	_key(walk, Animation.TYPE_VALUE, "Box:wings", 0, 1)
	_key(walk, Animation.TYPE_VALUE, "Ghost:position", 0, 1)
	var library: AnimationLibrary = AnimationLibrary.new()
	var _added: Error = library.add_animation("walk", walk)
	var player: AnimationPlayer = AnimationPlayer.new()
	player.name = "Player"
	add_child(player)
	var _held: Error = player.add_animation_library("", library)
	player.play("walk")
	var machine: AnimationNodeStateMachine = AnimationNodeStateMachine.new()
	var state: AnimationNodeAnimation = AnimationNodeAnimation.new()
	state.animation = "walk"
	machine.add_node("walk", state)
	var tree: AnimationTree = AnimationTree.new()
	tree.name = "Tree"
	tree.active = false
	tree.tree_root = machine
	add_child(tree)
	tree.anim_player = NodePath("../Player")
	_puppet()


func _skeleton(called: String) -> Skeleton3D:
	var skeleton: Skeleton3D = Skeleton3D.new()
	skeleton.name = called
	var _arm: int = skeleton.add_bone("arm")
	add_child(skeleton)
	return skeleton


func _mesh(called: String, _beside: Skeleton3D, path: NodePath, bone: String) -> void:
	var mesh: MeshInstance3D = MeshInstance3D.new()
	mesh.name = called
	mesh.mesh = BoxMesh.new()
	var skin: Skin = Skin.new()
	skin.add_named_bind(bone, Transform3D.IDENTITY)
	mesh.skin = skin
	add_child(mesh)
	mesh.skeleton = path


func _key(anim: Animation, kind: int, path: String, from: Variant, to: Variant) -> void:
	var track: int = anim.add_track(kind)
	anim.track_set_path(track, path)
	var _first: int = anim.track_insert_key(track, 0.0, from)
	var _last: int = anim.track_insert_key(track, 1.0, to)


func _puppet() -> void:
	var rig: Node2D = Node2D.new()
	rig.name = "Puppet"
	add_child(rig)
	var skeleton: Skeleton2D = Skeleton2D.new()
	skeleton.name = "Bones"
	rig.add_child(skeleton)
	var bone: Bone2D = Bone2D.new()
	bone.name = "Hip"
	bone.rest = Transform2D.IDENTITY
	skeleton.add_child(bone)
	var skin: Polygon2D = Polygon2D.new()
	skin.name = "Skin"
	skin.polygon = PackedVector2Array([Vector2.ZERO, Vector2.RIGHT, Vector2.DOWN])
	skin.add_bone("Knee", PackedFloat32Array([1, 1, 1]))
	rig.add_child(skin)
	skin.skeleton = NodePath("../Bones")
	var sway: Animation = Animation.new()
	sway.loop_mode = Animation.LOOP_LINEAR
	_key(sway, Animation.TYPE_VALUE, "Bones/Hip:position", Vector2.ZERO, Vector2(8, 8))
	var library: AnimationLibrary = AnimationLibrary.new()
	var _added: Error = library.add_animation("sway", sway)
	var player: AnimationPlayer = AnimationPlayer.new()
	player.name = "Sway"
	rig.add_child(player)
	var _held: Error = player.add_animation_library("", library)
	player.play("sway")
`;

type Call = (tool: string, args: Record<string, unknown>) => Promise<unknown>;

async function withARig(body: (call: Call) => Promise<void>): Promise<void> {
  await withAHeadlessProbeGame('animation', PROBE_SCENE_HEAD, { 'main.gd': RIG }, body);
}

const looked = (call: Call, nodePath: string): Promise<unknown> =>
  call('runtime_inspect', { op: 'animation', nodePath });

const listed = (answer: unknown, key: string): string[] => asArray(get(answer, key)).map(String);

export async function testAnAnimationCheckNamesWhatStopsIt(): Promise<void> {
  await withARig(async (call) => {
    const playing = await looked(call, '/root/Main/Player');
    assert.deepEqual(listed(playing, 'stopped_by'), [], JSON.stringify(playing));
    assert.equal(get(playing, 'at_end', 'animation'), 'walk', JSON.stringify(playing));
    assert.notEqual(get(playing, 'at_start', 'position'), get(playing, 'at_end', 'position'));
    const tree = await looked(call, '/root/Main/Tree');
    assert.ok(listed(tree, 'stopped_by').includes('inactive: active is false'), JSON.stringify(tree));
    const run = (code: string): Promise<unknown> => call('runtime_invoke', { op: 'run', code });
    const stops = async (): Promise<string[]> =>
      listed(await looked(call, '/root/Main/Player'), 'stopped_by');
    await run("scene.get_node('Player').speed_scale = 0.0");
    assert.deepEqual(await stops(), ['speed zero: speed_scale is 0']);
    await run("scene.get_node('Player').speed_scale = 1.0\nscene.get_node('Player').pause()");
    assert.deepEqual(await stops(), ['paused: not playing, part way through']);
    await run("scene.get_node('Player').stop()");
    assert.deepEqual(await stops(), ['stopped: not playing, at the start']);
    await run("scene.get_node('Player').play('walk')\nget_tree().paused = true");
    assert.deepEqual(await stops(), ['does not process: the tree is paused']);
  });
}

export async function testAnAnimationCheckNamesBrokenAndMovingTargets(): Promise<void> {
  await withARig(async (call) => {
    const answer = await looked(call, '/root/Main/Player');
    assert.deepEqual(
      asArray(get(answer, 'missing_tracks')).map((found) => text(get(found, 'missing'))),
      ['bone leg on Skeleton', 'property wings on Box', 'node Ghost'],
      JSON.stringify(answer),
    );
    assert.deepEqual(listed(answer, 'moved'), ['/root/Main/Skeleton bone arm'], JSON.stringify(answer));
    assert.deepEqual(listed(answer, 'not_moved'), ['/root/Main/Box:position'], JSON.stringify(answer));
    const bones = await looked(call, '/root/Main/Puppet/Sway');
    assert.deepEqual(listed(bones, 'moved'), ['/root/Main/Puppet/Bones/Hip:position'], JSON.stringify(bones));
  });
}

export async function testAnAnimationCheckNamesMeshesAtOddsWithTheSkeleton(): Promise<void> {
  await withARig(async (call) => {
    const faults = async (player: string): Promise<string[]> =>
      asArray(get(await looked(call, player), 'mesh_mismatches'))
        .map((found) => `${text(get(found, 'node'))} ${text(get(found, 'seen'))}`)
        .toSorted();
    assert.deepEqual(await faults('/root/Main/Player'), [
      '/root/Main/Elsewhere it follows /root/Main/Other, while the tracks drive /root/Main/Skeleton',
      "/root/Main/Lost its skeleton path '../Nowhere' reaches no Skeleton3D",
      '/root/Main/Puppet/Skin it weighs bones Bones does not have: Knee',
      '/root/Main/Wrong its skin binds bones Skeleton does not have: tail',
    ]);
    assert.deepEqual(await faults('/root/Main/Puppet/Sway'), [
      '/root/Main/Puppet/Skin it weighs bones Bones does not have: Knee',
    ]);
  });
}
