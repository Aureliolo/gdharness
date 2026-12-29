extends RefCounted

const GdhCallErrors = preload("call_errors.gd")
const GdhContainers = preload("runtime_containers.gd")
const GdhDeclared = preload("declared_values.gd")
const GdhFitting = preload("runtime_fitting.gd")
const GdhMembers = preload("runtime_members.gd")
const GdhPaths = preload("runtime_paths.gd")
const GdhRead = preload("reading.gd")
const GdhRefusals = preload("runtime_refusals.gd")
const GdhResults = preload("runtime_results.gd")
const GdhShapes = preload("value_shapes.gd")
const GdhSteps = preload("runtime_path_steps.gd")
const GdhValues = preload("runtime_values.gd")

var _host: Node
var _values: GdhValues
var _fitting: GdhFitting
var _results: GdhResults


func _init(host: Node, values: GdhValues) -> void:
	_host = host
	_values = values
	_fitting = GdhFitting.new(host, values)
	_results = GdhResults.new(values)


func call_method(params: Dictionary) -> Dictionary:
	var request_errors: GdhCallErrors.GdhCollected = GdhCallErrors.bound()
	var node_path: String = str(params.get("path", ""))
	var method: String = str(params.get("method", ""))
	var args: Array = params.get("args", [])

	if node_path.is_empty() or method.is_empty():
		return { "type": "error", "message": "Node path and method required" }

	var standing: Dictionary = _call_target(node_path, method)
	if standing.has("message"):
		return standing
	var node: Node = standing["node"]
	var target: Object = standing["object"]

	var reached: Dictionary = GdhPaths.walk_to(target, node_path, method)
	if reached.has("message"):
		return reached

	if not reached["holder"] is Object:
		return _called_on_value(reached, params)
	var holder: Object = reached["holder"]
	var named: String = reached["name"]
	var not_called: String = _not_callable(holder, named, str(reached["called"]))
	if not not_called.is_empty():
		return { "type": "error", "message": not_called }
	if not GdhSteps.method_of(named).is_empty():
		named = GdhSteps.method_of(named)

	# Checked before the call: callv raises inside the game on an argument that cannot be converted.
	var count: String = _argument_count_refused(holder, named, args.size())
	if not count.is_empty():
		return { "type": "error", "message": "%s.%s %s" % [reached["called"], named, count] }
	var given: GdhArguments = GdhArguments.new(named, node, node_path)
	for index: int in args.size():
		var refused: Dictionary = _take_argument(given, args[index], index, reached)
		if not refused.is_empty():
			return refused
	var deserialized_args: Array = given.values
	var outside: PackedStringArray = PackedStringArray(given.outside)

	var caught: GdhCallErrors = GdhCallErrors.new()
	OS.add_logger(caught)
	var began: int = Time.get_ticks_usec()
	var result: Variant = holder.callv(named, deserialized_args)
	OS.remove_logger(caught)
	var awaited: bool = _awaiting(result)
	if awaited:
		var state: Object = result
		result = await Signal(state, &"completed")
	var elapsed: int = Time.get_ticks_usec() - began

	if not caught.refused.is_empty():
		return {
			"type": "error",
			"message": _call_refused(reached, named, caught.refused, given.by_engine_class),
		}

	var answer: Dictionary = {
		"type": "method_result",
		"path": node_path,
		"method": method,
		"result": _values.serialize(result),
		"elapsed_usec": elapsed,
	}
	if is_instance_valid(holder):
		var named_result: String = _values.returned_enum_name(holder, named, result)
		if not named_result.is_empty():
			answer["result_named"] = named_result
	_note_call(answer, awaited, outside, caught, named)
	var asked: Variant = params.get("properties")
	if GdhResults.reads_the_result(asked):
		var before: GdhCallErrors.GdhCollected = GdhCallErrors.bind(request_errors)
		answer.merge(_results.read_off_result(result, asked))
		var _rebound: GdhCallErrors.GdhCollected = GdhCallErrors.bind(before)
	return answer


static func _awaiting(result: Variant) -> bool:
	if not result is Object:
		return false
	var state: Object = result
	return state != null and state.get_class() == "GDScriptFunctionState"


