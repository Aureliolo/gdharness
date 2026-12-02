extends Node
## The runtime autoload: a TCP server inside the running game, with the command table. The port is
## the operating system's, announced in a file named after the process id. Both directions carry one
## JSON object per line.

const GdhCallErrors = preload("call_errors.gd")
const GdhErrorReport = preload("error_report.gd")
const GdhFrames = preload("runtime_frames.gd")
const GdhRead = preload("reading.gd")
## Where the modules are loaded from.
const ADDON_DIR: String = "res://addons/gdharness_runtime/"
## The modules that answer commands, compiled on the engine's loading threads rather than preloaded.
## A preload compiles every module on each debug start, and compiling at a command stalls a frame.
const QUERIES: String = "runtime_queries.gd"
const CHANGES: String = "runtime_changes.gd"
const INPUT: String = "runtime_input.gd"
const TYPING: String = "runtime_typing.gd"
const PAD: String = "runtime_pad.gd"
const TOUCH: String = "runtime_touch.gd"
const CAPTURE: String = "runtime_capture.gd"
const WAITS: String = "runtime_waits.gd"
const ACCESSIBILITY: String = "runtime_accessibility.gd"
const VALUES: String = "runtime_values.gd"
## Every module in the order a loading thread compiles them: the values one first.
const MODULES: PackedStringArray = [
	VALUES, QUERIES, WAITS, INPUT, TYPING, CHANGES, CAPTURE, PAD, TOUCH, ACCESSIBILITY,
]
const MODULE_COMMANDS: Dictionary = {
	"get_tree": [QUERIES, "get_tree"],
	"find_nodes": [QUERIES, "find_nodes"],
	"read_text": [QUERIES, "read_text"],
	"get_rect": [QUERIES, "get_rect"],
	"get_property": [QUERIES, "get_property"],
	"set_property": [CHANGES, "set_property"],
	"call_method": [CHANGES, "call_method"],
	"get_metrics": [QUERIES, "get_metrics"],
	"get_accessibility": [ACCESSIBILITY, "get_accessibility"],
	"capture_screenshot": [CAPTURE, "capture_screenshot"],
	"capture_viewport": [CAPTURE, "capture_viewport"],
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
	"click": [INPUT, "click"],
	"choose": [TYPING, "choose"],
	"wait_frames": [WAITS, "wait_frames"],
	"wait_seconds": [WAITS, "wait_seconds"],
	"wait_signal": [WAITS, "wait_signal"],
	"watch_signal": [WAITS, "watch_signal"],
	"watch_recorded": [WAITS, "recorded"],
	"wait_until": [WAITS, "wait_until"],
}
## The size the engine gives a headless game's root viewport, as `HEADLESS_VIEWPORT` in
## runtime_targets.gd.
const HEADLESS_VIEWPORT: Vector2 = Vector2(64, 64)
const PROTOCOL: int = 3
const DEFAULT_BIND_ADDRESS: String = "127.0.0.1"
const BIND_ADDRESS_SETTING: String = "gdharness/runtime/bind_address"
## 0 asks the operating system for a free port, which the server expects. A fixed port is for a
## client that cannot read the announcement.
const PORT_SETTING: String = "gdharness/runtime/port"
## The debugger messages that confirm a profile's totals arrived: the game sends the first, the
## debugger answers with the second. Kept in step with `PROFILE_SENT` and `PROFILE_RECEIVED` in
## src/script-profile.ts and profile_tools.gd.
const PROFILE_CAPTURE: String = "gdharness"
const PROFILE_SENT: String = "gdharness:profile_sent"
const PROFILE_RECEIVED: String = "gdharness:profile_received"
## The longest a quitting game waits for a debugger that may not answer, such as an editor without
## the addon.
const PROFILE_CONFIRM_MS: int = 3000
## The longest it waits for a debugger gdharness gave it: long enough for one far behind.
const PROFILE_ANSWERED_MS: int = 60000
## Calls of the empty function that measure the profiler's cost per call, enough to lose the clock's
## microsecond steps.
const PROFILER_PROBE_CALLS: int = 10000
## Calls of `EngineDebugger.line_poll` per read of the debugger's messages: it reads on every
## 2048th.
const POLLS_PER_READ: int = 2048
## The most frames a close waits for its answer to leave, so a client that stopped reading cannot
## hold it for ever.
const CLOSE_AFTER_FRAMES: int = 30
## Set in a game's environment to profile it from its start. Kept in step with `PROFILE_FROM_START`
## in the server.
const PROFILE_FROM_START: String = "GDHARNESS_PROFILE_FROM_START"
## How long such a game waits for its debugger to switch the profiler on.
const PROFILER_WAIT_MS: int = 5000
## How the engine is told to run a script instead of the game: `godot -s thing.gd`.
const SCRIPT_FLAGS: PackedStringArray = ["-s", "--script"]
const SCRIPT_RUNS_SETTING: String = "gdharness/runtime/serve_script_runs"
## The `res://` folders of scenes that are not the game, such as a bench, which are not served. Kept
## in step with `QUIET_SCENES_SETTING` in src/setup.ts.
const QUIET_SCENES_SETTING: String = "gdharness/runtime/quiet_scenes_under"
## What every user argument `gdharness spread` hands its engines starts with. Kept in step with
## GdhShare in addons/gdharness_tests/share.gd.
const SPREAD_ARGUMENTS: String = "--gdh-share"
const SCENE_EXTENSIONS: PackedStringArray = ["tscn", "scn", "escn", "res", "tres"]
## The variable the editor addon puts in its environment, which says which editor played this game.
## Kept in step with `EDITOR_PID_VARIABLE` in the editor addon's bridge client.
const EDITOR_PID_VARIABLE: String = "GDHARNESS_EDITOR_PID"
## The directory the keeper reads, once the game has exited, to learn whether it set a restart with
## OS.set_restart_on_exit, which from outside looks like a worker started in its last moments. Kept
## in step with `EXIT_NOTES_VARIABLE` in src/keeper.ts.
const EXIT_NOTES_VARIABLE: String = "GDHARNESS_EXIT_NOTES"
## The file the engine's error reports go to, beside the announcement. Kept in step with
## `errorReportPath` in src/runtime-client.ts.
const ERROR_REPORT_NAME: String = "runtime-%d.log"
## Written beside this addon by setup and upgrade. Kept in step with `VERSION_MARKER` and
## `DIGEST_MARKER` in src/setup.ts.
const VERSION_MARKER: String = "res://addons/gdharness_runtime/.gdharness-version"
const DIGEST_MARKER: String = "res://addons/gdharness_runtime/.gdharness-digest"

