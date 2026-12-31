extends RefCounted

const GdhSceneFileReads = preload("scene_file_reads.gd")
const GdhSceneLaying = preload("scene_laying.gd")
const GdhPropertyPaths = preload("property_paths.gd")
const GdhRead = preload("reading.gd")
const GdhSerialisation = preload("serialisation.gd")
const LOOP_MODE_NAMES: Dictionary[int, String] = {
	Animation.LOOP_NONE: "none",
	Animation.LOOP_LINEAR: "linear",
	Animation.LOOP_PINGPONG: "pingpong",
}
const UPDATE_MODE_NAMES: Dictionary[int, String] = {
	Animation.UPDATE_CONTINUOUS: "continuous",
	Animation.UPDATE_DISCRETE: "discrete",
	Animation.UPDATE_CAPTURE: "capture",
}
const INTERPOLATION_NAMES: Dictionary[int, String] = {
	Animation.INTERPOLATION_NEAREST: "nearest",
	Animation.INTERPOLATION_LINEAR: "linear",
	Animation.INTERPOLATION_CUBIC: "cubic",
	Animation.INTERPOLATION_LINEAR_ANGLE: "linear_angle",
	Animation.INTERPOLATION_CUBIC_ANGLE: "cubic_angle",
}
const INTERPOLATED_TYPES: Array[int] = [
	Animation.TYPE_VALUE,
	Animation.TYPE_POSITION_3D,
	Animation.TYPE_ROTATION_3D,
	Animation.TYPE_SCALE_3D,
	Animation.TYPE_BLEND_SHAPE,
]
const TRACK_TYPE_NAMES: Dictionary[int, String] = {
	Animation.TYPE_VALUE: "property",
	Animation.TYPE_POSITION_3D: "position_3d",
	Animation.TYPE_ROTATION_3D: "rotation_3d",
	Animation.TYPE_SCALE_3D: "scale_3d",
	Animation.TYPE_BLEND_SHAPE: "blend_shape",
	Animation.TYPE_METHOD: "method",
	Animation.TYPE_BEZIER: "bezier",
	Animation.TYPE_AUDIO: "audio",
	Animation.TYPE_ANIMATION: "animation",
}
const SWITCH_MODE_NAMES: Dictionary[int, String] = {
	AnimationNodeStateMachineTransition.SWITCH_MODE_IMMEDIATE: "immediate",
	AnimationNodeStateMachineTransition.SWITCH_MODE_SYNC: "sync",
	AnimationNodeStateMachineTransition.SWITCH_MODE_AT_END: "at_end",
}
const ADVANCE_MODE_NAMES: Dictionary[int, String] = {
	AnimationNodeStateMachineTransition.ADVANCE_MODE_DISABLED: "disabled",
	AnimationNodeStateMachineTransition.ADVANCE_MODE_ENABLED: "enabled",
	AnimationNodeStateMachineTransition.ADVANCE_MODE_AUTO: "auto",
}


static func scene_animations(
	scene_path: String, player_path: String, animation_name: String
) -> Dictionary:
	var made: Array = _bare(scene_path, player_path, "AnimationPlayer")
	if made[0] == null:
		return made[1]
	var player: AnimationPlayer = made[0]
	var nodes: Dictionary = GdhSceneLaying.laid(scene_path)["nodes"]
	var at: String = str(GdhSceneFileReads.node_in(nodes, player_path)["path"])
	var bare: Dictionary = {}
	var answer: Dictionary = animations(player, animation_name, at, _bare_in.bind(nodes, bare))
	for held: Array in bare.values():
		var node: Object = held[0]
		if node != null:
			node.free()
	player.free()
	return answer


static func _bare_in(path: String, nodes: Dictionary, made: Dictionary) -> Array:
	if made.has(path):
		return made[path]
	var read: Dictionary = GdhSceneFileReads.node_in(nodes, path)
	if read.is_empty():
		return []
	var held: Array = [null, null]
	var type: String = str(read["type"])
	if type != "InstancePlaceholder" and ClassDB.can_instantiate(type):
		var given: Dictionary = read["properties"]
		held = [_given(type, str(read["name"]), given), given.get("script")]
	made[path] = held
	return held


