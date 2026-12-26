extends RefCounted

const GdhRead = preload("reading.gd")
const GdhDeserialisation = preload("deserialisation.gd")
const GdhSerialisation = preload("serialisation.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhImportableFiles = preload("importable_files.gd")
const GdhLog = preload("logger.gd")
const OPENTYPE_OPTIONS: Dictionary[String, Array] = { "font_data_dynamic": ["opentype_features"] }
const RESOURCE_OPTIONS: Dictionary[String, Array] = {
	"font_data_dynamic": ["fallbacks"],
	"font_data_bmfont": ["fallbacks"],
	"font_data_image": ["fallbacks"],
	"scene": ["nodes/root_script"],
}

var _log: GdhLog
var _values: GdhSerialisation = GdhSerialisation.new()
var _deserialiser: GdhDeserialisation = GdhDeserialisation.new()
var _importable: GdhImportableFiles = GdhImportableFiles.new()


func _init(p_log: GdhLog) -> void:
	_log = p_log


func get_import_options(params: Dictionary) -> Dictionary:
	var resource_path: String = str(params.get("resource_path", ""))
	if not resource_path.begins_with("res://"):
		resource_path = "res://" + resource_path

	_log.info("Getting import options for: " + resource_path)

	var import_file_path: String = resource_path + ".import"

	if not FileAccess.file_exists(import_file_path):
		return _log.failure(_no_sidecar(resource_path))

	var config: ConfigFile = ConfigFile.new()
	var err: Error = config.load(import_file_path)

	if err != OK:
		return _log.failure("Failed to parse import file: " + str(err))

	var result: Dictionary = {
		"resource_path": resource_path,
		"import_file": import_file_path,
		"remap": {},
		"deps": {},
		"params": {},
	}

	for section: String in ["remap", "deps", "params"]:
		if config.has_section(section):
			var values: Dictionary = result[section]
			for key: String in config.get_section_keys(section):
				values[key] = _values.serialize_value(config.get_value(section, key))

	return result


func set_import_options(params: Dictionary) -> Dictionary:
	var resource_path: String = str(params.get("resource_path", ""))
	if not resource_path.begins_with("res://"):
		resource_path = "res://" + resource_path

	var options: Dictionary = params.get("options", {})

	_log.info("Setting import options for: " + resource_path)

	var import_file_path: String = resource_path + ".import"

	if not FileAccess.file_exists(import_file_path):
		return _log.failure(_no_sidecar(resource_path))
	if not FileAccess.file_exists(resource_path):
		return _log.failure(
			resource_path + " is not on disk, so there is nothing its import options apply to"
		)

	var config: ConfigFile = ConfigFile.new()
	var err: Error = config.load(import_file_path)

	if err != OK:
		return _log.failure("Failed to parse import file: " + str(err))

	var switching: String = str(params.get("importer", "")).strip_edges()
	if options.is_empty() and switching.is_empty():
		return _log.failure("set_options takes options, importer or both, and was given neither")
	var importer: String = str(config.get_value("remap", "importer", ""))
	var was_importer: String = importer
	importer = _switch_importer(config, switching, importer)
	var fitted_values: Dictionary = {}
	var refused: Array[String] = []
	for key: Variant in options:
		var refusal: String = _fit_option(config, str(key), options[key], importer, fitted_values)
		if not refusal.is_empty():
			refused.append(refusal)
	if not refused.is_empty():
		return _log.failure("Nothing was written: " + "; ".join(refused))

	var updated_keys: Array[String] = []
	var unchanged_keys: Array[String] = []
	var changes: Dictionary = {}
	_apply_options(config, fitted_values, updated_keys, unchanged_keys, changes)

	var switched: bool = importer != was_importer
	if switched or not updated_keys.is_empty():
		err = config.save(import_file_path)
		if err != OK:
			return _log.failure("Failed to save import file: " + str(err))

	var answer: Dictionary = { "resource_path": resource_path, "updated_options": updated_keys }
	if switched:
		answer["importer"] = { "was": was_importer, "now": importer }
	if not changes.is_empty():
		answer["changed"] = changes
	if not unchanged_keys.is_empty():
		answer["unchanged_options"] = unchanged_keys
	return answer


static func _switch_importer(config: ConfigFile, switching: String, importer: String) -> String:
	if switching.is_empty() or switching == importer:
		return importer
	config.set_value("remap", "importer", switching)
	if config.has_section("params"):
		config.erase_section("params")
	return switching


func _fit_option(
	config: ConfigFile, name: String, raw: Variant, importer: String, fitted_values: Dictionary
) -> String:
	if name in ["importer", "type"] or name.begins_with("remap/") or name.begins_with("deps/"):
		return (
			(
				"%s is not an import option, and the import file's params hold only those. "
				+ "importer switches the importer the file is imported with"
			)
			% name
		)
	var held: Variant = _held(config, name)
	var given: Variant = _deserialiser.deserialize_value(raw)
	var holding_resources: Array = RESOURCE_OPTIONS.get(importer, [])
	var loaded: Dictionary = _with_resources(raw, name in holding_resources)
	if loaded.has("refused"):
		return "%s names %s" % [name, loaded["refused"]]
	var value: Variant = _as_option(_deserialiser.fitted(raw, typeof(held)), held)
	if loaded["loaded"]:
		value = loaded["value"]
	if value is Dictionary:
		var entries: Dictionary = value
		var keyed: Dictionary = _keyed_as_option(name, entries, held, importer)
		if keyed.has("refused"):
			return str(keyed["refused"])
		value = keyed["value"]
	var lossy: bool = (
		(given is int or given is float)
		and (value is int or value is float)
		and type_convert(value, typeof(given)) != given
	)
	if held != null and (lossy or not GdhDeserialisation.acceptable(value, typeof(held))):
		var held_type: String = type_string(typeof(held))
		var article: String = "an" if held_type.to_lower()[0] in "aeiou" else "a"
		return "%s holds %s %s, and %s is not one" % [name, article, held_type, JSON.stringify(raw)]
	fitted_values[name] = value
	return ""


func _apply_options(
	config: ConfigFile,
	fitted_values: Dictionary,
	updated_keys: Array[String],
	unchanged_keys: Array[String],
	changes: Dictionary
) -> void:
	for name: String in fitted_values:
		var held: Variant = _held(config, name)
		var value: Variant = fitted_values[name]
		if held != null and typeof(held) == typeof(value) and held == value:
			unchanged_keys.append(name)
			continue
		config.set_value("params", name, value)
		updated_keys.append(name)
		var change: Dictionary = { "now": _values.serialize_value(value) }
		if held != null:
			change["was"] = _values.serialize_value(held)
		changes[name] = change
		_log.debug("Set " + name + " = " + str(value))


static func _held(config: ConfigFile, name: String) -> Variant:
	if not config.has_section_key("params", name):
		return null
	return config.get_value("params", name)


static func _with_resources(given: Variant, takes_paths: bool) -> Dictionary:
	if given is Array:
		var items: Array = given
		var built: Array = []
		var any: bool = false
		for item: Variant in items:
			var one: Dictionary = _with_resources(item, takes_paths)
			if one.has("refused"):
				return one
			built.append(one["value"])
			var took: bool = one["loaded"]
			any = any or took
		return { "value": built, "loaded": any }
	var path: String = ""
	if given is Dictionary:
		var fields: Dictionary = given
		if str(fields.get("_type", "")) == "Resource" and fields.has("path"):
			path = str(fields["path"])
	elif takes_paths and given is String:
		var text: String = given
		if text.begins_with("res://") or text.begins_with("uid://"):
			path = text
	if path.is_empty():
		return { "value": given, "loaded": false }
	var resource: Resource = ResourceLoader.load(path) if ResourceLoader.exists(path) else null
	if resource == null:
		return { "refused": "%s, which does not load as a resource" % path }
	return { "value": resource, "loaded": true }


static func _as_option(given: Variant, held: Variant) -> Variant:
	if given is float and not held is float:
		var number: float = given
		if number == floorf(number):
			return int(number)
	return given


static func _keyed_as_option(
	name: String, given: Dictionary, held: Variant, importer: String
) -> Dictionary:
	var tag_options: Array = OPENTYPE_OPTIONS.get(importer, [])
	var tagged: bool = name in tag_options
	var numbered_keys: bool = tagged or _all_ints(held, true)
	var whole_values: bool = tagged or _all_ints(held, false)
	if not numbered_keys and not whole_values:
		return { "value": given }
	var keyed: Dictionary = {}
	for key: Variant in given:
		var as_key: Variant = key
		if numbered_keys:
			as_key = _int_key(key, tagged)
			if as_key == null:
				var wanted: String = (
					'OpenType tags, by name such as "liga" or as the number TextServer.name_to_tag '
					+ "gives"
					if tagged
					else "ints"
				)
				return {
					"refused":
					"%s is keyed by %s, and %s is not one" % [name, wanted, JSON.stringify(key)],
				}
		var value: Variant = given[key]
		if whole_values and value is float:
			var number: float = value
			if number == floorf(number):
				value = int(number)
		keyed[as_key] = value
	return { "value": keyed }


static func _int_key(key: Variant, tagged: bool) -> Variant:
	if key is int:
		return key
	if key is float:
		var number: float = key
		if number != floorf(number):
			return null
		return int(number)
	if not key is String:
		return null
	var text: String = key
	if text.is_valid_int():
		return text.to_int()
	if tagged and text.length() == 4 and _printable(text):
		return TextServerManager.get_primary_interface().name_to_tag(text)
	return null


static func _printable(text: String) -> bool:
	for i: int in text.length():
		var code: int = text.unicode_at(i)
		if code < 0x20 or code > 0x7e:
			return false
	return true


static func _all_ints(held: Variant, keys: bool) -> bool:
	if not held is Dictionary:
		return false
	var dictionary: Dictionary = held
	if dictionary.is_empty():
		return false
	for item: Variant in dictionary.keys() if keys else dictionary.values():
		if not item is int:
			return false
	return true


func _no_sidecar(resource_path: String) -> String:
	if not FileAccess.file_exists(resource_path):
		return GdhFileWalk.new().with_nearest_files(
			resource_path + " is not on disk", resource_path
		)
	var never: String = _importable.never_imported(resource_path)
	if not never.is_empty():
		return resource_path + " has no import options: " + never
	return (
		resource_path
		+ " has not been imported yet, so it has no import file: project_import reimport imports"
		+ " it with the importer's defaults and writes that file"
	)
