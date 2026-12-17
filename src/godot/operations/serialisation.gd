extends RefCounted

const GdhRead = preload("reading.gd")
const GdhShapes = preload("value_shapes.gd")
const NUMBERS: Array[int] = [TYPE_BOOL, TYPE_INT, TYPE_FLOAT]
const TEXTS: Array[int] = [TYPE_STRING, TYPE_STRING_NAME, TYPE_NODE_PATH]
const EXACT: int = 9_007_199_254_740_992
const LIST_TYPES: Array[int] = [
	TYPE_PACKED_INT32_ARRAY,
	TYPE_PACKED_INT64_ARRAY,
	TYPE_PACKED_FLOAT32_ARRAY,
	TYPE_PACKED_FLOAT64_ARRAY,
	TYPE_PACKED_STRING_ARRAY,
	TYPE_PACKED_VECTOR2_ARRAY,
	TYPE_PACKED_VECTOR3_ARRAY,
	TYPE_PACKED_VECTOR4_ARRAY,
	TYPE_PACKED_COLOR_ARRAY,
]
# Method names, not Callables: Callables bound to this object form a cycle,
# so the script is reported in use at exit.
const SERIALISERS: Dictionary = {
	TYPE_NIL: "_serialize_nil",
	TYPE_INT: "_serialize_int",
	TYPE_PACKED_INT64_ARRAY: "_serialize_ints",
	TYPE_FLOAT: "_serialize_float",
	TYPE_PACKED_FLOAT32_ARRAY: "_serialize_floats",
	TYPE_PACKED_FLOAT64_ARRAY: "_serialize_floats",
	TYPE_VECTOR2: "_serialize_vector2",
	TYPE_VECTOR2I: "_serialize_vector2i",
	TYPE_VECTOR3: "_serialize_vector3",
	TYPE_VECTOR3I: "_serialize_vector3i",
	TYPE_VECTOR4: "_serialize_vector4",
	TYPE_VECTOR4I: "_serialize_vector4i",
	TYPE_RECT2: "_serialize_rect2",
	TYPE_RECT2I: "_serialize_rect2i",
	TYPE_PLANE: "_serialize_plane",
	TYPE_QUATERNION: "_serialize_quaternion",
	TYPE_AABB: "_serialize_aabb",
	TYPE_BASIS: "_serialize_basis",
	TYPE_TRANSFORM2D: "_serialize_transform2d",
	TYPE_TRANSFORM3D: "_serialize_transform3d",
	TYPE_PROJECTION: "_serialize_projection",
	TYPE_COLOR: "_serialize_color",
	TYPE_NODE_PATH: "_serialize_node_path",
	TYPE_RID: "_serialize_rid",
	TYPE_OBJECT: "_serialize_object",
	TYPE_CALLABLE: "_serialize_callable",
	TYPE_SIGNAL: "_serialize_signal",
	TYPE_DICTIONARY: "_serialize_dictionary",
	TYPE_ARRAY: "_serialize_array",
	TYPE_PACKED_BYTE_ARRAY: "_serialize_bytes",
	TYPE_PACKED_VECTOR2_ARRAY: "_serialize_vector2s",
	TYPE_PACKED_VECTOR3_ARRAY: "_serialize_vector3s",
	TYPE_PACKED_VECTOR4_ARRAY: "_serialize_vector4s",
	TYPE_PACKED_COLOR_ARRAY: "_serialize_colors",
}
const BUILDERS: Dictionary = {
	"Vector2": "_build_vector2",
	"Vector2i": "_build_vector2i",
	"Vector3": "_build_vector3",
	"Vector3i": "_build_vector3i",
	"Vector4": "_build_vector4",
	"Vector4i": "_build_vector4i",
	"Rect2": "_build_rect2",
	"Rect2i": "_build_rect2i",
	"Plane": "_build_plane",
	"Quaternion": "_build_quaternion",
	"AABB": "_build_aabb",
	"Basis": "_build_basis",
	"Transform2D": "_build_transform2d",
	"Transform3D": "_build_transform3d",
	"Projection": "_build_projection",
	"Color": "_build_color",
	"NodePath": "_build_node_path",
	"PackedByteArray": "_build_bytes",
	"float": "_build_float",
	"int": "_build_int",
	"RID": "_build_rid",
	"Dictionary": "_build_dictionary",
}

