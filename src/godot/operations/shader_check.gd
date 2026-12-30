extends RefCounted


static func shader_errors(path: String, unwritten: Variant = null) -> Array[Dictionary]:
	# Headless output comes back with the answer, so these errors would come twice. The marks are
	# logger.gd's, which the editor addon does not ship.
	var headless: bool = not Engine.is_editor_hint()
	if headless:
		printerr("[gdharness] aside")
	var caught: GdhShaderErrors = GdhShaderErrors.new()
	var set_aside: Dictionary = {}
	var text: String = (
		FileAccess.get_file_as_string(path) if unwritten == null else str(unwritten)
	)
	_cache_includes_from_disk(path, set_aside, text)
	OS.add_logger(caught)
	var shader: Shader = null
	if unwritten == null:
		shader = ResourceLoader.load(path, "Shader", ResourceLoader.CACHE_MODE_IGNORE) as Shader
	else:
		shader = Shader.new()
		# Relative includes resolve against the path, so it is set before the code compiles.
		shader.take_over_path(path)
		shader.code = text
	if shader != null:
		var _uniforms: Array = shader.get_shader_uniform_list()
	OS.remove_logger(caught)
	for included: String in set_aside:
		var pair: Array = set_aside[included]
		var held: ShaderInclude = pair[0]
		var fresh: ShaderInclude = pair[1]
		if fresh != null:
			fresh.resource_path = ""
		held.take_over_path(included)
	if headless:
		printerr("[gdharness] resumed")
	# A headless dummy renderer compiles nothing without a shader type and says so as an engine
	# error, so non-shader text must not read as compiling.
	if shader != null and caught.raised.is_empty() and not _declares_type(shader.code):
		caught.raised.append(
			{
				"line": 1,
				"message":
				(
					"Expected 'shader_type' at the beginning of shader. Valid types are: spatial,"
					+ " canvas_item, particles, sky, fog."
				),
			}
		)
	return caught.raised


static func _cache_includes_from_disk(
	file: String, set_aside: Dictionary, text: String, seen: Dictionary = {}
) -> void:
	# ResourceLoader.get_dependencies answers an empty list for a shader with includes, and
	# reloading compiles against the cached copy, so the lines are read from the text.
	var finder: RegEx = RegEx.create_from_string('(?m)^\\s*#\\s*include\\s+"([^"\\n]+)"')
	for found: RegExMatch in finder.search_all(text):
		var included: String = _include_path(found.get_string(1), file)
		if included.is_empty() or seen.has(included):
			continue
		seen[included] = true
		var held: ShaderInclude = ResourceLoader.get_cached_ref(included) as ShaderInclude
		if not FileAccess.file_exists(included):
			if held != null:
				set_aside[included] = [held, null]
				held.resource_path = ""
			continue
		if held != null:
			var current: ShaderInclude = (
				ResourceLoader.load(included, "ShaderInclude", ResourceLoader.CACHE_MODE_IGNORE)
				as ShaderInclude
			)
			if current != null:
				set_aside[included] = [held, current]
				# A load that skips the cache still names its path, making take_over_path a no-op,
				# so both copies give it up first.
				held.resource_path = ""
				current.resource_path = ""
				current.take_over_path(included)
		_cache_includes_from_disk(
			included, set_aside, FileAccess.get_file_as_string(included), seen
		)


static func _include_path(named: String, file: String) -> String:
	if named.begins_with("uid://"):
		var id: int = ResourceUID.text_to_id(named)
		return ResourceUID.get_id_path(id).simplify_path() if ResourceUID.has_id(id) else ""
	if named.is_absolute_path():
		return named.simplify_path()
	return file.get_base_dir().path_join(named).simplify_path()


static func _declares_type(code: String) -> bool:
	var uncommented: RegEx = RegEx.create_from_string("(?s)/\\*.*?\\*/|//[^\\n]*")
	return uncommented.sub(code, "", true).strip_edges().begins_with("shader_type")


class GdhShaderErrors:
	extends Logger

	var raised: Array[Dictionary] = []

	func _log_message(_message: String, _error: bool) -> void:
		pass

	# The engine's own signature for a Logger, eight parameters and not this project's to shape.
	# gdstyle:ignore=quality/max-parameters
	func _log_error(
		_function: String,
		_file: String,
		line: int,
		code: String,
		rationale: String,
		_editor_notify: bool,
		error_type: int,
		_script_backtraces: Array[ScriptBacktrace],
	) -> void:
		if error_type == Logger.ERROR_TYPE_SHADER:
			raised.append({ "line": line, "message": code if rationale.is_empty() else rationale })
