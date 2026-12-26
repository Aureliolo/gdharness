extends RefCounted

const GdhRead = preload("reading.gd")
const GdhPatterns = preload("patterns.gd")
const BLANKS_AROUND_FUNCTIONS: int = 2


func place_all(
	lines: Array[String], modifications: Array, placed: Array[Dictionary]
) -> String:
	for mod: Variant in modifications:
		var fields: Dictionary = mod
		var mod_type: String = str(fields.get("type", ""))
		var at: int = -1
		match mod_type:
			"add_constant":
				at = _add_constant(lines, fields, placed)
			"add_variable":
				at = _add_variable(lines, fields, placed)
			"add_signal":
				at = _add_signal(lines, fields, placed)
			"add_function":
				at = _add_function(lines, fields, placed)
			"add_enum":
				at = _add_enum(lines, fields, placed)
		if at == -1:
			return (
				"Nothing was changed: "
				+ mod_type
				+ " "
				+ str(fields.get("name"))
				+ " could not be placed"
			)
		placed.append(
			{
				"type": mod_type,
				"name": str(fields.get("name")),
				"index": at,
				"exported": mod_type == "add_variable" and lines[at].begins_with("@export"),
			}
		)
	return ""


static func _insert(
	lines: Array[String], at: int, new_lines: Array[String], placed: Array[Dictionary]
) -> bool:
	for i: int in range(new_lines.size() - 1, -1, -1):
		if lines.insert(at, new_lines[i]) != OK:
			push_error("gdharness: could not place a line at " + str(at))
			return false
	for entry: Dictionary in placed:
		var index: int = entry["index"]
		if index >= at:
			entry["index"] = index + new_lines.size()
	return true


func _add_constant(lines: Array[String], mod: Dictionary, placed: Array[Dictionary]) -> int:
	var value: String = str(mod.get("defaultValue", ""))
	var declared_type: String = str(mod.get("varType", ""))
	if declared_type.is_empty():
		declared_type = _type_of_literal(value)
	var const_line: String = "const %s: %s = %s" % [str(mod.get("name", "")), declared_type, value]
	var after: int = 0
	var i: int = 0
	while i < lines.size():
		var line: String = GdhPatterns.without_annotations(lines[i])
		if line.begins_with("enum "):
			i = _enum_end(lines, i)
			after = i + 1
		elif (
			line.begins_with("extends ")
			or line.begins_with("class_name ")
			or line.begins_with("signal ")
			or line.begins_with("const ")
		):
			after = i + 1
		elif (
			line.begins_with("var ")
			or line.begins_with("func ")
			or line.begins_with("static ")
			or line.begins_with("class ")
		):
			break
		i += 1
	after = _past_class_doc(lines, after)
	var block: Array[String] = [const_line]
	var above: String = lines[after - 1].strip_edges() if after > 0 else ""
	var below: String = lines[after].strip_edges() if after < lines.size() else ""
	if not above.is_empty() and not GdhPatterns.without_annotations(above).begins_with("const "):
		block.push_front("")
	if not below.is_empty() and not GdhPatterns.without_annotations(below).begins_with("const "):
		block.push_back("")
	return after + block.find(const_line) if _insert(lines, after, block, placed) else -1


static func _enum_end(lines: Array[String], at: int) -> int:
	var end: int = at
	while end < lines.size() - 1 and not lines[end].contains("}"):
		end += 1
	return end


func _add_enum(lines: Array[String], mod: Dictionary, placed: Array[Dictionary]) -> int:
	var members: PackedStringArray = []
	var given: Variant = mod.get("values", [])
	var values: Array = given if given is Array else []
	for value: Variant in values:
		var _added: bool = members.append(str(value).strip_edges())
	var enum_line: String = "enum %s { %s }" % [str(mod.get("name", "")), ", ".join(members)]
	var after: int = 0
	var after_enum: bool = false
	var i: int = 0
	while i < lines.size():
		var line: String = GdhPatterns.without_annotations(lines[i])
		if line.begins_with("enum "):
			i = _enum_end(lines, i)
			after = i + 1
			after_enum = true
		elif (
			line.begins_with("extends ")
			or line.begins_with("class_name ")
			or line.begins_with("signal ")
		):
			after = i + 1
			after_enum = false
		elif (
			line.begins_with("const ")
			or line.begins_with("var ")
			or line.begins_with("func ")
			or line.begins_with("static ")
			or line.begins_with("class ")
		):
			break
		i += 1
	after = _past_class_doc(lines, after)
	var block: Array[String] = [enum_line]
	var above: String = lines[after - 1].strip_edges() if after > 0 else ""
	var below: String = lines[after].strip_edges() if after < lines.size() else ""
	if not above.is_empty() and not after_enum:
		block.push_front("")
	if not below.is_empty() and not GdhPatterns.without_annotations(below).begins_with("enum "):
		block.push_back("")
	return after + block.find(enum_line) if _insert(lines, after, block, placed) else -1


