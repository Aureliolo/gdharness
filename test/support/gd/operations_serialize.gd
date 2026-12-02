extends SceneTree
## Drives the value serialisers the headless operations use. They are dispatch chains where a
## reordered branch changes the answer silently, so the round trip is asserted value by value.

const GdhSerialisation = preload("res://operations/serialisation.gd")
const DESCRIBED: Array[int] = [TYPE_OBJECT, TYPE_CALLABLE, TYPE_SIGNAL]
const EXACT: int = 9_007_199_254_740_992

var failures: Array[String] = []
var values: GdhSerialisation = GdhSerialisation.new()
var samples: Dictionary = {}


func _init() -> void:
	samples = _samples()
	_check_serialize()
	_check_deserialize()
	_check_every_type()
	_check_non_finite()
	_check_exact_ints()
	_check_keys()
	_check_single_floats()

	if failures.is_empty():
		print(JSON.stringify({ "ok": true }))
		quit(0)
		return

	printerr("\n".join(failures))
	quit(1)


func _fail(message: String) -> void:
	failures.append(message)


func _tag_of(value: Variant) -> String:
	if value is Dictionary:
		var fields: Dictionary = value
		return str(fields.get("_type", ""))
	return ""


func _check_serialize() -> void:
	var vec2: Variant = values.serialize_value(Vector2(1.5, -2.5))
	if vec2 != { "x": 1.5, "y": -2.5, "_type": "Vector2" }:
		_fail("Vector2: %s" % JSON.stringify(vec2))

	if _tag_of(values.serialize_value(Vector3(1, 2, 3))) != "Vector3":
		_fail("Vector3 tag: %s" % JSON.stringify(values.serialize_value(Vector3(1, 2, 3))))
	if _tag_of(values.serialize_value(Vector2i(4, 5))) != "Vector2i":
		_fail("Vector2i tag: %s" % JSON.stringify(values.serialize_value(Vector2i(4, 5))))
	if _tag_of(values.serialize_value(Vector3i(6, 7, 8))) != "Vector3i":
		_fail("Vector3i tag: %s" % JSON.stringify(values.serialize_value(Vector3i(6, 7, 8))))
	if _tag_of(values.serialize_value(Color(0.25, 0.5, 0.75, 1))) != "Color":
		_fail("Color tag: %s" % JSON.stringify(values.serialize_value(Color(0.25, 0.5, 0.75, 1))))
	var node_path: Dictionary = values.serialize_value(NodePath("Root/Child"))
	if node_path.get("path", "") != "Root/Child":
		_fail("NodePath: %s" % JSON.stringify(node_path))

	var rect: Dictionary = values.serialize_value(Rect2(Vector2(1, 2), Vector2(3, 4)))
	if _tag_of(rect) != "Rect2":
		_fail("Rect2 tag: %s" % JSON.stringify(rect))
	elif _tag_of(rect["position"]) != "Vector2":
		_fail("Rect2 does not recurse into its position: %s" % JSON.stringify(rect))

	var transform: Dictionary = values.serialize_value(Transform3D.IDENTITY)
	var basis: Dictionary = transform.get("basis", {})
	if _tag_of(transform) != "Transform3D":
		_fail("Transform3D tag: %s" % JSON.stringify(transform))
	elif not basis.has("x"):
		_fail("Transform3D lost its basis: %s" % JSON.stringify(transform))

	_check_serialize_containers()
	_check_serialize_objects()
	_check_serialize_plain()


func _check_serialize_containers() -> void:
	var nested: Variant = values.serialize_value([Vector2(1, 1), { "inner": Vector3(2, 2, 2) }])
	if not nested is Array:
		_fail("array shape: %s" % JSON.stringify(nested))
	else:
		var members: Array = nested
		if members.size() != 2:
			_fail("array shape: %s" % JSON.stringify(members))
		else:
			var inner: Dictionary = members[1]
			if _tag_of(members[0]) != "Vector2":
				_fail("array member: %s" % JSON.stringify(members))
			elif _tag_of(inner["inner"]) != "Vector3":
				_fail("nested dictionary member: %s" % JSON.stringify(members))