func _not_callable(holder: Object, named: String, called: String) -> String:
	var method: String = GdhSteps.method_of(named)
	var not_called: String = _instance_method(
		holder, named if method.is_empty() else method, called
	)
	if not_called.is_empty():
		not_called = _not_a_method_to_call(holder, named, called)
	return not_called


static func _note_call(
	answer: Dictionary,
	awaited: bool,
	outside: PackedStringArray,
	caught: GdhCallErrors,
	named: String
) -> void:
	if awaited:
		answer["awaited"] = true
	if not outside.is_empty():
		answer["outside_declared"] = " ".join(outside)
	GdhCallErrors.keep_reported(answer, "errors", caught.raised)
	GdhCallErrors.keep_reported(answer, "warnings", caught.warned)
	if caught.ended_at.has(named):
		answer["ended_by_error_at"] = caught.ended_at[named]


func _call_target(node_path: String, method: String) -> Dictionary:
	var root: Node = _host.get_tree().root
	var standing: Dictionary = GdhValues.class_at(root, node_path)
	if not standing.is_empty():
		return standing
	standing = GdhValues.target_at(root, node_path, true, PackedStringArray([method]))
	if not standing.has("message") or not node_path.is_valid_ascii_identifier():
		return standing
	var classes: Array[String] = []
	for declared: Dictionary in ProjectSettings.get_global_class_list():
		classes.append(str(declared.get("class", "")))
	var close: PackedStringArray = GdhRead.nearest(node_path, PackedStringArray(classes))
	standing["message"] = (
		(
			"%s. No global class is called %s either%s. A static function is called with "
			+ "its class's name or its script's res:// path as the path."
		)
		% [
			str(standing["message"]).trim_suffix("."),
			node_path,
			"" if close.is_empty() else ", and the nearest %s" % GdhRead.are_named(close),
		]
	)
	return standing


func _called_on_value(reached: Dictionary, params: Dictionary) -> Dictionary:
	var args: Array = params.get("args", [])
	var called_on: Variant = reached["holder"]
	var spelled: String = str(reached["name"])
	if GdhSteps.method_of(spelled).is_empty():
		spelled += "()"
	var answers: bool = GdhPaths.can_read(called_on, spelled)
	if args.is_empty() and answers:
		var read_from: int = Time.get_ticks_usec()
		var answered: Variant = GdhPaths.read_under(called_on, spelled)
		var read_for: int = Time.get_ticks_usec() - read_from
		var listed: Dictionary = {
			"type": "method_result",
			"path": str(params.get("path", "")),
			"method": str(params.get("method", "")),
			"result": _values.serialize(answered),
			"elapsed_usec": read_for,
		}
		var asked_of_it: Variant = params.get("properties")
		if GdhResults.reads_the_result(asked_of_it):
			listed.merge(_results.read_off_result(answered, asked_of_it))
		return listed
	var why: String = (
		"%s:%s takes no arguments" % [reached["called"], spelled]
		if answers
		else GdhRefusals.nothing_there(called_on, spelled, str(reached["called"]))
	)
	if GdhContainers.composite(called_on) or GdhContainers.textual(called_on):
		return { "type": "error", "message": why }
	var sort: String = "a list"
	if called_on is Dictionary:
		sort = "a map"
	elif GdhContainers.packed(called_on):
		sort = "a packed list"
	var method: String = str(params.get("method", ""))
	return {
		"type": "error", "message": "%s. %s" % [why, _instead_of_a_call(reached, method, sort)],
	}


static func _instead_of_a_call(reached: Dictionary, method: String, sort: String) -> String:
	var own: String = GdhSteps.method_of(str(reached["name"]))
	if own.is_empty():
		own = str(reached["name"])
	var steps: PackedStringArray = GdhSteps.steps_of(method)
	var _shortened: int = steps.resize(steps.size() - 1)
	var holding: String = ":".join(steps)
	var through_a_call: bool = false
	for step: String in steps:
		through_a_call = through_a_call or not GdhSteps.method_of(step).is_empty()
	var the: String = "the " + sort.trim_prefix("a ")
	match GdhContainers.container_method(reached["holder"], own):
		"changes":
			if through_a_call:
				return (
					(
						"%s() changes %s: to change it, call a method of the game that changes it, "
						+ "since %s is returned by a call, and runtime_invoke set does not write "
						+ "into what a call returns"
					)
					% [own, the, reached["called"]]
				)
			return (
				(
					"%s() changes %s: to change it, give %s its new value whole with "
					+ "runtime_invoke set, property %s, or call a method of the game that changes "
					+ "it"
				)
				% [own, the, reached["called"], holding]
			)
		"reads":
			return (
				(
					"To look in %s with %s(), read %s whole with runtime_inspect property, "
					+ "property %s, and look in what comes back"
				)
				% [the, own, reached["called"], holding]
			)
	return (
		"A method of what %s holds is called on the element, as in %s:0:%s"
		% [sort, reached["called"], reached["name"]]
	)


