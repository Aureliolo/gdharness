extends RefCounted
## How each engine type built from fields is written: the fields it needs, the ones it may read,
## and what a refusal says. The build copies this file into each addon.

const GdhRead = preload("reading.gd")
## Classes that store what the inspector shows under other names: a Curve keeps points as _data
## and range as _limits, where inspector and writes use point_count, point_0/position and
## min_value.
const STORED_APART: Dictionary[String, Array] = {
	"Curve": ["_data", "_limits"],
	"Curve2D": ["_data"],
	"Curve3D": ["_data"],
}
const HEADINGS: int = PROPERTY_USAGE_CATEGORY | PROPERTY_USAGE_GROUP | PROPERTY_USAGE_SUBGROUP
const PACKED_ELEMENTS: Dictionary = {
	TYPE_PACKED_BYTE_ARRAY: TYPE_INT,
	TYPE_PACKED_INT32_ARRAY: TYPE_INT,
	TYPE_PACKED_INT64_ARRAY: TYPE_INT,
	TYPE_PACKED_FLOAT32_ARRAY: TYPE_FLOAT,
	TYPE_PACKED_FLOAT64_ARRAY: TYPE_FLOAT,
	TYPE_PACKED_STRING_ARRAY: TYPE_STRING,
	TYPE_PACKED_VECTOR2_ARRAY: TYPE_VECTOR2,
	TYPE_PACKED_VECTOR3_ARRAY: TYPE_VECTOR3,
	TYPE_PACKED_VECTOR4_ARRAY: TYPE_VECTOR4,
	TYPE_PACKED_COLOR_ARRAY: TYPE_COLOR,
}
const LIST_TAGS: Dictionary = {
	"PackedInt32Array": TYPE_PACKED_INT32_ARRAY,
	"PackedInt64Array": TYPE_PACKED_INT64_ARRAY,
	"PackedFloat32Array": TYPE_PACKED_FLOAT32_ARRAY,
	"PackedFloat64Array": TYPE_PACKED_FLOAT64_ARRAY,
	"PackedStringArray": TYPE_PACKED_STRING_ARRAY,
	"PackedVector2Array": TYPE_PACKED_VECTOR2_ARRAY,
	"PackedVector3Array": TYPE_PACKED_VECTOR3_ARRAY,
	"PackedVector4Array": TYPE_PACKED_VECTOR4_ARRAY,
	"PackedColorArray": TYPE_PACKED_COLOR_ARRAY,
}
# What each tag must carry before it is built. A tag missing its keys comes back as it arrived,
# since building defaults would answer a Transform2D of zeros.
const REQUIRED: Dictionary = {
	"Vector2": [["x", "y"]],
	"Vector2i": [["x", "y"]],
	"Vector3": [["x", "y", "z"]],
	"Vector3i": [["x", "y", "z"]],
	"Vector4": [["x", "y", "z", "w"]],
	"Vector4i": [["x", "y", "z", "w"]],
	"Rect2": [["position", "size"], ["x", "y", "width", "height"]],
	"Rect2i": [["position", "size"], ["x", "y", "width", "height"]],
	"Plane": [["normal", "d"]],
	"Quaternion": [["x", "y", "z", "w"]],
	"AABB": [["position", "size"]],
	"Basis": [["x", "y", "z"]],
	"Transform2D": [["x", "y", "origin"]],
	"Transform3D": [["basis", "origin"]],
	"Projection": [["x", "y", "z", "w"]],
	"Color": [["r", "g", "b"]],
	"NodePath": [["path"]],
	"PackedByteArray": [["base64"]],
	"PackedInt32Array": [["value"]],
	"PackedInt64Array": [["value"]],
	"PackedFloat32Array": [["value"]],
	"PackedFloat64Array": [["value"]],
	"PackedStringArray": [["value"]],
	"PackedVector2Array": [["value"]],
	"PackedVector3Array": [["value"]],
	"PackedVector4Array": [["value"]],
	"PackedColorArray": [["value"]],
	"float": [["value"]],
	"int": [["value"]],
	"RID": [["id"]],
	"Dictionary": [["entries"]],
}
## The fields each type reads as numbers. A builder reads a word as 0, so {"y": "far"} would be
## written as 0.
const NUMBER_FIELDS: Dictionary = {
	"Vector2": ["x", "y"],
	"Vector2i": ["x", "y"],
	"Vector3": ["x", "y", "z"],
	"Vector3i": ["x", "y", "z"],
	"Vector4": ["x", "y", "z", "w"],
	"Vector4i": ["x", "y", "z", "w"],
	"Rect2": ["x", "y", "width", "height"],
	"Rect2i": ["x", "y", "width", "height"],
	"Plane": ["d"],
	"Quaternion": ["x", "y", "z", "w"],
	"Color": ["r", "g", "b", "a"],
}
const OPTIONAL: Dictionary = {
	"Color": ["a"],
	"PackedByteArray": ["size"],
}


