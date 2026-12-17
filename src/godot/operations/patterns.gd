extends RefCounted

# `RegEx.compile()` answers with an Error that a project holding `return_value_discarded` at error
# refuses to see discarded.

static var _compiled: Dictionary = {}


static func compiled(expression: String) -> RegEx:
	if _compiled.has(expression):
		var held: RegEx = _compiled[expression]
		return held
	var regex: RegEx = RegEx.new()
	var built: Error = regex.compile(expression)
	if built != OK:
		push_error("gdharness: could not compile the pattern " + expression)
	_compiled[expression] = regex
	return regex


static func declared_class(line: String) -> RegExMatch:
	return compiled("^class_name\\s+([A-Za-z_][A-Za-z0-9_]*)(?:\\s+extends\\s+(\\S+))?").search(
		line
	)


static func annotations_on(line: String) -> Array[String]:
	var annotation: RegEx = compiled('^@([a-z_]+)(\\(\\s*(?:"[^"]*")?[^)]*\\))?\\s*')
	var found: Array[String] = []
	var rest: String = line.strip_edges()
	var matched: RegExMatch = annotation.search(rest)
	while matched != null:
		found.append(matched.get_string(1) + matched.get_string(2))
		rest = rest.substr(matched.get_end()).strip_edges()
		matched = annotation.search(rest)
	return found


static func group_after(annotation: String, group: String) -> String:
	var kind: String = annotation.get_slice("(", 0)
	if not kind in ["export_category", "export_group", "export_subgroup"]:
		return group
	var named: String = annotation.get_slice('"', 1) if annotation.contains('"') else ""
	if kind == "export_category":
		return ""
	if kind == "export_group":
		return named
	var outer: String = group.get_slice("/", 0)
	if named.is_empty():
		return outer
	return named if outer.is_empty() else outer + "/" + named


static func without_annotations(line: String) -> String:
	var annotation: RegEx = compiled('^@[a-z_]+(?:\\(\\s*(?:"[^"]*")?[^)]*\\))?\\s*')
	var rest: String = line.strip_edges()
	var found: RegExMatch = annotation.search(rest)
	while found != null:
		rest = rest.substr(found.get_end()).strip_edges()
		found = annotation.search(rest)
	return rest


static func without_comment(line: String) -> String:
	var start: int = _comment_start(line)
	return (line if start == -1 else line.substr(0, start)).strip_edges()


static func _comment_start(line: String) -> int:
	var quote: String = ""
	for i: int in range(line.length()):
		var ch: String = line[i]
		if not quote.is_empty():
			if ch == quote and line[i - 1] != "\\":
				quote = ""
			continue
		if ch == "#":
			return i
		if ch == '"' or ch == "'":
			quote = ch
	return -1


static func noted_work(content: String) -> Array[String]:
	var noted: Array[String] = []
	var in_string: bool = false
	for line: String in content.split("\n"):
		if in_string:
			in_string = triple_quotes(line) % 2 == 0
			continue
		var start: int = _comment_start(line)
		var code: String = line if start == -1 else line.substr(0, start)
		if triple_quotes(code) % 2 == 1:
			in_string = true
		elif start != -1 and compiled("^#+\\s*(?:TODO|FIXME)\\b").search(line.substr(start)):
			noted.append(code.strip_edges())
	return noted


static func triple_quotes(line: String) -> int:
	return line.count('"""') + line.count("'''")