static func scene_states(
	scene_path: String, tree_path: String, state_machine_path: String
) -> Dictionary:
	var made: Array = _bare(scene_path, tree_path, "AnimationTree")
	if made[0] == null:
		return made[1]
	var tree: AnimationTree = made[0]
	var player: AnimationPlayer = null
	var player_path: String = ""
	if not str(tree.anim_player).is_empty():
		player_path = (tree_path + "/" + str(tree.anim_player)).simplify_path()
		if player_path.is_empty():
			player_path = "."
		var found: Array = _bare(scene_path, player_path, "AnimationPlayer")
		player = found[0]
	var reached: Node = null
	if player == null and not player_path.is_empty():
		reached = _bare(scene_path, player_path, "Node")[0]
	var unplayed: String = no_player(str(tree.anim_player), reached)
	if reached != null:
		reached.free()
	var answer: Dictionary = states(tree, state_machine_path, player, player_path, unplayed)
	tree.free()
	if player != null:
		player.free()
	return answer


static func _bare(scene_path: String, node_path: String, kind: String) -> Array:
	var read: Dictionary = GdhSceneFileReads.scene_node_of_kind(scene_path, node_path, kind)
	if not read.get("ok", false):
		return [null, read]
	var given: Dictionary = read["properties"]
	return [_given(str(read["type"]), str(read["name"]), given), null]


static func _given(type: String, called: String, given: Dictionary) -> Node:
	var bare: Node = ClassDB.instantiate(type)
	bare.name = called
	for property: Variant in given:
		if str(property) != "script":
			bare.set(str(property), given[property])
	return bare


# found takes a path from the scene's root and answers [node, script], [] for no node there, or
# [null, null] for one that cannot be judged.
static func animations(
	player: AnimationPlayer, animation_name: String, player_at: String, found: Callable
) -> Dictionary:
	if animation_name.is_empty():
		var listed: Array[Dictionary] = []
		for called: String in player.get_animation_list():
			var listed_one: Animation = player.get_animation(StringName(called))
			var summary: Dictionary = _summary(listed_one)
			summary["animationName"] = called
			summary["tracks"] = listed_one.get_track_count()
			listed.append(summary)
		return { "ok": true, "animations": listed }
	if not player.has_animation(StringName(animation_name)):
		return { "ok": false, "error": no_animation(player, str(player.name), animation_name) }
	var anim: Animation = player.get_animation(StringName(animation_name))
	var answer: Dictionary = _summary(anim)
	answer["ok"] = true
	answer["animationName"] = animation_name
	var tracks: Array[Dictionary] = []
	var values: GdhSerialisation = GdhSerialisation.new()
	for track: int in anim.get_track_count():
		var shaped: Dictionary = _track(anim, track, values)
		var missing: String = _missing(anim, track, [player_at, str(player.root_node)], found)
		if not missing.is_empty():
			shaped["missing"] = missing
		tracks.append(shaped)
	answer["tracks"] = tracks
	return answer


static func _missing(anim: Animation, track: int, from: Array, found: Callable) -> String:
	var path: NodePath = anim.track_get_path(track)
	var named: String = str(path.get_concatenated_names())
	var at: String = _from_scene_root(from + [named])
	if at.is_empty() or path.is_absolute():
		return ""
	var held: Array = found.call(at)
	if held.is_empty():
		return "node " + named
	var node: Node = held[0]
	if node == null or path.get_subname_count() == 0:
		return ""
	var kind: int = anim.track_get_type(track)
	var first: String = str(path.get_subname(0))
	if kind == Animation.TYPE_BLEND_SHAPE:
		var mesh: MeshInstance3D = node as MeshInstance3D
		if mesh != null and mesh.find_blend_shape_by_name(first) >= 0:
			return ""
		return "blend shape %s on %s" % [first, named]
	if kind in [Animation.TYPE_POSITION_3D, Animation.TYPE_ROTATION_3D, Animation.TYPE_SCALE_3D]:
		var skeleton: Skeleton3D = node as Skeleton3D
		if skeleton != null and skeleton.find_bone(first) >= 0:
			return ""
		return "bone %s on %s" % [first, named]
	if kind != Animation.TYPE_VALUE and kind != Animation.TYPE_BEZIER:
		return ""
	var property: String = _missing_property(node, held[1], path)
	return "" if property.is_empty() else "property %s on %s" % [property, named]


