extends ResourceFormatLoader

const GdhReached = preload("reached.gd")

static var current: GdhReached = null
static var autoload_reached: PackedStringArray = []
static var autoloads_seen: bool = false

var _file: FileAccess = null
var _mutex: Mutex = Mutex.new()
var _seen: Dictionary[String, bool] = {}
var _fresh: PackedStringArray = []
var _files: PackedStringArray = []
var _resident: Dictionary[String, bool] = {}


static func start(into: String) -> void:
	var file: FileAccess = FileAccess.open(into, FileAccess.WRITE)
	if file == null:
		push_error(
			(
				"gdharness test could not write what the run loads to %s: %s"
				% [into, error_string(FileAccess.get_open_error())]
			)
		)
		return
	current = GdhReached.new()
	current._file = file
	current._files = project_files()
	ResourceLoader.add_resource_format_loader(current, true)


static func stop() -> void:
	if current == null:
		return
	ResourceLoader.remove_resource_format_loader(current)
	current._file.close()
	current = null


static func project_files() -> PackedStringArray:
	var found: PackedStringArray = []
	var pending: PackedStringArray = ["res://"]
	while not pending.is_empty():
		var directory: String = pending[pending.size() - 1]
		pending.remove_at(pending.size() - 1)
		if FileAccess.file_exists(directory.path_join(".gdignore")):
			continue
		if (directory != "res://"
				and FileAccess.file_exists(directory.path_join("project.godot"))):
			continue
		var at: DirAccess = DirAccess.open(directory)
		if at == null:
			continue
		for file: String in at.get_files():
			if not file.ends_with(".import") and not file.ends_with(".uid"):
				var _file_found: bool = found.append(directory.path_join(file))
		for inner: String in at.get_directories():
			if not inner.begins_with("."):
				var _inner: bool = pending.append(directory.path_join(inner))
	return found


func _recognize_path(path: String, _type: StringName) -> bool:
	_mutex.lock()
	if not _seen.has(path):
		_seen[path] = true
		var _asked: bool = _fresh.append(path)
	_mutex.unlock()
	return false


func _get_recognized_extensions() -> PackedStringArray:
	return []


func _handles_type(_type: StringName) -> bool:
	return false


func autoloaded() -> void:
	if autoloads_seen:
		_fresh = autoload_reached.duplicate()
	else:
		autoload_reached = _fresh.duplicate()
		autoloads_seen = true
	written({ "autoloads": true })


func began(suite: String) -> void:
	var resident: PackedStringArray = []
	_resident.clear()
	for path: String in _files:
		if ResourceLoader.has_cached(path):
			var _held: bool = resident.append(path)
			_resident[path] = true
	written({ "began": suite, "resident": resident })


func ended(suite: String) -> void:
	swept()
	written({ "suite": suite })


func part(suite: String) -> void:
	swept()
	_mutex.lock()
	var loaded: PackedStringArray = _fresh
	_fresh = []
	_mutex.unlock()
	stored({ "part": suite, "reached": loaded })


func swept() -> void:
	_mutex.lock()
	var unseen: PackedStringArray = []
	for path: String in _files:
		if not _seen.has(path) and not _resident.has(path):
			var _unseen: bool = unseen.append(path)
	_mutex.unlock()
	var cached: PackedStringArray = []
	for path: String in unseen:
		if ResourceLoader.has_cached(path):
			var _cached: bool = cached.append(path)
	_mutex.lock()
	for path: String in cached:
		if not _seen.has(path):
			_seen[path] = true
			var _held: bool = _fresh.append(path)
	_mutex.unlock()


func written(fields: Dictionary) -> void:
	_mutex.lock()
	fields["reached"] = _fresh
	_fresh = []
	_seen.clear()
	_mutex.unlock()
	stored(fields)


func stored(fields: Dictionary) -> void:
	var _stored: bool = _file.store_line(JSON.stringify(fields))
	_file.flush()
