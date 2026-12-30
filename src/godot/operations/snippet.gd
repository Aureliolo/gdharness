@tool
extends RefCounted

const INTO: String = "_gdh_run"
const LOOPS_END: String = "_gdh_late"
const WORDS: String = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_"
const ERRORS_KEPT: int = 20
const TREATED_AS_ERROR: int = 2


static func compiled(code: String, base: String) -> Dictionary:
	var made: Dictionary = _wrapped(code, base)
	var script: GDScript = GDScript.new()
	script.resource_path = "gdharness://run/%d.gd" % script.get_instance_id()
	script.source_code = str(made["source"])
	var lines: PackedInt32Array = made["lines"]
	var errors: GdhSnippetLog = GdhSnippetLog.new(script.resource_path, lines)
	OS.add_logger(errors)
	# A parse error on the main thread stops a game under a debugger, so it is parsed off it.
	var thread: Thread = Thread.new()
	var parsed: int = thread.start(script.reload)
	if parsed == OK:
		parsed = thread.wait_to_finish()
	OS.remove_logger(errors)
	if parsed != OK and errors.found.is_empty():
		errors.found.append("The code did not compile: %s." % error_string(parsed))
	return { "script": script, "lines": lines, "compiled": parsed == OK, "errors": errors.found }


static func _wrapped(code: String, base: String) -> Dictionary:
	var scan: GdhScan = GdhScan.new(_dedented(code.replace("\r\n", "\n")))
	var unit: String = scan.indent_unit()
	var head: Array[String] = []
	# An editor makes a placeholder of a script that is not a tool, whose functions do not run.
	if Engine.is_editor_hint():
		head.append("@tool")
	for name: String in _raised_warnings():
		head.append('@warning_ignore_start("%s")' % name)
	head.append_array(
		[
			"extends %s" % base,
			"var scene: Node",
			"var _gdh_until: int = 0",
			"var _gdh_timed_out: bool = false",
			"func %s() -> bool:" % LOOPS_END,
			unit + "_gdh_timed_out = _gdh_timed_out or Time.get_ticks_msec() >= _gdh_until",
			unit + "return _gdh_timed_out",
			"func %s():" % INTO,
		]
	)
	var lines: Array[int] = []
	var _sized: int = lines.resize(head.size())
	lines.fill(0)
	var body: PackedStringArray = scan.body(unit)
	for index: int in body.size():
		for line: String in body[index].split("\n"):
			head.append(line)
			lines.append(index + 1)
	head.append(unit + "pass")
	lines.append(body.size())
	return { "source": "\n".join(PackedStringArray(head)), "lines": PackedInt32Array(lines) }


static func _dedented(text: String) -> String:
	var scan: GdhScan = GdhScan.new(text)
	var common: String = ""
	for index: int in scan.lines.size():
		if scan.in_string[index] == 0 and not GdhScan.bare(scan.lines[index]):
			var indent: String = GdhScan.indent_of(scan.lines[index])
			if indent.is_empty():
				return text
			if common.is_empty() or common.begins_with(indent):
				common = indent
	var written: PackedStringArray = scan.lines.duplicate()
	for index: int in written.size():
		if scan.in_string[index] == 0:
			written[index] = written[index].trim_prefix(common)
	return "\n".join(written)


static func _raised_warnings() -> Array[String]:
	var raised: Array[String] = []
	for setting: Dictionary in ProjectSettings.get_property_list():
		var name: String = str(setting.get("name", ""))
		if not name.begins_with("debug/gdscript/warnings/"):
			continue
		var level: Variant = ProjectSettings.get_setting_with_override(name)
		if level is int and level == TREATED_AS_ERROR:
			raised.append(name.get_file())
	return raised


