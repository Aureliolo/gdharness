@tool
extends Node

const GdhFileWalk = preload("../file_walk.gd")
const GdhRead = preload("../reading.gd")
const GdhEditorFiles = preload("../editor_files.gd")

var _editor_plugin: EditorPlugin = null
var _scans_completed: int = 0
var _scan_finished_at_msec: int = -1
var _reimports_completed: int = 0


func set_editor_plugin(plugin: EditorPlugin) -> void:
	_editor_plugin = plugin
	var filesystem: EditorFileSystem = EditorInterface.get_resource_filesystem()
	if not filesystem.sources_changed.is_connected(_scan_completed):
		var watched: int = filesystem.sources_changed.connect(_scan_completed)
		if watched != OK:
			push_error("gdharness could not watch for completed scans: %d" % watched)


func _scan_completed(_sources_exist: bool) -> void:
	_scans_completed += 1
	_scan_finished_at_msec = Time.get_ticks_msec()


func rescan_filesystem(args: Dictionary) -> Dictionary:
	if not _editor_plugin:
		return { "ok": false, "error": "Editor plugin unavailable" }

	var filesystem: EditorFileSystem = EditorInterface.get_resource_filesystem()
	var busy: bool = GdhEditorFiles.scan_unfinished(filesystem) or filesystem.is_importing()
	var started: bool = false
	var completed_before: int = _scans_completed
	var uids: Dictionary = { "reread": [], "duplicated": [] }
	if not GdhRead.as_bool(args.get("statusOnly", false)) and not busy:
		uids = _reread_changed_uids(filesystem)
		# The scan leaves the global class of a gone file in the editor's list, and reading the gone
		# path drops it.
		var named: Variant = args.get("updateFiles", [])
		if named is Array:
			var paths: Array = named
			for path: Variant in paths:
				filesystem.update_file(str(path))
		filesystem.scan()
		started = filesystem.is_scanning() or _scans_completed != completed_before

	return {
		"ok": true,
		"started": started,
		"scanning": GdhEditorFiles.scan_unfinished(filesystem),
		"importing": filesystem.is_importing(),
		"scansCompletedBefore": completed_before,
		"scansCompleted": _scans_completed,
		"uidsReread": uids["reread"],
		"uidsDuplicatedOnDisk": uids["duplicated"],
	}


func _reread_changed_uids(filesystem: EditorFileSystem) -> Dictionary:
	var sidecars: Array[String] = GdhFileWalk.new().find_files("res://", ".uid", true)
	var claimed: Dictionary = {}
	for sidecar: String in sidecars:
		var id: int = ResourceUID.text_to_id(FileAccess.get_file_as_string(sidecar).strip_edges())
		var path: String = sidecar.trim_suffix(".uid")
		if id == ResourceUID.INVALID_ID or not FileAccess.file_exists(path):
			continue
		var paths: Array = claimed.get_or_add(id, [])
		paths.append(path)
	var reread: Array[String] = []
	var duplicated: Array[Array] = []
	for id: int in claimed:
		var paths: Array = claimed[id]
		if paths.size() > 1:
			paths.sort()
			duplicated.append(paths)
			continue
		var path: String = str(paths[0])
		if ResourceUID.has_id(id) and ResourceUID.get_id_path(id) == path:
			continue
		filesystem.update_file(path)
		reread.append(path)
	reread.sort()
	duplicated.sort()
	return { "reread": reread, "duplicated": duplicated }


func scan_status(_args: Dictionary) -> Dictionary:
	if not _editor_plugin:
		return { "ok": false, "error": "Editor plugin unavailable" }
	var filesystem: EditorFileSystem = EditorInterface.get_resource_filesystem()
	var shown: Node = EditorInterface.get_edited_scene_root()
	var open: Array[String] = []
	open.assign(Array(EditorInterface.get_open_scenes()).filter(_has_path))
	var unsaved: Array[String] = []
	unsaved.assign(EditorInterface.get_unsaved_scenes())
	return {
		"ok": true,
		"openScenes": open,
		"editedScene": "" if shown == null else shown.scene_file_path,
		"unsavedScenes": unsaved,
		"scanning": GdhEditorFiles.scan_unfinished(filesystem),
		"importing": filesystem.is_importing(),
		"pending": GdhEditorFiles.scan_due,
		"sinceScanFinishedMs":
		-1 if _scan_finished_at_msec < 0 else Time.get_ticks_msec() - _scan_finished_at_msec,
		"reimportsCompleted": _reimports_completed,
	}


