@tool
extends RefCounted

const GdhDiskPaths = preload("disk_paths.gd")
const GdhEditorFiles = preload("editor_files.gd")
const GdhHeadlessCheck = preload("headless_check.gd")


static func keep(path: String, previous: Variant, carried: Dictionary) -> String:
	if not path.ends_with(".tscn") or not previous is PackedByteArray:
		return ""
	var bytes: PackedByteArray = previous
	var saved: String = FileAccess.get_file_as_string(path)
	var lost: Dictionary = _stale_parameter_lines(
		GdhHeadlessCheck.sections(bytes.get_string_from_utf8()),
		GdhHeadlessCheck.sections(saved),
		carried
	)
	if lost.is_empty():
		return ""
	var file: FileAccess = FileAccess.open(GdhDiskPaths.written_at(path), FileAccess.WRITE)
	if file == null:
		return (
			(
				"%s was saved without the shader parameters its shaders no longer declare, and "
				+ "could not be opened again to put them back: %s"
			)
			% [path, error_string(FileAccess.get_open_error())]
		)
	var _stored: bool = file.store_string(_with_lines_added(saved, lost))
	file.close()
	GdhEditorFiles.refresh(path)
	return ""


static func _stale_parameter_lines(
	before: Dictionary, after: Dictionary, carried: Dictionary
) -> Dictionary:
	var lost: Dictionary = {}
	for key: Variant in before:
		var section: String = str(key)
		var held: Variant = carried.get(section.trim_prefix("sub:"))
		if not held is ShaderMaterial or not section.begins_with("sub:") or not after.has(key):
			continue
		var material: ShaderMaterial = held
		var was_section: Dictionary = before[key]
		var now_section: Dictionary = after[key]
		var filed: Dictionary = GdhHeadlessCheck.entries_of(was_section)
		var saved: Dictionary = GdhHeadlessCheck.entries_of(now_section)
		var lines: Array = []
		var anchor: String = ""
		for name: Variant in filed:
			var property: String = str(name)
			var stale: bool = (
				property.begins_with("shader_parameter/")
				and not saved.has(property)
				and material.get(property) != null
				and not _declares(material, property.trim_prefix("shader_parameter/"))
			)
			if stale:
				lines.append([anchor, "%s = %s" % [property, filed[name]]])
			if stale or saved.has(property):
				anchor = property
		if not lines.is_empty():
			lost[section.trim_prefix("sub:")] = lines
	return lost


static func _declares(material: ShaderMaterial, uniform: String) -> bool:
	if material.shader == null:
		return false
	for entry: Dictionary in material.shader.get_shader_uniform_list():
		if str(entry["name"]) == uniform:
			return true
	return false


static func _with_lines_added(text: String, lost: Dictionary) -> String:
	var lines: PackedStringArray = text.split("\n")
	for id: Variant in lost:
		var head: String = 'id="%s"' % str(id)
		for index: int in lines.size():
			if not (lines[index].begins_with("[sub_resource") and lines[index].contains(head)):
				continue
			var end: int = index + 1
			while end < lines.size() and not lines[end].begins_with("["):
				end += 1
			while lines[end - 1].is_empty():
				end -= 1
			var added: Array = lost[id]
			for pair: Array in added:
				var at: int = _after_entry(lines, index, end, str(pair[0]))
				var _inserted: int = lines.insert(at, str(pair[1]))
				end += 1
			break
	return "\n".join(lines)


static func _after_entry(lines: PackedStringArray, from: int, end: int, name: String) -> int:
	var at: int = from + 1
	while at < end and not lines[at].begins_with(name + " = "):
		at += 1
	if name.is_empty() or at >= end:
		return end
	at += 1
	while at < end and not lines[at].is_empty() and not lines[at].contains(" = "):
		at += 1
	return at
