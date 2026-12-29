extends RefCounted

signal _done

const GdhQueries = preload("runtime_queries.gd")
const GdhRead = preload("reading.gd")
const MOST_FRAMES: int = 36000
const MOST_SECONDS: int = 120
const SLOWEST: int = 5
const KINDS_NAMED: int = 3

var _host: Node
var _frozen: Callable
var _recording: bool = false
var _wanted_frames: int = 0
var _wanted_usec: int = 0
var _started: int = 0
var _last: int = 0
var _first_physics: int = 0
var _physics_steps: int = 0
var _nodes_added: int = 0
var _nodes_removed: int = 0
var _objects: int = 0
var _memory: int = 0
var _frozen_usec: int = 0
var _own_usec: int = 0
var _kinds: Dictionary[String, int] = {}
var _times: PackedInt64Array = PackedInt64Array()
var _slowest: Array[Dictionary] = []


func _init(host: Node, frozen: Callable) -> void:
	_host = host
	_frozen = frozen


func record(params: Dictionary) -> Dictionary:
	if _recording:
		return _refused("A recording is still running: collect it with runtime_invoke result first")
	if params.has("frames") == params.has("seconds"):
		return _refused("A recording takes frames or seconds, one of the two")
	var seconds: float = GdhRead.as_float(params.get("seconds", 0.0))
	_wanted_frames = GdhRead.as_int(params.get("frames", 0))
	if params.has("seconds") and (seconds <= 0.0 or seconds > MOST_SECONDS):
		var taken: String = "seconds is %s, and it takes over 0 and at most %d"
		return _refused(taken % [seconds, MOST_SECONDS])
	if params.has("frames") and (_wanted_frames < 1 or _wanted_frames > MOST_FRAMES):
		return _refused("frames is %d, and it takes 1 to %d" % [_wanted_frames, MOST_FRAMES])
	_wanted_usec = roundi((seconds if params.has("seconds") else float(MOST_SECONDS)) * 1_000_000.0)

	_recording = true
	_times = PackedInt64Array()
	_slowest = []
	_frozen_usec = 0
	_last = 0
	_started = Time.get_ticks_usec()
	var memory_start: int = _memory_now()
	_clear_frame()
	var tree: SceneTree = _host.get_tree()
	var _passed: int = tree.process_frame.connect(_on_process_frame)
	var _ticked: int = tree.physics_frame.connect(_on_physics_frame)
	var _added: int = tree.node_added.connect(_on_node_added)
	var _removed: int = tree.node_removed.connect(_on_node_removed)
	await _done
	tree.process_frame.disconnect(_on_process_frame)
	tree.physics_frame.disconnect(_on_physics_frame)
	tree.node_added.disconnect(_on_node_added)
	tree.node_removed.disconnect(_on_node_removed)
	_recording = false
	return _answer(memory_start)


func leave_out(usec: int) -> void:
	_own_usec += usec


func _answer(memory_start: int) -> Dictionary:
	var sorted: PackedInt64Array = _times.duplicate()
	sorted.sort()
	var recorded_usec: int = 0
	for one: int in sorted:
		recorded_usec += one
	var answer: Dictionary = {
		"type": "frame_record",
		"seconds": recorded_usec / 1_000_000.0,
		"frames": sorted.size(),
		"frame_time_median": _ranked(sorted, 0.5),
		"frame_time_p99": _ranked(sorted, 0.99),
		"frame_time_worst": _ranked(sorted, 1.0),
		"max_fps": Engine.max_fps,
		"vsync": GdhQueries.vsync(),
		"memory_static_start": memory_start,
		"memory_static_end": _memory_now(),
		"slowest": _slowest,
	}
	var notes: PackedStringArray = []
	if DisplayServer.get_name() == "headless":
		var _headless: bool = notes.push_back(
			"Headless run: nothing is drawn, so these times hold no rendering and no display wait."
		)
	if OS.low_processor_usage_mode:
		var _sleeping: bool = notes.push_back(
			"low_processor_usage_mode is on, so the game sleeps between frames."
		)
	if _frozen_usec > 0:
		answer["frozen_seconds_left_out"] = _frozen_usec / 1_000_000.0
	if _wanted_frames > sorted.size():
		var _short: bool = notes.push_back(
			"Stopped after %d seconds, before %d frames had run." % [MOST_SECONDS, _wanted_frames]
		)
	if not notes.is_empty():
		answer["note"] = " ".join(notes)
	return answer


func _on_physics_frame() -> void:
	if _physics_steps == 0:
		_first_physics = Time.get_ticks_usec()
	_physics_steps += 1


func _on_process_frame() -> void:
	var now: int = Time.get_ticks_usec()
	var frozen: bool = _frozen.call()
	if _last > 0:
		if frozen:
			_frozen_usec += now - _last
		else:
			_keep_frame(now)
	_last = now
	_clear_frame()
	var full: bool = _wanted_frames > 0 and _times.size() >= _wanted_frames
	if full or now - _started >= _wanted_usec:
		_done.emit()


func _keep_frame(now: int) -> void:
	var took: int = maxi(now - _last - _own_usec, 0)
	var _pushed: bool = _times.push_back(took)
	var at: int = 0
	while (at < _slowest.size()
			and GdhRead.as_float(_slowest[at]["frame_time"]) * 1_000_000.0 >= took):
		at += 1
	if at >= SLOWEST:
		return
	var frame: Dictionary = {
		"at": (now - _started) / 1_000_000.0,
		"frame_time": took / 1_000_000.0,
		"physics_steps": _physics_steps,
		"physics_time": (now - _first_physics) / 1_000_000.0 if _physics_steps > 0 else 0.0,
		"nodes_added": _nodes_added,
		"nodes_removed": _nodes_removed,
		"objects_change": _objects_now() - _objects,
		"memory_change": _memory_now() - _memory,
	}
	if not _kinds.is_empty():
		frame["added"] = _most_added()
	var _inserted: int = _slowest.insert(at, frame)
	if _slowest.size() > SLOWEST:
		_slowest.remove_at(SLOWEST)


func _most_added() -> Dictionary:
	var kinds: Array[String] = _kinds.keys()
	kinds.sort_custom(func(a: String, b: String) -> bool: return _kinds[a] > _kinds[b])
	var most: Dictionary = {}
	for kind: String in kinds.slice(0, KINDS_NAMED):
		most[kind] = _kinds[kind]
	return most


func _clear_frame() -> void:
	_own_usec = 0
	_physics_steps = 0
	_nodes_added = 0
	_nodes_removed = 0
	_kinds.clear()
	_objects = _objects_now()
	_memory = _memory_now()


func _on_node_added(node: Node) -> void:
	_nodes_added += 1
	var kind: String = node.scene_file_path
	if kind.is_empty():
		kind = node.get_class()
	_kinds[kind] = _kinds.get(kind, 0) + 1


func _on_node_removed(_node: Node) -> void:
	_nodes_removed += 1


static func _ranked(sorted: PackedInt64Array, share: float) -> Variant:
	if sorted.is_empty():
		return null
	return sorted[maxi(ceili(share * sorted.size()) - 1, 0)] / 1_000_000.0


static func _memory_now() -> int:
	return int(Performance.get_monitor(Performance.MEMORY_STATIC))


static func _objects_now() -> int:
	return int(Performance.get_monitor(Performance.OBJECT_COUNT))


static func _refused(message: String) -> Dictionary:
	return { "type": "error", "message": message }
