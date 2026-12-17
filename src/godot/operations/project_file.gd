extends RefCounted

const PATH: String = "res://project.godot"


static func save(changed: PackedStringArray) -> Error:
	var before: String = FileAccess.get_file_as_string(PATH)
	var err: Error = ProjectSettings.save()
	if err != OK or before.is_empty():
		return err
	var written: String = FileAccess.get_file_as_string(PATH)
	var kept: String = in_order_of(before, written, changed)
	if kept == written:
		return OK
	var file: FileAccess = FileAccess.open(PATH, FileAccess.WRITE)
	if file == null:
		return FileAccess.get_open_error()
	if not file.store_string(kept):
		return file.get_error()
	file.close()
	return OK


static func in_order_of(before: String, written: String, changed: PackedStringArray) -> String:
	var old: Dictionary = _parsed(before)
	var fresh: Dictionary = _parsed(written)
	var old_sections: Array[Dictionary] = old["sections"]
	var all_fresh: Array[Dictionary] = fresh["sections"]

	var merged: GdhSections = GdhSections.new()
	var tails: Array[String] = _take_written(merged, all_fresh, _texts_of(old_sections), changed)
	var old_names: Array[String] = []
	var old_keys: Dictionary[String, Array] = {}
	for section: Dictionary in old_sections:
		var name: String = section["name"]
		old_names.append(name)
		var keys: Array[String] = []
		for entry: Dictionary in section["entries"]:
			keys.append(str(entry["key"]))
		old_keys[name] = keys
		_keep_unwritten(merged, section, changed)

	var names: Array[String] = _merged(old_names, merged.names)
	while tails.size() < names.size():
		var _inserted: int = tails.insert(maxi(tails.size() - 1, 0), "\n")

	var text: String = fresh["preamble"]
	for at: int in names.size():
		var name: String = names[at]
		var known: Array = old_keys.get(name, [])
		var held: Array[String] = []
		held.assign(known)
		var listed: Array = merged.keys[name]
		var wanted: Array[String] = []
		wanted.assign(listed)
		text += str(merged.by_name[name]["head"])
		for key: String in _merged(held, wanted):
			text += str(merged.entry_of[name][key])
		text += tails[at]
	return text


static func _texts_of(sections: Array[Dictionary]) -> Dictionary[String, Dictionary]:
	var by_section: Dictionary[String, Dictionary] = {}
	for section: Dictionary in sections:
		var texts: Dictionary[String, String] = {}
		for entry: Dictionary in section["entries"]:
			texts[str(entry["key"])] = str(entry["text"])
		by_section[str(section["name"])] = texts
	return by_section


static func _take_written(
	merged: GdhSections,
	written: Array[Dictionary],
	old_text: Dictionary[String, Dictionary],
	changed: PackedStringArray
) -> Array[String]:
	var tails: Array[String] = []
	for section: Dictionary in written:
		var name: String = section["name"]
		var held: Dictionary = old_text.get(name, {})
		var texts: Dictionary[String, String] = {}
		var keys: Array[String] = []
		for entry: Dictionary in section["entries"]:
			var key: String = entry["key"]
			if changed.has(_setting_of(name, key)):
				texts[key] = str(entry["text"])
			elif held.has(key):
				texts[key] = str(held[key])
			else:
				continue
			keys.append(key)
		if keys.is_empty():
			continue
		merged.add(name, section)
		merged.entry_of[name] = texts
		merged.keys[name] = keys
		tails.append(str(section["tail"]))
	return tails


static func _keep_unwritten(
	merged: GdhSections, section: Dictionary, changed: PackedStringArray
) -> void:
	var name: String = section["name"]
	var kept: Array[Dictionary] = []
	for entry: Dictionary in section["entries"]:
		var key: String = entry["key"]
		if (
			not (merged.by_name.has(name) and merged.entry_of[name].has(key))
			and not changed.has(_setting_of(name, key))
		):
			kept.append(entry)
	if kept.is_empty():
		return
	if not merged.by_name.has(name):
		merged.add(name, section)
	for entry: Dictionary in kept:
		merged.entry_of[name][str(entry["key"])] = str(entry["text"])
		merged.keys[name].append(str(entry["key"]))


