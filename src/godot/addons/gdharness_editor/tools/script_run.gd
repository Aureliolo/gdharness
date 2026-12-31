@tool
extends Node

const GdhDiskPaths = preload("../disk_paths.gd")
const GdhRead = preload("../reading.gd")
const GdhSceneFile = preload("../scene_file.gd")
const GdhSceneValues = preload("scene_values.gd")
const GdhSnippet = preload("../snippet.gd")
const DEFAULT_TIMEOUT_MS: int = 5000

var _shared: GdhSceneValues = GdhSceneValues.new()


func run_scene_script(args: Dictionary) -> Dictionary:
	var named: String = str(args.get("scenePath", "")).strip_edges()
	var on_scene: bool = not named.is_empty()
	var save: bool = args.get("save") == true
	var made: Dictionary = GdhSnippet.compiled(str(args.get("code", "")), "Node")
	if not made["compiled"]:
		var unparsed: Array = made["errors"]
		return _failed("The code did not compile, so none of it ran", unparsed, on_scene)
	var from_editor: bool = str(args.get("from", "")) == "editor"
	var unfit: String = _unfit(on_scene, from_editor, save)
	if not unfit.is_empty():
		return _failed(unfit, [], on_scene)
	var scene: GdhSceneFile = GdhSceneFile.new()
	var refused: Dictionary = (
		_opened(scene, GdhDiskPaths.res_path(named), from_editor, save) if on_scene else {}
	)
	if not refused.is_empty():
		return refused

	var owned: Dictionary = _owners(scene.root)
	var script: GDScript = made["script"]
	var lines: PackedInt32Array = made["lines"]
	var runner: Node = script.new()
	runner.set(&"scene", scene.root)
	var limit: int = GdhRead.as_int(args.get("timeoutMs"), DEFAULT_TIMEOUT_MS)
	runner.set(&"_gdh_until", Time.get_ticks_msec() + limit)
	var caught: GdhSnippet.GdhSnippetLog = GdhSnippet.GdhSnippetLog.new(
		script.resource_path, lines
	)
	OS.add_logger(caught)
	var result: Variant = runner.call(GdhSnippet.INTO)
	OS.remove_logger(caught)

	var timed_out: bool = runner.get(&"_gdh_timed_out")
	var failure: String = _awaited(result, on_scene)
	if failure.is_empty() and timed_out:
		failure = "The code was still looping at timeoutMs (%d), and its loops were ended" % limit
	elif failure.is_empty() and save and not caught.found.is_empty():
		failure = "The code raised errors"
	if not failure.is_empty():
		runner.free()
		var said: Dictionary = _failed(failure, caught.found, on_scene)
		return scene.refuse(str(said["error"])) if on_scene else said

	var answer: Dictionary = {
		"ok": true, "result": _shared.readable(scene.root, result), "saved": save,
	}
	if on_scene:
		answer["readFrom"] = "editor" if from_editor else "file"
	if not caught.found.is_empty():
		answer["errors"] = caught.found
	runner.free()
	if save:
		_settle_nodes(scene, owned)
		var written: Dictionary = scene.write()
		if not written.is_empty():
			return written
	if on_scene:
		scene.close()
	return answer


static func _unfit(on_scene: bool, from_editor: bool, save: bool) -> String:
	if not on_scene and (save or from_editor):
		return "save and from act on a scene: name it in scenePath, or leave them out"
	if from_editor and save:
		return (
			"from editor runs on a copy of what the editor holds, which save cannot write: "
			+ "leave out save, or leave out from to run on the file"
		)
	return ""


static func _opened(
	scene: GdhSceneFile, scene_path: String, from_editor: bool, save: bool
) -> Dictionary:
	return scene.hold_copy(scene_path) if from_editor else scene.open(scene_path, save)


static func _owners(root: Node) -> Dictionary:
	var owned: Dictionary = {}
	if root != null:
		for node: Node in root.find_children("*", "", true, false):
			owned[node.get_instance_id()] = node.owner
	return owned


static func _awaited(result: Variant, on_scene: bool) -> String:
	var state: Object = result if result is Object else null
	if state == null or state.get_class() != "GDScriptFunctionState":
		return ""
	if not on_scene:
		return "await does not work here, since the call answers before another frame runs"
	return (
		"await does not work on a scene file, which runs no frames: runtime_invoke op run runs "
		+ "code in the running game"
	)


static func _failed(why: String, errors: Array, on_scene: bool) -> Dictionary:
	var said: PackedStringArray = PackedStringArray(errors)
	var message: String = why if said.is_empty() else "%s: %s" % [why, " | ".join(said)]
	var kept: String = " The scene file is as it was." if on_scene else ""
	return { "ok": false, "error": "%s.%s" % [message.trim_suffix("."), kept] }


# A save keeps the nodes the scene's root owns, so a node the code made or moved is given it, and
# one the code took out is not counted as lost.
static func _settle_nodes(scene: GdhSceneFile, owned: Dictionary) -> void:
	for id: int in owned:
		var was: Node = instance_from_id(id) as Node
		if was == null or was.is_queued_for_deletion() or not scene.root.is_ancestor_of(was):
			scene.removed_by_id(id)
	for node: Node in scene.root.find_children("*", "", true, false):
		if is_instance_valid(node) and node.is_queued_for_deletion():
			node.free()
	for node: Node in scene.root.find_children("*", "", true, false):
		if node.owner == null and owned.get(node.get_instance_id(), scene.root) == scene.root:
			node.owner = scene.root
