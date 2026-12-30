extends RefCounted

signal _stepped

const GdhRead = preload("reading.gd")
const GdhMouse = preload("runtime_mouse.gd")
const MOST_FRAMES: int = 600
const MOST_SECONDS: int = 120
const MOST_HELD_INPUTS: int = 100

var _host: Node
var _execute: Callable
var _frozen: bool = false
var _moving: bool = false
var _own_pause: bool = false
var _held: Array[Dictionary] = []
var _results: Array[Dictionary] = []
var _sending: bool = false
var _by_physics: bool = true
var _wanted: int = 0
var _ticks: int = 0
var _passes: int = 0
var _drawn: bool = false


func _init(host: Node, execute: Callable) -> void:
	_host = host
	_execute = execute


func frozen() -> bool:
	return _frozen


func holds_input() -> bool:
	return _frozen and not _moving


func hold_input(command: String, params: Dictionary) -> Dictionary:
	if _held.size() >= MOST_HELD_INPUTS:
		return _refused(
			(
				"%d inputs are already held: runtime_invoke step or resume delivers them"
				% MOST_HELD_INPUTS
			)
		)
	_held.append({ "command": command, "params": params })
	return {
		"type": "input_held",
		"held_inputs": _held.size(),
		"note":
		(
			"The game is frozen, so this input has not been sent yet. The next runtime_invoke step "
			+ "or resume sends held inputs in order and answers with their results under input."
		),
	}


func freeze(_params: Dictionary) -> Dictionary:
	if _moving:
		return _busy()
	if not _frozen:
		_frozen = true
		_own_pause = _host.get_tree().paused
		_host.get_tree().paused = true
	return { "type": "frozen", "frozen": true }


func step(params: Dictionary) -> Dictionary:
	if _moving:
		return _busy()
	if not _frozen:
		return _refused("The game is not frozen: runtime_invoke freeze first, then step it")
	if params.has("frames") == params.has("seconds"):
		return _refused("A step takes frames or seconds, one of the two")
	_by_physics = str(params.get("frame_kind", "physics")) != "process"
	_wanted = GdhRead.as_int(params.get("frames", 0))
	if params.has("seconds"):
		var scale: float = Engine.time_scale
		var seconds: float = GdhRead.as_float(params["seconds"])
		if scale <= 0.0 or seconds <= 0.0 or seconds / scale > MOST_SECONDS:
			return _refused(
				(
					"A step takes over 0 and at most %d real seconds, which is seconds divided by "
					+ "Engine.time_scale, now %s. Set it with runtime_invoke set on Engine"
				)
				% [MOST_SECONDS, scale]
			)
		_by_physics = true
		_wanted = ceili(seconds * Engine.physics_ticks_per_second / scale - 0.0001)
	elif _wanted < 1 or _wanted > MOST_FRAMES:
		return _refused("frames is %d, and it takes 1 to %d" % [_wanted, MOST_FRAMES])

	_moving = true
	var tree: SceneTree = _host.get_tree()
	var started: int = Time.get_ticks_msec()
	# Unpaused between two frames: from inside _process the nodes after this one would run part of
	# a frame.
	await tree.process_frame
	tree.paused = _own_pause
	_results.clear()
	_send_next()
	_ticks = 0
	_passes = 0
	_drawn = false
	var _ticked: int = tree.physics_frame.connect(_on_physics_frame)
	var _passed: int = tree.process_frame.connect(_on_process_frame)
	await _stepped
	var outlasted: bool = await _finish_held(false)
	_moving = false
	var answer: Dictionary = {
		"type": "stepped",
		"frozen": true,
		"physics_frames": _ticks,
		"process_frames": _passes,
		"elapsed_ms": Time.get_ticks_msec() - started,
	}
	if not _results.is_empty():
		answer["input"] = _results.duplicate()
	if not _held.is_empty():
		answer["held_inputs"] = _held.size()
	if outlasted:
		answer["note"] = (
			"An input took longer than the step, so its later frames, such as a release or the "
			+ "end of a drag, passed with the game frozen. Step more frames at once to give it all."
		)
	return answer


func resume(_params: Dictionary) -> Dictionary:
	if _moving:
		return _busy()
	if not _frozen:
		return { "type": "resumed", "frozen": false, "was_frozen": false }
	_moving = true
	await _host.get_tree().process_frame
	_host.get_tree().paused = _own_pause
	_frozen = false
	_results.clear()
	_send_next()
	var _outlasted: bool = await _finish_held(true)
	_moving = false
	var answer: Dictionary = { "type": "resumed", "frozen": false, "was_frozen": true }
	if not _results.is_empty():
		answer["input"] = _results.duplicate()
	return answer


func _send_next() -> void:
	while not _sending and not _held.is_empty():
		var entry: Dictionary = _held.pop_front()
		_results.append({})
		_send_one.call(_results.size() - 1, entry)


func _send_one(at: int, entry: Dictionary) -> void:
	var command: String = entry["command"]
	var params: Dictionary = entry["params"]
	var spans: bool = not _sent_at_once(command, params)
	if spans:
		_sending = true
	var result: Dictionary = await _execute.call(command, params)
	_results[at] = result
	if spans:
		_sending = false


static func _sent_at_once(command: String, params: Dictionary) -> bool:
	var half: bool = params.has("pressed")
	match command:
		"inject_mouse_motion":
			return true
		"inject_joypad_motion":
			return not params.has("holdFrames")
		"inject_action", "inject_key", "inject_joypad_button", "inject_touch":
			return half
		"inject_mouse_click":
			var button: int = GdhMouse.button_of(params.get("button", MOUSE_BUTTON_LEFT))
			if GdhMouse.mask_of(button) == 0:
				return true
			var doubled: bool = (
				GdhRead.as_bool(params.get("doubleClick", false))
				and GdhRead.as_bool(params.get("pressed", true), true)
			)
			return half and not doubled
	return false


func _finish_held(sends_the_rest: bool) -> bool:
	var outlasted: bool = false
	while (
		_results.any(func(result: Dictionary) -> bool: return result.is_empty())
		or (sends_the_rest and not _held.is_empty())
	):
		outlasted = true
		await _host.get_tree().process_frame
		if sends_the_rest:
			_send_next()
	return outlasted


func _on_physics_frame() -> void:
	if _by_physics and _ticks == _wanted:
		_stop()
		return
	_ticks += 1


func _on_process_frame() -> void:
	_passes += 1
	if not _by_physics:
		if _passes == _wanted:
			_stop()
			return
	elif _ticks == _wanted:
		# One process frame after the last tick, so what it moved is drawn and seen by _process.
		if _drawn:
			_stop()
		_drawn = true
		return
	_send_next()


func _stop() -> void:
	var tree: SceneTree = _host.get_tree()
	tree.physics_frame.disconnect(_on_physics_frame)
	tree.process_frame.disconnect(_on_process_frame)
	_own_pause = tree.paused
	tree.paused = true
	_stepped.emit()


static func _busy() -> Dictionary:
	return _refused("A step or resume is still running: send this again once it has answered")


static func _refused(message: String) -> Dictionary:
	return { "type": "error", "message": message }
