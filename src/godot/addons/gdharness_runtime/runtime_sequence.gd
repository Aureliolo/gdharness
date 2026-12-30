extends RefCounted

const GdhExplore = preload("runtime_explore.gd")
const GdhRead = preload("reading.gd")
const PLAN_VARIABLE: String = "GDHARNESS_PLAYTEST"
const SETTLING_FRAMES: int = 2

var _host: Node
var _execute: Callable


func _init(host: Node, execute: Callable) -> void:
	_host = host
	_execute = execute


func run(params: Dictionary) -> Dictionary:
	return await _play(params, "", GdhExplore.new(_host, {}))


func from_environment() -> void:
	var file: String = OS.get_environment(PLAN_VARIABLE)
	OS.unset_environment(PLAN_VARIABLE)
	var plan: Variant = GdhRead.json_or_null(FileAccess.get_file_as_string(file))
	if not plan is Dictionary:
		push_error("[gdharness] no play test to run at " + file)
		_host.get_tree().quit(1)
		return
	var held: Dictionary = plan
	var explorer: GdhExplore = GdhExplore.new(_host, held)
	# The main scene enters the tree after the autoloads.
	for _frame: int in SETTLING_FRAMES:
		await _host.get_tree().process_frame
	var _answer: Dictionary = await _play(held, str(held.get("result", "")), explorer)
	_host.get_tree().quit()


func _play(plan: Dictionary, result_file: String, explorer: GdhExplore) -> Dictionary:
	var steps: Array = plan.get("steps", [])
	var watch: Array = plan.get("watch", [])
	var done: Array[Dictionary] = []
	var passed: bool = true
	var before: Dictionary = await _watched(watch)
	# What the main scene raised as it started.
	var early: String = explorer.trouble()
	passed = early.is_empty()
	while passed:
		var index: int = done.size()
		if explorer.exploring() and index == steps.size() and not explorer.played_enough():
			steps.append(explorer.next_step())
		if index >= steps.size():
			break
		var step: Dictionary = steps[index]
		var said: Dictionary = { "step": index + 1, "did": step["label"] }
		_keep(result_file, done, said, steps.size(), explorer)
		said.merge(await _take(step))
		var trouble: String = explorer.trouble()
		if said["ok"] and not trouble.is_empty():
			said["ok"] = false
			said["error"] = trouble
		var after: Dictionary = await _watched(watch)
		var changed: Dictionary = {}
		for name: String in after:
			if JSON.stringify(after[name]) != JSON.stringify(before[name]):
				changed[name] = [before[name], after[name]]
		before = after
		if not changed.is_empty():
			said["changed"] = changed
		done.append(said)
		passed = said["ok"]
	var answer: Dictionary = {
		"type": "sequence",
		"passed": passed,
		"steps": done,
		"not_run": steps.size() - done.size(),
	}
	if explorer.exploring():
		answer["taken"] = explorer.taken
		answer["began"] = explorer.began
		answer["ended"] = Engine.get_physics_frames()
		answer["early"] = early
	_write(result_file, answer)
	return answer


func _take(step: Dictionary) -> Dictionary:
	var command: String = step["command"]
	var params: Dictionary = step["params"]
	if command == "wait_physics":
		for _frame: int in GdhRead.as_int(params["frames"]):
			await _host.get_tree().physics_frame
		# What the last tick moved is seen by _process and drawn.
		await _host.get_tree().process_frame
		return { "ok": true }
	if command == "capture_screenshot" and DisplayServer.get_name() == "headless":
		return { "ok": true, "note": "Not captured: a headless game draws nothing." }
	var result: Dictionary = await _execute.call(command, params.duplicate())
	var raised: Array = result.get("errors", [])
	if result.get("type") == "error":
		return { "ok": false, "error": result.get("message", "") }
	if not raised.is_empty():
		return { "ok": false, "error": raised[0] }
	if result.get("type") == "input_held":
		return {
			"ok": false,
			"error": "The game is frozen. runtime_invoke resume it, then run this again.",
		}
	if command != "wait_until":
		return { "ok": true }
	var met: bool = result["met"]
	var seen: Dictionary = { "ok": met }
	if result.has("value"):
		seen["seen"] = result["value"]
	if result.has("unseen_note"):
		seen["note"] = result["unseen_note"]
	return seen


func _watched(watch: Array) -> Dictionary:
	var values: Dictionary = {}
	for entry: Dictionary in watch:
		var result: Dictionary = await _execute.call("get_property", entry.duplicate())
		var name: String = "%s:%s" % [entry["path"], entry["property"]]
		values[name] = result.get("value", result.get("message"))
	return values


# Written before each step, so a game that dies or hangs leaves which step it was on.
func _keep(
	file: String,
	done: Array[Dictionary],
	running: Dictionary,
	total: int,
	explorer: GdhExplore,
) -> void:
	var kept: Dictionary = {
		"steps": done,
		"running": running.duplicate(),
		"not_run": total - done.size(),
	}
	if not explorer.taken.is_empty():
		kept["taken"] = explorer.taken
		kept["began"] = explorer.began
	_write(file, kept)


static func _write(path: String, content: Dictionary) -> void:
	if path.is_empty():
		return
	var file: FileAccess = FileAccess.open(path, FileAccess.WRITE)
	if file == null:
		push_error("[gdharness] cannot write " + path)
		return
	var _written: bool = file.store_string(JSON.stringify(content, "", false))
	file.close()
