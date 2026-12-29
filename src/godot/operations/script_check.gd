extends RefCounted

const GdhRead = preload("reading.gd")
const GdhShaderCheck = preload("shader_check.gd")
const RELOAD: String = "GDScript::reload"
const RAISED: String = " (Warning treated as error.)"
const DEPENDED_FAILED: String = "Failed to compile depended scripts"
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


func check_scripts(params: Dictionary) -> Dictionary:
	var asked: Array = params.get("paths", [])
	if params.has("content") and str(asked[0]).ends_with(".gdshader"):
		return check_shader_text(str(asked[0]), str(params["content"]))
	var caught: GdhCaught = GdhCaught.new()
	OS.add_logger(caught)
	var checked: Array[String] = []
	var failed: Array[String] = []
	var scripts: Array[Dictionary] = []
	for entry: Variant in asked:
		var path: String = str(entry)
		checked.append(path)
		caught.raised.clear()
		var loaded: Resource = _compiled(path, params)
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
		_forget(path)
		for other: String in others:
			_forget(other)
	OS.remove_logger(caught)
	return { "checked": checked, "failed": failed, "scripts": scripts }


static func _compiled(path: String, params: Dictionary) -> Resource:
	if not params.has("content"):
		return ResourceLoader.load(path, "", ResourceLoader.CACHE_MODE_IGNORE)
	var script: GDScript = GDScript.new()
	script.source_code = str(params["content"])
	script.take_over_path(path)
	var _compiles: Error = script.reload()
	return script


func check_shader_text(path: String, content: String) -> Dictionary:
	var errors: Array[Dictionary] = GdhShaderCheck.shader_errors(path, content)
	var scripts: Array[Dictionary] = []
	var failed: Array[String] = []
	if not errors.is_empty():
		failed.append(path)
		scripts.append({ "path": path, "errors": errors })
	return { "checked": [path], "failed": failed, "scripts": scripts }


# A failed script stays in the engine's script cache, and scripts using it then compile in silence.
func _forget(path: String) -> void:
	var held: Resource = ResourceLoader.load(path)
	if held != null:
		held.set_path("")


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
		var _loaded: Resource = _compiled(path, params)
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

	# The engine's own signature for a Logger, not this project's to shape.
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
