@tool
extends RefCounted

const GdhDeclared = preload("declared_values.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhPropertyPaths = preload("property_paths.gd")
const GdhRead = preload("reading.gd")
const GdhSame = preload("same_values.gd")
const GdhSerialisation = preload("serialisation.gd")
const GdhShapes = preload("value_shapes.gd")
const THEME_ITEMS: Dictionary[String, Array] = {
	"colors": [TYPE_COLOR, ""],
	"constants": [TYPE_INT, ""],
	"font_sizes": [TYPE_INT, ""],
	"fonts": [TYPE_OBJECT, "Font"],
	"icons": [TYPE_OBJECT, "Texture2D"],
	"styles": [TYPE_OBJECT, "StyleBox"],
}
const PACKED_ELEMENTS: Dictionary = GdhShapes.PACKED_ELEMENTS
const HEADINGS: int = PROPERTY_USAGE_CATEGORY | PROPERTY_USAGE_GROUP | PROPERTY_USAGE_SUBGROUP
const LAYOUT_MODE_POSITION: int = 0
const LAYOUT_MODE_ANCHORS: int = 1
const LAYOUT_MODE_UNCONTROLLED: int = 3
const PLACED_BY_A_CONTAINER: Array[String] = ["position", "size", "global_position"]

var unheld: String = ""
var moved_by_engine: Dictionary = {}
var _values: GdhSerialisation = GdhSerialisation.new()
var _refused: String = ""
var _also_changed: Dictionary = {}
var _outside_declared: Dictionary = {}
var _names_no_node: Dictionary = {}
var metadata_removed: Array[String] = []


func parse(value: Variant, expected_type: int = TYPE_NIL, elements: Array = []) -> Variant:
	if value is Dictionary:
		var fields: Dictionary = value
		if str(fields.get("_type", "")) == "Dictionary":
			if GdhSerialisation.pairs(fields.get("entries")):
				var built: Dictionary = _values.deserialize_value(fields)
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
	return _values.fitted(value, expected_type)


func cannot_hold(
	holder: String, property: String, value: Variant, expected_type: int, elements: Array = []
) -> String:
	var held: String = type_string(expected_type)
	var cost: String = " Setting it would save a different value than the one asked for."
	if not GdhSerialisation.acceptable(value, expected_type):
		var shape: String = "%s.%s is %s and the value given is %s, which cannot become one."
		var remedy: String = GdhShapes.remedy(value, expected_type)
		return shape % [holder, property, held, GdhShapes.kind(value)] + remedy + cost

	var element: int = GdhRead.as_int(PACKED_ELEMENTS.get(expected_type, TYPE_NIL), TYPE_NIL)
	if expected_type == TYPE_ARRAY and not elements.is_empty():
		element = GdhRead.as_int(elements[0], TYPE_NIL)
	if element != TYPE_NIL and value is Array:
		var items: Array = value
		for index: int in items.size():
			if not GdhSerialisation.acceptable(items[index], element):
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
				if not GdhSerialisation.acceptable(points[at], inner):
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
			if not GdhSerialisation.acceptable(key, key_type):
				var shape: String = "%s.%s has %s keys, and %s is not one."
				return shape % [holder, property, type_string(key_type), shown(key)] + cost
			var entry: Variant = entries[key]
			if not GdhSerialisation.acceptable(entry, value_type):
				var shape: String = "%s.%s holds %s values, and the one given for %s is %s."
				var named: Array = [
					holder, property, type_string(value_type), shown(key), shown(entry),
				]
				return shape % named + GdhShapes.remedy(entry, value_type) + cost
	return ""


func write_all(target: Object, properties: Dictionary) -> String:
	_also_changed = {}
	_outside_declared = {}
	_names_no_node = {}
	moved_by_engine = {}
	unheld = ""
	metadata_removed = []
	var named: Dictionary = {}
	for key: Variant in properties:
		named[str(key).get_slice(":", 0)] = true
	var before: Dictionary = _stored(target, named)
	var writing: GdhWriting = GdhWriting.new()
	writing.target = target
	writing.properties = properties
	writing.unwritten = (
		""
		if properties.size() < 2
		else " None of the %d properties given was written." % properties.size()
	)
	var order: Array = properties.keys()
	if order.has("script"):
		order.erase("script")
		order.push_front("script")
	writing.home = GdhPropertyPaths.home_of(target)
	for key: Variant in order:
		_write_key(writing, key)
		if writing.stopped:
			return writing.refusal
	_write_again_what_moved(writing)
	_check_held(writing)
	if writing.stopped:
		return writing.refusal
	for property: String in before:
		var now: Variant = target.get(property)
		if not metadata_removed.has(property) and not GdhSame.same(now, before[property]):
			_also_changed[property] = [before[property], now]
	if target is Node:
		_names_no_node = GdhDeclared.naming_nothing(target as Node, writing.given)
	return ""


func _write_key(writing: GdhWriting, key: Variant) -> void:
	var target: Object = writing.target
	var property: String = str(key)
	var place: Array = GdhPropertyPaths.holder_of(target, property, writing.home)
	var holder: Object = place[0]
	var name: String = place[1]
	var entry: String = name.trim_prefix("metadata/")
	if name.begins_with("metadata/") and "/" not in entry and ":" not in entry:
		if _metadata_entry(writing, holder, entry, key):
			return
	var declared: Dictionary = _declared_for_write(writing, holder, name)
	if writing.stopped:
		return
	var unscripted: Variant = null
	if holder == target and not GdhDeclared.runs_script_code(target, name):
		unscripted = _stored(target, {})
	if holder is Control:
		var unplaced: String = _laid_out(holder as Control, name)
		if not unplaced.is_empty():
			writing.refuse(unplaced)
			return
	var value: Array = value_for(holder, declared, writing.properties[key])
	if not value[0]:
		writing.refuse(str(value[1]))
		return
	var outside: String = GdhDeclared.outside(holder, declared, value[1], shown(value[1]))
	if not outside.is_empty():
		_outside_declared[property] = outside
	_write_heard(writing, property, value[1])
	if unscripted is Dictionary:
		var was: Dictionary = unscripted
		var now: Dictionary = _stored(target, {})
		for moved: String in now:
			if moved != name.get_slice(":", 0) and not GdhSame.same(now[moved], was.get(moved)):
				moved_by_engine[moved] = true
	writing.writes += 1
	writing.written_at[property] = writing.writes
	_note_undone(target, property, writing.given, writing.undone_by)
	writing.given[property] = value[1]
	writing.declarations[property] = declared


func _metadata_entry(writing: GdhWriting, holder: Object, entry: String, key: Variant) -> bool:
	var property: String = str(key)
	if writing.properties[key] == null:
		if not holder.has_meta(entry):
			writing.refuse(
				(
					"%s has no metadata entry %s, so there is nothing to remove."
					% [GdhPropertyPaths.class_called(holder), entry]
				)
			)
			return true
		holder.remove_meta(entry)
		metadata_removed.append(property)
		return true
	if not holder.has_meta(entry):
		if not entry.is_valid_ascii_identifier():
			writing.refuse(
				(
					(
						"metadata/%s is not a name a metadata entry can have: letters, digits "
						+ "and underscores, not starting with a digit."
					)
					% entry
				)
			)
			return true
		var first: Variant = parse(writing.properties[key])
		if first is float:
			var number: float = first
			if number == roundf(number) and absf(number) < 2.0 ** 53:
				first = int(number)
		holder.set_meta(entry, first)
	return false


func _declared_for_write(writing: GdhWriting, holder: Object, name: String) -> Dictionary:
	var declared: Dictionary = declaration(holder, name)
	if declared.is_empty():
		declared = _grown_declaration(writing, holder, name)
		if writing.stopped:
			return declared
	if declared.is_empty() and ":" in name:
		declared = _component_slot(holder, name)
		if declared.has("refused"):
			writing.refuse(str(declared["refused"]))
			return declared
	if declared.is_empty():
		_refuse_undeclared(writing, holder, name)
	return declared


func _grown_declaration(writing: GdhWriting, holder: Object, name: String) -> Dictionary:
	var elsewhere: String = GdhPropertyPaths.held_elsewhere(holder, name, writing.home)
	if not elsewhere.is_empty():
		writing.refuse(elsewhere)
		return {}
	var unlisted: String = GdhPropertyPaths.unlisted(holder, name)
	if not unlisted.is_empty():
		writing.refuse(unlisted)
		return {}
	var ungrown: String = GdhPropertyPaths.grow(holder, name, GdhPropertyPaths.class_called(holder))
	if not ungrown.is_empty():
		writing.refuse(ungrown)
		return {}
	var declared: Dictionary = declaration(holder, name)
	if declared.is_empty():
		var unmade: String = GdhPropertyPaths.made_by_setting(holder, name)
		if not unmade.is_empty():
			writing.refuse(unmade)
			return declared
		declared = declaration(holder, name)
	return declared


func _refuse_undeclared(writing: GdhWriting, holder: Object, name: String) -> void:
	if holder is ShaderMaterial:
		if name.begins_with("shader_parameter/"):
			writing.refuse(GdhDeclared.no_uniform(holder as ShaderMaterial, name))
			return
		var bare: String = GdhDeclared.bare_uniform(holder as ShaderMaterial, name)
		if not bare.is_empty():
			writing.refuse(bare)
			return
	writing.refuse(no_property(holder, name))


func _write_again_what_moved(writing: GdhWriting) -> void:
	var target: Object = writing.target
	for property: String in writing.given:
		if (
			writing.written_at[property] < writing.writes
			and not GdhSame.same(
				read_at(target, property), _as_held(target, property, writing.given)
			)
		):
			_write(target, property, writing.given[property])
			writing.writes += 1
			writing.written_at[property] = writing.writes
			_note_undone(target, property, writing.given, writing.undone_by)


func _check_held(writing: GdhWriting) -> void:
	var target: Object = writing.target
	var given: Dictionary = writing.given
	for property: String in given:
		var held: Variant = read_at(target, property)
		if _empty_base(writing, property):
			unheld = property
			writing.stop(_no_empty_base(writing, property, held) + _engine_said(writing, property))
			return
		if not GdhSame.same(held, _as_held(target, property, given)):
			unheld = property
			if writing.undone_by.has(property):
				var in_step: String = (
					(
						"%s.%s was given %s and holds %s once %s was set as well: the engine keeps "
						+ "the two in step, so they cannot hold these values together. Nothing was "
						+ "written."
					)
					% [
						GdhPropertyPaths.class_called(target),
						property,
						shown(given[property]),
						shown(held),
						writing.undone_by[property],
					]
				)
				writing.stop(in_step + _engine_said(writing, property))
				return
			var declared: Dictionary = writing.declarations[property]
			writing.stop(
				(
					GdhDeclared.not_held(
						GdhPropertyPaths.class_called(target),
						target.get_class(),
						property,
						declared,
						[given[property], shown(given[property])],
						shown(held)
					)
					+ _engine_said(writing, property)
				)
			)
			return


func _empty_base(writing: GdhWriting, property: String) -> bool:
	var place: Array = GdhPropertyPaths.holder_of(writing.target, property, writing.home)
	var name: String = place[1]
	var parts: PackedStringArray = name.split("/")
	return (
		place[0] is Theme
		and parts.size() == 2
		and parts[1] == "base_type"
		and str(writing.given[property]).is_empty()
	)


func _no_empty_base(writing: GdhWriting, property: String, held: Variant) -> String:
	var steps: String = "unset takes a base out, and remove_theme_item without item takes it out "
	steps += "with its type. "
	if str(held).is_empty():
		steps = "No base is held, so there is none to take out. "
	elif GdhPropertyPaths.holder_of(writing.target, property, writing.home)[0] != writing.target:
		steps = "unset takes a base out. "
	return (
		(
			"%s.%s was given \"\" and holds %s after it was set: the engine takes no empty base. "
			+ "%sNothing was written."
		)
		% [GdhPropertyPaths.class_called(writing.target), property, shown(held), steps]
	)


func _engine_said(writing: GdhWriting, property: String) -> String:
	if not writing.said.has(property):
		return ""
	return " The engine said: %s" % " ".join(writing.said[property])


func _write_heard(writing: GdhWriting, property: String, value: Variant) -> void:
	if not Engine.is_editor_hint():
		_write(writing.target, property, value)
		return
	var heard: GdhRaised = GdhRaised.new()
	OS.add_logger(heard)
	_write(writing.target, property, value)
	OS.remove_logger(heard)
	if not heard.raised.is_empty():
		writing.said[property] = heard.raised


func _note_undone(
	target: Object, written: String, given: Dictionary, undone_by: Dictionary[String, String]
) -> void:
	for other: String in given:
		var held: Variant = read_at(target, other)
		if other != written and not GdhSame.same(held, _as_held(target, other, given)):
			undone_by[other] = written


static func _as_held(target: Object, property: String, given: Dictionary) -> Variant:
	var value: Variant = given[property]
	if target is Translation and property == "messages" and value is Dictionary:
		var sent: Dictionary = value
		var shaped: Translation = Translation.new()
		shaped.messages = sent
		return shaped.messages if shaped.messages.size() == sent.size() else value
	if not (target is SpriteFrames and property == "animations" and value is Array):
		return value
	var original: Array = value
	var listed: Array = original.duplicate(true)
	for entry: Variant in listed:
		if not entry is Dictionary:
			return value
		var animation: Dictionary = entry
		var loops: Variant = animation.get("loop")
		if loops is bool:
			var looping: bool = loops
			animation["loop"] = 1 if looping else 0
	listed.sort_custom(
		func(
			a: Dictionary,
			b: Dictionary,
		) -> bool: return str(a.get("name", "")) < str(b.get("name", ""))
	)
	return listed


func _laid_out(control: Control, name: String) -> String:
	var base: String = name.get_slice(":", 0)
	var anchoring: bool = base == "anchors_preset" or base.begins_with("anchor_")
	var parent: Node = control.get_parent()
	if (
		parent is Container
		and (anchoring or base.begins_with("offset_") or base in PLACED_BY_A_CONTAINER)
	):
		return (
			(
				"%s's parent, %s, is a %s, which places and sizes it, so its %s is the container's "
				+ "to set and the scene keeps none of it. A child of a container is laid out with "
				+ "size_flags_horizontal, size_flags_vertical and custom_minimum_size."
			)
			% [control.name, parent.name, parent.get_class(), base]
		)
	var mode: int = GdhRead.as_int(control.get("layout_mode"))
	if anchoring and mode == LAYOUT_MODE_POSITION:
		control.set("layout_mode", LAYOUT_MODE_ANCHORS)
	elif anchoring and mode == LAYOUT_MODE_UNCONTROLLED:
		control.set("layout_mode", LAYOUT_MODE_UNCONTROLLED)
	return ""


func note_write(answer: Dictionary, relative_to: Node = null) -> void:
	if not metadata_removed.is_empty():
		answer["metadataRemoved"] = metadata_removed.duplicate()
	if not _outside_declared.is_empty():
		answer["outsideDeclared"] = _outside_declared.duplicate()
	if not _names_no_node.is_empty():
		answer["namesNoNode"] = _names_no_node.duplicate()
	if _also_changed.is_empty():
		return
	var noted: Dictionary = {}
	for property: Variant in _also_changed:
		var pair: Array = _also_changed[property]
		noted[property] = {
			"was": _readable(pair[0], relative_to), "now": _readable(pair[1], relative_to),
		}
	answer["alsoChanged"] = noted


func _readable(value: Variant, relative_to: Node) -> Variant:
	if value is Node and relative_to != null:
		var target: Node = value
		return _values.serialize_value(relative_to.get_path_to(target))
	if value is Array:
		var items: Array = value
		var typed: bool = items.is_typed()
		return items.map(
			func(item: Variant) -> Variant:
				return (
					_readable(item, relative_to)
					if item is Node or item is Array
					else _values.serialize_member(item, typed)
				)
		)
	return _values.serialize_value(value)


func _stored(target: Object, leave: Dictionary) -> Dictionary:
	var held: Dictionary = {}
	for entry: Dictionary in GdhShapes.read_properties(target):
		var name: String = str(entry["name"])
		var usage: int = GdhRead.as_int(entry["usage"])
		if usage & HEADINGS != 0 or name == "script" or leave.has(name):
			continue
		var value: Variant = target.get(name)
		if value is Array:
			var listed: Array = value
			value = listed.duplicate(true)
		elif value is Dictionary:
			var mapped: Dictionary = value
			value = mapped.duplicate(true)
		held[name] = value
	return held


func read_at(target: Object, key: String) -> Variant:
	var place: Array = GdhPropertyPaths.holder_of(target, key)
	var holder: Object = place[0]
	var name: String = place[1]
	if ":" in name and declaration(holder, name).is_empty():
		return holder.get_indexed(NodePath(name))
	return holder.get(name)


func _write(target: Object, key: String, value: Variant) -> void:
	var place: Array = GdhPropertyPaths.holder_of(target, key)
	var holder: Object = place[0]
	var name: String = place[1]
	if ":" in name and declaration(holder, name).is_empty():
		holder.set_indexed(NodePath(name), value)
	else:
		holder.set(name, value)


func _component_slot(target: Object, path: String) -> Dictionary:
	var steps: PackedStringArray = path.split(":")
	var owner: String = GdhPropertyPaths.class_called(target)
	if declaration(target, steps[0]).is_empty():
		var whole: bool = false
		for declared: Dictionary in target.get_property_list():
			if str(declared.get("name", "")).begins_with(steps[0] + ":"):
				whole = true
				break
		return { "refused": no_property(target, path if whole else steps[0]) }
	var value: Variant = target.get(steps[0])
	var walked: String = steps[0]
	for index: int in range(1, steps.size()):
		var step: String = steps[index]
		var has: PackedStringArray = GdhSerialisation.components_of(value)
		var sort: String = GdhRead.with_article(type_string(typeof(value)))
		if has.is_empty():
			var refused: String = (
				(
					"%s.%s is %s, which a path does not step into: a path reaches the components "
					+ "of a vector, a colour, a rectangle or a transform."
				)
				% [owner, walked, sort]
			)
			if value is Resource:
				refused += (
					" A property of the resource it holds is reached with a slash: %s/%s."
					% [walked, ":".join(steps.slice(index))]
				)
			elif value is Array and index + 1 < steps.size():
				refused += (
					(
						" A property of a resource in it is reached with slashes and the element's "
						+ "index: %s/%s/%s."
					)
					% [walked, step, ":".join(steps.slice(index + 1))]
				)
			return { "refused": refused }
		if not step in has:
			return {
				"refused":
				(
					"%s.%s is %s, so it has no %s. It has %s."
					% [owner, walked, sort, step, ", ".join(has)]
				),
			}
		value = value[step]
		walked += ":" + step
	return { "name": path, "type": typeof(value), "usage": PROPERTY_USAGE_DEFAULT }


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
	var rounded: String = GdhSerialisation.inexact(raw, expected_type)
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
	var rebuilt: Variant = _values.deserialize_value(raw)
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


static func no_property(target: Object, property: String) -> String:
	var said: String = (
		GdhRead.near_property(
			"%s has no property %s" % [GdhPropertyPaths.class_called(target), property],
			target,
			property
		)
		+ "."
	)
	if not target is Node:
		return said
	return said + GdhDeclared.held_by_children(target as Node, property)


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


func declaration(target: Object, property: String) -> Dictionary:
	var declared: Dictionary = GdhPropertyPaths.declared_on(target, property)
	if declared.is_empty() and target is Theme:
		return _theme_item(property)
	return declared


static func _theme_item(property: String) -> Dictionary:
	var parts: PackedStringArray = property.split("/")
	if parts.size() == 2 and parts[1] == "base_type" and not parts[0].is_empty():
		return { "name": property, "type": TYPE_STRING_NAME, "usage": PROPERTY_USAGE_DEFAULT }
	if (
		parts.size() != 3
		or parts[0].is_empty()
		or parts[2].is_empty()
		or not THEME_ITEMS.has(parts[1])
	):
		return {}
	var item: Array = THEME_ITEMS[parts[1]]
	var kind: int = item[0]
	var made: Dictionary = { "name": property, "type": kind, "usage": PROPERTY_USAGE_DEFAULT }
	if kind == TYPE_OBJECT:
		made["hint"] = PROPERTY_HINT_RESOURCE_TYPE
		made["hint_string"] = item[1]
	return made


func shown(value: Variant) -> String:
	if value is float:
		var number: float = value
		if (is_finite(number)
				and number == floorf(number)
				and absf(number) < 9_007_199_254_740_992.0):
			return str(int(number))
	return JSON.stringify(_values.serialize_value(value), "", false)


func _parse_tagged_dictionary(value: Dictionary) -> Array:
	var type_tag: String = str(value.get("_type", ""))
	if type_tag == "Resource":
		return _parse_resource_tag(value)

	var rebuilt: Variant = _values.deserialize_value(value)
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


func _parse_new_resource(type_tag: String, value: Dictionary) -> Array:
	var built: Resource = null
	if (
		ClassDB.class_exists(type_tag)
		and ClassDB.is_parent_class(type_tag, "Resource")
		and ClassDB.can_instantiate(type_tag)
	):
		built = ClassDB.instantiate(type_tag)
	elif not type_tag.is_empty() and not ClassDB.class_exists(type_tag):
		var script: Script = GdhDeclared.script_class(type_tag)
		if script != null and ClassDB.is_parent_class(script.get_instance_base_type(), "Resource"):
			built = ClassDB.instantiate(script.get_instance_base_type())
			built.set_script(script)
	if built == null:
		return [false, null]
	var wanted: Dictionary = {}
	for key: Variant in value:
		var property: String = str(key)
		if property != "_type":
			wanted[property] = value[key]
	var refused: String = write_all(built, wanted)
	if not refused.is_empty():
		_refused = refused
		return [true, null]
	GdhDeclared.unmade(built, wanted)
	return [true, built]


func _parse_shaped_dictionary(value: Dictionary, expected_type: int, elements: Array) -> Variant:
	if expected_type == TYPE_NIL or expected_type == TYPE_DICTIONARY:
		return _parse_entries(value, elements)
	var tag: String = type_string(expected_type)
	if GdhShapes.REQUIRED.has(tag) and GdhSerialisation.untagged_reads_as(value, expected_type):
		var tagged: Dictionary = value.duplicate()
		tagged["_type"] = tag
		var built: Variant = _values.deserialize_value(tagged)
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
		entries[_values.fitted(key, key_type)] = _parse_member(value[key], value_type)
	return _typed_dictionary(entries, key_type, value_type)


func _parse_member(item: Variant, type: int) -> Variant:
	if type == TYPE_NIL and item is float:
		return _values.untyped_member(item)
	return parse(item, type)


func _typed_dictionary(entries: Dictionary, key_type: int, value_type: int) -> Dictionary:
	if key_type == TYPE_NIL and value_type == TYPE_NIL:
		return entries
	if key_type == TYPE_OBJECT or value_type == TYPE_OBJECT:
		return entries
	for key: Variant in entries:
		if key_type != TYPE_NIL and typeof(key) != key_type:
			return entries
		if not GdhSerialisation.acceptable(entries[key], value_type):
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
		func(item: Variant) -> bool: return GdhSerialisation.acceptable(item, element_type)
	):
		return items
	var inner: int = GdhRead.as_int(PACKED_ELEMENTS.get(element_type, TYPE_NIL), TYPE_NIL)
	if inner != TYPE_NIL:
		for item: Variant in items:
			var points: Array = item if item is Array else []
			if not points.all(
				func(point: Variant) -> bool: return GdhSerialisation.acceptable(point, inner)
			):
				return items
	var fitted: Array = items.map(
		func(item: Variant) -> Variant: return type_convert(item, element_type)
	)
	return Array(fitted, element_type, &"", null)


