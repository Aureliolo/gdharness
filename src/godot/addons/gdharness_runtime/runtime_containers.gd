extends RefCounted

const GdhSerialisation = preload("serialisation.gd")
const LIST_CALLS: Array[String] = [
	"size",
	"is_empty",
	"front",
	"back",
	"max",
	"min",
	"pick_random",
	"hash",
	"duplicate",
	"duplicate_deep",
	"is_read_only",
	"is_typed",
	"get_typed_builtin",
	"get_typed_class_name",
	"get_typed_script",
]
const MAP_CALLS: Array[String] = [
	"size",
	"is_empty",
	"keys",
	"values",
	"hash",
	"duplicate",
	"duplicate_deep",
	"is_read_only",
	"is_typed",
	"is_typed_key",
	"is_typed_value",
	"get_typed_key_builtin",
	"get_typed_key_class_name",
	"get_typed_key_script",
	"get_typed_value_builtin",
	"get_typed_value_class_name",
	"get_typed_value_script",
]
const PACKED_CALLS: Array[String] = ["size", "is_empty", "duplicate"]
const BYTE_CALLS: Array[String] = [
	"to_int32_array",
	"to_int64_array",
	"to_float32_array",
	"to_float64_array",
	"get_string_from_utf8",
	"get_string_from_utf32",
	"hex_encode",
]
const LIST_CHANGES: Array[String] = [
	"clear",
	"assign",
	"set",
	"push_back",
	"push_front",
	"append",
	"append_array",
	"resize",
	"insert",
	"remove_at",
	"fill",
	"erase",
	"pop_back",
	"pop_front",
	"pop_at",
	"sort",
	"sort_custom",
	"shuffle",
	"reverse",
	"make_read_only",
]
const LIST_READS: Array[String] = [
	"get",
	"find",
	"find_custom",
	"rfind",
	"rfind_custom",
	"count",
	"has",
	"bsearch",
	"bsearch_custom",
	"slice",
	"filter",
	"map",
	"reduce",
	"any",
	"all",
	"is_same_typed",
]
const MAP_CHANGES: Array[String] = [
	"clear", "assign", "sort", "merge", "erase", "get_or_add", "set", "make_read_only",
]
const MAP_READS: Array[String] = [
	"merged",
	"has",
	"has_all",
	"find_key",
	"get",
	"is_same_typed",
	"is_same_typed_key",
	"is_same_typed_value",
	"recursive_equal",
]
const PACKED_CHANGES: Array[String] = [
	"set",
	"push_back",
	"append",
	"append_array",
	"remove_at",
	"insert",
	"fill",
	"resize",
	"clear",
	"reverse",
	"sort",
	"erase",
]
const PACKED_READS: Array[String] = ["get", "has", "slice", "bsearch", "find", "rfind", "count"]
const STRING_CALLS: Array[String] = [
	"length",
	"is_empty",
	"strip_edges",
	"to_lower",
	"to_upper",
	"c_escape",
	"json_escape",
	"is_valid_int",
	"to_int",
	"to_float",
	"to_utf8_buffer",
	"to_utf32_buffer",
]
const PACKED: Array[int] = [
	TYPE_PACKED_BYTE_ARRAY,
	TYPE_PACKED_INT32_ARRAY,
	TYPE_PACKED_INT64_ARRAY,
	TYPE_PACKED_FLOAT32_ARRAY,
	TYPE_PACKED_FLOAT64_ARRAY,
	TYPE_PACKED_STRING_ARRAY,
	TYPE_PACKED_VECTOR2_ARRAY,
	TYPE_PACKED_VECTOR3_ARRAY,
	TYPE_PACKED_COLOR_ARRAY,
	TYPE_PACKED_VECTOR4_ARRAY,
]
const VALUE_CALLS: Dictionary = {
	TYPE_VECTOR2:
	[
		"length",
		"length_squared",
		"normalized",
		"abs",
		"sign",
		"floor",
		"ceil",
		"round",
		"angle",
		"aspect",
		"is_normalized",
		"is_zero_approx",
		"is_finite",
		"orthogonal",
		"max_axis_index",
		"min_axis_index",
	],
	TYPE_VECTOR2I:
	["length", "length_squared", "abs", "sign", "aspect", "max_axis_index", "min_axis_index"],
	TYPE_VECTOR3:
	[
		"length",
		"length_squared",
		"normalized",
		"abs",
		"sign",
		"floor",
		"ceil",
		"round",
		"is_normalized",
		"is_zero_approx",
		"is_finite",
		"max_axis_index",
		"min_axis_index",
		"inverse",
	],
	TYPE_VECTOR3I: ["length", "length_squared", "abs", "sign", "max_axis_index", "min_axis_index"],
	TYPE_VECTOR4:
	[
		"length",
		"length_squared",
		"normalized",
		"abs",
		"sign",
		"floor",
		"ceil",
		"round",
		"is_normalized",
		"is_zero_approx",
		"is_finite",
		"max_axis_index",
		"min_axis_index",
		"inverse",
	],
	TYPE_VECTOR4I: ["length", "length_squared", "abs", "sign", "max_axis_index", "min_axis_index"],
	TYPE_COLOR: ["get_luminance", "inverted", "to_html"],
	TYPE_RECT2: ["abs", "is_finite", "get_area", "get_center", "has_area"],
	TYPE_RECT2I: ["abs", "get_area", "get_center", "has_area"],
	TYPE_TRANSFORM2D:
	[
		"is_finite",
		"get_origin",
		"get_rotation",
		"get_scale",
		"get_skew",
		"inverse",
		"determinant",
		"orthonormalized",
	],
	TYPE_TRANSFORM3D: ["is_finite", "inverse", "orthonormalized"],
	TYPE_BASIS:
	[
		"is_finite",
		"get_scale",
		"inverse",
		"determinant",
		"orthonormalized",
		"get_euler",
		"get_rotation_quaternion",
	],
	TYPE_QUATERNION:
	[
		"length",
		"length_squared",
		"normalized",
		"is_normalized",
		"is_finite",
		"inverse",
		"get_euler",
		"get_angle",
		"get_axis",
	],
	TYPE_PLANE: ["normalized", "is_finite", "get_center"],
	TYPE_AABB:
	["abs", "is_finite", "get_center", "get_volume", "get_longest_axis", "get_shortest_axis"],
	TYPE_PROJECTION: ["inverse", "determinant"],
}
const NEEDS_AN_ELEMENT: Array[String] = ["front", "back", "pick_random"]