func _check_serialize_objects() -> void:
	# A Resource is also an Object, so the Resource branch must come first or the path is dropped.
	var resource: Resource = Resource.new()
	resource.resource_path = "res://thing.tres"
	var serialised: Dictionary = values.serialize_value(resource)
	if _tag_of(serialised) != "Resource":
		_fail("Resource tag: %s" % JSON.stringify(serialised))
	elif serialised.get("path", "") != "res://thing.tres":
		_fail("Resource path: %s" % JSON.stringify(serialised))

	var unsaved: Dictionary = values.serialize_value(Resource.new())
	if unsaved.has("path"):
		_fail("unsaved Resource claims a path: %s" % JSON.stringify(unsaved))

	if _tag_of(values.serialize_value(RefCounted.new())) != "Object":
		_fail("Object tag: %s" % JSON.stringify(values.serialize_value(RefCounted.new())))

	# Object-typed and empty is not the plain null below. A freed one never reaches the object
	# serialiser, because the call fails on the argument first.
	var holder: Node = Node.new()
	var nothing: Variant = holder.callv("find_child", ["nonesuch", true, false])
	if values.serialize_value(nothing) != null:
		_fail(
			"a method that answered nothing: %s" % JSON.stringify(values.serialize_value(nothing))
		)
	holder.free()

	var doomed: Node = Node.new()
	var stale: Variant = doomed
	doomed.free()
	if values.serialize_value(stale) != null:
		_fail("an object that has been freed: %s" % JSON.stringify(values.serialize_value(stale)))


func _check_serialize_plain() -> void:
	if values.serialize_value(null) != null:
		_fail("null")
	if values.serialize_value(42) != 42:
		_fail("passthrough int")
	if values.serialize_value("plain") != "plain":
		_fail("passthrough string")

	var no_bytes: Variant = values.serialize_value(PackedByteArray())
	if no_bytes != { "base64": "", "size": 0, "_type": "PackedByteArray" }:
		_fail("an empty PackedByteArray: %s" % JSON.stringify(no_bytes))
	elif values.deserialize_value(no_bytes) != PackedByteArray():
		_fail("an empty PackedByteArray back: %s" % str(values.deserialize_value(no_bytes)))


## Keys that are not text, through JSON and back. A 32-bit float is read back as its short
## decimal; a plain float is left alone, since shortening a 64-bit one would change it.
func _check_single_floats() -> void:
	var colour: Variant = values.serialize_value(Color(0.2, 0.4, 0.6, 1))
	if JSON.stringify(colour) != '{"_type":"Color","a":1.0,"b":0.6,"g":0.4,"r":0.2}':
		_fail("a colour reads as written: %s" % JSON.stringify(colour))
	var point: Variant = values.serialize_value(Vector2(0.1, -0.3))
	if (
		not OS.has_feature("double")
		and JSON.stringify(point) != '{"_type":"Vector2","x":0.1,"y":-0.3}'
	):
		_fail("a vector reads as written: %s" % JSON.stringify(point))
	var listed: Variant = values.serialize_value(PackedFloat32Array([0.1, 2.5]))
	if JSON.stringify(listed) != "[0.1,2.5]":
		_fail("a 32-bit array reads as written: %s" % JSON.stringify(listed))
	var widened: float = PackedFloat32Array([0.2])[0]
	if values.serialize_value(widened) != widened:
		_fail(
			"a plain float is not shortened: %s" % JSON.stringify(values.serialize_value(widened))
		)
	for held: float in [1.0 / 3.0, 16_777_217.0, 1.0e-30, -123456.789, 3.4e38]:
		var single: float = PackedFloat32Array([held])[0]
		var said: Variant = values.serialize_value(Color(single, 0, 0))
		var back: Variant = values.deserialize_value(said)
		var rebuilt: Color = back if back is Color else Color.TRANSPARENT
		if not back is Color or rebuilt.r != single:
			_fail("%s shortened is the same 32 bits: %s" % [str(held), JSON.stringify(said)])


func _check_keys() -> void:
	var keyed: Dictionary = { 1: "one", Vector2(1, 2): Vector2(3, 4) }
	var wire: String = JSON.stringify(values.serialize_value(keyed))
	var back: Variant = values.deserialize_value(JSON.parse_string(wire))
	if not back is Dictionary:
		_fail("keyed dictionary came back as %s from %s" % [str(back), wire])
		return
	var held: Dictionary = back
	if held.get(1) != "one" or held.get(Vector2(1, 2)) != Vector2(3, 4) or held.size() != 2:
		_fail("keyed dictionary round trip: sent %s, wire %s, back %s" % [keyed, wire, held])

	var texts: Variant = values.serialize_value({ "a": 1, &"b": 2 })
	if _tag_of(texts) != "":
		_fail("a dictionary keyed by text should stay plain: %s" % JSON.stringify(texts))

	var malformed: Dictionary = { "_type": "Dictionary", "entries": [[1]] }
	if values.deserialize_value(malformed) != malformed:
		_fail("entries that are not pairs should come back as they arrived")


