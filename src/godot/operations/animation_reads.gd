extends RefCounted
## Animations and state machines read off a scene node or, headless, a bare node built from the
## file, so a read answers the same either way.

const GdhFileReads = preload("file_reads.gd")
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
## Track types whose keys blend, so loop wrap affects how the track moves.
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
	var answer: Dictionary = animations(player, animation_name)
	player.free()
	return answer


static func scene_states(
	scene_path: String, tree_path: String, state_machine_path: String
) -> Dictionary:
	var made: Array = _bare(scene_path, tree_path, "AnimationTree")
	if made[0] == null:
		return made[1]
	var tree: AnimationTree = made[0]
	# A bare tree has no siblings, so its player is read from the file. A path above the root finds
	# none.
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


## Returns [node, null] or [null, refusal]. The caller frees the node.
static func _bare(scene_path: String, node_path: String, kind: String) -> Array:
	var read: Dictionary = GdhFileReads.scene_node_of_kind(scene_path, node_path, kind)
	if not read.get("ok", false):
		return [null, read]
	var bare: Node = ClassDB.instantiate(str(read["type"]))
	bare.name = str(read["name"])
	var given: Dictionary = read["properties"]
	for property: Variant in given:
		if str(property) != "script":
			bare.set(str(property), given[property])
	return [bare, null]


## A track comes back in the shape add_track takes, so a read can be written to another animation.
static func animations(player: AnimationPlayer, animation_name: String) -> Dictionary:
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
		tracks.append(_track(anim, track, values))
	answer["tracks"] = tracks
	return answer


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


## An animation keeps times as 32-bit floats, so 0.7 would read back as 0.699999988079071.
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
		else:
			keyframe["value"] = values.serialize_value(anim.track_get_key_value(track, key))
			var eased: float = anim.track_get_key_transition(track, key)
			if eased != 1.0:
				keyframe["transition"] = eased
		keyframes.append(keyframe)
	# Keys calling different methods, which add_track cannot make, keep their own.
	if methods.size() == 1:
		shaped["method"] = methods.keys()[0]
		for keyframe: Dictionary in keyframes:
			var _shared: bool = keyframe.erase("method")
	shaped["keyframes"] = keyframes
	return shaped


## Every node in a tree of state machines is a state machine, so each step refuses anything else.
static func state_machine(
	tree: AnimationTree, state_machine_path: String
) -> AnimationNodeStateMachine:
	if tree == null:
		return null
	var current: AnimationNodeStateMachine = tree.tree_root as AnimationNodeStateMachine
	if state_machine_path == "root":
		return current
	for segment: String in state_machine_path.split("/", false):
		if current == null or not current.has_node(StringName(segment)):
			return null
		current = current.get_node(StringName(segment)) as AnimationNodeStateMachine
	return current


static func no_machine(tree: AnimationTree, state_machine_path: String) -> String:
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


## anim_player is relative to the tree ("../Anim"), which no argument takes.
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


## A state naming an animation the player lacks plays nothing and says so only in a log, so each
## state reports it.
static func states(
	tree: AnimationTree,
	state_machine_path: String,
	player: AnimationPlayer,
	player_path: String,
	unplayed: String
) -> Dictionary:
	var sm: AnimationNodeStateMachine = state_machine(tree, state_machine_path)
	if sm == null:
		return { "ok": false, "error": no_machine(tree, state_machine_path) }
	var listed: Array[Dictionary] = []
	for state: StringName in sm.get_node_list():
		var node: AnimationNode = sm.get_node(state)
		var entry: Dictionary = { "stateName": str(state), "type": node.get_class() }
		if node is AnimationNodeAnimation:
			var plays: AnimationNodeAnimation = node
			entry["animationName"] = str(plays.animation)
			var found: bool = player != null and player.has_animation(plays.animation)
			entry["animationFound"] = found
			if player == null:
				entry["animationMissing"] = unplayed
			elif not found:
				entry["animationMissing"] = missing_animation(
					player, player_path, str(plays.animation)
				)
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
		# A condition is checked only on an auto transition, so otherwise a machine would stay put
		# silently.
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
			children[str(point)] = line.get_blend_point_node(point)
	elif node is AnimationNodeBlendSpace2D:
		var plane: AnimationNodeBlendSpace2D = node
		for point: int in plane.get_blend_point_count():
			children[str(point)] = plane.get_blend_point_node(point)
	for step: String in children:
		var child: AnimationNode = children[step]
		_collect_playing(
			child, step if at.is_empty() else at + "/" + step, tree_path, animation_name, found
		)