func fitted_arguments(reached: Dictionary, named: String, args: Array) -> Dictionary:
	var given: GdhArguments = GdhArguments.new(named, _host.get_tree().root, "/root")
	for index: int in args.size():
		var refused: Dictionary = _take_argument(given, args[index], index, reached)
		if not refused.is_empty():
			return refused
	return { "values": given.values }


func _take_argument(
	given: GdhArguments, arg: Variant, index: int, reached: Dictionary
) -> Dictionary:
	var holder: Object = reached["holder"]
	var named: String = given.named
	var node: Node = given.node
	var node_path: String = given.node_path
	var wants: int = _values.parameter_type(holder, named, index)
	if wants == TYPE_OBJECT and (arg is String or arg is Dictionary):
		var declared: String = _values.parameter_class(holder, named, index)
		var named_object: Dictionary = _fitting.object_named(node, node_path, arg, declared)
		if named_object.has("message"):
			return {
				"type": "error",
				"message":
				(
					"%s.%s argument %d: %s"
					% [reached["called"], named, index + 1, named_object["message"]]
				),
			}
		var resolved: Object = named_object["object"]
		if resolved != null and ClassDB.class_exists(declared):
			given.by_engine_class[index + 1] = [declared, GdhValues.class_of(resolved)]
		given.values.append(named_object["object"])
		return {}
	var argument: Dictionary = _argument_for(arg, index, reached, named, node, node_path)
	if argument.has("message"):
		return argument
	given.values.append(argument["value"])
	var choices: Dictionary = _values.parameter_enum(holder, named, index)
	if not choices.is_empty():
		var values: Dictionary = choices["values"]
		var stray: String = GdhDeclared.outside_enum_argument(
			index, str(choices["enum"]), argument["value"], values
		)
		if not stray.is_empty():
			given.outside.append(stray)
	return {}


func _argument_for(
	sent: Variant, index: int, reached: Dictionary, named: String, node: Node, node_path: String
) -> Dictionary:
	var holder: Object = reached["holder"]
	var called: String = reached["called"]
	var wants: int = _values.parameter_type(holder, named, index)
	var choices: Dictionary = _values.parameter_enum(holder, named, index)
	var values: Dictionary = choices.get("values", {})
	if not choices.is_empty() and sent is String and not str(sent).strip_edges().is_valid_int():
		var chosen: Variant = GdhDeclared.enum_named(values, str(sent))
		if chosen == null:
			return {
				"type": "error",
				"message":
				GdhDeclared.enum_argument_refusal(
					"%s.%s" % [called, named], index, str(choices["enum"]), str(sent), values
				),
			}
		return { "value": chosen }
	var packed: Variant = GdhValues.packed_template(wants)
	if packed != null and sent is Array:
		var elements: Dictionary = _values.typed_like(
			sent, packed, _fitting.element_object.bind(node, node_path)
		)
		if elements.has("message"):
			return {
				"type": "error",
				"message":
				(
					"%s.%s takes %s as argument %d: %s"
					% [called, named, type_string(wants), index + 1, elements["message"]]
				),
			}
	if GdhValues.cuts(sent, wants):
		return {
			"type": "error",
			"message":
			(
				(
					"%s.%s takes %s as argument %d and was given %s, which %s cannot hold without "
					+ "changing it"
				)
				% [
					called,
					named,
					type_string(wants),
					index + 1,
					JSON.stringify(sent),
					GdhValues.cut_by(wants),
				]
			),
		}
	var rounded: String = GdhValues.inexact(sent, wants)
	if not rounded.is_empty():
		return {
			"type": "error",
			"message": "%s.%s takes int as argument %d: %s." % [called, named, index + 1, rounded],
		}
	var given: Variant = _values.fitted(sent, wants)
	if not GdhValues.acceptable(given, wants):
		return {
			"type": "error",
			"message":
			(
				"%s.%s takes %s as argument %d and was given %s, which cannot be converted.%s"
				% [
					called,
					named,
					type_string(wants),
					index + 1,
					GdhShapes.kind(sent),
					GdhValues.remedy(sent, wants),
				]
			),
		}
	# A typed list or map is built as one: a plain one handed to such a parameter raises inside the
	# game.
	var container: Variant = _values.parameter_container(holder, named, index)
	if container == null:
		return { "value": given }
	var typed: Dictionary = _values.typed_like(
		given, container, _fitting.element_object.bind(node, node_path)
	)
	if typed.has("message"):
		return {
			"type": "error",
			"message":
			(
				"%s.%s takes a typed %s as argument %d: %s"
				% [called, named, GdhFitting.sort_of(container), index + 1, typed["message"]]
			),
		}
	return { "value": typed["value"] }


