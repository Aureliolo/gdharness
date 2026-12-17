extends RefCounted

const GdhCallErrors = preload("call_errors.gd")
const GdhRead = preload("reading.gd")
const GdhSerialisation = preload("serialisation.gd")
const GdhValues = preload("runtime_values.gd")
const READ_MARK: String = "path read"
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
const READS_ONLY: String = (
	", and a path, which a wait reads every frame, only calls methods that read"
)


static func walk_to(node: Object, node_path: String, reaching: String) -> Dictionary:
	var parts: PackedStringArray = steps_of(reaching)
	var holder: Variant = node
	var called: String = node_path
	var chain: Array[Dictionary] = []
	for step: int in parts.size() - 1:
		var named: String = parts[step]
		if not can_read(holder, named):
			return { "type": "error", "message": nothing_there(holder, named, called) }
		chain.append({ "holder": holder, "named": named, "called": called })
		holder = read_under(holder, named)
		called = "%s:%s" % [called, named]
		if not can_hold(holder):
			var wanted: String = parts[step + 1]
			return {
				"type": "error",
				"message":
				(
					"%s holds %s, which has nothing to read %s off"
					% [called, type_string(typeof(holder)), wanted]
				),
			}
	return { "holder": holder, "name": parts[parts.size() - 1], "called": called, "chain": chain }


static func object_at(root: Node, node: Node, node_path: String, given: Variant) -> Dictionary:
	var named: Variant = given
	if given is Dictionary:
		var record: Dictionary = given
		var tag: String = str(record.get("_type", ""))
		var filed: bool = (
			tag == "Resource"
			or (ClassDB.class_exists(tag) and ClassDB.is_parent_class(tag, "Resource"))
		)
		if not ((tag == "Node" or filed) and record.get("path") is String):
			return { "message": _no_path_in(record) }
		named = record["path"]
		if filed and tag != "Resource":
			return _resource_of_class(str(named), tag)
	var path: String = named
	if path.begins_with("res://") or path.begins_with("uid://"):
		return _resource_at(path)
	var start: Node = node
	var start_path: String = node_path
	var reaching: String = path
	if path.begins_with("/"):
		var colon: int = path.find(":")
		start_path = path if colon == -1 else path.substr(0, colon)
		var standing: Dictionary = GdhValues.node_at(root, start_path)
		if standing.has("message"):
			return { "message": str(standing["message"]) }
		start = standing["node"]
		if colon == -1:
			return { "object": start }
		reaching = path.substr(colon + 1)
	if reaching.is_empty():
		return { "message": "%s names nothing past the node" % path }
	var reached: Dictionary = walk_to(start, start_path, reaching)
	if reached.has("message"):
		return { "message": str(reached["message"]) }
	var holder: Variant = reached["holder"]
	var name: String = reached["name"]
	if not can_read(holder, name):
		return { "message": nothing_there(holder, name, str(reached["called"])) }
	var value: Variant = read_under(holder, name)
	if not value is Object or not is_instance_valid(value):
		return {
			"message":
			"%s:%s holds %s, not an object" % [reached["called"], name, type_string(typeof(value))],
		}
	return { "object": value }


static func _no_path_in(record: Dictionary) -> String:
	if record.has("id"):
		return (
			"an object is named by its path, not by the record runtime_inspect answered with:"
			+ " its id does not survive the trip as a number"
		)
	var sort: String = str(record.get("_type", record.get("class", "")))
	if sort.is_empty():
		return (
			"an object is named by its path, or a resource by the res:// path of its file, and a"
			+ " dictionary names neither. An engine object that is neither a node nor a resource,"
			+ ' such as PhysicsPointQueryParameters2D, is built from {"_type": its class, and its'
			+ " properties}"
		)
	if ClassDB.class_exists(sort) and ClassDB.is_parent_class(sort, "Node"):
		return (
			"a node is named by its path, such as /root/Main/Player, and the %s given has none"
			% sort
		)
	return (
		(
			"a resource is named by the res:// path of its file, and the %s given has none. A"
			+ " resource built into a scene has no path. The call builds a resource from its"
			+ " properties only inside an object it builds, such as a"
			+ " PhysicsShapeQueryParameters2D's shape. resource_edit create writes a %s to a"
			+ " .tres file. Pass that file's res:// path here"
		)
		% [sort, sort]
	)


