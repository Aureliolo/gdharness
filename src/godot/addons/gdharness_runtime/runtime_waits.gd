extends "runtime_recordings.gd"

const MOST_FRAMES: int = 600
const MOST_SECONDS: int = 120


func wait_frames(params: Dictionary) -> Dictionary:
	var frames: int = GdhRead.as_int(params.get("frames", 1), 1)
	if frames < 1 or frames > MOST_FRAMES:
		return _out_of_range("frames", frames, 1, MOST_FRAMES)
	var started: int = Time.get_ticks_msec()
	for _frame: int in frames:
		await _host.get_tree().process_frame
	return { "type": "waited", "frames": frames, "elapsed_ms": Time.get_ticks_msec() - started }


func wait_seconds(params: Dictionary) -> Dictionary:
	var seconds: float = GdhRead.as_float(params.get("seconds", 0.0))
	var scale: float = Engine.time_scale
	if scale <= 0.0 or seconds / scale > MOST_SECONDS:
		return {
			"type": "error",
			"message": (
				(
					"seconds %s of game time takes longer than the %d real seconds a wait may "
					+ "take at Engine.time_scale %s. Wait fewer seconds, or set "
					+ "Engine.time_scale higher with runtime_invoke set first."
				)
				% [_as_sent(seconds), MOST_SECONDS, _as_sent(scale)]
			),
		}
	var tree: SceneTree = _host.get_tree()
	var started: int = Time.get_ticks_msec()
	var process_before: int = Engine.get_process_frames()
	var physics_before: int = Engine.get_physics_frames()
	await tree.create_timer(seconds, true).timeout
	return {
		"type": "waited",
		"seconds": seconds,
		"elapsed_ms": Time.get_ticks_msec() - started,
		"process_frames": Engine.get_process_frames() - process_before,
		"physics_frames": Engine.get_physics_frames() - physics_before,
	}


static func _as_sent(number: float) -> String:
	return str(int(number)) if number == floorf(number) else str(number)


func wait_signal(params: Dictionary) -> Dictionary:
	var node_path: String = str(params.get("path", ""))
	var signal_name: String = str(params.get("signal", ""))
	var timeout_ms: int = GdhRead.as_int(params.get("timeout_ms", 5000), 5000)
	if timeout_ms < 1 or timeout_ms > CEILING_MSEC:
		return _out_of_range("timeout_ms", timeout_ms, 1, CEILING_MSEC)
	if params.has("watch"):
		return await _collect(GdhRead.as_int(params["watch"], 0), timeout_ms)
	if node_path.is_empty() or signal_name.is_empty():
		return { "type": "error", "message": "Node path and signal name required" }

	var standing: Dictionary = GdhValues.node_at(_host.get_tree().root, node_path)
	if standing.has("message"):
		return standing
	var node: Node = standing["node"]
	if not node.has_signal(signal_name):
		return _no_signal(node, node_path, signal_name)

	var catcher: GdhSignalCatcher = GdhSignalCatcher.new()
	var callable: Callable = catcher._on_fired
	var listening: Error = node.connect(signal_name, callable, CONNECT_ONE_SHOT)
	if listening != OK:
		return { "type": "error", "message": "Could not listen to signal: " + signal_name }
	var started: int = Time.get_ticks_msec()
	while not catcher.fired and Time.get_ticks_msec() - started < timeout_ms:
		await _host.get_tree().process_frame
	if not catcher.fired and is_instance_valid(node) and node.is_connected(signal_name, callable):
		node.disconnect(signal_name, callable)

	var answer: Dictionary = {
		"type": "signal",
		"path": node_path,
		"signal": signal_name,
		"fired": catcher.fired,
		"args": _values.serialize(catcher.args),
		"elapsed_ms": Time.get_ticks_msec() - started,
	}
	if not catcher.fired:
		answer["note"] = (
			"A wait hears the signal only from when it begins, so one that fired before it is not "
			+ "counted. If a call meant to set the signal off was sent beside this wait, it may "
			+ "have run only after the wait answered, as a client can run its calls in turn: arm "
			+ "runtime_wait watch first, make the call, then wait with signal and that watch"
		)
	return answer