var _describing: Array[Resource] = []
var with_defaults: bool = false


func serialize_value(value: Variant) -> Variant:
	if typeof(value) == TYPE_OBJECT and not is_instance_valid(value):
		return null
	var serialiser: String = SERIALISERS.get(typeof(value), "")
	if serialiser.is_empty():
		return value
	var carried: Variant = call(serialiser, value)
	var type: int = typeof(value)
	return (
		carried
		if type in [TYPE_ARRAY, TYPE_DICTIONARY]
		else _finite(carried, GdhRead.holds_singles(type))
	)


func _finite(carried: Variant, single: bool = false) -> Variant:
	if carried is float:
		var number: float = carried
		return _serialize_float(GdhRead.single(number) if single else number)
	if carried is Dictionary:
		var fields: Dictionary = carried
		var tagged: Dictionary = {}
		for key: Variant in fields:
			tagged[key] = _finite(fields[key], single)
		return tagged
	if carried is Array:
		var items: Array = carried
		var tagged_items: Array = []
		for item: Variant in items:
			tagged_items.append(_finite(item, single))
		return tagged_items
	return carried


func _serialize_float(value: float) -> Variant:
	if is_finite(value):
		return value
	return {
		"_type": "float",
		"value": "nan" if is_nan(value) else ("inf" if value > 0 else "-inf"),
	}


func _serialize_floats(value: Variant) -> Variant:
	var numbers: Array = []
	if value is PackedFloat32Array:
		var single: PackedFloat32Array = value
		numbers = Array(single)
	else:
		var double: PackedFloat64Array = value
		numbers = Array(double)
	for number: float in numbers:
		if not is_finite(number):
			var items: Array = []
			for each: float in numbers:
				items.append(_serialize_float(each))
			return items
	return numbers if value is PackedFloat32Array else value


func deserialize_value(value: Variant) -> Variant:
	if value == null:
		return null
	if value is Array:
		var items: Array = value
		var rebuilt: Array = []
		for item: Variant in items:
			rebuilt.append(untyped_member(item))
		return rebuilt
	if not value is Dictionary:
		return value

	var fields: Dictionary = value
	if not fields.has("_type"):
		var mapped: Dictionary = {}
		for key: Variant in fields:
			mapped[key] = untyped_member(fields[key])
		return mapped

	# Each component is read as the type the constructor wants, since `unsafe_call_argument` at error
	# refuses a Variant given to a typed parameter.
	var tag: String = str(fields["_type"])
	if GdhShapes.LIST_TAGS.has(tag):
		return GdhShapes.packed_tagged(fields, fitted)
	var builder: String = BUILDERS.get(tag, "")
	if builder.is_empty() or not GdhShapes.buildable(fields, tag):
		return fields
	if (
		tag == "float"
		and not (fields["value"] is float or fields["value"] is int)
		and str(fields["value"]) not in ["inf", "-inf", "nan"]
	):
		return fields
	if tag == "Dictionary" and not pairs(fields["entries"]):
		return fields
	if tag == "int" and _exact_int(fields["value"]) == null:
		return fields
	if tag == "RID" and _exact_int(fields["id"]) == null:
		return fields
	return call(builder, fields)


func _exact_int(held: Variant) -> Variant:
	if held is int:
		return held
	if held is float:
		var number: float = held
		if is_finite(number) and number == floorf(number) and absf(number) < EXACT:
			return int(number)
		return null
	if held is String:
		var digits: String = held
		var parsed: int = digits.to_int()
		if digits.is_valid_int() and str(parsed) == digits:
			return parsed
		return null
	if held is Dictionary:
		var tagged: Dictionary = held
		if str(tagged.get("_type", "")) == "int" and tagged.has("value"):
			return _exact_int(tagged["value"])
	return null


