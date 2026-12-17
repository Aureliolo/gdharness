extends RefCounted

# Modules preload this as `GdhLog`, since a constant named `Logger` is a parse error from Godot 4.5.

const ASIDE: String = "[gdharness] aside"
const RESUMED: String = "[gdharness] resumed"

var debug_mode: bool = false


func _init(p_debug_mode: bool = false) -> void:
	debug_mode = p_debug_mode


func debug(message: String) -> void:
	if debug_mode:
		print("[DEBUG] " + message)


func info(message: String) -> void:
	print("[INFO] " + message)


func error(message: String) -> void:
	printerr("[ERROR] " + message)


func failure(message: String) -> Dictionary:
	error(message)
	return {}
