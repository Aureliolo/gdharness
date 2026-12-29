extends "runtime_conditions.gd"

const MOST_WATCHES: int = 16
const MOST_CHANGES: int = 1000
const CALLS_NAMED: Dictionary[String, String] = {
	"set_property": "runtime_invoke set",
	"call_method": "runtime_invoke call",
	"run_code": "runtime_invoke run",
	"run_command": "runtime_invoke command",
	"click": "runtime_input click",
	"choose": "runtime_input choose",
	"inject_action": "runtime_input action",
	"inject_key": "runtime_input key",
	"inject_text": "runtime_input text",
	"inject_mouse_click": "runtime_input mouse_click",
	"inject_mouse_motion": "runtime_input mouse_motion",
	"inject_mouse_drag": "runtime_input mouse_drag",
	"inject_joypad_button": "runtime_input joypad_button",
	"inject_joypad_motion": "runtime_input joypad_motion",
}
const CALL_FIELDS: Array[String] = [
	"path", "method", "command", "property", "action", "keycode", "button", "pressed", "says",
]

var _watches: Dictionary[int, GdhWatch] = {}
var _traces: Dictionary[int, GdhTrace] = {}
var _next_watch: int = 1


func _watch_property(node_path: String, property: String) -> Dictionary:
	if node_path.is_empty():
		return { "type": "error", "message": "Node path required" }
	var standing: Dictionary = GdhValues.node_at(_host.get_tree().root, node_path)
	if standing.has("message"):
		return standing
	var node: Node = standing["node"]
	var watched: Dictionary = _watched(node, node_path, property, GdhCallErrors.bound())
	if watched.has("message"):
		return watched
	var trace: GdhTrace = GdhTrace.new(node, node_path, property)
	trace.see(0, 0, 0.0, watched["value"], _values)
	while _traces.size() >= MOST_WATCHES:
		var oldest: Variant = _traces.keys().min()
		var evicted: GdhTrace = _traces[oldest]
		evicted.collected = true
		var _gone: bool = _traces.erase(oldest)
	var id: int = _next_watch
	_next_watch += 1
	_traces[id] = trace
	# Deferred calls run after the frame's _process and before its tweens step, so the recording
	# starts in the frame it was armed in.
	_record.call_deferred(trace)
	return {
		"type": "watching",
		"watch": id,
		"path": node_path,
		"property": property,
		"value": _values.serialize(watched["value"]),
	}


func _record(trace: GdhTrace) -> void:
	var started: int = Time.get_ticks_msec()
	var given: float = _host.get_process_delta_time()
	var game_time: float = 0.0
	var frame: int = 0
	while not trace.collected:
		await _host.get_tree().process_frame
		if trace.collected:
			return
		frame += 1
		game_time += given
		given = _host.get_process_delta_time()
		var elapsed: int = Time.get_ticks_msec() - started
		var held: Object = trace.node.get_ref()
		var node: Node = held as Node
		if node == null:
			trace.ended = (
				"%s was freed %d frames after the watch was armed" % [trace.node_path, frame]
			)
			return
		var watched: Dictionary = _watched(node, trace.node_path, trace.property, trace.errors)
		if watched.has("message"):
			trace.ended = "%d frames after the watch was armed: %s" % [frame, watched["message"]]
			return
		trace.see(frame, elapsed, game_time, watched["value"], _values)
		trace.frames = frame
		trace.elapsed_ms = elapsed
		if elapsed >= CEILING_MSEC:
			trace.ended = (
				"recording stopped %d ms after the watch was armed, the longest a wait lasts"
				% elapsed
			)
			return


static func noted_call(command: String, params: Dictionary) -> Dictionary:
	var named: String = CALLS_NAMED.get(command, "")
	if named.is_empty():
		return {}
	var noted: Dictionary = { "call": named }
	for field: String in CALL_FIELDS:
		if params.has(field):
			noted[field] = params[field]
	return noted


