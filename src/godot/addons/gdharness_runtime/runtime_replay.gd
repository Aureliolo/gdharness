extends RefCounted

const GdhRead = preload("reading.gd")
const RECORD_VARIABLE: String = "GDHARNESS_RECORD"
const REPLAY_VARIABLE: String = "GDHARNESS_REPLAY"
const SEED_VARIABLE: String = "GDHARNESS_SEED"
const FORMAT: String = "gdharness_recording"
const SKIPPED: PackedStringArray = ["script", "window_id"]
const NOT_INPUT: PackedStringArray = ["set_property", "call_method", "choose"]

static var _live: WeakRef

var _host: Node
var _file: FileAccess
var _path: String = ""
var _start: int = 0
var _started_ms: int = 0
var _events: int = 0
var _seed: Variant = null
var _passed_over: PackedStringArray = []
var _playing: bool = false


func _init(host: Node) -> void:
	_host = host
	_live = weakref(self)


static func pushed(viewport: Viewport, event: InputEvent) -> void:
	var live: Object = _live.get_ref() if _live != null else null
	if live != null:
		live.call(&"_keep", event, str(viewport.get_path()))


func saw_call(command: String, _params: Dictionary) -> void:
	if _file != null and NOT_INPUT.has(command):
		var _added: bool = _passed_over.append(command)


func keeps_time() -> String:
	if _playing:
		return "A replay is running: freeze once it has answered."
	if _file != null:
		return "A recording is running: end it with runtime_input save_recording, then freeze."
	return ""


func inject_record(params: Dictionary) -> Dictionary:
	var path: String = str(params.get("file", ""))
	var seeded: Variant = null
	if params.has("seed"):
		seeded = GdhRead.as_int(params["seed"])
	var refusal: String = _begin(path, seeded)
	if not refusal.is_empty():
		return { "type": "error", "message": refusal }
	var answer: Dictionary = { "type": "recording", "file": ProjectSettings.globalize_path(path) }
	if _seed != null:
		answer["seed"] = _seed
	return answer


func inject_save_recording(_params: Dictionary) -> Dictionary:
	if _file == null:
		return {
			"type": "error",
			"message": "Nothing is being recorded. Start with runtime_input record and a file.",
		}
	return close()


func inject_replay(params: Dictionary) -> Dictionary:
	var path: String = str(params.get("file", ""))
	var recording: Variant = _read(path)
	if recording is String:
		return { "type": "error", "message": recording }
	var held: Dictionary = recording
	return await _play(path, held)


func from_environment() -> void:
	var seeded: String = OS.get_environment(SEED_VARIABLE)
	var record: String = OS.get_environment(RECORD_VARIABLE)
	var replay: String = OS.get_environment(REPLAY_VARIABLE)
	for name: String in [SEED_VARIABLE, RECORD_VARIABLE, REPLAY_VARIABLE]:
		OS.unset_environment(name)
	if seeded.is_valid_int():
		seed(seeded.to_int())
	if not record.is_empty():
		var given: Variant = null
		if seeded.is_valid_int():
			given = seeded.to_int()
		var refusal: String = _begin(record, given)
		if not refusal.is_empty():
			push_error("[gdharness] not recording: " + refusal)
	elif not replay.is_empty():
		var recording: Variant = _read(replay)
		if recording is String:
			push_error("[gdharness] not replaying: %s" % recording)
			return
		var held: Dictionary = recording
		var done: Dictionary = await _play(replay, held)
		print("[gdharness] replayed %s: %s" % [replay, JSON.stringify(done)])


func close() -> Dictionary:
	if _file == null:
		return {}
	var frames: int = Engine.get_process_frames() - _start
	var _ended: bool = _file.store_line(JSON.stringify({ "end": frames }))
	_file.close()
	_file = null
	_host.get_window().window_input.disconnect(_on_window_input)
	var answer: Dictionary = {
		"type": "recording_saved",
		"file": ProjectSettings.globalize_path(_path),
		"events": _events,
		"frames": frames,
		"seconds": (Time.get_ticks_msec() - _started_ms) / 1000.0,
	}
	if _seed != null:
		answer["seed"] = _seed
	if not _passed_over.is_empty():
		answer["not_replayed"] = _passed_over
		answer["not_replayed_note"] = (
			"These calls changed the game without input events, so a replay leaves them out. "
			+ "Press with runtime_input click or key instead."
		)
	return answer


func _begin(path: String, seeded: Variant) -> String:
	if _file != null:
		return "Already recording into %s. End it with runtime_input save_recording." % _path
	if _playing:
		return "A replay is running. Record once it has answered."
	if not path.is_absolute_path():
		return "file is where to save, as an absolute path or one under res:// or user://."
	if FileAccess.file_exists(path):
		return "%s exists. Name a new file." % path
	_file = FileAccess.open(path, FileAccess.WRITE)
	if _file == null:
		return (
			"%s cannot be written (%s). Name a file in a folder that exists."
			% [path, error_string(FileAccess.get_open_error())]
		)
	_path = path
	_start = Engine.get_process_frames()
	_started_ms = Time.get_ticks_msec()
	_events = 0
	_passed_over = []
	_seed = seeded
	var window: Window = _host.get_window()
	var header: Dictionary = { FORMAT: 1, "window": [window.size.x, window.size.y] }
	if seeded != null:
		var given: int = seeded
		seed(given)
		header["seed"] = given
	var _written: bool = _file.store_line(JSON.stringify(header))
	_file.flush()
	var watching: Error = window.window_input.connect(_on_window_input) as Error
	if watching != OK:
		return "The window's input cannot be watched: %s" % error_string(watching)
	return ""