# Empty for a path that leaves the scene, which only the running game can follow.
static func _from_scene_root(paths: Array) -> String:
	var walked: PackedStringArray = []
	for path: String in paths:
		if path.begins_with("/"):
			return ""
		for part: String in path.split("/", false):
			if part == "..":
				if walked.is_empty():
					return ""
				walked.remove_at(walked.size() - 1)
			elif part != ".":
				var _added: bool = walked.append(part)
	return "." if walked.is_empty() else "/".join(walked)


static func _missing_property(node: Node, script: Variant, path: NodePath) -> String:
	var holder: Object = node
	var walked: PackedStringArray = []
	for index: int in path.get_subname_count():
		var property: String = str(path.get_subname(index))
		var _walked: bool = walked.append(property)
		var declared: Dictionary = GdhPropertyPaths.declared_on(holder, property)
		var held: Variant = script if holder == node else holder.get_script()
		var attached: Script = null
		if held is Script:
			attached = held
		# A tree lists its parameters only once it runs.
		if holder is AnimationTree and property.begins_with("parameters/"):
			return ""
		if declared.is_empty() and not _script_takes(attached, property):
			return ":".join(walked)
		var value: Variant = holder.get(property)
		if value is Object and value != null:
			holder = value
			continue
		var empty: bool = attached == null and declared.get("type") == TYPE_OBJECT
		if empty and index + 1 < path.get_subname_count():
			return str(path.get_concatenated_subnames())
		return ""
	return ""


static func _script_takes(script: Script, property: String) -> bool:
	if script == null:
		return false
	for method: Dictionary in script.get_script_method_list():
		if str(method.get("name", "")) in ["_get", "_set"]:
			return true
	return script.get_script_property_list().any(
		func(declared: Dictionary) -> bool: return str(declared.get("name", "")) == property
	)


static func no_animation(player: AnimationPlayer, called: String, animation_name: String) -> String:
	var names: PackedStringArray = player.get_animation_list()
	return (
		"%s has no animation %s. It has: %s."
		% [called, animation_name, ", ".join(names) if not names.is_empty() else "none"]
	)


static func _summary(anim: Animation) -> Dictionary:
	return {
		"length": held_seconds(anim.length),
		"loopMode": LOOP_MODE_NAMES.get(anim.loop_mode, str(anim.loop_mode)),
		"step": held_seconds(anim.step),
	}


static func held_seconds(seconds: float) -> float:
	var held: float = PackedFloat32Array([seconds])[0]
	for places: int in range(0, 10):
		var shorter: float = String.num(held, places).to_float()
		if PackedFloat32Array([shorter])[0] == held:
			return shorter
	return held


static func same_time(first: float, second: float) -> bool:
	return PackedFloat32Array([first])[0] == PackedFloat32Array([second])[0]


