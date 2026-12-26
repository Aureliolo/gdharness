extends SceneTree

const Checked = preload("../checked.gd")
const Runtime = preload("res://addons/gdharness_runtime/runtime_autoload.gd")

var failures: Array[String] = []
var node: Runtime
var holder: Node


func fail(message: String) -> void:
	failures.append(message)


func write(property: String, value: Variant) -> Dictionary:
	return await node._execute_command(
		"set_property", { "path": "/root/Holder", "property": property, "value": value }
	)


func invoke(method: String, args: Array) -> Dictionary:
	return await node._execute_command(
		"call_method", { "path": "/root/Holder", "method": method, "args": args }
	)
