extends RefCounted

const GdhCallErrors = preload("call_errors.gd")
const GdhChanges = preload("runtime_changes.gd")
const GdhDeclared = preload("declared_values.gd")
const GdhFitting = preload("runtime_fitting.gd")
const GdhPaths = preload("runtime_paths.gd")
const GdhRead = preload("reading.gd")
const GdhSays = preload("runtime_says.gd")
const GdhScreen = preload("runtime_screen.gd")
const GdhShapes = preload("value_shapes.gd")
const GdhSteps = preload("runtime_path_steps.gd")
const GdhValues = preload("runtime_values.gd")
const CEILING_MSEC: int = 120000
const LOOKS_APART: int = 9
const LOOK_SLICE_USEC: int = 2000
const COMPARES: Array[String] = ["==", "!=", ">=", "<=", ">", "<"]

var _host: Node
var _values: GdhValues


func _init(host: Node, values: GdhValues) -> void:
	_host = host
	_values = values


static func _out_of_range(named: String, asked: int, least: int, most: int) -> Dictionary:
	return {
		"type": "error",
		"message": "%s is %d, and %s takes %d to %d." % [named, asked, named, least, most],
	}


func wait_until(params: Dictionary) -> Dictionary:
	var request_errors: GdhCallErrors.GdhCollected = GdhCallErrors.bound()
	var node_path: String = str(params.get("path", ""))
	var property: String = str(params.get("property", ""))
	var says: String = str(params.get("says", ""))
	var timeout_ms: int = GdhRead.as_int(params.get("timeout_ms", 5000), 5000)
	if timeout_ms < 1 or timeout_ms > CEILING_MSEC:
		return _out_of_range("timeout_ms", timeout_ms, 1, CEILING_MSEC)
	if node_path.is_empty():
		return { "type": "error", "message": "Node path required" }
	var standing: Dictionary = _standing(node_path, says)
	if standing.has("message"):
		return standing
	var both: String = _says_and_property(says, property, params)
	if not both.is_empty():
		return { "type": "error", "message": both }
	if not says.is_empty():
		var include_hidden: bool = GdhRead.as_bool(params.get("include_hidden", false))
		return await _wait_until_said(node_path, says, timeout_ms, include_hidden)
	var unasked: String = _property_wait_unasked(property, params)
	if not unasked.is_empty():
		return { "type": "error", "message": unasked }
	var compare: String = str(params.get("compare", "=="))

	var node: Object = standing["node"]

	var watched: Dictionary = _watched(node, node_path, property, request_errors)
	if watched.has("message"):
		return watched

	var current: Variant = watched["value"]
	if compare in [">=", "<=", ">", "<"]:
		return await _wait_in_order(node, params, current, timeout_ms)
	var by_name: Array = _enum_by_name(watched, params["value"], node_path)
	var sent: Variant = _named_value(by_name, params["value"])
	var wanted: Variant = _wanted_value(watched, sent)
	var refused: String = "" if by_name.is_empty() or by_name[0] else str(by_name[1])
	if refused.is_empty():
		refused = _wait_refused(watched, sent, wanted, node_path, property)
	if not refused.is_empty():
		return { "type": "error", "message": refused }

	var started: int = Time.get_ticks_msec()
	var frames: int = 0
	var differs: bool = compare == "!="
	while (
		GdhValues.comparable(current, wanted)
		and GdhChanges.held_already(wanted, current) == differs
		and Time.get_ticks_msec() - started < timeout_ms
	):
		await _host.get_tree().process_frame
		frames += 1
		if not is_instance_valid(node):
			return { "type": "error", "message": "%s was freed while waiting" % node_path }
		watched = _watched(node, node_path, property, request_errors)
		if watched.has("message"):
			return watched
		current = watched["value"]
	return _condition_answer(params, watched, wanted, Time.get_ticks_msec() - started, frames)


func _standing(node_path: String, says: String) -> Dictionary:
	var standing: Dictionary = GdhValues.node_at(_host.get_tree().root, node_path)
	if not standing.has("message") or node_path != "Performance" or not says.is_empty():
		return standing
	var queries: Object = _host.call(&"_module", "runtime_queries.gd")
	return { "node": GdhFigures.new(queries) }


static func _named_value(by_name: Array, value: Variant) -> Variant:
	if not by_name.is_empty() and by_name[0]:
		return by_name[1]
	return value