## How a value of [param type] is written, for a refusal to name, or empty for a type not built
## from fields.
static func written_as(type: int) -> String:
	var tag: String = type_string(type)
	var alternatives: Array = REQUIRED.get(tag, [])
	if alternatives.is_empty() or tag in ["float", "int", "Dictionary"]:
		return ""
	# A packed list is written as a plain list wherever its type is declared, so its tag is no
	# remedy.
	if PACKED_ELEMENTS.has(type) and type != TYPE_PACKED_BYTE_ARRAY:
		return ""
	var keys: Array = alternatives[0]
	var optional: Array = OPTIONAL.get(tag, [])
	var parts: Array[String] = []
	for key: Variant in keys + optional:
		parts.append('"%s": ...' % key)
	var shape: String = "{%s}" % ", ".join(parts)
	if type == TYPE_COLOR:
		return shape + ' or as its html code, "#ff8000"'
	return shape


## The keys of [param fields] that a [param tag] would not read, one list per spelling (a
## rectangle has two). A builder drops an unknown key silently, so {"x": 1, "y": 2, "z": 3} would
## be written as (1, 2).
static func spare(fields: Dictionary, tag: String) -> Array:
	var optional: Array = OPTIONAL.get(tag, [])
	var lists: Array = []
	var alternatives: Array = REQUIRED.get(tag, [])
	for alternative: Variant in alternatives:
		var keys: Array = alternative
		if keys.all(func(key: Variant) -> bool: return fields.has(key)):
			var over: Callable = func(key: Variant) -> bool:
				return str(key) != "_type" and not keys.has(key) and not optional.has(key)
			lists.append(fields.keys().filter(over))
	return lists


## Whether a [param tag] built from [param fields] reads every key and each numeric one holds a
## number.
static func buildable(fields: Dictionary, tag: String) -> bool:
	return (
		spare(fields, tag).any(func(left: Array) -> bool: return left.is_empty())
		and not_a_number(fields, tag).is_empty()
	)


## The first numeric field of [param fields] holding no number, or "". Digits in quotes count, as
## a write takes them for a float.
static func not_a_number(fields: Dictionary, tag: String) -> String:
	for key: String in NUMBER_FIELDS.get(tag, []):
		if fields.has(key) and not _is_number(fields[key]):
			return key
	return ""


static func all_numbers(items: Array) -> bool:
	return items.all(_is_number)


# Infinity and NaN cross tagged as {"_type": "float", "value": "inf"} and are numbers.
static func _is_number(held: Variant) -> bool:
	if held is int or held is float:
		return true
	if held is String:
		return str(held).is_valid_float()
	if held is Dictionary:
		var tagged: Dictionary = held
		return str(tagged.get("_type", "")) in ["float", "int"] and tagged.has("value")
	return false


## Whether [param value] holds a number with a fraction where an integer is wanted, in a list or
## dictionary too. The conversion would cut 2.7 to 2 silently, and a dictionary key arrives as the
## text "2.7".
static func fraction(value: Variant, type: int, elements: Array = []) -> bool:
	if type == TYPE_INT:
		var number: Variant = value
		if typeof(value) == TYPE_STRING:
			number = GdhRead.json_or_null(str(value))
		if typeof(number) != TYPE_FLOAT:
			return false
		var whole: float = number
		return is_finite(whole) and whole != floorf(whole)
	var element: int = GdhRead.as_int(PACKED_ELEMENTS.get(type, TYPE_NIL), TYPE_NIL)
	if type == TYPE_ARRAY and not elements.is_empty():
		element = GdhRead.as_int(elements[0], TYPE_NIL)
	if value is Array and element != TYPE_NIL:
		var items: Array = value
		return items.any(func(item: Variant) -> bool: return fraction(item, element))
	if type == TYPE_DICTIONARY and elements.size() == 2 and value is Dictionary:
		var entries: Dictionary = value
		var key_type: int = GdhRead.as_int(elements[0], TYPE_NIL)
		var value_type: int = GdhRead.as_int(elements[1], TYPE_NIL)
		for key: Variant in entries:
			if fraction(key, key_type) or fraction(entries[key], value_type):
				return true
	return false


