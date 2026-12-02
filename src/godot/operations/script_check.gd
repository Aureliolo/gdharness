extends RefCounted
## Compiles scripts as the engine does on load and answers what it raised. A failed script stays
## failed in the engine cache past every ResourceLoader mode, and dependants loaded after it
## compile silently, so a run ends at the first failure and the rest go to a fresh engine.

const GdhRead = preload("reading.gd")
const RELOAD: String = "GDScript::reload"
## Appended to a warning raised as an error. Mirrors `RAISED_WARNING` in src/server.ts.
const RAISED: String = " (Warning treated as error.)"
## Raised at a script that failed only through a dependency. Mirrors `DEPENDED_FAILED` in
## src/server.ts.
const DEPENDED_FAILED: String = "Failed to compile depended scripts"
## Where the project's warning levels are, each 0 to ignore, 1 to warn and 2 to raise as an error.
const WARNING_LEVELS: String = "debug/gdscript/warnings/"
const WARN: int = 1
const ERROR_LEVEL: int = 2


static func failure_line(failure: Dictionary) -> String:
	var errors: Array = failure.get("errors", [])
	var said: String = "%s does not compile" % str(failure.get("path", ""))
	if not errors.is_empty():
		var first: Dictionary = errors[0]
		var line: int = GdhRead.as_int(first.get("line", 0))
		var message: String = str(first.get("message", ""))
		said += ": line %d, %s" % [line, message] if line > 0 else ": " + message
		if errors.size() > 1:
			said += " (and %d more)" % (errors.size() - 1)
	var note: String = str(failure.get("note", ""))
	return said if note.is_empty() else "%s %s" % [said, note]


## Whether the scripts compile in a fresh engine, up to and including the first that raised an
## error. Answers [code]checked[/code], [code]failed[/code] and [code]scripts[/code] with each
## failure's errors. Read past the resource cache, so earlier loads are compiled again.
func check_scripts(params: Dictionary) -> Dictionary:
	var asked: Array = params.get("paths", [])
	var caught: GdhCaught = GdhCaught.new()
	OS.add_logger(caught)
	var checked: Array[String] = []
	var failed: Array[String] = []
	var scripts: Array[Dictionary] = []
	for entry: Variant in asked:
		var path: String = str(entry)
		checked.append(path)
		caught.raised.clear()
		var loaded: Resource = ResourceLoader.load(path, "", ResourceLoader.CACHE_MODE_IGNORE)
		var errors: Array[Dictionary] = []
		var others: Array[String] = []
		for error: Dictionary in caught.raised:
			var at: String = str(error["path"])
			if at != path:
				if not at in others:
					others.append(at)
				continue
			var found: Dictionary = {
				"line": GdhRead.as_int(error["line"]), "message": str(error["message"]),
			}
			if not found in errors:
				errors.append(found)
		if loaded == null and errors.is_empty():
			errors.append({ "line": 0, "message": "The engine could not load it as a script." })
		if errors.is_empty() and others.is_empty():
			continue
		if not errors.is_empty():
			failed.append(path)
			var one: Dictionary = { "path": path, "errors": errors }
			if not others.is_empty():
				one["dependencies_with_errors"] = others
			scripts.append(one)
		break
	OS.remove_logger(caught)
	return { "checked": checked, "failed": failed, "scripts": scripts }


## Raises every warning set to warn as an error, the one way the engine reports one outside an
## editor. Called in `_init`, since the analyser reads the levels only after the next frame, so
## autoloads keep the project's levels. Not saved.
static func raise_warnings() -> void:
	for property: Dictionary in ProjectSettings.get_property_list():
		var setting: String = str(property.get("name", ""))
		if (
			not setting.begins_with(WARNING_LEVELS)
			or GdhRead.as_int(property.get("type", TYPE_NIL)) != TYPE_INT
		):
			continue
		if GdhRead.as_int(ProjectSettings.get_setting(setting)) == WARN:
			ProjectSettings.set_setting(setting, ERROR_LEVEL)


## The warnings of each script under the levels [method raise_warnings] left. The analyser runs
## before anything compiles, so a script whose dependency failed still reports its own. Only
## warnings raised at the script's own path count, since a dependency has its own entry.
func check_warnings(params: Dictionary) -> Dictionary:
	var asked: Array = params.get("paths", [])
	var caught: GdhCaught = GdhCaught.new()
	OS.add_logger(caught)
	var checked: Array[String] = []
	var scripts: Array[Dictionary] = []
	for entry: Variant in asked:
		var path: String = str(entry)
		checked.append(path)
		caught.raised.clear()
		var _loaded: Resource = ResourceLoader.load(path, "", ResourceLoader.CACHE_MODE_IGNORE)
		var warnings: Array[Dictionary] = []
		for error: Dictionary in caught.raised:
			var message: String = str(error["message"])
			if str(error["path"]) != path or not message.ends_with(RAISED):
				continue
			var found: Dictionary = { "line": GdhRead.as_int(error["line"]), "message": message }
			if not found in warnings:
				warnings.append(found)
		if not warnings.is_empty():
			scripts.append({ "path": path, "warnings": warnings })
	OS.remove_logger(caught)
	return { "checked": checked, "scripts": scripts }


class GdhCaught:
	extends Logger

	var raised: Array[Dictionary] = []

	func _log_message(_message: String, _error: bool) -> void:
		pass

	# The engine's own signature for a Logger, eight parameters and not this project's to shape.
	# gdstyle:ignore=quality/max-parameters
	func _log_error(
		function: String,
		file: String,
		line: int,
		code: String,
		rationale: String,
		_editor_notify: bool,
		_error_type: int,
		_script_backtraces: Array[ScriptBacktrace],
	) -> void:
		if function != RELOAD:
			return
		raised.append(
			{
				"path": file,
				"line": line,
				"message": rationale if not rationale.is_empty() else code,
			}
		)
