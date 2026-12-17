@tool
extends Node

const GdhRead = preload("../reading.gd")
const HEADLESS_DISPLAY: String = "headless"
const DEBUGGER_SETTING: String = "network/debug/remote_port"
const LOOPBACK: String = "127.0.0.1"
const DESKTOP_VARIABLE: String = "GDHARNESS_DESKTOP"
const RUN_ARGS_SETTING: String = "editor/run/main_run_args"
const HIDDEN_WINDOW_FPS: int = 60
const LAYOUT_FILE: String = "editor_layout.cfg"
const LAYOUT_SECTION: String = "EditorNode"

var _editor_plugin: EditorPlugin = null
var _play: int = 0
var _was_playing: bool = false
var _awaited: bool = false


func _process(_delta: float) -> void:
	_count_a_play_begun()


func set_editor_plugin(plugin: EditorPlugin) -> void:
	_editor_plugin = plugin


func _count_a_play_begun() -> void:
	var playing: bool = EditorInterface.is_playing_scene()
	if playing and not _was_playing:
		if _awaited:
			_awaited = false
		else:
			_play += 1
	_was_playing = playing


func play_scene(args: Dictionary) -> Dictionary:
	var scene_path: String = str(args.get("scenePath", ""))

	var full_path: String = ""
	if scene_path.is_empty():
		var main: String = str(ProjectSettings.get_setting("application/run/main_scene", ""))
		if main.is_empty():
			return { "ok": false, "error": "The project has no main scene to play." }
		if not ResourceLoader.exists(main, "PackedScene"):
			return {
				"ok": false,
				"error":
				(
					(
						"The main scene, %s, is not there, so the editor would ask for another "
						+ "rather than play."
					)
					% main
				),
			}
	else:
		full_path = scene_path if scene_path.begins_with("res://") else "res://" + scene_path
		if not ResourceLoader.exists(full_path, "PackedScene"):
			return { "ok": false, "error": "No scene at " + full_path }

	if EditorInterface.is_playing_scene():
		EditorInterface.stop_playing_scene()

	var debugger: int = _a_port_for_the_debugger()

	var held: String = str(ProjectSettings.get_setting(RUN_ARGS_SETTING, ""))
	var given: String = with_hidden_window_flags(
		held,
		OS.get_name() == "Windows" and not OS.get_environment(DESKTOP_VARIABLE).is_empty(),
		GdhRead.as_int(ProjectSettings.get_setting("application/run/max_fps", 0)) > 0,
	)
	# The run instances dialog fetches the setting on settings_changed, which the project emits a
	# frame late, so emit it around the play.
	if given != held:
		ProjectSettings.set_setting(RUN_ARGS_SETTING, given)
		ProjectSettings.settings_changed.emit()
	if full_path.is_empty():
		EditorInterface.play_main_scene()
	else:
		EditorInterface.play_custom_scene(full_path)
	if given != held:
		ProjectSettings.set_setting(RUN_ARGS_SETTING, held)
		ProjectSettings.settings_changed.emit()

	_play += 1
	_was_playing = EditorInterface.is_playing_scene()
	_awaited = not _was_playing

	return {
		"ok": true,
		"playing": _was_playing,
		"scenePath": EditorInterface.get_playing_scene(),
		"debugPort": debugger,
		"play": _play,
		"editorPid": OS.get_process_id(),
	}


static func with_hidden_window_flags(held: String, hidden: bool, capped: bool) -> String:
	var words: PackedStringArray = held.split(" ", false)
	if not hidden or words.has("--headless"):
		return held
	var flags: String = "--disable-vsync"
	if not capped and not words.has("--max-fps"):
		flags += " --max-fps %d" % HIDDEN_WINDOW_FPS
	var placeholder: int = held.find("%command%")
	if placeholder == -1:
		return (flags + " " + held).strip_edges()
	var after: int = placeholder + "%command%".length()
	return held.substr(0, after) + " " + flags + held.substr(after)


func _a_port_for_the_debugger() -> int:
	var settings: EditorSettings = EditorInterface.get_editor_settings()
	if settings == null or not settings.has_setting(DEBUGGER_SETTING):
		return 0
	var spare: int = _any_free_port()
	if spare > 0:
		settings.set_setting(DEBUGGER_SETTING, spare)
	return spare


static func _any_free_port() -> int:
	var probe: TCPServer = TCPServer.new()
	if probe.listen(0, LOOPBACK) != OK:
		return 0
	var port: int = probe.get_local_port()
	probe.stop()
	return port


func stop_playing(_args: Dictionary) -> Dictionary:
	var was_playing: bool = EditorInterface.is_playing_scene()
	if was_playing:
		EditorInterface.stop_playing_scene()
	_was_playing = EditorInterface.is_playing_scene()
	return { "ok": true, "wasPlaying": was_playing, "playing": _was_playing }


