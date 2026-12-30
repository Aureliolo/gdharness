@tool
extends EditorExportPlugin

const LOADER: String = "res://gdharness/loader.gd"
const LEFT_OUT: Array[String] = [
	"res://gdharness/",
	"res://addons/gdharness_runtime/",
	"res://addons/gdharness_editor/",
	"res://addons/gdharness_tests/",
	"res://addons/auto_reload/",
]
const MARKERS: Array[String] = [
	"res://addons/gdharness_runtime/.gdharness-version",
	"res://addons/gdharness_runtime/.gdharness-digest",
]

var _values: Dictionary[String, Variant] = {}
var _orders: Dictionary[String, int] = {}
var _release: bool = false


# Before "GDScript": the export stops at the first plugin that skips a file, and that one tokenises
# every script.
func _get_name() -> String:
	return "GDHarness"


func _export_begin(
	_features: PackedStringArray, is_debug: bool, _path: String, _flags: int
) -> void:
	_release = not is_debug
	_values.clear()
	_orders.clear()
	if not _release:
		# The export packs no file it does not know as a resource.
		for marker: String in MARKERS:
			if FileAccess.file_exists(marker):
				add_file(marker, FileAccess.get_file_as_bytes(marker), false)
		return
	# The export writes project.binary from the settings as they stand, and the editor saves
	# project.godot only from its dialog.
	for property: Dictionary in ProjectSettings.get_property_list():
		var setting: String = property["name"]
		if not setting.begins_with("autoload/"):
			continue
		var value: Variant = ProjectSettings.get_setting(setting)
		if value is String and str(value).trim_prefix("*") == LOADER:
			_values[setting] = value
			_orders[setting] = ProjectSettings.get_order(setting)
	for setting: String in _values:
		ProjectSettings.set_setting(setting, null)


func _export_file(path: String, _type: String, _features: PackedStringArray) -> void:
	if not _release:
		return
	for folder: String in LEFT_OUT:
		if path.begins_with(folder):
			skip()
			return


func _export_end() -> void:
	for setting: String in _values:
		ProjectSettings.set_setting(setting, _values[setting])
		ProjectSettings.set_order(setting, _orders[setting])
	_values.clear()
	_orders.clear()
	_release = false
