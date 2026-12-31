extends Node

const GdhCallErrors = preload("call_errors.gd")
const GdhErrorReport = preload("error_report.gd")
const GdhFrames = preload("runtime_frames.gd")
const GdhRead = preload("reading.gd")
const ADDON_DIR: String = "res://addons/gdharness_runtime/"
const QUERIES: String = "runtime_queries.gd"
const TREE: String = "runtime_tree.gd"
const PLACES: String = "runtime_places.gd"
const CHANGES: String = "runtime_changes.gd"
const CALLS: String = "runtime_calls.gd"
const INPUT: String = "runtime_input.gd"
const TYPING: String = "runtime_typing.gd"
const PAD: String = "runtime_pad.gd"
const TOUCH: String = "runtime_touch.gd"
const CAPTURE: String = "runtime_capture.gd"
const WAITS: String = "runtime_waits.gd"
const CLIPS: String = "runtime_clips.gd"
const ACCESSIBILITY: String = "runtime_accessibility.gd"
const ANIMATION: String = "runtime_animation.gd"
const REPLAY: String = "runtime_replay.gd"
const RUN: String = "runtime_run.gd"
const OFFERED: String = "runtime_offered.gd"
const VALUES: String = "runtime_values.gd"
const STEPS: String = "runtime_steps.gd"
const STRETCH: String = "runtime_stretch.gd"
const SEQUENCE: String = "runtime_sequence.gd"
const INPUT_MODULES: PackedStringArray = [INPUT, TYPING, PAD, TOUCH]
const MODULES: PackedStringArray = [
	VALUES, QUERIES, TREE, PLACES, WAITS, INPUT, TYPING, CHANGES, CALLS, CAPTURE, CLIPS, PAD, TOUCH,
	ACCESSIBILITY, STEPS, REPLAY,
	STRETCH, RUN, OFFERED, SEQUENCE, ANIMATION,
]
const MODULE_COMMANDS: Dictionary = {
	"get_tree": [TREE, "get_tree"],
	"find_nodes": [TREE, "find_nodes"],
	"read_text": [QUERIES, "read_text"],
	"get_rect": [PLACES, "get_rect"],
	"get_property": [QUERIES, "get_property"],
	"set_property": [CHANGES, "set_property"],
	"call_method": [CALLS, "call_method"],
	"run_code": [RUN, "run_code"],
	"get_metrics": [QUERIES, "get_metrics"],
	"get_animation": [ANIMATION, "get_animation"],
	"get_accessibility": [ACCESSIBILITY, "get_accessibility"],
	"capture_screenshot": [CAPTURE, "capture_screenshot"],
	"capture_viewport": [CAPTURE, "capture_viewport"],
	"capture_clip": [CLIPS, "capture_clip"],
	"collect_clip": [CLIPS, "collect_clip"],
	"inject_action": [INPUT, "inject_action"],
	"inject_key": [INPUT, "inject_key"],
	"inject_text": [TYPING, "inject_text"],
	"inject_mouse_click": [INPUT, "inject_mouse_click"],
	"inject_mouse_motion": [INPUT, "inject_mouse_motion"],
	"inject_mouse_drag": [INPUT, "inject_mouse_drag"],
	"inject_joypad_button": [PAD, "inject_joypad_button"],
	"inject_joypad_motion": [PAD, "inject_joypad_motion"],
	"inject_touch": [TOUCH, "inject_touch"],
	"inject_touch_drag": [TOUCH, "inject_touch_drag"],
	"inject_record": [REPLAY, "inject_record"],
	"inject_save_recording": [REPLAY, "inject_save_recording"],
	"inject_replay": [REPLAY, "inject_replay"],
	"inject_sequence": [SEQUENCE, "run"],
	"click": [INPUT, "click"],
	"choose": [TYPING, "choose"],
	"wait_frames": [WAITS, "wait_frames"],
	"wait_seconds": [WAITS, "wait_seconds"],
	"wait_signal": [WAITS, "wait_signal"],
	"watch_signal": [WAITS, "watch_signal"],
	"watch_recorded": [WAITS, "recorded"],
	"wait_until": [WAITS, "wait_until"],
	"freeze_time": [STEPS, "freeze"],
	"step_time": [STEPS, "step"],
	"resume_time": [STEPS, "resume"],
	"record_frames": [STRETCH, "record"],
	"list_commands": [OFFERED, "list_commands"],
	"run_command": [OFFERED, "run_command"],
}
const HEADLESS_VIEWPORT: Vector2 = Vector2(64, 64)
const PROTOCOL: int = 3
const DEFAULT_BIND_ADDRESS: String = "127.0.0.1"
const BIND_ADDRESS_SETTING: String = "gdharness/runtime/bind_address"
const PORT_SETTING: String = "gdharness/runtime/port"
const PROFILE_CAPTURE: String = "gdharness"
const PROFILE_SENT: String = "gdharness:profile_sent"
const PROFILE_RECEIVED: String = "gdharness:profile_received"
const PROFILE_CONFIRM_MS: int = 3000
const PROFILE_ANSWERED_MS: int = 60000
const PROFILER_PROBE_CALLS: int = 10000
const POLLS_PER_READ: int = 2048
const CLOSE_AFTER_FRAMES: int = 30
const PROFILE_FROM_START: String = "GDHARNESS_PROFILE_FROM_START"
const PROFILER_WAIT_MS: int = 5000
const SCRIPT_FLAGS: PackedStringArray = ["-s", "--script"]
const SCRIPT_RUNS_SETTING: String = "gdharness/runtime/serve_script_runs"
const QUIET_SCENES_SETTING: String = "gdharness/runtime/quiet_scenes_under"
const SPREAD_ARGUMENTS: String = "--gdh-share"
const SCENE_EXTENSIONS: PackedStringArray = ["tscn", "scn", "escn", "res", "tres"]
const EDITOR_PID_VARIABLE: String = "GDHARNESS_EDITOR_PID"
const EXIT_NOTES_VARIABLE: String = "GDHARNESS_EXIT_NOTES"
const RUN_PROJECT_VARIABLE: String = "GDHARNESS_RUN_PROJECT"
const ERROR_REPORT_NAME: String = "runtime-%d.log"
const VERSION_MARKER: String = "res://addons/gdharness_runtime/.gdharness-version"
const DIGEST_MARKER: String = "res://addons/gdharness_runtime/.gdharness-digest"

