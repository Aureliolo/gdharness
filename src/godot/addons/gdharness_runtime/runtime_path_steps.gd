extends RefCounted

const GdhRead = preload("reading.gd")


static func key_written(named: String) -> String:
	if named.length() < 2 or not named.begins_with('"') or not named.ends_with('"'):
		return named
	var parsed: Variant = GdhRead.json_or_null(named)
	if not parsed is String:
		return named
	var text: String = parsed
	return text


static func step_naming(key: Variant) -> String:
	var text: String = str(key)
	if not (key is String or key is StringName):
		return text
	if text.is_empty():
		return JSON.stringify(text)
	for character: String in [":", "(", ")", '"']:
		if text.contains(character):
			return JSON.stringify(text)
	return text


static func steps_of(reaching: String) -> PackedStringArray:
	var steps: PackedStringArray = []
	var step: String = ""
	var depth: int = 0
	var quoted: bool = false
	var escaped: bool = false
	for character: String in reaching:
		if quoted:
			if escaped:
				escaped = false
			elif character == "\\":
				escaped = true
			elif character == '"':
				quoted = false
		elif character == '"':
			quoted = true
		elif character == "(":
			depth += 1
		elif character == ")":
			depth = maxi(depth - 1, 0)
		elif character == ":" and depth == 0:
			var _kept: bool = steps.push_back(step)
			step = ""
			continue
		step += character
	var _last: bool = steps.push_back(step)
	return steps


static func method_of(named: String) -> String:
	if not named.ends_with(")"):
		return ""
	var opened: int = named.find("(")
	if opened < 1:
		return ""
	var method: String = named.substr(0, opened)
	return method if method.is_valid_ascii_identifier() else ""


static func arguments_of(named: String) -> Dictionary:
	var inside: String = (
		named.substr(named.find("(") + 1, named.length() - named.find("(") - 2).strip_edges()
	)
	if inside.is_empty():
		return { "args": [] }
	var parsed: Variant = GdhRead.json_or_null("[%s]" % inside)
	if not parsed is Array:
		return { "message": _not_literals(named) }
	var args: Array = []
	for given: Variant in parsed:
		if given is float:
			var number: float = given
			if number == floorf(number) and absf(number) < 9.0e15:
				args.append(int(number))
			else:
				args.append(number)
		elif given == null or given is String or given is bool:
			args.append(given)
		else:
			return { "message": _not_literals(named) }
	return { "args": args }


static func _not_literals(named: String) -> String:
	return (
		(
			"%s: a path gives a call literal arguments only, words in double quotes, numbers, "
			+ "true, false or null. runtime_invoke call takes arguments of any type, such as "
			+ 'a Vector2i as {"x": 0, "y": 1}'
		)
		% named
	)
