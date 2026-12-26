extends RefCounted

const GdhRead = preload("reading.gd")
const GdhLog = preload("logger.gd")
const GdhExportPresets = preload("export_presets.gd")
const GdhOptionFitting = preload("option_fitting.gd")
const EXPORTERS: Dictionary[String, String] = {
	"Windows Desktop": "EditorExportPlatformWindows",
	"Linux": "EditorExportPlatformLinuxBSD",
	"macOS": "EditorExportPlatformMacOS",
	"Android": "EditorExportPlatformAndroid",
	"iOS": "EditorExportPlatformIOS",
	"Web": "EditorExportPlatformWeb",
}

var _log: GdhLog


func _init(p_log: GdhLog) -> void:
	_log = p_log


func export_options(params: Dictionary) -> Dictionary:
	var platform: String = str(params.get("platform", ""))
	if platform not in EXPORTERS:
		return _log.failure(
			"Unknown platform '%s'. The platforms are %s." % [platform, ", ".join(EXPORTERS.keys())]
		)
	if not Engine.is_editor_hint():
		return _log.failure("The export options are read in an engine started with --editor.")
	var exporter: Variant = ClassDB.instantiate(EXPORTERS[platform])
	if not exporter is Object:
		return _log.failure("The engine made no %s exporter." % platform)
	var made: Object = exporter
	var preset: Variant = made.call("create_preset")
	var standing: Variant = made.call("create_preset")
	if not preset is Object or not standing is Object:
		return _log.failure("The %s exporter made no preset." % platform)
	var fresh: Object = preset
	var state: Object = standing
	_apply_held_options(
		state, str(params.get("presets_file", "")), str(params.get("preset", ""))
	)
	var asked: Dictionary = {}
	if params.get("asked") is Dictionary:
		asked = params["asked"]
	var pending: Array = asked.keys()
	var listed: Dictionary = _options_shown(state, fresh)
	var came: bool = true
	while came and not pending.is_empty():
		came = false
		for key: Variant in pending.duplicate():
			var name: String = str(key)
			if not listed.has(name):
				continue
			pending.erase(key)
			var option: Dictionary = listed[name]
			var fitted: Variant = GdhOptionFitting.fitted(name, asked[key], option)
			if not GdhOptionFitting.is_refusal(fitted):
				state.set(name, fitted)
				came = true
		listed = _options_shown(state, fresh)
	return {
		"platform": platform,
		"options": listed.values(),
		"hidden": _hidden_asked(state, asked, listed),
	}


static func _apply_held_options(state: Object, presets_file: String, preset_name: String) -> void:
	var config: ConfigFile = ConfigFile.new()
	if presets_file.is_empty() or config.load(presets_file) != OK:
		return
	var index: int = 0
	while config.has_section("preset." + str(index)):
		var section: String = "preset." + str(index)
		if str(config.get_value(section, "name", "")) == preset_name:
			if config.has_section(section + ".options"):
				for key: String in config.get_section_keys(section + ".options"):
					state.set(key, config.get_value(section + ".options", key))
			return
		index += 1


static func _hidden_asked(state: Object, asked: Dictionary, listed: Dictionary) -> Dictionary:
	var hidden: Dictionary = {}
	for key: Variant in asked:
		if listed.has(str(key)):
			continue
		var shown_by: String = _shown_by(state, str(key), listed)
		if not shown_by.is_empty():
			hidden[str(key)] = shown_by
	return hidden


static func _shown_by(state: Object, name: String, listed: Dictionary) -> String:
	for option: Dictionary in listed.values():
		var other: String = option["name"]
		var held: Variant = state.get(other)
		var tries: Dictionary = {}
		if option["type"] == TYPE_BOOL:
			tries[not held] = str(not held)
		elif option["type"] == TYPE_INT and option["hint"] == PROPERTY_HINT_ENUM:
			var choices: PackedStringArray = str(option["hintString"]).split(",", false)
			for at: int in choices.size():
				var label: String = choices[at].get_slice(":", 0)
				var number: int = at
				if choices[at].contains(":"):
					number = int(choices[at].get_slice(":", 1))
				tries[number] = label
		for value: Variant in tries:
			if GdhOptionFitting.same(value, held):
				continue
			state.set(other, value)
			var shows: bool = _lists(state, name)
			state.set(other, held)
			if shows:
				return "%s is %s" % [other, tries[value]]
	return ""


static func _lists(state: Object, name: String) -> bool:
	for property: Dictionary in state.get_property_list():
		if str(property.get("name", "")) == name:
			return true
	return false


static func _options_shown(state: Object, fresh: Object) -> Dictionary:
	var listed: Dictionary = {}
	for property: Dictionary in state.get_property_list():
		var usage: int = GdhRead.as_int(property.get("usage", 0))
		var name: String = str(property.get("name", ""))
		if (
			usage & PROPERTY_USAGE_CATEGORY
			or usage & PROPERTY_USAGE_GROUP
			or not name.contains("/")
		):
			continue
		listed[name] = {
			"name": name,
			"type": GdhRead.as_int(property.get("type", TYPE_NIL)),
			"hint": GdhRead.as_int(property.get("hint", PROPERTY_HINT_NONE)),
			"hintString": str(property.get("hint_string", "")),
			"default": fresh.get(name),
			"defaultText": var_to_str(fresh.get(name)),
			"secret": usage & PROPERTY_USAGE_SECRET != 0,
		}
	for name: String in GdhExportPresets.TEMPLATE_OPTIONS:
		if not listed.has(name):
			listed[name] = {
				"name": name,
				"type": TYPE_STRING,
				"hint": PROPERTY_HINT_GLOBAL_FILE,
				"hintString": "",
				"default": "",
				"defaultText": var_to_str(""),
				"secret": false,
			}
	return listed