var offered_commands: Dictionary[String, Dictionary] = {}

var values: RefCounted:
	get:
		if _values == null:
			_values = _compiled(VALUES).new()
		return _values

var _values: RefCounted
var _script: Script = get_script()
var _from: String = _script.resource_path.get_base_dir() + "/"
var _frames: GdhFrames = GdhFrames.new()
var _modules_requested: bool = false
var _in_flight: String = ""
var _queued: Array[String] = []
var _modules: Dictionary = {}
var _server: TCPServer
var _clients: Array[StreamPeerTCP] = []
var _proven: Dictionary[StreamPeerTCP, bool] = {}
var _key: String = ""
var _pending: Dictionary = {}
var _outgoing: Dictionary = {}
var _port: int = 0
var _enabled: bool = true
var _announcement: String = ""
var _errors: GdhErrorReport
var _commands: Dictionary = {}
var _loaded_version: String = _read_marker(VERSION_MARKER)
var _loaded_digest: String = _read_marker(DIGEST_MARKER)
var _profile_received: bool = false
var _profiled_from_start: bool = false
var _close_asked: bool = false
var _close_frames: int = 0
var _profiler_calibrated: bool = false


func _init() -> void:
	_commands = {
		"ping": _ping,
		"send_profile": _send_profile_now,
		"close_game": _close_game,
	}
	_wait_for_the_profiler()


