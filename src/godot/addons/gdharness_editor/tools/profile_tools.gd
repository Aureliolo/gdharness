@tool
extends Node
## The engine's script profiler on a game the editor plays, summed for the server. The editor takes
## the `servers:*` messages before any EditorDebuggerPlugin (4.7.2), so they are read from the
## `debug_data` signal of each ScriptEditorDebugger, found by class.

const GdhRead = preload("../reading.gd")
## The most functions a frame may carry when the server does not say. The engine names a function
## once, and the game's debugger queue drops those messages past its size.
const FRAME_FUNCTIONS: int = 1536
const DEBUGGER_CLASS: String = "ScriptEditorDebugger"
## The tooltip of the debugger's button that switches error breaks, as Godot 4.7 words it.
const IGNORE_ERROR_BREAKS: String = "Ignore Error Breaks"
## What a quitting game sends after its profile's totals, and the answer it waits for. Kept in step
## with the runtime addon's runtime_autoload.gd.
const PROFILE_CAPTURE: String = "gdharness"
const PROFILE_SENT: String = "gdharness:profile_sent"
const PROFILE_RECEIVED: String = "gdharness:profile_received"
## Set in the environment a played game inherits, when the play is to be profiled from its start.
## Kept in step with the runtime addon's runtime_autoload.gd.
const PROFILE_FROM_START: String = "GDHARNESS_PROFILE_FROM_START"

var _editor_plugin: EditorPlugin = null
var _sessions: GdhSessions = null
## The debugger tabs connected to, by instance id, so none is connected twice.
var _hooked: Dictionary[int, bool] = {}
## A play asked to be profiled before its session started.
var _armed: bool = false
var _session: int = -1
var _started_msec: int = 0
var _last_frame_msec: int = -1
var _frames: int = 0
var _complete: bool = false
var _frame_functions: int = FRAME_FUNCTIONS
## Whether native calls are timed, which the server asks for. Off by default, because the engine
## reads an object's class after a dynamic call to free() has destroyed it.
var _engine_calls: bool = false
## Frames that carried as many functions as were asked for, and whether the totals did.
var _capped_frames: int = 0
var _total_capped: bool = false
var _names: Dictionary[int, String] = {}
## Per signature: calls, self seconds, total seconds.
var _totals: Dictionary[String, PackedFloat64Array] = {}


func _exit_tree() -> void:
	if _editor_plugin != null and _sessions != null:
		_editor_plugin.remove_debugger_plugin(_sessions)
	_sessions = null


func set_editor_plugin(plugin: EditorPlugin) -> void:
	_editor_plugin = plugin
	_sessions = GdhSessions.new()
	var joined: int = _sessions.session_started.connect(_on_session_started)
	if joined != OK:
		push_error("gdharness could not watch debugger sessions start: %d" % joined)
	plugin.add_debugger_plugin(_sessions)


## Switches the profiler on for the game being played, or with [code]arm[/code] for the next one,
## never the one playing: a start ends the game before it, which can still be going. What was summed
## before is dropped.
func profile_start(args: Dictionary) -> Dictionary:
	if _hook() == 0:
		return {
			"ok": false,
			"error":
			(
				(
					"This editor's debugger has no %s node to read the profiler from, which is "
					+ "where Godot 4.7 keeps it: a Godot that moved it has to be met by a "
					+ "gdharness that knows where."
				)
				% DEBUGGER_CLASS
			),
		}
	_reset()
	var asked: int = GdhRead.as_int(args.get("frameFunctions", FRAME_FUNCTIONS))
	_frame_functions = asked if asked > 0 else FRAME_FUNCTIONS
	_engine_calls = GdhRead.as_bool(args.get("engineCalls", false))
	if GdhRead.as_bool(args.get("arm", false)):
		_armed = true
		# The next game inherits the editor's environment, which tells its runtime addon to hold its
		# start until the profiler is on, as the session's start switches it on with a message the
		# game reads on a later poll.
		OS.set_environment(PROFILE_FROM_START, "1")
		return { "ok": true, "started": false, "armed": true, "session": -1 }
	var active: int = _active_session()
	if active < 0:
		return { "ok": true, "started": false, "armed": false, "session": -1 }
	_switch_on(active)
	return { "ok": true, "started": true, "armed": false, "session": active }