static func _track(anim: Animation, track: int, values: GdhSerialisation) -> Dictionary:
	var kind: int = anim.track_get_type(track)
	var path: NodePath = anim.track_get_path(track)
	var shaped: Dictionary = {
		"type": TRACK_TYPE_NAMES.get(kind, str(kind)),
		"nodePath": str(path.get_concatenated_names()),
	}
	var property: String = str(path.get_concatenated_subnames())
	if not property.is_empty():
		shaped["property"] = property
	if kind == Animation.TYPE_VALUE:
		var mode: int = anim.value_track_get_update_mode(track)
		shaped["update"] = UPDATE_MODE_NAMES.get(mode, str(mode))
	if kind in INTERPOLATED_TYPES:
		var interpolation: int = anim.track_get_interpolation_type(track)
		shaped["interpolation"] = INTERPOLATION_NAMES.get(interpolation, str(interpolation))
		shaped["loopWrap"] = anim.track_get_interpolation_loop_wrap(track)
	var keyframes: Array[Dictionary] = []
	var methods: Dictionary = {}
	for key: int in anim.track_get_key_count(track):
		var keyframe: Dictionary = { "time": held_seconds(anim.track_get_key_time(track, key)) }
		if kind == Animation.TYPE_METHOD:
			var method: String = str(anim.method_track_get_name(track, key))
			methods[method] = true
			keyframe["method"] = method
			keyframe["args"] = values.serialize_value(anim.method_track_get_params(track, key))
		elif kind == Animation.TYPE_BEZIER:
			keyframe["value"] = held_seconds(anim.bezier_track_get_key_value(track, key))
			keyframe["inHandle"] = plain_position(anim.bezier_track_get_key_in_handle(track, key))
			keyframe["outHandle"] = plain_position(anim.bezier_track_get_key_out_handle(track, key))
		elif kind == Animation.TYPE_AUDIO:
			var stream: Resource = anim.audio_track_get_key_stream(track, key)
			keyframe["stream"] = "" if stream == null else stream.resource_path
			var cut_start: float = anim.audio_track_get_key_start_offset(track, key)
			keyframe["startOffset"] = held_seconds(cut_start)
			keyframe["endOffset"] = held_seconds(anim.audio_track_get_key_end_offset(track, key))
		else:
			keyframe["value"] = values.serialize_value(anim.track_get_key_value(track, key))
			var eased: float = anim.track_get_key_transition(track, key)
			if eased != 1.0:
				keyframe["transition"] = eased
		keyframes.append(keyframe)
	if methods.size() == 1:
		shaped["method"] = methods.keys()[0]
		for keyframe: Dictionary in keyframes:
			var _shared: bool = keyframe.erase("method")
	shaped["keyframes"] = keyframes
	return shaped


static func state_machine(
	tree: AnimationTree, state_machine_path: String
) -> AnimationNodeStateMachine:
	return blend_node(tree, state_machine_path) as AnimationNodeStateMachine


static func blend_node(tree: AnimationTree, path: String) -> AnimationNode:
	if tree == null:
		return null
	var current: AnimationNode = tree.tree_root
	if path == "root":
		return current
	for segment: String in path.split("/", false):
		if current == null:
			return null
		var held: Variant = children_of(current).get(segment)
		current = held if held is AnimationNode else null
	return current


static func children_of(node: AnimationNode) -> Dictionary:
	var children: Dictionary = {}
	if node is AnimationNodeStateMachine:
		var machine: AnimationNodeStateMachine = node
		for state: StringName in machine.get_node_list():
			children[str(state)] = machine.get_node(state)
	elif node is AnimationNodeBlendTree:
		var blend: AnimationNodeBlendTree = node
		for input: StringName in blend.get_node_list():
			children[str(input)] = blend.get_node(input)
	elif node is AnimationNodeBlendSpace1D:
		var line: AnimationNodeBlendSpace1D = node
		for point: int in line.get_blend_point_count():
			children[str(line.get_blend_point_name(point))] = line.get_blend_point_node(point)
	elif node is AnimationNodeBlendSpace2D:
		var plane: AnimationNodeBlendSpace2D = node
		for point: int in plane.get_blend_point_count():
			children[str(plane.get_blend_point_name(point))] = plane.get_blend_point_node(point)
	return children


