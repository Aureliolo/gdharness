extends RefCounted

const GdhFrames = preload("runtime_frames.gd")
const GdhPaths = preload("runtime_paths.gd")
const GdhRead = preload("reading.gd")
const GdhRefusals = preload("runtime_refusals.gd")
const GdhScreen = preload("runtime_screen.gd")
const GdhSteps = preload("runtime_path_steps.gd")
const GdhTree = preload("runtime_tree.gd")
const GdhValues = preload("runtime_values.gd")
const GdhWords = preload("runtime_words.gd")
const READ_LIMIT: int = 500

var _host: Node
var _values: GdhValues
var _frames: GdhFrames


func _init(host: Node, values: GdhValues, frames: GdhFrames) -> void:
	_host = host
	_values = values
	_frames = frames


func read_text(params: Dictionary) -> Dictionary:
	var root_path: String = str(params.get("root", "/root"))
	var include_hidden: bool = GdhRead.as_bool(params.get("include_hidden", false))
	var limit: int = GdhRead.as_int(params.get("limit", READ_LIMIT), READ_LIMIT)
	if limit < 1 or limit > GdhTree.LIMIT_CEILING:
		return {
			"type": "error",
			"message": "limit is from 1 to %d, and %d was asked for" % [
				GdhTree.LIMIT_CEILING,
				limit,
			],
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
	if include_hidden or GdhScreen.shown(node):
		var said: Array[String] = GdhWords.lines_said_by(node)
		var original: Node = GdhWords.copied_from(node) if not said.is_empty() else null
		if original != null and (include_hidden or GdhScreen.readable(original)):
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
