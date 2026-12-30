extends RefCounted

const GdhPatterns = preload("patterns.gd")
const GdhRead = preload("reading.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhLog = preload("logger.gd")
const GdhResourceFiles = preload("resource_files.gd")
const GdhSourceText = preload("source_text.gd")
const GdhProjectNames = preload("project_names.gd")
const GdhDependencies = preload("dependencies.gd")
const DEFAULT_USAGE_KINDS: Array[String] = [
	"tscn", "tres", "gd", "gdshader", "gdshaderinc", "godot", "cfg", "import",
]

var _log: GdhLog
var _files: GdhFileWalk = GdhFileWalk.new()
var _names: GdhProjectNames = GdhProjectNames.new()


func _init(p_log: GdhLog) -> void:
	_log = p_log


func find_resource_usages(params: Dictionary) -> Dictionary:
	if params.has("resource_paths"):
		return _referrers(params)
	var resource_path: String = str(params.get("resource_path", ""))
	var file_types: Array = params.get("file_types", DEFAULT_USAGE_KINDS)

	if not resource_path.begins_with("res://"):
		resource_path = "res://" + resource_path
	if DirAccess.dir_exists_absolute(resource_path):
		return _log.failure(GdhDependencies.folder_refusal(resource_path))
	var exists: bool = FileAccess.file_exists(resource_path)

	_log.info("Finding usages of: " + resource_path)

	var sought: GdhSought = _sought(resource_path, exists)
	var all_files: Array[String] = _usage_files(file_types)
	var usages: Array[Dictionary] = []
	var shares_uid: Array[String] = []
	for file_path: String in all_files:
		if file_path == resource_path or file_path == resource_path + ".import":
			continue
		var references: Array[Dictionary] = _references_in(file_path, sought, shares_uid)
		if not references.is_empty():
			usages.append({ "file": file_path, "references": references })

	if not exists and usages.is_empty():
		return _log.failure(
			_files.with_nearest_files(
				(
					"Resource file does not exist: %s, and nothing in the project refers to it"
					% resource_path
				),
				resource_path
			)
		)
	var declared: Variant = null
	if not sought.class_named.is_empty():
		declared = sought.class_named
	var answer: Dictionary = {
		"resource_path": resource_path,
		"exists": exists,
		"class_name": declared,
		"usages": usages,
		"summary": _usage_summary(all_files.size(), usages),
	}
	if not sought.autoload_named.is_empty():
		answer["autoload"] = sought.autoload_named
	if not shares_uid.is_empty():
		answer["shares_uid"] = shares_uid
	return answer


# What still uses any of these files, leaving out what the files themselves say.
func _referrers(params: Dictionary) -> Dictionary:
	var targets: Array = params["resource_paths"]
	var sought: Array[GdhSought] = []
	for target: Variant in targets:
		var path: String = str(target)
		sought.append(_sought(path, FileAccess.file_exists(path)))
	var usages: Array[Dictionary] = []
	var kinds: Array = params["file_types"]
	for file_path: String in _usage_files(kinds):
		if targets.has(file_path) or targets.has(file_path.trim_suffix(".import")):
			continue
		var references: Array[Dictionary] = []
		for one: GdhSought in sought:
			var unused: Array[String] = []
			for found: Dictionary in _references_in(file_path, one, unused):
				if not str(found["kind"]) in ["doc", "comment", "stale_path"]:
					references.append(found)
		if not references.is_empty():
			usages.append({ "file": file_path, "references": references })
	return { "usages": usages }


func _sought(resource_path: String, exists: bool) -> GdhSought:
	var sought: GdhSought = GdhSought.new()
	sought.target = {
		"path": resource_path,
		"uid": str(GdhResourceFiles.uid_of(resource_path).get("uid", "")) if exists else "",
	}
	sought.class_named = _names.declared_class_name(resource_path)
	if not sought.class_named.is_empty():
		sought.by_class = GdhPatterns.compiled(
			"\\b" + _regex_escaped(sought.class_named) + "\\b"
		)
	var autoloads: Dictionary = _names.autoloads_declared()
	for name: String in autoloads:
		if str(autoloads[name]) == resource_path:
			sought.autoload_named = name
	if not sought.autoload_named.is_empty():
		sought.by_autoload = GdhPatterns.compiled(
			"\\b" + _regex_escaped(sought.autoload_named) + "\\b"
		)
	return sought


func _references_in(
	file_path: String, sought: GdhSought, shares_uid: Array[String]
) -> Array[Dictionary]:
	var references: Array[Dictionary] = []
	var file: FileAccess = FileAccess.open(file_path, FileAccess.READ)
	if not file:
		return references
	var text: String = file.get_as_text()
	file.close()
	var lines: PackedStringArray = text.split("\n")
	var shader_lines: PackedStringArray = []
	if file_path.get_extension() in GdhSourceText.SHADER_KINDS:
		shader_lines = GdhSourceText.shader_code(text).split("\n")
	var target_uid: String = sought.target["uid"]
	for i: int in range(lines.size()):
		var line: String = lines[i]
		if not target_uid.is_empty() and _own_uid(line, i, file_path) == target_uid:
			shares_uid.append(file_path)
			continue
		var shader_line: Variant = null
		if not shader_lines.is_empty():
			shader_line = shader_lines[i]
		var found: Dictionary = _reference_on(line, file_path, shader_line, sought)
		if not found.is_empty():
			found["line"] = i + 1
			references.append(found)
	return references


func _reference_on(
	line: String, file_path: String, shader_line: Variant, sought: GdhSought
) -> Dictionary:
	var code: bool = file_path.get_extension() == "gd"
	var by_its_path: bool = _names_target(line, file_path, sought.target)
	var by_its_name: bool = false
	var name_in_comment: bool = false
	if not by_its_path and code and sought.by_class != null:
		by_its_name = sought.by_class.search(GdhSourceText.code_of(line)) != null
		name_in_comment = (
			not by_its_name and sought.by_class.search(GdhSourceText.comment_of(line)) != null
		)
	var by_its_autoload: bool = false
	if not by_its_path and not by_its_name and code and sought.by_autoload != null:
		by_its_autoload = sought.by_autoload.search(GdhSourceText.code_of(line)) != null
		if not by_its_autoload and not name_in_comment:
			name_in_comment = sought.by_autoload.search(GdhSourceText.comment_of(line)) != null
	if not by_its_path and not by_its_name and not by_its_autoload and not name_in_comment:
		return {}
	var trimmed: String = line.strip_edges()
	var found: Dictionary = { "line": 0, "kind": "", "text": trimmed }
	if code and trimmed.begins_with("##"):
		found["kind"] = "doc"
	elif (code and trimmed.begins_with("#")) or name_in_comment:
		found["kind"] = "comment"
	elif shader_line != null and not _names_target(str(shader_line), file_path, sought.target):
		found["kind"] = "comment"
	elif by_its_path:
		_path_reference_into(found, line, file_path, sought.target)
	elif by_its_autoload:
		found["kind"] = "autoload"
	else:
		found["kind"] = (
			"extends"
			if GdhPatterns.without_annotations(line).begins_with("extends ")
			else "class_name"
		)
	return found


func _path_reference_into(
	found: Dictionary, line: String, file_path: String, target: Dictionary
) -> void:
	var entry: bool = line.strip_edges().begins_with("[ext_resource")
	var loaded: String = _names.loaded_by_uid(line) if entry else ""
	if not loaded.is_empty() and loaded != target["path"]:
		found["kind"] = "stale_path"
		found["loads"] = loaded
		return
	found["kind"] = _path_reference_kind(line, file_path)
	var written: RegExMatch = GdhPatterns.compiled('path="([^"]+)"').search(line)
	var written_path: String = (
		"" if written == null else _names.resolved(written.get_string(1), file_path)
	)
	if not loaded.is_empty() and written_path != loaded:
		found["stale_path"] = written_path
	var unknown_uid: String = _names.unknown_uid_of(line) if entry else ""
	if not unknown_uid.is_empty():
		found["unknown_uid"] = unknown_uid


func _path_reference_kind(line: String, file_path: String) -> String:
	var placed: String = GdhSourceText.placed_kind(line, file_path)
	if not placed.is_empty():
		return placed
	var trimmed: String = GdhPatterns.without_annotations(line)
	if "preload(" in trimmed:
		return "preload"
	if "load(" in trimmed:
		return "load"
	return "path"


static func _usage_summary(files_searched: int, usages: Array[Dictionary]) -> Dictionary:
	var by_kind: Dictionary = {}
	var total: int = 0
	var in_code: int = 0
	for usage: Dictionary in usages:
		var references: Array[Dictionary] = usage["references"]
		total += references.size()
		for found: Dictionary in references:
			var kind: String = found["kind"]
			by_kind[kind] = GdhRead.as_int(by_kind.get(kind, 0)) + 1
			if not kind in ["doc", "comment", "stale_path"]:
				in_code += 1
	return {
		"files_searched": files_searched,
		"files_with_usages": usages.size(),
		"total": total,
		"in_code": in_code,
		"by_kind": by_kind,
	}


static func _own_uid(line: String, index: int, file_path: String) -> String:
	var trimmed: String = line.strip_edges()
	var declares: bool = (
		(
			index == 0
			and file_path.get_extension() in ["tscn", "tres"]
			and (trimmed.begins_with("[gd_scene") or trimmed.begins_with("[gd_resource"))
		)
		or (file_path.get_extension() == "import" and trimmed.begins_with('uid="'))
	)
	if not declares:
		return ""
	var found: RegExMatch = GdhPatterns.compiled('uid="(uid://[^"]+)"').search(trimmed)
	return "" if found == null else found.get_string(1)


func _usage_files(kinds: Array) -> Array[String]:
	var found: Array[String] = []
	for kind: Variant in kinds:
		var named: String = str(kind).trim_prefix(".").to_lower()
		match named:
			"godot":
				found.append("res://project.godot")
			"cfg":
				found.append_array(_files.find_files("res://", "plugin.cfg"))
				if FileAccess.file_exists("res://export_presets.cfg"):
					found.append("res://export_presets.cfg")
			_:
				found.append_array(_files.find_files("res://", "." + named))
	return found


func _names_target(line: String, file_path: String, target: Dictionary) -> bool:
	var path: String = target["path"]
	var uid: String = target["uid"]
	for quoted: String in GdhSourceText.string_literals(line):
		var literal: String = quoted.trim_prefix("*")
		if not uid.is_empty() and literal == uid:
			return true
		if literal.get_extension() != path.get_extension():
			continue
		var resolved: String = literal
		if not literal.begins_with("res://"):
			resolved = file_path.get_base_dir().path_join(literal).simplify_path()
		if resolved == path:
			return true
	return false


func _regex_escaped(text: String) -> String:
	var escaped: String = ""
	for character: String in text:
		if character in "\\^$.|?*+()[]{}/":
			escaped += "\\"
		escaped += character
	return escaped


class GdhSought:
	var target: Dictionary = {}
	var class_named: String = ""
	var by_class: RegEx = null
	var autoload_named: String = ""
	var by_autoload: RegEx = null