func _ready() -> void:
	name = "GdharnessRuntime"
	# The TCP loop runs in _process, which stops while the tree is paused under
	# PROCESS_MODE_INHERIT.
	process_mode = Node.PROCESS_MODE_ALWAYS
	_size_a_windowless_game()
	var watched: int = get_tree().root.tree_exiting.connect(_send_the_profile)
	if watched != OK:
		push_error("gdharness could not watch for the game quitting: %d" % watched)
	if not OS.get_environment(EXIT_NOTES_VARIABLE).is_empty():
		var noted: int = get_tree().root.tree_exited.connect(_note_the_exit)
		if noted != OK:
			push_error("gdharness could not watch for the game's tree ending: %d" % noted)
	_report_errors()
	_step_before_the_scene()
	_start_server()
	_record_or_replay_from_the_start()


func _exit_tree() -> void:
	var recorder: Object = _modules.get(REPLAY)
	if recorder != null:
		var _saved: Variant = recorder.call(&"close")
	if _errors != null:
		OS.remove_logger(_errors)
		_errors.close()
		_errors = null
	_cleanup()


func _process(_delta: float) -> void:
	if not _enabled or _server == null:
		return
	_frames.note_frame(Time.get_ticks_usec())
	_calibrate_the_profiler()
	if not _modules_requested:
		_modules_requested = true
		_request_modules()
	elif not _in_flight.is_empty() or not _queued.is_empty():
		_advance_modules()

	# Every waiting connection rather than one a frame: the engine queues eight and refuses the
	# rest.
	while _server.is_connection_available():
		var client: StreamPeerTCP = _server.take_connection()
		if client == null:
			break
		_clients.append(client)

	var gone: Array[StreamPeerTCP] = []
	for client: StreamPeerTCP in _clients:
		var polled: Error = client.poll()
		if polled != OK or client.get_status() != StreamPeerTCP.STATUS_CONNECTED:
			gone.append(client)
			continue
		var available: int = client.get_available_bytes()
		if available > 0:
			var received: Array = client.get_data(available)
			var bytes: PackedByteArray = received[1]
			_receive(client, bytes)
		if not _drain(client):
			gone.append(client)

	for client: StreamPeerTCP in gone:
		_clients.erase(client)
		var _had_pending: bool = _pending.erase(client)
		var _had_outgoing: bool = _outgoing.erase(client)
		var _had_proven: bool = _proven.erase(client)

	if _close_asked:
		_close_frames += 1
		if _close_frames >= CLOSE_AFTER_FRAMES or _outgoing.values().all(_is_empty):
			_close_asked = false
			_deliver_close()


func _notification(what: int) -> void:
	if what == NOTIFICATION_WM_CLOSE_REQUEST and _takes_the_close():
		_cleanup()


# Loaded from the server's own copy, this node arrives after the scene, and a game reads the root's
# last child as its current scene.
func _step_before_the_scene() -> void:
	var scene: Node = get_tree().current_scene
	if _from != ADDON_DIR and scene != null and scene.get_parent() == get_parent():
		get_parent().move_child.call_deferred(self, scene.get_index())


func add_command(called: String, description: String, run: Callable) -> void:
	if called.is_empty() or not run.is_valid():
		push_error("gdharness: add_command needs a name and a method to run, and got '%s'" % called)
		return
	offered_commands[called] = { "description": description, "run": run }


func _loaded(file: String) -> GDScript:
	return load(_from + file) as GDScript


func _request_modules() -> void:
	for file: String in MODULES:
		var path: String = _from + file
		if path != _in_flight and not _queued.has(path) and not ResourceLoader.has_cached(path):
			_queued.append(path)
	_advance_modules()


func _advance_modules() -> void:
	if not _in_flight.is_empty():
		var status: ResourceLoader.ThreadLoadStatus = ResourceLoader.load_threaded_get_status(
			_in_flight
		)
		if status == ResourceLoader.THREAD_LOAD_IN_PROGRESS:
			return
		var _taken: Resource = ResourceLoader.load_threaded_get(_in_flight)
		_in_flight = ""
	while not _queued.is_empty():
		var path: String = _queued.pop_front()
		if ResourceLoader.has_cached(path):
			continue
		if ResourceLoader.load_threaded_request(path, "GDScript") == OK:
			_in_flight = path
			return