class GdhWriting:
	var target: Object
	var properties: Dictionary = {}
	var home: String = ""
	var unwritten: String = ""
	var given: Dictionary = {}
	var declarations: Dictionary = {}
	var written_at: Dictionary[String, int] = {}
	var writes: int = 0
	var undone_by: Dictionary[String, String] = {}
	var refusal: String = ""
	var stopped: bool = false
	var said: Dictionary[String, PackedStringArray] = {}


	func refuse(text: String) -> void:
		stop(text + unwritten)


	func stop(text: String) -> void:
		refusal = text
		stopped = true


class GdhRaised:
	extends Logger

	var raised: PackedStringArray = []
	var _thread: int = OS.get_thread_caller_id()

	func _log_message(_message: String, _error: bool) -> void:
		pass

	# The engine's own signature for a Logger, not this project's to shape.
	# gdstyle:ignore=quality/max-parameters
	func _log_error(
		_function: String,
		_file: String,
		_line: int,
		code: String,
		rationale: String,
		_editor_notify: bool,
		_error_type: int,
		_script_backtraces: Array[ScriptBacktrace],
	) -> void:
		if OS.get_thread_caller_id() != _thread:
			return
		var said: String = code if rationale.is_empty() else rationale
		var _added: bool = raised.append(said if said.ends_with(".") else said + ".")