func saw_call(command: String, params: Dictionary) -> void:
	var call_noted: Dictionary = noted_call(command, params)
	if call_noted.is_empty():
		return
	for trace: GdhTrace in _traces.values():
		if trace.collected or not trace.ended.is_empty():
			continue
		if trace.calls.size() >= MOST_CHANGES:
			trace.calls_dropped += 1
			continue
		var noted: Dictionary = { "frame": trace.frames }
		noted.merge(call_noted)
		trace.calls.append(noted)


func recorded(params: Dictionary) -> Dictionary:
	var id: int = GdhRead.as_int(params.get("watch", 0), 0)
	if _watches.has(id):
		return {
			"type": "error",
			"message":
			(
				"Watch %d records the signal %s of %s, and is collected with runtime_wait signal"
				% [id, _watches[id].signal_name, _watches[id].node_path]
			),
		}
	if not _traces.has(id):
		return {
			"type": "error",
			"message":
			(
				(
					"No property watch %d is armed in this game: it was collected already, %d "
					+ "armed after it let it go, or the game started again since"
				)
				% [id, MOST_WATCHES]
			),
		}
	var trace: GdhTrace = _traces[id]
	trace.collected = true
	var _gone: bool = _traces.erase(id)
	var answer: Dictionary = {
		"type": "recorded",
		"watch": id,
		"path": trace.node_path,
		"property": trace.property,
		"changes": trace.changes,
		"calls": trace.calls,
		"frames": trace.frames,
		"elapsed_ms": trace.elapsed_ms,
	}
	if trace.calls_dropped > 0:
		answer["calls_dropped"] = trace.calls_dropped
	if trace.dropped > 0:
		answer["dropped"] = (
			(
				"%d changes are left out: past %d, each new one took the last place, so the list "
				+ "ends on the latest"
			)
			% [trace.dropped, MOST_CHANGES]
		)
	if not trace.ended.is_empty():
		answer["ended"] = trace.ended
	GdhCallErrors.attach(answer, trace.errors)
	return answer


class GdhSignalCatcher:
	extends RefCounted
	var fired: bool = false
	var times: int = 0
	var args: Array = []
	var fired_after_ms: int = -1
	var _armed_at: int = Time.get_ticks_msec()

	func _on_fired(...carried: Array) -> void:
		if not fired:
			args = carried
			fired_after_ms = Time.get_ticks_msec() - _armed_at
		fired = true
		times += 1


class GdhTrace:
	extends RefCounted
	var node: WeakRef
	var node_path: String
	var property: String
	var changes: Array[Dictionary] = []
	var dropped: int = 0
	var calls: Array[Dictionary] = []
	var calls_dropped: int = 0
	var frames: int = 0
	var elapsed_ms: int = 0
	var ended: String = ""
	var collected: bool = false
	var errors: GdhCallErrors.GdhCollected = GdhCallErrors.GdhCollected.new()
	var _last: Variant = null
	var _seen: bool = false

	func _init(watched: Node, path: String, named: String) -> void:
		node = weakref(watched)
		node_path = path
		property = named

	func see(frame: int, elapsed: int, game_time: float, value: Variant, values: GdhValues) -> void:
		if _seen and typeof(value) == typeof(_last) and value == _last:
			return
		_seen = true
		_last = value
		if value is Array:
			var list: Array = value
			_last = list.duplicate(true)
		elif value is Dictionary:
			var map: Dictionary = value
			_last = map.duplicate(true)
		var change: Dictionary = {
			"frame": frame,
			"elapsed_ms": elapsed,
			"game_time": game_time,
			"value": values.serialize(value),
		}
		if changes.size() < MOST_CHANGES:
			changes.append(change)
		else:
			changes[changes.size() - 1] = change
			dropped += 1


class GdhWatch:
	extends RefCounted
	var node: WeakRef
	var node_path: String
	var signal_name: String
	var catcher: GdhSignalCatcher = GdhSignalCatcher.new()

	func _init(watched: Node, path: String, named: String) -> void:
		node = weakref(watched)
		node_path = path
		signal_name = named