## A packed array tagged with its type, for where nothing declares what a plain list becomes (an
## undeclared setting or Variant property takes an Array). A list with an item that does not fit
## stays the tag.
static func packed_tagged(fields: Dictionary, fit: Callable) -> Variant:
	var tag: String = str(fields["_type"])
	if not buildable(fields, tag) or not fields["value"] is Array:
		return fields
	var type: int = LIST_TAGS[tag]
	var items: Array = fields["value"]
	var built: Variant = packed_from(items, type, fit)
	return built if typeof(built) == type else fields


## The packed array [param type] from [param items], each fitted by [param fit], or [param items]
## as they are when one cannot fit. Element by element, since converted whole {"x": 3, "y": 4}
## became zero vectors.
static func packed_from(items: Array, type: int, fit: Callable) -> Variant:
	var element: int = PACKED_ELEMENTS[type]
	var numbers: Array[int] = [TYPE_INT, TYPE_FLOAT]
	var built: Array = []
	for item: Variant in items:
		var one: Variant = fit.call(item, element)
		if typeof(one) != element and not (numbers.has(typeof(one)) and numbers.has(element)):
			return items
		built.append(one)
	return type_convert(built, type)


## What [param value] is, as a refusal names it. JSON numbers are floats with or without a
## fraction, so [1, 2] for words was called a list of floats.
static func kind(value: Variant) -> String:
	if value is int or value is float:
		return "a number"
	return type_string(typeof(value))


## The sentences ending a refusal of [param value] for a [param type]: which key kept it from
## being read, and how one is written. Empty for a type not built from fields.
static func remedy(value: Variant, type: int) -> String:
	if type == TYPE_STRING and typeof(value) in [TYPE_BOOL, TYPE_INT, TYPE_FLOAT]:
		var number: Variant = value
		if value is float:
			var whole: float = value
			if is_finite(whole) and whole == floorf(whole):
				number = int(whole)
		return ' Send text as a JSON string, "%s", with no quote marks inside it.' % str(number)
	var shape: String = written_as(type)
	if shape.is_empty():
		return ""
	return (
		_unread(value, type)
		+ _no_number(value, type)
		+ " A %s is sent as %s." % [type_string(type), shape]
	)


static func _no_number(value: Variant, type: int) -> String:
	var tag: String = type_string(type)
	if value is Dictionary:
		var fields: Dictionary = value
		var key: String = not_a_number(fields, tag)
		if not key.is_empty():
			return " Its %s is %s, which is no number." % [key, JSON.stringify(fields[key])]
	if value is Array and NUMBER_FIELDS.has(tag):
		var items: Array = value
		if not all_numbers(items):
			return " Read by its places, each item is a number."
	return ""


static func _unread(value: Variant, type: int) -> String:
	if not value is Dictionary:
		return ""
	var fields: Dictionary = value
	var tag: String = type_string(type)
	var lists: Array = spare(fields, tag)
	var built: bool = lists.any(func(over: Array) -> bool: return over.is_empty())
	if lists.is_empty() or built or str(fields.get("_type", tag)) != tag:
		return ""
	lists.sort_custom(func(a: Array, b: Array) -> bool: return a.size() < b.size())
	var left: Array = lists[0]
	var named: PackedStringArray = []
	for key: Variant in left:
		var _named: bool = named.append('"%s"' % key)
	var fields_called: String = "field called" if named.size() == 1 else "fields called"
	var note: String = (
		" A %s has no %s %s, so the value is not read as one"
		% [tag, fields_called, " or ".join(named)]
	)
	if left.has("type") and not fields.has("_type"):
		return note + ': a value names its type under "_type".'
	return note + "."


## The properties of [param object] a read answers with: those it stores, with the inspector's own
## in place of what [constant STORED_APART] names.
static func read_properties(object: Object) -> Array[Dictionary]:
	var apart: Array = STORED_APART.get(object.get_class(), [])
	var read: Array[Dictionary] = []
	for property: Dictionary in object.get_property_list():
		var usage: int = GdhRead.as_int(property.get("usage", 0))
		var name: String = str(property.get("name", ""))
		if usage & PROPERTY_USAGE_STORAGE:
			if not apart.has(name):
				read.append(property)
		elif (
			not apart.is_empty()
			and usage & PROPERTY_USAGE_EDITOR
			and not usage & HEADINGS
			and name != "resource_path"
		):
			read.append(property)
	return read