## The values module every other module reads and writes values with, loaded with the first of them.
var values: RefCounted:
	get:
		if _values == null:
			_values = _compiled(VALUES).new()
		return _values

var _values: RefCounted
var _frames: GdhFrames = GdhFrames.new()
var _modules_requested: bool = false
var _in_flight: String = ""
var _queued: Array[String] = []
## Each module loaded so far, by its file. A Callable holds its object by id, so a module referenced
## only by one would be freed once it answered.
var _modules: Dictionary = {}
var _server: TCPServer
var _clients: Array[StreamPeerTCP] = []
var _pending: Dictionary = {}
## Bytes owed to each client that the socket has not taken yet, keyed by the peer. A reply is queued
## because `put_data` blocks until every byte is gone, and a client that stopped reading would
## freeze the game and its listener.
var _outgoing: Dictionary = {}
var _port: int = 0
var _enabled: bool = true
var _announcement: String = ""
## Held for as long as the game runs: a Logger the engine has is kept by reference.
var _errors: GdhErrorReport
var _commands: Dictionary = {}
## The addon this game loaded, read once at start: an upgrade rewrites the markers under a running
## game, whose code stays what it loaded. Empty when the markers cannot be read.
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
	# The TCP loop runs in _process. With PROCESS_MODE_INHERIT it stops while the tree is paused,
	# and a debug server must stay responsive then.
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
	_start_server()