class GdhScan:
	var text: String
	var lines: PackedStringArray
	var in_string: PackedByteArray = PackedByteArray()
	var loops: Array[Vector3i] = []
	var at: int = 0
	var line: int = 0
	var column: int = 0
	var depth: int = 0
	var quote: String = ""
	var waiting: Array[Dictionary] = []

	func _init(p_text: String) -> void:
		text = p_text
		lines = text.split("\n")
		var _sized: int = in_string.resize(lines.size())
		while at < text.length():
			_step()

	func indent_unit() -> String:
		for index: int in lines.size():
			var indent: String = indent_of(lines[index])
			if not indent.is_empty() and in_string[index] == 0:
				return "\t" if indent.begins_with("\t") else indent
		return "\t"

	func body(unit: String) -> PackedStringArray:
		var written: PackedStringArray = lines.duplicate()
		for index: int in range(loops.size() - 1, -1, -1):
			_guard(written, loops[index], unit)
		for index: int in written.size():
			if in_string[index] == 0:
				written[index] = unit + written[index]
		return written

	# A loop is (line, column, kind): where a while's condition starts and ends, and where a for's
	# header ends.
	func _guard(written: PackedStringArray, loop: Vector3i, unit: String) -> void:
		var held: String = written[loop.x]
		if loop.z == 0:
			written[loop.x] = held.insert(loop.y, ")")
		elif loop.z == 1:
			written[loop.x] = held.insert(loop.y, " not %s() and (" % LOOPS_END)
		else:
			var guard: String = "if %s(): break" % LOOPS_END
			var rest: String = held.substr(loop.y).strip_edges()
			var indent: String = unit + indent_of(held) + unit
			if rest.is_empty() or rest.begins_with("#"):
				var next: int = loop.x + 1
				while next < lines.size() and bare(lines[next]):
					next += 1
				if next < lines.size():
					indent = unit + indent_of(lines[next])
				written[loop.x] = "%s\n%s%s" % [held, indent, guard]
			else:
				written[loop.x] = (
					"%s\n%s%s\n%s%s" % [held.left(loop.y), indent, guard, indent, rest]
				)

	func _step() -> void:
		var here: String = text[at]
		if not quote.is_empty():
			if here == "\\":
				_move(2)
			elif text.substr(at, quote.length()) == quote:
				_move(quote.length())
				quote = ""
			else:
				_move(1)
		elif here == "#":
			while at < text.length() and text[at] != "\n":
				_move(1)
		elif here == '"' or here == "'":
			quote = here.repeat(3) if text.substr(at, 3) == here.repeat(3) else here
			_move(quote.length())
		elif WORDS.contains(here):
			_word()
		else:
			if "([{".contains(here):
				depth += 1
			elif ")]}".contains(here):
				depth -= 1
			elif here == ":":
				_colon()
			_move(1)

	func _word() -> void:
		var starts: int = column
		var first: bool = lines[line].left(column).strip_edges().is_empty()
		var dotted: bool = at > 0 and text[at - 1] == "."
		var word: String = ""
		while at < text.length() and WORDS.contains(text[at]):
			word += text[at]
			_move(1)
		if dotted:
			return
		if word == "while":
			waiting.append({ "depth": depth, "kind": 1, "line": line, "column": column })
		elif word == "for" and first and depth == 0:
			waiting.append({ "depth": depth, "kind": 2, "line": line, "column": starts })
		elif word == "in" and not waiting.is_empty() and waiting.back()["depth"] == depth:
			waiting.back()["in"] = true

	func _colon() -> void:
		if waiting.is_empty() or waiting.back()["depth"] != depth:
			return
		var loop: Dictionary = waiting.back()
		if loop["kind"] == 1:
			var from_line: int = loop["line"]
			var from_column: int = loop["column"]
			loops.append(Vector3i(from_line, from_column, 1))
			loops.append(Vector3i(line, column, 0))
		elif loop.has("in"):
			loops.append(Vector3i(line, column + 1, 2))
		else:
			return
		waiting.pop_back()

	func _move(by: int) -> void:
		for _step_taken: int in by:
			if at >= text.length():
				return
			if text[at] == "\n":
				line += 1
				column = 0
				in_string[line] = 0 if quote.is_empty() else 1
			else:
				column += 1
			at += 1

	static func indent_of(held: String) -> String:
		return held.left(held.length() - held.lstrip(" \t").length())

	static func bare(held: String) -> bool:
		var said: String = held.strip_edges()
		return said.is_empty() or said.begins_with("#")


class GdhSnippetLog:
	extends Logger
	var path: String
	var lines: PackedInt32Array
	var found: Array[String] = []

	func _init(p_path: String, p_lines: PackedInt32Array) -> void:
		path = p_path
		lines = p_lines

	func _log_message(_message: String, _error: bool) -> void:
		pass

	# The engine's own signature for a Logger, eight parameters and not this project's to shape.
	# gdstyle:ignore=quality/max-parameters
	func _log_error(
		_function: String,
		file: String,
		line: int,
		code: String,
		rationale: String,
		_editor_notify: bool,
		_error_type: int,
		script_backtraces: Array[ScriptBacktrace],
	) -> void:
		var at: int = line if file == path else _line_in(script_backtraces)
		if at < 1 or at > lines.size() or found.size() >= ERRORS_KEPT:
			return
		var said: String = rationale if not rationale.is_empty() else code
		var entry: String = "line %d: %s" % [maxi(lines[at - 1], 1), said]
		if not found.has(entry):
			found.append(entry)

	func _line_in(backtraces: Array[ScriptBacktrace]) -> int:
		for trace: ScriptBacktrace in backtraces:
			for frame: int in trace.get_frame_count():
				if trace.get_frame_file(frame) == path:
					return trace.get_frame_line(frame)
		return 0
