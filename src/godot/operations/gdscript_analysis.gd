extends RefCounted

const GdhFileWalk = preload("file_walk.gd")
const GdhPatterns = preload("patterns.gd")
const GdhProjectNames = preload("project_names.gd")
const GdhRead = preload("reading.gd")
const GdhScriptMembers = preload("gdscript_members.gd")
const GdhSourceText = preload("source_text.gd")
const GdhLog = preload("logger.gd")

var _log: GdhLog
var _names: GdhProjectNames = null
var _reading: String = ""


func _init(p_log: GdhLog) -> void:
	_log = p_log


func get_gdscript_info(params: Dictionary) -> Dictionary:
	var script_path: String = str(params.get("script_path", ""))

	_log.info("Analyzing GDScript: " + script_path)

	var full_script_path: String = script_path
	if not full_script_path.begins_with("res://"):
		full_script_path = "res://" + full_script_path

	if full_script_path.get_extension().to_lower() != "gd":
		return _log.failure(_not_a_script(full_script_path))
	if not FileAccess.file_exists(full_script_path):
		return _log.failure(
			GdhFileWalk.new().with_nearest_files(
				"Script file does not exist: " + full_script_path, full_script_path
			)
		)

	var file: FileAccess = FileAccess.open(full_script_path, FileAccess.READ)
	if not file:
		return _log.failure("Failed to open script file: " + full_script_path)

	var content: String = file.get_as_text()
	file.close()

	var lines: PackedStringArray = content.split("\n")

	var dependencies: Array[String] = []
	_reading = full_script_path
	var reader: GdhScriptMembers = GdhScriptMembers.new(_mark_inner_virtuals)
	var own: GdhScriptMembers.GdhMembers = reader.members(lines, 0, "", dependencies)
	var extends_name: String = own.extends_name
	var functions: Array[Dictionary] = own.functions

	_mark_virtuals(functions, extends_name, full_script_path)

	for written: String in _based_on_paths(extends_name, own.inner_classes):
		_depend_on(dependencies, written)
	_add_loaded_constants(dependencies, content, own.constants)
	var classes_used: Array[Dictionary] = _classes_used(content, full_script_path, dependencies)
	var autoloads_used: Array[Dictionary] = _autoloads_used(content, full_script_path)

	var answer: Dictionary = {
		"path": script_path,
		"full_path": full_script_path,
		"class_name": own.declared_class_name,
		"extends": extends_name,
		"is_abstract": own.is_abstract,
		"signals": own.signals,
		"variables": own.variables,
		"functions": functions,
		"constants": own.constants,
		"enums": own.enums,
		"inner_classes": own.inner_classes,
		"dependencies": dependencies,
		"classes_used": classes_used,
		"autoloads_used": autoloads_used,
		"line_count":
		lines.size() - 1 if content.is_empty() or content.ends_with("\n") else lines.size(),
	}
	if not own.doc.is_empty():
		answer["class_doc"] = own.doc
	if GdhRead.as_bool(params.get("include_inherited", false)):
		_add_inherited(answer, [full_script_path])
	return answer


static func _depend_on(dependencies: Array[String], path: String) -> void:
	if not path in dependencies:
		dependencies.append(path)


static func _add_loaded_constants(
	dependencies: Array[String], content: String, constants: Array[Dictionary]
) -> void:
	var held: Dictionary = {}
	for constant: Dictionary in constants:
		held[str(constant.get("name", ""))] = _unquoted(str(constant.get("value", "")))
	var loads: RegEx = GdhPatterns.compiled(
		"(?<![\\w.])(?:preload|load)\\s*\\(\\s*([A-Za-z_]\\w*)\\s*\\)"
	)
	for code: String in GdhSourceText.code_by_line(content):
		for loading: RegExMatch in loads.search_all(code):
			var written: String = str(held.get(loading.get_string(1), ""))
			if not written.is_empty():
				_depend_on(dependencies, written)


func _classes_used(
	content: String, own_path: String, dependencies: Array[String]
) -> Array[Dictionary]:
	var classes_used: Array[Dictionary] = []
	if _names == null:
		_names = GdhProjectNames.new()
	var declared_by: Dictionary = _names.classes_declared()
	for used: String in GdhSourceText.classes_used_in(content, declared_by):
		var declaring: String = str(declared_by[used])
		if declaring == own_path:
			continue
		classes_used.append({ "name": used, "path": declaring })
		_depend_on(dependencies, declaring)
	return classes_used


static func _autoloads_used(content: String, own_path: String) -> Array[Dictionary]:
	var global_autoloads: Dictionary = {}
	for property: Dictionary in ProjectSettings.get_property_list():
		var setting: String = str(property.get("name", ""))
		var value: String = (
			str(ProjectSettings.get_setting(setting)) if setting.begins_with("autoload/") else ""
		)
		if value.begins_with("*"):
			global_autoloads[setting.trim_prefix("autoload/")] = value.trim_prefix("*")
	var autoloads_used: Array[Dictionary] = []
	for used: String in GdhSourceText.classes_used_in(content, global_autoloads):
		if str(global_autoloads[used]) != own_path:
			autoloads_used.append({ "name": used, "path": str(global_autoloads[used]) })
	return autoloads_used