func _compiled(file: String) -> GDScript:
	var started: int = Time.get_ticks_usec()
	var path: String = _from + file
	var cached: bool = ResourceLoader.has_cached(path)
	if not cached:
		_frames.skip_this_frame()
	if path == _in_flight or not (cached or _in_flight.is_empty()):
		var _taken: Resource = ResourceLoader.load_threaded_get(_in_flight)
		_in_flight = ""
	_queued.erase(path)
	var script: GDScript = _loaded(file)
	var stretch: Object = _modules.get(STRETCH)
	if stretch != null and not cached:
		var _left_out: Variant = stretch.call(&"leave_out", Time.get_ticks_usec() - started)
	return script


func _module(file: String) -> Object:
	var made: Object = _modules.get(file)
	if made != null:
		return made
	var script: GDScript = _compiled(file)
	match file:
		QUERIES:
			made = script.new(self, values, _frames)
		TYPING, PAD, TOUCH, ACCESSIBILITY, REPLAY:
			made = script.new(self)
		STEPS, SEQUENCE:
			made = script.new(self, _execute_command)
		STRETCH:
			made = script.new(self, _frozen_now)
		_:
			made = script.new(self, values)
	_modules[file] = made
	return made


func _handler(command: String) -> Callable:
	if _commands.has(command):
		return _commands[command]
	var answered_by: Array = MODULE_COMMANDS.get(command, [])
	if answered_by.is_empty():
		return Callable()
	var file: String = answered_by[0]
	var method: String = answered_by[1]
	return Callable(_module(file), method)


func _command_names() -> Array:
	return _commands.keys() + MODULE_COMMANDS.keys()


func _size_a_windowless_game() -> void:
	if DisplayServer.get_name() != "headless" or _script_run() or not OS.is_debug_build():
		return
	var root: Window = get_tree().root
	if Vector2(root.size) != HEADLESS_VIEWPORT:
		return
	root.size = Vector2i(_window_dimension("width", 1152), _window_dimension("height", 648))


static func _window_dimension(axis: String, fallback: int) -> int:
	var override: int = GdhRead.as_int(
		ProjectSettings.get_setting("display/window/size/window_%s_override" % axis, 0)
	)
	if override > 0:
		return override
	return GdhRead.as_int(
		ProjectSettings.get_setting("display/window/size/viewport_%s" % axis, fallback), fallback
	)


func _wait_for_the_profiler() -> void:
	if OS.get_environment(PROFILE_FROM_START).is_empty():
		return
	_profiled_from_start = true
	OS.unset_environment(PROFILE_FROM_START)
	# Added by the server after the first frames, this runtime would hold nothing back by waiting.
	if not EngineDebugger.is_active() or _from != ADDON_DIR:
		return
	var deadline: int = Time.get_ticks_msec() + PROFILER_WAIT_MS
	while not EngineDebugger.is_profiling("servers"):
		if Time.get_ticks_msec() >= deadline:
			push_warning(
				(
					(
						"gdharness: this game was started to be profiled from its start, and the "
						+ "profiler was not on %d ms later, so what ran before it is not counted"
					)
					% PROFILER_WAIT_MS
				)
			)
			return
		for _poll: int in POLLS_PER_READ:
			EngineDebugger.line_poll()
		OS.delay_msec(1)


func _record_or_replay_from_the_start() -> void:
	if not OS.is_debug_build():
		return
	if not OS.get_environment("GDHARNESS_PLAYTEST").is_empty():
		var _playing: Variant = _module(SEQUENCE).call(&"from_environment")
	for name_of: String in ["GDHARNESS_RECORD", "GDHARNESS_REPLAY", "GDHARNESS_SEED"]:
		if not OS.get_environment(name_of).is_empty():
			var _begun: Variant = _module(REPLAY).call(&"from_environment")
			return


func serving() -> bool:
	return _enabled and _server != null and _server.is_listening()


func _note_the_exit() -> void:
	var path: String = OS.get_environment(EXIT_NOTES_VARIABLE).path_join(
		"exit-%d.json" % OS.get_process_id()
	)
	var file: FileAccess = FileAccess.open(path, FileAccess.WRITE)
	if file == null:
		return
	var state: String = JSON.stringify({ "restart": OS.is_restart_on_exit_set() })
	var _written: bool = file.store_string(state)
	file.close()