static func no_machine(tree: AnimationTree, state_machine_path: String) -> String:
	if tree != null and tree.tree_root != null and not state_machine_path.is_empty():
		if not tree.tree_root is AnimationNodeStateMachine:
			return "No state machine at " + state_machine_path
	if tree == null or tree.tree_root == null:
		return (
			"The AnimationTree has no tree_root. Give it one with scene_node set: tree_root "
			+ '{"_type": "AnimationNodeStateMachine"} builds one into the scene, and the res:// '
			+ "path of one made with resource_edit create keeps it in a file of its own."
		)
	var current: AnimationNodeStateMachine = tree.tree_root as AnimationNodeStateMachine
	if current == null:
		return (
			"The AnimationTree's tree_root is not a state machine: its type is %s."
			% tree.tree_root.get_class()
		)
	var walked: PackedStringArray = []
	for segment: String in state_machine_path.split("/", false):
		var where: String = "the root state machine"
		if not walked.is_empty():
			where = "the state machine at " + "/".join(walked)
		if not current.has_node(StringName(segment)):
			var names: PackedStringArray = []
			for state: StringName in current.get_node_list():
				if state != &"Start" and state != &"End":
					var _listed: bool = names.push_back(str(state))
			var held: String = ", ".join(names) if not names.is_empty() else "none"
			return (
				"%s has no state %s. Its states are: %s."
				% [where.to_upper()[0] + where.substr(1), segment, held]
			)
		var next: AnimationNode = current.get_node(StringName(segment))
		if not next is AnimationNodeStateMachine:
			return (
				"The state %s in %s is not a state machine: its type is %s."
				% [segment, where, next.get_class()]
			)
		current = next
		var _walked: bool = walked.push_back(segment)
	return "No state machine at " + state_machine_path


static func no_player(anim_player: String, reached: Node) -> String:
	var until: String = "so no state plays anything until scene_node set points anim_player at one."
	if anim_player.is_empty():
		return "The AnimationTree has no anim_player, " + until
	if reached == null:
		return "The AnimationTree's anim_player %s reaches no node, %s" % [anim_player, until]
	return (
		"The AnimationTree's anim_player %s reaches %s, a %s rather than an AnimationPlayer, %s"
		% [anim_player, reached.name, reached.get_class(), until]
	)


static func missing_animation(
	player: AnimationPlayer, player_path: String, animation_name: String
) -> String:
	var said: String = (
		(
			"The AnimationPlayer at %s has no animation %s yet, so the state plays nothing until "
			+ "it has one."
		)
		% [player_path, animation_name]
	)
	var close: PackedStringArray = GdhRead.nearest(animation_name, player.get_animation_list())
	if close.is_empty():
		return said
	return said + " The nearest it has %s." % GdhRead.are_named(close)


static func states(
	tree: AnimationTree,
	state_machine_path: String,
	player: AnimationPlayer,
	player_path: String,
	unplayed: String
) -> Dictionary:
	var held: AnimationNode = blend_node(tree, state_machine_path)
	var played: Array = [player, player_path, unplayed]
	if held is AnimationNodeBlendTree:
		var blend: AnimationNodeBlendTree = held
		return _blend_tree(blend, played)
	if held is AnimationNodeBlendSpace1D or held is AnimationNodeBlendSpace2D:
		return _blend_space(held, played)
	var sm: AnimationNodeStateMachine = held as AnimationNodeStateMachine
	if sm == null:
		return { "ok": false, "error": no_machine(tree, state_machine_path) }
	var listed: Array[Dictionary] = []
	for state: StringName in sm.get_node_list():
		var entry: Dictionary = { "stateName": str(state) }
		entry.merge(_node_entry(sm.get_node(state), played))
		listed.append(entry)
	var transitions: Array[Dictionary] = []
	for index: int in sm.get_transition_count():
		var transition: AnimationNodeStateMachineTransition = sm.get_transition(index)
		var shaped: Dictionary = {
			"from": str(sm.get_transition_from(index)),
			"to": str(sm.get_transition_to(index)),
			"transitionType":
			SWITCH_MODE_NAMES.get(transition.switch_mode, str(transition.switch_mode)),
			"advanceMode":
			ADVANCE_MODE_NAMES.get(transition.advance_mode, str(transition.advance_mode)),
		}
		var condition: String = str(transition.advance_condition)
		if not condition.is_empty():
			shaped["advanceCondition"] = condition
		if not condition.is_empty() and transition.advance_mode != transition.ADVANCE_MODE_AUTO:
			shaped["conditionNote"] = (
				(
					"advanceMode is %s, so %s never advances it: the engine checks a condition "
					+ "only on an auto transition%s. disconnect_states and connect_states again "
					+ "with the condition write it as auto"
				)
				% [
					shaped["advanceMode"],
					condition,
					(
						", and travel() still takes this one"
						if transition.advance_mode == transition.ADVANCE_MODE_ENABLED
						else ""
					),
				]
			)
		transitions.append(shaped)
	return { "ok": true, "states": listed, "transitions": transitions }


