extends RefCounted

const GdhAnimationTracks = preload("animation_tracks.gd")
const GdhRead = preload("reading.gd")
const GdhValues = preload("runtime_values.gd")
const STRETCH_SECONDS: float = 0.3
const LISTED: int = 50

var _host: Node


func _init(host: Node, _values: GdhValues) -> void:
	_host = host


func get_animation(params: Dictionary) -> Dictionary:
	var path: String = str(params.get("path", ""))
	var reached: Dictionary = GdhValues.node_at(_host.get_tree().root, path)
	if reached.has("message"):
		return reached
	var node: Node = reached["node"]
	var mixer: AnimationMixer = node as AnimationMixer
	if mixer == null:
		return { "type": "error", "message": _no_mixer(path, node) }
	var names: PackedStringArray = _read_animations(mixer)
	var missing: Array[Dictionary] = []
	var targets: Dictionary[String, Array] = {}
	var skeletons: Array[Node] = []
	for called: String in names:
		_read_tracks(mixer, called, missing, targets, skeletons)
	var before: Dictionary[String, Variant] = _sample(targets)
	var from: Dictionary = _playing(mixer)
	var frames: int = Engine.get_process_frames()
	await _host.get_tree().create_timer(STRETCH_SECONDS, true, false, true).timeout
	if not is_instance_valid(mixer):
		return { "type": "error", "message": "%s was freed while it was watched." % path }
	var moved: PackedStringArray = []
	var still: PackedStringArray = []
	var after: Dictionary[String, Variant] = _sample(targets)
	for target: String in before:
		var same: bool = after.has(target) and before[target] == after[target]
		var _listed: bool = (still if same else moved).append(target)
	var answer: Dictionary = {
		"type": "animation",
		"path": str(mixer.get_path()),
		"class": mixer.get_class(),
		"stopped_by": _stops(mixer),
		"at_start": from,
		"at_end": _playing(mixer),
		"seconds_watched": STRETCH_SECONDS,
		"frames_watched": Engine.get_process_frames() - frames,
		"animations_read": Array(names.slice(0, LISTED)),
		"missing_tracks": missing.slice(0, LISTED),
		"moved": Array(moved.slice(0, LISTED)),
		"not_moved": Array(still.slice(0, LISTED)),
		"mesh_mismatches": _mismatches(mixer, skeletons).slice(0, LISTED),
	}
	if moved.size() > LISTED or still.size() > LISTED or missing.size() > LISTED:
		answer["note"] = "Each list stops at %d entries." % LISTED
	return answer


func _no_mixer(path: String, node: Node) -> String:
	var found: PackedStringArray = []
	for kind: String in ["AnimationPlayer", "AnimationTree"]:
		for other: Node in _host.get_tree().root.find_children("*", kind, true, false):
			var _listed: bool = found.append(str(other.get_path()))
	return (
		"%s is a %s, not an AnimationPlayer or an AnimationTree. The game holds: %s."
		% [path, node.get_class(), ", ".join(found) if not found.is_empty() else "none"]
	)


# A player with an animation assigned is read for that one, and everything else for all it holds.
func _read_animations(mixer: AnimationMixer) -> PackedStringArray:
	var player: AnimationPlayer = mixer as AnimationPlayer
	if player != null and player.has_animation(player.assigned_animation):
		return PackedStringArray([str(player.assigned_animation)])
	return mixer.get_animation_list()


func _playing(mixer: AnimationMixer) -> Dictionary:
	var player: AnimationPlayer = mixer as AnimationPlayer
	if player != null:
		var assigned: String = str(player.assigned_animation)
		var held: bool = player.has_animation(player.assigned_animation)
		return {
			"playing": player.is_playing(),
			"animation": assigned,
			"position": player.current_animation_position if held else 0.0,
			"length": player.get_animation(assigned).length if held else 0.0,
			"speed": player.get_playing_speed(),
		}
	var tree: AnimationTree = mixer as AnimationTree
	var states: Array[Dictionary] = []
	for property: Dictionary in tree.get_property_list():
		var named: String = str(property["name"])
		if not named.begins_with("parameters/") or not named.ends_with("playback"):
			continue
		var held: Variant = tree.get(named)
		if held is AnimationNodeStateMachinePlayback:
			var playback: AnimationNodeStateMachinePlayback = held
			states.append(
				{
					"parameter": named,
					"playing": playback.is_playing(),
					"state": str(playback.get_current_node()),
					"position": playback.get_current_play_position(),
					"length": playback.get_current_length(),
				}
			)
	var root: String = "" if tree.tree_root == null else tree.tree_root.get_class()
	return { "tree_root": root, "state_machines": states }