func _send_the_profile() -> void:
	if not (EngineDebugger.is_active() and EngineDebugger.is_profiling("servers")):
		return
	if not EngineDebugger.has_capture(PROFILE_CAPTURE):
		EngineDebugger.register_message_capture(PROFILE_CAPTURE, _on_debugger_message)
	var answers: bool = (
		_profiled_from_start or OS.get_environment(EDITOR_PID_VARIABLE).is_valid_int()
	)
	var waits: int = PROFILE_ANSWERED_MS if answers else PROFILE_CONFIRM_MS
	var drained: bool = _debugger_answered(waits)
	EngineDebugger.profiler_enable("servers", false)
	var confirmed: bool = drained and _debugger_answered(waits)
	EngineDebugger.unregister_message_capture(PROFILE_CAPTURE)
	if not confirmed:
		print(
			(
				(
					"[gdharness] the debugger did not confirm the profiler's totals within %d ms, "
					+ "so the profile may be the frames that arrived without them"
				)
				% waits
			)
		)


func _debugger_answered(waits: int) -> bool:
	_profile_received = false
	EngineDebugger.send_message(PROFILE_SENT, [])
	var deadline: int = Time.get_ticks_msec() + waits
	while not _profile_received and Time.get_ticks_msec() < deadline:
		for _poll: int in POLLS_PER_READ:
			EngineDebugger.line_poll()
		OS.delay_msec(5)
	return _profile_received


func _send_profile_now(_params: Dictionary) -> Dictionary:
	if not (EngineDebugger.is_active() and EngineDebugger.is_profiling("servers")):
		return { "sent": false }
	_send_the_profile()
	return { "sent": true, "confirmed": _profile_received }


func _calibrate_the_profiler() -> void:
	var profiling: bool = EngineDebugger.is_active() and EngineDebugger.is_profiling("servers")
	if not profiling:
		_profiler_calibrated = false
		return
	if _profiler_calibrated:
		return
	_profiler_calibrated = true
	for _call: int in PROFILER_PROBE_CALLS:
		_profiler_probe()


func _profiler_probe() -> void:
	pass


func _on_debugger_message(message: String, _data: Array) -> bool:
	if PROFILE_CAPTURE + ":" + message == PROFILE_RECEIVED:
		_profile_received = true
		return true
	return false


func _report_errors() -> void:
	if not OS.get_environment(EDITOR_PID_VARIABLE).is_valid_int():
		return
	var directory: String = _announcement_directory()
	var made: Error = DirAccess.make_dir_recursive_absolute(directory)
	if made != OK and made != ERR_ALREADY_EXISTS:
		return
	_errors = GdhErrorReport.new(directory.path_join(ERROR_REPORT_NAME % OS.get_process_id()))
	OS.add_logger(_errors)


func _drain(client: StreamPeerTCP) -> bool:
	var owed: PackedByteArray = _outgoing.get(client, PackedByteArray())
	if owed.is_empty():
		return true
	var sent: Array = client.put_partial_data(owed)
	if sent[0] != OK:
		return false
	_outgoing[client] = owed.slice(GdhRead.as_int(sent[1]))
	return true


func _receive(client: StreamPeerTCP, bytes: PackedByteArray) -> void:
	var buffered: PackedByteArray = _pending.get(client, PackedByteArray())
	buffered.append_array(bytes)
	var start: int = 0
	var newline: int = buffered.find(10, start)
	while newline != -1:
		var line: String = buffered.slice(start, newline).get_string_from_utf8().strip_edges()
		start = newline + 1
		newline = buffered.find(10, start)
		if line.is_empty():
			continue
		if not _proven.has(client):
			if not _carries_the_key(line):
				client.disconnect_from_host()
				return
			_proven[client] = true
			_send_welcome(client)
		_handle_message.call(client, line)
	_pending[client] = buffered.slice(start)


