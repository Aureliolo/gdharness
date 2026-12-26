extends RefCounted

const GdhRead = preload("reading.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhSame = preload("same_values.gd")
const GdhSerialisation = preload("serialisation.gd")
const GdhShapes = preload("value_shapes.gd")
const GdhShaderCheck = preload("shader_check.gd")


static func resource(res_path: String, include_defaults: bool) -> Dictionary:
	var file: String = res_path.get_slice("::", 0)
	if not FileAccess.file_exists(file):
		return {
			"ok": false,
			"error": GdhFileWalk.new().with_nearest_files("No resource at " + file, file),
		}
	var whole: Resource = ResourceLoader.load(file, "", ResourceLoader.CACHE_MODE_IGNORE)
	if whole == null:
		return { "ok": false, "error": "%s did not load as a resource." % file }
	# Held until the read is done, as what it keeps can depend on it: a TileSet that goes unlinks
	# its sources.
	var loaded: Resource = whole
	if file != res_path:
		var id: String = res_path.trim_prefix(file + "::")
		var inner: Resource = _kept_in(whole, file, id, {})
		if inner == null:
			return { "ok": false, "error": "%s keeps no resource with the id %s." % [file, id] }
		loaded = inner
	if loaded is PackedScene:
		return {
			"ok": false,
			"error":
			(
				(
					"%s is a scene: scene_tree reads its nodes, and scene_node get one node's "
					+ "properties."
				)
				% res_path
			),
		}

	var script: Script = loaded.get_script()
	var properties: Dictionary = _read_properties(loaded, script, file, res_path, include_defaults)
	var answer: Dictionary = {
		"ok": true,
		"resourcePath": res_path,
		"resourceType": loaded.get_class(),
		"properties": properties,
	}
	var unloaded: Array[String] = _not_loaded(loaded, file, res_path)
	if not unloaded.is_empty():
		answer["notLoaded"] = unloaded
	if loaded is OptimizedTranslation:
		answer["messagesNote"] = _hashed_note(file)
	if script != null:
		answer["script"] = script.resource_path
		var declared_class: String = str(script.get_global_name())
		if not declared_class.is_empty():
			answer["scriptClass"] = declared_class
	if loaded is Shader and file == res_path:
		var errors: Array[Dictionary] = GdhShaderCheck.shader_errors(file)
		answer["compiles"] = errors.is_empty()
		if not errors.is_empty():
			answer["compileErrors"] = errors
	return answer


static func _read_properties(
	loaded: Resource, script: Script, file: String, res_path: String, include_defaults: bool
) -> Dictionary:
	var scripted: Dictionary = {}
	if script != null:
		for declared: Dictionary in script.get_script_property_list():
			scripted[str(declared.get("name", ""))] = true
	var serialiser: GdhSerialisation = GdhSerialisation.new()
	serialiser.with_defaults = include_defaults
	var properties: Dictionary = {}
	var from_file: bool = _read_from_file_lines(loaded, script, file)
	var set_in_file: Dictionary = (
		_names_set_in(
			FileAccess.get_file_as_string(file), res_path.trim_prefix(file).trim_prefix("::")
		)
		if from_file
		else {}
	)
	var fresh: Object = (
		ClassDB.instantiate(loaded.get_class())
		if GdhShapes.STORED_APART.has(loaded.get_class())
		else null
	)
	for p: Dictionary in GdhShapes.read_properties(loaded):
		var property: String = str(p.get("name", ""))
		if property.is_empty() or property == "script":
			continue
		var value: Variant = loaded.get(property)
		if not include_defaults:
			var default: Variant = _default_of(
				loaded,
				script,
				scripted.has(property),
				fresh,
				property,
			)
			if GdhSame.same(value, default):
				continue
			if from_file and not set_in_file.has(property):
				continue
		properties[property] = serialiser.serialize_value(value)
	return properties


static func _read_from_file_lines(loaded: Resource, script: Script, file: String) -> bool:
	# A headless engine runs a non-tool script as the file loads, so its _init and setters' values
	# would read as the file's.
	var untooled: bool = script != null and not script.is_tool() and not Engine.is_editor_hint()
	return (
		untooled and file.ends_with(".tres") and not GdhShapes.STORED_APART.has(loaded.get_class())
	)


static func _default_of(
	loaded: Resource, script: Script, scripted: bool, fresh: Object, property: String
) -> Variant:
	if scripted:
		return script.get_property_default_value(property)
	if fresh != null:
		return fresh.get(property)
	return ClassDB.class_get_property_default_value(loaded.get_class(), property)


static func _hashed_note(file: String) -> String:
	var said: String = (
		"An OptimizedTranslation keeps a hash of each key rather than the key, so it lists no "
		+ "messages."
	)
	var source: String = _imported_from(file)
	if source.is_empty():
		return said
	return said + " %s, which it was imported from, holds them." % source


static func _imported_from(file: String) -> String:
	var folder: String = file.get_base_dir()
	var at: DirAccess = DirAccess.open(folder)
	if at == null:
		return ""
	for name: String in at.get_files():
		if not name.ends_with(".import"):
			continue
		var sidecar: ConfigFile = ConfigFile.new()
		if sidecar.load(folder.path_join(name)) != OK:
			continue
		var listed: Variant = sidecar.get_value("deps", "dest_files", [])
		if not listed is Array:
			continue
		var outputs: Array = listed
		if outputs.has(file):
			return folder.path_join(name.trim_suffix(".import"))
	return ""


static func _not_loaded(loaded: Resource, file: String, res_path: String) -> Array[String]:
	var unloaded: Array[String] = []
	if not (file.ends_with(".tres") or file.ends_with(".tscn")):
		return unloaded
	var loads: Dictionary = {}
	for listed: Dictionary in loaded.get_property_list():
		loads[str(listed.get("name", ""))] = true
	var set_in_file: Dictionary = _names_set_in(
		FileAccess.get_file_as_string(file), res_path.trim_prefix(file).trim_prefix("::")
	)
	for name: String in set_in_file:
		if not loads.has(name):
			unloaded.append(name)
	unloaded.sort()
	return unloaded


static func _names_set_in(text: String, id: String) -> Dictionary:
	var names: Dictionary = {}
	var inside: bool = false
	var key: RegEx = RegEx.create_from_string("^([^\\s=\\[][^=]*?) = ")
	var in_string: bool = false
	for line: String in text.split("\n"):
		var opened: bool = in_string
		in_string = _ends_in_string(line, in_string)
		if opened:
			continue
		if line.begins_with("["):
			inside = (
				line.begins_with("[resource]")
				if id.is_empty()
				else line.begins_with("[sub_resource") and line.contains('id="%s"' % id)
			)
			continue
		var found: RegExMatch = key.search(line) if inside else null
		if found != null:
			names[found.get_string(1)] = true
	return names


static func _ends_in_string(line: String, open: bool) -> bool:
	var escaped: bool = false
	for character: String in line:
		if escaped:
			escaped = false
		elif open and character == "\\":
			escaped = true
		elif character == '"':
			open = not open
	return open


static func _kept_in(value: Variant, file: String, id: String, seen: Dictionary) -> Resource:
	if value is Resource:
		var held: Resource = value
		if seen.has(held.get_instance_id()):
			return null
		seen[held.get_instance_id()] = true
		var at: String = held.resource_path
		if not at.is_empty() and at.get_slice("::", 0) != file:
			return null
		if held.resource_scene_unique_id == id:
			return held
		for p: Dictionary in held.get_property_list():
			if GdhRead.as_int(p.get("usage", 0)) & PROPERTY_USAGE_STORAGE:
				var found: Resource = _kept_in(held.get(str(p.get("name", ""))), file, id, seen)
				if found != null:
					return found
	elif value is Array:
		var items: Array = value
		for item: Variant in items:
			var found: Resource = _kept_in(item, file, id, seen)
			if found != null:
				return found
	elif value is Dictionary:
		var entries: Dictionary = value
		for key: Variant in entries:
			for side: Variant in [key, entries[key]]:
				var found: Resource = _kept_in(side, file, id, seen)
				if found != null:
					return found
	return null