func watch_signal(params: Dictionary) -> Dictionary:
	var node_path: String = str(params.get("path", ""))
	var signal_name: String = str(params.get("signal", ""))
	var property: String = str(params.get("property", ""))
	if not signal_name.is_empty() and not property.is_empty():
		return {
			"type": "error",
			"message":
			(
				(
					"A watch records a signal or a property, not both: this one has signal %s and "
					+ "property %s"
				)
				% [signal_name, property]
			),
		}
	if not property.is_empty():
		return _watch_property(node_path, property)
	if node_path.is_empty() or signal_name.is_empty():
		return { "type": "error", "message": "Node path and signal name required" }
	var standing: Dictionary = GdhValues.node_at(_host.get_tree().root, node_path)
	if standing.has("message"):
		return standing
	var node: Node = standing["node"]
	if not node.has_signal(signal_name):
		return _no_signal(node, node_path, signal_name)
	var watch: GdhWatch = GdhWatch.new(node, node_path, signal_name)
	var listening: Error = node.connect(signal_name, watch.catcher._on_fired)
	if listening != OK:
		return { "type": "error", "message": "Could not listen to signal: " + signal_name }
	while _watches.size() >= MOST_WATCHES:
		var oldest: int = _watches.keys().min()
		_let_go(oldest)
	var id: int = _next_watch
	_next_watch += 1
	_watches[id] = watch
	return { "type": "watching", "watch": id, "path": node_path, "signal": signal_name }


func _collect(id: int, timeout_ms: int) -> Dictionary:
	if _traces.has(id):
		return {
			"type": "error",
			"message":
			(
				"Watch %d records %s:%s, a property, and is collected with runtime_wait recorded"
				% [id, _traces[id].node_path, _traces[id].property]
			),
		}
	if not _watches.has(id):
		return {
			"type": "error",
			"message":
			(
				(
					"No watch %d is armed in this game: it was collected already, %d armed after "
					+ "it let it go, or the game started again since"
				)
				% [id, MOST_WATCHES]
			),
		}
	var watch: GdhWatch = _watches[id]
	var started: int = Time.get_ticks_msec()
	var before: bool = watch.catcher.fired
	while not watch.catcher.fired and Time.get_ticks_msec() - started < timeout_ms:
		await _host.get_tree().process_frame
	_let_go(id)
	var answer: Dictionary = {
		"type": "signal",
		"path": watch.node_path,
		"signal": watch.signal_name,
		"watch": id,
		"fired": watch.catcher.fired,
		"times": watch.catcher.times,
		"args": _values.serialize(watch.catcher.args),
		"elapsed_ms": Time.get_ticks_msec() - started,
	}
	if watch.catcher.fired:
		answer["fired_after_ms"] = watch.catcher.fired_after_ms
	else:
		answer["note"] = (
			"A watch hears the signal only from when it was armed, so one that fired before, such "
			+ "as in the game's first frames, is not counted. Put back the state that sends it, "
			+ "such as a position with runtime_invoke set, then arm a watch and collect it again"
		)
	if before:
		answer["fired_before_wait"] = true
	return answer


func _let_go(id: int) -> void:
	var watch: GdhWatch = _watches.get(id)
	var _gone: bool = _watches.erase(id)
	if watch == null:
		return
	var held: Object = watch.node.get_ref()
	var node: Node = held as Node
	var callable: Callable = watch.catcher._on_fired
	if node != null and node.is_connected(watch.signal_name, callable):
		node.disconnect(watch.signal_name, callable)


static func _no_signal(node: Node, node_path: String, signal_name: String) -> Dictionary:
	var said: String = "%s has no signal %s" % [node_path, signal_name]
	return {
		"type": "error",
		"message": GdhRead.offered(said, signal_name, GdhRead.signals_of(node)) + ".",
	}
