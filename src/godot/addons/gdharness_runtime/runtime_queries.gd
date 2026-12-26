extends RefCounted

const GdhCallErrors = preload("call_errors.gd")
const GdhFrames = preload("runtime_frames.gd")
const GdhPaths = preload("runtime_paths.gd")
const GdhRead = preload("reading.gd")
const GdhRefusals = preload("runtime_refusals.gd")
const GdhSays = preload("runtime_says.gd")
const GdhScreen = preload("runtime_screen.gd")
const GdhSteps = preload("runtime_path_steps.gd")
const GdhValues = preload("runtime_values.gd")
const GdhWords = preload("runtime_words.gd")
const FIND_LIMIT: int = 100
const FILTERS: PackedStringArray = ["class", "script", "name", "group", "says"]
const READ_LIMIT: int = 500
const LIMIT_CEILING: int = 5000

var _host: Node
var _values: GdhValues
var _frames: GdhFrames


func _init(host: Node, values: GdhValues, frames: GdhFrames) -> void:
	_host = host
	_values = values
	_frames = frames


func get_tree(params: Dictionary) -> Dictionary:
	var root_path: String = str(params.get("root", "/root"))
	var max_depth: int = GdhRead.as_int(params.get("depth", 3), 3)
	var include_properties: bool = GdhRead.as_bool(params.get("include_properties", false))
	var named: Array[String] = []
	var listed: Variant = params.get("properties", [])
	if listed is Array:
		for each: Variant in listed:
			named.append(str(each))
	else:
		return { "type": "error", "message": "properties must be a list of property names" }

	var reached: Dictionary = GdhValues.node_at(_host.get_tree().root, root_path)
	if reached.has("message"):
		return reached
	var root: Node = reached["node"]

	var scene: Node = _host.get_tree().current_scene
	var showing: Variant = null
	if scene != null:
		showing = { "path": str(scene.get_path()), "file": scene.scene_file_path }
	return {
		"type": "tree",
		"root": _serialize_node_tree(root, 0, max_depth, include_properties, named),
		"current_scene": showing,
	}


func find_nodes(params: Dictionary) -> Dictionary:
	var find: GdhFind = GdhFind.new(params)
	var refused: Dictionary = _find_refusal(find)
	if refused.has("message"):
		return refused

	var reached: Dictionary = GdhValues.node_at(_host.get_tree().root, find.root_path)
	if reached.has("message"):
		return reached
	var root: Node = reached["node"]
	_walk_find(root, find)
	return _find_answer(find)


func _find_refusal(find: GdhFind) -> Dictionary:
	if find.limit < 1 or find.limit > LIMIT_CEILING:
		return {
			"type": "error",
			"message": "limit is from 1 to %d, and %d was asked for" % [LIMIT_CEILING, find.limit],
		}

	if not _anything_asked(find.wanted):
		return {
			"type": "error", "message": "find_nodes needs at least one of " + ", ".join(FILTERS),
		}
	if not find.wanted["name"].is_empty() and find.names.is_empty():
		var bars_only: String = (
			'name "%s" is only bars, so it names no node. Write the names between them'
		)
		return { "type": "error", "message": bars_only % find.wanted["name"] }
	return {}


func _walk_find(root: Node, find: GdhFind) -> void:
	var pending: Array[Node] = [root]
	while not pending.is_empty():
		var node: Node = pending.pop_front()
		if _tally(node, find):
			break
		var children: Array[Node] = node.get_children(true)
		for index: int in range(children.size() - 1, -1, -1):
			pending.push_front(children[index])


func _tally(node: Node, find: GdhFind) -> bool:
	var rest: bool = _matches_apart_from_name(node, find.wanted)
	if rest and _named(node, find.names):
		return _tally_match(node, find)
	if rest and _contains_any(str(node.name), find.plain_names):
		if find.include_hidden or readable(node):
			find.nearly += 1
		else:
			find.nearly_hidden += 1
	elif (
		not find.widened_says.is_empty()
		and _named(node, find.names)
		and _matches_apart_from_name(node, find.widened)
	):
		if find.include_hidden or readable(node):
			find.nearly_said += 1
		else:
			find.nearly_said_hidden += 1
	return false