func _check_deserialize() -> void:
	if values.deserialize_value(values.serialize_value(Vector2(1.5, -2.5))) != Vector2(1.5, -2.5):
		_fail("Vector2 round trip")
	if values.deserialize_value(values.serialize_value(Vector3(1, 2, 3))) != Vector3(1, 2, 3):
		_fail("Vector3 round trip")
	if values.deserialize_value(values.serialize_value(Vector2i(4, 5))) != Vector2i(4, 5):
		_fail("Vector2i round trip")
	if values.deserialize_value(values.serialize_value(Vector3i(6, 7, 8))) != Vector3i(6, 7, 8):
		_fail("Vector3i round trip")
	var deep: Dictionary = { "_type": "Vector2", "x": 1, "y": 2, "z": 3 }
	var deep_back: Variant = values.deserialize_value(deep)
	if typeof(deep_back) != TYPE_DICTIONARY or deep_back != deep:
		_fail("a Vector2 carrying a z should come back as it arrived, not as %s" % str(deep_back))
	var framed: Dictionary = {
		"_type": "Rect2", "position": { "x": 1, "y": 2 }, "size": { "x": 3, "y": 4 },
	}
	if values.deserialize_value(framed) != Rect2(1, 2, 3, 4):
		_fail("a Rect2 by its corners: %s" % str(values.deserialize_value(framed)))
	var counted: Dictionary = { "_type": "Rect2", "x": 1, "y": 2, "width": 3, "height": 4 }
	if values.deserialize_value(counted) != Rect2(1, 2, 3, 4):
		_fail("and by its four numbers: %s" % str(values.deserialize_value(counted)))
	var colour: Color = Color(0.25, 0.5, 0.75, 1)
	if values.deserialize_value(values.serialize_value(colour)) != colour:
		_fail("Color round trip")
	if values.deserialize_value({ "_type": "Color", "r": 1, "g": 0, "b": 0 }) != Color(1, 0, 0, 1):
		_fail("a Color without its alpha is opaque")
	if (
		values.deserialize_value(values.serialize_value(NodePath("Root/Child")))
		!= NodePath("Root/Child")
	):
		_fail("NodePath round trip")
	_check_deserialize_containers()


func _check_deserialize_containers() -> void:
	var rect: Rect2 = Rect2(Vector2(1, 2), Vector2(3, 4))
	if values.deserialize_value(values.serialize_value(rect)) != rect:
		_fail("Rect2 round trip: %s" % str(values.deserialize_value(values.serialize_value(rect))))

	var restored: Array = values.deserialize_value(
		values.serialize_value([Vector2(1, 1), { "inner": Vector3(2, 2, 2) }])
	)
	var restored_inner: Dictionary = restored[1]
	if restored[0] != Vector2(1, 1) or restored_inner["inner"] != Vector3(2, 2, 2):
		_fail("nested round trip: %s" % str(restored))

	if values.deserialize_value(null) != null:
		_fail("null")
	if values.deserialize_value(42) != 42:
		_fail("passthrough int")

	var tagged_inside: Dictionary = { "a": { "_type": "Vector2", "x": 9, "y": 9 } }
	var untagged: Dictionary = values.deserialize_value(tagged_inside)
	if untagged["a"] != Vector2(9, 9):
		_fail("untagged dictionary recursion: %s" % str(untagged))

	var unknown: Dictionary = { "_type": "Nonesuch", "x": 1 }
	if values.deserialize_value(unknown) != unknown:
		_fail("unknown tag: %s" % str(values.deserialize_value(unknown)))


## Every type the engine has, carried through JSON and back. JSON writes a value it cannot carry
## as its own text, so a type missing from the table came back unreadable. The walk uses the
## engine's type count, not a list kept here, and a type with no sample below fails.
func _check_every_type() -> void:
	for kind: int in range(TYPE_MAX):
		if DESCRIBED.has(kind):
			_check_described(kind)
			continue

		if not samples.has(kind):
			_fail("%s has no sample, so nothing says whether it survives JSON" % type_string(kind))
			continue
		var original: Variant = samples[kind]

		var carried: Variant = JSON.parse_string(
			JSON.stringify({ "v": values.serialize_value(original) })
		)
		var held: Dictionary = carried
		var rebuilt: Variant = type_convert(values.deserialize_value(held["v"]), kind)
		if var_to_str(rebuilt) != var_to_str(original):
			_fail(
				(
					"%s did not survive JSON: sent %s, wire %s, back %s"
					% [
						type_string(kind),
						var_to_str(original),
						JSON.stringify(held["v"]),
						var_to_str(rebuilt),
					]
				)
			)


