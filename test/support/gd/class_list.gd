extends SceneTree
## The global classes this engine process read from the class cache at startup and nothing else.


func _init() -> void:
	var known: Dictionary = {}
	for entry: Dictionary in ProjectSettings.get_global_class_list():
		known[str(entry["class"])] = { "base": str(entry["base"]), "path": str(entry["path"]) }
	print(JSON.stringify({ "ok": true, "classes": known }))
	quit(0)