func _tally_match(node: Node, find: GdhFind) -> bool:
	if not find.include_hidden and not shown(node):
		find.hidden += 1
	elif not find.include_hidden and not GdhScreen.in_view(node):
		find.out_of_view += 1
	elif find.found.size() >= find.limit:
		find.truncated = true
		return true
	else:
		find.found.append(_found(node, find.wanted_property))
		find.found_nodes.append(node)
	return false


func _find_answer(find: GdhFind) -> Dictionary:
	var answer: Dictionary = {
		"type": "nodes",
		"count": find.found.size(),
		"truncated": find.truncated,
		"nodes": find.found,
	}
	var notes: Array[String] = []
	for line: String in [_copies_note(find, answer), _near_name_note(find), _near_says_note(find)]:
		if not line.is_empty():
			notes.append(line)
	notes.append_array(_left_out_notes(find, answer))
	if not notes.is_empty():
		answer["note"] = ". ".join(notes) + "."
	return answer


func _copies_note(find: GdhFind, answer: Dictionary) -> String:
	var found: Array[Dictionary] = find.found
	var copies: int = 0
	for index: int in range(find.found_nodes.size()):
		var at: int = -1
		for original: Node in GdhWords.copied_through(find.found_nodes[index]):
			var matched: int = find.found_nodes.find(original)
			if matched != -1:
				at = matched
		if at != -1:
			found[index]["copyOf"] = found[at]["path"]
			copies += 1
	if copies == 0:
		return ""
	answer["distinct"] = found.size() - copies
	return (
		(
			"%d of the %d matches %s drawn under a match saying the same words, as an "
			+ "outline or a glow is drawn, and %s it under copyOf: %d distinct"
		)
		% [
			copies,
			found.size(),
			"is a copy" if copies == 1 else "are copies",
			"names" if copies == 1 else "name",
			found.size() - copies,
		]
	)


func _near_name_note(find: GdhFind) -> String:
	if not find.found.is_empty() or find.nearly + find.nearly_hidden == 0:
		return ""
	var named_near: int = find.nearly if find.nearly > 0 else find.nearly_hidden
	var holding: String = "names contain" if named_near > 1 else "name contains"
	var near_words: Array[String] = []
	for named: String in find.plain_names:
		near_words.append('"%s"' % named)
	var opened: Array[String] = []
	for named: String in find.names:
		opened.append("*%s*" % named if GdhSays.is_plain(named) else named)
	return (
		(
			"name is matched as a glob against the whole name. %d %snode %s %s, which "
			+ '"%s"%s would find'
		)
		% [
			named_near,
			"" if find.nearly > 0 else "hidden or out-of-view ",
			holding,
			" or ".join(PackedStringArray(near_words)),
			GdhSays.joined_at_bars(opened),
			"" if find.nearly > 0 else " with includeHidden true",
		]
	)


func _near_says_note(find: GdhFind) -> String:
	if not find.found.is_empty() or find.nearly_said + find.nearly_said_hidden == 0:
		return ""
	var said_near: int = find.nearly_said if find.nearly_said > 0 else find.nearly_said_hidden
	return (
		(
			"says with a wildcard is matched as a glob against a node\'s whole text. "
			+ '"%s"%s would find %d %snode%s'
		)
		% [
			find.widened_says,
			"" if find.nearly_said > 0 else " with includeHidden true",
			said_near,
			"" if find.nearly_said > 0 else "hidden or out-of-view ",
			"" if said_near == 1 else "s",
		]
	)


func _left_out_notes(find: GdhFind, answer: Dictionary) -> Array[String]:
	var notes: Array[String] = []
	if find.hidden > 0:
		answer["hidden"] = find.hidden
		notes.append(
			(
				"%d matching node%s hidden and left out. includeHidden true answers with them too"
				% [find.hidden, "" if find.hidden == 1 else "s"]
			)
		)
	if find.out_of_view > 0:
		answer["out_of_view"] = find.out_of_view
		notes.append(
			(
				(
					"%d matching node%s drawn outside the viewport or scrolled out of a "
					+ "ScrollContainer and left out. includeHidden true answers with them too"
				)
				% [find.out_of_view, "" if find.out_of_view == 1 else "s"]
			)
		)
	return notes