static func _setting_of(section: String, key: String) -> String:
	var bare: String = key
	if bare.length() >= 2 and bare.begins_with('"') and bare.ends_with('"'):
		bare = bare.substr(1, bare.length() - 2).c_unescape()
	return bare if section.is_empty() else section + "/" + bare


static func sets(setting_path: String) -> bool:
	var parsed: Dictionary = _parsed(FileAccess.get_file_as_string(PATH))
	var sections: Array[Dictionary] = parsed["sections"]
	for section: Dictionary in sections:
		var entries: Array[Dictionary] = section["entries"]
		for entry: Dictionary in entries:
			if _setting_of(str(section["name"]), str(entry["key"])) == setting_path:
				return true
	return false


static func _merged(held: Array[String], wanted: Array[String]) -> Array[String]:
	var order: Array[String] = []
	for name: String in held:
		if name in wanted and not name in order:
			order.append(name)
	var after: int = -1
	for name: String in wanted:
		var placed: int = order.find(name)
		if placed == -1:
			after += 1
			var _inserted: int = order.insert(after, name)
		else:
			after = placed
	return order


static func _parsed(text: String) -> Dictionary:
	var preamble: String = ""
	var sections: Array[Dictionary] = []
	var current: Dictionary = {}
	var body: Array[String] = []
	for line: String in _logical_lines(text):
		var stripped: String = line.strip_edges()
		if stripped.begins_with("[") and stripped.ends_with("]"):
			if not current.is_empty():
				_close(current, body)
				sections.append(current)
			current = { "name": stripped.substr(1, stripped.length() - 2), "head": line }
			body = []
		elif current.is_empty():
			preamble += line
		elif body.is_empty() and stripped.is_empty():
			current["head"] = str(current["head"]) + line
		else:
			body.append(line)
	if not current.is_empty():
		_close(current, body)
		sections.append(current)
	return { "preamble": preamble, "sections": sections }


static func _close(section: Dictionary, body: Array[String]) -> void:
	var tail: String = ""
	while not body.is_empty() and body[body.size() - 1].strip_edges().is_empty():
		tail = body[body.size() - 1] + tail
		body.remove_at(body.size() - 1)
	var entries: Array[Dictionary] = []
	for line: String in body:
		var stripped: String = line.strip_edges()
		if entries.is_empty() or not (stripped.is_empty() or stripped.begins_with(";")):
			entries.append({ "key": _key_of(line), "text": line })
		else:
			var last: Dictionary = entries[entries.size() - 1]
			last["text"] = str(last["text"]) + line
	section["entries"] = entries
	section["tail"] = tail


static func _key_of(line: String) -> String:
	var quoted: bool = false
	for i: int in line.length():
		var c: String = line[i]
		if c == '"' and (i == 0 or line[i - 1] != "\\"):
			quoted = not quoted
		elif c == "=" and not quoted:
			return line.substr(0, i).strip_edges()
	return line.strip_edges()


static func _logical_lines(text: String) -> Array[String]:
	var lines: Array[String] = []
	var start: int = 0
	var depth: int = 0
	var quoted: bool = false
	var escaped: bool = false
	var comment: bool = false
	for i: int in text.length():
		var c: String = text[i]
		if i == start:
			comment = c == ";"
		if comment:
			if c == "\n":
				lines.append(text.substr(start, i + 1 - start))
				start = i + 1
			continue
		if quoted:
			if escaped:
				escaped = false
			elif c == "\\":
				escaped = true
			elif c == '"':
				quoted = false
			continue
		match c:
			'"':
				quoted = true
			"[", "(", "{":
				depth += 1
			"]", ")", "}":
				depth = maxi(depth - 1, 0)
			"\n":
				if depth == 0:
					lines.append(text.substr(start, i + 1 - start))
					start = i + 1
	if start < text.length():
		lines.append(text.substr(start))
	return lines


class GdhSections:
	var by_name: Dictionary[String, Dictionary] = {}
	var names: Array[String] = []
	var entry_of: Dictionary[String, Dictionary] = {}
	var keys: Dictionary[String, Array] = {}

	func add(name: String, section: Dictionary) -> void:
		by_name[name] = section
		names.append(name)
		entry_of[name] = {}
		keys[name] = []