func profile_read(_args: Dictionary) -> Dictionary:
	var functions: Dictionary = {}
	for signature: String in _totals:
		functions[signature] = Array(_totals[signature])
	return {
		"ok": true,
		"profiled": _session >= 0,
		"armed": _armed,
		"session": _session,
		"playing": EditorInterface.is_playing_scene(),
		"frames": _frames,
		"complete": _complete,
		"frameFunctions": _frame_functions,
		"engineCalls": _engine_calls,
		"cappedFrames": _capped_frames,
		"totalCapped": _total_capped,
		"coveredMs": _last_frame_msec - _started_msec if _last_frame_msec >= 0 else 0,
		"functions": functions,
	}


## Holds the played game's error breaks off with [code]ignore[/code], else gives them back to the
## editor's button. A parse error inside an evaluate would break and hold the game with the evaluate
## unanswered. The button's state is unreadable, so it is given back by pressing it twice.
func error_breaks(args: Dictionary) -> Dictionary:
	var active: int = _active_session()
	if active < 0:
		return { "ok": true, "session": -1 }
	if GdhRead.as_bool(args.get("ignore", false)):
		_sessions.get_session(active).send_message("set_ignore_error_breaks", [true])
		return { "ok": true, "session": active }
	var tabs: Array[Node] = EditorInterface.get_base_control().find_children(
		"*", DEBUGGER_CLASS, true, false
	)
	if active < tabs.size():
		for found: Node in tabs[active].find_children("*", "Button", true, false):
			var button: Button = found as Button
			if button.tooltip_text == IGNORE_ERROR_BREAKS:
				button.pressed.emit()
				button.pressed.emit()
				return { "ok": true, "session": active }
	_sessions.get_session(active).send_message("set_ignore_error_breaks", [false])
	return {
		"ok": true,
		"session": active,
		"note":
		(
			"This editor's debugger has no %s button, so the game breaks on errors again whatever "
			+ "the editor is set to."
		) % IGNORE_ERROR_BREAKS,
	}


func _reset() -> void:
	_armed = false
	OS.unset_environment(PROFILE_FROM_START)
	_session = -1
	_frames = 0
	_complete = false
	_capped_frames = 0
	_total_capped = false
	_last_frame_msec = -1
	_names.clear()
	_totals.clear()


func _active_session() -> int:
	if _sessions == null:
		return -1
	# Untyped, since the engine builds the list without a type: a typed Array fails at runtime.
	var all: Array = _sessions.get_sessions()
	for index: int in all.size():
		var listed: Variant = all[index]
		if not listed is EditorDebuggerSession:
			continue
		var session: EditorDebuggerSession = listed
		if session.is_active():
			return index
	return -1


func _switch_on(session_id: int) -> void:
	_session = session_id
	_started_msec = Time.get_ticks_msec()
	var session: EditorDebuggerSession = _sessions.get_session(session_id)
	# With native calls timed, a call through an engine method leaves the caller's self time.
	session.toggle_profiler("servers", true, [_frame_functions, _engine_calls])


## A play asked to be profiled is switched on as it starts. Any other play drops what is held, since
## the next game runs in the same session.
func _on_session_started(session_id: int) -> void:
	if not _armed:
		_reset()
		return
	_armed = false
	# The game has started with it by now, and a later play must not.
	OS.unset_environment(PROFILE_FROM_START)
	if _hook() > 0:
		_switch_on(session_id)


