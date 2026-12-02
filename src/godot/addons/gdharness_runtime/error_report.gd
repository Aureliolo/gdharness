extends Logger
## The console of an editor-played game, errors and prints in engine order, written to a file. The
## debug adapter relays prints but not reports, and nobody reads the editor's stderr.

var _path: String
var _file: FileAccess = null
var _console: bool = false
## Held across a write, because the engine logs from whichever thread printed.
var _mutex: Mutex = Mutex.new()
## Set while writing, so a failure the write itself logs does not come straight back in here.
var _writing: bool = false


func _init(path: String) -> void:
	_path = path


## Writes every print from here on as well as the errors, so one file has one order. Prints
## [param boundary] first, the last print the server takes from the adapter.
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


## Appends [param text] and flushes, so the file is whole on disk after every entry: a game may be
## gone the moment after its last report. Held open, since a game printing every frame would open it
## sixty times a second. Called with the mutex held.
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
		# A line the disk would not take is a report lost, and nothing here may report that.
		var _stored: bool = _file.store_string(text)
		_file.flush()
	_writing = false
