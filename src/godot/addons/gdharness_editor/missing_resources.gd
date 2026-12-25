@tool
extends RefCounted


static func _named_file_there(scene_path: String, uid: String, written: String) -> bool:
	if uid.begins_with("uid://") and ResourceUID.has_id(ResourceUID.text_to_id(uid)):
		if FileAccess.file_exists(ResourceUID.get_id_path(ResourceUID.text_to_id(uid))):
			return true
	if written.is_empty() or written.contains("://"):
		return FileAccess.file_exists(written)
	return FileAccess.file_exists(scene_path.get_base_dir().path_join(written).simplify_path())


static func _gone_in_text(scene_path: String, text: String) -> Dictionary:
	var gone: Dictionary = {}
	var entry: RegEx = RegEx.create_from_string("(?m)^\\[ext_resource\\b[^\\n]*\\]")
	var field: RegEx = RegEx.create_from_string('\\b(path|uid|id)="([^"]*)"')
	for found: RegExMatch in entry.search_all(text):
		var fields: Dictionary = {}
		for one: RegExMatch in field.search_all(found.get_string()):
			fields[one.get_string(1)] = one.get_string(2)
		var uid: String = str(fields.get("uid", ""))
		var named: String = str(fields.get("path", ""))
		if _named_file_there(scene_path, uid, named):
			continue
		gone[str(fields.get("id", ""))] = named if not named.is_empty() else uid
	return gone


static func _gone_in_binary(scene_path: String) -> Dictionary:
	var gone: Dictionary = {}
	for dependency: String in ResourceLoader.get_dependencies(scene_path):
		var uid: String = dependency.get_slice("::", 0) if dependency.begins_with("uid://") else ""
		var named: String = (
			dependency.substr(dependency.rfind("::") + 2) if dependency.contains("::") else ""
		)
		if uid.is_empty() and named.is_empty():
			named = dependency
		if not _named_file_there(scene_path, uid, named):
			gone[dependency] = named if not named.is_empty() else uid
	return gone


static func _lines_using(text: String, gone: Dictionary) -> PackedStringArray:
	var uses: PackedStringArray = []
	var on: String = ""
	var lines: PackedStringArray = text.split("\n")
	var header: RegEx = RegEx.create_from_string('^\\[node name="([^"]*)"')
	var parented: RegEx = RegEx.create_from_string('\\bparent="([^"]*)"')
	for index: int in lines.size():
		var line: String = lines[index]
		if line.begins_with("["):
			var node: RegExMatch = header.search(line)
			var under: RegExMatch = parented.search(line)
			if node == null:
				on = line.get_slice(" ", 0).trim_prefix("[")
			elif under == null or under.get_string(1) == ".":
				on = node.get_string(1)
			else:
				on = under.get_string(1).path_join(node.get_string(1))
			continue
		for id: String in gone:
			if line.contains('ExtResource("%s")' % id):
				var said: String = "line %d on %s, %s" % [index + 1, on, line.strip_edges()]
				var _used: bool = uses.append(said)
				break
	return uses


static func missing_said(scene_path: String, text: String, for_writing: bool) -> String:
	var gone: Dictionary = (
		_gone_in_text(scene_path, text)
		if scene_path.ends_with(".tscn")
		else _gone_in_binary(scene_path)
	)
	if gone.is_empty():
		return ""
	var uses: PackedStringArray = _lines_using(text, gone)
	var paths: PackedStringArray = []
	for id: String in gone:
		var _named: bool = paths.append(str(gone[id]))
	if not for_writing:
		return _gone_read_said(scene_path, paths)
	var one_file: bool = paths.size() == 1
	return (
		(
			"Nothing was written: %s names %s, which %s not there, so the engine loads the scene "
			+ "without %s, and a save would drop %s%s. Put the %s back at %s, or change the "
			+ "[ext_resource] %s in the scene to %s that exists."
		)
		% [
			scene_path,
			", ".join(paths),
			"is" if one_file else "are",
			"it" if one_file else "them",
			"it" if one_file else "them",
			"" if uses.is_empty() else " and what is set from %s: %s" % [
				"it" if one_file else "them", "; ".join(uses),
			],
			"file" if one_file else "files",
			"that path" if one_file else "those paths",
			"line" if one_file else "lines",
			"one" if one_file else "ones",
		]
	)


static func _gone_read_said(scene_path: String, paths: PackedStringArray) -> String:
	var one_file: bool = paths.size() == 1
	return (
		(
			"Not read: %s names %s, which %s not there, so the editor does not open the scene. "
			+ "Put the %s back at %s, or change the [ext_resource] %s in the scene to %s that "
			+ "exists."
		)
		% [
			scene_path,
			", ".join(paths),
			"is" if one_file else "are",
			"file" if one_file else "files",
			"that path" if one_file else "those paths",
			"line" if one_file else "lines",
			"one" if one_file else "ones",
		]
	)
