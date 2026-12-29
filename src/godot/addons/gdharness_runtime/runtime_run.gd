extends RefCounted

const GdhRead = preload("reading.gd")
const GdhResults = preload("runtime_results.gd")
const GdhSnippet = preload("snippet.gd")
const GdhValues = preload("runtime_values.gd")
const DEFAULT_TIMEOUT_MS: int = 10000

var _host: Node
var _values: GdhValues
var _results: GdhResults


func _init(host: Node, values: GdhValues) -> void:
	_host = host
	_values = values
	_results = GdhResults.new(values)


func run_code(params: Dictionary) -> Dictionary:
	var made: Dictionary = GdhSnippet.compiled(str(params.get("code", "")), "Node")
	if not made["compiled"]:
		var unparsed: Array = made["errors"]
		var said: PackedStringArray = PackedStringArray(unparsed)
		return {
			"type": "error",
			"message": "The code did not compile, so none of it ran: %s" % " | ".join(said),
		}
	var limit: int = GdhRead.as_int(params.get("timeoutMs"), DEFAULT_TIMEOUT_MS)
	var script: GDScript = made["script"]
	var lines: PackedInt32Array = made["lines"]
	var runner: Node = script.new()
	_host.add_child(runner)
	runner.set(&"scene", _host.get_tree().current_scene)
	var caught: GdhSnippet.GdhSnippetLog = GdhSnippet.GdhSnippetLog.new(
		script.resource_path, lines
	)
	OS.add_logger(caught)
	var began: int = Time.get_ticks_usec()
	var until: int = Time.get_ticks_msec() + limit
	runner.set(&"_gdh_until", until)
	var result: Variant = runner.call(GdhSnippet.INTO)
	var state: Object = result if result is Object else null
	var awaited: bool = state != null and state.get_class() == "GDScriptFunctionState"
	var done: Array = []
	if awaited:
		var _connected: Error = state.connect(&"completed", done.append, CONNECT_ONE_SHOT)
		while done.is_empty() and Time.get_ticks_msec() < until:
			await _host.get_tree().process_frame
		result = null if done.is_empty() else done[0]
	var waiting: bool = awaited and done.is_empty()
	var elapsed: int = Time.get_ticks_usec() - began
	OS.remove_logger(caught)

	var answer: Dictionary = { "type": "code_result", "elapsed_usec": elapsed }
	if waiting:
		answer["timedOut"] = true
		answer["note"] = (
			(
				"The code was still waiting on an await at timeoutMs (%d), and was dropped there: "
				+ "nothing after that await runs. The game is running."
			)
			% limit
		)
	else:
		answer["result"] = _values.serialize(result)
		if is_instance_valid(runner) and runner.get(&"_gdh_timed_out"):
			answer["timedOut"] = true
			answer["note"] = (
				(
					"The code was still looping at timeoutMs (%d), so its loops were ended "
					+ "there and the result is what it returned after that. The game is running, "
					+ "and what the code had done stays done."
				)
				% limit
			)
		var asked: Variant = params.get("properties")
		if GdhResults.reads_the_result(asked):
			answer.merge(_results.read_off_result(result, asked))
	if not caught.found.is_empty():
		answer["errors"] = caught.found
	if is_instance_valid(runner):
		runner.queue_free()
	return answer
