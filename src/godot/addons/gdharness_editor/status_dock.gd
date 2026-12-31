@tool
extends EditorDock

const KEPT: int = 20
const PAUSED: String = "res://.godot/gdharness/paused"
const POLLS: Array[String] = ["scan_status", "playing_status", "editor_servers", "error_breaks"]

var _status: Label = Label.new()
var _list: ItemList = ItemList.new()
var _calls: Array[Dictionary] = []
var _addon: String = ""
var _connected: bool = false
var _server: String = ""
var _pause: CheckButton = CheckButton.new()


func _init() -> void:
	name = "GdharnessStatusDock"
	title = "gdharness"
	layout_key = "gdharness"
	default_slot = EditorDock.DOCK_SLOT_BOTTOM
	available_layouts = EditorDock.DOCK_LAYOUT_ALL

	var rows: VBoxContainer = VBoxContainer.new()
	add_child(rows)
	var top: HBoxContainer = HBoxContainer.new()
	rows.add_child(top)
	_status.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_status.text_overrun_behavior = TextServer.OVERRUN_TRIM_ELLIPSIS
	top.add_child(_status)
	_pause.text = "Pause agent"
	_pause.tooltip_text = "The agent can still read, but changes and runs nothing."
	_pause.set_pressed_no_signal(FileAccess.file_exists(PAUSED))
	if _pause.toggled.connect(_on_pause) != OK:
		push_error("gdharness: could not listen to the pause switch")
	top.add_child(_pause)
	var copy: Button = Button.new()
	copy.text = "Copy report"
	copy.tooltip_text = "Versions and last calls for an issue, without local paths."
	var joined: int = copy.pressed.connect(_on_copy)
	if joined != OK:
		push_error("gdharness: could not listen to the report button")
	top.add_child(copy)
	_list.size_flags_vertical = Control.SIZE_EXPAND_FILL
	_list.custom_minimum_size = Vector2(0, 100) * EditorInterface.get_editor_scale()
	rows.add_child(_list)


func _notification(what: int) -> void:
	if what == NOTIFICATION_THEME_CHANGED:
		_show_calls()


func show_server(connected: bool, addon_version: String, server_version: String) -> void:
	_connected = connected
	_addon = addon_version
	_server = server_version
	var server: String = "No server connected"
	if connected:
		server = "Server connected, " + _named(server_version)
	_status.text = "%s. Addon %s." % [server, _named(addon_version)]


func record(tool_name: String, error: String, asked: Dictionary) -> void:
	if error.is_empty() and POLLS.has(tool_name):
		return
	var call_id: String = str(asked.get("call", ""))
	for at: int in _calls.size():
		if not call_id.is_empty() and _calls[at]["call"] == call_id:
			_calls.remove_at(at)
			break
	var shown: String = str(asked.get("name", tool_name))
	_calls.push_front({ "tool": shown, "call": call_id, "error": error })
	if _calls.size() > KEPT:
		_calls.pop_back()
	_show_calls()


func report() -> String:
	var lines: PackedStringArray = [
		"gdharness editor report",
		"Server: " + (_named(_server) if _connected else "not connected"),
		"Addon: " + _named(_addon),
		"Godot: " + str(Engine.get_version_info()["string"]),
		"OS: " + OS.get_name(),
		"Last calls, newest first:",
	]
	for entry: Dictionary in _calls:
		var _added: bool = lines.append("- " + _line(entry))
	var home: String = OS.get_environment("USERPROFILE" if OS.get_name() == "Windows" else "HOME")
	return scrubbed("\n".join(lines), ProjectSettings.globalize_path("res://"), home)


static func scrubbed(text: String, project: String, home: String) -> String:
	var clean: String = text.replace("\\", "/")
	var named: Dictionary = { project: "<project>", home: "<home>" }
	for folder: String in named:
		var at: String = folder.replace("\\", "/").trim_suffix("/")
		if not at.is_empty():
			clean = clean.replacen(at, str(named[folder]))
	var path: RegEx = RegEx.create_from_string(
		(
			"(?<![\\w.>/])(?<!res:)(?<!user:)(?<!uid:)(?<!ws:)(?<!http:)(?<!https:)"
			+ "(?:[A-Za-z]:/|//?)(?:[^/\\s'\"]+(?: [^/\\s'\":]+)*/)*[^/\\s'\"]*"
		)
	)
	return path.sub(clean, "<path>", true)


static func _named(version: String) -> String:
	return "version unknown" if version.is_empty() else version


static func _line(entry: Dictionary) -> String:
	var error: String = str(entry["error"])
	if error.is_empty():
		return "ok %s" % entry["tool"]
	return "failed %s: %s" % [entry["tool"], error.replace("\n", " ")]


func _show_calls() -> void:
	_list.clear()
	for entry: Dictionary in _calls:
		var at: int = _list.add_item(_line(entry), null, false)
		_list.set_item_tooltip(at, str(entry["error"]))
		if not str(entry["error"]).is_empty():
			_list.set_item_custom_fg_color(at, get_theme_color("error_color", "Editor"))


func _on_pause(paused: bool) -> void:
	var failed: Error = OK
	if paused:
		var _made: Error = DirAccess.make_dir_recursive_absolute(PAUSED.get_base_dir())
		var file: FileAccess = FileAccess.open(PAUSED, FileAccess.WRITE)
		if file == null:
			failed = FileAccess.get_open_error()
	elif FileAccess.file_exists(PAUSED):
		failed = DirAccess.remove_absolute(PAUSED)
	if failed != OK:
		_pause.set_pressed_no_signal(not paused)
		push_error("gdharness: could not change %s: %s" % [PAUSED, error_string(failed)])


func _on_copy() -> void:
	DisplayServer.clipboard_set(report())
