extends RefCounted
## Project settings read the same way headless and from the open editor, so the two cannot
## disagree.

const GdhRead = preload("reading.gd")
const GdhSerialisation = preload("serialisation.gd")


## One setting: whether the engine knows it, its value, whether that is its default, and feature
## overrides.
static func one(setting_path: String, values: GdhSerialisation) -> Dictionary:
	var result: Dictionary = {
		"setting_path": setting_path, "exists": ProjectSettings.has_setting(setting_path),
	}

	if result["exists"]:
		var value: Variant = ProjectSettings.get_setting(setting_path)
		var laid: Dictionary = laid_over(setting_path, override_files())
		if not laid.is_empty():
			if not Engine.is_editor_hint():
				value = laid["project"]
			result["overridden_in"] = {
				"file": laid["file"], "value": values.serialize_value(laid["value"]),
			}
		result["value"] = values.serialize_value(value)
		# A registered setting exists whether or not the project sets it. At its default
		# project.godot has no line for it, since the engine drops such a key on save.
		var default_value: Variant = ProjectSettings.property_get_revert(setting_path)
		if default_value != null:
			result["at_default"] = value == default_value
			# Otherwise only an unset says the default, and an unset changes the file.
			if value != default_value:
				result["default_value"] = values.serialize_value(default_value)
	else:
		result["value"] = null
		result["message"] = "Setting does not exist"

	# An override exists only while project.godot sets it, else the build reads the base setting
	# instead.
	var base: String = override_base(setting_path)
	if not base.is_empty():
		result["override_of"] = base
		if not result["exists"] and ProjectSettings.has_setting(base):
			result["holds"] = values.serialize_value(ProjectSettings.get_setting(base))
			result["message"] = overridden_by_none(setting_path, values)

	# `name.windows` replaces the plain value on Windows and `name.editor` in the editor.
	var overrides: Dictionary = overrides_of(setting_path, values)
	if not overrides.is_empty():
		result["overrides"] = overrides

	return result


## Every setting starting with [param prefix], with its registered type, which a name hides: a
## level in a family can be a bool, and 2 is as true as true.
static func under(prefix: String, values: GdhSerialisation) -> Dictionary:
	var found: Array[Dictionary] = []
	var overrides: Array[Dictionary] = override_files()
	for property: Dictionary in ProjectSettings.get_property_list():
		var name: String = str(property.get("name", ""))
		if not name.begins_with(prefix):
			continue
		var kind: int = GdhRead.as_int(property.get("type", TYPE_NIL), TYPE_NIL)
		var value: Variant = ProjectSettings.get_setting(name)
		var laid: Dictionary = laid_over(name, overrides)
		if not laid.is_empty() and not Engine.is_editor_hint():
			value = laid["project"]
		var described: Dictionary = {
			"setting": name,
			"type": type_named(kind, value),
			"value": values.serialize_value(value),
		}
		if not laid.is_empty():
			described["overridden_in"] = {
				"file": laid["file"], "value": values.serialize_value(laid["value"]),
			}
		# As a single get says it, so a family read tells project values from engine defaults
		# ("input/" is ninety).
		var default_value: Variant = ProjectSettings.property_get_revert(name)
		if default_value != null:
			described["at_default"] = value == default_value
			if value != default_value:
				described["default_value"] = values.serialize_value(default_value)
		var base: String = override_base(name)
		if not base.is_empty():
			described["override_of"] = base
		# The engine's order: its own settings as registered, then the project's as project.godot
		# lists them.
		found.append(described)

	return { "prefix": prefix, "count": found.size(), "settings": found }


## The files a run lays over project.godot, in the engine's order, as {"file", "config"}:
## res://override.cfg, then the file application/config/project_settings_override names. The
## editor lays neither, so headless answers differ from the editor's.
static func override_files() -> Array[Dictionary]:
	var files: Array[Dictionary] = []
	var named: String = str(
		ProjectSettings.get_setting("application/config/project_settings_override", "")
	)
	for file: String in ["res://override.cfg", named]:
		var config: ConfigFile = ConfigFile.new()
		if not file.is_empty() and config.load(file) == OK:
			files.append({ "file": file, "config": config })
	return files