static func _resource_at(path: String) -> Dictionary:
	if path.contains("::"):
		return {
			"message":
			(
				"%s is a resource built into %s, and only that file can refer to it"
				% [path, path.get_slice("::", 0)]
			),
		}
	if not ResourceLoader.exists(path):
		if path.begins_with("res://") and FileAccess.file_exists(path):
			return {
				"message":
				(
					(
						"%s is there, but it has never been imported, so the game has no resource "
						+ "to load from it. project_import reimport with resourcePath %s imports it"
					)
					% [path, path]
				),
			}
		return { "message": "No resource at %s" % path }
	var loaded: Resource = load(path)
	if loaded == null:
		return { "message": "%s did not load. The game's output says why" % path }
	return { "object": loaded }


static func _resource_of_class(path: String, tag: String) -> Dictionary:
	if not (path.begins_with("res://") or path.begins_with("uid://")):
		return {
			"message":
			"a resource is named by the res:// path of its file, and %s is not one" % path,
		}
	var found: Dictionary = _resource_at(path)
	if found.has("object"):
		var loaded: Resource = found["object"]
		if not loaded.is_class(tag):
			return {
				"message":
				"%s holds a %s, not the %s given" % [path, loaded.get_class(), tag],
			}
	return found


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


static func nothing_under(holder: Variant, named: String, called: String) -> String:
	return "" if can_read(holder, named, false) else nothing_there(holder, named, called)


static func can_read(holder: Variant, named: String, counting_children: bool = true) -> bool:
	var method: String = method_of(named)
	var given: Dictionary = arguments_of(named) if not method.is_empty() else { "args": [] }
	if given.has("message"):
		return false
	var args: Array = given["args"]
	if holder is Array:
		var items: Array = holder
		if not method.is_empty():
			return (
				args.is_empty()
				and method in LIST_CALLS
				and not (items.is_empty() and method in NEEDS_AN_ELEMENT)
			)
		return _index_in(named, items.size()) != -1
	if packed(holder):
		if not method.is_empty():
			return args.is_empty() and method in packed_calls(holder)
		return _index_in(named, len(holder)) != -1
	if textual(holder):
		return args.is_empty() and method in STRING_CALLS
	if holder is Dictionary:
		var map: Dictionary = holder
		if not method.is_empty():
			return args.is_empty() and method in MAP_CALLS
		return not _key_in(map, named).is_empty()
	if composite(holder):
		if not method.is_empty():
			return args.is_empty() and method in value_calls(holder)
		return named in GdhSerialisation.components_of(holder)
	if holder is Object:
		var object: Object = holder
		if not method.is_empty():
			return (
				call_refused(object, method, "", args.size()).is_empty()
				and (not counting_children or _child_gone(object, method, args).is_empty())
			)
		return _has_property(object, named) or not constant_of(object, named).is_empty()
	return false


static func _child_gone(object: Object, method: String, args: Array) -> String:
	if method != "get_child" or not object is Node or args.is_empty() or args.size() > 2:
		return ""
	if not args[0] is int or (args.size() == 2 and not args[1] is bool):
		return ""
	var node: Node = object
	var internal: bool = args.size() == 2 and args[1]
	var count: int = node.get_child_count(internal)
	var index: int = args[0]
	if index >= -count and index < count:
		return ""
	return "has %d %s" % [count, "child" if count == 1 else "children"]


static func _key_in(map: Dictionary, named: String) -> Array:
	var word: String = key_written(named)
	var spellings: Array = [word, StringName(word)]
	if word.is_valid_int():
		spellings.append(int(word))
	if word.is_valid_float():
		spellings.append(float(word))
	var typed: int = map.get_typed_key_builtin() if map.is_typed_key() else TYPE_NIL
	for key: Variant in spellings:
		if typed != TYPE_NIL and typeof(key) != typed:
			continue
		if map.has(key):
			return [key]
	return []


