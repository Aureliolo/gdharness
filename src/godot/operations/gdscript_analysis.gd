extends RefCounted

const GdhDependencies = preload("dependencies.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhPatterns = preload("patterns.gd")
const GdhRead = preload("reading.gd")
const GdhLog = preload("logger.gd")
const STANDALONE_ANNOTATIONS: Array[String] = [
	"tool",
	"icon",
	"static_unload",
	"export_category",
	"export_group",
	"export_subgroup",
	"warning_ignore_start",
	"warning_ignore_restore",
]

var _log: GdhLog
var _dependencies: GdhDependencies = null
var _reading: String = ""


func _init(p_log: GdhLog) -> void:
	_log = p_log


func get_gdscript_info(params: Dictionary) -> Dictionary:
	var script_path: String = str(params.get("script_path", ""))

	_log.info("Analyzing GDScript: " + script_path)

	var full_script_path: String = script_path
	if not full_script_path.begins_with("res://"):
		full_script_path = "res://" + full_script_path

	# Read as GDScript, a scene would come back as a script with nothing in it.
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
	var own: GdhMembers = _members(lines, 0, "", dependencies)
	var extends_name: String = own.extends_name
	var functions: Array[Dictionary] = own.functions

	# After the walk, as it needs the base the walk reads, which may be declared after a first
	# function.
	_mark_virtuals(functions, extends_name, full_script_path)

	# The engine loads a base named by path and a constant handed to load or preload as it does a
	# written path.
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
	for code: String in GdhDependencies.code_by_line(content):
		for loading: RegExMatch in loads.search_all(code):
			var written: String = str(held.get(loading.get_string(1), ""))
			if not written.is_empty():
				_depend_on(dependencies, written)


## The same reading as project_dependencies, so the two agree.
func _classes_used(
	content: String, own_path: String, dependencies: Array[String]
) -> Array[Dictionary]:
	var classes_used: Array[Dictionary] = []
	if _dependencies == null:
		_dependencies = GdhDependencies.new(_log)
	var declared_by: Dictionary = _dependencies.classes_declared()
	for used: String in GdhDependencies.classes_used_in(content, declared_by):
		var declaring: String = str(declared_by[used])
		if declaring == own_path:
			continue
		classes_used.append({ "name": used, "path": declaring })
		_depend_on(dependencies, declaring)
	return classes_used


## The project loads an autoload, not this script, so it is answered apart from dependencies.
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
	for used: String in GdhDependencies.classes_used_in(content, global_autoloads):
		if str(global_autoloads[used]) != own_path:
			autoloads_used.append({ "name": used, "path": str(global_autoloads[used]) })
	return autoloads_used


## [param dependencies] collects what every line loads, bodies included.
func _members(
	lines: PackedStringArray, first: int, margin: String, dependencies: Array[String]
) -> GdhMembers:
	var own: GdhMembers = GdhMembers.new()
	var in_multiline_string: bool = false
	var pending: String = ""
	var doc: Array[String] = []
	var group: String = ""

	var i: int = first - 1
	while i + 1 < lines.size():
		i += 1
		# The comment goes first so nothing downstream sees it: it would otherwise reach defaults
		# and the return type.
		var raw: String = lines[i]
		# Inside a string the raw line is counted, as a `#` there is text.
		if in_multiline_string:
			in_multiline_string = GdhPatterns.triple_quotes(raw) % 2 == 0
			continue
		# A `##` block documents the class when it sits at its class_name or extends line or a blank
		# line follows before any member, else the next member. A shallower one is the outer body's.
		var trimmed: String = raw.strip_edges()
		if trimmed.begins_with("##"):
			if not _took_doc_line(raw, margin, doc):
				own.last = i - 1
				return own
			continue
		var stripped: String = GdhPatterns.without_comment(raw)

		if stripped.is_empty():
			if trimmed.is_empty():
				_close_doc(own, doc)
			continue

		if not raw.begins_with(margin):
			own.last = i - 1
			return own

		# An odd count opens a string that runs on, an even one closed on its line. The opening line
		# is still read.
		if GdhPatterns.triple_quotes(stripped) % 2 == 1:
			in_multiline_string = true

		# Only a line at this body's margin declares its member: deeper is a local or an inner
		# class's member.
		if _indentation(raw).length() > margin.length():
			_collect_dependencies(stripped, dependencies)
			continue

		# Annotations may share the line with what they annotate, so each branch decides on the line
		# without them.
		var header: String = GdhPatterns.without_annotations(stripped)

		var at: int = i
		# A declaration wrapped across lines is one declaration. Only a declaration, as joining
		# from an unbalanced line elsewhere would swallow the rest of a file mid-edit. `header`,
		# not `stripped`, as an annotation pushes the keyword off the start.
		if _can_wrap(header):
			var wrapped: Array = _joined_brackets(lines, i, stripped)
			i = wrapped[0]
			stripped = wrapped[1]
			header = GdhPatterns.without_annotations(stripped)
		if in_multiline_string and _declares_value(header):
			var closed: Array = _joined_string(lines, i, stripped)
			i = closed[0]
			stripped = closed[1]
			in_multiline_string = false
			header = GdhPatterns.without_annotations(stripped)
		# An annotation alone on its line belongs to the declaration under it. It sits between a
		# `##` block and what it documents, so the block stays open.
		if header.is_empty():
			group = _group_through(stripped, group)
			pending += _carried(stripped)
			_collect_dependencies(stripped, dependencies)
			continue
		stripped = pending + stripped
		pending = ""
		if header.begins_with("class "):
			_collect_dependencies(stripped, dependencies)
			var inner: GdhMembers = _inner_class(lines, i, margin, header, dependencies)
			var held: Dictionary = inner.as_inner()
			_document(held, doc)
			own.inner_classes.append(held)
			doc.clear()
			i = inner.last
			continue
		if _declares_variable(header):
			# The whole line, not the header: the annotations a variable carries are the answer,
			# `@export_range(0, 1)` the hint.
			group = _group_through(stripped, group)
		# `at`, not `i`: a wrapped declaration starts where it starts.
		var entry: Dictionary = _member_entry(own, header, stripped, at + 1, group, doc)
		_document(entry, doc)
		doc.clear()

		_collect_dependencies(stripped, dependencies)

	own.last = lines.size() - 1
	return own


func _took_doc_line(raw: String, margin: String, doc: Array[String]) -> bool:
	if not raw.begins_with(margin):
		return false
	if _indentation(raw).length() <= margin.length():
		var said: String = raw.strip_edges().substr(2)
		doc.append(said.substr(1) if said.begins_with(" ") else said)
	return true


static func _document(entry: Dictionary, doc: Array[String]) -> void:
	if not entry.is_empty() and not doc.is_empty():
		entry["doc"] = "\n".join(PackedStringArray(doc))


static func _close_doc(own: GdhMembers, doc: Array[String]) -> void:
	if doc.is_empty():
		return
	if not own.declares_members():
		own.take_doc(doc)
	doc.clear()


static func _group_through(stripped: String, group: String) -> String:
	var open: String = group
	for one: String in GdhPatterns.annotations_on(stripped):
		open = GdhPatterns.group_after(one, open)
	return open


static func _carried(stripped: String) -> String:
	var carried: String = ""
	for one: String in GdhPatterns.annotations_on(stripped):
		if not one.get_slice("(", 0) in STANDALONE_ANNOTATIONS:
			carried += "@" + one + " "
	return carried


func _joined_brackets(lines: PackedStringArray, i: int, stripped: String) -> Array:
	var at: int = i
	var joined: String = stripped
	while _bracket_depth(joined) > 0 and at + 1 < lines.size():
		at += 1
		joined = (joined + " " + GdhPatterns.without_comment(lines[at])).strip_edges()
	return [at, joined]


static func _joined_string(lines: PackedStringArray, i: int, stripped: String) -> Array:
	var at: int = i
	var joined: String = stripped
	while at + 1 < lines.size():
		at += 1
		joined += "\n" + lines[at]
		if GdhPatterns.triple_quotes(lines[at]) % 2 == 1:
			break
	return [at, joined]


## The class's own name and base are no member and answer an empty entry.
func _member_entry(
	own: GdhMembers,
	header: String,
	stripped: String,
	line: int,
	group: String,
	doc: Array[String]
) -> Dictionary:
	var declaration: RegExMatch = GdhPatterns.declared_class(header)
	if declaration == null and not header.begins_with("extends "):
		return _declared_member(own, header, stripped, line, group)
	if "abstract" in GdhPatterns.annotations_on(stripped):
		own.is_abstract = true
	if declaration != null:
		own.declared_class_name = declaration.get_string(1)
		# `class_name X extends Y` is also one line, so the name is cut before `extends`.
		if not declaration.get_string(2).is_empty():
			own.extends_name = declaration.get_string(2)
	else:
		own.extends_name = header.substr(8).strip_edges()
	own.take_doc(doc)
	return {}


func _declared_member(
	own: GdhMembers, header: String, stripped: String, line: int, group: String
) -> Dictionary:
	var entry: Dictionary = {}
	if header.begins_with("signal "):
		entry = _parse_signal(header, line)
		own.signals.append(entry)
	elif header.begins_with("const "):
		entry = _parse_constant(header, line)
		own.constants.append(entry)
	elif header.begins_with("enum "):
		entry = _parse_enum(header, line)
		own.enums.append(entry)
	elif _declares_variable(header):
		entry = _parse_variable(stripped, line)
		if GdhRead.as_bool(entry.get("is_export", false)) and not group.is_empty():
			entry["group"] = group
		own.variables.append(entry)
	elif header.begins_with("func ") or header.begins_with("static func "):
		entry = _parse_function(header, line, stripped)
		own.functions.append(entry)
	return entry


func _inner_class(
	lines: PackedStringArray, at: int, margin: String, header: String, dependencies: Array[String]
) -> GdhMembers:
	var signature: String = _up_to(header.substr(6), ":").strip_edges()
	var based: String = ""
	if " extends " in signature:
		based = signature.get_slice(" extends ", 1).strip_edges()
	var body_margin: String = ""
	for next: int in range(at + 1, lines.size()):
		if GdhPatterns.without_comment(lines[next]).is_empty():
			continue
		var indent: String = _indentation(lines[next])
		if indent.length() > margin.length() and lines[next].begins_with(margin):
			body_margin = indent
		break
	var body: GdhMembers = (
		GdhMembers.new()
		if body_margin.is_empty()
		else _members(lines, at + 1, body_margin, dependencies)
	)
	if body_margin.is_empty():
		body.last = at
	if not based.is_empty():
		body.extends_name = based
	body.inner_name = signature.get_slice(" ", 0)
	body.line = at + 1
	_mark_virtuals(body.functions, body.extends_name, _reading)
	return body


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


static func _indentation(line: String) -> String:
	return line.substr(0, line.length() - line.strip_edges(true, false).length())


# `is_virtual` asks the engine: the virtuals are the native ancestor's methods with
# METHOD_FLAG_VIRTUAL,
# and class_has_method says false for `_ready` on Node, so the method list is walked.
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


# A base that is neither a script nor an engine class leaves nothing to ask, so no function is
# virtual.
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


# Only script ancestors: a native base is ClassDB's question. A base unreachable by path or
# class_name
# leaves `inherits_from` short instead of refusing. A name a script overrides appears at both lines.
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
		# A failed read answers with an empty dictionary. `_script_named` has checked the file is
		# there.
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


# A quoted path resolves as the engine does: `extends "base.gd"` is relative to [param declared_in].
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


func _parse_signal(line: String, line_num: int) -> Dictionary:
	var signal_text: String = line.substr(7).strip_edges()
	var signal_name: String = ""
	var params: Array[Dictionary] = []

	if "(" in signal_text:
		var paren_start: int = signal_text.find("(")
		signal_name = signal_text.substr(0, paren_start).strip_edges()
		# Through the function reader, as `signal changed(d: Dictionary[String, int])` has a comma
		# inside a bracket.
		var paren_end: int = _closing_paren(signal_text, paren_start)
		if paren_end > paren_start:
			for p: String in _arguments_in(
				signal_text.substr(paren_start + 1, paren_end - paren_start - 1)
			):
				params.append(_parse_param(p))
	else:
		signal_name = signal_text

	return { "name": signal_name, "params": params, "line": line_num }


func _parse_constant(line: String, line_num: int) -> Dictionary:
	var const_text: String = line.substr(6).strip_edges()
	var name: String = ""
	var value: String = ""
	var type_hint: String = ""

	if "=" in const_text:
		var parts: PackedStringArray = const_text.split("=", true, 1)
		var name_part: String = parts[0].strip_edges()
		value = parts[1].strip_edges() if parts.size() > 1 else ""

		if ":" in name_part:
			var type_parts: PackedStringArray = name_part.split(":")
			name = type_parts[0].strip_edges()
			type_hint = type_parts[1].strip_edges()
		else:
			name = name_part
	else:
		name = const_text

	var constant: Dictionary = { "name": name, "value": value, "type": type_hint, "line": line_num }
	if type_hint.is_empty():
		_infer(constant, value)
	return constant


## Only literals and built-in constructors: any other expression needs the engine's analyser.
static func _infer(declared: Dictionary, value: String) -> void:
	var text: String = value.strip_edges().trim_suffix(":").strip_edges()
	var type: String = ""
	if text == "true" or text == "false":
		type = "bool"
	elif text.is_valid_int() or text.is_valid_hex_number(true):
		type = "int"
	elif text.is_valid_float():
		type = "float"
	elif text.begins_with('&"') and text.ends_with('"'):
		type = "StringName"
	elif text.begins_with('^"') and text.ends_with('"'):
		type = "NodePath"
	elif text.length() > 1 and text[0] in ['"', "'"] and text.ends_with(text[0]):
		type = "String"
	elif _whole(text, "[", "]"):
		type = "Array"
	elif _whole(text, "{", "}"):
		type = "Dictionary"
	else:
		var called: String = text.get_slice("(", 0).strip_edges()
		if _whole(text.substr(called.length()), "(", ")") and _built_in_types().has(called):
			type = called
	if not type.is_empty():
		declared["type"] = type
		declared["inferred"] = true


static func _whole(text: String, opening: String, closing: String) -> bool:
	if not text.begins_with(opening) or not text.ends_with(closing):
		return false
	var depth: int = 0
	for index: int in text.length():
		if text[index] == opening:
			depth += 1
		elif text[index] == closing:
			depth -= 1
			if depth == 0:
				return index == text.length() - 1
	return false


static func _built_in_types() -> Dictionary:
	var names: Dictionary = {}
	for type: int in TYPE_MAX:
		names[type_string(type)] = true
	return names


func _parse_enum(line: String, line_num: int) -> Dictionary:
	var enum_text: String = line.substr(5).strip_edges()
	var enum_name: String = ""
	var values: Array[String] = []
	# The engine numbers a member one past the previous, unless given a value. An expression leaves
	# the number unsettled, and those after it.
	var numbers: Dictionary[String, int] = {}
	var next: Variant = 0

	if "{" in enum_text:
		var parts: PackedStringArray = enum_text.split("{")
		enum_name = parts[0].strip_edges()
		if parts.size() > 1:
			var values_text: String = parts[1].replace("}", "").strip_edges()
			if not values_text.is_empty():
				for v: String in values_text.split(","):
					var val: String = v.strip_edges()
					if val.is_empty():
						continue
					var member: String = val.get_slice("=", 0).strip_edges()
					values.append(member)
					if "=" in val:
						next = _whole_number(val.substr(val.find("=") + 1).strip_edges())
					if next is int:
						numbers[member] = next
						next = GdhRead.as_int(next) + 1
	else:
		enum_name = enum_text

	return { "name": enum_name, "values": values, "numbers": numbers, "line": line_num }


static func _whole_number(text: String) -> Variant:
	var plain: String = text.replace("_", "")
	var negative: bool = plain.begins_with("-")
	var digits: String = plain.trim_prefix("-")
	var value: Variant = null
	if digits.is_valid_int():
		value = digits.to_int()
	elif digits.begins_with("0x") and digits.is_valid_hex_number(true):
		value = digits.hex_to_int()
	elif (
		digits.length() > 2
		and digits.begins_with("0b")
		and digits.substr(2).replace("0", "").replace("1", "").is_empty()
	):
		value = digits.bin_to_int()
	if value == null:
		return null
	return -GdhRead.as_int(value) if negative else value


func _parse_variable(line: String, line_num: int) -> Dictionary:
	var is_export: bool = false
	var is_onready: bool = false
	var export_hint: String = ""

	# Read from the annotations themselves, not where they sit, as `@onready @export var x` puts the
	# export second.
	for one: String in GdhPatterns.annotations_on(line):
		if one.begins_with("export"):
			is_export = true
			var after: String = one.substr(6)
			if after.begins_with("_"):
				export_hint = after.substr(1)
		elif one == "onready":
			is_onready = true

	var var_pos: int = line.find("var ")
	if var_pos == -1:
		return { "name": "", "line": line_num }

	var var_text: String = line.substr(var_pos + 4).strip_edges()
	# A trailing colon opens the setter and getter, and is not the end of the default.
	if var_text.ends_with(":"):
		var_text = var_text.left(-1).strip_edges()
	var name: String = ""
	var type_hint: String = ""
	var default_value: String = ""

	if "=" in var_text:
		var parts: PackedStringArray = var_text.split("=", true, 1)
		var name_part: String = parts[0].strip_edges()
		default_value = parts[1].strip_edges() if parts.size() > 1 else ""

		if ":" in name_part:
			var type_parts: PackedStringArray = name_part.split(":")
			name = type_parts[0].strip_edges()
			type_hint = type_parts[1].strip_edges()
		else:
			name = name_part
	elif ":" in var_text:
		var type_parts: PackedStringArray = var_text.split(":")
		name = type_parts[0].strip_edges()
		type_hint = type_parts[1].strip_edges()
	else:
		name = var_text.split(" ")[0].strip_edges()

	# Null for no value, since an empty string would read as `= ""`.
	var stated_default: Variant = null
	if "=" in var_text:
		stated_default = default_value

	var variable: Dictionary = {
		"name": name,
		"type": type_hint,
		"default_value": stated_default,
		"is_export": is_export,
		"export_hint": export_hint,
		"is_onready": is_onready,
		"is_static": GdhPatterns.without_annotations(line).begins_with("static "),
		"line": line_num,
	}
	var walrus: bool = (
		"=" in var_text and var_text.split("=", true, 1)[0].strip_edges().ends_with(":")
	)
	if walrus and type_hint.is_empty():
		_infer(variable, default_value)
	return variable


func _parse_function(line: String, line_num: int, annotated: String = "") -> Dictionary:
	var is_static: bool = line.begins_with("static ")
	var func_text: String = line

	if is_static:
		func_text = line.substr(7).strip_edges()

	func_text = func_text.substr(5).strip_edges()

	var name: String = ""
	var params: Array[Dictionary] = []
	var return_type: String = ""

	if "(" in func_text:
		var paren_start: int = func_text.find("(")
		name = func_text.substr(0, paren_start).strip_edges()

		var paren_end: int = _closing_paren(func_text, paren_start)
		if paren_end > paren_start:
			var params_text: String = func_text.substr(paren_start + 1, paren_end - paren_start - 1)
			for p: String in _arguments_in(params_text):
				params.append(_parse_param(p))

		var after_paren: String = func_text.substr(paren_end + 1).strip_edges()
		if after_paren.begins_with("->"):
			# Cut at the colon ending the signature, as `func noted(a: int) -> void: print(a)` is
			# one line.
			return_type = _up_to(after_paren.substr(2), ":").strip_edges()

	return {
		"name": name,
		"params": params,
		"return_type": return_type,
		"is_virtual": false,
		"is_static": is_static,
		# Said rather than inferred: an abstract method has no body.
		"is_abstract": "abstract" in GdhPatterns.annotations_on(annotated),
		"line": line_num,
	}


# Commas inside any bracket or string do not separate arguments, as in `Vector2(1, 2)` or "a,b",
# which
# `split(",")` cannot tell apart.
func _arguments_in(text: String) -> Array[String]:
	var pieces: Array[String] = []
	var depth: int = 0
	var quote: String = ""
	var current: String = ""
	for i: int in range(text.length()):
		var ch: String = text[i]
		if not quote.is_empty():
			current += ch
			if ch == quote and text[i - 1] != "\\":
				quote = ""
			continue
		if ch == '"' or ch == "'":
			quote = ch
			current += ch
			continue
		if ch == "(" or ch == "[" or ch == "{":
			depth += 1
		elif ch == ")" or ch == "]" or ch == "}":
			depth -= 1
		elif ch == "," and depth == 0:
			pieces.append(current.strip_edges())
			current = ""
			continue
		current += ch
	if not current.strip_edges().is_empty():
		pieces.append(current.strip_edges())
	return pieces


func _can_wrap(header: String) -> bool:
	for keyword: String in ["func ", "static func ", "enum ", "signal ", "var ", "const "]:
		if header.begins_with(keyword):
			return true
	return false


func _bracket_depth(text: String) -> int:
	var depth: int = 0
	var quote: String = ""
	for i: int in range(text.length()):
		var ch: String = text[i]
		if not quote.is_empty():
			if ch == quote and text[i - 1] != "\\":
				quote = ""
			continue
		if ch == '"' or ch == "'":
			quote = ch
		elif ch == "(" or ch == "[" or ch == "{":
			depth += 1
		elif ch == ")" or ch == "]" or ch == "}":
			depth -= 1
	return depth


func _up_to(text: String, needle: String) -> String:
	var depth: int = 0
	var quote: String = ""
	for i: int in range(text.length()):
		var ch: String = text[i]
		if not quote.is_empty():
			if ch == quote and text[i - 1] != "\\":
				quote = ""
			continue
		if ch == '"' or ch == "'":
			quote = ch
		elif ch == "(" or ch == "[" or ch == "{":
			depth += 1
		elif ch == ")" or ch == "]" or ch == "}":
			depth -= 1
		elif ch == needle and depth == 0:
			return text.substr(0, i)
	return text


# `rfind(")")` fails when a comment or a default value after the signature holds a bracket.
func _closing_paren(text: String, from: int) -> int:
	var depth: int = 0
	var quote: String = ""
	for i: int in range(from, text.length()):
		var ch: String = text[i]
		if not quote.is_empty():
			if ch == quote and text[i - 1] != "\\":
				quote = ""
			continue
		if ch == '"' or ch == "'":
			quote = ch
			continue
		if ch == "(" or ch == "[" or ch == "{":
			depth += 1
		elif ch == ")" or ch == "]" or ch == "}":
			depth -= 1
			if depth == 0:
				return i
	return -1


func _parse_param(param_text: String) -> Dictionary:
	var name: String = ""
	var type_hint: String = ""
	var default_value: String = ""

	if "=" in param_text:
		var parts: PackedStringArray = param_text.split("=", true, 1)
		var name_part: String = parts[0].strip_edges()
		default_value = parts[1].strip_edges() if parts.size() > 1 else ""

		if ":" in name_part:
			var type_parts: PackedStringArray = name_part.split(":")
			name = type_parts[0].strip_edges()
			type_hint = type_parts[1].strip_edges()
		else:
			name = name_part
	elif ":" in param_text:
		var type_parts: PackedStringArray = param_text.split(":")
		name = type_parts[0].strip_edges()
		type_hint = type_parts[1].strip_edges()
	else:
		name = param_text

	# `...rest: Array` is a rest parameter: the dots are syntax, not part of the name a caller can
	# use.
	var is_rest: bool = name.begins_with("...")
	if is_rest:
		name = name.substr(3).strip_edges()

	var stated_default: Variant = null
	if "=" in param_text:
		stated_default = default_value
	return { "name": name, "type": type_hint, "default": stated_default, "is_rest": is_rest }


func _collect_dependencies(line: String, into: Array[String]) -> void:
	if "load(" not in line:
		return
	for dep: String in _extract_dependencies(line):
		if dep not in into:
			into.append(dep)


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


static func _declares_variable(header: String) -> bool:
	return header.begins_with("var ") or header.begins_with("static var ")


static func _declares_value(header: String) -> bool:
	return header.begins_with("const ") or _declares_variable(header)


func _extract_dependencies(line: String) -> Array[String]:
	var deps: Array[String] = []
	var regex: RegEx = GdhPatterns.compiled("(?:preload|load)\\s*\\(\\s*[\"']([^\"']+)[\"']\\s*\\)")

	for m: RegExMatch in regex.search_all(line):
		deps.append(m.get_string(1))

	return deps


class GdhMembers:
	var declared_class_name: Variant = null

	var extends_name: String = "RefCounted"

	var is_abstract: bool = false

	var signals: Array[Dictionary] = []

	var variables: Array[Dictionary] = []

	var functions: Array[Dictionary] = []

	var constants: Array[Dictionary] = []

	var enums: Array[Dictionary] = []

	var inner_classes: Array[Dictionary] = []

	var doc: String = ""

	var last: int = -1

	var inner_name: String = ""

	var line: int = 0

	func as_inner() -> Dictionary:
		return {
			"name": inner_name,
			"line": line,
			"extends": extends_name,
			"signals": signals,
			"variables": variables,
			"functions": functions,
			"constants": constants,
			"enums": enums,
			"inner_classes": inner_classes,
		}

	func declares_members() -> bool:
		return not (
			signals.is_empty()
			and variables.is_empty()
			and functions.is_empty()
			and constants.is_empty()
			and enums.is_empty()
			and inner_classes.is_empty()
		)

	func take_doc(lines: Array[String]) -> void:
		if doc.is_empty() and not lines.is_empty():
			doc = "\n".join(PackedStringArray(lines))
