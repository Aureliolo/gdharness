@tool
extends "animation_tools.gd"

const BLENDED_TYPES: Array[int] = [
	TYPE_FLOAT,
	TYPE_VECTOR2,
	TYPE_RECT2,
	TYPE_VECTOR3,
	TYPE_TRANSFORM2D,
	TYPE_VECTOR4,
	TYPE_PLANE,
	TYPE_QUATERNION,
	TYPE_AABB,
	TYPE_BASIS,
	TYPE_TRANSFORM3D,
	TYPE_PROJECTION,
	TYPE_COLOR,
	TYPE_PACKED_FLOAT32_ARRAY,
	TYPE_PACKED_FLOAT64_ARRAY,
	TYPE_PACKED_VECTOR2_ARRAY,
	TYPE_PACKED_VECTOR3_ARRAY,
	TYPE_PACKED_COLOR_ARRAY,
	TYPE_PACKED_VECTOR4_ARRAY,
]


func add_animation_track(args: Dictionary) -> Dictionary:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var player_node_path: String = str(args.get("playerNodePath", "."))
	var animation_name: String = str(args.get("animationName", ""))
	var given_track: Variant = args.get("track", {})
	var track: Dictionary = given_track if given_track is Dictionary else {}
	var missing: String = _missing_track_argument(scene_path, animation_name, track)
	if not missing.is_empty():
		return { "ok": false, "error": missing }
	var keyed: Array = _keyframes(track)
	if not keyed[0]:
		return { "ok": false, "error": keyed[1] }

	var opened: Array = _animation_at(scene_path, player_node_path, animation_name)
	var scene: GdhSceneFile = opened[0]
	if opened[1] == null:
		return opened[2]
	var player: AnimationPlayer = opened[1]
	var anim: Animation = player.get_animation(StringName(animation_name))
	var homes: Array = _homes(
		scene,
		[[_library_of(player, animation_name), "animation library"], [anim, "animation"]],
		GdhDiskPaths.links_out_in(args)
	)
	if not homes[0]:
		return scene.refuse(str(homes[1]))

	var split: Array = _split_node_path(track)
	if not str(split[0]).is_empty():
		return scene.refuse(str(split[0]))
	var target_path: String = split[1]
	track = split[2]
	var target: Node = _animated(player, target_path)
	if target == null:
		return (
			scene
			.refuse(
				(
					(
						"No node at %s from the player's root node, %s, which is what the track "
						+ "path is read against."
					)
					% [target_path, str(player.root_node)]
				)
			)
		)
	var keyframes: Array = keyed[1]
	var replacing: bool = GdhRead.as_bool(args.get("replaceKeys", false))
	var built: Array = _add_track(player, anim, track, target_path, keyframes, replacing)
	if not str(built[1]).is_empty():
		return scene.refuse(str(built[1]))
	var track_idx: int = built[0]

	var at: String = scene.path_of(player)
	var keys: int = anim.track_get_key_count(track_idx)
	var check: Callable = func(saved: Node) -> String:
		var copy: AnimationPlayer = saved.get_node_or_null(at) as AnimationPlayer
		if copy == null or not copy.has_animation(StringName(animation_name)):
			return "%s would not be in the scene when it loads." % animation_name
		var loaded: Animation = copy.get_animation(StringName(animation_name))
		if loaded.get_track_count() <= track_idx or loaded.track_get_key_count(track_idx) != keys:
			return "the track would not be in %s when the scene loads." % animation_name
		return ""
	var answer: Dictionary = _track_answer(anim, track, keyframes, built)
	var past: String = _past_sentence(
		anim, animation_name, _written_past_the_end(anim, track_idx, keyframes)
	)
	if not past.is_empty():
		answer["pastLength"] = past
	var files: Dictionary = homes[1]
	return _finish(scene, check, files, answer)