func _stops(mixer: AnimationMixer) -> Array[String]:
	var found: Array[String] = []
	if not mixer.active:
		found.append("inactive: active is false")
	if not mixer.can_process():
		var paused: bool = mixer.get_tree().paused
		found.append(
			"does not process: %s" % ("the tree is paused" if paused else "its process_mode")
		)
	if is_zero_approx(Engine.time_scale):
		found.append("speed zero: Engine.time_scale is 0")
	var player: AnimationPlayer = mixer as AnimationPlayer
	if player != null:
		found.append_array(_player_stops(player))
	else:
		found.append_array(_tree_stops(mixer as AnimationTree))
	return found


func _player_stops(player: AnimationPlayer) -> Array[String]:
	var found: Array[String] = []
	if is_zero_approx(player.speed_scale):
		found.append("speed zero: speed_scale is 0")
	elif player.is_playing() and is_zero_approx(player.get_playing_speed()):
		found.append("speed zero: it was played at speed 0")
	if player.is_playing():
		return found
	if not player.has_animation(player.assigned_animation):
		found.append("stopped: no animation is assigned")
		return found
	var at: float = player.current_animation_position
	if is_zero_approx(at):
		found.append("stopped: not playing, at the start")
	elif at >= player.get_animation(player.assigned_animation).length:
		found.append("stopped: not playing, at the end")
	else:
		found.append("paused: not playing, part way through")
	return found


func _tree_stops(tree: AnimationTree) -> Array[String]:
	var found: Array[String] = []
	if tree.tree_root == null:
		found.append("stopped: it has no tree_root")
	for property: Dictionary in tree.get_property_list():
		var named: String = str(property["name"])
		if not named.begins_with("parameters/"):
			continue
		var held: Variant = tree.get(named)
		if named.ends_with("/scale") and held is float and is_zero_approx(GdhRead.as_float(held)):
			found.append("speed zero: %s is 0" % named)
		if held is AnimationNodeStateMachinePlayback:
			var playback: AnimationNodeStateMachinePlayback = held
			if not playback.is_playing():
				found.append("stopped: %s is not playing" % named)
	return found


# Adds the broken tracks to missing, and to targets what each sound one writes.
func _read_tracks(
	mixer: AnimationMixer,
	called: String,
	missing: Array[Dictionary],
	targets: Dictionary[String, Array],
	skeletons: Array[Node]
) -> void:
	var top: Node = _host.get_tree().root
	var from: Array = [str(top.get_path_to(mixer)), str(mixer.root_node)]
	var base: Node = mixer.get_node_or_null(mixer.root_node)
	var anim: Animation = mixer.get_animation(called)
	var found: Callable = func(at: String) -> Array:
		var node: Node = top.get_node_or_null(at)
		return [] if node == null else [node, node.get_script()]
	for track: int in anim.get_track_count():
		var lost: String = GdhAnimationTracks.missing(anim, track, from, found)
		if not lost.is_empty():
			missing.append({ "animation": called, "track": track, "missing": lost })
		elif base != null:
			_target(base, anim, track, targets, skeletons)


func _target(
	base: Node,
	anim: Animation,
	track: int,
	targets: Dictionary[String, Array],
	skeletons: Array[Node]
) -> void:
	var path: NodePath = anim.track_get_path(track)
	var named: String = str(path.get_concatenated_names())
	var node: Node = base.get_node_or_null(named)
	var kind: int = anim.track_get_type(track)
	if node == null or kind in [Animation.TYPE_METHOD, Animation.TYPE_AUDIO]:
		return
	if kind == Animation.TYPE_ANIMATION:
		return
	var sub: String = str(path.get_concatenated_subnames())
	var at: String = str(node.get_path())
	var driven: Node = _skeleton_of(node)
	if driven != null and not skeletons.has(driven):
		skeletons.append(driven)
	if node is Skeleton3D and not sub.is_empty():
		targets["%s bone %s" % [at, sub]] = [node, "bone", sub]
	elif kind == Animation.TYPE_BLEND_SHAPE:
		targets["%s blend shape %s" % [at, sub]] = [node, "blend", sub]
	elif kind in [Animation.TYPE_VALUE, Animation.TYPE_BEZIER]:
		targets["%s:%s" % [at, sub]] = [node, "value", NodePath(sub)]
	else:
		targets[at] = [node, "value", NodePath("transform")]


static func _skeleton_of(node: Node) -> Node:
	if node is Skeleton3D or node is Skeleton2D:
		return node
	if node is Bone2D:
		var above: Node = node.get_parent()
		while above is Bone2D:
			above = above.get_parent()
		return above as Skeleton2D
	return null