func _exit_tree() -> void:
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

	# Every connection waiting rather than one a frame: the engine queues eight and refuses the
	# rest.
	while _server.is_connection_available():
		var client: StreamPeerTCP = _server.take_connection()
		if client == null:
			break
		_clients.append(client)
		_send_welcome(client)
		# Out before the request that came with it is read: a request can hold the game in a
		# breakpoint before the drain, and a server never welcomed took the game for one that had
		# not taken it.
		var _welcomed: bool = _drain(client)

	var gone: Array[StreamPeerTCP] = []
	for client: StreamPeerTCP in _clients:
		# A poll that fails is a client already gone. The answer is read so it is not dropped.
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
		# Underscore-prefixed locals say an answer is deliberately unwanted: erase answers whether
		# the key was there.
		var _had_pending: bool = _pending.erase(client)
		var _had_outgoing: bool = _outgoing.erase(client)

	# After the answer to the close has gone out: the close request reaches this node too.
	if _close_asked:
		_close_frames += 1
		if _close_frames >= CLOSE_AFTER_FRAMES or _outgoing.values().all(_is_empty):
			_close_asked = false
			_deliver_close()


## Down with the window only when the close is taken. A game that asks before quitting turns
## auto_accept_quit off, and a No left it running with no runtime. The last notification this node
## runs in a frame, so a pause stopping in this addon is let go to a breakpoint here.
func _notification(what: int) -> void:
	if what == NOTIFICATION_WM_CLOSE_REQUEST and _takes_the_close():
		_cleanup()


static func _loaded(file: String) -> GDScript:
	return load(ADDON_DIR + file) as GDScript


## Queues every module not yet compiled for a loading thread, at the first frame a served game runs.
func _request_modules() -> void:
	for file: String in MODULES:
		var path: String = ADDON_DIR + file
		if path != _in_flight and not _queued.has(path) and not ResourceLoader.has_cached(path):
			_queued.append(path)
	_advance_modules()


## Takes the module a loading thread has finished and asks for the next, one at a time: many
## threaded loads at once have deadlocked Godot's loader.
func _advance_modules() -> void:
	if not _in_flight.is_empty():
		var status: ResourceLoader.ThreadLoadStatus = ResourceLoader.load_threaded_get_status(
			_in_flight
		)
		if status == ResourceLoader.THREAD_LOAD_IN_PROGRESS:
			return
		# Taken so the loader lets go of the request. A failed one answers null, and the module's
		# first command compiles it and reports why.
		var _taken: Resource = ResourceLoader.load_threaded_get(_in_flight)
		_in_flight = ""
	while not _queued.is_empty():
		var path: String = _queued.pop_front()
		if ResourceLoader.has_cached(path):
			continue
		if ResourceLoader.load_threaded_request(path, "GDScript") == OK:
			_in_flight = path
			return


## The script of the module in [param file], finished in this frame when its loading thread has not,
## since a command acts in the frame it arrives. The thread's module is taken first, because two
## loads at once have deadlocked Godot's loader.
func _compiled(file: String) -> GDScript:
	var path: String = ADDON_DIR + file
	var cached: bool = ResourceLoader.has_cached(path)
	if not cached:
		_frames.skip_this_frame()
	if path == _in_flight or not (cached or _in_flight.is_empty()):
		var _taken: Resource = ResourceLoader.load_threaded_get(_in_flight)
		_in_flight = ""
	_queued.erase(path)
	return _loaded(file)


func _module(file: String) -> Object:
	var made: Object = _modules.get(file)
	if made != null:
		return made
	var script: GDScript = _compiled(file)
	match file:
		QUERIES:
			made = script.new(self, values, _frames)
		TYPING, PAD, TOUCH, ACCESSIBILITY:
			made = script.new(self)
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


## Gives a game with no window the size the project opens its window at, since a headless root
## viewport is 64 by 64. Set once the autoloads are in the tree, because at construction the root is
## a 100 by 100 placeholder. Script runs and release builds are left alone.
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


## Holds the game's start until the profiler is on, when asked to profile from the start. The
## debugger switches it on with a message read only on a poll, so the main scene's _ready could run
## first. Run at the autoload's construction.
func _wait_for_the_profiler() -> void:
	if OS.get_environment(PROFILE_FROM_START).is_empty():
		return
	_profiled_from_start = true
	# Read once: a process this game starts inherits the environment and must not wait as well.
	OS.unset_environment(PROFILE_FROM_START)
	if not EngineDebugger.is_active():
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


