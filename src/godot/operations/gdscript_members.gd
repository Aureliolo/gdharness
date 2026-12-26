extends RefCounted

const GdhDeclarations = preload("gdscript_declarations.gd")
const GdhPatterns = preload("patterns.gd")
const GdhRead = preload("reading.gd")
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

var _mark_virtuals: Callable


func _init(p_mark_virtuals: Callable) -> void:
	_mark_virtuals = p_mark_virtuals


func members(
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
		var raw: String = lines[i]
		if in_multiline_string:
			in_multiline_string = GdhPatterns.triple_quotes(raw) % 2 == 0
			continue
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

		if GdhPatterns.triple_quotes(stripped) % 2 == 1:
			in_multiline_string = true

		if _indentation(raw).length() > margin.length():
			_collect_dependencies(stripped, dependencies)
			continue

		var header: String = GdhPatterns.without_annotations(stripped)

		var at: int = i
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
			group = _group_through(stripped, group)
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
		entry = GdhDeclarations.parse_signal(header, line)
		own.signals.append(entry)
	elif header.begins_with("const "):
		entry = GdhDeclarations.parse_constant(header, line)
		own.constants.append(entry)
	elif header.begins_with("enum "):
		entry = GdhDeclarations.parse_enum(header, line)
		own.enums.append(entry)
	elif _declares_variable(header):
		entry = GdhDeclarations.parse_variable(stripped, line)
		if GdhRead.as_bool(entry.get("is_export", false)) and not group.is_empty():
			entry["group"] = group
		own.variables.append(entry)
	elif header.begins_with("func ") or header.begins_with("static func "):
		entry = GdhDeclarations.parse_function(header, line, stripped)
		own.functions.append(entry)
	return entry


func _inner_class(
	lines: PackedStringArray, at: int, margin: String, header: String, dependencies: Array[String]
) -> GdhMembers:
	var signature: String = GdhDeclarations.up_to(header.substr(6), ":").strip_edges()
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
		else members(lines, at + 1, body_margin, dependencies)
	)
	if body_margin.is_empty():
		body.last = at
	if not based.is_empty():
		body.extends_name = based
	body.inner_name = signature.get_slice(" ", 0)
	body.line = at + 1
	_mark_virtuals.call(body.functions, body.extends_name)
	return body


static func _indentation(line: String) -> String:
	return line.substr(0, line.length() - line.strip_edges(true, false).length())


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


func _collect_dependencies(line: String, into: Array[String]) -> void:
	if "load(" not in line:
		return
	for dep: String in _extract_dependencies(line):
		if dep not in into:
			into.append(dep)


func _extract_dependencies(line: String) -> Array[String]:
	var deps: Array[String] = []
	var regex: RegEx = GdhPatterns.compiled("(?:preload|load)\\s*\\(\\s*[\"']([^\"']+)[\"']\\s*\\)")

	for m: RegExMatch in regex.search_all(line):
		deps.append(m.get_string(1))

	return deps


static func _declares_variable(header: String) -> bool:
	return header.begins_with("var ") or header.begins_with("static var ")


static func _declares_value(header: String) -> bool:
	return header.begins_with("const ") or _declares_variable(header)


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