## Infinity and NaN, bare and inside float-carrying shapes. The engine's JSON reads 1e99999 as
## infinity, so the walk above passes on a wire that loses them. So the wire is held to having
## neither.
func _check_non_finite() -> void:
	var cases: Array = [
		INF,
		-INF,
		NAN,
		Vector2(INF, 1),
		Rect2(0, 0, INF, 1),
		Color(NAN, 0, 0, 1),
		PackedFloat32Array([1.0, -INF]),
		PackedFloat64Array([NAN]),
		[INF, 2.5],
		{ "far": -INF },
	]
	for original: Variant in cases:
		var wire: String = JSON.stringify(values.serialize_value(original))
		if "1e99999" in wire or "null" in wire:
			_fail("%s crossed as %s, which the server reads as null" % [var_to_str(original), wire])
			continue
		var rebuilt: Variant = type_convert(
			values.deserialize_value(JSON.parse_string(wire)), typeof(original)
		)
		if var_to_str(rebuilt) != var_to_str(original):
			_fail(
				(
					"%s crossed as %s and came back %s"
					% [var_to_str(original), wire, var_to_str(rebuilt)]
				)
			)
	var unnamed: Variant = values.deserialize_value({ "_type": "float", "value": "lots" })
	if not unnamed is Dictionary:
		_fail("a float tag naming no number was built into %s" % var_to_str(unnamed))


## Whole numbers from 2^53 on, through the engine's JSON, which reads every number as a double and
## gives back a neighbour. Each side of the bound too, since the bound is the first shared number.
func _check_exact_ints() -> void:
	var cases: Array = [
		EXACT,
		-EXACT,
		EXACT + 1,
		EXACT - 1,
		(1 << 62) + 1,
		-(1 << 62) - 3,
		PackedInt64Array([(1 << 62) + 1, 5]),
		[(1 << 62) + 1],
		{ "seed": EXACT + 1 },
		rid_from_int64((1 << 62) + 9),
		rid_from_int64(81_604_378_624),
	]
	for original: Variant in cases:
		var wire: String = JSON.stringify(values.serialize_value(original))
		var rebuilt: Variant = type_convert(
			values.deserialize_value(JSON.parse_string(wire)), typeof(original)
		)
		if not _same(rebuilt, original):
			_fail(
				(
					"%s crossed as %s and came back %s"
					% [var_to_str(original), wire, var_to_str(rebuilt)]
				)
			)
	if values.serialize_value(EXACT - 1) != EXACT - 1:
		_fail("2^53 - 1 was tagged: %s" % JSON.stringify(values.serialize_value(EXACT - 1)))

	var counted: RefCounted = RefCounted.new()
	var described: Dictionary = JSON.parse_string(JSON.stringify(values.serialize_value(counted)))
	var id: Variant = values.deserialize_value(described["id"])
	if not id is int or id != counted.get_instance_id():
		_fail(
			(
				"a RefCounted's id %d came back %s"
				% [counted.get_instance_id(), JSON.stringify(described)]
			)
		)

	var by_hand: Variant = values.deserialize_value({ "_type": "RID", "id": 81_604_378_624.0 })
	if not _same(by_hand, rid_from_int64(81_604_378_624)):
		_fail("an RID tag with a number for its id was built into %s" % var_to_str(by_hand))
	var refused: Array = [
		{ "_type": "int", "value": "lots" },
		{ "_type": "int", "value": "007" },
		{ "_type": "int", "value": 2.5 },
		{ "_type": "int", "value": float(EXACT) * 4 },
		{ "_type": "RID", "id": 1.5 },
		{ "_type": "RID", "id": float(EXACT) * 4 },
	]
	for tag: Variant in refused:
		var built: Variant = values.deserialize_value(tag)
		if not built is Dictionary:
			_fail("%s was built into %s" % [JSON.stringify(tag), var_to_str(built)])

	# Untagged, {"value": 5} meant for another shape is not read as 5.
	var tagged_int: Variant = values.deserialize_value({ "_type": "int", "value": 5 })
	if not tagged_int is int or tagged_int != 5:
		_fail("an int tag holding 5 came back %s" % var_to_str(tagged_int))
	var untagged: Variant = values.fitted({ "value": 5 }, TYPE_INT)
	if untagged is int:
		_fail('{"value": 5} fitted to an int was read as %d' % untagged)

	var digits: Variant = values.fitted(str((1 << 62) + 1), TYPE_INT)
	if not digits is int or digits != (1 << 62) + 1:
		_fail("digits fitted to an int came back %s" % var_to_str(digits))
	if GdhSerialisation.inexact(float(EXACT) + 2, TYPE_INT).is_empty():
		_fail("a number past 2^53 for an int was not refused")
	if not GdhSerialisation.inexact(float(EXACT) - 1, TYPE_INT).is_empty():
		_fail("2^53 - 1 for an int was refused")