func _hook() -> int:
	var found: Array[Node] = EditorInterface.get_base_control().find_children(
		"*", DEBUGGER_CLASS, true, false
	)
	for index: int in found.size():
		var tab: Node = found[index]
		var id: int = tab.get_instance_id()
		if not _hooked.has(id) and tab.has_signal("debug_data"):
			var joined: Error = tab.connect("debug_data", _on_debug_data.bind(index))
			if joined != OK:
				push_error("gdharness could not read debugger tab %d: %d" % [index, joined])
			_hooked[id] = true
	return found.size()


func _on_debug_data(message: String, data: Array, session_id: int) -> void:
	if session_id != _session:
		return
	if message == "servers:function_signature" and data.size() >= 2:
		_names[GdhRead.as_int(data[1])] = str(data[0])
	elif message == "servers:profile_frame":
		var carried: int = _add(data, _totals)
		if carried >= 0:
			_frames += 1
			_capped_frames += 1 if carried >= _frame_functions else 0
			_last_frame_msec = Time.get_ticks_msec()
	elif message == "servers:profile_total":
		# The engine's own count since the profiler started, so it replaces the frames' sum.
		var whole: Dictionary[String, PackedFloat64Array] = {}
		var carried: int = _add(data, whole)
		if carried >= 0:
			# Apart from engine time: GDScript clears a function's engine calls at each frame's
			# end, so its totals hold only those since the last frame, and the frames hold the rest.
			for signature: String in whole:
				if _totals.has(signature):
					var sum: PackedFloat64Array = whole[signature]
					sum[3] += _totals[signature][3]
					whole[signature] = sum
			_totals = whole
			_complete = true
			_total_capped = carried >= _frame_functions
			_last_frame_msec = Time.get_ticks_msec()


## Adds one frame's functions into [param into], reading past the servers' section: six frame times,
## the server count, each server's name and fields, then five numbers per function. Answers how many
## it carried, or -1 for an unreadable frame.
func _add(data: Array, into: Dictionary[String, PackedFloat64Array]) -> int:
	var at: int = 6
	if data.size() <= at:
		return -1
	var servers: int = GdhRead.as_int(data[at])
	at += 1
	for _server: int in servers:
		if data.size() <= at + 1:
			return -1
		at += 2 + GdhRead.as_int(data[at + 1])
	if data.size() <= at:
		return -1
	var values: int = GdhRead.as_int(data[at])
	at += 1
	if values % 5 != 0 or data.size() < at + values:
		return -1
	var carried: int = 0
	for index: int in range(at, at + values, 5):
		var id: int = GdhRead.as_int(data[index])
		var signature: String = _names[id] if _names.has(id) else "#%d" % id
		var sum: PackedFloat64Array = (
			into[signature] if into.has(signature) else PackedFloat64Array([0, 0, 0, 0])
		)
		sum[0] += GdhRead.as_float(data[index + 1])
		sum[1] += GdhRead.as_float(data[index + 2])
		sum[2] += GdhRead.as_float(data[index + 3])
		sum[3] += GdhRead.as_float(data[index + 4])
		into[signature] = sum
		carried += 1
	return carried


## The editor's debugger sessions, numbered as the editor numbers its debugger tabs.
class GdhSessions:
	extends EditorDebuggerPlugin

	signal session_started(session_id: int)

	func _setup_session(session_id: int) -> void:
		var session: EditorDebuggerSession = get_session(session_id)
		# int rather than Error: Signal.connect answers with a plain int.
		var joined: int = session.started.connect(func() -> void: session_started.emit(session_id))
		if joined != OK:
			push_error(
				"gdharness could not watch debugger session %d start: %d" % [session_id, joined]
			)

	func _has_capture(capture: String) -> bool:
		return capture == PROFILE_CAPTURE

	## Answers a quitting game that its totals arrived, which it waits for before exiting.
	func _capture(message: String, _data: Array, session_id: int) -> bool:
		if message != PROFILE_SENT:
			return false
		get_session(session_id).send_message(PROFILE_RECEIVED, [])
		return true
