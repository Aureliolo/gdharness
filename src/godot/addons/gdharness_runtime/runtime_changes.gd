extends RefCounted

const GdhCallErrors = preload("call_errors.gd")
const GdhContainers = preload("runtime_containers.gd")
const GdhDeclared = preload("declared_values.gd")
const GdhFitting = preload("runtime_fitting.gd")
const GdhMembers = preload("runtime_members.gd")
const GdhPaths = preload("runtime_paths.gd")
const GdhRefusals = preload("runtime_refusals.gd")
const GdhSteps = preload("runtime_path_steps.gd")
const GdhValues = preload("runtime_values.gd")

var _host: Node
var _values: GdhValues
var _fitting: GdhFitting


func _init(host: Node, values: GdhValues) -> void:
	_host = host
	_values = values
	_fitting = GdhFitting.new(host, values)


func set_property(params: Dictionary) -> Dictionary:
	var node_path: String = str(params.get("path", ""))
	var property: String = str(params.get("property", ""))
	var value: Variant = params.get("value")

	if node_path.is_empty() or property.is_empty():
		return { "type": "error", "message": "Node path and property required" }

	var standing: Dictionary = GdhValues.target_at(_host.get_tree().root, node_path)
	if standing.has("message"):
		return standing
	var node: Node = standing["node"]
	var target: Object = standing["object"]

	var reached: Dictionary = GdhPaths.walk_to(target, node_path, property)
	if reached.has("message"):
		return reached

	var holder: Variant = reached["holder"]
	var named: String = reached["name"]
	var no_place: String = _no_place(reached)
	if not no_place.is_empty():
		return { "type": "error", "message": no_place }
	var old_value: Variant = GdhPaths.read_under(holder, named)
	var slot: Dictionary = GdhValues.slot_declared(holder, named)
	var fitting: Dictionary = _fitting.value_for(value, slot, old_value, reached, node, node_path)
	if fitting.has("message"):
		return fitting
	var given: Variant = fitting["value"]
	var chain: Array[Dictionary] = reached["chain"]
	var copied: bool = GdhContainers.composite(holder)
	if copied:
		var unwritable: String = GdhPaths.unwritable_copy(chain)
		if not unwritable.is_empty():
			return { "type": "error", "message": unwritable }
	var caught: GdhCallErrors = GdhCallErrors.new()
	OS.add_logger(caught)
	var began: int = Time.get_ticks_usec()
	var written: Variant = GdhPaths.write(holder, named, given)
	if copied:
		GdhPaths.write_back(chain, written)
	var elapsed: int = Time.get_ticks_usec() - began
	OS.remove_logger(caught)
	var now: Variant = GdhPaths.read_under(holder, named)
	if copied:
		var again: Dictionary = GdhPaths.walk_to(target, node_path, property)
		if again.has("message"):
			return again
		var reread: Variant = again["holder"]
		now = GdhPaths.read_under(reread, named) if GdhPaths.can_read(reread, named) else null
	# Read back: the engine drops a write it will not take without a word, showing the old value.
	var already: bool = held_already(given, old_value)
	var unmoved: bool = GdhValues.comparable(now, old_value) and now == old_value
	if unmoved and not already:
		return {
			"type": "error",
			"message": _left_as_it_was(reached, given, now, slot, caught.raised),
		}

	var answer: Dictionary = {
		"type": "property_set",
		"path": node_path,
		"property": property,
		"old_value": _values.serialize(old_value),
		"new_value": _values.serialize(now),
		"elapsed_usec": elapsed,
	}
	if already and unmoved:
		answer["unchanged"] = true
	GdhCallErrors.keep_reported(answer, "errors", caught.raised)
	GdhCallErrors.keep_reported(answer, "warnings", caught.warned)
	if holder is Object:
		var owner: Object = holder
		_note_outside(answer, owner, slot, now)
	return answer


func _note_outside(answer: Dictionary, owner: Object, slot: Dictionary, now: Variant) -> void:
	var shown: String = JSON.stringify(_values.serialize(now), "", false)
	var declaration: Dictionary = slot["declared"]
	var outside: String = GdhDeclared.outside(owner, declaration, now, shown)
	if not outside.is_empty():
		answer["outside_declared"] = outside


static func _no_place(reached: Dictionary) -> String:
	var holder: Variant = reached["holder"]
	var named: String = reached["name"]
	if not GdhSteps.method_of(named).is_empty():
		return (
			"%s:%s is a call, and a call is not a place to write: name a property"
			% [reached["called"], named]
		)
	if not GdhPaths.can_read(holder, named):
		return GdhRefusals.nothing_there(holder, named, str(reached["called"]))
	if GdhMembers.is_constant(holder, named):
		return (
			"%s:%s is a constant its script declares, and a constant cannot be set"
			% [reached["called"], named]
		)
	return ""


func _left_as_it_was(
	reached: Dictionary, given: Variant, now: Variant, slot: Dictionary, raised: Array
) -> String:
	var named: String = reached["name"]
	var declared: int = slot["type"]
	var declared_script: Script = slot["script"]
	var why: String = (
		"the write left it as it was, which is what the engine refusing it and a setter "
		+ "keeping the value both look like"
	)
	if declared == TYPE_OBJECT and given is Object and declared_script == null:
		var refused_object: Object = given
		why += (
			(
				". %s is declared as %s, which is also how the engine names a script class "
				+ "with no class_name. If it is one, the object given has the right class and "
				+ "another script: it is %s"
			)
			% [named, str(slot["class"]), GdhValues.class_of(refused_object)]
		)
	var refused: String = (
		"%s.%s was given %s and reads %s afterwards, as it did before: %s."
		% [
			reached["called"],
			named,
			JSON.stringify(_values.serialize(given), "", false),
			JSON.stringify(_values.serialize(now), "", false),
			why,
		]
	)
	if not raised.is_empty():
		var reported: PackedStringArray = PackedStringArray(
			raised.slice(0, GdhCallErrors.ERRORS_KEPT)
		)
		refused += " While it was written the game reported: %s" % "; ".join(reported)
	return refused


static func held_already(given: Variant, held: Variant) -> bool:
	if not GdhValues.comparable(given, held):
		return false
	if given == held:
		return true
	if typeof(given) != TYPE_FLOAT or typeof(held) != TYPE_FLOAT:
		return false
	return PackedFloat32Array([given])[0] == PackedFloat32Array([held])[0]