static func _sample(targets: Dictionary[String, Array]) -> Dictionary[String, Variant]:
	var held: Dictionary[String, Variant] = {}
	for target: String in targets:
		var entry: Array = targets[target]
		if not is_instance_valid(entry[0]):
			continue
		var node: Node = entry[0]
		if entry[1] == "bone":
			var skeleton: Skeleton3D = node
			held[target] = skeleton.get_bone_pose(skeleton.find_bone(str(entry[2])))
		elif entry[1] == "blend":
			var mesh: MeshInstance3D = node
			held[target] = mesh.get_blend_shape_value(mesh.find_blend_shape_by_name(str(entry[2])))
		else:
			var property: NodePath = entry[2]
			var value: Variant = node.get_indexed(property)
			if value is Array or value is Dictionary:
				value = str(value)
			held[target] = value
	return held


# Every mesh under the mixer's root and under each driven skeleton's parent.
func _mismatches(mixer: AnimationMixer, skeletons: Array[Node]) -> Array[Dictionary]:
	var tops: Array[Node] = []
	var base: Node = mixer.get_node_or_null(mixer.root_node)
	if base != null:
		tops.append(base)
	for skeleton: Node in skeletons:
		tops.append(skeleton.get_parent())
	var meshes: Array[Node] = []
	for top: Node in tops:
		for kind: String in ["MeshInstance3D", "Polygon2D"]:
			for mesh: Node in top.find_children("*", kind, true, false):
				if not meshes.has(mesh):
					meshes.append(mesh)
	var found: Array[Dictionary] = []
	for mesh: Node in meshes:
		var said: Array[String] = []
		if mesh is MeshInstance3D:
			said = _mesh_faults(mesh as MeshInstance3D, skeletons)
		else:
			said = _polygon_faults(mesh as Polygon2D, skeletons)
		for fault: String in said:
			found.append({ "node": str(mesh.get_path()), "seen": fault })
	return found


func _mesh_faults(mesh: MeshInstance3D, skeletons: Array[Node]) -> Array[String]:
	var found: Array[String] = []
	if mesh.skin == null and not _is_weighted(mesh.mesh):
		return found
	var skeleton: Skeleton3D = mesh.get_node_or_null(mesh.skeleton) as Skeleton3D
	if skeleton == null:
		found.append("its skeleton path '%s' reaches no Skeleton3D" % mesh.skeleton)
		return found
	var other: String = _not_driven(skeleton, skeletons, "Skeleton3D")
	if not other.is_empty():
		found.append(other)
	if mesh.skin != null:
		var unknown: PackedStringArray = []
		for bind: int in mesh.skin.get_bind_count():
			var bone: String = str(mesh.skin.get_bind_name(bind))
			var index: int = mesh.skin.get_bind_bone(bind)
			if not bone.is_empty() and skeleton.find_bone(bone) < 0:
				var _named: bool = unknown.append(bone)
			elif bone.is_empty() and (index < 0 or index >= skeleton.get_bone_count()):
				var _numbered: bool = unknown.append("number %d" % index)
		if not unknown.is_empty():
			found.append(
				"its skin binds bones %s does not have: %s" % [skeleton.name, ", ".join(unknown)]
			)
	return found


static func _is_weighted(mesh: Mesh) -> bool:
	var arrays: ArrayMesh = mesh as ArrayMesh
	if arrays == null:
		return false
	for surface: int in arrays.get_surface_count():
		if arrays.surface_get_format(surface) & Mesh.ARRAY_FORMAT_BONES:
			return true
	return false


func _polygon_faults(polygon: Polygon2D, skeletons: Array[Node]) -> Array[String]:
	var found: Array[String] = []
	if polygon.get_bone_count() == 0:
		return found
	var skeleton: Skeleton2D = polygon.get_node_or_null(polygon.skeleton) as Skeleton2D
	if skeleton == null:
		found.append("its skeleton path '%s' reaches no Skeleton2D" % polygon.skeleton)
		return found
	var other: String = _not_driven(skeleton, skeletons, "Skeleton2D")
	if not other.is_empty():
		found.append(other)
	var unknown: PackedStringArray = []
	for bone: int in polygon.get_bone_count():
		var path: NodePath = polygon.get_bone_path(bone)
		if not skeleton.get_node_or_null(path) is Bone2D:
			var _named: bool = unknown.append(str(path))
	if not unknown.is_empty():
		found.append(
			"it weighs bones %s does not have: %s" % [skeleton.name, ", ".join(unknown)]
		)
	return found


static func _not_driven(skeleton: Node, skeletons: Array[Node], kind: String) -> String:
	var driven: PackedStringArray = []
	for other: Node in skeletons:
		if other.is_class(kind):
			var _listed: bool = driven.append(str(other.get_path()))
	if driven.is_empty() or skeletons.has(skeleton):
		return ""
	return "it follows %s, while the tracks drive %s" % [skeleton.get_path(), ", ".join(driven)]