func _condition_answer(
	params: Dictionary, watched: Dictionary, wanted: Variant, elapsed_ms: int, frames: int
) -> Dictionary:
	var current: Variant = watched["value"]
	var compare: String = str(params.get("compare", "=="))
	var met: bool = (
		GdhValues.comparable(current, wanted)
		and GdhChanges.held_already(wanted, current) != (compare == "!=")
	)
	var answer: Dictionary = {
		"type": "condition",
		"path": str(params.get("path", "")),
		"property": str(params.get("property", "")),
		"compare": compare,
		"met": met,
		"value": _values.serialize(current),
		"elapsed_ms": elapsed_ms,
		"frames": frames,
	}
	if not met:
		answer["waited_for"] = _values.serialize(wanted)
	if watched["holder"] is Object:
		var owner: Object = watched["holder"]
		var declaration: Dictionary = watched["declaration"]
		var outside: String = _outside_declared(owner, declaration, wanted)
		if not outside.is_empty():
			answer["outside_declared"] = outside
	return answer


static func _says_and_property(says: String, property: String, params: Dictionary) -> String:
	if says.is_empty():
		return ""
	var other: String = property
	if other.is_empty() and params.has("value"):
		other = "value"
	elif other.is_empty() and params.has("compare"):
		other = "compare"
	if other.is_empty():
		return ""
	return (
		(
			'A wait takes says or a property, not both: this one has says "%s" and %s as '
			+ "well. Ask for one of them."
		)
		% [says, other]
	)


func _wanted_value(watched: Dictionary, sent: Variant) -> Variant:
	var current: Variant = watched["value"]
	var wanted: Variant = _values.fitted(sent, typeof(current))
	var declared: int = watched["declared"]
	var untyped_object: bool = (
		declared == TYPE_NIL and (current == null or typeof(current) == TYPE_OBJECT)
	)
	var holds_objects: bool = declared == TYPE_OBJECT or untyped_object
	if holds_objects and GdhFitting.names_no_object(wanted):
		return null
	return wanted


static func _wait_refused(
	watched: Dictionary, sent: Variant, wanted: Variant, node_path: String, property: String
) -> String:
	var current: Variant = watched["value"]
	var refused: String = _not_comparable(current, wanted, node_path, property)
	if refused.is_empty():
		refused = _cut_to_fit(sent, typeof(current), node_path, property)
	if not refused.is_empty():
		return refused
	var rounded: String = GdhValues.inexact(sent, typeof(current))
	if not rounded.is_empty():
		return "%s.%s holds int: %s." % [node_path, property, rounded]
	var declared: int = watched["declared"]
	var never_held: bool = typeof(wanted) != TYPE_NIL and typeof(wanted) != TYPE_OBJECT
	if declared == TYPE_OBJECT and never_held:
		return (
			(
				"%s.%s is declared to hold an object and the value to wait for is %s, which it can"
				+ " never hold: wait for null, or for the object's own value on a property of it."
			)
			% [node_path, property, GdhShapes.kind(wanted)]
		)
	return ""


func _outside_declared(owner: Object, declaration: Dictionary, wanted: Variant) -> String:
	var shown: String = JSON.stringify(_values.serialize(wanted), "", false)
	return GdhDeclared.outside(owner, declaration, wanted, shown)


static func _property_wait_unasked(property: String, params: Dictionary) -> String:
	if property.is_empty():
		return "A property and a value, or says, are required"
	if not params.has("value"):
		return "A value to wait for is required"
	var compare: String = str(params.get("compare", "=="))
	if not COMPARES.has(compare):
		return 'compare is one of %s, not "%s"' % [", ".join(COMPARES), compare]
	return ""


func _wait_in_order(
	node: Object, params: Dictionary, current: Variant, timeout_ms: int
) -> Dictionary:
	var request_errors: GdhCallErrors.GdhCollected = GdhCallErrors.bound()
	var node_path: String = str(params.get("path", ""))
	var property: String = str(params.get("property", ""))
	var compare: String = str(params.get("compare", ""))
	var given: Variant = params["value"]
	var unordered: String = _no_order(current, node_path, property, compare)
	if not unordered.is_empty():
		return { "type": "error", "message": unordered }
	var number: Variant = given
	if given is String:
		var text: String = given
		number = GdhRead.json_or_null(text)
	if typeof(number) != TYPE_INT and typeof(number) != TYPE_FLOAT:
		return {
			"type": "error",
			"message":
			(
				"compare %s puts a number in order, and the value to wait for is %s: give a number."
				% [compare, str(given)]
			),
		}
	var limit: float = GdhRead.as_float(number)

	var started: int = Time.get_ticks_msec()
	var frames: int = 0
	while not _in_order(compare, limit, current) and Time.get_ticks_msec() - started < timeout_ms:
		await _host.get_tree().process_frame
		frames += 1
		if not is_instance_valid(node):
			return { "type": "error", "message": "%s was freed while waiting" % node_path }
		var watched: Dictionary = _watched(node, node_path, property, request_errors)
		if watched.has("message"):
			return watched
		current = watched["value"]
		unordered = _no_order(current, node_path, property, compare)
		if not unordered.is_empty():
			return { "type": "error", "message": unordered }

	var met: bool = _in_order(compare, limit, current)
	var answer: Dictionary = {
		"type": "condition",
		"path": node_path,
		"property": property,
		"compare": compare,
		"met": met,
		"value": _values.serialize(current),
		"elapsed_ms": Time.get_ticks_msec() - started,
		"frames": frames,
	}
	if not met:
		answer["waited_for"] = _values.serialize(number)
	return answer


