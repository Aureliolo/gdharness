@tool
extends "value_parsing.gd"

const GdhPropertyPaths = preload("property_paths.gd")


func cannot_hold(
	holder: String, property: String, value: Variant, expected_type: int, elements: Array = []
) -> String:
	var held: String = type_string(expected_type)
	var cost: String = " Setting it would save a different value than the one asked for."
	if not GdhDeserialisation.acceptable(value, expected_type):
		var shape: String = "%s.%s is %s and the value given is %s, which cannot become one."
		var remedy: String = GdhShapes.remedy(value, expected_type)
		return shape % [holder, property, held, GdhShapes.kind(value)] + remedy + cost

	var element: int = GdhRead.as_int(PACKED_ELEMENTS.get(expected_type, TYPE_NIL), TYPE_NIL)
	if expected_type == TYPE_ARRAY and not elements.is_empty():
		element = GdhRead.as_int(elements[0], TYPE_NIL)
	if element != TYPE_NIL and value is Array:
		var items: Array = value
		for index: int in items.size():
			if not GdhDeserialisation.acceptable(items[index], element):
				var shape: String = "%s.%s is %s and item %d of the list given is %s, not %s."
				var named: Array = [
					holder,
					property,
					held,
					index,
					GdhShapes.kind(items[index]),
					type_string(element),
				]
				return shape % named + GdhShapes.remedy(items[index], element) + cost
			var inner: int = GdhRead.as_int(PACKED_ELEMENTS.get(element, TYPE_NIL), TYPE_NIL)
			if inner == TYPE_NIL or not items[index] is Array:
				continue
			var points: Array = items[index]
			for at: int in points.size():
				if not GdhDeserialisation.acceptable(points[at], inner):
					var nested: String = (
						"%s.%s holds lists of %s, and item %d of list %d given is %s, not %s."
					)
					var said: Array = [
						holder,
						property,
						type_string(inner),
						at,
						index,
						GdhShapes.kind(points[at]),
						type_string(inner),
					]
					return nested % said + GdhShapes.remedy(points[at], inner) + cost
	if expected_type == TYPE_DICTIONARY and elements.size() == 2 and value is Dictionary:
		var entries: Dictionary = value
		var key_type: int = GdhRead.as_int(elements[0], TYPE_NIL)
		var value_type: int = GdhRead.as_int(elements[1], TYPE_NIL)
		for key: Variant in entries:
			if not GdhDeserialisation.acceptable(key, key_type):
				var shape: String = "%s.%s has %s keys, and %s is not one."
				return shape % [holder, property, type_string(key_type), shown(key)] + cost
			var entry: Variant = entries[key]
			if not GdhDeserialisation.acceptable(entry, value_type):
				var shape: String = "%s.%s holds %s values, and the one given for %s is %s."
				var named: Array = [
					holder, property, type_string(value_type), shown(key), shown(entry),
				]
				return shape % named + GdhShapes.remedy(entry, value_type) + cost
	return ""


func value_for(target: Object, declared: Dictionary, raw: Variant) -> Array:
	var value: Array = _value_as(target, declared, raw)
	if value[0]:
		return value
	var property: String = str(declared.get("name", ""))
	var held: int = typeof(target.get(property)) if property in target else TYPE_NIL
	var numbers: Array[int] = [TYPE_BOOL, TYPE_INT, TYPE_FLOAT]
	var expected: int = GdhRead.as_int(declared.get("type", TYPE_NIL), TYPE_NIL)
	if held in [TYPE_NIL, TYPE_OBJECT, expected] or (held in numbers and expected in numbers):
		return value
	var as_held: Array = _value_as(target, { "name": property, "type": held }, raw)
	return as_held if as_held[0] else value


