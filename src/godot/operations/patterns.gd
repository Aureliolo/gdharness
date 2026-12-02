extends RefCounted

# `RegEx.compile()` answers with an Error that a project holding `return_value_discarded` at error
# refuses to see discarded. A pattern failing here is a mistake in this repository: it goes to the
# engine's error stream, and the empty RegEx returned matches nothing.

# Kept because readers call these per line of every script, and a fresh compile each time is the
# whole cost of the scan. Held by `test/support/gd/patterns_cache.gd` with `is_same`: identity alone
# separates a cache from a recompile.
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


# What a header line declares: the class name, and the base named on the same line. `class_name X
# extends Y` is one line, so taking the rest of it as the name gives `Blade extends Node2D`.
static func declared_class(line: String) -> RegExMatch:
	return compiled("^class_name\\s+([A-Za-z_][A-Za-z0-9_]*)(?:\\s+extends\\s+(\\S+))?").search(
		line
	)


# The annotations at the front of a line, in order, without the leading `@`. Splitting on whitespace
# breaks `@export_range(0, 10)`. An `Array[String]`, as `PackedStringArray.append` answers a bool
# that `return_value_discarded` refuses discarded.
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


# The export group open after [param annotation], given [param group] open before it, as a path
# such as "Stats/Loot", or "" for none. A category closes both levels, a group closes the subgroup,
# and an empty name closes its own level. Any other annotation leaves the group as it was.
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


# A line with its leading annotations taken off, for readers of a script's header. `@abstract
# class_name X` is one line in Godot 4.5 and later, and `@tool` and `@icon(...)` sit there too, so a
# reader matching `class_name` at line start sees none of them.
static func without_annotations(line: String) -> String:
	var annotation: RegEx = compiled('^@[a-z_]+(?:\\(\\s*(?:"[^"]*")?[^)]*\\))?\\s*')
	var rest: String = line.strip_edges()
	var found: RegExMatch = annotation.search(rest)
	while found != null:
		rest = rest.substr(found.get_end()).strip_edges()
		found = annotation.search(rest)
	return rest


# The line with any trailing comment taken off, quote-aware so a `#` inside a string stays. It does
# not count brackets, unlike its neighbours, on purpose: a `#` starts a comment at any depth, and
# depth would keep it in `var t := {  # note`.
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


## The code in front of each TODO or FIXME comment in [param content], one entry a comment. Read
## from the comments alone, as the editor highlights them, so `#TODO` counts and the same words in a
## string do not.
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


## How many triple quotes of either kind [param line] holds. An odd count opens or closes a string
## that runs across lines.
static func triple_quotes(line: String) -> int:
	return line.count('"""') + line.count("'''")
