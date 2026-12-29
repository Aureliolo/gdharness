@tool
extends Node

const GdhDeclared = preload("../declared_values.gd")
const GdhDeserialisation = preload("../deserialisation.gd")
const GdhRead = preload("../reading.gd")
const GdhSerialisation = preload("../serialisation.gd")
const GdhSettingReads = preload("../setting_reads.gd")
const SHARED_NOTE: String = (
	"Editor settings belong to this user, so every project of theirs now reads this. "
	+ "Set old_value again to put it back."
)

var _values: GdhSerialisation = GdhSerialisation.new()
var _deserialiser: GdhDeserialisation = GdhDeserialisation.new()


func get_editor_setting(args: Dictionary) -> Dictionary:
	var settings: EditorSettings = EditorInterface.get_editor_settings()
	var prefix: String = str(args.get("prefix", ""))
	if not prefix.is_empty():
		var found: Array[Dictionary] = []
		for property: Dictionary in settings.get_property_list():
			var path: String = str(property.get("name", ""))
			if not path.begins_with(prefix) or not settings.has_setting(path):
				continue
			var held: Variant = settings.get_setting(path)
			var kind: int = GdhRead.as_int(property.get("type", TYPE_NIL), TYPE_NIL)
			found.append(
				{
					"setting": path,
					"type": GdhSettingReads.type_named(kind, held),
					"value": _values.serialize_value(held),
				}
			)
		return { "ok": true, "prefix": prefix, "count": found.size(), "settings": found }

	var setting: String = str(args.get("setting", ""))
	if setting.is_empty():
		return {
			"ok": false, "error": "setting is required, or prefix to read every setting under one",
		}
	if not settings.has_setting(setting):
		return { "ok": true, "setting_path": setting, "exists": false, "value": null }
	var value: Variant = settings.get_setting(setting)
	var answer: Dictionary = {
		"ok": true,
		"setting_path": setting,
		"exists": true,
		"value": _values.serialize_value(value),
	}
	if settings.property_can_revert(setting):
		var default_value: Variant = settings.property_get_revert(setting)
		answer["at_default"] = value == default_value
		if value != default_value:
			answer["default_value"] = _values.serialize_value(default_value)
	return answer


func set_editor_setting(args: Dictionary) -> Dictionary:
	var settings: EditorSettings = EditorInterface.get_editor_settings()
	var setting: String = str(args.get("setting", ""))
	if not settings.has_setting(setting):
		return {
			"ok": false,
			"error":
			(
				"The editor has no setting %s. project_settings get with scope: editor "
				+ "and a prefix, such as %s/, lists the ones it has."
			)
			% [setting, setting.get_slice("/", 0)],
		}
	var old_value: Variant = settings.get_setting(setting)
	var given: Variant = args.get("value")
	var wanted: int = typeof(old_value)
	if wanted == TYPE_INT and given is String and not str(given).is_valid_int():
		for property: Dictionary in settings.get_property_list():
			if str(property.get("name", "")) != setting:
				continue
			var named: Array = GdhDeclared.enum_by_name(
				settings, property, str(given), "EditorSettings"
			)
			if named[0]:
				given = named[1]
			elif not str(named[1]).is_empty():
				return { "ok": false, "error": str(named[1]) }
	var value: Variant = _deserialiser.fitted(given, wanted)
	if not GdhDeserialisation.acceptable(value, wanted):
		return {
			"ok": false,
			"error":
			(
				"%s holds a %s. Pass a value of that type, as project_settings get answers it."
				% [setting, type_string(wanted)]
			),
		}
	settings.set_setting(setting, type_convert(value, wanted))
	# set_setting does not send the notification the editor applies most settings on.
	EditorInterface.get_base_control().get_tree().root.get_child(0).propagate_notification(
		EditorSettings.NOTIFICATION_EDITOR_SETTINGS_CHANGED
	)
	return {
		"ok": true,
		"setting_path": setting,
		"old_value": _values.serialize_value(old_value),
		"new_value": _values.serialize_value(settings.get_setting(setting)),
		"note": SHARED_NOTE,
	}


func get_project_setting(args: Dictionary) -> Dictionary:
	var prefix: String = str(args.get("prefix", ""))
	if not prefix.is_empty():
		var family: Dictionary = GdhSettingReads.under(prefix, _values)
		family["ok"] = true
		return family

	var setting: String = str(args.get("setting", ""))
	if setting.is_empty():
		return {
			"ok": false, "error": "setting is required, or prefix to read every setting under one",
		}

	var result: Dictionary = GdhSettingReads.one(setting, _values)
	result["ok"] = true
	return result


func adopt_project_settings(args: Dictionary) -> Dictionary:
	var file: ConfigFile = ConfigFile.new()
	var loaded: Error = file.load("res://project.godot")
	if loaded != OK:
		return { "ok": false, "error": "Could not read project.godot: " + error_string(loaded) }
	var adopted: Array[String] = []
	var named: Variant = args.get("settings", [])
	if not named is Array:
		return { "ok": false, "error": "settings must be a list of setting names" }
	var settings: Array = named
	for entry: Variant in settings:
		var setting: String = str(entry)
		var at: int = setting.find("/")
		if at <= 0:
			continue
		var section: String = setting.substr(0, at)
		var key: String = setting.substr(at + 1)
		if file.has_section_key(section, key):
			ProjectSettings.set_setting(setting, file.get_value(section, key))
		elif ProjectSettings.property_can_revert(setting):
			ProjectSettings.set_setting(setting, ProjectSettings.property_get_revert(setting))
		else:
			ProjectSettings.set_setting(setting, null)
		adopted.append(setting)
	if adopted.any(func(setting: String) -> bool: return setting.begins_with("autoload/")):
		_order_autoloads(file)
	return { "ok": true, "adopted": adopted }


# The editor saves autoloads in its own order, so it takes the file's.
func _order_autoloads(file: ConfigFile) -> void:
	if not file.has_section("autoload"):
		return
	var names: PackedStringArray = []
	var orders: Array[int] = []
	for key: String in file.get_section_keys("autoload"):
		var setting: String = "autoload/" + key
		if ProjectSettings.has_setting(setting):
			var _named: bool = names.append(setting)
			orders.append(ProjectSettings.get_order(setting))
	orders.sort()
	for at: int in range(names.size()):
		ProjectSettings.set_order(names[at], orders[at])


func adopt_audio_bus_layout(_args: Dictionary) -> Dictionary:
	var path: String = str(
		ProjectSettings.get_setting(
			"audio/buses/default_bus_layout", "res://default_bus_layout.tres"
		)
	)
	var layout: AudioBusLayout = ResourceLoader.load(
		path, "AudioBusLayout", ResourceLoader.CACHE_MODE_REPLACE
	)
	if layout == null:
		return { "ok": false, "error": "Could not load the bus layout at " + path }
	AudioServer.set_bus_layout(layout)
	return { "ok": true, "layout": path }
