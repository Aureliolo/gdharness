extends RefCounted
## Godot values as JSON can carry them, and JSON back into the values the engine wants.
##
## The build copies this file into each addon, since an addon is installed as a directory and
## cannot preload out of one. A fixture checks the copies are byte for byte this file.

const GdhRead = preload("reading.gd")
const GdhShapes = preload("value_shapes.gd")
# What the engine converts between without complaint. Numbers include bool because the engine
# counts it as one.
const NUMBERS: Array[int] = [TYPE_BOOL, TYPE_INT, TYPE_FLOAT]
const TEXTS: Array[int] = [TYPE_STRING, TYPE_STRING_NAME, TYPE_NODE_PATH]
# 2^53. A JSON number is a double, and from here on neighbouring whole numbers share one.
const EXACT: int = 9_007_199_254_740_992
# The types that cross as a plain JSON list and are built back by the type the receiver declares.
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
# What each Godot type becomes on the wire. A fixture checks every type JSON cannot carry is here,
# since JSON writes its text and moves on. Method names, not Callables: Callables bound to this
# object form a cycle, so the script is reported in use at exit.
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
# What each tag builds back into, keyed by the tag name in a received dictionary.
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

## The built-in resources being described, outermost first, so one holding itself is answered by
## class.
var _describing: Array[Resource] = []
## Whether a built-in resource is described with the properties still at their default, such as a
## held Gradient's offsets.
var with_defaults: bool = false


# Converts a Godot value into something JSON can carry. A type with no table entry passes through.
# Null objects and freed objects are refused here, not in _serialize_object, because a call with a
# freed argument fails before any guard behind it runs.
func serialize_value(value: Variant) -> Variant:
	if typeof(value) == TYPE_OBJECT and not is_instance_valid(value):
		return null
	var serialiser: String = SERIALISERS.get(typeof(value), "")
	if serialiser.is_empty():
		return value
	var carried: Variant = call(serialiser, value)
	# Fixed shapes carry bare floats, so an infinite component is tagged here and a 32-bit one
	# shortened.
	var type: int = typeof(value)
	return (
		carried
		if type in [TYPE_ARRAY, TYPE_DICTIONARY]
		else _finite(carried, GdhRead.holds_singles(type))
	)


# [param carried] with every non-finite float tagged. JSON has no spelling for infinity or NaN,
# and the server would write INF back out as null.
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


# A tag with no builder stays the dictionary it arrived as. Some describe what cannot be rebuilt,
# such as a Callable, and a default-built one would invent a value.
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

	# Each component is read as the type the constructor wants, since a project holding
	# `unsafe_call_argument` at error refuses a script that gives a Variant to a typed parameter,
	# and operations compile under it.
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


## [param held] as the whole number it spells exactly, or null. A fraction, or a number past 2^53
## that arrived as a number and so may be a neighbour of the one meant, is no id.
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


## The components a path reads off [param value], by GDScript names, or none. A component is a
## copy, so a write into it is lost until put back where it was read from.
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


## Whether untagged [param fields] may be read as [param type]. An int is read only from its
## digits, so {"value": 5} meant for another shape is not read as 5. A tagged int takes a whole
## number too.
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


## Whether two values can be compared without the comparison itself failing.
##
## `==` errors on most pairs of different types and holds a game at a debugger break. Only int
## with float, String with StringName and anything with null compare (4.7.2).
static func comparable(one: Variant, other: Variant) -> bool:
	var left: int = typeof(one)
	var right: int = typeof(other)
	if left == right or left == TYPE_NIL or right == TYPE_NIL:
		return true
	var numbers: Array[int] = [TYPE_INT, TYPE_FLOAT]
	var texts: Array[int] = [TYPE_STRING, TYPE_STRING_NAME]
	return (left in numbers and right in numbers) or (left in texts and right in texts)


## Whether [param value] can be given to something declared as [param type] without damage.
##
## `callv` raises in a game, while `Object.set` in the editor converts silently and saves it (a
## word for an int is stored as 0). The list names what is accepted, so a guess costs a refusal.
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