static func _missing_track_argument(
	scene_path: String, animation_name: String, track: Dictionary
) -> String:
	if scene_path.strip_edges() == "res://":
		return "Missing scenePath"
	if animation_name.strip_edges().is_empty():
		return "Missing animationName"
	if track.is_empty():
		return "Missing track"
	if not track.has("keyframes"):
		return "Missing track.keyframes"
	return ""


static func _split_node_path(track: Dictionary) -> Array:
	var target_path: String = str(track.get("nodePath", ""))
	var colon: int = target_path.find(":")
	if colon >= 0:
		var after: String = target_path.substr(colon + 1)
		target_path = target_path.substr(0, colon)
		var given: String = str(track.get("property", ""))
		if str(track.get("type", "")) != "property":
			return [
				(
					(
						"track.nodePath names %s after its colon, "
						+ "and only a property track has a property."
					)
					% after
				),
				target_path,
				track,
			]
		if not given.is_empty() and given != after:
			return [
				(
					(
						"track.nodePath names the property %s after its colon and track.property "
						+ "names %s. Give one."
					)
					% [after, given]
				),
				target_path,
				track,
			]
		track = track.duplicate()
		track["property"] = after
	if target_path.is_empty():
		target_path = "."
	return ["", target_path, track]


static func _track_answer(
	anim: Animation, track: Dictionary, keyframes: Array, built: Array
) -> Dictionary:
	var track_idx: int = built[0]
	var answer: Dictionary = {
		"ok": true,
		"trackType": str(track.get("type", "")),
		"trackIndex": track_idx,
		"keys": anim.track_get_key_count(track_idx),
		"keysAdded": keyframes.size(),
	}
	if anim.track_get_type(track_idx) == Animation.TYPE_VALUE:
		var mode: int = anim.value_track_get_update_mode(track_idx)
		answer["update"] = GdhAnimationReads.UPDATE_MODE_NAMES.get(mode, str(mode))
		var blended: int = anim.track_get_interpolation_type(track_idx)
		answer["interpolation"] = GdhAnimationReads.INTERPOLATION_NAMES.get(blended, str(blended))
		answer["loopWrap"] = anim.track_get_interpolation_loop_wrap(track_idx)
	if built[3]:
		answer["existingTrack"] = true
	var replaced: Array = built[5]
	if not replaced.is_empty():
		answer["keysReplaced"] = replaced
		answer["keysAdded"] = keyframes.size() - replaced.size()
	if built[2] != null:
		answer["methodFound"] = built[2]
		if built[2]:
			answer["argumentsFit"] = str(built[4]).is_empty()
	if not str(built[4]).is_empty():
		answer["misfit"] = built[4]
	return answer


static func _written_past_the_end(
	anim: Animation, track_idx: int, keyframes: Array
) -> PackedStringArray:
	var written: PackedStringArray = []
	for keyframe: Dictionary in keyframes:
		var time: float = GdhRead.as_float(keyframe["time"])
		if time > anim.length + 0.0001:
			var _added: bool = written.append(
				"%s at %s s" % [str(anim.track_get_path(track_idx)), _seconds(time)]
			)
	return written


func _add_track(
	player: AnimationPlayer,
	anim: Animation,
	track: Dictionary,
	target_path: String,
	keyframes: Array,
	replacing: bool
) -> Array:
	var target: Node = _animated(player, target_path)
	var plan: GdhTrackPlan = _plan_track(target, track, target_path, keyframes)
	if not plan.refusal.is_empty():
		return _not_added(plan.refusal)

	var track_idx: int = anim.find_track(plan.path, plan.kind)
	var existing: bool = track_idx >= 0
	var replaced: Array[Dictionary] = []
	if existing:
		var checked: Array = _replaced_keys(anim, track_idx, plan.path, keyframes, replacing)
		if not str(checked[0]).is_empty():
			return _not_added(str(checked[0]))
		replaced = checked[1]
	else:
		track_idx = anim.add_track(plan.kind)
		anim.track_set_path(track_idx, plan.path)
		if plan.kind == Animation.TYPE_VALUE:
			_as_the_editor_makes(anim, track_idx, player, target)
	var failed: String = _insert_keys(anim, track_idx, plan, track, keyframes)
	if not failed.is_empty():
		return _not_added(failed)
	return [track_idx, "", plan.method_found, existing, plan.misfit, replaced]