func _start_server() -> void:
	if not OS.is_debug_build():
		_enabled = false
		return

	if (
		_script_run()
		and not GdhRead.as_bool(ProjectSettings.get_setting(SCRIPT_RUNS_SETTING, false))
	):
		_enabled = false
		return

	var prefixes: Variant = ProjectSettings.get_setting(QUIET_SCENES_SETTING, PackedStringArray())
	if not _profiled_from_start and not quiet_scene_in(OS.get_cmdline_args(), prefixes).is_empty():
		_enabled = false
		return

	if spread_engine(OS.get_cmdline_user_args()):
		_enabled = false
		return

	_server = TCPServer.new()
	var bind_address: String = str(
		ProjectSettings.get_setting(BIND_ADDRESS_SETTING, DEFAULT_BIND_ADDRESS)
	)
	var wanted_port: int = GdhRead.as_int(ProjectSettings.get_setting(PORT_SETTING, 0))
	var error: Error = _server.listen(wanted_port, bind_address)
	if error != OK:
		# A warning, not an error: callers treat any ERROR line on stderr as a failed operation.
		push_warning(
			(
				"[gdharness] runtime port %d is unavailable (%s), running without a server"
				% [wanted_port, error]
			)
		)
		_enabled = false
		return

	_port = _server.get_local_port()
	_key = Crypto.new().generate_random_bytes(32).hex_encode()
	_announce(bind_address)
	var listening: String = (
		"[gdharness] runtime listening on %s:%d, announced at %s"
		% [bind_address, _port, _announcement]
	)
	if _errors != null:
		_errors.take_the_console(listening)
	else:
		print(listening)


static func quiet_scene_in(given: PackedStringArray, prefixes: Variant) -> String:
	var folders: PackedStringArray = []
	if prefixes is PackedStringArray:
		folders = prefixes
	elif prefixes is Array:
		var listed: Array = prefixes
		for prefix: Variant in listed:
			if prefix is String:
				var _kept: bool = folders.append(str(prefix))
	for argument: String in given:
		if (
			argument.begins_with("-")
			or not SCENE_EXTENSIONS.has(argument.get_extension().to_lower())
		):
			continue
		var scene: String = ProjectSettings.localize_path(argument)
		for folder: String in folders:
			if not folder.is_empty() and scene.begins_with(folder):
				return scene
	return ""


static func spread_engine(given: PackedStringArray) -> bool:
	for argument: String in given:
		if argument.begins_with(SPREAD_ARGUMENTS):
			return true
	return false


func _script_run() -> bool:
	var given: PackedStringArray = OS.get_cmdline_args()
	for flag: String in SCRIPT_FLAGS:
		if given.has(flag):
			return true
	return false


func _announcement_directory() -> String:
	var explicit: String = OS.get_environment("GDHARNESS_RUNTIME_DIR")
	if not explicit.is_empty():
		return explicit
	var per_user: String = OS.get_environment("XDG_RUNTIME_DIR")
	var base: String = per_user if not per_user.is_empty() else OS.get_temp_dir()
	return base.path_join("gdharness")


func _announce(bind_address: String) -> void:
	var directory: String = _announcement_directory()
	var made: Error = DirAccess.make_dir_recursive_absolute(directory)
	if made != OK and made != ERR_ALREADY_EXISTS:
		push_warning(
			(
				"[gdharness] cannot create %s (%s), so the server will not find this game"
				% [directory, made]
			)
		)
		return
	var path: String = directory.path_join("runtime-%d.json" % OS.get_process_id())
	var staged: String = path + ".tmp"
	var file: FileAccess = FileAccess.open(staged, FileAccess.WRITE)
	if file == null:
		push_warning(
			(
				"[gdharness] cannot write %s (%s), so the server will not find this game"
				% [staged, FileAccess.get_open_error()]
			)
		)
		return
	# Before the key is in it, since the temporary directory is every user's on Linux. Windows has
	# no
	# such bits and refuses the call.
	var _owner_only: Error = FileAccess.set_unix_permissions(
		staged, FileAccess.UNIX_READ_OWNER | FileAccess.UNIX_WRITE_OWNER
	)
	var announced: Dictionary = _identity(bind_address)
	announced["key"] = _key
	var written: bool = file.store_string(JSON.stringify(announced))
	file.close()
	if not written:
		push_warning("[gdharness] cannot write %s, so the server will not find this game" % staged)
		_unstage(staged)
		return
	var moved: Error = DirAccess.rename_absolute(staged, path)
	if moved != OK:
		push_warning(
			(
				"[gdharness] cannot move %s to %s (%s), so the server will not find this game"
				% [staged, path, moved]
			)
		)
		_unstage(staged)
		return
	_announcement = path