func _on_window_input(event: InputEvent) -> void:
	_keep(event, "")


# Written and flushed one event at a time, so a game that crashes leaves what led to it.
func _keep(event: InputEvent, viewport: String) -> void:
	# The engine makes an emulated event again from the one it copies.
	if _file == null or event.device == InputEvent.DEVICE_ID_EMULATION:
		return
	var properties: Dictionary = {}
	for listed: Dictionary in event.get_property_list():
		var name: String = listed["name"]
		var usage: int = listed["usage"]
		if not usage & PROPERTY_USAGE_STORAGE or name.begins_with("resource_") or SKIPPED.has(name):
			continue
		var value: Variant = event.get(name)
		if value is Vector2:
			var point: Vector2 = value
			properties[name] = [point.x, point.y]
		elif typeof(value) in [TYPE_BOOL, TYPE_INT, TYPE_FLOAT, TYPE_STRING, TYPE_STRING_NAME]:
			properties[name] = value
	var line: Dictionary = {
		"f": Engine.get_process_frames() - _start,
		"class": event.get_class(),
		"set": properties,
	}
	if not viewport.is_empty():
		line["to"] = viewport
	var _written: bool = _file.store_line(JSON.stringify(line, "", false, true))
	_file.flush()
	_events += 1


func _read(path: String) -> Variant:
	if _file != null:
		return "A recording is running. End it with runtime_input save_recording, then replay."
	if _playing:
		return "A replay is already running."
	if not FileAccess.file_exists(path):
		return "No file at %s. file is what runtime_input record saved." % path
	var lines: PackedStringArray = FileAccess.get_file_as_string(path).split("\n", false)
	var header: Variant = JSON.parse_string(lines[0]) if not lines.is_empty() else null
	var recording: Dictionary = {}
	if header is Dictionary:
		recording = header
	if not recording.has(FORMAT):
		return "%s is not a recording runtime_input record saved." % path
	var events: Array[Dictionary] = []
	var last: int = 0
	for index: int in range(1, lines.size()):
		var entry: Variant = JSON.parse_string(lines[index])
		if not entry is Dictionary:
			continue
		var line: Dictionary = entry
		if line.has("class"):
			events.append(line)
		last = maxi(last, GdhRead.as_int(line.get("f", line.get("end", 0))))
	recording["events"] = events
	recording["frames"] = last
	return recording


func _play(path: String, recording: Dictionary) -> Dictionary:
	_playing = true
	var window: Window = _host.get_window()
	var size: Array = recording["window"]
	var wanted: Vector2i = Vector2i(GdhRead.as_int(size[0]), GdhRead.as_int(size[1]))
	if DisplayServer.get_name() == "headless" or window.mode == Window.MODE_WINDOWED:
		window.size = wanted
	if recording.has("seed"):
		seed(GdhRead.as_int(recording["seed"]))
	var events: Array[Dictionary] = recording["events"]
	var frames: int = recording["frames"]
	var start: int = Engine.get_process_frames()
	var next: int = 0
	var unplaced: int = 0
	while true:
		var now: int = Engine.get_process_frames() - start
		while next < events.size() and _due(events[next], now):
			if not _send(events[next]):
				unplaced += 1
			next += 1
		if next >= events.size() and now >= frames:
			break
		await _host.get_tree().process_frame
	_playing = false
	var answer: Dictionary = {
		"type": "replayed",
		"file": ProjectSettings.globalize_path(path),
		"events": events.size() - unplaced,
		"frames": frames,
	}
	if recording.has("seed"):
		answer["seed"] = GdhRead.as_int(recording["seed"])
	if unplaced > 0:
		answer["unplaced"] = unplaced
		answer["unplaced_note"] = "Their viewport is not in this run, so they were not sent."
	if window.size != wanted:
		answer["window_note"] = (
			"The window is %s and was %s when recorded, so pointer positions may miss."
			% [window.size, wanted]
		)
	return answer


# A parsed event reaches the game at the start of the next frame, a pushed one at once.
static func _due(line: Dictionary, now: int) -> bool:
	return GdhRead.as_int(line["f"]) <= now + (0 if line.has("to") else 1)


func _send(line: Dictionary) -> bool:
	var kind: String = str(line["class"])
	if not ClassDB.is_parent_class(kind, "InputEvent") or not ClassDB.can_instantiate(kind):
		return false
	var made: Object = ClassDB.instantiate(kind)
	var event: InputEvent = made
	var properties: Dictionary = line["set"]
	for name: String in properties:
		var value: Variant = properties[name]
		if value is Array:
			var point: Array = value
			value = Vector2(GdhRead.as_float(point[0]), GdhRead.as_float(point[1]))
		if not SKIPPED.has(name):
			event.set(name, value)
	if not line.has("to"):
		Input.parse_input_event(event)
		return true
	var viewport: Viewport = _host.get_node_or_null(NodePath(str(line["to"]))) as Viewport
	if viewport == null:
		return false
	viewport.push_input(event)
	return true