static func key_written(named: String) -> String:
	if named.length() < 2 or not named.begins_with('"') or not named.ends_with('"'):
		return named
	var parsed: Variant = GdhRead.json_or_null(named)
	if not parsed is String:
		return named
	var text: String = parsed
	return text


static func step_naming(key: Variant) -> String:
	var text: String = str(key)
	if not (key is String or key is StringName):
		return text
	if text.is_empty():
		return JSON.stringify(text)
	for character: String in [":", "(", ")", '"']:
		if text.contains(character):
			return JSON.stringify(text)
	return text


static func steps_of(reaching: String) -> PackedStringArray:
	var steps: PackedStringArray = []
	var step: String = ""
	var depth: int = 0
	var quoted: bool = false
	var escaped: bool = false
	for character: String in reaching:
		if quoted:
			if escaped:
				escaped = false
			elif character == "\\":
				escaped = true
			elif character == '"':
				quoted = false
		elif character == '"':
			quoted = true
		elif character == "(":
			depth += 1
		elif character == ")":
			depth = maxi(depth - 1, 0)
		elif character == ":" and depth == 0:
			var _kept: bool = steps.push_back(step)
			step = ""
			continue
		step += character
	var _last: bool = steps.push_back(step)
	return steps


static func method_of(named: String) -> String:
	if not named.ends_with(")"):
		return ""
	var opened: int = named.find("(")
	if opened < 1:
		return ""
	var method: String = named.substr(0, opened)
	return method if method.is_valid_ascii_identifier() else ""


static func arguments_of(named: String) -> Dictionary:
	var inside: String = (
		named.substr(named.find("(") + 1, named.length() - named.find("(") - 2).strip_edges()
	)
	if inside.is_empty():
		return { "args": [] }
	var parsed: Variant = GdhRead.json_or_null("[%s]" % inside)
	if not parsed is Array:
		return { "message": _not_literals(named) }
	var args: Array = []
	for given: Variant in parsed:
		if given is float:
			var number: float = given
			if number == floorf(number) and absf(number) < 9.0e15:
				args.append(int(number))
			else:
				args.append(number)
		elif given == null or given is String or given is bool:
			args.append(given)
		else:
			return { "message": _not_literals(named) }
	return { "args": args }


static func _not_literals(named: String) -> String:
	return (
		(
			"%s: a path gives a call literal arguments only, words in double quotes, numbers, "
			+ "true, false or null. runtime_invoke call takes arguments of any type, such as "
			+ 'a Vector2i as {"x": 0, "y": 1}'
		)
		% named
	)


static func _arity(object: Object, method: String) -> Dictionary:
	for entry: Dictionary in GdhValues.methods_of(object):
		if str(entry.get("name", "")) != method:
			continue
		var params: Array = entry.get("args", [])
		var defaults: Array = entry.get("default_args", [])
		var flags: int = entry.get("flags", 0)
		return {
			"least": params.size() - defaults.size(),
			"most": params.size(),
			"any_more": flags & METHOD_FLAG_VARARG != 0,
		}
	return {}


