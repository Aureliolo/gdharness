extends RefCounted

# Everything printed is diagnostics, as the answer goes to a file. The server reads `[ERROR]` lines
# as the operation's own errors. Modules preload this as `GdhLog`, since a constant named `Logger`
# is a parse error from Godot 4.5.

## Printed around engine output an operation provokes for a question of its own, which
## src/headless.ts leaves out of the answer. Kept in step with `ASIDE` and `RESUMED` there.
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


# The empty result an operation hands back when it cannot answer. Every payload has at least one
# key, so emptiness is unambiguous.
func failure(message: String) -> Dictionary:
	error(message)
	return {}