static func shown(node: Node) -> bool:
	var item: CanvasItem = node as CanvasItem
	if item != null:
		return item.is_visible_in_tree() and _on_a_shown_canvas(item)
	var spatial: Node3D = node as Node3D
	if spatial != null:
		return spatial.is_visible_in_tree() and _in_shown_windows(spatial)
	var layer: CanvasLayer = node as CanvasLayer
	if layer != null:
		return layer.visible and _in_shown_windows(layer)
	var window: Window = node as Window
	if window != null:
		return window.visible and _in_shown_windows(window.get_parent())
	var parent: Node = node.get_parent()
	return parent == null or shown(parent)


static func readable(node: Node) -> bool:
	return shown(node) and GdhScreen.in_view(node)


static func _on_a_shown_canvas(item: CanvasItem) -> bool:
	var walk: Node = item.get_parent()
	while walk != null:
		var layer: CanvasLayer = walk as CanvasLayer
		if layer != null:
			return layer.visible and _in_shown_windows(layer)
		if walk is Viewport:
			return _in_shown_windows(walk)
		walk = walk.get_parent()
	return true


static func _in_shown_windows(node: Node) -> bool:
	var walk: Node = node
	while walk != null:
		var window: Window = walk as Window
		if window != null and not window.visible:
			return false
		walk = walk.get_parent()
	return true


func _found(node: Node, wanted_property: String) -> Dictionary:
	var entry: Dictionary = _serialize_node(node, false)
	if wanted_property.is_empty():
		return entry
	entry["property"] = wanted_property
	var made: GdhCallErrors.GdhCollected = GdhCallErrors.GdhCollected.new()
	var before: GdhCallErrors.GdhCollected = GdhCallErrors.bind(made)
	_read_found(entry, node, wanted_property)
	var _rebound: GdhCallErrors.GdhCollected = GdhCallErrors.bind(before)
	GdhCallErrors.attach(entry, made)
	return entry


func _read_found(entry: Dictionary, node: Node, wanted_property: String) -> void:
	var reached: Dictionary = GdhPaths.walk_to(node, str(entry["path"]), wanted_property)
	if reached.has("message"):
		entry["has_property"] = false
		return
	var holder: Variant = reached["holder"]
	var named: String = reached["name"]
	var has: bool = GdhPaths.can_read(holder, named)
	entry["has_property"] = has
	if has:
		entry["value"] = _values.serialize(GdhPaths.read_under(holder, named))


static func _anything_asked(wanted: Dictionary[String, String]) -> bool:
	for filter: String in wanted:
		if not wanted[filter].is_empty():
			return true
	return false


static func _named(node: Node, names: Array[String]) -> bool:
	if names.is_empty():
		return true
	var called: String = str(node.name)
	for pattern: String in names:
		if called.matchn(pattern):
			return true
	return false


static func _contains_any(called: String, words: Array[String]) -> bool:
	for word: String in words:
		if called.containsn(word):
			return true
	return false


func _matches_apart_from_name(node: Node, wanted: Dictionary[String, String]) -> bool:
	if not wanted["group"].is_empty() and not node.is_in_group(wanted["group"]):
		return false
	if not wanted["says"].is_empty() and not GdhSays.says(node, wanted["says"]):
		return false
	var script: Variant = node.get_script()
	if not wanted["script"].is_empty():
		if not script is Script:
			return false
		var attached: Script = script
		if attached.resource_path != wanted["script"]:
			return false
	if not wanted["class"].is_empty() and not node.is_class(wanted["class"]):
		if not script is Script:
			return false
		var attached: Script = script
		if not _script_is(attached, wanted["class"]):
			return false
	return true


static func _script_is(attached: Script, wanted: String) -> bool:
	var walk: Script = attached
	while walk != null:
		if walk.get_global_name() == wanted:
			return true
		walk = walk.get_base_script()
	return false