func _plan_track(
	target: Node, track: Dictionary, target_path: String, keyframes: Array
) -> GdhTrackPlan:
	var plan: GdhTrackPlan = GdhTrackPlan.new()
	plan.path = NodePath(target_path)
	var track_type: String = str(track.get("type", ""))
	if track_type == "property":
		_plan_property(plan, target, track, target_path, keyframes)
	elif track_type == "method":
		_plan_method(plan, target, track, keyframes)
	elif track_type == "bezier":
		_plan_bezier(plan, target, track, target_path, keyframes)
	elif track_type == "audio":
		_plan_audio(plan, target, track, keyframes)
	else:
		plan.refusal = (
			(
				"add_track makes property, method, bezier and audio tracks, and track.type is %s. "
				+ "remove_track takes any."
			)
			% track_type
		)
	return plan


static func _unblended(track: Dictionary, keyframes: Array, kind: String) -> String:
	for blending: String in ["update", "interpolation", "loopWrap"]:
		if track.has(blending):
			return "track.%s is for property tracks, not %s ones." % [blending, kind]
	for index: int in keyframes.size():
		var keyframe: Dictionary = keyframes[index]
		if keyframe.has("transition"):
			return (
				"keyframes[%d].transition is for property tracks, not %s ones." % [index, kind]
			)
	return ""


func _plan_bezier(
	plan: GdhTrackPlan,
	target: Node,
	track: Dictionary,
	target_path: String,
	keyframes: Array
) -> void:
	plan.refusal = _unblended(track, keyframes, "bezier")
	var prop_name: String = str(track.get("property", ""))
	if plan.refusal.is_empty() and prop_name.is_empty():
		plan.refusal = "track.property is required for bezier track"
	if not plan.refusal.is_empty():
		return
	var values: Array = _key_values(target, prop_name, keyframes)
	if not values[0]:
		plan.refusal = str(values[1])
		return
	var found: Array = values[1]
	for index: int in found.size():
		var value: Variant = found[index]
		if not (value is float or value is int):
			plan.refusal = (
				(
					"A bezier track keys one number, and keyframes[%d].value of %s is not one. "
					+ "Name a component, as position:x or modulate:a."
				)
				% [index, prop_name]
			)
			return
		var keyframe: Dictionary = keyframes[index]
		var handles: Array[Vector2] = []
		for side: String in ["inHandle", "outHandle"]:
			var handle: Variant = _point(keyframe.get(side, { "x": 0, "y": 0 }))
			if handle == null:
				plan.refusal = (
					"keyframes[%d].%s is {x: seconds, y: value}, both numbers." % [index, side]
				)
				return
			handles.append(handle)
		plan.keys.append(
			[value, handles[0].x, handles[0].y, handles[1].x, handles[1].y]
		)
	plan.kind = Animation.TYPE_BEZIER
	plan.path = NodePath(target_path + ":" + prop_name)


func _plan_audio(
	plan: GdhTrackPlan, target: Node, track: Dictionary, keyframes: Array
) -> void:
	plan.refusal = _unblended(track, keyframes, "audio")
	if not plan.refusal.is_empty():
		return
	if not (
		target is AudioStreamPlayer
		or target is AudioStreamPlayer2D
		or target is AudioStreamPlayer3D
	):
		plan.refusal = (
			"An audio track plays through an AudioStreamPlayer, 2D or 3D, and %s is a %s."
			% [str(plan.path), target.get_class()]
		)
		return
	for index: int in keyframes.size():
		var keyframe: Dictionary = keyframes[index]
		var at: String = str(keyframe.get("stream", ""))
		var stream: Resource = null
		if not at.is_empty() and ResourceLoader.exists(at):
			stream = ResourceLoader.load(at)
		if not stream is AudioStream:
			plan.refusal = (
				(
					"keyframes[%d].stream is the res:// path of an imported AudioStream, and "
					+ "\"%s\" is not one. project_import imports a new file."
				)
				% [index, at]
			)
			return
		plan.keys.append(
			{
				"stream": stream,
				"start_offset": GdhRead.as_float(keyframe.get("startOffset", 0.0)),
				"end_offset": GdhRead.as_float(keyframe.get("endOffset", 0.0)),
			}
		)
	plan.kind = Animation.TYPE_AUDIO


