@tool
extends Node
## The global classes the editor holds, read off its filesystem entries. Not
## `ProjectSettings.get_global_class_list()`, which loads the cache file and cannot witness a cache
## just rewritten.

const GdhSceneFile = preload("../scene_file.gd")

var _editor_plugin: EditorPlugin = null


func set_editor_plugin(plugin: EditorPlugin) -> void:
	_editor_plugin = plugin


## Recompiles a script the editor already holds, in place, and answers the members it now has.
## `reload` alone reaches the built copy, and `keep_state` keeps live instances' properties.
## `scriptPaths` reloads a list in order, listing each folder once.
func reload_script(args: Dictionary) -> Dictionary:
	var listed: Variant = args.get("scriptPaths")
	if not listed is Array:
		return _reload(str(args.get("scriptPath", "")), {})
	var paths: Array = listed
	var listings: Dictionary = {}
	var reloads: Array[Dictionary] = []
	for entry: Variant in paths:
		reloads.append(_reload(str(entry), listings))
	return { "ok": true, "reloads": reloads }


func _reload(asked: String, listings: Dictionary) -> Dictionary:
	if asked.is_empty():
		return { "ok": false, "error": "scriptPath is required" }
	var path: String = _spelled_as_on_disk(asked, listings)
	if not ResourceLoader.exists(path):
		return { "ok": false, "error": "No script at " + path }

	# The copy the editor holds, else a load that reads the file: load() recompiles a script whose
	# base was reloaded from the text it holds, which is the text before the file changed.
	var cached: Resource = ResourceLoader.get_cached_ref(path)
	var loaded: Resource = (
		cached
		if cached != null
		else ResourceLoader.load(path, "", ResourceLoader.CACHE_MODE_IGNORE)
	)
	var script: GDScript = loaded as GDScript
	if script == null:
		return { "ok": false, "error": path + " is not a GDScript" }

	# Read before anything touches the copy, so a caller can tell a stale copy from a current one.
	var held: Array[String] = _method_names(script)
	var held_constants: Array[String] = _constant_names(script)

	# `reload` recompiles from the object's own `source_code`, not the file, so the source is read
	# off disk and put back first. Without it a stale copy comes back with the members it had.
	var reader: FileAccess = FileAccess.open(path, FileAccess.READ)
	if reader == null:
		return {
			"ok": false,
			"error": "Could not read " + path + ": " + str(FileAccess.get_open_error()),
		}
	var previous: String = script.source_code
	var text: String = reader.get_as_text()
	reader.close()

	# Compile once with a line more: Godot drops a script's cached parse only when the text differs,
	# so a parse that failed on an unknown class would outlive every reload. Set through the setter,
	# since assigning the property marks the resource changed.
	script.set_source_code(text + "\n")
	var _dropped: Error = script.reload(true)
	script.set_source_code(text)

	# A failed reload is answered as a call that ran, with the readings, since a bare message cannot
	# say whether the copy was damaged before or by it. The old text is compiled again, since a
	# failed reload leaves the object unusable (4.7.2) and the answer says whether that mended it.
	var failed: Error = script.reload(true)
	var answer: Dictionary = {
		"ok": true,
		"script": path,
		"failed": failed,
		"failedAs": error_string(failed) if failed != OK else "",
		"heldBefore": held,
		"heldConstantsBefore": held_constants,
	}
	if failed != OK:
		script.set_source_code(previous)
		var restored: Error = script.reload(true)
		answer["restored"] = restored == OK
		if restored != OK:
			answer["restoredAs"] = error_string(restored)
	answer["methods"] = _method_names(script)
	answer["constants"] = _constant_names(script)
	_reread_open_tabs(path, answer)
	return answer


## Which of `scriptPaths` the editor holds a compiled copy of whose text is not the file's, without
## loading anything. Only a copy already held can be behind. One open in a script tab with unsaved
## edits is answered apart.
func scripts_behind(args: Dictionary) -> Dictionary:
	var given: Variant = args.get("scriptPaths", [])
	if not given is Array:
		return { "ok": false, "error": "scriptPaths must be a list of res:// paths" }
	var asked: Array = given
	var unsaved: PackedStringArray = []
	if Engine.is_editor_hint():
		unsaved = EditorInterface.get_script_editor().get_unsaved_files()
	var behind: Array[String] = []
	var edited: Array[String] = []
	var listings: Dictionary = {}
	for entry: Variant in asked:
		var path: String = _spelled_as_on_disk(str(entry), listings)
		var script: GDScript = ResourceLoader.get_cached_ref(path) as GDScript
		if script == null:
			continue
		var reader: FileAccess = FileAccess.open(path, FileAccess.READ)
		if reader == null:
			continue
		var text: String = reader.get_as_text()
		reader.close()
		if script.source_code == text:
			continue
		if path in unsaved:
			edited.append(path)
		else:
			behind.append(path)
	return { "ok": true, "behind": behind, "unsavedInEditor": edited }