func read_text(params: Dictionary) -> Dictionary:
	var root_path: String = str(params.get("root", "/root"))
	var include_hidden: bool = GdhRead.as_bool(params.get("include_hidden", false))
	var limit: int = GdhRead.as_int(params.get("limit", READ_LIMIT), READ_LIMIT)
	if limit < 1 or limit > LIMIT_CEILING:
		return {
			"type": "error",
			"message": "limit is from 1 to %d, and %d was asked for" % [LIMIT_CEILING, limit],
		}

	var reached: Dictionary = GdhValues.node_at(_host.get_tree().root, root_path)
	if reached.has("message"):
		return reached
	var root: Node = reached["node"]

	var lines: Array[String] = []
	var tally: Dictionary[String, int] = { "omitted": 0, "out_of_view": 0, "copies": 0 }
	_read_into(root, include_hidden, limit, lines, tally)
	var answer: Dictionary = {
		"type": "text",
		"root": root_path,
		"lines": lines,
		"count": lines.size(),
		"truncated": tally["omitted"] > 0,
		"omitted": tally["omitted"],
	}
	var notes: Array[String] = []
	if tally["out_of_view"] > 0:
		answer["out_of_view"] = tally["out_of_view"]
		(
			notes
			.append(
				(
					(
						"%d line%s drawn outside the viewport or scrolled out of a "
						+ "ScrollContainer, where the player cannot read them, left out. "
						+ "includeHidden true answers with them too"
					)
					% [tally["out_of_view"], "" if tally["out_of_view"] == 1 else "s"]
				)
			)
		)
	if tally["copies"] > 0:
		answer["copies"] = tally["copies"]
		(
			notes
			.append(
				(
					(
						"%d line%s drawn as a copy under a node saying the same words, as an "
						+ "outline or a glow is drawn, read once with the words %s"
					)
					% [
						tally["copies"],
						"" if tally["copies"] == 1 else "s",
						"it copies" if tally["copies"] == 1 else "they copy",
					]
				)
			)
		)
	if not notes.is_empty():
		answer["note"] = ". ".join(notes) + "."
	return answer


func _read_into(
	node: Node, include_hidden: bool, most: int, into: Array[String], tally: Dictionary[String, int]
) -> void:
	if include_hidden or shown(node):
		var said: Array[String] = GdhWords.lines_said_by(node)
		var original: Node = GdhWords.copied_from(node) if not said.is_empty() else null
		if original != null and (include_hidden or readable(original)):
			tally["copies"] += said.size()
		elif not include_hidden and not GdhScreen.in_view(node):
			tally["out_of_view"] += said.size()
		else:
			for line: String in said:
				if into.size() < most:
					into.append(line)
				else:
					tally["omitted"] += 1
	for child: Node in node.get_children(true):
		_read_into(child, include_hidden, most, into, tally)


func get_rect(params: Dictionary) -> Dictionary:
	var node_path: String = str(params.get("path", ""))
	if node_path.is_empty():
		return { "type": "error", "message": "Node path required" }

	var standing: Dictionary = GdhValues.node_at(_host.get_tree().root, node_path)
	if standing.has("message"):
		return standing
	var node: Node = standing["node"]

	if node is Control:
		var control: Control = node
		var canvas_rect: Rect2 = control.get_global_rect()
		var answer: Dictionary = {
			"type": "rect",
			"path": node_path,
			"visible": control.is_visible_in_tree(),
			"in_view": GdhScreen.in_view(control),
			"canvas": _values.serialize(canvas_rect),
			"window":
			_values.serialize(
				GdhScreen.rect_in_window(
					control.get_viewport(),
					control.get_global_transform_with_canvas() * Rect2(Vector2.ZERO, control.size)
				)
			),
		}
		# Loaded here, since runtime_targets preloads this script.
		if answer["visible"] and answer["in_view"]:
			var own: Script = get_script()
			var targets: GDScript = load(
				own.resource_path.get_base_dir().path_join("runtime_targets.gd")
			)
			var over: Variant = targets.call("drawn_over", control)
			if over is Node:
				var cover: Node = over
				answer["drawn_over"] = str(cover.get_path())
		return answer
	if node is Node2D:
		var item: Node2D = node
		var canvas_position: Vector2 = item.get_global_transform_with_canvas().origin
		var window_position: Vector2 = GdhScreen.in_window(item.get_viewport(), canvas_position)
		var at: Dictionary = {
			"type": "point",
			"path": node_path,
			"visible": item.is_visible_in_tree(),
			"canvas": _values.serialize(canvas_position),
			"window": _values.serialize(window_position),
		}
		for local: Rect2 in _drawn_rect(item):
			var covered: Rect2 = item.get_global_transform_with_canvas() * local
			at["covers"] = {
				"canvas": _values.serialize(covered),
				"window": _values.serialize(GdhScreen.rect_in_window(item.get_viewport(), covered)),
			}
		return at
	if node is Node3D:
		var spatial: Node3D = node
		return _in_the_frame(node_path, spatial)
	return {
		"type": "error",
		"message": "%s is a %s, which has no place on screen" % [node_path, node.get_class()],
	}