func _same(a: Variant, b: Variant) -> bool:
	if a is RID and b is RID:
		var first: RID = a
		var second: RID = b
		return first.get_id() == second.get_id()
	return typeof(a) == typeof(b) and var_to_str(a) == var_to_str(b)


## Described rather than rebuilt: the answer must be a tagged description, not the engine's own
## text.
func _check_described(kind: int) -> void:
	if not samples.has(kind):
		_fail("%s has no sample" % type_string(kind))
		return
	var original: Variant = samples[kind]
	var serialised: Variant = values.serialize_value(original)
	if not serialised is Dictionary:
		_fail("%s flattened to %s" % [type_string(kind), JSON.stringify(serialised)])
		return
	var described: Dictionary = serialised
	if str(described.get("_type", "")).is_empty():
		_fail("%s came back untagged: %s" % [type_string(kind), JSON.stringify(described)])


## One value per type, chosen so a serialiser answering with a default is caught. One table rather
## than a branch per type, which would be forty exits from one function.
func _samples() -> Dictionary:
	return {
		TYPE_NIL: null,
		TYPE_BOOL: true,
		TYPE_INT: 42,
		TYPE_FLOAT: 1.5,
		TYPE_STRING: "text",
		TYPE_VECTOR2: Vector2(1.5, -2.5),
		TYPE_VECTOR2I: Vector2i(3, -4),
		TYPE_RECT2: Rect2(1, 2, 3, 4),
		TYPE_RECT2I: Rect2i(5, 6, 7, 8),
		TYPE_VECTOR3: Vector3(1, 2, 3),
		TYPE_VECTOR3I: Vector3i(4, 5, 6),
		TYPE_TRANSFORM2D: Transform2D(Vector2(1, 2), Vector2(3, 4), Vector2(5, 6)),
		TYPE_VECTOR4: Vector4(1, 2, 3, 4),
		TYPE_VECTOR4I: Vector4i(5, 6, 7, 8),
		TYPE_PLANE: Plane(Vector3(0, 1, 0), 3.5),
		TYPE_QUATERNION: Quaternion(0.1, 0.2, 0.3, 0.9),
		TYPE_AABB: AABB(Vector3(1, 2, 3), Vector3(4, 5, 6)),
		TYPE_BASIS: Basis(Vector3(1, 2, 3), Vector3(4, 5, 6), Vector3(7, 8, 9)),
		TYPE_TRANSFORM3D:
		Transform3D(Basis(Vector3(1, 2, 3), Vector3(4, 5, 6), Vector3(7, 8, 9)), Vector3(9, 8, 7)),
		TYPE_PROJECTION:
		Projection(
			Vector4(1, 2, 3, 4), Vector4(5, 6, 7, 8), Vector4(9, 1, 2, 3), Vector4(4, 5, 6, 7)
		),
		TYPE_COLOR: Color(0.25, 0.5, 0.75, 0.5),
		TYPE_STRING_NAME: &"walk",
		TYPE_NODE_PATH: NodePath("Root/Child"),
		TYPE_DICTIONARY: { "where": Vector2(1, 2) },
		TYPE_ARRAY: [Vector2(1, 2), "plain"],
		TYPE_PACKED_BYTE_ARRAY: PackedByteArray([1, 2, 250]),
		TYPE_PACKED_INT32_ARRAY: PackedInt32Array([1, -2]),
		TYPE_PACKED_INT64_ARRAY: PackedInt64Array([3, -4]),
		TYPE_PACKED_FLOAT32_ARRAY: PackedFloat32Array([1.5, -2.5]),
		TYPE_PACKED_FLOAT64_ARRAY: PackedFloat64Array([3.5, -4.5]),
		TYPE_PACKED_STRING_ARRAY: PackedStringArray(["a", "b"]),
		TYPE_PACKED_VECTOR2_ARRAY: PackedVector2Array([Vector2(1, 2), Vector2(3, 4)]),
		TYPE_PACKED_VECTOR3_ARRAY: PackedVector3Array([Vector3(1, 2, 3)]),
		TYPE_PACKED_COLOR_ARRAY: PackedColorArray([Color(1, 0, 0, 1)]),
		TYPE_PACKED_VECTOR4_ARRAY: PackedVector4Array([Vector4(1, 2, 3, 4)]),
		TYPE_OBJECT: RefCounted.new(),
		TYPE_RID: RID(),
		TYPE_CALLABLE: Callable(self, "_samples"),
		TYPE_SIGNAL: Signal(self, "process_frame"),
	}
