extends Node

## Brings gdharness's runtime up in a debug build that has its addon, and does nothing elsewhere.
## `project.godot` names this file, since exports and fresh clones often lack the addons folder.
## Loaded by path, not preloaded, since a preload resolves at parse time.
const RUNTIME: String = "res://addons/gdharness_runtime/runtime_autoload.gd"

var _runtime: Node


func _ready() -> void:
	if not OS.is_debug_build() or not ResourceLoader.exists(RUNTIME):
		return
	var script: GDScript = load(RUNTIME) as GDScript
	if script == null:
		return
	var made: Object = script.new()
	var runtime: Node = made as Node
	if runtime == null:
		return
	# Under this node, not beside it: the root refuses a child while it adds autoloads, and a
	# deferred add would come up after the main scene's _ready.
	add_child(runtime)
	_runtime = runtime


## Whether the runtime is listening in this engine. False in a script run and without the addon.
func serving() -> bool:
	if not is_instance_valid(_runtime) or not _runtime.has_method("serving"):
		return false
	var answered: Variant = _runtime.call("serving")
	return answered is bool and answered