static func _no_order(
	current: Variant, node_path: String, property: String, compare: String
) -> String:
	if typeof(current) == TYPE_INT or typeof(current) == TYPE_FLOAT:
		return ""
	return (
		"%s.%s holds %s, which has no order, so compare %s cannot be asked of it: use == or !=."
		% [node_path, property, type_string(typeof(current)), compare]
	)


static func _in_order(compare: String, limit: float, current: Variant) -> bool:
	var reading: float = GdhRead.as_float(current)
	var level: bool = (
		reading == limit
		or (typeof(current) == TYPE_FLOAT and GdhChanges.held_already(limit, current))
	)
	match compare:
		">=":
			return level or reading > limit
		"<=":
			return level or reading < limit
		">":
			return not level and reading > limit
		_:
			return not level and reading < limit


static func _cut_to_fit(given: Variant, type: int, node_path: String, property: String) -> String:
	if not GdhValues.cuts(given, type):
		return ""
	return (
		(
			"%s.%s holds %s and the value to wait for is %s, which %s cannot hold without changing "
			+ "it: waiting on it would answer about a state nobody asked for."
		)
		% [node_path, property, type_string(type), str(given), GdhValues.cut_by(type)]
	)


static func _not_comparable(
	current: Variant, wanted: Variant, node_path: String, property: String
) -> String:
	var types: Array[String] = [
		node_path, property, type_string(typeof(current)), GdhShapes.kind(wanted),
	]
	var objects: bool = typeof(current) == TYPE_OBJECT or typeof(wanted) == TYPE_OBJECT
	if not objects and not GdhValues.acceptable(wanted, typeof(current)):
		return (
			(
				(
					"%s.%s holds %s and the value to wait for is %s, which cannot become one:"
					+ " waiting on it would answer about a state nobody asked for."
				)
				% types
			)
			+ GdhValues.remedy(wanted, typeof(current))
		)
	if not GdhValues.comparable(current, wanted):
		return (
			(
				"%s.%s holds %s and the value to wait for is %s. Those cannot be compared, and"
				+ " waiting on it would stop the game rather than answer about it."
			)
			% types
		)
	if not GdhValues.acceptable(wanted, typeof(current)):
		return (
			(
				(
					"%s.%s holds %s and the value to wait for is %s, which cannot become one:"
					+ " waiting on it would answer about a state nobody asked for."
				)
				% types
			)
			+ GdhValues.remedy(wanted, typeof(current))
		)
	return ""


static func _enum_by_name(watched: Dictionary, sent: Variant, node_path: String) -> Array:
	var declaration: Dictionary = watched["declaration"]
	var enum_hint: bool = (
		GdhRead.as_int(declaration.get("hint", PROPERTY_HINT_NONE)) == PROPERTY_HINT_ENUM
	)
	if watched["declared"] != TYPE_INT or not enum_hint or not sent is String:
		return []
	if not watched["holder"] is Object:
		return []
	var owner: Object = watched["holder"]
	return GdhDeclared.enum_by_name(owner, declaration, str(sent), node_path)


static func _watched(
	node: Object, node_path: String, property: String, errors: GdhCallErrors.GdhCollected
) -> Dictionary:
	var before: GdhCallErrors.GdhCollected = GdhCallErrors.bind(errors)
	var looked: Dictionary = _look(node, node_path, property)
	var _rebound: GdhCallErrors.GdhCollected = GdhCallErrors.bind(before)
	return looked


