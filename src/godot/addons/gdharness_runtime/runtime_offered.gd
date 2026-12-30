extends RefCounted

const GdhCalls = preload("runtime_calls.gd")
const GdhValues = preload("runtime_values.gd")
const HOW: String = (
	"A game offers one from its own script: "
	+ "var gdh: Node = get_node_or_null(^\"/root/GdharnessRuntime\"), then "
	+ "if gdh: gdh.call(&\"add_command\", \"save_state\", \"Saves the run\", save_state)"
)

var _host: Node
var _values: GdhValues
var _calls: GdhCalls


func _init(host: Node, values: GdhValues) -> void:
	_host = host
	_values = values
	_calls = GdhCalls.new(host, values)


func list_commands(_params: Dictionary) -> Dictionary:
	var offered: Dictionary = _host.get("offered_commands")
	var listed: Array[Dictionary] = []
	for called: String in offered:
		var entry: Dictionary = offered[called]
		var run: Callable = entry["run"]
		if run.is_valid():
			listed.append(
				{
					"name": called,
					"description": entry["description"],
					"arguments": _arguments_of(run),
				}
			)
	var answer: Dictionary = { "type": "commands", "commands": listed }
	if listed.is_empty():
		answer["note"] = "This game offers no commands. " + HOW
	return answer


func run_command(params: Dictionary) -> Dictionary:
	var called: String = str(params.get("command", ""))
	var args: Array = params.get("args", [])
	var offered: Dictionary = _host.get("offered_commands")
	if not offered.has(called):
		return _error(
			(
				"This game offers no command %s. %s"
				% [
					called,
					HOW if offered.is_empty() else "It offers %s" % ", ".join(offered.keys()),
				]
			)
		)
	var entry: Dictionary = offered[called]
	var run: Callable = entry["run"]
	if not run.is_valid():
		return _error("%s was offered by an object that has since been freed" % called)
	if args.size() > run.get_argument_count():
		return _error(
			(
				"%s takes at most %d arguments and was given %d"
				% [called, run.get_argument_count(), args.size()]
			)
		)
	var holder: Object = run.get_object()
	var method: String = run.get_method()
	if holder != null and holder.has_method(method):
		var fitted: Dictionary = _calls.fitted_arguments(
			{ "holder": holder, "called": called }, method, args
		)
		if fitted.has("message"):
			return fitted
		args = fitted["values"]
	return await _run(called, run, args)


func _run(called: String, run: Callable, args: Array) -> Dictionary:
	var failures: GdhFailures = GdhFailures.new(_script_of(run))
	OS.add_logger(failures)
	var result: Variant = await run.callv(args)
	OS.remove_logger(failures)
	if not failures.found.is_empty():
		return _error("%s failed: %s" % [called, " | ".join(failures.found)])
	return { "type": "command_result", "command": called, "result": _values.serialize(result) }


static func _script_of(run: Callable) -> String:
	var holder: Object = run.get_object()
	if holder == null:
		return ""
	var held: Variant = holder if holder is Script else holder.get_script()
	if not held is Script:
		return ""
	var script: Script = held
	return script.resource_path


static func _arguments_of(run: Callable) -> Array[Dictionary]:
	var info: Dictionary = {}
	var holder: Object = run.get_object()
	if holder != null:
		var methods: Array[Dictionary] = (
			(holder as Script).get_script_method_list()
			if holder is Script
			else holder.get_method_list()
		)
		for method: Dictionary in methods:
			if method["name"] == run.get_method():
				info = method
				break
	var declared: Array = info.get("args", [])
	var defaults: Array = info.get("default_args", [])
	var listed: Array[Dictionary] = []
	for index: int in run.get_argument_count():
		if index >= declared.size():
			listed.append({ "name": "argument %d" % (index + 1), "type": "Variant" })
			continue
		var one: Dictionary = declared[index]
		var argument: Dictionary = { "name": one["name"], "type": _type_of(one) }
		if index >= declared.size() - defaults.size():
			argument["optional"] = true
		listed.append(argument)
	return listed


static func _type_of(argument: Dictionary) -> String:
	var type: int = argument["type"]
	var declared_class: String = argument["class_name"]
	if not declared_class.is_empty():
		return declared_class
	return "Variant" if type == TYPE_NIL else type_string(type)


static func _error(message: String) -> Dictionary:
	return { "type": "error", "message": message }


# Only an error with the command's own script on its stack is its failure: a command that awaits
# shares its frames with the rest of the game.
class GdhFailures:
	extends Logger
	var found: PackedStringArray = []
	var _script: String

	func _init(script: String) -> void:
		_script = script

	func _log_message(_message: String, _error: bool) -> void:
		pass

	# The engine's own signature for a Logger, eight parameters and not this project's to shape.
	# gdstyle:ignore=quality/max-parameters
	func _log_error(
		_function: String,
		_file: String,
		_line: int,
		code: String,
		rationale: String,
		_editor_notify: bool,
		error_type: int,
		script_backtraces: Array[ScriptBacktrace],
	) -> void:
		if error_type == ERROR_TYPE_WARNING or OS.get_thread_caller_id() != OS.get_main_thread_id():
			return
		for trace: ScriptBacktrace in script_backtraces:
			for frame: int in trace.get_frame_count():
				if trace.get_frame_file(frame) == _script:
					var _added: bool = found.append(rationale if not rationale.is_empty() else code)
					return
