@tool
extends Node

const GdhRead = preload("../reading.gd")
const GdhGroups = preload("scene_groups.gd")
const GdhHeadlessCheck = preload("../headless_check.gd")
const GdhPlacing = preload("scene_placing.gd")
const GdhSceneFile = preload("../scene_file.gd")
const GdhDiskPaths = preload("../disk_paths.gd")
const GdhSceneValues = preload("scene_values.gd")

var _shared: GdhSceneValues = GdhSceneValues.new()


func add_node(args: Dictionary) -> Dictionary:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var node_type: String = str(args.get("nodeType", ""))
	var instance_path: String = str(args.get("instancePath", ""))
	var node_name: String = str(args.get("nodeName", ""))
	var parent_node_path: String = str(args.get("parentNodePath", "."))
	var properties: Dictionary = GdhSceneValues.parse_properties_arg(args.get("properties", {}))
	var adding: Array = GdhGroups.asked(args, "addGroups")
	var placeholder: bool = GdhRead.as_bool(args.get("placeholder", false))

	if node_name.is_empty():
		return { "ok": false, "error": "Missing nodeName" }
	if placeholder and instance_path.is_empty():
		return {
			"ok": false,
			"error": "placeholder marks an instance of a scene, so add takes it with instancePath.",
		}
	var resolved: Dictionary = GdhPlacing.resolved_class(node_type)
	if resolved.has("error"):
		return { "ok": false, "error": resolved["error"] }
	node_type = str(resolved["type"])
	var class_script: Script = resolved["script"]
	var making: Array = GdhPlacing.what_to_add(node_type, instance_path, scene_path)
	var packed: PackedScene = making[0]
	if not str(making[1]).is_empty():
		return { "ok": false, "error": making[1] }

	var opened: Array = GdhSceneValues.open_scene(scene_path, true)
	var scene: GdhSceneFile = opened[0]
	var refused: Dictionary = opened[1]
	if not refused.is_empty():
		return refused

	var root: Node = scene.root
	var parent: Node = GdhSceneFile.node_at(root, parent_node_path)
	var place: Variant = args.get("index")
	var barred: String = _barred_parent(scene, parent, parent_node_path, node_name, place)
	if not barred.is_empty():
		return scene.refuse(barred)

	var new_node: Node = GdhPlacing.made(packed, node_type)
	new_node.name = node_name
	parent.add_child(new_node)
	GdhPlacing.place(new_node, place)
	GdhPlacing.own(new_node, root)
	_mark_added(scene, new_node, [class_script, placeholder, node_name])
	var unsettled: String = scene.settle()
	if not unsettled.is_empty():
		return scene.refuse("Nothing was written: " + unsettled)
	if GdhPlacing.cornered(new_node, packed):
		scene.asked(new_node, ["layout_mode"])
		new_node.set("layout_mode", GdhPlacing.ANCHORS_MODE)
	var unwritten: String = _write_added(scene, new_node, properties, adding)
	if not unwritten.is_empty():
		return scene.refuse(unwritten)

	var new_path: String = scene.path_of(new_node)
	var answer: Dictionary = _added_answer(new_node, node_name, new_path, properties, adding)
	var id: int = new_node.get_instance_id()
	var kept_keys: Array = properties.keys() + (["script"] if class_script != null else [])
	var written: Dictionary = scene.write(
		func(saved: Node) -> String:
			var unkept: String = _shared.kept(scene, saved, new_node, kept_keys)
			if unkept.is_empty():
				unkept = _unkept_added(saved, new_path, adding, placeholder)
			return unkept
	)
	if not written.is_empty():
		return written

	GdhSceneValues.note_put_back(answer, scene, id, new_path)
	GdhSceneValues.note_loads_as(answer, scene, new_path)
	if packed != null:
		answer["instanceOf"] = instance_path
		answer["placeholder"] = placeholder
	return answer


func _barred_parent(
	scene: GdhSceneFile, parent: Node, parent_path: String, node_name: String, place: Variant
) -> String:
	if not parent:
		return scene.not_found("Parent node not found: " + parent_path, parent_path)
	var foreign: String = scene.foreign(parent)
	if not foreign.is_empty():
		return foreign
	var unusable: String = scene.unusable_name(parent, node_name)
	if not unusable.is_empty():
		return unusable
	return GdhPlacing.unplaceable(parent, null, place)


static func _mark_added(scene: GdhSceneFile, new_node: Node, marks: Array) -> void:
	var class_script: Script = marks[0]
	var placeholder: bool = marks[1]
	if placeholder:
		new_node.set_scene_instance_load_placeholder(true)
	if class_script != null:
		scene.asked(new_node, ["script"])
		new_node.set_script(class_script)
		new_node.name = str(marks[2])


func _write_added(
	scene: GdhSceneFile, new_node: Node, properties: Dictionary, adding: Array
) -> String:
	scene.asked(new_node, properties.keys())
	var unwritten: String = _shared.properties.write_all(new_node, properties)
	scene.asked(new_node, _shared.properties.moved_by_engine.keys())
	if not unwritten.is_empty():
		unwritten = GdhHeadlessCheck.setter_ran(new_node, _shared.properties.unheld, unwritten)
	if unwritten.is_empty():
		unwritten = GdhGroups.change(scene, new_node, adding, [], new_node.name)
	return unwritten