## What the last of [param overrides] sets [param setting_path] to, as {"file", "value",
## "project"}, project being project.godot's value or the default when it has no line. Empty when
## none sets it.
static func laid_over(setting_path: String, overrides: Array[Dictionary]) -> Dictionary:
	var at: int = setting_path.find("/")
	if at <= 0:
		return {}
	var section: String = setting_path.left(at)
	var key: String = setting_path.substr(at + 1)
	for index: int in range(overrides.size() - 1, -1, -1):
		var config: ConfigFile = overrides[index]["config"]
		if not config.has_section_key(section, key):
			continue
		var project: ConfigFile = ConfigFile.new()
		var held: Variant = ProjectSettings.property_get_revert(setting_path)
		if project.load("res://project.godot") == OK and project.has_section_key(section, key):
			held = project.get_value(section, key)
		return {
			"file": overrides[index]["file"],
			"value": config.get_value(section, key),
			"project": held,
		}
	return {}


## The type [param kind] names, with the element types of a typed array or dictionary as
## project.godot writes it.
static func type_named(kind: int, value: Variant) -> String:
	if kind == TYPE_ARRAY and value is Array:
		var list: Array = value
		if list.is_typed():
			var element: String = _held(
				list.get_typed_builtin(), list.get_typed_class_name(), list.get_typed_script()
			)
			return "Array[%s]" % element
	elif kind == TYPE_DICTIONARY and value is Dictionary:
		var table: Dictionary = value
		if table.is_typed():
			var key: String = _held(
				table.get_typed_key_builtin(),
				table.get_typed_key_class_name(),
				table.get_typed_key_script()
			)
			var held: String = _held(
				table.get_typed_value_builtin(),
				table.get_typed_value_class_name(),
				table.get_typed_value_script()
			)
			return "Dictionary[%s, %s]" % [key, held]
	return type_string(kind)


static func _held(builtin: int, named: StringName, script: Variant) -> String:
	if builtin == TYPE_NIL:
		return "Variant"
	if builtin != TYPE_OBJECT:
		return type_string(builtin)
	if script is Script:
		var declared: Script = script
		if not declared.get_global_name().is_empty():
			return declared.get_global_name()
	return str(named)


## The setting [param setting_path] overrides for one feature, as `max_fps.mobile` does `max_fps`,
## or "".
static func override_base(setting_path: String) -> String:
	var dot: int = setting_path.find(".", setting_path.rfind("/") + 1)
	return "" if dot == -1 else setting_path.substr(0, dot)


static func overrides_of(setting_path: String, values: GdhSerialisation) -> Dictionary:
	var overrides: Dictionary = {}
	for info: Dictionary in ProjectSettings.get_property_list():
		var name: String = str(info.get("name", ""))
		if name.begins_with(setting_path + "."):
			overrides[name.substr(setting_path.length() + 1)] = values.serialize_value(
				ProjectSettings.get_setting(name)
			)
	return overrides


## What a build with the feature of [param setting_path], which project.godot does not override,
## reads instead.
static func overridden_by_none(setting_path: String, values: GdhSerialisation) -> String:
	var base: String = override_base(setting_path)
	var feature: String = setting_path.substr(base.length() + 1)
	var said: String = (
		(
			"project.godot sets no %s override of %s, so a build with the %s feature reads %s, "
			+ "the value under holds"
		)
		% [feature, base, feature, base]
	)
	var others: Array[String] = []
	for name: String in overrides_of(base, values).keys():
		if name != feature:
			others.append(name)
	if others.is_empty():
		return said + "."
	others.sort()
	return said + (", unless it also has a feature with an override: %s." % ", ".join(others))