func _add_variable(lines: Array[String], mod: Dictionary, placed: Array[Dictionary]) -> int:
	var var_name: String = str(mod.get("name", ""))
	var var_type: String = str(mod.get("varType", ""))
	var default_value: String = str(mod.get("defaultValue", ""))
	var export_hint: String = str(mod.get("exportHint", ""))
	var is_export: bool = GdhRead.as_bool(
		mod.get("isExport", not export_hint.is_empty() or mod.has("exportGroup"))
	)
	var is_onready: bool = GdhRead.as_bool(mod.get("isOnready", false))
	var is_static: bool = GdhRead.as_bool(mod.get("isStatic", false))

	var var_line: String = ""

	if is_export:
		if not export_hint.is_empty():
			var_line += "@export_" + export_hint + " "
		else:
			var_line += "@export "

	if is_onready:
		var_line += "@onready "

	if is_static:
		var_line += "static "
	var_line += "var " + var_name

	if not var_type.is_empty():
		var_line += ": " + var_type
		if not default_value.is_empty():
			var_line += " = " + default_value
	elif not default_value.is_empty():
		var_line += ": " + _type_of_literal(default_value) + " = " + default_value
	else:
		var_line += ": Variant"

	var insert_line: int = _variable_insertion_point(lines)
	var block: Array[String] = []
	if is_export and mod.has("exportGroup"):
		block = _group_lines(group_open_at(lines, insert_line), str(mod["exportGroup"]))
	block.append(var_line)
	var above: String = lines[insert_line - 1].strip_edges() if insert_line > 0 else ""
	if not above.is_empty() and not _declares_variable(above):
		block.push_front("")
	if not _insert(lines, insert_line, block, placed):
		return -1
	return insert_line + block.size() - 1


static func _group_lines(open: String, wanted: String) -> Array[String]:
	wanted = wanted.trim_prefix("/").trim_suffix("/")
	if wanted == open:
		return []
	if wanted.is_empty():
		return ['@export_group("")']
	var outer: String = wanted.get_slice("/", 0)
	var inner: String = wanted.get_slice("/", 1) if wanted.contains("/") else ""
	if outer == open.get_slice("/", 0) and not open.is_empty():
		return ['@export_subgroup("%s")' % inner]
	var opened: Array[String] = ['@export_group("%s")' % outer]
	if not inner.is_empty():
		opened.append('@export_subgroup("%s")' % inner)
	return opened


static func group_open_at(lines: Array[String], end: int) -> String:
	var group: String = ""
	for i: int in range(mini(end, lines.size())):
		var line: String = lines[i]
		if line.begins_with("\t") or line.begins_with(" "):
			continue
		for one: String in GdhPatterns.annotations_on(GdhPatterns.without_comment(line)):
			group = GdhPatterns.group_after(one, group)
	return group


static func _declares_variable(line: String) -> bool:
	var bare: String = GdhPatterns.without_annotations(line.strip_edges())
	return bare.begins_with("var ") or bare.begins_with("static var ")


func _type_of_literal(expression: String) -> String:
	var parser: Expression = Expression.new()
	if parser.parse(expression) != OK:
		return "Variant"
	var value: Variant = parser.execute([], null, false)
	if parser.has_execute_failed() or value == null:
		return "Variant"
	if value is Object:
		var object: Object = value
		return object.get_class()
	return type_string(typeof(value))


func _add_signal(lines: Array[String], mod: Dictionary, placed: Array[Dictionary]) -> int:
	var signal_name: String = str(mod.get("name", ""))
	var signal_params: String = str(mod.get("params", ""))

	var signal_line: String = "signal " + signal_name
	if not signal_params.is_empty():
		signal_line += "(" + signal_params + ")"

	var insert_line: int = _signal_insertion_point(lines)
	var block: Array[String] = [signal_line]
	var above: String = lines[insert_line - 1].strip_edges() if insert_line > 0 else ""
	var at: int = insert_line
	if not above.is_empty() and not GdhPatterns.without_annotations(above).begins_with("signal "):
		block.push_front("")
		at += 1
	var below: String = lines[insert_line].strip_edges() if insert_line < lines.size() else ""
	if not below.is_empty() and not GdhPatterns.without_annotations(below).begins_with("signal "):
		block.append("")
	return at if _insert(lines, insert_line, block, placed) else -1


