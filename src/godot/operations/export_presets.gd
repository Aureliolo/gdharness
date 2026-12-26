extends RefCounted

const GdhRead = preload("reading.gd")
const GdhLog = preload("logger.gd")
const PRESETS_FILE: String = "res://export_presets.cfg"
const RUNNABLE_SECTION: String = "runnable_presets"
const PLATFORMS: Dictionary[String, String] = {
	"Windows Desktop": "windows_",
	"Linux": "linux_",
	"macOS": "macos",
	"Android": "android_",
	"iOS": "ios",
	"Web": "web_",
}
const CREDENTIALS_FILE: String = "res://.godot/export_credentials.cfg"
const TEMPLATE_OPTIONS: Array[String] = ["custom_template/debug", "custom_template/release"]

var _log: GdhLog


func _init(p_log: GdhLog) -> void:
	_log = p_log


static func names() -> Array[String]:
	var named: Array[String] = []
	var config: ConfigFile = ConfigFile.new()
	if config.load(PRESETS_FILE) != OK:
		return named
	var index: int = 0
	while config.has_section("preset." + str(index)):
		named.append(str(config.get_value("preset." + str(index), "name", "")))
		index += 1
	return named


func list_export_presets(params: Dictionary) -> Dictionary:
	if not FileAccess.file_exists(PRESETS_FILE):
		return {
			"presets": [],
			"presets_file_exists": false,
			"note":
			(
				"No export_presets.cfg found. project_export add_preset adds a preset, as the "
				+ "editor's Project > Export does."
			),
		}
	var config: ConfigFile = ConfigFile.new()
	var err: Error = config.load(PRESETS_FILE)
	if err != OK:
		return _log.failure("Failed to parse export_presets.cfg: " + error_string(err))

	var templates: String = _templates_dir()
	var presets: Array[Dictionary] = []
	var index: int = 0
	while config.has_section("preset." + str(index)):
		var section: String = "preset." + str(index)
		var platform: String = str(config.get_value(section, "platform", "Unknown"))
		var preset: Dictionary = {
			"index": index,
			"name": config.get_value(section, "name", "Unknown"),
			"platform": platform,
			"runnable": _runnable(config, section),
			"export_path": config.get_value(section, "export_path", ""),
			"export_filter": config.get_value(section, "export_filter", "all_resources"),
			"include_filter": config.get_value(section, "include_filter", ""),
			"exclude_filter": config.get_value(section, "exclude_filter", ""),
		}
		if config.has_section_key(section, "custom_features"):
			preset["custom_features"] = config.get_value(section, "custom_features", "")
		if platform in PLATFORMS:
			preset["templates_installed"] = _installed(templates, platform)
		presets.append(preset)
		index += 1
	var answer: Dictionary = {
		"presets": presets,
		"presets_file_exists": true,
		"total_presets": index,
		"templates": templates,
	}
	var asked: String = str(params.get("preset", ""))
	if not asked.is_empty():
		var section: String = ""
		for at: int in index:
			if str(config.get_value("preset." + str(at), "name", "")) == asked:
				section = "preset." + str(at)
		if section.is_empty():
			var held: Array[String] = names()
			return _log.failure(
				"No preset is named %s. %s"
				% [
					JSON.stringify(asked),
					(
						"export_presets.cfg holds none."
						if held.is_empty()
						else "The presets are %s." % ", ".join(held)
					),
				]
			)
		var options: Dictionary = {}
		if config.has_section(section + ".options"):
			for key: String in config.get_section_keys(section + ".options"):
				options[key] = config.get_value(section + ".options", key)
		answer["options"] = options
	return answer


static func _runnable(config: ConfigFile, section: String) -> bool:
	var platform: String = str(config.get_value(section, "platform", ""))
	if config.has_section_key(RUNNABLE_SECTION, platform):
		return (
			str(config.get_value(RUNNABLE_SECTION, platform))
			== str(config.get_value(section, "name", ""))
		)
	return GdhRead.as_bool(config.get_value(section, "runnable", false))


static func _runnable_name(config: ConfigFile, platform: String) -> String:
	if config.has_section_key(RUNNABLE_SECTION, platform):
		return str(config.get_value(RUNNABLE_SECTION, platform))
	var named: String = ""
	var at: int = 0
	while config.has_section("preset." + str(at)):
		var section: String = "preset." + str(at)
		if (
			str(config.get_value(section, "platform", "")) == platform
			and GdhRead.as_bool(config.get_value(section, "runnable", false))
		):
			named = str(config.get_value(section, "name", ""))
		at += 1
	return named