static func _drawn_rect(item: Node2D) -> Array[Rect2]:
	var drawn: Array[Rect2] = []
	var sprite: Sprite2D = item as Sprite2D
	if sprite != null:
		if sprite.texture != null:
			drawn.append(sprite.get_rect())
		return drawn
	var shaped: CollisionShape2D = item as CollisionShape2D
	if shaped != null:
		if shaped.shape != null:
			drawn.append(shaped.shape.get_rect())
		return drawn
	var points: PackedVector2Array = []
	var offset: Vector2 = Vector2.ZERO
	if item is Polygon2D:
		var polygon: Polygon2D = item
		points = polygon.polygon
		offset = polygon.offset
	elif item is CollisionPolygon2D:
		var outline: CollisionPolygon2D = item
		points = outline.polygon
	elif item is Line2D:
		var line: Line2D = item
		points = line.points
	if points.is_empty():
		return drawn
	var bounds: Rect2 = Rect2(points[0] + offset, Vector2.ZERO)
	for point: Vector2 in points:
		bounds = bounds.expand(point + offset)
	drawn.append(bounds)
	return drawn


func _in_the_frame(node_path: String, item: Node3D) -> Dictionary:
	var found: Dictionary = in_frame(item)
	if found.is_empty():
		return {
			"type": "error",
			"message":
			"%s is not in a viewport with a current Camera3D, so nothing is drawing it" % node_path,
		}

	var drawn_in: Viewport = item.get_viewport()
	var answer: Dictionary = {
		"type": "point",
		"path": node_path,
		"visible": item.is_visible_in_tree(),
		"camera": found["camera"],
		"behind_camera": found["behind"],
	}
	if found.has("aim"):
		var aim: Vector2 = found["aim"]
		answer["canvas"] = _values.serialize(aim)
		answer["window"] = _values.serialize(GdhScreen.in_window(drawn_in, aim))
	if found.has("rect"):
		var covered: Rect2 = found["rect"]
		answer["covers"] = {
			"canvas": _values.serialize(covered),
			"window": _values.serialize(GdhScreen.rect_in_window(drawn_in, covered)),
		}
	return answer


static func in_frame(item: Node3D) -> Dictionary:
	var viewport: Viewport = item.get_viewport()
	if viewport == null:
		return {}
	var camera: Camera3D = viewport.get_camera_3d()
	if camera == null:
		return {}

	var origin: Vector3 = item.global_transform.origin
	var found: Dictionary = {
		"camera": str(camera.get_path()), "behind": camera.is_position_behind(origin),
	}
	var box: AABB = drawn_box(item)
	var draws: bool = box.size != Vector3.ZERO
	var middle: Vector3 = box.get_center() if draws else origin
	if not camera.is_position_behind(middle):
		found["aim"] = camera.unproject_position(middle)
	if draws:
		found.merge(_around(box, camera))
	return found


static func _around(box: AABB, camera: Camera3D) -> Dictionary:
	var seen: Rect2 = Rect2()
	for index: int in 8:
		var corner: Vector3 = box.get_endpoint(index)
		if camera.is_position_behind(corner):
			return {}
		var point: Vector2 = camera.unproject_position(corner)
		seen = Rect2(point, Vector2.ZERO) if index == 0 else seen.expand(point)
	return { "rect": seen }


static func drawn_box(item: Node3D) -> AABB:
	var merged: AABB = AABB()
	var found: bool = false
	var pending: Array[Node] = [item]
	while not pending.is_empty():
		var node: Node = pending.pop_back()
		var visual: VisualInstance3D = node as VisualInstance3D
		if visual != null and visual.is_visible_in_tree():
			var box: AABB = visual.global_transform * visual.get_aabb()
			merged = box if not found else merged.merge(box)
			found = true
		for child: Node in node.get_children(true):
			pending.push_back(child)
	return merged