static func _node_entry(node: AnimationNode, played: Array) -> Dictionary:
	var entry: Dictionary = { "type": node.get_class() }
	if not node is AnimationNodeAnimation:
		return entry
	var plays: AnimationNodeAnimation = node
	var player: AnimationPlayer = played[0]
	entry["animationName"] = str(plays.animation)
	var found: bool = player != null and player.has_animation(plays.animation)
	entry["animationFound"] = found
	if player == null:
		entry["animationMissing"] = played[2]
	elif not found:
		entry["animationMissing"] = missing_animation(
			player, str(played[1]), str(plays.animation)
		)
	return entry


static func connections(blend: AnimationNodeBlendTree) -> Array[Dictionary]:
	var made: Array[Dictionary] = []
	var flat: Array = blend.get("node_connections")
	for at: int in range(0, flat.size(), 3):
		var to: String = str(flat[at])
		var input: int = GdhRead.as_int(flat[at + 1])
		made.append(
			{
				"fromNode": str(flat[at + 2]),
				"toNode": to,
				"input": input,
				"inputName": blend.get_node(StringName(to)).get_input_name(input),
			}
		)
	return made


static func _blend_tree(blend: AnimationNodeBlendTree, played: Array) -> Dictionary:
	var nodes: Array[Dictionary] = []
	for called: StringName in blend.get_node_list():
		var node: AnimationNode = blend.get_node(called)
		var entry: Dictionary = { "nodeName": str(called) }
		entry.merge(_node_entry(node, played))
		var inputs: PackedStringArray = []
		for input: int in node.get_input_count():
			var _listed: bool = inputs.append(node.get_input_name(input))
		if not inputs.is_empty():
			entry["inputs"] = inputs
		nodes.append(entry)
	return {
		"ok": true,
		"type": blend.get_class(),
		"nodes": nodes,
		"connections": connections(blend),
	}


static func _blend_space(space: AnimationNode, played: Array) -> Dictionary:
	var points: Array[Dictionary] = []
	var count: int = space.call("get_blend_point_count")
	for point: int in count:
		var node: AnimationNode = space.call("get_blend_point_node", point)
		var entry: Dictionary = {
			"nodeName": str(space.call("get_blend_point_name", point)),
			"position": plain_position(space.call("get_blend_point_position", point)),
		}
		entry.merge(_node_entry(node, played))
		points.append(entry)
	return {
		"ok": true,
		"type": space.get_class(),
		"minSpace": plain_position(space.get("min_space")),
		"maxSpace": plain_position(space.get("max_space")),
		"points": points,
	}


static func plain_position(position: Variant) -> Variant:
	if position is Vector2:
		var plane: Vector2 = position
		return { "x": held_seconds(plane.x), "y": held_seconds(plane.y) }
	return held_seconds(GdhRead.as_float(position))


static func states_playing(root: Node, player: AnimationPlayer, animation_name: String) -> Array:
	var found: Array = []
	var trees: Array[Node] = root.find_children("*", "AnimationTree", true, false)
	if root is AnimationTree:
		trees.append(root)
	for node: Node in trees:
		var tree: AnimationTree = node
		if tree.tree_root == null or tree.get_node_or_null(tree.anim_player) != player:
			continue
		var tree_path: String = str(root.get_path_to(tree))
		_collect_playing(tree.tree_root, "", tree_path, animation_name, found)
	return found


static func _collect_playing(
	node: AnimationNode, at: String, tree_path: String, animation_name: String, found: Array
) -> void:
	if node is AnimationNodeAnimation:
		var plays: AnimationNodeAnimation = node
		if plays.animation == StringName(animation_name):
			found.append(
				[plays, { "animTreePath": tree_path, "state": "." if at.is_empty() else at }]
			)
		return
	var children: Dictionary = children_of(node)
	for step: String in children:
		var child: AnimationNode = children[step]
		_collect_playing(
			child, step if at.is_empty() else at + "/" + step, tree_path, animation_name, found
		)
