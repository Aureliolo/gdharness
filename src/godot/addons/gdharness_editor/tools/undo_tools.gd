@tool
extends Node

const GdhEditorFiles = preload("../editor_files.gd")
const GdhRead = preload("../reading.gd")
const GdhSettingsTools = preload("settings_tools.gd")
const REREAD: Array[String] = ["tscn", "scn", "tres", "res", "gd", "gdshader"]

var _editor_plugin: EditorPlugin = null
var _settings: GdhSettingsTools = null


func set_editor_plugin(plugin: EditorPlugin, settings: GdhSettingsTools) -> void:
	_editor_plugin = plugin
	_settings = settings


# The action's context is this node, which no scene holds, so it goes to the global history and
# outlives the reload that clears a scene's own.
func record_undo(args: Dictionary) -> Dictionary:
	var named: Variant = args.get("files", [])
	if not named is Array:
		return { "ok": false, "error": "files must be a list" }
	var entries: Array = named
	var step: Array[Dictionary] = []
	for entry: Variant in entries:
		if not entry is Dictionary:
			return { "ok": false, "error": "files must be a list of files" }
		var file: Dictionary = entry
		step.append(
			{
				"path": str(file.get("path", "")),
				"before": _kept(str(file.get("before", ""))),
				"after": _kept(str(file.get("after", ""))),
			}
		)
	var history: EditorUndoRedoManager = _editor_plugin.get_undo_redo()
	history.create_action(str(args.get("name", "gdharness")), UndoRedo.MERGE_DISABLE, self)
	history.add_do_method(self, &"put_later", step, "before", "after")
	history.add_undo_method(self, &"put_later", step, "after", "before")
	history.commit_action(false)
	return { "ok": true }


# A scene must not be reloaded while the history is still stepping.
func put_later(step: Array[Dictionary], from: String, to: String) -> void:
	_put.call_deferred(step, from, to)


func _kept(blob: String) -> Variant:
	if blob.is_empty():
		return null
	return FileAccess.get_file_as_bytes(blob)


func _now(path: String) -> Variant:
	if not FileAccess.file_exists(path):
		return null
	return FileAccess.get_file_as_bytes(path)


func _put(step: Array[Dictionary], from: String, to: String) -> void:
	var due: Array[Dictionary] = []
	var held: Array[String] = []
	for file: Dictionary in step:
		var path: String = file["path"]
		var now: Variant = _now(path)
		if _same(now, file[to]):
			continue
		if not _same(now, file[from]) or GdhEditorFiles.unsaved(path):
			held.append(path)
		due.append(file)
	if not held.is_empty():
		_say("gdharness left the files alone: %s changed since" % ", ".join(held))
		return
	for file: Dictionary in due:
		_write(str(file["path"]), file[to], file[from])


func _same(a: Variant, b: Variant) -> bool:
	return typeof(a) == typeof(b) and a == b


func _write(path: String, bytes: Variant, was: Variant) -> void:
	var filesystem: EditorFileSystem = EditorInterface.get_resource_filesystem()
	if bytes == null:
		for gone: String in [path, path + ".uid", path + ".import"]:
			if FileAccess.file_exists(gone) and DirAccess.remove_absolute(gone) != OK:
				_say("gdharness could not remove " + gone)
		filesystem.update_file(path)
		GdhEditorFiles.scan_later()
		return
	if DirAccess.make_dir_recursive_absolute(path.get_base_dir()) != OK:
		_say("gdharness could not make the folder of " + path)
		return
	var data: PackedByteArray = bytes
	var file: FileAccess = FileAccess.open(path, FileAccess.WRITE)
	if file == null or not file.store_buffer(data):
		_say("gdharness could not write " + path)
		return
	file.close()
	if path == "res://project.godot":
		_adopt_settings(was, bytes)
	if REREAD.has(path.get_extension().to_lower()):
		GdhEditorFiles.refresh(path)
	else:
		GdhEditorFiles.scan_later()


func _adopt_settings(was: Variant, now: Variant) -> void:
	var before: ConfigFile = _parsed(was)
	var after: ConfigFile = _parsed(now)
	var changed: Array[String] = []
	for side: ConfigFile in [before, after]:
		for section: String in side.get_sections():
			for key: String in side.get_section_keys(section):
				var setting: String = section + "/" + key
				if changed.has(setting):
					continue
				var one: Variant = before.get_value(section, key, null)
				if not _same(one, after.get_value(section, key, null)):
					changed.append(setting)
	var answer: Dictionary = _settings.adopt_project_settings({ "settings": changed })
	if not GdhRead.as_bool(answer.get("ok", false)):
		_say("gdharness: " + str(answer.get("error", "")))


func _parsed(bytes: Variant) -> ConfigFile:
	var config: ConfigFile = ConfigFile.new()
	if bytes != null:
		var data: PackedByteArray = bytes
		if config.parse(data.get_string_from_utf8()) != OK:
			_say("gdharness could not read project.godot")
	return config


func _say(message: String) -> void:
	push_warning(message)
	EditorInterface.get_editor_toaster().push_toast(message, EditorToaster.SEVERITY_WARNING)