func _unstage(staged: String) -> void:
	var _removed: Error = DirAccess.remove_absolute(staged)


func _identity(bind_address: String) -> Dictionary:
	# An exported game's res:// has no folder, and FileAccess falls through to the working folder.
	var folder: String = ProjectSettings.globalize_path("res://")
	var exported: bool = folder.is_empty()
	if exported:
		folder = OS.get_environment(RUN_PROJECT_VARIABLE)
	var identity: Dictionary = {
		"protocol": PROTOCOL,
		"pid": OS.get_process_id(),
		"port": _port,
		"address": bind_address,
		"project":
		{
			"name": str(ProjectSettings.get_setting("application/config/name", "")),
			"path": folder.rstrip("/"),
		},
		"godot": Engine.get_version_info().get("string", ""),
		"user_dir": OS.get_user_data_dir(),
		"addon_version": _loaded_version,
		"addon_digest": _loaded_digest,
	}
	var played_by: String = OS.get_environment(EDITOR_PID_VARIABLE)
	if played_by.is_valid_int():
		identity["editor_pid"] = played_by.to_int()
	if exported:
		identity["exported"] = true
	return identity


static func _read_marker(path: String) -> String:
	if not FileAccess.file_exists(path):
		return ""
	var file: FileAccess = FileAccess.open(path, FileAccess.READ)
	if file == null:
		return ""
	var text: String = file.get_as_text().strip_edges()
	file.close()
	return text


func _carries_the_key(line: String) -> bool:
	var json: JSON = JSON.new()
	if json.parse(line) != OK or not json.get_data() is Dictionary:
		return false
	var fields: Dictionary = json.get_data()
	var given: Variant = fields.get("key")
	return given is String and str(given) == _key


func _send_welcome(client: StreamPeerTCP) -> void:
	var welcome: Dictionary = _identity(
		str(ProjectSettings.get_setting(BIND_ADDRESS_SETTING, DEFAULT_BIND_ADDRESS))
	)
	welcome["type"] = "welcome"
	welcome["commands"] = _command_names()
	_send_response(client, welcome)


func _handle_message(client: StreamPeerTCP, line: String) -> void:
	var json: JSON = JSON.new()
	if json.parse(line) != OK:
		_send_error(client, null, "Invalid JSON: " + json.get_error_message())
		return

	var message: Variant = json.get_data()
	if not message is Dictionary:
		_send_error(client, null, "A request must be an object")
		return

	var fields: Dictionary = message
	var request_id: Variant = fields.get("id", null)
	if request_id == null:
		_send_error(client, null, "A request must carry an id")
		return

	var command: String = str(fields.get("command", ""))
	var params: Variant = fields.get("params", {})
	if not params is Dictionary:
		_send_error(client, request_id, "params must be an object")
		return
	var arguments: Dictionary = params

	var result: Dictionary = await _execute_command(command, arguments)
	result["id"] = request_id
	if client.get_status() == StreamPeerTCP.STATUS_CONNECTED:
		_send_response(client, result)


# A recording, a replay and a sequence count frames that pass, which a frozen game spends idle.
func _clock_refusal(command: String) -> String:
	var recorder: Object = _modules.get(REPLAY)
	if command == "freeze_time" and recorder != null:
		return str(recorder.call(&"keeps_time"))
	var steps: Object = _modules.get(STEPS)
	var counted: bool = command in ["inject_record", "inject_replay", "inject_sequence"]
	if counted and steps != null and steps.call(&"frozen"):
		return "The game is frozen: runtime_invoke resume first, then send this again."
	return ""