static func _call_refused(
	reached: Dictionary, named: String, refused: String, by_engine_class: Dictionary
) -> String:
	var message: String = (
		"%s.%s did not run: the engine refused the call: %s"
		% [reached["called"], named, refused.trim_suffix(".")]
	)
	var position: RegExMatch = (
		RegEx.create_from_string(r"Cannot convert argument (\d+)").search(refused)
	)
	if position != null and by_engine_class.has(int(position.get_string(1))):
		var checked: Array = by_engine_class[int(position.get_string(1))]
		message += (
			(
				". The parameter is declared as %s, which is also how the engine names a "
				+ "script class with no class_name. If it is one, the object given has the "
				+ "right class and another script: it is %s"
			)
			% checked
		)
	return message + "."


static func _not_a_method_to_call(holder: Object, named: String, called: String) -> String:
	var method: String = named
	if not GdhSteps.method_of(named).is_empty():
		var bracketed: Dictionary = GdhSteps.arguments_of(named)
		var in_brackets: Array = bracketed.get("args", [])
		if bracketed.has("message") or not in_brackets.is_empty():
			return (
				(
					"%s:%s: the method a call ends on takes its arguments under args, not in its "
					+ "brackets"
				)
				% [called, named]
			)
		method = GdhSteps.method_of(named)
	if holder.has_method(method):
		return ""
	return GdhMembers.with_methods_offered("%s has no method %s" % [called, method], holder, method)


static func _instance_method(holder: Object, method: String, called: String) -> String:
	if not holder is Script:
		return ""
	var script: Script = holder
	for entry: Dictionary in script.get_script_method_list():
		if (
			str(entry.get("name", "")) != method
			or GdhRead.as_int(entry.get("flags", 0)) & METHOD_FLAG_STATIC
		):
			continue
		return (
			(
				"%s.%s is not static, so it runs on an instance of the class: call it on a node "
				+ "carrying %s, or on an object a path from one reaches"
			)
			% [called, method, script.resource_path]
		)
	return ""


static func _argument_count_refused(holder: Object, method: String, given: int) -> String:
	if given == holder.get_method_argument_count(method):
		return ""
	for entry: Dictionary in GdhValues.methods_of(holder):
		if str(entry.get("name", "")) != method:
			continue
		var parameters: Array = entry.get("args", [])
		var defaults: Array = entry.get("default_args", [])
		var most: int = parameters.size()
		var least: int = most - defaults.size()
		var any_more: bool = (GdhRead.as_int(entry.get("flags", 0), 0) & METHOD_FLAG_VARARG) != 0
		if given >= least and (given <= most or any_more):
			return ""
		var takes: String = "%d" % least
		if any_more:
			takes = "at least %d" % least
		elif most != least:
			takes = "%d to %d" % [least, most]
		var one: bool = least == 1 and (most == least or any_more)
		return "takes %s argument%s and was given %d" % [takes, "" if one else "s", given]
	return ""


class GdhArguments:
	var named: String
	var node: Node
	var node_path: String
	var values: Array = []
	var by_engine_class: Dictionary = {}
	var outside: Array[String] = []

	func _init(p_named: String, p_node: Node, p_node_path: String) -> void:
		named = p_named
		node = p_node
		node_path = p_node_path