func _value_as(target: Object, declared: Dictionary, raw: Variant) -> Array:
	var property: String = str(declared.get("name", ""))
	var expected_type: int = GdhRead.as_int(declared.get("type", TYPE_NIL), TYPE_NIL)
	var hint: int = GdhRead.as_int(declared.get("hint", PROPERTY_HINT_NONE))
	if expected_type == TYPE_OBJECT and hint == PROPERTY_HINT_NODE_TYPE:
		return _node_reference(target, property, raw)
	if expected_type == TYPE_INT and hint == PROPERTY_HINT_ENUM and typeof(raw) == TYPE_STRING:
		var by_name: Array = GdhDeclared.enum_by_name(
			target, declared, str(raw), GdhPropertyPaths.class_called(target)
		)
		if by_name[0] or not str(by_name[1]).is_empty():
			return by_name

	var value: Variant = null
	if expected_type == TYPE_OBJECT and typeof(raw) == TYPE_STRING:
		var found: Array = _resource_at(str(raw), property)
		if not found[0]:
			return found
		value = found[1]
	else:
		var parsed: Array = _parse_plain(target, declared, raw)
		if not parsed[0]:
			return parsed
		value = parsed[1]
	if value is Object:
		var held: Object = value
		var wrong: String = _wrong_class(held, declared)
		if not wrong.is_empty():
			return [false, wrong]
	return [true, value]


func _parse_plain(target: Object, declared: Dictionary, raw: Variant) -> Array:
	var property: String = str(declared.get("name", ""))
	var expected_type: int = GdhRead.as_int(declared.get("type", TYPE_NIL), TYPE_NIL)
	if expected_type == TYPE_NIL and raw is float and target.get(property) is float:
		expected_type = TYPE_FLOAT
	var elements: Array = _elements_declared(target, declared)
	if GdhShapes.fraction(raw, expected_type, elements):
		return [false, _fraction_refusal(target, property, raw)]
	var rounded: String = GdhDeserialisation.inexact(raw, expected_type)
	if not rounded.is_empty():
		return [
			false,
			"%s.%s holds int: %s." % [GdhPropertyPaths.class_called(target), property, rounded],
		]
	_refused = ""
	var value: Variant = parse(raw, expected_type, elements)
	if not _refused.is_empty():
		return [false, _refused]
	if expected_type == TYPE_ARRAY and elements == [TYPE_OBJECT] and value is Array:
		var listed: Array = value
		return _object_list(target, declared, listed)
	if expected_type == TYPE_DICTIONARY and elements.size() == 2 and value is Dictionary:
		if GdhRead.as_int(elements[1], TYPE_NIL) == TYPE_OBJECT:
			var mapped: Dictionary = value
			return _object_entries(target, declared, mapped)
	var refusal: String = cannot_hold(
		GdhPropertyPaths.class_called(target), property, value, expected_type, elements
	)
	if not refusal.is_empty():
		return [false, refusal]
	return [true, value]


func _elements_declared(target: Object, declared: Dictionary) -> Array:
	var property: String = str(declared.get("name", ""))
	var expected_type: int = GdhRead.as_int(declared.get("type", TYPE_NIL), TYPE_NIL)
	var elements: Array = GdhDeclared.elements_of(declared)
	if elements.is_empty() and expected_type == TYPE_ARRAY:
		var current: Variant = target.get(property)
		if current is Array:
			var typed: Array = current
			if typed.is_typed() and typed.get_typed_builtin() != TYPE_OBJECT:
				elements = [typed.get_typed_builtin()]
	return elements


func _node_reference(target: Object, property: String, raw: Variant) -> Array:
	if raw == null:
		return [true, null]
	var node: Node = target as Node
	if node == null:
		return [false, "%s holds a node, and only a node can hold one." % property]
	var rebuilt: Variant = deserialiser.deserialize_value(raw)
	var path: NodePath = NodePath()
	if rebuilt is NodePath:
		path = rebuilt
	elif typeof(raw) == TYPE_STRING and not str(raw).contains("://"):
		path = NodePath(str(raw))
	else:
		return [
			false,
			(
				(
					"%s holds a node, and takes the path to it from the node being set, such as "
					+ '"../Player", not %s.'
				)
				% [property, shown(raw)]
			),
		]
	var found: Node = node.get_node_or_null(path)
	if found == null:
		return [
			false,
			"%s names %s, and there is no node at that path from %s." % [property, path, node.name],
		]
	return [true, found]