func add_export_preset(params: Dictionary) -> Dictionary:
	var preset_name: String = str(params.get("preset", "")).strip_edges()
	var platform: String = str(params.get("platform", ""))
	var export_path: String = str(params.get("output_path", "")).trim_prefix("res://")
	if preset_name.is_empty():
		return _log.failure("preset is required: the name the preset is exported by")
	if platform not in PLATFORMS:
		return _log.failure(
			"Unknown platform '%s'. The platforms are %s." % [platform, ", ".join(PLATFORMS.keys())]
		)
	var config: ConfigFile = ConfigFile.new()
	if FileAccess.file_exists(PRESETS_FILE):
		var loading: Error = config.load(PRESETS_FILE)
		if loading != OK:
			return _log.failure("Failed to parse export_presets.cfg: " + error_string(loading))
	var free: Variant = _free_index(config, preset_name)
	if free is String:
		return _log.failure(str(free))
	var index: int = free
	var runnable: bool = _runnable_name(config, platform).is_empty()
	if runnable:
		config.set_value(RUNNABLE_SECTION, platform, preset_name)

	var section: String = "preset." + str(index)
	var values: Dictionary = {
		"name": preset_name,
		"platform": platform,
		"dedicated_server": false,
		"custom_features": "",
		"export_filter": "all_resources",
		"include_filter": "",
		"exclude_filter": "",
		"export_path": export_path,
		"patches": PackedStringArray(),
		"encryption_include_filters": "",
		"encryption_exclude_filters": "",
		"seed": 0,
		"encrypt_pck": false,
		"encrypt_directory": false,
		"script_export_mode": 2,
	}
	for key: String in values:
		config.set_value(section, key, values[key])
	_write_defaults(config, section, params.get("known_options", []))
	var saving: Error = config.save(PRESETS_FILE)
	if saving != OK:
		return _log.failure("Failed to save export_presets.cfg: " + error_string(saving))

	var templates: String = _templates_dir()
	var installed: bool = _installed(templates, platform)
	var answer: Dictionary = {
		"preset": preset_name,
		"platform": platform,
		"index": index,
		"runnable": runnable,
		"export_path": export_path,
		"file": PRESETS_FILE,
		"templates": templates,
		"templates_installed": installed,
	}
	if not installed:
		answer["templates_note"] = (
			(
				"No %s export templates for this engine are at %s, and an export for %s needs "
				+ "them. An export with pack true needs none. The editor installs them in "
				+ "Editor > Manage Export Templates, or they can be unpacked there from the export "
				+ "templates archive of this engine's release."
			)
			% [platform, templates, platform]
		)
	return answer


static func _free_index(config: ConfigFile, preset_name: String) -> Variant:
	var index: int = 0
	while config.has_section("preset." + str(index)):
		var held: String = "preset." + str(index)
		if str(config.get_value(held, "name", "")) == preset_name:
			var path: String = str(config.get_value(held, "export_path", ""))
			var to: String = (
				"with no export path set" if path.is_empty() else "exporting to '%s'" % path
			)
			return (
				(
					"There is already an export preset named '%s', for %s, %s. "
					+ "project_export run exports with it. Give another name to add a second."
				)
				% [preset_name, config.get_value(held, "platform", ""), to]
			)
		index += 1
	return index


static func _write_defaults(config: ConfigFile, section: String, known: Variant) -> void:
	if known is Array:
		for option: Variant in known:
			if option is Dictionary:
				var described: Dictionary = option
				if not GdhRead.as_bool(described.get("secret", false)):
					config.set_value(
						section + ".options",
						str(described.get("name", "")),
						str_to_var(str(described.get("defaultText", "null")))
					)
	for name: String in TEMPLATE_OPTIONS:
		if not config.has_section_key(section + ".options", name):
			config.set_value(section + ".options", name, "")


static func _templates_dir() -> String:
	var version: Dictionary = Engine.get_version_info()
	var named: String = (
		"%d.%d" % [GdhRead.as_int(version.get("major", 0)), GdhRead.as_int(version.get("minor", 0))]
	)
	if GdhRead.as_int(version.get("patch", 0)) != 0:
		named += "." + str(GdhRead.as_int(version.get("patch", 0)))
	named += "." + str(version.get("status", ""))
	if ClassDB.class_exists("CSharpScript"):
		named += ".mono"
	var beside: String = OS.get_executable_path().get_base_dir()
	var contained: bool = _marks_self_contained(beside)
	if (
		OS.has_feature("macos")
		and beside.ends_with("MacOS")
		and beside.path_join("..").simplify_path().ends_with("Contents")
	):
		beside = beside.path_join("../../..").simplify_path()
		contained = contained or _marks_self_contained(beside)
	if contained:
		return beside.path_join("editor_data").path_join("export_templates").path_join(named)
	var home: String = (
		"godot" if OS.get_name() in ["Linux", "FreeBSD", "NetBSD", "OpenBSD", "BSD"] else "Godot"
	)
	return OS.get_data_dir().path_join(home).path_join("export_templates").path_join(named)


static func _installed(templates: String, platform: String) -> bool:
	var at: DirAccess = DirAccess.open(templates)
	if at == null:
		return false
	for file: String in at.get_files():
		if file.begins_with(PLATFORMS[platform]):
			return true
	return false


static func _marks_self_contained(directory: String) -> bool:
	return (
		FileAccess.file_exists(directory.path_join("._sc_"))
		or FileAccess.file_exists(directory.path_join("_sc_"))
	)