## Whether this runtime is listening for the server. The node exists in release builds and script
## runs too, so ask this rather than whether the node exists.
func serving() -> bool:
	return _enabled and _server != null and _server.is_listening()


## Whether this game restarts as it exits, once the whole tree has gone.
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


## A profiled run's totals, sent as the game quits. The engine sends them only when the profiler is
## switched off, which exit never does, so the game waits for the debugger to say it has read them.
## Sent from the root leaving, after every other node's _exit_tree.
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


## The totals sent now, for a stop that ends the game without letting it quit, which would take them
## with it.
func _send_profile_now(_params: Dictionary) -> Dictionary:
	if not (EngineDebugger.is_active() and EngineDebugger.is_profiling("servers")):
		return { "sent": false }
	_send_the_profile()
	return { "sent": true, "confirmed": _profile_received }


## What the script profiler costs per call in this game, measured once each time it is switched on.
## Its bookkeeping lands in the self time of the function called, so an empty function is called
## [constant PROFILER_PROBE_CALLS] times while it watches and the server reads its row as the cost.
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


## Does nothing, so its time under the profiler is the profiler's own. Kept in step with
## `PROFILER_PROBE` in src/script-profile.ts.
func _profiler_probe() -> void:
	pass


func _on_debugger_message(message: String, _data: Array) -> bool:
	if PROFILE_CAPTURE + ":" + message == PROFILE_RECEIVED:
		_profile_received = true
		return true
	return false


## The engine's error reports, written to a file for the server, and its prints from the announcing
## line on. Only for a game the editor plays: its stderr and the debug adapter's relay reach nobody.
## Before the server starts, so an unbindable port is reported too.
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
		if not line.is_empty():
			# Through a Callable and not awaited: a request that waits on the game must not stop the
			# others being read.
			_handle_message.call(client, line)
	_pending[client] = buffered.slice(start)


func _start_server() -> void:
	# The command set includes call_method, set_property and input injection, none of it
	# authenticated, so a release export must not serve it.
	if not OS.is_debug_build():
		_enabled = false
		return

	# And a script run has nothing to serve: autoloads come up for `godot -s` too, and many engines
	# at once would announce games that are not games.
	if (
		_script_run()
		and not GdhRead.as_bool(ProjectSettings.get_setting(SCRIPT_RUNS_SETTING, false))
	):
		_enabled = false
		return

	# Nor a scene the project says is not the game, such as a bench and the workers it starts. One
	# started to be profiled from its start is served, since only this addon hands the totals back.
	var prefixes: Variant = ProjectSettings.get_setting(QUIET_SCENES_SETTING, PackedStringArray())
	if not _profiled_from_start and not quiet_scene_in(OS.get_cmdline_args(), prefixes).is_empty():
		_enabled = false
		return

	# Nor an engine `gdharness spread` started: its workers play a bench rather than the game.
	if spread_engine(OS.get_cmdline_user_args()):
		_enabled = false
		return

	_server = TCPServer.new()
	# listen() defaults bind_address to "*", which exposes the game to the whole network.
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
	_announce(bind_address)
	var listening: String = (
		"[gdharness] runtime listening on %s:%d, announced at %s"
		% [bind_address, _port, _announcement]
	)
	# The line the server tells the two streams apart by: prints before it come from the debug
	# adapter, everything after from the file. After the announcement.
	if _errors != null:
		_errors.take_the_console(listening)
	else:
		print(listening)


## The scene [param given] names for the engine to run, as a `res://` path, when it lies under one
## of [param prefixes], else empty.
static func quiet_scene_in(given: PackedStringArray, prefixes: Variant) -> String:
	# A PackedStringArray as project.godot writes one, or an Array of strings.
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


## Where the announcement goes. Must stay in step with `runtimeDirectory` in
## src/runtime-directories.ts.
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
	# Written whole under a name no server reads and moved into place, so no look meets the file
	# empty: a server sweeping the shared directory mid-write took it for a dead game's leftover.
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
	var written: bool = file.store_string(JSON.stringify(_identity(bind_address)))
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