func _plan_property(
	plan: GdhTrackPlan, target: Node, track: Dictionary, target_path: String, keyframes: Array
) -> void:
	var prop_name: String = str(track.get("property", ""))
	if prop_name.is_empty():
		plan.refusal = "track.property is required for property track"
		return
	var named: Variant = GdhAnimationReads.UPDATE_MODE_NAMES.find_key(str(track.get("update", "")))
	if named != null:
		plan.update = GdhRead.as_int(named)
	var blended: Variant = GdhAnimationReads.INTERPOLATION_NAMES.find_key(
		str(track.get("interpolation", ""))
	)
	if blended != null:
		plan.interpolation = GdhRead.as_int(blended)
	var values: Array = _key_values(target, prop_name, keyframes)
	if not values[0]:
		plan.refusal = str(values[1])
		return
	plan.keys = values[1]
	plan.path = NodePath(target_path + ":" + prop_name)


func _plan_method(
	plan: GdhTrackPlan, target: Node, track: Dictionary, keyframes: Array
) -> void:
	var method_name: String = str(track.get("method", ""))
	if method_name.is_empty():
		plan.refusal = "track.method is required for method track"
		return
	for index: int in keyframes.size():
		var keyframe: Dictionary = keyframes[index]
		if keyframe.has("transition"):
			plan.refusal = (
				"keyframes[%d].transition is for property tracks. A method key is not eased."
				% index
			)
			return
		var given: Variant = keyframe.get("args", [])
		if not given is Array:
			plan.refusal = "keyframes[%d].args must be a list." % index
			return
		var raw: Array = given
		var arguments: Array = _fitted(target, method_name, _parse_method_args(raw))
		plan.keys.append({ "method": method_name, "args": arguments })
		if plan.misfit.is_empty():
			plan.misfit = _key_misfit(target, method_name, arguments, index)
	plan.method_found = target.has_method(method_name)
	plan.kind = Animation.TYPE_METHOD
	for blending: String in ["interpolation", "loopWrap"]:
		if track.has(blending):
			plan.refusal = (
				"track.%s is for property tracks. A method key is not blended." % blending
			)
			return


func _replaced_keys(
	anim: Animation, track_idx: int, path: NodePath, keyframes: Array, replacing: bool
) -> Array:
	var replaced: Array[Dictionary] = []
	var values: GdhSerialisation = GdhSerialisation.new()
	for index: int in keyframes.size():
		var keyframe: Dictionary = keyframes[index]
		var time: float = GdhRead.as_float(keyframe["time"])
		var key: int = anim.track_find_key(track_idx, time, Animation.FIND_MODE_APPROX)
		if key < 0:
			continue
		if not replacing:
			return [
				(
					(
						"Track %d already animates %s and has a key at %s s, which "
						+ "keyframes[%d] would replace. Nothing was written. replaceKeys true "
						+ "replaces it."
					)
					% [track_idx, str(path), _seconds(time), index]
				),
				replaced,
			]
		# The time is as asked: reading 32-bit times back from a scene puts 0.1 at
		# 0.100000001490116.
		(
			replaced
			.append(
				{
					"time": time,
					"was": values.serialize_value(anim.track_get_key_value(track_idx, key)),
				}
			)
		)
	return ["", replaced]