static func call_refused(
	object: Object, method: String, called_as: String, given: int = 0
) -> String:
	var arity: Dictionary = _arity(object, method)
	if arity.is_empty():
		return with_methods_offered("%s has no method %s" % [called_as, method], object, method)
	var least: int = arity["least"]
	var most: int = arity["most"]
	var any_more: bool = arity["any_more"]
	var scripted: Dictionary = _script_method(object, method)
	if not scripted.is_empty() and (given > 0 or least > 0):
		var why: String = (
			"since nothing marks one as only reading%s. runtime_invoke call takes them" % READS_ONLY
		)
		return (
			"%s.%s is the game's own and a path gives a game's method no arguments, %s"
			% [called_as, method, why]
		)
	if given < least or (given > most and not any_more):
		var takes: String = "%d" % least
		if any_more:
			takes = "at least %d" % least
		elif most != least:
			takes = "%d to %d" % [least, most]
		return (
			'%s.%s takes %s argument%s and the path gives it %d, in the brackets as in %s("name")'
			% [called_as, method, takes, "" if takes == "1" else "s", given, method]
		)
	if not scripted.is_empty():
		var returned: Dictionary = scripted.get("return", {})
		var usage: int = returned.get("usage", 0)
		var type: int = returned.get("type", TYPE_NIL)
		if type == TYPE_NIL and usage & PROPERTY_USAGE_NIL_IS_VARIANT == 0:
			return (
				"%s.%s is declared -> void, so it does something rather than answering%s"
				% [called_as, method, READS_ONLY]
			)
		return ""
	if _native_flags(object, method) & METHOD_FLAG_CONST == 0:
		return (
			"%s.%s is not one the engine marks as only reading%s. runtime_invoke call calls it"
			% [called_as, method, READS_ONLY]
		)
	return ""


static func with_methods_offered(said: String, object: Object, method: String) -> String:
	var own: Array[String] = []
	var attached: Variant = object if object is Script else object.get_script()
	if attached is Script:
		var script: Script = attached
		for entry: Dictionary in script.get_script_method_list():
			var name: String = str(entry.get("name", ""))
			var flags: int = entry.get("flags", 0)
			var callable: bool = not object is Script or flags & METHOD_FLAG_STATIC
			if callable and not name.begins_with("@") and not name.is_empty() and not own.has(name):
				own.append(name)
	var every: Array[String] = own.duplicate()
	for entry: Dictionary in GdhValues.methods_of(object):
		var name: String = str(entry.get("name", ""))
		if not name.begins_with("@") and not every.has(name):
			every.append(name)
	var close: PackedStringArray = GdhRead.nearest(method, PackedStringArray(every))
	if not close.is_empty():
		return GdhRead.nearest_told(said, close)
	if own.is_empty():
		return said
	own.sort()
	var offered: String = "Its static functions are" if object is Script else "Its script declares"
	return "%s %s %s" % [GdhRead.ended(said), offered, ", ".join(PackedStringArray(own))]


static func _script_method(object: Object, method: String) -> Dictionary:
	var attached: Variant = object.get_script()
	if not attached is Script:
		return {}
	var script: Script = attached
	for entry: Dictionary in script.get_script_method_list():
		if str(entry.get("name", "")) == method:
			return entry
	return {}


static func _native_flags(object: Object, method: String) -> int:
	for entry: Dictionary in GdhValues.methods_of(object):
		if str(entry.get("name", "")) == method:
			var flags: int = entry.get("flags", 0)
			return flags
	return 0


static func write(holder: Variant, named: String, value: Variant) -> Variant:
	if holder is Array:
		var items: Array = holder
		items[_index_in(named, items.size())] = value
		return holder
	if packed(holder):
		var list: Variant = holder
		list[_index_in(named, len(holder))] = value
		return holder
	if holder is Dictionary:
		var map: Dictionary = holder
		map[_key_in(map, named)[0]] = value
		return holder
	if composite(holder):
		var changed: Variant = holder
		changed[named] = value
		return changed
	var object: Object = holder
	object.set(named, value)
	return holder


static func unwritable_copy(chain: Array[Dictionary]) -> String:
	for index: int in range(chain.size() - 1, -1, -1):
		var link: Dictionary = chain[index]
		var named: String = link["named"]
		if not method_of(named).is_empty():
			return (
				(
					"%s:%s is what a call answered, a copy the game keeps nowhere, so a part of it "
					+ "is not a place to write"
				)
				% [link["called"], named]
			)
		if not composite(link["holder"]):
			return ""
	return ""


static func write_back(chain: Array[Dictionary], changed: Variant) -> void:
	var value: Variant = changed
	for index: int in range(chain.size() - 1, -1, -1):
		var link: Dictionary = chain[index]
		var holder: Variant = link["holder"]
		value = write(holder, str(link["named"]), value)
		if not composite(holder):
			return