static func _look(node: Object, node_path: String, property: String) -> Dictionary:
	if node is GdhFigures:
		var figures: GdhFigures = node
		return figures.read(property)
	var reached: Dictionary = GdhPaths.walk_to(node, node_path, property)
	if reached.has("message"):
		return reached
	var holder: Variant = reached["holder"]
	var named: String = reached["name"]
	var missing: String = GdhPaths.nothing_under(holder, named, str(reached["called"]))
	if not missing.is_empty():
		return { "type": "error", "message": missing }
	var slot: Dictionary = _declared_slot(holder, named)
	return {
		"value": GdhPaths.read_under(holder, named),
		"declared": slot["type"],
		"declaration": slot["declared"],
		"holder": holder,
	}


static func _declared_slot(holder: Variant, named: String) -> Dictionary:
	if not GdhSteps.method_of(named).is_empty():
		return { "type": TYPE_NIL, "class": "", "script": null, "declared": {} }
	return GdhValues.slot_declared(holder, named)


func _wait_until_said(
	node_path: String, said: String, timeout_ms: int, include_hidden: bool
) -> Dictionary:
	var started: int = Time.get_ticks_msec()
	var frames: int = 0
	var looks: int = 0
	var looked_usec: int = 0
	var held_usec: int = 0
	var next_look: int = 0
	var looked_at_frame: int = 0
	var found: bool = false
	var look: GdhLook = null
	var look_began: int = 0
	while true:
		if look == null and Time.get_ticks_usec() >= next_look:
			look = GdhLook.new(_under(node_path), said, include_hidden)
			look_began = Time.get_ticks_usec()
		if look != null:
			var held: int = look.go_on(LOOK_SLICE_USEC)
			looked_usec += held
			held_usec = maxi(held_usec, held)
			looked_at_frame = frames
			if look.done:
				looks += 1
				found = look.found
				next_look = look_began + look.took_usec * (LOOKS_APART + 1)
				look = null
		if found or Time.get_ticks_msec() - started >= timeout_ms:
			break
		await _host.get_tree().process_frame
		frames += 1
	var heard: bool = found
	if not found:
		while frames - looked_at_frame < 2:
			await _host.get_tree().process_frame
			frames += 1
		var last: GdhLook = GdhLook.new(_under(node_path), said, include_hidden)
		var held: int = last.go_on(-1)
		looks += 1
		looked_usec += held
		held_usec = maxi(held_usec, held)
		found = last.found
		heard = last.heard

	var answer: Dictionary = {
		"type": "condition",
		"path": node_path,
		"says": said,
		"met": found,
		"include_hidden": include_hidden,
		"elapsed_ms": Time.get_ticks_msec() - started,
		"frames": frames,
		"looks": looks,
		"looking_ms": looked_usec / 1000.0,
		"longest_hold_ms": held_usec / 1000.0,
	}
	if not found and heard:
		answer["unseen_note"] = (
			(
				"Something under %s says it, but is hidden or drawn outside the viewport or a "
				+ "ScrollContainer, where the player cannot read it. includeHidden true counts it "
				+ "there too"
			)
			% node_path
		)
	return answer


func _under(node_path: String) -> Node:
	return _host.get_tree().root.get_node_or_null(node_path)


class GdhFigures:
	extends RefCounted
	var _queries: Object

	func _init(queries: Object) -> void:
		_queries = queries


	func read(metric: String) -> Dictionary:
		var answer: Dictionary = _queries.call(&"get_metrics", { "metrics": [metric] })
		if answer.has("message"):
			return answer
		var data: Dictionary = answer["data"]
		return { "value": data[metric], "declared": TYPE_NIL, "declaration": {}, "holder": null }


class GdhLook:
	extends RefCounted
	var found: bool = false
	var heard: bool = false
	var done: bool = false
	var took_usec: int = 0
	var _said: String
	var _include_hidden: bool
	var _pending: Array = []

	func _init(root: Node, said: String, include_hidden: bool) -> void:
		_said = said
		_include_hidden = include_hidden
		if root != null:
			_pending.append(root)

	func go_on(budget_usec: int) -> int:
		var from: int = Time.get_ticks_usec()
		while not _pending.is_empty():
			if budget_usec >= 0 and Time.get_ticks_usec() - from >= budget_usec:
				break
			var next: Variant = _pending.pop_back()
			if not is_instance_valid(next):
				continue
			var node: Node = next
			if GdhSays.says(node, _said):
				heard = true
				if _include_hidden or GdhScreen.readable(node):
					found = true
					_pending.clear()
					break
			_pending.append_array(node.get_children(true))
		done = _pending.is_empty()
		var read: int = Time.get_ticks_usec() - from
		took_usec += read
		return read