static func _not_a_script(path: String) -> String:
	var said: String = "%s is not a GDScript file, and script_info reads .gd files only" % path
	match path.get_extension().to_lower():
		"tscn", "scn":
			return (
				said
				+ ": scene_tree reads a scene's nodes, and with properties the script each carries."
			)
		"tres", "res":
			return said + ": resource_edit read reads a resource."
		"":
			var named: String = path.get_file()
			for entry: Dictionary in ProjectSettings.get_global_class_list():
				if str(entry.get("class", "")) == named:
					return (
						said
						+ (
							": %s is the class_name of %s. Call script_info with that path."
							% [named, str(entry.get("path", ""))]
						)
					)
			if ClassDB.class_exists(named):
				return (
					said
					+ ": %s is an engine class. Call editor_classes info for its members." % named
				)
	return said + "."


func _mark_inner_virtuals(functions: Array[Dictionary], extends_name: String) -> void:
	_mark_virtuals(functions, extends_name, _reading)


# class_has_method says false for `_ready` on Node, so the native ancestor's methods are walked
# for METHOD_FLAG_VIRTUAL.
func _mark_virtuals(functions: Array[Dictionary], extends_name: String, from_path: String) -> void:
	var native: String = _native_ancestor(extends_name, from_path)
	var virtuals: Dictionary = {}
	if not native.is_empty():
		for m: Dictionary in ClassDB.class_get_method_list(native, false):
			var flags: int = GdhRead.as_int(m.get("flags", 0))
			if flags & METHOD_FLAG_VIRTUAL:
				virtuals[str(m.get("name", ""))] = true
	for one: Dictionary in functions:
		one["is_virtual"] = virtuals.has(str(one.get("name", "")))


func _native_ancestor(base: String, from_path: String) -> String:
	var seen: Array[String] = []
	var current: String = base
	var declared_in: String = from_path
	while true:
		var path: String = _script_named(current, declared_in)
		if path.is_empty():
			break
		if path in seen:
			return ""
		seen.append(path)
		var above: Dictionary = get_gdscript_info({ "script_path": path })
		if above.is_empty():
			return ""
		current = str(above.get("extends", ""))
		declared_in = path
	return current if ClassDB.class_exists(current) else ""


func _add_inherited(answer: Dictionary, seen: Array[String]) -> void:
	var inherits_from: Array[String] = []
	var base: String = str(answer.get("extends", ""))
	var declared_in: String = str(answer.get("full_path", ""))
	while true:
		var base_path: String = _script_named(base, declared_in)
		if base_path.is_empty() or base_path in seen:
			break
		seen.append(base_path)
		var above: Dictionary = get_gdscript_info({ "script_path": base_path })
		if above.is_empty():
			break
		inherits_from.append(base_path)
		for list_name: String in [
			"signals", "variables", "functions", "constants", "enums", "inner_classes",
		]:
			var mine: Array[Dictionary] = answer[list_name]
			var theirs: Array[Dictionary] = above[list_name]
			for member: Dictionary in theirs:
				var carried: Dictionary = member.duplicate()
				carried["inherited_from"] = base_path
				mine.append(carried)
		base = str(above.get("extends", ""))
		declared_in = base_path
	answer["inherits_from"] = inherits_from


func _script_named(base: String, declared_in: String) -> String:
	if base.is_empty():
		return ""
	var quoted: String = ""
	if base.length() >= 2 and (base[0] == '"' or base[0] == "'") and base.ends_with(base[0]):
		quoted = base.substr(1, base.length() - 2)
	if not quoted.is_empty():
		if quoted.begins_with("uid://"):
			var id: int = ResourceUID.text_to_id(quoted)
			quoted = ResourceUID.get_id_path(id) if ResourceUID.has_id(id) else ""
		elif not quoted.begins_with("res://"):
			quoted = declared_in.get_base_dir().path_join(quoted).simplify_path()
		return quoted if not quoted.is_empty() and FileAccess.file_exists(quoted) else ""
	for entry: Dictionary in ProjectSettings.get_global_class_list():
		if str(entry.get("class", "")) == base:
			var path: String = str(entry.get("path", ""))
			return path if FileAccess.file_exists(path) else ""
	return ""


static func _based_on_paths(extends_name: String, inner_classes: Array) -> Array[String]:
	var paths: Array[String] = []
	var written: String = _unquoted(extends_name)
	if not written.is_empty():
		paths.append(written)
	for inner: Dictionary in inner_classes:
		var deeper: Array = inner.get("inner_classes", [])
		for path: String in _based_on_paths(str(inner.get("extends", "")), deeper):
			if not path in paths:
				paths.append(path)
	return paths


static func _unquoted(literal: String) -> String:
	var text: String = literal.strip_edges()
	if text.length() >= 2 and text[0] in ["\"", "'"] and text[-1] == text[0]:
		return text.substr(1, text.length() - 2)
	return ""
