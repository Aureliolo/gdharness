extends Logger

var _path: String
var _file: FileAccess = null
var _console: bool = false
var _mutex: Mutex = Mutex.new()
var _writing: bool = false


func _init(path: String) -> void:
	_path = path


func take_the_console(boundary: String) -> void:
	_mutex.lock()
	_console = true
	_mutex.unlock()
	print(boundary)


func close() -> void:
	_mutex.lock()
	if _file != null:
		_file.close()
		_file = null
	_mutex.unlock()


func _log_message(message: String, _error: bool) -> void:
	_mutex.lock()
	if _console:
		_write(message if message.ends_with("\n") else message + "\n")
	_mutex.unlock()


# The engine's own signature for a Logger, eight parameters and not this project's to shape.
# gdstyle:ignore=quality/max-parameters
func _log_error(
	function: String,
	file: String,
	line: int,
	code: String,
	rationale: String,
	_editor_notify: bool,
	error_type: int,
	script_backtraces: Array[ScriptBacktrace],
) -> void:
	var kind: String
	match error_type:
		ERROR_TYPE_WARNING:
			kind = "WARNING"
		ERROR_TYPE_SCRIPT:
			kind = "SCRIPT ERROR"
		ERROR_TYPE_SHADER:
			kind = "SHADER ERROR"
		_:
			kind = "ERROR"
	var lines: Array[String] = [
		"%s: %s" % [kind, rationale if not rationale.is_empty() else code],
		"   at: %s (%s:%d)" % [function, file, line],
	]
	for backtrace: ScriptBacktrace in script_backtraces:
		lines.append(backtrace.format(3))
	_mutex.lock()
	_write("\n".join(lines) + "\n")
	_mutex.unlock()


func _write(text: String) -> void:
	if _writing:
		return
	_writing = true
	if _file == null:
		_file = (
			FileAccess.open(_path, FileAccess.READ_WRITE)
			if FileAccess.file_exists(_path)
			else FileAccess.open(_path, FileAccess.WRITE)
		)
		if _file != null:
			_file.seek_end()
	if _file != null:
		var _stored: bool = _file.store_string(text)
		_file.flush()
	_writing = false
