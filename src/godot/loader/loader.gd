extends Node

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
	# Under this node, not beside it: the root refuses a child while it adds autoloads.
	add_child(runtime)
	_runtime = runtime


func serving() -> bool:
	if not is_instance_valid(_runtime) or not _runtime.has_method("serving"):
		return false
	var answered: Variant = _runtime.call("serving")
	return answered is bool and answered
