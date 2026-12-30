extends RefCounted

const GdhFileWalk = preload("file_walk.gd")
const GdhLog = preload("logger.gd")
const GdhPatterns = preload("patterns.gd")
const SIDECAR_KINDS: Array[String] = ["gd", "gdshader", "gdshaderinc", "cs"]
const TEXT_RESOURCE_KINDS: Array[String] = ["tscn", "tres", "escn"]

var _log: GdhLog


func _init(p_log: GdhLog) -> void:
	_log = p_log


## Writes a UID into each scene and resource header that has none, changing that line only.
func stamp_uids(_params: Dictionary) -> Dictionary:
	var stamped: Array[String] = []
	var refused: Array[String] = []
	for path: String in GdhFileWalk.new().find_files_with_extensions("res://", ["tscn", "tres"]):
		if path.begins_with("res://addons/"):
			continue
		var header: String = FileAccess.get_file_as_string(path).get_slice("\n", 0)
		if not header.begins_with("[gd_") or header.contains(" uid="):
			continue
		if ResourceSaver.set_uid(path, ResourceUID.create_id()) == OK:
			stamped.append(path)
		else:
			refused.append(path)
	return { "stamped": stamped, "refused": refused }


func get_uid(params: Dictionary) -> Dictionary:
	var file_path: String = str(params.get("resource_path", ""))
	if file_path.is_empty():
		return _log.failure("resource_path is required")
	if not file_path.begins_with("res://"):
		file_path = "res://" + file_path

	_log.info("Getting UID for file: " + file_path)

	var absolute_path: String = ProjectSettings.globalize_path(file_path)
	if not FileAccess.file_exists(file_path):
		return _log.failure(
			GdhFileWalk.new().with_nearest_files("File does not exist: " + file_path, file_path)
		)

	var answer: Dictionary = { "file": file_path, "absolute_path": absolute_path }
	var found: Dictionary = uid_of(file_path)
	if found.is_empty():
		answer["uid"] = null
		answer["message"] = _why_none(file_path)
		return answer
	answer.merge(found)
	return answer


static func uid_of(file_path: String) -> Dictionary:
	var sidecar: String = file_path + ".uid"
	if FileAccess.file_exists(sidecar):
		var text: String = FileAccess.get_file_as_string(sidecar).strip_edges()
		if not text.is_empty():
			return { "uid": text, "from": sidecar }
	var import_file: String = file_path + ".import"
	if FileAccess.file_exists(import_file):
		var config: ConfigFile = ConfigFile.new()
		if config.load(import_file) == OK and config.has_section_key("remap", "uid"):
			return { "uid": str(config.get_value("remap", "uid")), "from": import_file }
	if file_path.get_extension().to_lower() in TEXT_RESOURCE_KINDS:
		var file: FileAccess = FileAccess.open(file_path, FileAccess.READ)
		if file != null:
			var header: String = file.get_line()
			file.close()
			var matched: RegExMatch = GdhPatterns.compiled('\\buid="(uid://[^"]+)"').search(header)
			if matched != null:
				return { "uid": matched.get_string(1), "from": "the file's header" }
	var id: int = ResourceLoader.get_resource_uid(file_path)
	if id != ResourceUID.INVALID_ID:
		return { "uid": ResourceUID.id_to_text(id), "from": "the engine" }
	return {}


func _why_none(file_path: String) -> String:
	var kind: String = file_path.get_extension().to_lower()
	if kind in SIDECAR_KINDS:
		return "No .uid file beside it. refresh_uids writes one for every script and shader."
	if kind in TEXT_RESOURCE_KINDS:
		return (
			"Its header carries no uid. The editor writes one when it saves the file. refresh_uids "
			+ "does not, and a headless save does not either."
		)
	if ResourceLoader.exists(file_path):
		return "The engine keeps no UID for it."
	return (
		"It has not been imported, and the import is what gives it a UID: project_import reimport "
		+ "imports it."
	)
