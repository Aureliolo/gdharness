extends SceneTree
## The editor addon's reload_script on a script held by a live instance: a reload that does not
## compile leaves the copy usable and says so, and a path in another case reloads the copy on
## disk. The instance is checked, not the member lists, which read as before a failed compile.

const Checked = preload("checked.gd")
const GdhClassTools = preload("res://addons/gdharness_editor/tools/class_tools.gd")
const TOWER: String = "res://reload_tower.gd"
const GOOD: String = "extends Node\n\n\nfunc ring() -> int:\n\treturn 1\n"

var failures: Array[String] = []


func _initialize() -> void:
	_write(GOOD)
	var script: GDScript = load(TOWER)
	var held: Node = script.new()
	var tools: GdhClassTools = GdhClassTools.new()

	_write(GOOD + "\n\nfunc broken( -> int:\n\treturn 1\n")
	var refused: Dictionary = tools.reload_script({ "scriptPath": "res://Reload_Tower.gd" })
	if refused.get("script") != TOWER:
		_fail(
			(
				"a path in another case is reloaded under the spelling on disk: %s"
				% JSON.stringify(refused)
			)
		)
	if refused.get("failed") != ERR_PARSE_ERROR or refused.get("restored") != true:
		_fail(
			(
				"a reload that does not compile is refused and the copy put back: %s"
				% JSON.stringify(refused)
			)
		)
	# Asked of the script first, because has_method still says yes on a copy the failed compile
	# broke.
	if not script.can_instantiate():
		_fail("and the copy is usable, which a failed compile leaves it not")
	elif held.call("ring") != 1:
		_fail("and the instance made before it still has its methods")

	_write(GOOD + "\n\nfunc chime() -> int:\n\treturn 2\n")
	var mended: Dictionary = tools.reload_script({ "scriptPath": TOWER })
	var methods: Array = mended.get("methods", [])
	if mended.get("failed") != OK or not methods.has("chime") or mended.has("restored"):
		_fail("a reload that compiles is taken: %s" % JSON.stringify(mended))
	if not script.can_instantiate():
		_fail("and the copy it compiled is usable")
	elif held.call("chime") != 2:
		_fail("and the same instance has the new method")

	var listed: Dictionary = tools.reload_script(
		{ "scriptPaths": ["res://Reload_Tower.gd", "res://no_such_tower.gd"] }
	)
	var reloads: Array = listed.get("reloads", [])
	if reloads.size() != 2:
		_fail("a list is answered one entry a script: %s" % JSON.stringify(listed))
	else:
		var first: Dictionary = reloads[0]
		var second: Dictionary = reloads[1]
		if first.get("script") != TOWER or first.get("failed") != OK:
			_fail("in the order asked, each as one alone: %s" % JSON.stringify(listed))
		if second.get("ok") != false:
			_fail("and a script that is not there is refused alone: %s" % JSON.stringify(listed))

	held.free()
	tools.free()
	var _removed: Error = DirAccess.remove_absolute(ProjectSettings.globalize_path(TOWER))
	if failures.is_empty():
		print(JSON.stringify({ "ok": true }))
		quit(0)
		return
	printerr("\n".join(failures))
	quit(1)


func _write(source: String) -> void:
	var file: FileAccess = FileAccess.open(TOWER, FileAccess.WRITE)
	Checked.worked(file.store_string(source), "writing the tower script")
	file.close()


func _fail(message: String) -> void:
	failures.append(message)