static func components_of(value: Variant) -> PackedStringArray:
	match typeof(value):
		TYPE_VECTOR2, TYPE_VECTOR2I:
			return PackedStringArray(["x", "y"])
		TYPE_VECTOR3, TYPE_VECTOR3I:
			return PackedStringArray(["x", "y", "z"])
		TYPE_VECTOR4, TYPE_VECTOR4I, TYPE_QUATERNION:
			return PackedStringArray(["x", "y", "z", "w"])
		TYPE_COLOR:
			return "r g b a r8 g8 b8 a8 h s v ok_hsl_h ok_hsl_s ok_hsl_l".split(" ")
		TYPE_RECT2, TYPE_RECT2I, TYPE_AABB:
			return PackedStringArray(["position", "size", "end"])
		TYPE_PLANE:
			return PackedStringArray(["normal", "x", "y", "z", "d"])
		TYPE_BASIS:
			return PackedStringArray(["x", "y", "z"])
		TYPE_TRANSFORM2D:
			return PackedStringArray(["x", "y", "origin"])
		TYPE_TRANSFORM3D:
			return PackedStringArray(["basis", "origin"])
		TYPE_PROJECTION:
			return PackedStringArray(["x", "y", "z", "w"])
	return PackedStringArray()


static func untagged_reads_as(fields: Dictionary, type: int) -> bool:
	return type != TYPE_INT or fields.get("value") is String


static func pairs(entries: Variant) -> bool:
	if not entries is Array:
		return false
	var listed: Array = entries
	for entry: Variant in listed:
		if not entry is Array:
			return false
		var pair: Array = entry
		if pair.size() != 2:
			return false
	return true


static func comparable(one: Variant, other: Variant) -> bool:
	var left: int = typeof(one)
	var right: int = typeof(other)
	if left == right or left == TYPE_NIL or right == TYPE_NIL:
		return true
	var numbers: Array[int] = [TYPE_INT, TYPE_FLOAT]
	var texts: Array[int] = [TYPE_STRING, TYPE_STRING_NAME]
	return (left in numbers and right in numbers) or (left in texts and right in texts)


static func acceptable(value: Variant, type: int) -> bool:
	if type == TYPE_NIL:
		return true
	var given: int = typeof(value)
	if given == type:
		return true
	if given == TYPE_NIL:
		return type == TYPE_OBJECT
	if NUMBERS.has(given) and NUMBERS.has(type):
		return true
	if TEXTS.has(given) and TEXTS.has(type):
		return true
	return given == TYPE_ARRAY and LIST_TYPES.has(type)


func _built_untagged(value: Variant, type: int) -> Variant:
	if not value is Dictionary or type == TYPE_DICTIONARY:
		return null
	var fields: Dictionary = value
	if fields.has("_type") or not untagged_reads_as(fields, type):
		return null
	var tagged: Dictionary = fields.duplicate()
	tagged["_type"] = type_string(type)
	return deserialize_value(tagged)


func fitted(value: Variant, type: int) -> Variant:
	if type == TYPE_NIL:
		return untyped_member(value)
	var rebuilt: Variant = deserialize_value(value)
	if typeof(rebuilt) == type:
		return rebuilt

	var untagged: Variant = _built_untagged(value, type)
	if typeof(untagged) == type:
		return untagged

	if rebuilt is Array and LIST_TYPES.has(type):
		var items: Array = value if value is Array else rebuilt
		return GdhShapes.packed_from(items, type, fitted)

	if type == TYPE_COLOR and rebuilt is String and Color.html_is_valid(str(rebuilt)):
		return Color.html(str(rebuilt))

	if type == TYPE_STRING_NAME and rebuilt is String:
		return StringName(str(rebuilt))
	if type == TYPE_NODE_PATH and rebuilt is String:
		return NodePath(str(rebuilt))

	var simple: Array[int] = [TYPE_BOOL, TYPE_INT, TYPE_FLOAT, TYPE_STRING]
	if not simple.has(type) or not simple.has(typeof(rebuilt)):
		return rebuilt
	if type == TYPE_STRING and not rebuilt is String:
		return rebuilt

	if rebuilt is String and type == TYPE_INT and _exact_int(rebuilt) != null:
		return _exact_int(rebuilt)

	if rebuilt is String and type != TYPE_STRING:
		var text: String = rebuilt
		var parsed: Variant = GdhRead.json_or_null(text)
		if typeof(parsed) == TYPE_NIL or typeof(parsed) == TYPE_STRING:
			return rebuilt
		rebuilt = parsed

	return type_convert(rebuilt, type)