func _added_answer(
	new_node: Node, node_name: String, new_path: String, properties: Dictionary, adding: Array
) -> Dictionary:
	var answer: Dictionary = { "ok": true, "nodeName": node_name }
	answer.merge(GdhSceneFile.class_of(new_node))
	answer.merge({ "nodePath": new_path, "index": new_node.get_index() })
	if not properties.is_empty():
		var held: Dictionary = {}
		for key: Variant in properties:
			var value: Variant = _shared.properties.read_at(new_node, str(key))
			held[str(key)] = _shared.readable(new_node, value)
		answer["properties"] = held
	_shared.properties.note_write(answer, new_node)
	if not adding.is_empty():
		answer.merge(GdhGroups.read_added(new_node, adding))
	return answer


static func _unkept_added(
	saved: Node, new_path: String, adding: Array, placeholder: bool
) -> String:
	var unkept: String = ""
	if saved.get_node_or_null(new_path) != null:
		unkept = GdhGroups.unkept(saved.get_node(new_path), adding, [])
	if unkept.is_empty() and placeholder:
		unkept = GdhPlacing.placeholder_unkept(saved, new_path, true)
	return unkept


func duplicate_node(args: Dictionary) -> Dictionary:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var node_path: String = str(args.get("nodePath", ""))
	var new_name: String = str(args.get("newName", ""))
	var parent_path: String = str(args.get("parentNodePath", ""))

	if node_path.is_empty() or new_name.is_empty():
		return { "ok": false, "error": "Missing nodePath or newName" }

	var opened: Array = GdhSceneValues.open_scene(scene_path, true)
	var scene: GdhSceneFile = opened[0]
	var refused: Dictionary = opened[1]
	if not refused.is_empty():
		return refused

	var root: Node = scene.root
	var source: Node = GdhSceneFile.node_at(root, node_path)
	var barred_source: String = _barred_source(scene, source, node_path)
	if not barred_source.is_empty():
		return scene.refuse(barred_source)

	var target_parent: Node = source.get_parent()
	if not parent_path.is_empty():
		target_parent = GdhSceneFile.node_at(root, parent_path)
	var place: Variant = args.get("index")
	var barred: String = _barred_copy_parent(scene, target_parent, parent_path, new_name, place)
	if not barred.is_empty():
		return scene.refuse(barred)
	if place == null and target_parent == source.get_parent():
		place = source.get_index() + 1

	var copies: Dictionary = {}
	var duplicated_node: Node = GdhPlacing.copied(source, root, copies)
	if not duplicated_node:
		return scene.refuse("Failed to duplicate node: " + node_path)

	duplicated_node.name = new_name
	target_parent.add_child(duplicated_node)
	GdhPlacing.place(duplicated_node, place)
	var made: Dictionary = {}
	var plain: Array[Node] = _without_unique_names(copies, made)
	GdhPlacing.own(duplicated_node, root, made)
	GdhPlacing.reconnect(copies, source)
	scene.copied(copies)

	var new_path: String = scene.path_of(duplicated_node)
	var placed: Array = [scene.path_of(target_parent), duplicated_node.get_index()]
	var not_unique: Array[String] = []
	for copy: Node in plain:
		not_unique.append(scene.path_of(copy))
	var connected: Array[Dictionary] = _connections_copied(
		scene, scene.path_of(source), new_path
	)
	var written: Dictionary = scene.write(
		func(saved: Node) -> String:
			var copy: Node = saved.get_node_or_null(new_path)
			if copy == null:
				return "the copy would not be in the scene when it loads."
			if copy.get_index() != placed[1]:
				return (
					"%s would load at index %d, not %d." % [new_path, copy.get_index(), placed[1]]
				)
			return ""
	)
	if not written.is_empty():
		return written

	var answer: Dictionary = {
		"ok": true,
		"nodePath": node_path,
		"newName": new_name,
		"newNodePath": new_path,
		"parentNodePath": placed[0],
		"index": placed[1],
	}
	if not not_unique.is_empty():
		answer["notUnique"] = not_unique
	if not connected.is_empty():
		answer["connectionsCopied"] = connected
	return answer


static func _barred_source(scene: GdhSceneFile, source: Node, node_path: String) -> String:
	if not source:
		return scene.not_found("Node not found: " + node_path, node_path)
	if source == scene.root:
		return "The root of %s cannot be copied into its own scene." % scene.path
	return scene.foreign(source)


func _barred_copy_parent(
	scene: GdhSceneFile,
	target_parent: Node,
	parent_path: String,
	new_name: String,
	place: Variant,
) -> String:
	if not target_parent:
		return scene.not_found("Parent not found: " + parent_path, parent_path)
	var foreign: String = scene.foreign(target_parent)
	if not foreign.is_empty():
		return foreign
	var unusable: String = scene.unusable_name(target_parent, new_name)
	if not unusable.is_empty():
		return unusable
	return GdhPlacing.unplaceable(target_parent, null, place)


static func _without_unique_names(copies: Dictionary, made: Dictionary) -> Array[Node]:
	var plain: Array[Node] = []
	for value: Variant in copies.values():
		made[value] = true
		var copy: Node = value
		if copy.unique_name_in_owner:
			copy.unique_name_in_owner = false
			plain.append(copy)
	return plain


static func _connections_copied(
	scene: GdhSceneFile, at: String, copy_at: String
) -> Array[Dictionary]:
	var copied: Array[Dictionary] = []
	for held: Dictionary in scene.held_connections():
		var from: String = str(held["sourceNodePath"])
		if from != at and not from.begins_with(at + "/"):
			continue
		var to: String = str(held["targetNodePath"])
		if to == at or to.begins_with(at + "/"):
			to = copy_at + to.substr(at.length())
		copied.append(
			{
				"sourceNodePath": copy_at + from.substr(at.length()),
				"signalName": held["signalName"],
				"targetNodePath": to,
				"methodName": held["methodName"],
			}
		)
	return copied