## [param value] built as [param type] from untagged fields, or null when it is no such
## dictionary.
func _built_untagged(value: Variant, type: int) -> Variant:
	if not value is Dictionary or type == TYPE_DICTIONARY:
		return null
	var fields: Dictionary = value
	if fields.has("_type") or not untagged_reads_as(fields, type):
		return null
	var tagged: Dictionary = fields.duplicate()
	tagged["_type"] = type_string(type)
	return deserialize_value(tagged)


## A wire value fitted to the declared type: a string reading as the wanted scalar is read as one,
## a packed array's exact type is restored, and an untagged dictionary with the type's fields is
## read as that type. With no declared type a bare whole number is an int.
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

	# The inspector and colour pickers give a colour as html code. Anything else stays text for
	# the refusal.
	if type == TYPE_COLOR and rebuilt is String and Color.html_is_valid(str(rebuilt)):
		return Color.html(str(rebuilt))

	# JSON has no StringName or NodePath, so text stands for them. Left as text, a
	# Dictionary[StringName, int] stayed untyped and the engine refused the map.
	if type == TYPE_STRING_NAME and rebuilt is String:
		return StringName(str(rebuilt))
	if type == TYPE_NODE_PATH and rebuilt is String:
		return NodePath(str(rebuilt))

	var simple: Array[int] = [TYPE_BOOL, TYPE_INT, TYPE_FLOAT, TYPE_STRING]
	if not simple.has(type) or not simple.has(typeof(rebuilt)):
		return rebuilt
	# A number or truth value stays as sent where text is wanted, for the refusal to name.
	# Converted, 1 would be saved as "1.0".
	if type == TYPE_STRING and not rebuilt is String:
		return rebuilt

	# Digits are read as digits, since as JSON a number past 2^53 becomes a neighbour.
	if rebuilt is String and type == TYPE_INT and _exact_int(rebuilt) != null:
		return _exact_int(rebuilt)

	if rebuilt is String and type != TYPE_STRING:
		var text: String = rebuilt
		var parsed: Variant = GdhRead.json_or_null(text)
		# A string that does not read as the type is handed back as the string, for the caller to
		# refuse. type_convert answers 0 for "not an index" and true for any text, a plausible
		# wrong answer.
		if typeof(parsed) == TYPE_NIL or typeof(parsed) == TYPE_STRING:
			return rebuilt
		rebuilt = parsed

	return type_convert(rebuilt, type)


## Why [param given], meant for an int, may not be the number sent, or "" when it is. A JSON
## number is a double, so a whole number from 2^53 on arrives as the nearest double
## (9007199254740993 as ...992).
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


# By its id, which builds it back: a viewport's RID from one call is what RenderingServer takes in
# the next.
func _serialize_rid(value: RID) -> Dictionary:
	return { "id": _serialize_int(value.get_id()), "_type": "RID" }


# A whole number from 2^53 on as its digits, since doubles on either side cannot tell neighbours
# apart. A RefCounted's instance id (top bit set) and a resource uid are such numbers.
func _serialize_int(value: int) -> Variant:
	if value > -EXACT and value < EXACT:
		return value
	return { "_type": "int", "value": str(value) }


# A packed list of 64-bit numbers stays a JSON list unless something in it is too large for a
# double.
func _serialize_ints(value: PackedInt64Array) -> Variant:
	for number: int in value:
		if number <= -EXACT or number >= EXACT:
			var items: Array = []
			for each: int in value:
				items.append(_serialize_int(each))
			return items
	return value


# A bound method as what it is on and what it is called. It cannot be rebuilt, and saying so beats
# a null.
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


## Text keys stay as the dictionary, any other as its entries, since JSON keys are text and `{1:
## "a"}` would come back as `{"1": "a"}`.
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


## [param value], a member of a list or map whose declaring type [param typed] says. JSON writes 7
## and 7.0 alike, so in an undeclared list a whole float crosses tagged and a bare whole number is
## an int.
func serialize_member(value: Variant, typed: bool) -> Variant:
	if not typed and value is float:
		var number: float = value
		if is_finite(number) and number == floorf(number) and absf(number) < EXACT:
			return { "_type": "float", "value": number }
	return serialize_value(value)