static func inexact(given: Variant, type: int) -> String:
	if type != TYPE_INT or (typeof(given) != TYPE_FLOAT and typeof(given) != TYPE_INT):
		return ""
	var number: float = GdhRead.as_float(given)
	if not is_finite(number) or absf(number) < EXACT:
		return ""
	return (
		(
			"%s is 2^53 or more, where a JSON number holds a whole number only to the nearest "
			+ 'double, so it may not be the number sent: send the digits as {"_type": "int", '
			+ '"value": "..."}, the form a read answers with'
		)
		% String.num(number, 0)
	)


func _serialize_nil(_value: Variant) -> Variant:
	return null


func _serialize_vector2(value: Vector2) -> Dictionary:
	return { "x": value.x, "y": value.y, "_type": "Vector2" }


func _serialize_vector2i(value: Vector2i) -> Dictionary:
	return { "x": value.x, "y": value.y, "_type": "Vector2i" }


func _serialize_vector3(value: Vector3) -> Dictionary:
	return { "x": value.x, "y": value.y, "z": value.z, "_type": "Vector3" }


func _serialize_vector3i(value: Vector3i) -> Dictionary:
	return { "x": value.x, "y": value.y, "z": value.z, "_type": "Vector3i" }


func _serialize_vector4(value: Vector4) -> Dictionary:
	return { "x": value.x, "y": value.y, "z": value.z, "w": value.w, "_type": "Vector4" }


func _serialize_vector4i(value: Vector4i) -> Dictionary:
	return { "x": value.x, "y": value.y, "z": value.z, "w": value.w, "_type": "Vector4i" }


func _serialize_rect2(value: Rect2) -> Dictionary:
	return {
		"position": serialize_value(value.position),
		"size": serialize_value(value.size),
		"_type": "Rect2",
	}


func _serialize_rect2i(value: Rect2i) -> Dictionary:
	return {
		"position": serialize_value(value.position),
		"size": serialize_value(value.size),
		"_type": "Rect2i",
	}


func _serialize_plane(value: Plane) -> Dictionary:
	return { "normal": serialize_value(value.normal), "d": value.d, "_type": "Plane" }


func _serialize_quaternion(value: Quaternion) -> Dictionary:
	return { "x": value.x, "y": value.y, "z": value.z, "w": value.w, "_type": "Quaternion" }


func _serialize_aabb(value: AABB) -> Dictionary:
	return {
		"position": serialize_value(value.position),
		"size": serialize_value(value.size),
		"_type": "AABB",
	}


func _serialize_basis(value: Basis) -> Dictionary:
	return {
		"x": serialize_value(value.x),
		"y": serialize_value(value.y),
		"z": serialize_value(value.z),
		"_type": "Basis",
	}


func _serialize_transform2d(value: Transform2D) -> Dictionary:
	return {
		"origin": serialize_value(value.origin),
		"x": serialize_value(value.x),
		"y": serialize_value(value.y),
		"_type": "Transform2D",
	}


func _serialize_transform3d(value: Transform3D) -> Dictionary:
	return {
		"origin": serialize_value(value.origin),
		"basis": serialize_value(value.basis),
		"_type": "Transform3D",
	}


func _serialize_projection(value: Projection) -> Dictionary:
	return {
		"x": serialize_value(value.x),
		"y": serialize_value(value.y),
		"z": serialize_value(value.z),
		"w": serialize_value(value.w),
		"_type": "Projection",
	}


func _serialize_color(value: Color) -> Dictionary:
	return { "r": value.r, "g": value.g, "b": value.b, "a": value.a, "_type": "Color" }


func _serialize_node_path(value: NodePath) -> Dictionary:
	return { "path": str(value), "_type": "NodePath" }


func _serialize_rid(value: RID) -> Dictionary:
	return { "id": _serialize_int(value.get_id()), "_type": "RID" }


func _serialize_int(value: int) -> Variant:
	if value > -EXACT and value < EXACT:
		return value
	return { "_type": "int", "value": str(value) }


func _serialize_ints(value: PackedInt64Array) -> Variant:
	for number: int in value:
		if number <= -EXACT or number >= EXACT:
			var items: Array = []
			for each: int in value:
				items.append(_serialize_int(each))
			return items
	return value


func _serialize_callable(value: Callable) -> Dictionary:
	var described: Dictionary = { "method": str(value.get_method()), "_type": "Callable" }
	var holder: Object = value.get_object()
	if holder != null:
		described["object"] = _describe_object(holder)
	return described