func get_property(params: Dictionary) -> Dictionary:
	var node_path: String = str(params.get("path", ""))
	var property: String = str(params.get("property", ""))

	if node_path.is_empty() or property.is_empty():
		return { "type": "error", "message": "Node path and property required" }

	var calls: PackedStringArray = []
	for step: String in GdhSteps.steps_of(property):
		if not GdhSteps.method_of(step).is_empty():
			var _added: bool = calls.push_back(GdhSteps.method_of(step))
	var standing: Dictionary = GdhValues.target_at(_host.get_tree().root, node_path, true, calls)
	if standing.has("message"):
		return standing
	var target: Object = standing["object"]

	var reached: Dictionary = GdhPaths.walk_to(target, node_path, property)
	if reached.has("message"):
		return reached

	var holder: Variant = reached["holder"]
	var named: String = reached["name"]
	if not GdhPaths.can_read(holder, named):
		return {
			"type": "error",
			"message": GdhRefusals.nothing_there(holder, named, str(reached["called"])),
		}

	return {
		"type": "property",
		"path": node_path,
		"property": property,
		"value": _values.serialize(GdhPaths.read_under(holder, named)),
	}


static func _vsync() -> String:
	if DisplayServer.get_name() == "headless":
		return "none, headless"
	match DisplayServer.window_get_vsync_mode():
		DisplayServer.VSYNC_DISABLED:
			return "disabled"
		DisplayServer.VSYNC_ADAPTIVE:
			return "adaptive"
		DisplayServer.VSYNC_MAILBOX:
			return "mailbox"
		_:
			return "enabled"


func get_metrics(params: Dictionary) -> Dictionary:
	var metrics: Array = params.get("metrics", [])
	var timed: int = _frames.usec.size()
	var total_usec: int = 0
	var slowest_usec: int = 0
	for one: int in _frames.usec:
		total_usec += one
		slowest_usec = maxi(slowest_usec, one)
	var steps: int = 0
	for one: int in _frames.physics:
		steps += one
	var frame_time: Variant = null
	var frame_time_max: Variant = null
	var physics_steps_per_second: Variant = null
	if timed > 0:
		frame_time = float(total_usec) / timed / 1_000_000.0
		frame_time_max = slowest_usec / 1_000_000.0
		if total_usec > 0:
			physics_steps_per_second = steps * 1_000_000.0 / total_usec
	var all: Dictionary = {
		"fps": Engine.get_frames_per_second(),
		"frame_time": frame_time,
		"frame_time_max": frame_time_max,
		"frames_timed": timed,
		"process_frames": Engine.get_process_frames(),
		"physics_frames": Engine.get_physics_frames(),
		"physics_steps_per_second": physics_steps_per_second,
		"physics_ticks_per_second": Engine.physics_ticks_per_second,
		"max_physics_steps_per_frame": Engine.max_physics_steps_per_frame,
		"time_scale": Engine.time_scale,
		"process_time_max": Performance.get_monitor(Performance.TIME_PROCESS),
		"physics_time": Performance.get_monitor(Performance.TIME_PHYSICS_PROCESS),
		"vsync": _vsync(),
		"max_fps": Engine.max_fps,
		"memory_static": Performance.get_monitor(Performance.MEMORY_STATIC),
		"memory_static_max": Performance.get_monitor(Performance.MEMORY_STATIC_MAX),
		"object_count": Performance.get_monitor(Performance.OBJECT_COUNT),
		"object_resource_count": Performance.get_monitor(Performance.OBJECT_RESOURCE_COUNT),
		"object_node_count": Performance.get_monitor(Performance.OBJECT_NODE_COUNT),
		"object_orphan_node_count": Performance.get_monitor(Performance.OBJECT_ORPHAN_NODE_COUNT),
		"render_total_objects": Performance.get_monitor(Performance.RENDER_TOTAL_OBJECTS_IN_FRAME),
		"render_total_primitives":
		Performance.get_monitor(Performance.RENDER_TOTAL_PRIMITIVES_IN_FRAME),
		"render_total_draw_calls":
		Performance.get_monitor(Performance.RENDER_TOTAL_DRAW_CALLS_IN_FRAME),
		"render_video_mem_used": Performance.get_monitor(Performance.RENDER_VIDEO_MEM_USED),
		"render_texture_mem_used": Performance.get_monitor(Performance.RENDER_TEXTURE_MEM_USED),
		"render_buffer_mem_used": Performance.get_monitor(Performance.RENDER_BUFFER_MEM_USED),
	}

	if metrics.is_empty():
		return { "type": "metrics", "data": all }

	var unknown: Array[String] = []
	var selected: Dictionary = {}
	for metric: Variant in metrics:
		if all.has(metric):
			selected[metric] = all[metric]
		else:
			unknown.append(str(metric))
	if not unknown.is_empty():
		return {
			"type": "error",
			"message":
			"Unknown metrics: %s. Available: %s" % [", ".join(unknown), ", ".join(all.keys())],
		}
	return { "type": "metrics", "data": selected }


