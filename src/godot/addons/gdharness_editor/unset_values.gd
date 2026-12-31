@tool
extends RefCounted

const GdhDeclared = preload("declared_values.gd")
const GdhHeadlessCheck = preload("headless_check.gd")
const GdhPropertyPaths = preload("property_paths.gd")
const GdhPropertyValues = preload("property_values.gd")


static func asked(args: Dictionary) -> Array[String]:
	var paths: Array[String] = []
	var given: Variant = args.get("unset")
	if given is Array:
		var listed: Array = given
		for path: Variant in listed:
			if not paths.has(str(path)):
				paths.append(str(path))
	return paths


static func place_of(target: Object, path: String, given: Dictionary) -> Array:
	if given.has(path):
		return [null, "%s is in both properties and unset." % path]
	if ":" in path:
		var whole: String = path.get_slice(":", 0)
		return [
			null,
			(
				"%s is a component of %s, which the file holds in one line, so it is unset whole: "
				+ "unset %s."
			)
			% [path, whole, whole],
		]
	var home: String = GdhPropertyPaths.home_of(target)
	var place: Array = GdhPropertyPaths.holder_of(target, path, home)
	var holder: Object = place[0]
	var name: String = place[1]
	if name.begins_with("metadata/"):
		return [null, 'A metadata entry is taken off with properties {"%s": null}.' % path]
	if not GdhPropertyPaths.declared_on(holder, name).is_empty():
		return [holder, name]
	var elsewhere: String = GdhPropertyPaths.held_elsewhere(holder, name, home)
	if not elsewhere.is_empty():
		return [null, elsewhere]
	if holder is ShaderMaterial and name.begins_with("shader_parameter/"):
		if holder.get(name) != null:
			return [holder, name]
		return [null, GdhDeclared.no_uniform(holder as ShaderMaterial, name)]
	return [null, GdhPropertyValues.no_property(holder, name)]


static func resource_default(resource: Object, name: String) -> Variant:
	if resource is ShaderMaterial and name.begins_with("shader_parameter/"):
		return null
	return GdhHeadlessCheck.default_of(resource, name)


static func take_back(holder: Object, name: String, value: Variant) -> void:
	var parts: PackedStringArray = name.split("/")
	if holder is Theme and parts.size() == 2 and parts[1] == "base_type":
		(holder as Theme).clear_type_variation(parts[0])
		return
	# Setting null removes a library too, and logs an engine error doing it.
	if holder is AnimationMixer and name.begins_with("libraries/") and value == null:
		(holder as AnimationMixer).remove_animation_library(name.trim_prefix("libraries/"))
		return
	holder.set(name, value)


static func lines_for(text: String, resource: Resource, main: Resource) -> Dictionary:
	var key: String = "resource" if resource == main else "sub:" + resource.resource_scene_unique_id
	var section: Dictionary = GdhHeadlessCheck.sections(text).get(key, {})
	return GdhHeadlessCheck.entries_of(section)


static func resource_stores(
	file_path: String, resource: Resource, main: Resource, name: String
) -> bool:
	if not (file_path.ends_with(".tscn") or file_path.ends_with(".tres")):
		return not GdhHeadlessCheck.at_default(resource, name)
	var text: String = FileAccess.get_file_as_string(file_path)
	return lines_for(text, resource, main).has(name)


static func resource_lines(file_path: String, resource: Resource, main: Resource) -> Array:
	if not (file_path.ends_with(".tscn") or file_path.ends_with(".tres")):
		return []
	var names: Array = lines_for(FileAccess.get_file_as_string(file_path), resource, main).keys()
	names.sort()
	return names


static func not_stored(path: String, name: String, file_path: String, stored: Array) -> String:
	var said: String = "%s holds no line for %s, so there is nothing to unset." % [file_path, path]
	var prefix: String = path.left(path.length() - name.length())
	var kept: Array = stored.filter(func(held: Variant) -> bool: return str(held) != "script")
	if kept.is_empty():
		return said + " It sets nothing there."
	var named: Array = kept.map(func(held: Variant) -> String: return prefix + str(held))
	return said + " It sets %s." % ", ".join(named)
