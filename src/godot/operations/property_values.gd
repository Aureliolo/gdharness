@tool
extends "property_fitting.gd"

const GdhSame = preload("same_values.gd")
const THEME_ITEMS: Dictionary[String, Array] = {
	"colors": [TYPE_COLOR, ""],
	"constants": [TYPE_INT, ""],
	"font_sizes": [TYPE_INT, ""],
	"fonts": [TYPE_OBJECT, "Font"],
	"icons": [TYPE_OBJECT, "Texture2D"],
	"styles": [TYPE_OBJECT, "StyleBox"],
}
const HEADINGS: int = PROPERTY_USAGE_CATEGORY | PROPERTY_USAGE_GROUP | PROPERTY_USAGE_SUBGROUP
const LAYOUT_MODE_POSITION: int = 0
const LAYOUT_MODE_ANCHORS: int = 1
const LAYOUT_MODE_UNCONTROLLED: int = 3
const PLACED_BY_A_CONTAINER: Array[String] = ["position", "size", "global_position"]

var unheld: String = ""
var moved_by_engine: Dictionary = {}
var _also_changed: Dictionary = {}
var _outside_declared: Dictionary = {}
var _names_no_node: Dictionary = {}
var metadata_removed: Array[String] = []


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


func declaration(target: Object, property: String) -> Dictionary:
	var declared: Dictionary = GdhPropertyPaths.declared_on(target, property)
	if declared.is_empty() and target is Theme:
		return _theme_item(property)
	if declared.is_empty() and _names_a_library(target, property):
		return {
			"name": property, "type": TYPE_OBJECT, "usage": PROPERTY_USAGE_DEFAULT,
			"hint": PROPERTY_HINT_RESOURCE_TYPE, "hint_string": "AnimationLibrary",
		}
	return declared


static func _names_a_library(target: Object, property: String) -> bool:
	var parts: PackedStringArray = property.split("/")
	return target is AnimationMixer and parts.size() == 2 and parts[0] == "libraries"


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