func _insert_keys(
	anim: Animation, track_idx: int, plan: GdhTrackPlan, track: Dictionary, keyframes: Array
) -> String:
	if plan.update >= 0:
		anim.value_track_set_update_mode(track_idx, plan.update as Animation.UpdateMode)
	if plan.interpolation >= 0:
		anim.track_set_interpolation_type(
			track_idx, plan.interpolation as Animation.InterpolationType
		)
	if track.has("loopWrap"):
		anim.track_set_interpolation_loop_wrap(track_idx, GdhRead.as_bool(track["loopWrap"]))
	for index: int in keyframes.size():
		var keyframe: Dictionary = keyframes[index]
		var eased: float = GdhRead.as_float(keyframe.get("transition", 1.0))
		var time: float = GdhRead.as_float(keyframe["time"])
		if anim.track_insert_key(track_idx, time, plan.keys[index], eased) < 0:
			return "Keyframe %d could not be inserted." % index
	return ""


static func _as_the_editor_makes(
	anim: Animation, index: int, player: AnimationPlayer, target: Node
) -> void:
	var path: NodePath = anim.track_get_path(index)
	var mode: Animation.UpdateMode = Animation.UPDATE_DISCRETE
	if player.has_animation(&"RESET") and player.get_animation(&"RESET") != anim:
		var reset: Animation = player.get_animation(&"RESET")
		for kind: Animation.TrackType in [Animation.TYPE_VALUE, Animation.TYPE_BEZIER]:
			var at: int = reset.find_track(path, kind)
			if at < 0:
				continue
			if kind == Animation.TYPE_VALUE:
				mode = reset.value_track_get_update_mode(at)
			anim.value_track_set_update_mode(index, mode)
			anim.track_set_interpolation_type(index, reset.track_get_interpolation_type(at))
			anim.track_set_interpolation_loop_wrap(
				index, reset.track_get_interpolation_loop_wrap(at)
			)
			return
	if BLENDED_TYPES.has(_declared_type(target, path)):
		mode = Animation.UPDATE_CONTINUOUS
	anim.value_track_set_update_mode(index, mode)


static func _declared_type(target: Node, path: NodePath) -> int:
	# Node.get_node_and_resource takes a resource's parameter into the resource and leaves nothing
	# over.
	var count: int = path.get_subname_count()
	if target == null or count == 0:
		return TYPE_NIL
	var holder: Object = target
	for index: int in count - 1:
		var value: Variant = holder.get(path.get_subname(index))
		if not value is Object or value == null:
			return TYPE_NIL
		holder = value
	var leaf: String = str(path.get_subname(count - 1))
	for declared: Dictionary in holder.get_property_list():
		if str(declared.get("name", "")) == leaf:
			return GdhRead.as_int(declared.get("type", TYPE_NIL))
	return TYPE_NIL


static func _not_added(why: String) -> Array:
	return [-1, why, null, false, "", []]


static func _fitted(target: Node, method: String, arguments: Array) -> Array:
	var parameters: Array = []
	for info: Dictionary in target.get_method_list():
		if str(info.get("name", "")) == method:
			parameters = info.get("args", [])
			break
	var fitted: Array = []
	for at: int in arguments.size():
		var value: Variant = arguments[at]
		var declared: int = TYPE_NIL
		if at < parameters.size():
			var parameter: Dictionary = parameters[at]
			declared = GdhRead.as_int(parameter.get("type", TYPE_NIL))
		if value is int and declared == TYPE_FLOAT:
			var whole: int = value
			value = float(whole)
		elif value is float and declared == TYPE_INT:
			var number: float = value
			if (is_finite(number)
					and number == floorf(number)
					and absf(number) < 9_007_199_254_740_992.0):
				value = int(number)
		fitted.append(value)
	return fitted


