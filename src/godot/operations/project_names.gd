extends RefCounted

const GdhPatterns = preload("patterns.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhResourceFiles = preload("resource_files.gd")

var _files: GdhFileWalk = GdhFileWalk.new()
var _classes_declared: Dictionary = {}
var _classes_read: bool = false
var _uids_declared: Dictionary = {}
var _uids_read: bool = false


func classes_declared() -> Dictionary:
	if _classes_read:
		return _classes_declared
	_classes_read = true
	for script: String in _files.find_files("res://", ".gd"):
		var declared: String = declared_class_name(script)
		if not declared.is_empty():
			_classes_declared[declared] = script
	return _classes_declared


func list_script_classes(_params: Dictionary) -> Dictionary:
	var declared: Dictionary = classes_declared()
	var names: Array = declared.keys()
	names.sort()
	var classes: Array[Dictionary] = []
	for name: Variant in names:
		classes.append({ "name": str(name), "path": str(declared[name]) })
	return { "classes": classes, "count": classes.size() }


func autoloads_declared() -> Dictionary:
	var autoloads: Dictionary = {}
	for property: Dictionary in ProjectSettings.get_property_list():
		var setting: String = str(property.get("name", ""))
		if not setting.begins_with("autoload/"):
			continue
		var value: String = str(ProjectSettings.get_setting(setting))
		if value.begins_with("*"):
			autoloads[setting.trim_prefix("autoload/")] = resolved(
				value.trim_prefix("*"), "res://project.godot"
			)
	return autoloads


func declared_class_name(path: String) -> String:
	if not path.ends_with(".gd"):
		return ""
	var file: FileAccess = FileAccess.open(path, FileAccess.READ)
	if not file:
		return ""
	while not file.eof_reached():
		var found: RegExMatch = GdhPatterns.declared_class(
			GdhPatterns.without_annotations(file.get_line())
		)
		if found != null:
			file.close()
			return found.get_string(1)
	file.close()
	return ""


func resolved(written: String, from: String) -> String:
	if written.begins_with("res://"):
		return written
	if written.begins_with("uid://"):
		var found: String = _uid_path(written)
		return written if found.is_empty() else found
	if written.contains("://"):
		return written
	return from.get_base_dir().path_join(written).simplify_path()


func _uid_path(text: String) -> String:
	var id: int = ResourceUID.text_to_id(text)
	if id == ResourceUID.INVALID_ID:
		return ""
	var cached: String = ResourceUID.get_id_path(id) if ResourceUID.has_id(id) else ""
	if FileAccess.file_exists(cached):
		return cached
	return str(_files_by_uid().get(id, cached))


func _files_by_uid() -> Dictionary:
	if _uids_read:
		return _uids_declared
	_uids_read = true
	var declaring: Dictionary = {}
	for file: String in _files.find_files_with_extensions(
		"res://", ["uid", "import"] + GdhResourceFiles.TEXT_RESOURCE_KINDS
	):
		var sidecar: bool = file.get_extension() in ["uid", "import"]
		declaring[file.get_basename() if sidecar else file] = true
	for file: String in declaring:
		if not FileAccess.file_exists(file):
			continue
		var id: int = ResourceUID.text_to_id(str(GdhResourceFiles.uid_of(file).get("uid", "")))
		if id != ResourceUID.INVALID_ID:
			_uids_declared[id] = file
	return _uids_declared


func moved_by_uid(content: String) -> Dictionary:
	var moved: Dictionary = {}
	for line: RegExMatch in GdhPatterns.compiled("\\[ext_resource[^\\]]*\\]").search_all(content):
		var found: String = loaded_by_uid(line.get_string())
		var at: RegExMatch = GdhPatterns.compiled('path="([^"]+)"').search(line.get_string())
		if at != null and not found.is_empty() and found != at.get_string(1):
			moved[at.get_string(1)] = found
	return moved


func unknown_uids(content: String, from: String) -> Dictionary:
	var unknown: Dictionary = {}
	for line: RegExMatch in GdhPatterns.compiled("\\[ext_resource[^\\]]*\\]").search_all(content):
		var uid: String = unknown_uid_of(line.get_string())
		var at: RegExMatch = GdhPatterns.compiled('path="([^"]+)"').search(line.get_string())
		if at != null and not uid.is_empty():
			unknown[resolved(at.get_string(1), from)] = uid
	return unknown


func unknown_uid_of(entry: String) -> String:
	var uid: RegExMatch = GdhPatterns.compiled('uid="(uid://[^"]+)"').search(entry)
	return "" if uid == null or not loaded_by_uid(entry).is_empty() else uid.get_string(1)


func loaded_by_uid(entry: String) -> String:
	var uid: RegExMatch = GdhPatterns.compiled('uid="(uid://[^"]+)"').search(entry)
	if uid == null:
		return ""
	var found: String = _uid_path(uid.get_string(1))
	return found if FileAccess.file_exists(found) else ""
