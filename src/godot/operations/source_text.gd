extends RefCounted

const GdhPatterns = preload("patterns.gd")
const SHADER_KINDS: Array[String] = ["gdshader", "gdshaderinc"]
const STRING_LITERAL: String = "\"((?:[^\"\\\\]|\\\\.)*)\"|'((?:[^'\\\\]|\\\\.)*)'"


static func code_by_line(content: String) -> Array[String]:
	var lines: Array[String] = []
	var in_string: bool = false
	for line: String in content.split("\n"):
		if in_string:
			if GdhPatterns.triple_quotes(line) % 2 == 1:
				in_string = false
			lines.append("")
			continue
		var code: String = GdhPatterns.without_comment(line)
		if GdhPatterns.triple_quotes(code) % 2 == 1:
			in_string = true
			var opened: int = code.find('"""')
			var apostrophes: int = code.find("'''")
			if opened < 0 or (apostrophes >= 0 and apostrophes < opened):
				opened = apostrophes
			code = code.substr(0, opened)
		lines.append(code)
	return lines


static func code_lines(content: String) -> String:
	return "\n".join(code_by_line(content))


static func code_of(line: String) -> String:
	var bare: String = GdhPatterns.compiled(STRING_LITERAL).sub(line, '""', true)
	var mark: int = bare.find("#")
	return bare if mark == -1 else bare.substr(0, mark)


static func comment_of(line: String) -> String:
	var bare: String = GdhPatterns.compiled(STRING_LITERAL).sub(line, '""', true)
	var mark: int = bare.find("#")
	return "" if mark == -1 else bare.substr(mark)


static func string_literals(line: String) -> Array[String]:
	var literals: Array[String] = []
	for m: RegExMatch in GdhPatterns.compiled(STRING_LITERAL).search_all(line):
		literals.append(m.get_string(1) if not m.get_string(1).is_empty() else m.get_string(2))
	return literals


static func shader_code(content: String) -> String:
	var kept: Array[String] = []
	var length: int = content.length()
	var copied: int = 0
	var at: int = 0
	while at < length:
		var pair: String = content.substr(at, 2)
		if content[at] == '"':
			var close: int = content.find('"', at + 1)
			var line_end: int = content.find("\n", at + 1)
			var ends: int = close + 1 if close != -1 else length
			at = line_end if line_end != -1 and line_end < ends else ends
		elif pair == "//" or pair == "/*":
			kept.append(content.substr(copied, at - copied))
			var block: bool = pair == "/*"
			var close: int = content.find("*/" if block else "\n", at + 2)
			var resumes: int = length if close == -1 else (close + 2 if block else close)
			if block:
				kept.append("\n".repeat(content.substr(at, resumes - at).count("\n")))
			at = resumes
			copied = at
		else:
			at += 1
	kept.append(content.substr(copied))
	return "".join(PackedStringArray(kept))


static func classes_used_in(content: String, classes: Dictionary) -> Array[String]:
	var used: Array[String] = []
	if classes.is_empty():
		return used
	var word: RegEx = GdhPatterns.compiled("[A-Za-z_][A-Za-z0-9_]*")
	for line: String in content.split("\n"):
		for m: RegExMatch in word.search_all(code_of(line)):
			var name: String = m.get_string()
			if classes.has(name) and not name in used:
				used.append(name)
	return used


static func placed_kind(line: String, file_path: String) -> String:
	match file_path.get_file():
		"project.godot":
			return "setting"
		"plugin.cfg":
			return "plugin"
		"export_presets.cfg":
			return "export_preset"
	if file_path.ends_with(".import"):
		return "import"
	var trimmed: String = GdhPatterns.without_annotations(line)
	if trimmed.begins_with("extends "):
		return "extends"
	if trimmed.begins_with("[ext_resource"):
		return "ext_resource"
	if trimmed.begins_with("#include"):
		return "include"
	return ""