func _execute_command(command: String, params: Dictionary) -> Dictionary:
	var handler: Callable = _handler(command)
	if not handler.is_valid():
		return {
			"type": "error",
			"message": "Unknown command: %s. Commands: %s" % [command, ", ".join(_command_names())],
		}
	var steps: Object = _modules.get(STEPS)
	var answered_by: Array = MODULE_COMMANDS.get(command, [""])
	if steps != null and INPUT_MODULES.has(str(answered_by[0])) and steps.call(&"holds_input"):
		return steps.call(&"hold_input", command, params)
	var refusal: String = _clock_refusal(command)
	if not refusal.is_empty():
		return { "type": "error", "message": refusal }
	var waits: Object = _modules.get(WAITS)
	if waits != null:
		var _seen: Variant = waits.call(&"saw_call", command, params)
	var clips: Object = _modules.get(CLIPS)
	if clips != null:
		var _kept: Variant = clips.call(&"saw_call", command, params)
	var recorder: Object = _modules.get(REPLAY)
	if recorder != null:
		var _passed: Variant = recorder.call(&"saw_call", command, params)
	var errors: GdhCallErrors.GdhCollected = GdhCallErrors.GdhCollected.new()
	errors.reads_only = params.get("reads_only", false) == true
	var before: GdhCallErrors.GdhCollected = GdhCallErrors.bind(errors)
	# Through the object's callv: the engine refuses a Callable's call of a function that awaits
	# when not awaited.
	var module: Object = handler.get_object()
	var answer: Variant = module.callv(handler.get_method(), [params])
	var _rebound: GdhCallErrors.GdhCollected = GdhCallErrors.bind(before)
	if answer is Object:
		var state: Object = answer
		if state != null and state.get_class() == "GDScriptFunctionState":
			answer = await Signal(state, &"completed")
	var result: Dictionary = answer
	GdhCallErrors.attach(result, errors)
	return result


func _frozen_now() -> bool:
	var steps: Object = _modules.get(STEPS)
	return steps != null and steps.call(&"holds_input")


func _ping(_params: Dictionary) -> Dictionary:
	return { "type": "pong", "timestamp": Time.get_unix_time_from_system() }


func _close_game(_params: Dictionary) -> Dictionary:
	_close_asked = true
	_close_frames = 0
	return { "type": "closing", "acceptsQuit": get_tree().auto_accept_quit }


func _deliver_close() -> void:
	var root: Window = get_tree().root
	root.propagate_notification(NOTIFICATION_WM_CLOSE_REQUEST)
	root.close_requested.emit()


static func _is_empty(owed: Variant) -> bool:
	var bytes: PackedByteArray = owed
	return bytes.is_empty()


func _send_response(client: StreamPeerTCP, data: Dictionary) -> void:
	var owed: PackedByteArray = _outgoing.get(client, PackedByteArray())
	owed.append_array((JSON.stringify(data, "", false) + "\n").to_utf8_buffer())
	_outgoing[client] = owed


func _send_error(client: StreamPeerTCP, request_id: Variant, message: String) -> void:
	_send_response(client, { "type": "error", "message": message, "id": request_id })


func _takes_the_close() -> bool:
	return not is_inside_tree() or get_tree().auto_accept_quit


func _cleanup() -> void:
	for client: StreamPeerTCP in _clients:
		client.disconnect_from_host()
	_clients.clear()
	_proven.clear()
	_pending.clear()
	_outgoing.clear()
	# A threaded request nobody takes leaves its load token behind, reported as a leaked instance at
	# exit.
	_queued.clear()
	if not _in_flight.is_empty():
		var _taken: Resource = ResourceLoader.load_threaded_get(_in_flight)
		_in_flight = ""

	if _server:
		_server.stop()
		_server = null

	if not _announcement.is_empty():
		var removed: Error = DirAccess.remove_absolute(_announcement)
		if removed != OK:
			push_warning(
				(
					"[gdharness] cannot remove %s, so the server will find a game that is gone"
					% _announcement
				)
			)
		_announcement = ""