func _wrong_class(value: Object, declared: Dictionary) -> String:
	var hint: int = GdhRead.as_int(declared.get("hint", PROPERTY_HINT_NONE))
	var wanted: String = str(declared.get("hint_string", ""))
	if hint != PROPERTY_HINT_RESOURCE_TYPE or wanted.is_empty():
		return ""
	var names: PackedStringArray = wanted.split(",", false)
	for name: String in names:
		if GdhDeclared.is_a(value, name.strip_edges()):
			return ""
	return (
		"%s holds %s, and the value given is a %s."
		% [str(declared.get("name", "")), " or ".join(names), value.get_class()]
	)


func _object_list(target: Object, declared: Dictionary, value: Array) -> Array:
	var property: String = str(declared.get("name", ""))
	var kind: Array = GdhDeclared.object_kind(declared, 0)
	var holding: String = (
		"%s.%s holds %s" % [GdhPropertyPaths.class_called(target), property, kind[0]]
	)
	var items: Array = []
	for index: int in value.size():
		var place: Array = [
			"item %d of the list given" % index, "item %d of %s" % [index, property],
		]
		var item: Array = _object_item(target, value[index], kind, holding, place)
		if not item[0]:
			return item
		items.append(item[1])
	var held: Variant = target.get(property)
	var current: Array = held if held is Array else []
	if current.is_typed():
		return [
			true,
			Array(
				items,
				current.get_typed_builtin(),
				current.get_typed_class_name(),
				current.get_typed_script()
			),
		]
	var typing: Array = GdhDeclared.object_typing(str(kind[0]))
	if typing.is_empty():
		return [true, items]
	var base: StringName = typing[0]
	var script: Script = typing[1]
	return [true, Array(items, TYPE_OBJECT, base, script)]


func _object_entries(target: Object, declared: Dictionary, value: Dictionary) -> Array:
	var property: String = str(declared.get("name", ""))
	var kind: Array = GdhDeclared.object_kind(declared, 1)
	var holding: String = (
		"%s.%s holds %s values" % [GdhPropertyPaths.class_called(target), property, kind[0]]
	)
	var entries: Dictionary = {}
	for key: Variant in value:
		var place: Array = ["the one given for %s" % shown(key), "%s[%s]" % [property, shown(key)]]
		var entry: Array = _object_item(target, value[key], kind, holding, place)
		if not entry[0]:
			return entry
		entries[key] = entry[1]
	var held: Variant = target.get(property)
	var current: Dictionary = held if held is Dictionary else {}
	if current.is_typed():
		return [
			true,
			Dictionary(
				entries,
				current.get_typed_key_builtin(),
				current.get_typed_key_class_name(),
				current.get_typed_key_script(),
				current.get_typed_value_builtin(),
				current.get_typed_value_class_name(),
				current.get_typed_value_script()
			),
		]
	var typing: Array = GdhDeclared.object_typing(str(kind[0]))
	var key_type: int = GdhRead.as_int(GdhDeclared.elements_of(declared)[0], TYPE_NIL)
	if typing.is_empty() or key_type == TYPE_OBJECT:
		return [true, entries]
	var base: StringName = typing[0]
	var script: Script = typing[1]
	return [true, Dictionary(entries, key_type, &"", null, TYPE_OBJECT, base, script)]


func _object_item(
	target: Object, given: Variant, kind: Array, holding: String, place: Array
) -> Array:
	var item: Variant = given
	if typeof(item) == TYPE_STRING:
		var found: Array = (
			_node_reference(target, str(place[1]), item)
			if kind[1]
			else _resource_at(str(item), str(place[1]))
		)
		if not found[0]:
			return found
		item = found[1]
	var object: Object = item if item is Object else null
	if item == null or (object != null and GdhDeclared.is_a(object, str(kind[0]))):
		return [true, item]
	var named: String = object.get_class() if object != null else shown(item)
	return [false, "%s, and %s is %s." % [holding, place[0], named]]


func _fraction_refusal(target: Object, property: String, raw: Variant) -> String:
	return (
		(
			"%s.%s holds whole numbers, and %s would be cut to fit. Setting it would save a "
			+ "different value than the one asked for."
		)
		% [GdhPropertyPaths.class_called(target), property, shown(raw)]
	)