func _serialize_signal(value: Signal) -> Dictionary:
	var described: Dictionary = { "name": str(value.get_name()), "_type": "Signal" }
	var holder: Object = value.get_object()
	if holder != null:
		described["object"] = _describe_object(holder)
	return described


func _serialize_dictionary(value: Dictionary) -> Dictionary:
	var texts: bool = value.keys().all(
		func(key: Variant) -> bool: return key is String or key is StringName
	)
	var keys_typed: bool = value.is_typed_key()
	var values_typed: bool = value.is_typed_value()
	if not texts:
		var entries: Array = []
		for key: Variant in value:
			entries.append(
				[serialize_member(key, keys_typed), serialize_member(value[key], values_typed)]
			)
		return { "_type": "Dictionary", "entries": entries }
	var serialised: Dictionary = {}
	for key: Variant in value:
		serialised[str(key)] = serialize_member(value[key], values_typed)
	return serialised


func _serialize_array(value: Array) -> Array:
	var typed: bool = value.is_typed()
	return value.map(func(item: Variant) -> Variant: return serialize_member(item, typed))


func serialize_member(value: Variant, typed: bool) -> Variant:
	if not typed and value is float:
		var number: float = value
		if is_finite(number) and number == floorf(number) and absf(number) < EXACT:
			return { "_type": "float", "value": number }
	return serialize_value(value)


func untyped_member(item: Variant) -> Variant:
	if item is float:
		var number: float = item
		if is_finite(number) and number == floorf(number) and absf(number) < EXACT:
			return int(number)
	return deserialize_value(item)


# The engine's encoder errors on an empty array.
func _serialize_bytes(value: PackedByteArray) -> Dictionary:
	var text: String = "" if value.is_empty() else Marshalls.raw_to_base64(value)
	return { "base64": text, "size": value.size(), "_type": "PackedByteArray" }


func _serialize_vector2s(value: PackedVector2Array) -> Array:
	var serialised: Array = []
	for element: Vector2 in value:
		serialised.append(_serialize_vector2(element))
	return serialised


func _serialize_vector3s(value: PackedVector3Array) -> Array:
	var serialised: Array = []
	for element: Vector3 in value:
		serialised.append(_serialize_vector3(element))
	return serialised


func _serialize_vector4s(value: PackedVector4Array) -> Array:
	var serialised: Array = []
	for element: Vector4 in value:
		serialised.append(_serialize_vector4(element))
	return serialised


func _serialize_colors(value: PackedColorArray) -> Array:
	var serialised: Array = []
	for element: Color in value:
		serialised.append(_serialize_color(element))
	return serialised


func _serialize_object(value: Object) -> Variant:
	if value is InputEvent:
		var event: InputEvent = value
		return _describe_input_event(event)
	if value is Resource:
		var resource: Resource = value
		if resource.resource_path.is_empty() or resource.resource_path.contains("::"):
			return _describe_built_in(resource)
		var filed: Dictionary = {
			"path": resource.resource_path, "class": resource.get_class(), "_type": "Resource",
		}
		var attached: Variant = resource.get_script()
		if attached is Script:
			var script: Script = attached
			if not script.get_global_name().is_empty():
				filed["scriptClass"] = str(script.get_global_name())
		return filed
	if value is Node:
		var node: Node = value
		if node.is_inside_tree():
			return { "path": str(node.get_path()), "class": node.get_class(), "_type": "Node" }
	return _describe_object(value)


func _describe_built_in(resource: Resource) -> Dictionary:
	if _describing.has(resource):
		return { "class": resource.get_class(), "_type": "Resource" }
	_describing.append(resource)
	var described: Dictionary = { "_type": resource.get_class() }
	var attached: Variant = resource.get_script()
	var script: Script = null
	if attached is Script:
		script = attached
		if script.get_global_name().is_empty():
			described["script"] = serialize_value(script)
		else:
			described["_type"] = str(script.get_global_name())
	var fresh: Object = _fresh(script)
	if fresh == null and GdhShapes.STORED_APART.has(resource.get_class()):
		fresh = ClassDB.instantiate(resource.get_class())
	for property: Dictionary in GdhShapes.read_properties(resource):
		var usage: int = property.get("usage", 0)
		var name: String = str(property.get("name", ""))
		if name == "script" or (name.begins_with("resource_") and name != "resource_name"):
			continue
		var held: Variant = resource.get(name)
		var default: Variant = ClassDB.class_get_property_default_value(resource.get_class(), name)
		if fresh != null:
			default = fresh.get(name)
		elif script != null and usage & PROPERTY_USAGE_SCRIPT_VARIABLE:
			default = script.get_property_default_value(name)
		if not with_defaults and typeof(held) == typeof(default) and held == default:
			continue
		described[name] = serialize_value(held)
	_describing.pop_back()
	return described