static func _key_misfit(target: Node, method: String, arguments: Array, index: int) -> String:
	var taken: Dictionary = {}
	for info: Dictionary in target.get_method_list():
		if str(info.get("name", "")) == method:
			taken = info
			break
	if taken.is_empty() or GdhRead.as_int(taken.get("flags", 0)) & METHOD_FLAG_VARARG:
		return ""
	var parameters: Array = taken.get("args", [])
	var defaults: Array = taken.get("default_args", [])
	var needed: int = parameters.size() - defaults.size()
	var fails: String = ", so the call fails each time the key plays."
	var passed: String = (
		"no arguments"
		if arguments.is_empty()
		else ("1 argument" if arguments.size() == 1 else "%d arguments" % arguments.size())
	)
	if arguments.size() < needed:
		return (
			"keyframes[%d] calls %s with %s, and it needs %d%s"
			% [index, method, passed, needed, fails]
		)
	if arguments.size() > parameters.size():
		var most: String = "none" if parameters.is_empty() else "at most %d" % parameters.size()
		return (
			"keyframes[%d] calls %s with %s, and it takes %s%s"
			% [index, method, passed, most, fails]
		)
	for at: int in arguments.size():
		var parameter: Dictionary = parameters[at]
		var taken_type: int = GdhRead.as_int(parameter.get("type", TYPE_NIL))
		var given_type: int = typeof(arguments[at])
		if taken_type == TYPE_NIL or given_type == TYPE_NIL:
			continue
		if (given_type == TYPE_OBJECT) != (taken_type == TYPE_OBJECT):
			return (
				"keyframes[%d] passes argument %d as %s, and %s takes %s as %s%s"
				% [
					index,
					at + 1,
					type_string(given_type),
					method,
					str(parameter.get("name", "")),
					type_string(taken_type),
					fails,
				]
			)
	return ""


static func _missing_removal_argument(
	scene_path: String, animation_name: String, track: Dictionary
) -> String:
	if scene_path.strip_edges() == "res://":
		return "Missing scenePath"
	if animation_name.strip_edges().is_empty():
		return "Missing animationName"
	if track.is_empty():
		return "Missing track"
	var track_type: String = str(track.get("type", ""))
	if not track_type in GdhAnimationReads.TRACK_TYPE_NAMES.values():
		return "Unsupported track.type: " + track_type
	return ""


static func _track_on(node_path: String, property: String) -> String:
	if property.is_empty():
		return node_path
	return "%s:%s" % [node_path, property]


static func _tracks_of_shape(anim: Animation, shape: Array) -> Array:
	var matching: Array[int] = []
	var held: PackedStringArray = []
	for index: int in anim.get_track_count():
		var of: Array = _track_shape(anim, index)
		if of == shape:
			matching.append(index)
		var _listed: bool = held.append("%s (%s)" % [str(anim.track_get_path(index)), of[0]])
	return [matching, held]


static func _no_such_track(
	animation_name: String, shape: Array, held: PackedStringArray
) -> String:
	var said: String = (
		"%s has no %s track on %s"
		% [animation_name, str(shape[0]), _track_on(str(shape[1]), str(shape[2]))]
	)
	if held.is_empty():
		return "%s. It has no tracks." % said
	return "%s. Its tracks are %s." % [said, ", ".join(held)]


static func _remove_calling(anim: Animation, calling: Array) -> Array[int]:
	var keys: int = 0
	var tracks_removed: int = 0
	calling.reverse()
	for pair: Array in calling:
		var index: int = pair[0]
		if pair[1] < 0:
			keys += anim.track_get_key_count(index)
			anim.remove_track(index)
			tracks_removed += 1
			continue
		var key: int = pair[1]
		anim.track_remove_key(index, key)
		keys += 1
		if anim.track_get_key_count(index) == 0:
			anim.remove_track(index)
			tracks_removed += 1
	return [keys, tracks_removed]


static func _removed_track(shape: Array, method: String) -> Dictionary:
	var removed: Dictionary = { "type": shape[0], "nodePath": shape[1] }
	if not str(shape[2]).is_empty():
		removed["property"] = shape[2]
	if not method.is_empty():
		removed["method"] = method
	return removed


