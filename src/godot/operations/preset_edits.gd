extends RefCounted

const GdhRead = preload("reading.gd")
const GdhLog = preload("logger.gd")
const GdhExportPresets = preload("export_presets.gd")
const GdhOptionFitting = preload("option_fitting.gd")
const FILTERS: Array[String] = ["all_resources", "scenes", "resources", "exclude"]

var _log: GdhLog


func _init(p_log: GdhLog) -> void:
	_log = p_log


func set_export_preset(params: Dictionary) -> Dictionary:
	var loaded: Variant = GdhExportPresets.preset_named(str(params.get("preset", "")).strip_edges())
	if loaded is String:
		return _log.failure(str(loaded))
	var found: Dictionary = loaded
	var config: ConfigFile = found["config"]
	var section: String = found["section"]
	var platform: String = str(config.get_value(section, "platform", ""))
	var fields: Variant = _top_fields(params, config, section)
	if fields is String:
		return _log.failure(str(fields))
	var top: Dictionary = fields
	var known: Variant = params.get("known_options", [])
	var written: Variant = _asked_options(params, platform, known)
	if written is String:
		return _log.failure(str(written))
	var values: Dictionary = written
	if top.is_empty() and values.is_empty():
		return (
			_log
			.failure(
				(
					"Nothing to change: give outputPath, exportFilter, files, includeFilter, "
					+ "excludeFilter, customFeatures or options."
				)
			)
		)
	var changed: Dictionary = {}
	var unchanged: Array[String] = []
	_write_top(config, section, top, changed, unchanged)
	var credentials: ConfigFile = ConfigFile.new()
	var _no_credentials: Error = credentials.load(GdhExportPresets.CREDENTIALS_FILE)
	var wrote: Dictionary = _write_options(
		[config, credentials], section, values, _described(known), changed, unchanged
	)
	var secrets: Array[String] = wrote["secrets"]
	var missing: Array[String] = wrote["missing"]
	var missing_secrets: Array[String] = wrote["missing_secrets"]
	var answer: Dictionary = {
		"preset": config.get_value(section, "name"),
		"platform": platform,
		"changed": changed,
		"file": GdhExportPresets.PRESETS_FILE,
	}
	if not unchanged.is_empty():
		answer["unchanged"] = unchanged
	if changed.is_empty():
		answer["saved"] = false
		return answer
	if not secrets.is_empty():
		var _made: Error = DirAccess.make_dir_recursive_absolute(
			GdhExportPresets.CREDENTIALS_FILE.get_base_dir()
		)
		var keeping: Error = credentials.save(GdhExportPresets.CREDENTIALS_FILE)
		if keeping != OK:
			return _log.failure(
				"Failed to save %s: %s" % [GdhExportPresets.CREDENTIALS_FILE, error_string(keeping)]
			)
		answer["credentials"] = GdhExportPresets.CREDENTIALS_FILE
		answer["secretNote"] = _secret_note(secrets)
	var saving: Error = config.save(GdhExportPresets.PRESETS_FILE)
	if saving != OK:
		return _log.failure("Failed to save export_presets.cfg: " + error_string(saving))
	answer["saved"] = true
	if not missing.is_empty():
		answer["missing_files"] = missing
	if not missing_secrets.is_empty():
		answer["secretsNamingNoFile"] = missing_secrets
	var absent: Array[String] = missing.duplicate()
	for name: String in missing_secrets:
		absent.append("the file %s names" % name)
	if not absent.is_empty():
		answer["note"] = _absent_note(absent)
	return answer


static func _top_fields(params: Dictionary, config: ConfigFile, section: String) -> Variant:
	var top: Dictionary = {}
	if params.has("output_path"):
		top["export_path"] = str(params["output_path"]).trim_prefix("res://")
	for key: String in ["include_filter", "exclude_filter", "custom_features"]:
		if params.has(key):
			top[key] = str(params[key])
	var filter: String = str(
		params.get("export_filter", config.get_value(section, "export_filter", "all_resources"))
	)
	if params.has("export_filter"):
		if filter not in FILTERS:
			return GdhRead.offered("export_filter takes no %s" % filter, filter, FILTERS) + "."
		top["export_filter"] = filter
	if params.has("files"):
		var listed: Variant = _files_for(filter, params["files"])
		if listed is String:
			return listed
		top["export_files"] = listed
	elif filter != "all_resources" and params.has("export_filter"):
		var kept: Variant = config.get_value(section, "export_files", PackedStringArray())
		var kept_files: PackedStringArray = (
			kept if kept is PackedStringArray else PackedStringArray()
		)
		if kept is PackedStringArray and kept_files.is_empty():
			return (
				(
					"export_filter %s exports the files the preset lists, and it lists none: give "
					+ "them in files."
				)
				% filter
			)
	return top


static func _asked_options(params: Dictionary, platform: String, known: Variant) -> Variant:
	var options: Variant = params.get("options", {})
	if not options is Dictionary:
		return "options is an object of option names and values."
	var asked: Dictionary = options
	var hidden: Dictionary = {}
	if params.get("hidden_options") is Dictionary:
		hidden = params["hidden_options"]
	return _options_for(platform, asked, known, hidden)