static func _fresh(script: Script) -> Object:
	if script == null or not script.can_instantiate():
		return null
	for method: Dictionary in script.get_script_method_list():
		if str(method.get("name", "")) == "_init":
			var arguments: Array = method.get("args", [])
			var defaults: Array = method.get("default_args", [])
			if arguments.size() > defaults.size():
				return null
	var made: Variant = script.call("new")
	return made if made is Object else null


func _describe_input_event(event: InputEvent) -> Dictionary:
	var described: Dictionary = {
		"class": event.get_class(), "_type": "Resource", "text": event.as_text(),
	}
	for property: Dictionary in event.get_property_list():
		var usage: int = property.get("usage", 0)
		var name: String = str(property.get("name", ""))
		if (
			not (usage & PROPERTY_USAGE_STORAGE)
			or name.begins_with("resource_")
			or name == "script"
		):
			continue
		var held: Variant = event.get(name)
		if held == ClassDB.class_get_property_default_value(event.get_class(), name):
			continue
		described[name] = serialize_value(held)
	return described


func _describe_object(value: Object) -> Dictionary:
	var described: Dictionary = { "class": value.get_class(), "_type": "Object" }
	# Asked as a Variant and narrowed, since casting a null get_script to Script does not compile.
	var attached: Variant = value.get_script()
	if attached is Script:
		var script: Script = attached
		var declared: String = String(script.get_global_name())
		if not declared.is_empty():
			described["script_class"] = declared
		elif not script.resource_path.is_empty():
			described["script"] = script.resource_path
	if value.has_method("_to_string"):
		described["says"] = value.to_string()
	described["id"] = _serialize_int(value.get_instance_id())
	return described


func _build_vector2(fields: Dictionary) -> Vector2:
	return Vector2(GdhRead.as_float(fields.get("x", 0)), GdhRead.as_float(fields.get("y", 0)))


func _build_vector2i(fields: Dictionary) -> Vector2i:
	return Vector2i(GdhRead.as_int(fields.get("x", 0)), GdhRead.as_int(fields.get("y", 0)))


func _build_vector3(fields: Dictionary) -> Vector3:
	return Vector3(
		GdhRead.as_float(fields.get("x", 0)),
		GdhRead.as_float(fields.get("y", 0)),
		GdhRead.as_float(fields.get("z", 0))
	)


func _build_vector3i(fields: Dictionary) -> Vector3i:
	return Vector3i(
		GdhRead.as_int(fields.get("x", 0)),
		GdhRead.as_int(fields.get("y", 0)),
		GdhRead.as_int(fields.get("z", 0))
	)


func _build_vector4(fields: Dictionary) -> Vector4:
	return Vector4(
		GdhRead.as_float(fields.get("x", 0)),
		GdhRead.as_float(fields.get("y", 0)),
		GdhRead.as_float(fields.get("z", 0)),
		GdhRead.as_float(fields.get("w", 0))
	)


func _build_vector4i(fields: Dictionary) -> Vector4i:
	return Vector4i(
		GdhRead.as_int(fields.get("x", 0)),
		GdhRead.as_int(fields.get("y", 0)),
		GdhRead.as_int(fields.get("z", 0)),
		GdhRead.as_int(fields.get("w", 0))
	)


func _build_rect2(fields: Dictionary) -> Rect2:
	if not fields.has("position"):
		return Rect2(
			GdhRead.as_float(fields.get("x", 0)),
			GdhRead.as_float(fields.get("y", 0)),
			GdhRead.as_float(fields.get("width", 0)),
			GdhRead.as_float(fields.get("height", 0))
		)
	return Rect2(_vector2_at(fields, "position"), _vector2_at(fields, "size"))


