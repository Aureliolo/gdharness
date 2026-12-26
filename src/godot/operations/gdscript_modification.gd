extends RefCounted

const GdhFileWalk = preload("file_walk.gd")
const GdhRead = preload("reading.gd")
const GdhLog = preload("logger.gd")
const GdhPatterns = preload("patterns.gd")
const GdhGdscriptCreation = preload("gdscript_creation.gd")
const GdhMemberPlacement = preload("member_placement.gd")
const GdhWatchedLoad = preload("watched_load.gd")
const MODIFICATION_TYPES: Array[String] = [
	"add_constant", "add_variable", "add_signal", "add_function", "add_enum",
]

var _log: GdhLog


func _init(p_log: GdhLog) -> void:
	_log = p_log


func modify_gdscript(params: Dictionary) -> Dictionary:
	var script_path: String = str(params.get("script_path", ""))
	var modifications: Array = params.get("modifications", [])

	_log.info("Modifying GDScript: " + script_path)

	var full_script_path: String = script_path
	if not full_script_path.begins_with("res://"):
		full_script_path = "res://" + full_script_path

	if not full_script_path.ends_with(".gd"):
		return _log.failure(GdhGdscriptCreation.not_gdscript(full_script_path, "changes"))

	if not FileAccess.file_exists(full_script_path):
		return _log.failure(
			GdhFileWalk.new().with_nearest_files(
				"Script file does not exist: " + full_script_path, full_script_path
			)
		)

	var file: FileAccess = FileAccess.open(full_script_path, FileAccess.READ)
	if not file:
		return _log.failure("Failed to open script file: " + full_script_path)

	var original_content: String = file.get_as_text()
	file.close()

	var lines: Array[String] = []
	lines.assign(original_content.split("\n"))
	printerr(GdhLog.ASIDE)
	var before: GdhWatchedLoad = GdhWatchedLoad.new(full_script_path)
	printerr(GdhLog.RESUMED)
	var parsed_before: bool = before.parses

	var declared: Dictionary = _declared(lines)
	var problems: Array[String] = _modification_problems(modifications, declared)
	if not problems.is_empty():
		var refusal: String = "Nothing was changed: " + "; ".join(problems)
		if _redeclares(modifications, declared):
			refusal += (
				". modify only adds members. To change one the script declares already,"
				+ " edit its lines in the file"
			)
		return _log.failure(refusal)
	var placed: Array[Dictionary] = []
	var unplaced: String = GdhMemberPlacement.new().place_all(lines, modifications, placed)
	if not unplaced.is_empty():
		return _log.failure(unplaced)
	var modifications_applied: Array[Dictionary] = _applied(lines, placed)

	file = FileAccess.open(full_script_path, FileAccess.WRITE)
	if not file:
		return _log.failure("Failed to write to script file: " + full_script_path)

	var rewrote: bool = file.store_string("\n".join(lines))
	file.close()
	if not rewrote:
		return _log.failure("Failed to write to script file: " + full_script_path)

	var made: GdhWatchedLoad = GdhWatchedLoad.new(full_script_path)
	# A dependency that failed stays failed in this engine, and an addition cannot mend it, but a
	# second load compiles the script in silence and reads as one that parses.
	var parses: bool = made.parses and not before.through_dependency
	var dependencies: Array[String] = before.others.duplicate()
	for path: String in made.others:
		if not path in dependencies:
			dependencies.append(path)
	if parsed_before and not parses:
		return _log.failure(_put_back(full_script_path, original_content, script_path, made, lines))
	var answer: Dictionary = {
		"success": true,
		"script_path": script_path,
		"modifications_applied": modifications_applied,
		"total_modifications": modifications_applied.size(),
		"parses": parses,
	}
	if not dependencies.is_empty():
		answer["dependencies_with_errors"] = dependencies
	return answer


static func _applied(lines: Array[String], placed: Array[Dictionary]) -> Array[Dictionary]:
	var modifications_applied: Array[Dictionary] = []
	for entry: Dictionary in placed:
		var index: int = entry["index"]
		var applied: Dictionary = {
			"type": entry["type"],
			"name": entry["name"],
			"line": index + 1,
		}
		if entry["exported"]:
			var group: String = GdhMemberPlacement.group_open_at(lines, index)
			if not group.is_empty():
				applied["group"] = group
		modifications_applied.append(applied)
	return modifications_applied


static func _put_back(
	full_script_path: String,
	original_content: String,
	script_path: String,
	made: GdhWatchedLoad,
	lines: Array[String]
) -> String:
	var file: FileAccess = FileAccess.open(full_script_path, FileAccess.WRITE)
	var restored: bool = file != null and file.store_string(original_content)
	if file != null:
		file.close()
	if not restored:
		return (
			"%s would not parse with these additions, and could not be put back as it was"
			% script_path
		)
	var refusal: String = (
		"Nothing was changed: %s parses now, and would not with these additions: %s"
		% [script_path, _reasons(made.raised, full_script_path, lines)]
	)
	if not made.others.is_empty():
		refusal += " The engine raised errors in %s." % ", ".join(made.others)
	return refusal


