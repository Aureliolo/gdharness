@tool
extends Node

const GdhRead = preload("../reading.gd")
const GdhSceneAdditions = preload("scene_additions.gd")
const GdhSceneMoves = preload("scene_moves.gd")
const GdhScenePropertyWrites = preload("scene_property_writes.gd")
const GdhKin = preload("scene_kin.gd")
const GdhPaths = preload("scene_paths.gd")
const GdhSceneFile = preload("../scene_file.gd")
const GdhDiskPaths = preload("../disk_paths.gd")
const GdhSceneValues = preload("scene_values.gd")
const FIELDS: Dictionary[String, Array] = {
	"add":
	[
		"parentNodePath",
		"nodeType",
		"instancePath",
		"nodeName",
		"properties",
		"placeholder",
		"addGroups",
		"index",
	],
	"set":
	[
		"nodePath",
		"match",
		"properties",
		"unset",
		"editableChildren",
		"placeholder",
		"addGroups",
		"removeGroups",
	],
	"duplicate": ["nodePath", "newName", "parentNodePath", "index"],
	"reparent": ["nodePath", "newParentPath", "keepGlobalTransform", "index"],
	"delete": ["nodePath"],
}

var _edits: Dictionary[String, Callable] = {}


func batch_nodes(args: Dictionary) -> Dictionary:
	var listed: Variant = args.get("operations")
	var operations: Array = listed if listed is Array else []
	if operations.is_empty():
		return { "ok": false, "error": "batch takes operations, a list of one edit or more." }
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var opened: Array = GdhSceneValues.open_scene(scene_path, true)
	var scene: GdhSceneFile = opened[0]
	var refused: Dictionary = opened[1]
	if not refused.is_empty():
		return refused

	_load_edits()
	var results: Array[Dictionary] = []
	var followed_by: Array[int] = []
	GdhSceneFile.batch(scene)
	var failed: String = ""
	for place: int in operations.size():
		var edit: Dictionary = operations[place]
		var answer: Dictionary = _run(scene, edit, args)
		if not answer.get("ok", false):
			failed = (
				"Nothing was written: operations[%d] (%s): %s"
				% [
					place,
					edit.get("op", ""),
					str(answer.get("error", "")).trim_prefix("Nothing was written: "),
				]
			)
			break
		var _ok: bool = answer.erase("ok")
		results.append(answer)
		while followed_by.size() < scene.follows.size():
			followed_by.append(place)
	GdhSceneFile.batch(null)

	var preview: bool = GdhRead.as_bool(args.get("preview", false))
	if failed.is_empty() and not preview:
		var unwritten: Dictionary = scene.write()
		failed = str(unwritten.get("error", ""))
	if not failed.is_empty() or preview:
		_put_back(scene, scene_path)
		scene.close()
	if not failed.is_empty():
		return { "ok": false, "error": failed }
	if preview:
		return { "ok": true, "preview": true, "results": results }
	for at: int in followed_by.size():
		var follow: Array = scene.follows[at]
		var carried: GdhPaths = follow[3]
		var changed: String = follow[0]
		var old_path: String = follow[1]
		var new_path: String = follow[2]
		var links_out: PackedStringArray = follow[4]
		var followed: Dictionary = GdhKin.follow(changed, old_path, new_path, carried, links_out)
		results[followed_by[at]].merge(followed)
	return { "ok": true, "results": results }


func _load_edits() -> void:
	var additions: GdhSceneAdditions = GdhSceneAdditions.new()
	var moves: GdhSceneMoves = GdhSceneMoves.new()
	var writes: GdhScenePropertyWrites = GdhScenePropertyWrites.new()
	for tools: Node in [additions, moves, writes]:
		add_child(tools)
	_edits = {
		"add": additions.add_node,
		"set": writes.set_node_properties,
		"duplicate": additions.duplicate_node,
		"reparent": moves.reparent_node,
		"delete": moves.delete_node,
	}


func _run(scene: GdhSceneFile, edit: Dictionary, args: Dictionary) -> Dictionary:
	var op: String = str(edit.get("op", ""))
	if not FIELDS.has(op):
		return { "ok": false, "error": "op is one of %s." % ", ".join(FIELDS.keys()) }
	var taken: Array = FIELDS[op]
	for key: Variant in edit:
		if key != "op" and not taken.has(key):
			return {
				"ok": false,
				"error": "%s takes %s, not %s." % [op, ", ".join(PackedStringArray(taken)), key],
			}
	var given: Dictionary = edit.duplicate()
	given["scenePath"] = args.get("scenePath", "")
	given["linksOut"] = args.get("linksOut", [])
	if op == "set":
		if edit.has("match") == edit.has("nodePath"):
			return { "ok": false, "error": "set takes nodePath or match, one of them." }
		if edit.has("match"):
			return _set_matching(scene, given)
	return _edits[op].call(given)


func _set_matching(scene: GdhSceneFile, given: Dictionary) -> Dictionary:
	var wanted: Dictionary = given["match"]
	if wanted.is_empty():
		return { "ok": false, "error": "match takes type, group or name, one or more." }
	var nodes: Array[Node] = [scene.root]
	nodes.append_array(scene.root.find_children("*", "", true, false))
	var matched: Array[Node] = []
	var not_written: Array[String] = []
	for node: Node in nodes:
		if not _is_wanted(node, wanted):
			continue
		if scene.foreign(node).is_empty():
			matched.append(node)
		else:
			not_written.append(scene.path_of(node))
	if matched.is_empty():
		var said: String = (
			"No node this scene writes matches %s. scene_tree lists its nodes with their types "
			+ "and groups." % JSON.stringify(wanted)
		)
		if not not_written.is_empty():
			said += " These match inside instances: %s." % ", ".join(not_written)
		return { "ok": false, "error": said }
	var set_on: Array[Dictionary] = []
	for node: Node in matched:
		var one: Dictionary = given.duplicate()
		one["nodePath"] = scene.path_of(node)
		var answer: Dictionary = _edits["set"].call(one)
		if not answer.get("ok", false):
			return { "ok": false, "error": "%s: %s" % [one["nodePath"], answer.get("error", "")] }
		var _ok: bool = answer.erase("ok")
		set_on.append(answer)
	var matching: Dictionary = { "ok": true, "matched": set_on }
	if not not_written.is_empty():
		matching["notWritten"] = not_written
	return matching


static func _is_wanted(node: Node, wanted: Dictionary) -> bool:
	if wanted.has("type") and not GdhSceneFile.is_of(str(wanted["type"]), node):
		return false
	if wanted.has("group") and not node.is_in_group(str(wanted["group"])):
		return false
	return not wanted.has("name") or str(node.name).match(str(wanted["name"]))


static func _put_back(scene: GdhSceneFile, scene_path: String) -> void:
	for at: int in range(scene.follows.size() - 1, -1, -1):
		var carried: GdhPaths = scene.follows[at][3]
		carried.put_back(scene_path)