## [param item] of an undeclared list or map rebuilt: a bare whole number is an int, a tagged
## float a float.
func untyped_member(item: Variant) -> Variant:
	if item is float:
		var number: float = item
		if is_finite(number) and number == floorf(number) and absf(number) < EXACT:
			return int(number)
	return deserialize_value(item)


# Base64, since a byte array is often a texture or save file and a number list would be megabytes.
# The engine's encoder errors on an empty array, which is every unpainted tile_map_data.
func _serialize_bytes(value: PackedByteArray) -> Dictionary:
	var text: String = "" if value.is_empty() else Marshalls.raw_to_base64(value)
	return { "base64": text, "size": value.size(), "_type": "PackedByteArray" }


# The packed vector and colour arrays as plain lists of their elements, so a polygon reads as its
# points and the writer converts by the declared type. One function each, since a Variant passed
# to the element serialiser is the unsafe argument that all-warnings-as-errors projects refuse.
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


# A pathless Resource says so rather than inventing a path.
func _serialize_object(value: Object) -> Variant:
	if value is InputEvent:
		var event: InputEvent = value
		return _describe_input_event(event)
	if value is Resource:
		var resource: Resource = value
		# A built-in resource loads with the file's path plus "::", which no other file can refer
		# to.
		if resource.resource_path.is_empty() or resource.resource_path.contains("::"):
			return _describe_built_in(resource)
		var filed: Dictionary = {
			"path": resource.resource_path, "class": resource.get_class(), "_type": "Resource",
		}
		# A script-bearing resource's engine class is its script's base, so the script class is
		# named instead.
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


## A built-in resource in the form a write builds one from: its class under _type beside every
## stored property away from its default.
func _describe_built_in(resource: Resource) -> Dictionary:
	if _describing.has(resource):
		return { "class": resource.get_class(), "_type": "Resource" }
	_describing.append(resource)
	var described: Dictionary = { "_type": resource.get_class() }
	var attached: Variant = resource.get_script()
	var script: Script = null
	if attached is Script:
		script = attached
		# By the class its script declares, which a write takes as the _type.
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


## A new instance of [param script] to read defaults off, or null. Whatever the script's own code
## sets becomes a default. None is made when _init needs arguments, nor in the editor for a
## non-tool script, which the editor never runs (can_instantiate says so).
static func _fresh(script: Script) -> Object:
	if script == null or not script.can_instantiate():
		return null
	for method: Dictionary in script.get_script_method_list():
		if str(method.get("name", "")) == "_init":
			var arguments: Array = method.get("args", [])
			var defaults: Array = method.get("default_args", [])
			if arguments.size() > defaults.size():
				return null
	# Called by name: new() is declared on each kind of script rather than on Script.
	var made: Variant = script.call("new")
	return made if made is Object else null


## An input event by what it is bound to: the engine's words for it and every stored non-default
## field.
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


## A plain object said in enough detail to tell it from the one beside it: its class_name (or
## script path), its `_to_string` when the game gave one, and an id that differs per object. Empty
## fields are left out.
func _describe_object(value: Object) -> Dictionary:
	var described: Dictionary = { "class": value.get_class(), "_type": "Object" }
	# Asked as a Variant and narrowed, since casting a null get_script to Script is the unsafe
	# cast the engine refuses to compile.
	var attached: Variant = value.get_script()
	if attached is Script:
		var script: Script = attached
		var declared: String = String(script.get_global_name())
		if not declared.is_empty():
			described["script_class"] = declared
		elif not script.resource_path.is_empty():
			described["script"] = script.resource_path
	# Only when the game wrote one. The default "<RefCounted#31098236>" is only the id again.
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


## A rectangle from its two corners, or from four numbers.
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


## The entries of a dictionary whose keys are not all text. A whole-number key is built as an int,
## since JSON cannot tell it from the float.
func _build_dictionary(fields: Dictionary) -> Dictionary:
	var built: Dictionary = {}
	var entries: Array = fields["entries"]
	for entry: Variant in entries:
		var pair: Array = entry
		built[untyped_member(pair[0])] = untyped_member(pair[1])
	return built


## One component as the type its constructor wants, built from its keys, tagged or not. A missing
## one answers [param fallback], zero except for a basis column, where the identity avoids a
## degenerate matrix.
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