static func _reasons(
	raised: Array[Dictionary], path: String, lines: Array[String] = []
) -> String:
	var reasons: PackedStringArray = []
	for error: Dictionary in raised:
		var line: int = GdhRead.as_int(error["line"])
		var quoted: String = ""
		if line >= 1 and line <= lines.size() and not lines[line - 1].strip_edges().is_empty():
			quoted = ' of the script with them ("%s")' % lines[line - 1].strip_edges()
		var reason: String = "line %d%s, %s" % [line, quoted, str(error["message"])]
		if str(error["path"]) == path and not reason in reasons:
			var _added: bool = reasons.append(reason)
	if reasons.is_empty():
		return "the engine would not load it as a script."
	var last: String = reasons[-1]
	return "; ".join(reasons) + ("" if last.ends_with(".") or last.ends_with(".)") else ".")


static func _modification_problems(modifications: Array, declared: Dictionary) -> Array[String]:
	var problems: Array[String] = []
	if modifications.is_empty():
		problems.append("modifications is empty")
	var added: Dictionary = {}
	for index: int in range(modifications.size()):
		var mod: Variant = modifications[index]
		var which: String = "modification " + str(index + 1)
		if not mod is Dictionary:
			problems.append(which + " is not an object")
			continue
		var fields: Dictionary = mod
		var mod_type: String = str(fields.get("type", ""))
		var mod_name: String = str(fields.get("name", ""))
		if mod_type not in MODIFICATION_TYPES:
			problems.append(
				(
					which
					+ " has type '"
					+ mod_type
					+ "', not add_constant, add_variable, add_signal, add_function or add_enum"
				)
			)
		if mod_type == "add_constant" and str(fields.get("defaultValue", "")).is_empty():
			problems.append(
				which + " is a constant with no defaultValue, and a constant needs a value"
			)
		if mod_type == "add_enum":
			problems.append_array(_enum_problems(which, fields.get("values")))
		if (
			not str(fields.get("exportHint", "")).is_empty()
			and fields.has("isExport")
			and not GdhRead.as_bool(fields["isExport"])
		):
			(
				problems
				.append(
					(
						which
						+ " has an exportHint and isExport false, and a hint is written only on an "
						+ "export"
					)
				)
			)
		if (
			fields.has("exportGroup")
			and fields.has("isExport")
			and not GdhRead.as_bool(fields["isExport"])
		):
			problems.append(
				which + " has an exportGroup and isExport false, and only an export is in a group"
			)
		if (
			GdhRead.as_bool(fields.get("isStatic", false))
			and mod_type in ["add_constant", "add_signal", "add_enum"]
		):
			var kind: String = mod_type.trim_prefix("add_")
			problems.append(
				which + (" is an " if kind == "enum" else " is a ") + kind + " with isStatic, "
				+ "which only a function or a variable takes"
			)
		if mod_name.is_empty():
			problems.append(which + " has no name")
			continue
		if not mod_name.is_valid_unicode_identifier():
			problems.append(
				which + " is named '" + mod_name + "', which GDScript does not accept as a name"
			)
			continue
		if declared.has(mod_name):
			var existing: Dictionary = declared[mod_name]
			problems.append(
				(
					"%s adds %s, and the script already declares %s %s on line %d"
					% [which, mod_name, existing["kind"], mod_name, existing["line"]]
				)
			)
		elif added.has(mod_name):
			problems.append(
				"%s adds %s, which modification %d adds too" % [which, mod_name, added[mod_name]]
			)
		else:
			added[mod_name] = index + 1
	return problems


static func _redeclares(modifications: Array, declared: Dictionary) -> bool:
	for mod: Variant in modifications:
		if mod is Dictionary:
			var fields: Dictionary = mod
			if declared.has(str(fields.get("name", ""))):
				return true
	return false


static func _declared(lines: Array[String]) -> Dictionary:
	var found: Dictionary = {}
	var declaration: RegEx = GdhPatterns.compiled(
		"^(?:static\\s+)?(var|const|signal|func|enum|class)\\s+([A-Za-z_][A-Za-z0-9_]*)"
	)
	for i: int in range(lines.size()):
		var raw: String = lines[i]
		if raw.is_empty() or raw[0] == "\t" or raw[0] == " ":
			continue
		var matched: RegExMatch = declaration.search(GdhPatterns.without_annotations(raw))
		if matched != null and not found.has(matched.get_string(2)):
			found[matched.get_string(2)] = { "kind": matched.get_string(1), "line": i + 1 }
	return found


static func _enum_problems(which: String, values: Variant) -> Array[String]:
	var members: Array = values if values is Array else []
	if members.is_empty():
		return [which + " is an enum with no values, the members it declares"]
	var problems: Array[String] = []
	for value: Variant in members:
		var member: String = str(value).get_slice("=", 0).strip_edges()
		if not value is String or not member.is_valid_unicode_identifier():
			problems.append(
				which + " has the enum member '" + str(value) + "', which is not a name or a "
				+ "name with its value"
			)
	return problems
