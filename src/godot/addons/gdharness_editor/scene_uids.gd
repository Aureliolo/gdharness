@tool
extends RefCounted

const GdhSceneFile = preload("scene_file.gd")

static var by_path: PackedStringArray = []


## Read from the file itself, since the loader does not answer it for a text scene in a headless
## engine that has not imported the project, and a resave dropped the uid.
static func save_keeping_uid(resource: Resource, asked_path: String) -> Error:
	var file_path: String = GdhSceneFile.written_at(asked_path)
	if file_path.get_extension().to_lower() != asked_path.get_extension().to_lower():
		return _saved_beside(resource, asked_path, file_path)
	if GdhSceneFile.editor_serves():
		var saved: Error = ResourceSaver.save(resource, file_path)
		return saved if saved != OK else _as_the_editor_writes(file_path)
	var uid: int = uid_in(file_path)
	var saving: Error = ResourceSaver.save(resource, file_path)
	if saving != OK:
		return saving
	if uid == ResourceUID.INVALID_ID:
		uid = ResourceUID.create_id()
	var marked: Error = ResourceSaver.set_uid(file_path, uid)
	if marked != OK:
		return marked
	return _as_the_editor_writes(file_path)


## The extension picks the saver, so the save is made beside it under the asked one. The copy starts
## with a dot, so the editor neither lists nor scans it.
static func _saved_beside(resource: Resource, asked_path: String, file_path: String) -> Error:
	var beside: String = ProjectSettings.globalize_path(file_path.get_base_dir()).path_join(
		".%s.gdharness-save.%s" % [file_path.get_file(), asked_path.get_extension()]
	)
	var uid: int = uid_in(file_path)
	if uid == ResourceUID.INVALID_ID:
		uid = ResourceLoader.get_resource_uid(asked_path)
	if uid == ResourceUID.INVALID_ID:
		uid = ResourceUID.create_id()
	var saving: Error = ResourceSaver.save(resource, beside)
	if saving == OK:
		saving = ResourceSaver.set_uid(beside, uid)
	if saving == OK:
		saving = _as_the_editor_writes(beside)
	if saving == OK:
		saving = _written_into(file_path, FileAccess.get_file_as_bytes(beside))
	if FileAccess.file_exists(beside):
		var _removed: Error = DirAccess.remove_absolute(beside)
	return saving


static func _written_into(file_path: String, bytes: PackedByteArray) -> Error:
	var file: FileAccess = FileAccess.open(file_path, FileAccess.WRITE)
	if file == null:
		return FileAccess.get_open_error()
	if not file.store_buffer(bytes):
		return ERR_FILE_CANT_WRITE
	file.close()
	return OK


## A headless renderer gives a ShaderMaterial's uniforms no default, so unset ones were written as
## null: they are dropped.
static func _as_the_editor_writes(file_path: String) -> Error:
	if not (file_path.ends_with(".tscn") or file_path.ends_with(".tres")):
		return OK
	var lines: PackedStringArray = FileAccess.get_file_as_string(file_path).split("\n")
	var pattern: RegEx = RegEx.create_from_string(' path="([^"]+)"')
	var unset: RegEx = RegEx.create_from_string("^shader_parameter/\\S+ = null$")
	var kept: PackedStringArray = []
	var changed: bool = false
	for line: String in lines:
		if unset.search(line) != null:
			changed = true
			continue
		var named: RegExMatch = (
			pattern.search(line)
			if line.begins_with("[ext_resource ") and not line.contains(' uid="')
			else null
		)
		var uid: String = "" if named == null else reference_uid(named.get_string(1))
		if not uid.is_empty():
			line = line.replace(' path="', uid + ' path="')
			changed = true
		var _added: bool = kept.append(line)
	lines = kept
	if not changed:
		return OK
	var file: FileAccess = FileAccess.open(file_path, FileAccess.WRITE)
	if file == null:
		return FileAccess.get_open_error()
	if not file.store_string("\n".join(lines)):
		return ERR_FILE_CANT_WRITE
	file.close()
	return OK


static func reference_uid(named: String) -> String:
	var uid: String = uid_attribute(named)
	if uid.is_empty():
		note_by_path(named)
	return uid


static func note_by_path(named: String) -> void:
	if GdhSceneFile.editor_serves() or not FileAccess.file_exists(named) or by_path.has(named):
		return
	var own: int = uid_in(named)
	if own == ResourceUID.INVALID_ID and FileAccess.file_exists(named + ".uid"):
		own = ResourceUID.text_to_id(FileAccess.get_file_as_string(named + ".uid").strip_edges())
	if own == ResourceUID.INVALID_ID or not ResourceUID.has_id(own):
		var _noted: bool = by_path.append(named)


## Only a uid the cache gives that path: an unknown uid warns on every load, and one given to
## another file loads that file.
static func uid_attribute(named: String) -> String:
	var id: int = ResourceLoader.get_resource_uid(named)
	if (
		id == ResourceUID.INVALID_ID
		or not ResourceUID.has_id(id)
		or ResourceUID.get_id_path(id) != named
	):
		return ""
	return ' uid="%s"' % ResourceUID.id_to_text(id)


static func uid_in(file_path: String) -> int:
	if not FileAccess.file_exists(file_path):
		return ResourceUID.INVALID_ID
	var file: FileAccess = FileAccess.open(file_path, FileAccess.READ)
	if file != null:
		var header: RegExMatch = RegEx.create_from_string('uid="(uid://[a-z0-9]+)"').search(
			file.get_line()
		)
		file.close()
		if header != null:
			return ResourceUID.text_to_id(header.get_string(1))
	return ResourceLoader.get_resource_uid(file_path)