func _has_path(path: String) -> bool:
	return path != ""


func reimport_files(args: Dictionary) -> Dictionary:
	if not _editor_plugin:
		return { "ok": false, "error": "Editor plugin unavailable" }
	var paths: Array[String] = []
	var given: Variant = args.get("paths", [])
	if given is Array:
		for path: Variant in given:
			paths.append(str(path))
	if paths.is_empty():
		return { "ok": false, "error": "reimport_files needs paths" }
	var filesystem: EditorFileSystem = EditorInterface.get_resource_filesystem()
	var busy: bool = GdhEditorFiles.scan_unfinished(filesystem) or filesystem.is_importing()
	if not busy:
		_reimport.call_deferred(PackedStringArray(paths))
	return {
		"ok": true,
		"started": not busy,
		"scanning": GdhEditorFiles.scan_unfinished(filesystem),
		"importing": filesystem.is_importing(),
		"reimportsCompletedBefore": _reimports_completed,
	}


static func _renames_of(args: Dictionary) -> Dictionary[String, String]:
	var renames: Dictionary[String, String] = {}
	var given: Variant = args.get("moved", [])
	if given is Array:
		var pairs: Array = given
		for pair: Variant in pairs:
			if pair is Dictionary:
				var named: Dictionary = pair
				renames[str(named.get("from", ""))] = str(named.get("to", ""))
	return renames


static func _add_changed_open_scenes(args: Dictionary, reread: Array[String]) -> void:
	var open: Array[String] = []
	for root: Node in EditorInterface.get_open_scene_roots():
		open.append(root.scene_file_path)
	var changed: Variant = args.get("changed", [])
	if changed is Array:
		var paths: Array = changed
		for path: Variant in paths:
			if open.has(str(path)) and not reread.has(str(path)):
				reread.append(str(path))


func files_moved(args: Dictionary) -> Dictionary:
	var renames: Dictionary[String, String] = _renames_of(args)
	for from: String in renames:
		if ResourceLoader.has_cached(from):
			var held: Resource = ResourceLoader.get_cached_ref(from)
			if held != null:
				held.take_over_path(renames[from])
	var dirty: Array[String] = []
	for path: String in EditorInterface.get_unsaved_scenes():
		dirty.append(renames.get(path, path))
	var retargeted: Array[String] = []
	var reread: Array[String] = []
	for root: Node in EditorInterface.get_open_scene_roots():
		var path: String = root.scene_file_path
		if renames.has(path):
			root.scene_file_path = renames[path]
			retargeted.append(path)
			reread.append(renames[path])
	var filesystem: EditorFileSystem = EditorInterface.get_resource_filesystem()
	for from: String in renames:
		filesystem.update_file(from)
		filesystem.update_file(renames[from])
	_add_changed_open_scenes(args, reread)
	var reloaded: Array[String] = []
	var unsaved: Array[String] = []
	for scene: String in reread:
		if dirty.has(scene):
			unsaved.append(scene)
		else:
			EditorInterface.reload_scene_from_path(scene)
			reloaded.append(scene)
	reloaded.sort()
	unsaved.sort()
	return {
		"ok": true,
		"retargetedTabs": retargeted,
		"reloadedScenes": reloaded,
		"unsavedScenes": unsaved,
	}


func _reimport(paths: PackedStringArray) -> void:
	var filesystem: EditorFileSystem = EditorInterface.get_resource_filesystem()
	while GdhEditorFiles.scan_unfinished(filesystem) or filesystem.is_importing():
		await get_tree().process_frame
	filesystem.reimport_files(paths)
	_reimports_completed += 1