## Takes a staged announcement down after a failed write or move. The answer is taken, since these
## scripts compile under the game's own warning levels.
func _unstage(staged: String) -> void:
	var _removed: Error = DirAccess.remove_absolute(staged)


func _identity(bind_address: String) -> Dictionary:
	var identity: Dictionary = {
		"protocol": PROTOCOL,
		"pid": OS.get_process_id(),
		"port": _port,
		"address": bind_address,
		"project":
		{
			"name": str(ProjectSettings.get_setting("application/config/name", "")),
			"path": ProjectSettings.globalize_path("res://").rstrip("/"),
		},
		"godot": Engine.get_version_info().get("string", ""),
		# Where user:// is for this run, which only the engine can say.
		"user_dir": OS.get_user_data_dir(),
		"addon_version": _loaded_version,
		"addon_digest": _loaded_digest,
	}
	var played_by: String = OS.get_environment(EDITOR_PID_VARIABLE)
	if played_by.is_valid_int():
		identity["editor_pid"] = played_by.to_int()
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

	# A command that waits on the game suspends here and answers when done, while _process serves
	# the others. A client that hung up is not written to.
	var result: Dictionary = await _execute_command(command, arguments)
	result["id"] = request_id
	if client.get_status() == StreamPeerTCP.STATUS_CONNECTED:
		_send_response(client, result)


func _execute_command(command: String, params: Dictionary) -> Dictionary:
	var handler: Callable = _handler(command)
	if not handler.is_valid():
		return {
			"type": "error",
			"message": "Unknown command: %s. Commands: %s" % [command, ", ".join(_command_names())],
		}
	# Only a waits module already loaded can have a trace running to record the call in.
	var waits: Object = _modules.get(WAITS)
	if waits != null:
		var _seen: Variant = waits.call(&"saw_call", command, params)
	# The request's read errors are gathered while the handler runs to its first await, and a
	# handler that reads after an await binds again. The bind is undone where the handler first
	# gives control back, since its end can come inside another request's read.
	var errors: GdhCallErrors.GdhCollected = GdhCallErrors.GdhCollected.new()
	var before: GdhCallErrors.GdhCollected = GdhCallErrors.bind(errors)
	# Through the object's callv: the engine refuses a Callable's call of a function that awaits
	# when not awaited.
	var module: Object = handler.get_object()
	var answer: Variant = module.callv(handler.get_method(), [params])
	var _rebound: GdhCallErrors.GdhCollected = GdhCallErrors.bind(before)
	# A handler that awaits hands back its state at the first await, and its answer once it ends.
	if answer is Object:
		var state: Object = answer
		if state != null and state.get_class() == "GDScriptFunctionState":
			answer = await Signal(state, &"completed")
	var result: Dictionary = answer
	GdhCallErrors.attach(result, errors)
	return result


func _ping(_params: Dictionary) -> Dictionary:
	return { "type": "pong", "timestamp": Time.get_unix_time_from_system() }


## The game asked to close, as a player's close asks: answered at once, delivered once the answer
## has gone out. `acceptsQuit` says whether the tree quits by itself.
func _close_game(_params: Dictionary) -> Dictionary:
	_close_asked = true
	_close_frames = 0
	return { "type": "closing", "acceptsQuit": get_tree().auto_accept_quit }


## What a player's close does: the close request reaches every node, then the root window is asked
## to close. So the game's own close runs, a crash guard's included.
func _deliver_close() -> void:
	var root: Window = get_tree().root
	root.propagate_notification(NOTIFICATION_WM_CLOSE_REQUEST)
	root.close_requested.emit()


static func _is_empty(owed: Variant) -> bool:
	var bytes: PackedByteArray = owed
	return bytes.is_empty()


## One JSON object and a newline, queued for [method _drain]. Raw bytes, since put_utf8_string would
## prefix a length, and queued since put_data blocks the frame.
func _send_response(client: StreamPeerTCP, data: Dictionary) -> void:
	var owed: PackedByteArray = _outgoing.get(client, PackedByteArray())
	# Keys left in the order they were put in: sorted, a map read came back in another order.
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

	# The announcement goes before the process does: a crash leaves it behind, and the server drops
	# one whose process is gone.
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