## Makes the script editor's tabs reread what changed on disk, as a focused editor does. A tab with
## unsaved edits is left alone and named, since rereading would raise a dialog nobody can answer.
func _reread_open_tabs(path: String, answer: Dictionary) -> void:
	# The engine fixtures reload outside any editor, where EditorInterface has none of these
	# methods.
	if not Engine.is_editor_hint():
		return
	var scripts: ScriptEditor = EditorInterface.get_script_editor()
	var unsaved: PackedStringArray = scripts.get_unsaved_files()
	if path in unsaved:
		answer["unsavedInEditor"] = true
		return
	var rereads: Variant = EditorInterface.get_editor_settings().get_setting(
		"text_editor/behavior/files/auto_reload_scripts_on_external_change"
	)
	if unsaved.is_empty() and rereads is bool and rereads:
		scripts.reload_open_files()


## [param path] as the files on disk spell it, or as given where a step is missing: the editor holds
## its copy under the disk spelling, and another spelling loads a second copy. [param listings]
## keeps directory entries for one call.
static func _spelled_as_on_disk(path: String, listings: Dictionary) -> String:
	var local: String = ProjectSettings.localize_path(path)
	if not local.begins_with("res://"):
		return local
	var spelled: String = "res://"
	for step: String in local.trim_prefix("res://").split("/", false):
		if not listings.has(spelled):
			listings[spelled] = _entries_by_spelling(spelled)
		var entries: Variant = listings[spelled]
		if entries == null:
			return local
		var exact: Dictionary = entries[0]
		var folded: Dictionary = entries[1]
		var found: String = step if exact.has(step) else str(folded.get(step.to_lower(), ""))
		if found.is_empty():
			return local
		spelled = spelled.path_join(found)
	return spelled


## The entries of [param directory] by their spelling and in lower case, the first of those that
## fold together winning, or null when it cannot be opened.
static func _entries_by_spelling(directory: String) -> Variant:
	var listing: DirAccess = DirAccess.open(directory)
	if listing == null:
		return null
	var exact: Dictionary = {}
	var folded: Dictionary = {}
	for entry: String in listing.get_directories() + listing.get_files():
		exact[entry] = true
		if not folded.has(entry.to_lower()):
			folded[entry.to_lower()] = entry
	return [exact, folded]


func _method_names(script: GDScript) -> Array[String]:
	var names: Array[String] = []
	for entry: Dictionary in script.get_script_method_list():
		names.append(str(entry.get("name", "")))
	names.sort()
	return names


## The script's constants, inherited ones included, and each Dictionary constant's keys as
## `Kind.SHORT`, which is how the copy holds a named enum. A non-enum Dictionary is listed the same
## way. The engine's map holds only the script's own.
func _constant_names(script: GDScript) -> Array[String]:
	var names: Array[String] = []
	var holder: Script = script
	while holder != null:
		var constants: Dictionary = holder.get_script_constant_map()
		for named: Variant in constants:
			var value: Variant = constants[named]
			if not names.has(str(named)):
				names.append(str(named))
			if value is Dictionary:
				var values: Dictionary = value
				for member: Variant in values:
					var listed: String = "%s.%s" % [named, member]
					if not names.has(listed):
						names.append(listed)
		holder = holder.get_base_script()
	names.sort()
	return names


func global_classes(_args: Dictionary) -> Dictionary:
	if not _editor_plugin:
		return { "ok": false, "error": "Editor plugin unavailable" }

	var filesystem: EditorFileSystem = EditorInterface.get_resource_filesystem()
	var names: Array[String] = []
	_walk(filesystem.get_filesystem(), names)
	names.sort()
	return {
		"ok": true,
		"classes": names,
		"scanning": GdhSceneFile.scan_unfinished(filesystem),
		"importing": filesystem.is_importing(),
	}


# Array[String], not PackedStringArray: appending to a packed array answers a bool, which a project
# holding return_value_discarded at error level refuses.
func _walk(directory: EditorFileSystemDirectory, into: Array[String]) -> void:
	if directory == null:
		return
	for index: int in range(directory.get_file_count()):
		var declared: String = directory.get_file_script_class_name(index)
		if not declared.is_empty():
			into.append(declared)
	for index: int in range(directory.get_subdir_count()):
		_walk(directory.get_subdir(index), into)
