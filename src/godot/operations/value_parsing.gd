@tool
extends RefCounted

const GdhDeclared = preload("declared_values.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhRead = preload("reading.gd")
const GdhDeserialisation = preload("deserialisation.gd")
const GdhSerialisation = preload("serialisation.gd")
const GdhShapes = preload("value_shapes.gd")
const PACKED_ELEMENTS: Dictionary = GdhShapes.PACKED_ELEMENTS

var _values: GdhSerialisation = GdhSerialisation.new()
var deserialiser: GdhDeserialisation = GdhDeserialisation.new()
var _refused: String = ""


func parse(value: Variant, expected_type: int = TYPE_NIL, elements: Array = []) -> Variant:
	if value is Dictionary:
		var fields: Dictionary = value
		if str(fields.get("_type", "")) == "Dictionary":
			if GdhDeserialisation.pairs(fields.get("entries")):
				var built: Dictionary = deserialiser.deserialize_value(fields)
				return _parse_entries(built, elements)
			_refused = (
				'The value given is tagged {"_type": "Dictionary"} with no "entries" list of '
				+ '[key, value] pairs, which that form carries its entries in: {"_type": '
				+ '"Dictionary", "entries": [["sword", 1]]}. A map keyed by text may be given as '
				+ 'a plain object instead, {"sword": 1}.'
			)
			return null
		var tagged: Array = _parse_tagged_dictionary(fields)
		if tagged[0]:
			return tagged[1]
		return _parse_shaped_dictionary(fields, expected_type, elements)
	if value is Array:
		var items: Array = value
		return _parse_array(items, expected_type, elements)
	return deserialiser.fitted(value, expected_type)


func shown(value: Variant) -> String:
	if value is float:
		var number: float = value
		if (is_finite(number)
				and number == floorf(number)
				and absf(number) < 9_007_199_254_740_992.0):
			return str(int(number))
	return JSON.stringify(_values.serialize_value(value), "", false)


func colour_from(raw: Variant, named: String) -> Array:
	_refused = ""
	var value: Variant = parse(raw, TYPE_COLOR)
	if not _refused.is_empty():
		return [false, _refused]
	if value is Color:
		return [true, value]
	return [
		false,
		(
			(
				'%s is {"r": .., "g": .., "b": .., "a": ..} from 0 to 1, a optional, or an html '
				+ 'code such as "#ff8000" or "#ff800080". %s is neither.'
			)
			% [named, JSON.stringify(raw)]
		),
	]


func _resource_at(path: String, property: String) -> Array:
	if not (path.begins_with("res://") or path.begins_with("uid://")):
		return [false, "%s takes a res:// or uid:// path, not %s" % [property, path]]
	if path.split("/").has(".."):
		return [false, "%s leaves the project: %s" % [property, path]]
	if path.contains("::"):
		return [
			false,
			(
				(
					"%s is a resource built into %s, and only that file can refer to it. Build a "
					+ 'new one for %s with "_type" set to its class and its properties beside it.'
				)
				% [path, path.get_slice("::", 0), property]
			),
		]
	var sidecar: ConfigFile = ConfigFile.new()
	if path.begins_with("res://") and sidecar.load(path + ".import") == OK:
		var importer: String = str(sidecar.get_value("remap", "importer", ""))
		if importer in ["keep", "skip"]:
			return [
				false,
				(
					(
						"%s is imported with importer %s, which makes no resource of it for %s. "
						+ "Set importer in %s.import to the one wanted, such as texture for an "
						+ "image, then project_import reimport with resourcePath %s imports it."
					)
					% [path, importer, property, path, path]
				),
			]
	if path.get_extension() == "cs" and not ClassDB.class_exists(&"CSharpScript"):
		return [
			false,
			(
				(
					"%s is a C# script and this Godot has no C# support, so it cannot be given to "
					+ "%s. Point GODOT_PATH at Godot's .NET build, from "
					+ "https://godotengine.org/download."
				)
				% [path, property]
			),
		]
	if not ResourceLoader.exists(path):
		if path.begins_with("res://") and FileAccess.file_exists(path):
			return [
				false,
				(
					(
						"%s is there, but it has never been imported, so the engine has no "
						+ "resource to load from it for %s. project_import reimport with "
						+ "resourcePath %s imports it."
					)
					% [path, property, path]
				),
			]
		if path.begins_with("uid://"):
			return [false, "No resource at %s for %s" % [path, property]]
		return [
			false,
			GdhFileWalk.new().with_nearest_files(
				"No resource at %s for %s" % [path, property], path
			),
		]
	var loaded: Resource = load(path)
	var script: Script = loaded as Script
	if script != null and script.is_abstract():
		return [false, "%s is abstract, so it cannot be given to %s." % [path, property]]
	if (
		script != null
		and not script.can_instantiate()
		and (not Engine.is_editor_hint() or script.is_tool())
	):
		if path.to_lower().ends_with(".cs"):
			return [
				false,
				(
					(
						"%s has no built C# class the engine loaded, so it cannot be given to %s: "
						+ "the project was never built, does not build, or has no class named as "
						+ "the file is. script_diagnostics on it runs dotnet build."
					)
					% [path, property]
				),
			]
		return [
			false,
			(
				(
					"%s does not compile, or a script it uses does not, so it cannot be given to "
					+ "%s. script_diagnostics names its errors."
				)
				% [path, property]
			),
		]
	if loaded == null:
		return [
			false,
			(
				(
					"%s does not load, so it cannot be given to %s. "
					+ "engine_messages holds the engine's reason."
				)
				% [path, property]
			),
		]
	return [true, loaded]


func _parse_tagged_dictionary(value: Dictionary) -> Array:
	var type_tag: String = str(value.get("_type", ""))
	if type_tag == "Resource":
		return _parse_resource_tag(value)

	var rebuilt: Variant = deserialiser.deserialize_value(value)
	if not rebuilt is Dictionary:
		return [true, rebuilt]

	return _parse_new_resource(type_tag, value)


func _parse_resource_tag(value: Dictionary) -> Array:
	var resource_path: String = str(value.get("path", ""))
	if not resource_path.is_empty():
		var found: Array = _resource_at(resource_path, "the value")
		if not found[0]:
			_refused = str(found[1])
			return [true, null]
		return [true, found[1]]
	if value.has("class"):
		_refused = (
			(
				"The %s given has no path: a read names a resource built into a scene by its class "
				+ "alone where it recurs inside itself, and nothing elsewhere can refer to it. "
				+ 'Build a new one with "_type" set to its class and its properties beside it.'
			)
			% str(value["class"])
		)
		return [true, null]
	if value.size() > 1:
		return _parse_new_resource("Resource", value)
	return [true, null]


func _parse_new_resource(_type_tag: String, _value: Dictionary) -> Array:
	return [false, null]


func _parse_shaped_dictionary(value: Dictionary, expected_type: int, elements: Array) -> Variant:
	if expected_type == TYPE_NIL or expected_type == TYPE_DICTIONARY:
		return _parse_entries(value, elements)
	var tag: String = type_string(expected_type)
	if GdhShapes.REQUIRED.has(tag) and GdhDeserialisation.untagged_reads_as(value, expected_type):
		var tagged: Dictionary = value.duplicate()
		tagged["_type"] = tag
		var built: Variant = deserialiser.deserialize_value(tagged)
		if typeof(built) == expected_type:
			return built
	return value


func _parse_entries(value: Dictionary, elements: Array) -> Dictionary:
	var key_type: int = TYPE_NIL
	var value_type: int = TYPE_NIL
	if elements.size() == 2:
		key_type = GdhRead.as_int(elements[0], TYPE_NIL)
		value_type = GdhRead.as_int(elements[1], TYPE_NIL)
	var entries: Dictionary = {}
	for key: Variant in value:
		entries[deserialiser.fitted(key, key_type)] = _parse_member(value[key], value_type)
	return _typed_dictionary(entries, key_type, value_type)


func _parse_member(item: Variant, type: int) -> Variant:
	if type == TYPE_NIL and item is float:
		return deserialiser.untyped_member(item)
	return parse(item, type)


func _typed_dictionary(entries: Dictionary, key_type: int, value_type: int) -> Dictionary:
	if key_type == TYPE_NIL and value_type == TYPE_NIL:
		return entries
	if key_type == TYPE_OBJECT or value_type == TYPE_OBJECT:
		return entries
	for key: Variant in entries:
		if key_type != TYPE_NIL and typeof(key) != key_type:
			return entries
		if not GdhDeserialisation.acceptable(entries[key], value_type):
			return entries
	var fitted: Dictionary = {}
	for key: Variant in entries:
		fitted[key] = (
			type_convert(entries[key], value_type) if value_type != TYPE_NIL else entries[key]
		)
	return Dictionary(fitted, key_type, &"", null, value_type, &"", null)


func _parse_array(value: Array, expected_type: int, elements: Array) -> Variant:
	if PACKED_ELEMENTS.has(expected_type):
		var element: int = GdhRead.as_int(PACKED_ELEMENTS[expected_type], TYPE_NIL)
		return value.map(func(item: Variant) -> Variant: return parse(item, element))

	if GdhShapes.NUMBER_FIELDS.has(type_string(expected_type)) and not GdhShapes.all_numbers(value):
		return value
	var placed: Variant = _placed_by_position(value, expected_type)
	if placed != null:
		return placed
	var element_type: int = TYPE_NIL
	if expected_type == TYPE_ARRAY and not elements.is_empty():
		element_type = GdhRead.as_int(elements[0], TYPE_NIL)
	var items: Array = value.map(
		func(item: Variant) -> Variant: return _parse_member(item, element_type)
	)
	return _fitted_items(items, element_type)


func _placed_by_position(value: Array, expected_type: int) -> Variant:
	match expected_type:
		TYPE_VECTOR2:
			if value.size() == 2:
				return Vector2(GdhRead.as_float(value[0]), GdhRead.as_float(value[1]))
		TYPE_VECTOR2I:
			if value.size() == 2:
				return Vector2i(GdhRead.as_int(value[0]), GdhRead.as_int(value[1]))
		TYPE_VECTOR3:
			if value.size() == 3:
				return Vector3(
					GdhRead.as_float(value[0]),
					GdhRead.as_float(value[1]),
					GdhRead.as_float(value[2])
				)
		TYPE_VECTOR3I:
			if value.size() == 3:
				return Vector3i(
					GdhRead.as_int(value[0]), GdhRead.as_int(value[1]), GdhRead.as_int(value[2])
				)
		TYPE_VECTOR4:
			if value.size() == 4:
				return Vector4(
					GdhRead.as_float(value[0]),
					GdhRead.as_float(value[1]),
					GdhRead.as_float(value[2]),
					GdhRead.as_float(value[3])
				)
		TYPE_COLOR:
			if value.size() == 3 or value.size() == 4:
				return Color(
					GdhRead.as_float(value[0]),
					GdhRead.as_float(value[1]),
					GdhRead.as_float(value[2]),
					GdhRead.as_float(value[3]) if value.size() == 4 else 1.0
				)

	return null


func _fitted_items(items: Array, element_type: int) -> Variant:
	if element_type == TYPE_NIL or element_type == TYPE_OBJECT:
		return items
	if not items.all(
		func(item: Variant) -> bool: return GdhDeserialisation.acceptable(item, element_type)
	):
		return items
	var inner: int = GdhRead.as_int(PACKED_ELEMENTS.get(element_type, TYPE_NIL), TYPE_NIL)
	if inner != TYPE_NIL:
		for item: Variant in items:
			var points: Array = item if item is Array else []
			if not points.all(
				func(point: Variant) -> bool: return GdhDeserialisation.acceptable(point, inner)
			):
				return items
	var fitted: Array = items.map(
		func(item: Variant) -> Variant: return type_convert(item, element_type)
	)
	return Array(fitted, element_type, &"", null)