func _add_function(lines: Array[String], mod: Dictionary, placed: Array[Dictionary]) -> int:
	var func_name: String = str(mod.get("name", ""))
	var func_params: String = str(mod.get("params", ""))
	var return_type: String = str(mod.get("returnType", ""))
	if return_type.is_empty():
		return_type = "void"
	var body: String = str(mod.get("body", "pass"))
	var position: String = str(mod.get("position", "end"))

	var insert_line: int = _function_insertion_point(lines, position)
	var func_lines: Array[String] = []
	for i: int in range(_blank_run(lines, insert_line - 1, -1), BLANKS_AROUND_FUNCTIONS):
		func_lines.append("")
	var declared_at: int = insert_line + func_lines.size()
	var opening: String = "static func " if GdhRead.as_bool(mod.get("isStatic", false)) else "func "
	func_lines.append(opening + func_name + "(" + func_params + ") -> " + return_type + ":")

	var unit: String = _indent_unit(lines)
	var body_lines: Array[String] = []
	body_lines.assign(body.dedent().strip_edges(false, true).split("\n"))
	var given_unit: String = _indent_unit(body_lines)
	for bl: String in body_lines:
		if bl.strip_edges().is_empty():
			func_lines.append("")
			continue
		var stripped: String = bl.lstrip(" \t")
		var leading: String = bl.substr(0, bl.length() - stripped.length())
		var levels: int = floori(float(leading.length()) / given_unit.length())
		if leading != given_unit.repeat(levels):
			func_lines.append(unit + bl)
			continue
		func_lines.append(unit.repeat(levels + 1) + stripped)

	var below: int = _blank_run(lines, insert_line, 1)
	if insert_line + below < lines.size():
		for i: int in range(below, BLANKS_AROUND_FUNCTIONS):
			func_lines.append("")
	elif below == 0:
		func_lines.append("")

	return declared_at if _insert(lines, insert_line, func_lines, placed) else -1


static func _indent_unit(lines: Array[String]) -> String:
	var opener: bool = false
	for line: String in lines:
		var stripped: String = line.strip_edges()
		if stripped.is_empty() or stripped.begins_with("#"):
			continue
		var leading: String = line.substr(0, line.length() - line.lstrip(" \t").length())
		if opener and not leading.is_empty():
			return leading
		opener = leading.is_empty() and stripped.ends_with(":")
	return "\t"


static func _blank_run(lines: Array[String], from: int, step: int) -> int:
	var count: int = 0
	var at: int = from
	while at >= 0 and at < lines.size() and lines[at].strip_edges().is_empty():
		count += 1
		at += step
	return count


func _variable_insertion_point(lines: Array[String]) -> int:
	var after_header: int = 0
	var before_func: int = lines.size()

	var i: int = 0
	while i < lines.size():
		var line: String = GdhPatterns.without_annotations(lines[i])
		if line.begins_with("enum "):
			i = _enum_end(lines, i)
			after_header = i + 1
		elif (
			line.begins_with("extends ")
			or line.begins_with("class_name ")
			or line.begins_with("signal ")
			or line.begins_with("const ")
		):
			after_header = i + 1
		elif line.begins_with("func ") or line.begins_with("static func "):
			before_func = i
			break
		i += 1

	after_header = _past_class_doc(lines, after_header)
	for row: int in range(after_header, before_func):
		if _declares_variable(lines[row]):
			after_header = row + 1

	return after_header


static func _past_class_doc(lines: Array[String], at: int) -> int:
	if at == 0 or at > lines.size():
		return at
	var above: String = GdhPatterns.without_annotations(lines[at - 1])
	if not (above.begins_with("extends ") or above.begins_with("class_name ")):
		return at
	while at < lines.size() and lines[at].strip_edges().begins_with("##"):
		at += 1
	return at


func _signal_insertion_point(lines: Array[String]) -> int:
	var after_header: int = 0

	for i: int in range(lines.size()):
		var line: String = GdhPatterns.without_annotations(lines[i])
		if line.begins_with("extends ") or line.begins_with("class_name "):
			after_header = i + 1
		elif line.begins_with("signal "):
			after_header = i + 1
		elif line.begins_with("var ") or line.begins_with("func "):
			break

	return _past_class_doc(lines, after_header)


func _function_insertion_point(lines: Array[String], position: String) -> int:
	match position:
		"after_ready":
			return _line_after_function(lines, "func _ready")
		"after_init":
			return _line_after_function(lines, "func _init")
		_:
			return lines.size()


func _line_after_function(lines: Array[String], prefix: String) -> int:
	var inside: bool = false
	for i: int in range(lines.size()):
		var line: String = GdhPatterns.without_annotations(lines[i])
		if line.begins_with(prefix):
			inside = true
		elif inside and (line.begins_with("func ") or line.begins_with("static func ")):
			return _start_of_declaration(lines, i)
	return lines.size()


static func _start_of_declaration(lines: Array[String], at: int) -> int:
	var indent: String = _indentation(lines[at])
	var start: int = at
	while start > 0 and _indentation(lines[start - 1]) == indent:
		var above: String = lines[start - 1].strip_edges()
		var annotation_only: bool = (
			above.begins_with("@") and GdhPatterns.without_annotations(above).is_empty()
		)
		if not above.begins_with("#") and not annotation_only:
			break
		start -= 1
	return start


static func _indentation(line: String) -> String:
	return line.substr(0, line.length() - line.strip_edges(true, false).length())