static func read_under(holder: Variant, named: String) -> Variant:
	if (
		(
			holder is Array
			or holder is Dictionary
			or packed(holder)
			or composite(holder)
			or textual(holder)
		)
		and not method_of(named).is_empty()
	):
		return Callable.create(holder, method_of(named)).call()
	if holder is Array:
		var items: Array = holder
		return items[_index_in(named, items.size())]
	if packed(holder):
		var list: Variant = holder
		return list[_index_in(named, len(holder))]
	if holder is Dictionary:
		var map: Dictionary = holder
		return map[_key_in(map, named)[0]]
	if composite(holder):
		return holder[named]
	var object: Object = holder
	var method: String = method_of(named)
	if not method.is_empty():
		var args: Array = arguments_of(named)["args"]
		return _called_reading(object, method, args)
	if is_constant(object, named):
		return constant_of(object, named)[0]
	var caught: GdhCallErrors = GdhCallErrors.new()
	OS.add_logger(caught)
	var got: Variant = object.get(named)
	_keep_reports(caught)
	return got


static func _called_reading(object: Object, method: String, args: Array) -> Variant:
	if not _child_gone(object, method, args).is_empty():
		return null
	var caught: GdhCallErrors = GdhCallErrors.new()
	OS.add_logger(caught)
	var answer: Variant = object.callv(method, args)
	_keep_reports(caught)
	return answer


static func _keep_reports(caught: GdhCallErrors) -> void:
	OS.remove_logger(caught)
	var reported: Array[String] = caught.errors()
	if reported.is_empty():
		return
	caught.announce(READ_MARK)
	for text: String in reported:
		GdhCallErrors.note(text)


static func _index_in(named: String, size: int) -> int:
	if not named.is_valid_int():
		return -1
	var index: int = int(named)
	if index < 0:
		index += size
	return index if index >= 0 and index < size else -1


static func nothing_there(holder: Variant, named: String, called_as: String) -> String:
	var container_call: String = method_of(named)
	var given: Dictionary = arguments_of(named) if not container_call.is_empty() else { "args": [] }
	if given.has("message"):
		return "%s:%s" % [called_as, given["message"]]
	var given_args: Array = given["args"]
	var given_count: int = given_args.size()
	if holder is Array:
		var items: Array = holder
		if container_call in NEEDS_AN_ELEMENT and items.is_empty():
			return "%s is an empty list, so it has no %s" % [called_as, named]
		if not container_call.is_empty():
			return container_calls_refused(called_as, "a list", container_call, given_count)
		return "%s is a list of %d, so there is no %s in it" % [called_as, items.size(), named]
	if packed(holder):
		if not container_call.is_empty():
			return container_calls_refused(
				called_as, "a packed list", container_call, given_count, packed_calls(holder)
			)
		return (
			"%s is a packed list of %d, so there is no %s in it" % [called_as, len(holder), named]
		)
	if textual(holder):
		if container_call.is_empty():
			return (
				(
					"%s is a string, so a path makes only calls on it, which read it and take no "
					+ "arguments: %s"
				)
				% [called_as, "(), ".join(STRING_CALLS) + "()"]
			)
		return container_calls_refused(
			called_as, "a string", container_call, given_count, STRING_CALLS
		)
	if holder is Dictionary:
		if not container_call.is_empty():
			return container_calls_refused(called_as, "a map", container_call, given_count)
		var map: Dictionary = holder
		return _no_key(map, named, called_as)
	if composite(holder):
		return _nothing_in_value(holder, named, called_as, container_call, given_count)
	if not holder is Object:
		return (
			"%s is %s, which has nothing to read %s off"
			% [called_as, type_string(typeof(holder)), named]
		)
	var object: Object = holder
	var method: String = method_of(named)
	if not method.is_empty():
		return _method_step_refused(object, named, called_as, given_args)
	return _no_property(object, named, called_as)