static func can_hold(value: Variant) -> bool:
	return (
		value is Object
		or value is Array
		or value is Dictionary
		or packed(value)
		or composite(value)
		or textual(value)
	)


static func textual(value: Variant) -> bool:
	return typeof(value) in [TYPE_STRING, TYPE_STRING_NAME]


static func packed_calls(value: Variant) -> Array[String]:
	var calls: Array[String] = PACKED_CALLS.duplicate()
	if typeof(value) == TYPE_PACKED_BYTE_ARRAY:
		calls.append_array(BYTE_CALLS)
	else:
		calls.append("to_byte_array")
	return calls


static func container_method(holder: Variant, method: String) -> String:
	var changes: Array[String] = MAP_CHANGES
	var reads: Array[String] = MAP_READS
	if holder is Array:
		changes = LIST_CHANGES
		reads = LIST_READS
	elif packed(holder):
		changes = PACKED_CHANGES
		reads = PACKED_READS
		if typeof(holder) == TYPE_PACKED_BYTE_ARRAY:
			if method.begins_with("encode_") or method.begins_with("bswap"):
				return "changes"
			if method.begins_with("decode_") or method == "has_encoded_var":
				return "reads"
	if method in changes:
		return "changes"
	if method in reads:
		return "reads"
	return ""


static func composite(value: Variant) -> bool:
	return not GdhSerialisation.components_of(value).is_empty()


static func value_calls(value: Variant) -> Array:
	return VALUE_CALLS.get(typeof(value), [])


static func packed(value: Variant) -> bool:
	return typeof(value) in PACKED
