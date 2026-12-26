extends RefCounted

const GdhPatterns = preload("patterns.gd")
const GdhRead = preload("reading.gd")


static func parse_signal(line: String, line_num: int) -> Dictionary:
	var signal_text: String = line.substr(7).strip_edges()
	var signal_name: String = ""
	var params: Array[Dictionary] = []

	if "(" in signal_text:
		var paren_start: int = signal_text.find("(")
		signal_name = signal_text.substr(0, paren_start).strip_edges()
		var paren_end: int = _closing_paren(signal_text, paren_start)
		if paren_end > paren_start:
			for p: String in _arguments_in(
				signal_text.substr(paren_start + 1, paren_end - paren_start - 1)
			):
				params.append(_parse_param(p))
	else:
		signal_name = signal_text

	return { "name": signal_name, "params": params, "line": line_num }


static func parse_constant(line: String, line_num: int) -> Dictionary:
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


static func parse_enum(line: String, line_num: int) -> Dictionary:
	var enum_text: String = line.substr(5).strip_edges()
	var enum_name: String = ""
	var values: Array[String] = []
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


static func parse_variable(line: String, line_num: int) -> Dictionary:
	var is_export: bool = false
	var is_onready: bool = false
	var export_hint: String = ""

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


static func parse_function(line: String, line_num: int, annotated: String = "") -> Dictionary:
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
			return_type = up_to(after_paren.substr(2), ":").strip_edges()

	return {
		"name": name,
		"params": params,
		"return_type": return_type,
		"is_virtual": false,
		"is_static": is_static,
		"is_abstract": "abstract" in GdhPatterns.annotations_on(annotated),
		"line": line_num,
	}


static func _arguments_in(text: String) -> Array[String]:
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


static func up_to(text: String, needle: String) -> String:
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


static func _closing_paren(text: String, from: int) -> int:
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


static func _parse_param(param_text: String) -> Dictionary:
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

	var is_rest: bool = name.begins_with("...")
	if is_rest:
		name = name.substr(3).strip_edges()

	var stated_default: Variant = null
	if "=" in param_text:
		stated_default = default_value
	return { "name": name, "type": type_hint, "default": stated_default, "is_rest": is_rest }