static func _method_step_refused(
	object: Object, named: String, called_as: String, given_args: Array
) -> String:
	var method: String = method_of(named)
	var refused: String = call_refused(object, method, called_as, given_args.size())
	if not refused.is_empty():
		return refused
	var gone: String = _child_gone(object, method, given_args)
	return "" if gone.is_empty() else "%s %s, so it has no %s" % [called_as, gone, named]


static func _no_property(object: Object, named: String, called_as: String) -> String:
	if object.has_method(named):
		return (
			"%s has no property %s. It has a method of that name, which a path calls as %s()"
			% [called_as, named, named]
		)
	for getter: String in ["get_" + named, "is_" + named]:
		if object.has_method(getter) and object.get_method_argument_count(getter) == 0:
			return (
				"%s has no property %s. It has the method %s, which a path calls as %s() to read it"
				% [called_as, named, getter, getter]
			)
	return GdhRead.near_property("%s has no property %s" % [called_as, named], object, named)


static func _no_key(map: Dictionary, named: String, called_as: String) -> String:
	var keys: Array = map.keys()
	var word: String = key_written(named)
	for key: Variant in keys:
		if str(key) == word:
			return (
				"%s has a key that reads %s, but it is %s, which a path step cannot name"
				% [called_as, named, type_string(typeof(key))]
			)
	var some: Array[String] = []
	for key: Variant in keys.slice(0, 8):
		some.append(step_naming(key))
	var rest: String = ""
	if keys.size() > 8:
		rest = " and %d more" % [keys.size() - 8]
	return "%s has no key %s. It is keyed by %s%s" % [called_as, named, ", ".join(some), rest]


static func _nothing_in_value(
	holder: Variant, named: String, called_as: String, container_call: String, given_count: int
) -> String:
	var kind: String = type_string(typeof(holder))
	var sort: String = GdhRead.with_article(kind)
	var has: String = ", ".join(GdhSerialisation.components_of(holder))
	if container_call.is_empty():
		return "%s is %s, so it has no %s. It has %s" % [called_as, sort, named, has]
	var calls: Array = value_calls(holder)
	if given_count > 0 and container_call in calls:
		return (
			"%s is %s, and a path calls %s() on one with no arguments"
			% [called_as, sort, container_call]
		)
	var spelled: Array[String] = []
	for each: Variant in calls:
		spelled.append(str(each) + "()")
	return (
		(
			"%s is %s, and %s() is not one of the calls a path makes on one, which read it"
			+ " and take no arguments: %s. Its components are %s"
		)
		% [called_as, sort, container_call, ", ".join(spelled), has]
	)


static func container_calls_refused(
	called_as: String, sort: String, method: String, given: int = 0, made: Array[String] = []
) -> String:
	var calls: Array[String] = MAP_CALLS
	if not made.is_empty():
		calls = made
	elif sort == "a list":
		calls = LIST_CALLS
	if given > 0 and method in calls:
		return (
			"%s is %s, and a path calls %s() on one with no arguments" % [called_as, sort, method]
		)
	var spelled: Array[String] = []
	for each: String in calls:
		spelled.append(each + "()")
	return (
		(
			"%s is %s, and %s() is not one of the calls a path makes on one, which read it and "
			+ "take no arguments: %s"
		)
		% [called_as, sort, method, ", ".join(spelled)]
	)


static func _has_property(holder: Object, named: String) -> bool:
	for entry: Dictionary in holder.get_property_list():
		if str(entry["name"]) == named:
			return true
	return false


static func constant_of(holder: Variant, named: String) -> Array:
	if not holder is Object:
		return []
	var object: Object = holder
	var attached: Variant = object.get_script()
	if not attached is Script:
		return []
	var script: Script = attached
	while script != null:
		var constants: Dictionary = script.get_script_constant_map()
		if constants.has(named):
			return [constants[named]]
		script = script.get_base_script()
	return []


static func is_constant(holder: Variant, named: String) -> bool:
	if not holder is Object:
		return false
	var object: Object = holder
	return not _has_property(object, named) and not constant_of(object, named).is_empty()