func _build_rect2i(fields: Dictionary) -> Rect2i:
	if not fields.has("position"):
		return Rect2i(
			GdhRead.as_int(fields.get("x", 0)),
			GdhRead.as_int(fields.get("y", 0)),
			GdhRead.as_int(fields.get("width", 0)),
			GdhRead.as_int(fields.get("height", 0))
		)
	return Rect2i(_vector2i_at(fields, "position"), _vector2i_at(fields, "size"))


func _build_plane(fields: Dictionary) -> Plane:
	return Plane(_vector3_at(fields, "normal"), GdhRead.as_float(fields.get("d", 0)))


func _build_quaternion(fields: Dictionary) -> Quaternion:
	return Quaternion(
		GdhRead.as_float(fields.get("x", 0)),
		GdhRead.as_float(fields.get("y", 0)),
		GdhRead.as_float(fields.get("z", 0)),
		GdhRead.as_float(fields.get("w", 0))
	)


func _build_aabb(fields: Dictionary) -> AABB:
	return AABB(_vector3_at(fields, "position"), _vector3_at(fields, "size"))


func _build_basis(fields: Dictionary) -> Basis:
	return Basis(
		_vector3_at(fields, "x", Vector3.RIGHT),
		_vector3_at(fields, "y", Vector3.UP),
		_vector3_at(fields, "z", Vector3.BACK)
	)


func _build_transform2d(fields: Dictionary) -> Transform2D:
	return Transform2D(
		_vector2_at(fields, "x", Vector2.RIGHT),
		_vector2_at(fields, "y", Vector2.DOWN),
		_vector2_at(fields, "origin")
	)


func _build_transform3d(fields: Dictionary) -> Transform3D:
	var held: Variant = fields.get("basis", null)
	if not held is Dictionary:
		return Transform3D(Basis.IDENTITY, _vector3_at(fields, "origin"))
	var columns: Dictionary = held
	return Transform3D(_build_basis(columns), _vector3_at(fields, "origin"))


func _build_projection(fields: Dictionary) -> Projection:
	return Projection(
		_vector4_at(fields, "x"),
		_vector4_at(fields, "y"),
		_vector4_at(fields, "z"),
		_vector4_at(fields, "w")
	)


func _build_color(fields: Dictionary) -> Color:
	return Color(
		GdhRead.as_float(fields.get("r", 0)),
		GdhRead.as_float(fields.get("g", 0)),
		GdhRead.as_float(fields.get("b", 0)),
		GdhRead.as_float(fields.get("a", 1), 1.0)
	)


func _build_node_path(fields: Dictionary) -> NodePath:
	return NodePath(str(fields.get("path", "")))


func _build_bytes(fields: Dictionary) -> PackedByteArray:
	return Marshalls.base64_to_raw(str(fields.get("base64", "")))


func _build_float(fields: Dictionary) -> float:
	return GdhRead.as_float(fields)


func _build_int(fields: Dictionary) -> int:
	var exact: int = _exact_int(fields["value"])
	return exact


func _build_rid(fields: Dictionary) -> RID:
	var id: int = _exact_int(fields["id"])
	return rid_from_int64(id)


func _build_dictionary(fields: Dictionary) -> Dictionary:
	var built: Dictionary = {}
	var entries: Array = fields["entries"]
	for entry: Variant in entries:
		var pair: Array = entry
		built[untyped_member(pair[0])] = untyped_member(pair[1])
	return built


func _vector2_at(fields: Dictionary, key: String, fallback: Vector2 = Vector2.ZERO) -> Vector2:
	var held: Variant = fields.get(key, null)
	if not held is Dictionary:
		return fallback
	var component: Dictionary = held
	return _build_vector2(component)


func _vector2i_at(fields: Dictionary, key: String, fallback: Vector2i = Vector2i.ZERO) -> Vector2i:
	var held: Variant = fields.get(key, null)
	if not held is Dictionary:
		return fallback
	var component: Dictionary = held
	return _build_vector2i(component)


func _vector3_at(fields: Dictionary, key: String, fallback: Vector3 = Vector3.ZERO) -> Vector3:
	var held: Variant = fields.get(key, null)
	if not held is Dictionary:
		return fallback
	var component: Dictionary = held
	return _build_vector3(component)


func _vector4_at(fields: Dictionary, key: String, fallback: Vector4 = Vector4.ZERO) -> Vector4:
	var held: Variant = fields.get(key, null)
	if not held is Dictionary:
		return fallback
	var component: Dictionary = held
	return _build_vector4(component)