static func _write_top(
	config: ConfigFile,
	section: String,
	top: Dictionary,
	changed: Dictionary,
	unchanged: Array[String],
) -> void:
	for key: String in top:
		var before: Variant = (
			config.get_value(section, key) if config.has_section_key(section, key) else null
		)
		if GdhOptionFitting.same(before, top[key]):
			unchanged.append(key)
			continue
		changed[key] = { "before": before, "now": top[key] }
		config.set_value(section, key, top[key])


static func _described(known: Variant) -> Dictionary:
	var described: Dictionary = {}
	if known is Array:
		for option: Variant in known:
			if option is Dictionary:
				var one: Dictionary = option
				described[str(one.get("name", ""))] = one
	return described


static func _write_options(
	files: Array[ConfigFile],
	section: String,
	values: Dictionary,
	described: Dictionary,
	changed: Dictionary,
	unchanged: Array[String],
) -> Dictionary:
	var secrets: Array[String] = []
	var missing: Array[String] = []
	var missing_secrets: Array[String] = []
	for name: String in values:
		var option: Dictionary = described.get(name, {})
		var secret: bool = GdhRead.as_bool(option.get("secret", false))
		var holder: ConfigFile = files[1] if secret else files[0]
		var held: Variant = str_to_var(str(option.get("defaultText", "null")))
		if holder.has_section_key(section + ".options", name):
			held = holder.get_value(section + ".options", name)
		if GdhOptionFitting.same(held, values[name]):
			unchanged.append(name)
			continue
		holder.set_value(section + ".options", name, values[name])
		if secret:
			secrets.append(name)
			changed[name] = { "secret": true }
		else:
			changed[name] = { "before": held, "now": values[name] }
		var gone: String = GdhExportPresets.missing_path(values[name], option)
		if not gone.is_empty() and secret:
			missing_secrets.append(name)
		elif not gone.is_empty():
			missing.append(gone)
	return { "secrets": secrets, "missing": missing, "missing_secrets": missing_secrets }


static func _secret_note(secrets: Array[String]) -> String:
	return (
		(
			"%s %s secret, so %s written to %s, where the editor keeps secrets out of the "
			+ "export_presets.cfg a project commits, and %s not answered."
		)
		% [
			_and_joined(secrets),
			"is a" if secrets.size() == 1 else "are",
			"it is" if secrets.size() == 1 else "they are",
			GdhExportPresets.CREDENTIALS_FILE,
			"its value is" if secrets.size() == 1 else "their values are",
		]
	)


static func _absent_note(absent: Array[String]) -> String:
	return (
		(
			"%s %s not exist, and an exporter can refuse the preset until %s, as the Windows "
			+ "exporter refuses a missing icon as an invalid icon path."
		)
		% [
			_and_joined(absent),
			"does" if absent.size() == 1 else "do",
			"it does" if absent.size() == 1 else "they do",
		]
	)


static func _and_joined(items: Array[String]) -> String:
	if items.size() < 2:
		return "".join(items)
	return ", ".join(items.slice(0, items.size() - 1)) + " and " + items[items.size() - 1]


static func _files_for(filter: String, given: Variant) -> Variant:
	if filter == "all_resources":
		return (
			"files are what a preset exports when export_filter is scenes, resources or exclude, "
			+ "and this one exports all_resources: give exportFilter too."
		)
	if not given is Array:
		return "files is a list of res:// paths."
	var listed: PackedStringArray = []
	var missing: PackedStringArray = []
	var not_scenes: PackedStringArray = []
	for entry: Variant in given:
		var path: String = str(entry)
		if not path.begins_with("res://"):
			path = "res://" + path
		if not FileAccess.file_exists(path):
			var _missing: bool = missing.append(path)
		elif filter == "scenes" and path.get_extension() not in ["tscn", "scn"]:
			var _not_scene: bool = not_scenes.append(path)
		elif not listed.has(path):
			var _listed: bool = listed.append(path)
	if not missing.is_empty():
		return (
			"Nothing was written: %s %s not in the project."
			% [", ".join(missing), "is" if missing.size() == 1 else "are"]
		)
	if not not_scenes.is_empty():
		return (
			(
				"Nothing was written: export_filter scenes lists scenes, and %s %s not one. "
				+ "resources lists any file."
			)
			% [", ".join(not_scenes), "is" if not_scenes.size() == 1 else "are"]
		)
	return listed


static func _options_for(
	platform: String, asked: Dictionary, known: Variant, hidden: Dictionary
) -> Variant:
	var values: Dictionary = {}
	if asked.is_empty():
		return values
	var by_name: Dictionary = {}
	if known is Array:
		for option: Variant in known:
			if option is Dictionary:
				var described: Dictionary = option
				by_name[str(described.get("name", ""))] = described
	for key: Variant in asked:
		var name: String = str(key)
		if not by_name.has(name) and hidden.has(name):
			return (
				(
					"A %s preset lists %s only while %s, as the Export dialog shows it, and this "
					+ "one would not: give %s in the same call, or set it first."
				)
				% [platform, name, hidden[name], str(hidden[name]).replace(" is ", " ")]
			)
		if not by_name.has(name):
			return (
				GdhRead.offered(
					"A %s preset has no option %s" % [platform, name], name, by_name.keys()
				)
				+ "."
			)
		var option: Dictionary = by_name[name]
		var fitted: Variant = GdhOptionFitting.fitted(name, asked[key], option)
		if GdhOptionFitting.is_refusal(fitted):
			var refusal: Dictionary = fitted
			return str(refusal["refused"])
		values[name] = fitted
	return values
