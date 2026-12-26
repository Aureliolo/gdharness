@tool
extends RefCounted

const GdhDiskPaths = preload("disk_paths.gd")
const GdhEditorFiles = preload("editor_files.gd")
const GdhSceneLaying = preload("scene_laying.gd")
const GdhSceneUids = preload("scene_uids.gd")


static func header_of(at: NodePath) -> String:
	var named: String = str(at.get_name(at.get_name_count() - 1))
	var parent: String = "." if at.get_name_count() == 1 else str(at).get_base_dir()
	return '[node name="%s" parent="%s"' % [named.c_escape(), parent.c_escape()]


static func filed_id(text: String, header: String) -> String:
	for line: String in text.split("\n"):
		if line.begins_with(header + " ") or line.begins_with(header + "]"):
			var found: int = GdhSceneLaying.unique_id_of(line)
			return "" if found < 0 else str(found)
	return ""


static func saved_keeping_ids(packed: PackedScene, file_path: String, keep: Dictionary) -> Error:
	var saving: Error = GdhSceneUids.save_keeping_uid(packed, file_path)
	return saving if saving != OK else _keep_ids(file_path, keep)


static func _keep_ids(file_path: String, keep: Dictionary) -> Error:
	if keep.is_empty():
		return OK
	var lines: PackedStringArray = FileAccess.get_file_as_string(file_path).split("\n")
	var changed: bool = false
	for index: int in lines.size():
		for header: Variant in keep:
			var opening: String = str(header)
			if not opening.contains(" parent=") and lines[index].contains(" parent="):
				continue
			if lines[index].begins_with(opening + " ") or lines[index].begins_with(opening + "]"):
				var filed: int = GdhSceneLaying.unique_id_of(lines[index])
				if filed >= 0:
					lines[index] = lines[index].replace(
						" unique_id=%d" % filed, " unique_id=" + str(keep[header])
					)
					changed = true
	if not changed:
		return OK
	var file: FileAccess = FileAccess.open(GdhDiskPaths.written_at(file_path), FileAccess.WRITE)
	if file == null:
		return FileAccess.get_open_error()
	if not file.store_string("\n".join(lines)):
		return ERR_FILE_CANT_WRITE
	file.close()
	return OK


static func save_packed(
	packed: PackedScene, scene_path: String, keep: Dictionary = {}
) -> Dictionary:
	var folder_refused: String = GdhDiskPaths.make_folder_for(scene_path)
	if not folder_refused.is_empty():
		return { "ok": false, "error": folder_refused }
	var saving: Error = GdhSceneUids.save_keeping_uid(packed, scene_path)
	if saving != OK:
		return {
			"ok": false,
			"error": "Failed to save %s: %s" % [scene_path, error_string(saving)],
		}
	var ids_kept: Error = _keep_ids(scene_path, keep)
	GdhEditorFiles.refresh(scene_path)
	if ids_kept != OK:
		return {
			"ok": false,
			"error": "Failed to save %s: %s" % [scene_path, error_string(ids_kept)],
		}
	return {}