func remove_animation_track(args: Dictionary) -> Dictionary:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var player_node_path: String = str(args.get("playerNodePath", "."))
	var animation_name: String = str(args.get("animationName", ""))
	var given_track: Variant = args.get("track", {})
	var track: Dictionary = given_track if given_track is Dictionary else {}
	var missing: String = _missing_removal_argument(scene_path, animation_name, track)
	if not missing.is_empty():
		return { "ok": false, "error": missing }
	var track_type: String = str(track.get("type", ""))
	var node_path: String = str(track.get("nodePath", ""))
	var property: String = str(track.get("property", ""))
	var shape: Array = [track_type, node_path, property]
	var method: String = str(track.get("method", "")) if track_type == "method" else ""
	var read_times: Variant = _times_of(args.get("times"))
	if read_times is String:
		return { "ok": false, "error": read_times }
	var times: Array = read_times

	var found: Array = _animation_at(scene_path, player_node_path, animation_name)
	if found[1] == null:
		return found[2]
	var scene: GdhSceneFile = found[0]
	var player: AnimationPlayer = found[1]
	var anim: Animation = player.get_animation(StringName(animation_name))
	var homes: Array = _homes(
		scene,
		[[_library_of(player, animation_name), "animation library"], [anim, "animation"]],
		GdhDiskPaths.links_out_in(args)
	)
	if not homes[0]:
		return scene.refuse(str(homes[1]))
	var tracks: Array = _tracks_of_shape(anim, shape)
	var matching: Array[int] = tracks[0]
	if matching.is_empty():
		var held: PackedStringArray = tracks[1]
		return scene.refuse(_no_such_track(animation_name, shape, held))
	var calling: Array = _keys_calling(anim, matching, method)
	if calling.is_empty():
		return scene.refuse(
			(
				"%s's method track on %s has no key calling %s. Its keys call %s."
				% [animation_name, node_path, method, ", ".join(_methods_called(anim, matching))]
			)
		)
	if not times.is_empty():
		var timed: Array = _keys_at(anim, calling, times)
		if timed[1] != "":
			var on: String = _track_on(node_path, property)
			return scene.refuse(
				"%s's %s track on %s %s" % [animation_name, track_type, on, timed[1]]
			)
		calling = timed[0]
	var gone: Array[int] = _remove_calling(anim, calling)
	var keys: int = gone[0]
	var tracks_removed: int = gone[1]

	var at: String = scene.path_of(player)
	var left: int = anim.get_track_count()
	var keys_left: int = _key_total(anim)
	var check: Callable = func(saved: Node) -> String:
		var copy: AnimationPlayer = saved.get_node_or_null(at) as AnimationPlayer
		if copy == null or not copy.has_animation(StringName(animation_name)):
			return "%s would not be in the scene when it loads." % animation_name
		var loaded: Animation = copy.get_animation(StringName(animation_name))
		if loaded.get_track_count() != left or _key_total(loaded) != keys_left:
			return "the track would still be in %s when the scene loads." % animation_name
		return ""
	var answer: Dictionary = {
		"ok": true,
		"animationName": animation_name,
		"removed": _removed_track(shape, method),
		"tracksRemoved": tracks_removed,
		"keysRemoved": keys,
		"tracks": left,
	}
	var files: Dictionary = homes[1]
	return _finish(scene, check, files, answer)


static func _keys_calling(anim: Animation, matching: Array[int], method: String) -> Array:
	var calling: Array = []
	for index: int in matching:
		if method.is_empty():
			calling.append([index, -1])
			continue
		for key: int in anim.track_get_key_count(index):
			if str(anim.method_track_get_name(index, key)) == method:
				calling.append([index, key])
	return calling


static func _times_of(given: Variant) -> Variant:
	var times: Array = []
	if given == null:
		return times
	if not given is Array:
		return "times is a list of the key times to remove, in seconds"
	var listed: Array = given
	if listed.is_empty():
		return "times is a list of the key times to remove, in seconds"
	for time: Variant in listed:
		if not (time is float or time is int):
			return "times holds %s, which is not a number of seconds" % str(time)
		times.append(GdhRead.as_float(time))
	return times