func _serialize_node_tree(
	node: Node, depth: int, max_depth: int, include_properties: bool, named: Array[String]
) -> Dictionary:
	var result: Dictionary = _serialize_node(node, include_properties)
	if not named.is_empty():
		var made: GdhCallErrors.GdhCollected = GdhCallErrors.GdhCollected.new()
		var before: GdhCallErrors.GdhCollected = GdhCallErrors.bind(made)
		result["properties"] = _named_properties_of(node, str(result["path"]), named)
		var _rebound: GdhCallErrors.GdhCollected = GdhCallErrors.bind(before)
		GdhCallErrors.attach(result, made)

	if depth < max_depth:
		var children: Array = []
		for child: Node in node.get_children(true):
			children.append(
				_serialize_node_tree(child, depth + 1, max_depth, include_properties, named)
			)
		result["children"] = children
	else:
		var below: int = node.get_child_count(true)
		if below > 0:
			result["children_not_shown"] = below

	return result


func _named_properties_of(node: Node, path: String, named: Array[String]) -> Dictionary:
	var properties: Dictionary = {}
	for wanted: String in named:
		var reached: Dictionary = GdhPaths.walk_to(node, path, wanted)
		if reached.has("message"):
			continue
		var holder: Variant = reached["holder"]
		var name: String = reached["name"]
		if GdhPaths.can_read(holder, name):
			properties[wanted] = _values.serialize(GdhPaths.read_under(holder, name))
	return properties


func _serialize_node(node: Node, include_properties: bool) -> Dictionary:
	var result: Dictionary = {
		"name": node.name, "type": node.get_class(), "path": str(node.get_path()),
	}

	var script: Variant = node.get_script()
	if script is Script:
		var attached: Script = script
		result["script"] = attached.resource_path

	if include_properties:
		var properties: Dictionary = {}
		for prop: Dictionary in node.get_property_list():
			if prop["usage"] & (PROPERTY_USAGE_STORAGE | PROPERTY_USAGE_SCRIPT_VARIABLE):
				var property_name: String = prop["name"]
				if not property_name.begins_with("_"):
					properties[property_name] = _values.serialize(node.get(property_name))
		result["properties"] = properties

	return result


class GdhFind:
	extends RefCounted

	var root_path: String
	var wanted: Dictionary[String, String] = {}
	var wanted_property: String
	var include_hidden: bool
	var limit: int
	var names: Array[String]
	var plain_names: Array[String] = []
	var widened_says: String
	var widened: Dictionary[String, String] = {}
	var found: Array[Dictionary] = []
	var found_nodes: Array[Node] = []
	var truncated: bool = false
	var nearly: int = 0
	var nearly_said: int = 0
	var nearly_hidden: int = 0
	var nearly_said_hidden: int = 0
	var hidden: int = 0
	var out_of_view: int = 0

	func _init(params: Dictionary) -> void:
		root_path = str(params.get("root", "/root"))
		for filter: String in FILTERS:
			wanted[filter] = str(params.get(filter, ""))
		wanted_property = str(params.get("property", ""))
		include_hidden = GdhRead.as_bool(params.get("include_hidden", true), true)
		limit = GdhRead.as_int(params.get("limit", FIND_LIMIT), FIND_LIMIT)
		if not wanted["script"].is_empty() and not wanted["script"].begins_with("res://"):
			wanted["script"] = "res://" + wanted["script"]
		names = GdhSays.split_at_bars(wanted["name"])
		for named: String in names:
			if GdhSays.is_plain(named):
				plain_names.append(named)
		widened_says = GdhSays.widened(wanted["says"])
		for filter: String in wanted:
			widened[filter] = widened_says if filter == "says" else wanted[filter]
