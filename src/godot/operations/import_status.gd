extends RefCounted

const GdhRead = preload("reading.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhImportableFiles = preload("importable_files.gd")
const GdhLog = preload("logger.gd")
const IMPORTER_VERSIONS: Dictionary[String, int] = { "scene": 1, "animation_library": 1 }
const VRAM_FORMATS: Array[String] = ["s3tc_bptc", "etc2_astc"]
const EDITOR_DIRECTORY: String = "res://.godot/editor"
const EDITOR_CACHE_PREFIX: String = "filesystem_cache"

var _log: GdhLog
var _files: GdhFileWalk = GdhFileWalk.new()
var _importable: GdhImportableFiles = GdhImportableFiles.new()
var _sidecar_md5s: Variant = null


func _init(p_log: GdhLog) -> void:
	_log = p_log


func get_import_status(params: Dictionary) -> Dictionary:
	var resource_path: String = str(params.get("resource_path", ""))
	var include_up_to_date: bool = GdhRead.as_bool(params.get("include_up_to_date", false))

	_log.info(
		(
			"Getting import status"
			+ (" for: " + resource_path if not resource_path.is_empty() else " for all resources")
		)
	)

	var resources: Array[Dictionary] = []
	var beside: Array[Dictionary] = []
	var summary: Dictionary = {
		"total": 0,
		"needs_reimport": 0,
		"failed": 0,
		"up_to_date": 0,
		"missing_source": 0,
		"not_imported": 0,
	}

	if not resource_path.is_empty():
		var full_path: String = resource_path
		if not full_path.begins_with("res://"):
			full_path = "res://" + full_path

		if (
			not FileAccess.file_exists(full_path)
			and not FileAccess.file_exists(full_path + ".import")
		):
			return _log.failure(
				_files.with_nearest_files(
					"Nothing is at %s, and no import sidecar names it" % full_path, full_path
				)
			)
		var status: Dictionary = _import_status_of(full_path, full_path + ".import")
		resources.append(status)
		_tally(summary, status)
		if (
			GdhRead.as_bool(params.get("beside_project", false))
			and (include_up_to_date or status["status"] in ["needs_reimport", "failed"])
		):
			beside = _project_statuses()
	else:
		for status: Dictionary in _project_statuses():
			if include_up_to_date or status["status"] != "up_to_date":
				resources.append(status)

			_tally(summary, status)

	var answer: Dictionary = { "resources": resources, "summary": summary }
	if not beside.is_empty():
		answer["project"] = beside
	if resource_path.is_empty() and summary["total"] == 0:
		answer["note"] = (
			"Nothing in this project is imported: the engine imports images, audio, fonts, models "
			+ "and the like, found by extension or by a .import sidecar beside them, and loads "
			+ "scripts and scenes as they are."
		)
	return answer


func _project_statuses() -> Array[Dictionary]:
	var found: Dictionary[String, bool] = {}
	for res_path: String in _files.find_files_with_extensions(
		"res://",
		GdhImportableFiles.IMPORTABLE_EXTENSIONS,
	):
		found[res_path] = true
	for sidecar: String in _files.find_files_with_extensions("res://", ["import"]):
		found[sidecar.trim_suffix(".import")] = true
	var paths: Array[String] = []
	paths.assign(found.keys())
	paths.sort()
	var statuses: Array[Dictionary] = []
	for res_path: String in paths:
		statuses.append(_import_status_of(res_path, res_path + ".import"))
	return statuses


func _tally(summary: Dictionary, status: Dictionary) -> void:
	summary["total"] += 1
	var state: String = status["status"]
	if summary.has(state):
		summary[state] += 1


func _import_status_of(resource_path: String, import_file_path: String) -> Dictionary:
	var source_exists: bool = FileAccess.file_exists(resource_path)
	if not source_exists:
		return {
			"path": resource_path,
			"status": "missing_source",
			"import_file_exists": FileAccess.file_exists(import_file_path),
			"source_exists": false,
		}

	var import_file_exists: bool = FileAccess.file_exists(import_file_path)
	if not import_file_exists:
		var never: String = _importable.never_imported(resource_path)
		return {
			"path": resource_path,
			"status": "needs_reimport" if never.is_empty() else "not_imported",
			"reason": "it has not been imported" if never.is_empty() else never,
			"import_file_exists": false,
			"source_exists": true,
		}

	var status: Dictionary = {
		"path": resource_path,
		"status": "up_to_date",
		"import_file_exists": true,
		"source_exists": true,
	}

	var sidecar: ConfigFile = ConfigFile.new()
	var stale: Dictionary = (
		_stale("its import file cannot be read")
		if sidecar.load(import_file_path) != OK
		else _sidecar_staleness(resource_path, import_file_path, sidecar)
	)
	var kept: bool = str(sidecar.get_value("remap", "importer", "")) in ["keep", "skip"]
	if stale.is_empty() and not kept:
		stale = _import_staleness(resource_path, sidecar)
	status.merge(stale, true)
	return status


static func _stale(reason: String) -> Dictionary:
	return { "status": "needs_reimport", "reason": reason }


func _sidecar_staleness(
	resource_path: String, import_file_path: String, sidecar: ConfigFile
) -> Dictionary:
	var imported_from: String = _imported_sidecar_md5s().get(resource_path, "")
	if not imported_from.is_empty() and FileAccess.get_md5(import_file_path) != imported_from:
		return _stale("its import file changed after it was imported, as setting an option does")

	var valid: Variant = sidecar.get_value("remap", "valid", true)
	if valid is bool and not valid:
		return {
			"status": "failed",
			"reason":
			"its last import failed, and the editor does not try a failed import again on its own",
		}
	return {}


static func _import_staleness(resource_path: String, sidecar: ConfigFile) -> Dictionary:
	var by_importer: Dictionary = _importer_staleness(sidecar)
	if not by_importer.is_empty():
		return by_importer

	var outputs: Array[String] = _outputs_of(sidecar)
	if outputs.is_empty() and not _names_a_path(sidecar):
		return _stale(
			(
				"its import file names no imported output, as one written before the engine "
				+ "imports from it does"
			)
		)

	var missing: Array[String] = []
	for output: String in outputs:
		if not FileAccess.file_exists(output):
			missing.append(output)
	if not missing.is_empty():
		var gone: Dictionary = _stale("its imported output is not on disk")
		gone["missing_outputs"] = missing
		return gone

	var changed: Dictionary = _changed_since_import(resource_path, sidecar, outputs)
	if not changed.is_empty():
		return changed
	return _imported_without_images(resource_path, sidecar)


static func _importer_staleness(sidecar: ConfigFile) -> Dictionary:
	var importer: String = str(sidecar.get_value("remap", "importer", ""))
	var version: int = GdhRead.as_int(sidecar.get_value("remap", "importer_version", 0))
	var current: int = GdhRead.as_int(IMPORTER_VERSIONS.get(importer, 0))
	if current > version:
		return _stale(
			(
				(
					"it was imported at version %d of the %s importer, and this engine imports at "
					+ "version %d"
				)
				% [version, importer, current]
			)
		)
	var lacking: Array[String] = _vram_formats_lacking(sidecar.get_value("remap", "metadata", {}))
	if not lacking.is_empty():
		return _stale(
			(
				"the project now asks for "
				+ ", ".join(lacking)
				+ " textures, and this import did not write them"
			)
		)

	if not sidecar.has_section_key("remap", "uid"):
		return _stale("its import file has no uid, which the import writes")
	return {}


static func _changed_since_import(
	resource_path: String, sidecar: ConfigFile, outputs: Array[String]
) -> Dictionary:
	var source_file: String = str(sidecar.get_value("deps", "source_file", ""))
	if not source_file.is_empty() and source_file != resource_path:
		return _stale("its import file was written for " + source_file)

	var recorded: Dictionary = _recorded_md5s(resource_path)
	var recorded_source: String = recorded.get("source_md5", "")
	if recorded_source.is_empty():
		return _stale("its import recorded no hash of its source")
	if FileAccess.get_md5(resource_path) != recorded_source:
		return _stale("the source changed after it was imported")

	var recorded_outputs: String = recorded.get("dest_md5", "")
	if (
		not outputs.is_empty()
		and not recorded_outputs.is_empty()
		and _md5_of_all(outputs) != recorded_outputs
	):
		return _stale("its imported output changed after it was imported")
	return {}


static func _imported_without_images(resource_path: String, sidecar: ConfigFile) -> Dictionary:
	var without: Array[String] = []
	var images: Array[String] = _images_of(resource_path)
	if not images.is_empty() and not _shaped_by_a_script(sidecar):
		var depended: Dictionary[String, bool] = _depended_on(resource_path)
		for image: String in images:
			if FileAccess.file_exists(image + ".import") and not depended.has(image):
				without.append(image)
	if without.is_empty():
		return {}
	var built: Dictionary = _stale(
		"it was imported without images it uses, which were not imported yet"
	)
	built["imported_without"] = without
	return built


static func _vram_formats_lacking(metadata: Variant) -> Array[String]:
	var lacking: Array[String] = []
	if not metadata is Dictionary:
		return lacking
	var meta: Dictionary = metadata
	if not GdhRead.as_bool(meta.get("vram_texture", false)):
		return lacking
	var written: Variant = meta.get("imported_formats", [])
	var formats: Array = written if written is Array else []
	for format: String in VRAM_FORMATS:
		var asked: bool = GdhRead.as_bool(
			ProjectSettings.get_setting(
				"rendering/textures/vram_compression/import_" + format, false
			)
		)
		if asked and format not in formats:
			lacking.append(format)
	return lacking


static func _recorded_md5s(resource_path: String) -> Dictionary:
	var record: String = (
		"res://.godot/imported/%s-%s.md5" % [resource_path.get_file(), resource_path.md5_text()]
	)
	var config: ConfigFile = ConfigFile.new()
	if config.load(record) != OK:
		return {}
	return {
		"source_md5": str(config.get_value("", "source_md5", "")),
		"dest_md5": str(config.get_value("", "dest_md5", "")),
	}


static func _md5_of_all(paths: Array[String]) -> String:
	var hashing: HashingContext = HashingContext.new()
	if hashing.start(HashingContext.HASH_MD5) != OK:
		return ""
	for path: String in paths:
		var file: FileAccess = FileAccess.open(path, FileAccess.READ)
		if file == null:
			continue
		while not file.eof_reached():
			var chunk: PackedByteArray = file.get_buffer(32768)
			if chunk.is_empty():
				break
			if hashing.update(chunk) != OK:
				return ""
	return hashing.finish().hex_encode()


func _imported_sidecar_md5s() -> Dictionary:
	if _sidecar_md5s != null:
		return _sidecar_md5s
	var found: Dictionary = {}
	_sidecar_md5s = found
	var cache: String = _editor_cache_path()
	var file: FileAccess = null if cache.is_empty() else FileAccess.open(cache, FileAccess.READ)
	if file == null:
		return found
	var directory: String = "res://"
	var first: bool = true
	while not file.eof_reached():
		var line: String = file.get_line().strip_edges()
		if first:
			first = false
			continue
		if line.is_empty():
			continue
		if line.begins_with("::"):
			var opened: PackedStringArray = line.split("::")
			if opened.size() == 3:
				directory = opened[1]
			continue
		var fields: PackedStringArray = line.split("::", true, 8)
		if fields.size() < 9:
			continue
		var slices: PackedStringArray = fields[7].split("<>")
		if slices.size() >= 7 and not slices[5].is_empty():
			found[directory.path_join(fields[0])] = slices[5]
	return found


static func _editor_cache_path() -> String:
	var newest: int = -1
	var at: DirAccess = DirAccess.open(EDITOR_DIRECTORY)
	if at == null:
		return ""
	for name: String in at.get_files():
		if (
			name.begins_with(EDITOR_CACHE_PREFIX)
			and name.trim_prefix(EDITOR_CACHE_PREFIX).is_valid_int()
		):
			newest = maxi(newest, name.trim_prefix(EDITOR_CACHE_PREFIX).to_int())
	return "" if newest < 0 else EDITOR_DIRECTORY.path_join(EDITOR_CACHE_PREFIX + str(newest))


static func _path_of(entry: String) -> String:
	var at: int = entry.rfind("::")
	return entry if at < 0 else entry.substr(at + 2)


static func _depended_on(resource_path: String) -> Dictionary[String, bool]:
	var found: Dictionary[String, bool] = {}
	var pending: Array[String] = [resource_path]
	while not pending.is_empty():
		var next: String = pending.pop_back()
		for entry: String in ResourceLoader.get_dependencies(next):
			var path: String = _path_of(entry)
			if not found.has(path):
				found[path] = true
				pending.append(path)
	return found


static func _shaped_by_a_script(sidecar: ConfigFile) -> bool:
	return not str(sidecar.get_value("params", "import_script/path", "")).is_empty()


static func _outputs_of(sidecar: ConfigFile) -> Array[String]:
	var outputs: Array[String] = []
	var listed: Variant = sidecar.get_value("deps", "dest_files", [])
	if listed is Array:
		for one: Variant in listed:
			outputs.append(str(one))
	return outputs


static func _names_a_path(sidecar: ConfigFile) -> bool:
	if not sidecar.has_section("remap"):
		return false
	for key: String in sidecar.get_section_keys("remap"):
		if key.begins_with("path"):
			return true
	return false


static func _images_of(scene_path: String) -> Array[String]:
	var images: Array[String] = []
	var text: String = ""
	match scene_path.get_extension().to_lower():
		"gltf":
			text = FileAccess.get_file_as_string(scene_path)
		"glb":
			var bytes: PackedByteArray = FileAccess.get_file_as_bytes(scene_path)
			if bytes.size() >= 20 and bytes.decode_u32(16) == 0x4e4f534a:
				var length: int = bytes.decode_u32(12)
				text = bytes.slice(20, mini(20 + length, bytes.size())).get_string_from_utf8()
	if text.is_empty():
		return images
	var parsed: Variant = GdhRead.json_or_null(text)
	if not parsed is Dictionary:
		return images
	var document: Dictionary = parsed
	var listed: Variant = document.get("images", [])
	if not listed is Array:
		return images
	for image: Variant in listed:
		if not image is Dictionary:
			continue
		var entry: Dictionary = image
		var uri: String = str(entry.get("uri", ""))
		if uri.is_empty() or uri.begins_with("data:"):
			continue
		images.append(scene_path.get_base_dir().path_join(uri.uri_decode()).simplify_path())
	return images