func remove_export_preset(params: Dictionary) -> Dictionary:
	var preset_name: String = str(params.get("preset", "")).strip_edges()
	var loaded: Variant = preset_named(preset_name)
	if loaded is String:
		return _log.failure(str(loaded))
	var found: Dictionary = loaded
	var config: ConfigFile = found["config"]
	var index: int = found["index"]
	var section: String = found["section"]
	var platform: String = str(config.get_value(section, "platform", ""))
	var was_runnable: bool = _runnable_name(config, platform) == preset_name
	var last: int = index
	while config.has_section("preset." + str(last + 1)):
		last += 1
	_renumber(config, index, last)
	var answer: Dictionary = { "removed": preset_name, "platform": platform, "file": PRESETS_FILE }
	var credentials: ConfigFile = ConfigFile.new()
	if FileAccess.file_exists(CREDENTIALS_FILE) and credentials.load(CREDENTIALS_FILE) == OK:
		_renumber(credentials, index, last)
		var keeping: Error = credentials.save(CREDENTIALS_FILE)
		if keeping != OK:
			return _log.failure("Failed to save %s: %s" % [CREDENTIALS_FILE, error_string(keeping)])
		answer["credentials"] = CREDENTIALS_FILE
	if was_runnable:
		if config.has_section_key(RUNNABLE_SECTION, platform):
			config.set_value(RUNNABLE_SECTION, platform, null)
		var kept: String = _runnable_name(config, platform)
		answer["runnableNow"] = kept
		if kept.is_empty():
			answer["runnableNow"] = null
		var at: int = 0
		while kept.is_empty() and config.has_section("preset." + str(at)):
			if str(config.get_value("preset." + str(at), "platform", "")) == platform:
				var next: String = str(config.get_value("preset." + str(at), "name", ""))
				config.set_value(RUNNABLE_SECTION, platform, next)
				answer["runnableNow"] = next
				break
			at += 1
	var saving: Error = config.save(PRESETS_FILE)
	if saving != OK:
		return _log.failure("Failed to save export_presets.cfg: " + error_string(saving))
	answer["presets"] = names()
	return answer


static func _renumber(config: ConfigFile, index: int, last: int) -> void:
	for at: int in range(index, last + 1):
		for part: String in ["", ".options"]:
			var into: String = "preset.%d%s" % [at, part]
			var from: String = "preset.%d%s" % [at + 1, part]
			if config.has_section(into):
				config.erase_section(into)
			if at < last and config.has_section(from):
				for key: String in config.get_section_keys(from):
					config.set_value(into, key, config.get_value(from, key))


static func preset_named(preset_name: String) -> Variant:
	if preset_name.is_empty():
		return "preset is required: the name of the preset in export_presets.cfg"
	if not FileAccess.file_exists(PRESETS_FILE):
		return "This project has no export_presets.cfg. project_export add_preset adds a preset."
	var config: ConfigFile = ConfigFile.new()
	var loading: Error = config.load(PRESETS_FILE)
	if loading != OK:
		return "Failed to parse export_presets.cfg: " + error_string(loading)
	var held: Array[String] = names()
	var index: int = held.find(preset_name)
	if index == -1:
		if held.is_empty():
			return "export_presets.cfg has no preset, so none called %s." % preset_name
		return (
			GdhRead.offered("There is no export preset %s" % preset_name, preset_name, held) + "."
		)
	return { "config": config, "section": "preset." + str(index), "index": index }


static func missing_path(value: Variant, option: Dictionary) -> String:
	if not value is String or str(value).is_empty():
		return ""
	var path: String = value
	var hint: int = GdhRead.as_int(option.get("hint", PROPERTY_HINT_NONE))
	var on_machine: bool = (
		hint in [PROPERTY_HINT_GLOBAL_FILE, PROPERTY_HINT_GLOBAL_DIR] and path.is_absolute_path()
	)
	if not path.begins_with("res://") and not on_machine:
		return ""
	if FileAccess.file_exists(path) or DirAccess.dir_exists_absolute(path):
		return ""
	return path


static func missing_named(preset_name: String) -> Array[String]:
	var missing: Array[String] = []
	var loaded: Variant = preset_named(preset_name)
	if not loaded is Dictionary:
		return missing
	var found: Dictionary = loaded
	var config: ConfigFile = found["config"]
	var section: String = found["section"]
	var credentials: ConfigFile = ConfigFile.new()
	var _no_credentials: Error = credentials.load(CREDENTIALS_FILE)
	for holder: ConfigFile in [config, credentials]:
		if not holder.has_section(section + ".options"):
			continue
		for key: String in holder.get_section_keys(section + ".options"):
			var option: Dictionary = (
				{ "hint": PROPERTY_HINT_GLOBAL_FILE } if key in TEMPLATE_OPTIONS else {}
			)
			var gone: String = missing_path(holder.get_value(section + ".options", key), option)
			if gone.is_empty():
				continue
			if holder == credentials:
				missing.append("%s (a secret, so its path is left out)" % key)
			else:
				missing.append("%s: %s" % [key, gone])
	var listed: Variant = config.get_value(section, "export_files", PackedStringArray())
	if listed is PackedStringArray:
		var files: PackedStringArray = listed
		for path: String in files:
			if not FileAccess.file_exists(path):
				missing.append("export_files: " + path)
	return missing
