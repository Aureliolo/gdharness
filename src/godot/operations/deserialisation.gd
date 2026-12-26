extends RefCounted

const GdhRead = preload("reading.gd")
const GdhSerialisation = preload("serialisation.gd")
const GdhShapes = preload("value_shapes.gd")
const NUMBERS: Array[int] = [TYPE_BOOL, TYPE_INT, TYPE_FLOAT]
const TEXTS: Array[int] = [TYPE_STRING, TYPE_STRING_NAME, TYPE_NODE_PATH]
const EXACT: int = GdhSerialisation.EXACT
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

	# Each component is read as the type the constructor wants: `unsafe_call_argument` at error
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


func untyped_member(item: Variant) -> Variant:
	if item is float:
		var number: float = item
		if is_finite(number) and number == floorf(number) and absf(number) < EXACT:
			return int(number)
	return deserialize_value(item)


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