func restart_editor(_args: Dictionary) -> Dictionary:
	# Only an editor with a window can come back as itself: the engine hands back none of its
	# consumed arguments.
	if DisplayServer.get_name() == HEADLESS_DISPLAY:
		return {
			"ok": false,
			"error":
			(
				"This editor is headless, and the engine does not hand back the arguments it was "
				+ "started with, so nothing can bring it back as the editor it is. Start it again "
				+ "yourself."
			),
		}

	var saving: Dictionary = _save_everything()
	if not saving.has("saved"):
		return saving

	EditorInterface.restart_editor.call_deferred(true)

	return { "ok": true, "restarting": true, "saved": saving["saved"] }


static func _save_everything() -> Dictionary:
	if EditorInterface.is_playing_scene():
		EditorInterface.stop_playing_scene()
	var changed: PackedStringArray = EditorInterface.get_unsaved_scenes()
	EditorInterface.save_all_scenes()
	var left: PackedStringArray = EditorInterface.get_unsaved_scenes()
	if left.is_empty():
		return { "ok": true, "saved": changed }
	var named: Array[String] = []
	for scene: String in left:
		named.append(scene if not scene.is_empty() else "a scene that has never been saved")
	return {
		"ok": false,
		"error":
		(
			(
				"%s still %s unsaved changes after saving, and ending the editor would lose them. "
				+ "Save or close %s in the editor first."
			)
			% [
				", ".join(PackedStringArray(named)),
				"has" if named.size() == 1 else "have",
				"it" if named.size() == 1 else "them",
			]
		),
	}


func quit_editor(_args: Dictionary) -> Dictionary:
	var saving: Dictionary = _save_everything()
	if not saving.has("saved"):
		return saving

	_leave.call_deferred()

	return { "ok": true, "quitting": true, "saved": saving["saved"] }


func editor_servers(args: Dictionary) -> Dictionary:
	var said: PackedStringArray = _servers_said()
	var rebound: bool = false
	if GdhRead.as_bool(args.get("rebind", false)):
		var adapter: Node = _debug_adapter()
		if adapter != null:
			var parent: Node = adapter.get_parent()
			var at: int = adapter.get_index()
			parent.remove_child(adapter)
			parent.add_child(adapter)
			parent.move_child(adapter, at)
			rebound = true
	return {
		"ok": true,
		"said": said,
		"rebound": rebound,
		"saidSince": _servers_said().slice(said.size()),
	}


static func _servers_said() -> PackedStringArray:
	var lines: PackedStringArray = []
	var root: Node = EditorInterface.get_base_control().get_tree().root
	for panel: Node in root.find_children("*", "EditorLog", true, false):
		for shown: Node in panel.find_children("*", "RichTextLabel", true, false):
			for line: String in (shown as RichTextLabel).get_parsed_text().split("\n", false):
				var stripped: String = line.strip_edges()
				if stripped.begins_with("---") and stripped.contains(" server"):
					var _kept: bool = lines.append(stripped)
	return lines


static func _debug_adapter() -> Node:
	var root: Node = EditorInterface.get_base_control().get_tree().root
	var found: Array[Node] = root.find_children("*", "DebugAdapterServer", true, false)
	return found[0] if not found.is_empty() else null


static func _leave() -> void:
	_keep_open_scenes()
	var base: Control = EditorInterface.get_base_control()
	if base != null and base.get_tree() != null:
		base.get_tree().quit()


static func _keep_open_scenes() -> void:
	var open: PackedStringArray = EditorInterface.get_open_scenes()
	if open.is_empty():
		return
	var path: String = (
		EditorInterface.get_editor_paths().get_project_settings_dir().path_join(LAYOUT_FILE)
	)
	var layout: ConfigFile = ConfigFile.new()
	var _read: Error = layout.load(path)
	var saved_scenes: PackedStringArray = []
	for scene: String in open:
		if not scene.is_empty():
			var _added: bool = saved_scenes.append(scene)
	var front: Node = EditorInterface.get_edited_scene_root()
	layout.set_value(LAYOUT_SECTION, "open_scenes", saved_scenes)
	layout.set_value(
		LAYOUT_SECTION,
		"current_scene",
		front.scene_file_path if front != null else "",
	)
	var saved: Error = layout.save(path)
	if saved != OK:
		push_warning(
			"gdharness: the open scenes were not kept in %s: %s" % [path, error_string(saved)]
		)


func playing_status(_args: Dictionary) -> Dictionary:
	_count_a_play_begun()
	var playing: bool = EditorInterface.is_playing_scene()
	var settings: EditorSettings = EditorInterface.get_editor_settings()
	var debugger: int = (
		GdhRead.as_int(settings.get_setting(DEBUGGER_SETTING))
		if settings != null and settings.has_setting(DEBUGGER_SETTING)
		else 0
	)
	return {
		"ok": true,
		"playing": playing,
		"scenePath": EditorInterface.get_playing_scene() if playing else "",
		"debugPort": debugger,
		"play": _play,
		"editorPid": OS.get_process_id(),
	}
