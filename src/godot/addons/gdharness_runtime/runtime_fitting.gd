extends RefCounted

const GdhDeclared = preload("declared_values.gd")
const GdhNamed = preload("runtime_named_objects.gd")
const GdhPaths = preload("runtime_paths.gd")
const GdhRead = preload("reading.gd")
const GdhRefusals = preload("runtime_refusals.gd")
const GdhShapes = preload("value_shapes.gd")
const GdhValues = preload("runtime_values.gd")

var _host: Node
var _values: GdhValues


func _init(host: Node, values: GdhValues) -> void:
	_host = host
	_values = values


func value_for(
	value: Variant,
	slot: Dictionary,
	old_value: Variant,
	reached: Dictionary,
	node: Node,
	node_path: String
) -> Dictionary:
	var named: String = reached["name"]
	var called: String = reached["called"]
	var inside_built: bool = reached.get("built", false)
	var declared: int = slot["type"]
	var declared_script: Script = slot["script"]
	var wanted: int = declared if declared != TYPE_NIL else typeof(old_value)
	var declaration: Dictionary = slot["declared"]
	var enum_hint: bool = (
		GdhRead.as_int(declaration.get("hint", PROPERTY_HINT_NONE)) == PROPERTY_HINT_ENUM
	)
	if declared == TYPE_INT and enum_hint and value is String and reached["holder"] is Object:
		var owner: Object = reached["holder"]
		var by_name: Array = GdhDeclared.enum_by_name(owner, declaration, str(value), called)
		if by_name[0]:
			return { "value": by_name[1] }
		if not str(by_name[1]).is_empty():
			return { "type": "error", "message": by_name[1] }
	var packed: Variant = GdhValues.packed_template(wanted)
	if packed != null and value is Array:
		var elements: Dictionary = _values.typed_like(
			value, packed, element_object.bind(node, node_path)
		)
		if elements.has("message"):
			return {
				"type": "error",
				"message":
				"%s.%s holds %s: %s" % [called, named, type_string(wanted), elements["message"]],
			}
	var holds_objects: bool = (
		declared == TYPE_OBJECT
		or (declared == TYPE_NIL and (old_value == null or old_value is Object))
	)
	if holds_objects and names_no_object(value):
		return { "value": null }
	if wanted == TYPE_OBJECT and (value is String or value is Dictionary):
		var named_object: Dictionary = object_named(
			node, node_path, value, str(slot["class"]), declared_script, inside_built
		)
		if named_object.has("message"):
			return {
				"type": "error",
				"message": "%s.%s holds an object: %s" % [called, named, named_object["message"]],
			}
		return { "value": named_object["object"] }
	var rounded: String = GdhValues.inexact(value, wanted)
	if not rounded.is_empty():
		return { "type": "error", "message": "%s.%s holds int: %s." % [called, named, rounded] }
	var as_sent: Variant = _values.fitted(value, TYPE_NIL)
	var cut: bool = GdhValues.cuts(value, wanted)
	var given: Variant = as_sent
	if declared != TYPE_NIL and cut:
		return {
			"type": "error",
			"message":
			(
				"%s.%s holds %s and the value given is %s, which %s cannot hold without changing it"
				% [
					called,
					named,
					type_string(wanted),
					JSON.stringify(value),
					GdhValues.cut_by(wanted),
				]
			),
		}
	if declared != TYPE_NIL or (not cut and GdhValues.acceptable(as_sent, wanted)):
		given = _values.fitted(value, wanted)
		if not GdhValues.acceptable(given, wanted):
			return {
				"type": "error",
				"message":
				(
					"%s.%s holds %s and the value given is %s, which cannot become one.%s"
					% [
						called,
						named,
						type_string(wanted),
						GdhShapes.kind(value),
						GdhValues.remedy(value, wanted),
					]
				),
			}
	var typed: Dictionary = _values.typed_like(
		given, old_value, element_object.bind(node, node_path)
	)
	if typed.has("message"):
		return {
			"type": "error",
			"message":
			"%s.%s is a typed %s: %s" % [called, named, sort_of(old_value), typed["message"]],
		}
	return { "value": typed["value"] }


func element_object(
	given: Variant, declared: String, script: Script, node: Node, node_path: String
) -> Dictionary:
	return object_named(node, node_path, given, declared, script)


static func sort_of(container: Variant) -> String:
	return "list" if container is Array else "map"


func object_named(
	node: Node,
	node_path: String,
	given: Variant,
	declared: String,
	script: Script = null,
	inside_built: bool = false
) -> Dictionary:
	if names_no_object(given):
		return { "object": null }
	var found: Dictionary = (
		_built(given, node, node_path)
		if buildable(given, inside_built)
		else GdhNamed.object_at(_host.get_tree().root, node, node_path, given)
	)
	if found.has("message"):
		return found
	var instance: Object = found["object"]
	if script != null and not GdhValues.is_a(instance, declared, script):
		var wanted: String = "an instance of %s" % GdhValues.script_named(script)
		if not script.get_global_name().is_empty():
			wanted = "a %s" % script.get_global_name()
		return {
			"message": "%s is %s, not %s" % [str(given), GdhValues.class_of(instance), wanted],
		}
	if script == null and not declared.replace(",", "").strip_edges().is_empty():
		var allowed: PackedStringArray = declared.split(",", false)
		for index: int in allowed.size():
			allowed[index] = allowed[index].strip_edges()
		for name: String in allowed:
			if GdhValues.is_a(instance, name):
				return found
		var wanted: String = (
			"a %s" % allowed[0] if allowed.size() == 1 else "one of %s" % ", ".join(allowed)
		)
		return {
			"message": "%s is %s, not %s" % [str(given), GdhValues.class_of(instance), wanted],
		}
	return found


static func buildable(given: Variant, inside_built: bool = false) -> bool:
	if not given is Dictionary:
		return false
	var record: Dictionary = given
	var tag: String = str(record.get("_type", ""))
	if not (
		ClassDB.class_exists(tag)
		and ClassDB.can_instantiate(tag)
		and ClassDB.is_parent_class(tag, "RefCounted")
	):
		return false
	if ClassDB.is_parent_class(tag, "Resource"):
		return inside_built and not record.get("path") is String
	return true


func _built(given: Variant, node: Node, node_path: String) -> Dictionary:
	var record: Dictionary = given
	var tag: String = str(record["_type"])
	var made: Object = ClassDB.instantiate(tag)
	for key: Variant in record:
		var named: String = str(key)
		if named == "_type":
			continue
		if not GdhPaths.can_read(made, named):
			return { "message": GdhRefusals.nothing_there(made, named, tag) }
		var reached: Dictionary = {
			"holder": made, "name": named, "called": tag, "chain": [], "built": true,
		}
		var slot: Dictionary = GdhValues.slot_declared(made, named)
		var fitting: Dictionary = value_for(
			record[key], slot, made.get(named), reached, node, node_path
		)
		if fitting.has("message"):
			return { "message": fitting["message"] }
		made.set(named, fitting["value"])
	return { "object": made }


static func names_no_object(given: Variant) -> bool:
	return given is String and str(given).strip_edges() == "null"