static func _keys_at(anim: Animation, calling: Array, times: Array) -> Array:
	var at: Array = []
	var held: PackedStringArray = []
	var missed: Array = times.duplicate()
	for pair: Array in calling:
		var index: int = pair[0]
		for key: int in anim.track_get_key_count(index):
			if pair[1] >= 0 and key != pair[1]:
				continue
			var time: float = anim.track_get_key_time(index, key)
			var _listed: bool = held.append(str(GdhAnimationReads.held_seconds(time)))
			for given: float in times:
				if GdhAnimationReads.same_time(time, given):
					at.append([index, key])
					missed.erase(given)
					break
	if missed.is_empty():
		return [at, ""]
	var named: PackedStringArray = []
	for given: float in missed:
		var _named: bool = named.append(str(given))
	return [
		at,
		(
			"has no key at %s s. Its keys are at %s s. Nothing was removed."
			% [", ".join(named), ", ".join(held)]
		),
	]


static func _methods_called(anim: Animation, matching: Array[int]) -> PackedStringArray:
	var called: PackedStringArray = []
	for index: int in matching:
		for key: int in anim.track_get_key_count(index):
			var method: String = str(anim.method_track_get_name(index, key))
			if not called.has(method):
				var _added: bool = called.append(method)
	return called


static func _key_total(anim: Animation) -> int:
	var total: int = 0
	for track: int in anim.get_track_count():
		total += anim.track_get_key_count(track)
	return total


static func _track_shape(anim: Animation, index: int) -> Array:
	var path: NodePath = anim.track_get_path(index)
	return [
		GdhAnimationReads.TRACK_TYPE_NAMES.get(
			anim.track_get_type(index), str(anim.track_get_type(index))
		),
		str(path.get_concatenated_names()),
		str(path.get_concatenated_subnames()),
	]


func _keyframes(track: Dictionary) -> Array:
	var given: Variant = track.get("keyframes", [])
	if not given is Array:
		return [false, "track.keyframes must be a list."]
	var keyframes: Array = given
	var times: Dictionary = {}
	for index: int in keyframes.size():
		if not keyframes[index] is Dictionary:
			return [false, "keyframes[%d] is not an object with a time." % index]
		var keyframe: Dictionary = keyframes[index]
		var time: Variant = keyframe.get("time")
		if not (time is float or time is int):
			return [false, "keyframes[%d] has no time." % index]
		var seconds: float = GdhRead.as_float(time)
		if times.has(seconds):
			return [
				false,
				"keyframes[%d] and [%d] are both at %s seconds." % [times[seconds], index, seconds],
			]
		times[seconds] = index
	return [true, keyframes]


func _key_values(target: Node, prop_name: String, keyframes: Array) -> Array:
	var base: String = prop_name.get_slice(":", 0)
	var declared: Dictionary = _properties.declaration(target, base)
	if declared.is_empty():
		return [false, GdhPropertyValues.no_property(target, base)]
	var values: Array = []
	for index: int in keyframes.size():
		var keyframe: Dictionary = keyframes[index]
		var raw: Variant = keyframe.get("value")
		if base != prop_name:
			var component: Variant = _properties.parse(raw, TYPE_FLOAT)
			if not component is float:
				return [
					false, "keyframes[%d].value keys %s, which is a number." % [index, prop_name],
				]
			values.append(component)
			continue
		var value: Array = _properties.value_for(target, declared, raw)
		if not value[0]:
			return [false, "keyframes[%d]: %s" % [index, value[1]]]
		values.append(value[1])
	return [true, values]


class GdhTrackPlan:
	var refusal: String = ""
	var keys: Array = []
	var method_found: Variant = null
	var misfit: String = ""
	var kind: Animation.TrackType = Animation.TYPE_VALUE
	var path: NodePath = NodePath()
	var update: int = -1
	var interpolation: int = -1
