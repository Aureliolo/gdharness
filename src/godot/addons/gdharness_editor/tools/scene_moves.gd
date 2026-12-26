@tool
extends Node

const GdhRead = preload("../reading.gd")
const GdhHeadlessCheck = preload("../headless_check.gd")
const GdhKin = preload("scene_kin.gd")
const GdhPaths = preload("scene_paths.gd")
const GdhPlacing = preload("scene_placing.gd")
const GdhSame = preload("../same_values.gd")
const GdhSceneFile = preload("../scene_file.gd")
const GdhDiskPaths = preload("../disk_paths.gd")
const GdhSceneValues = preload("scene_values.gd")

var _shared: GdhSceneValues = GdhSceneValues.new()


func delete_node(args: Dictionary) -> Dictionary:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var node_path: String = str(args.get("nodePath", ""))

	if node_path.is_empty() or node_path == ".":
		return {
			"ok": false,
			"error":
			(
				"The root cannot be deleted, since a scene has exactly one. Delete the nodes under "
				+ "it, or make a scene with another root with scene_create."
			),
		}

	var opened: Array = GdhSceneValues.open_scene(scene_path, true)
	var scene: GdhSceneFile = opened[0]
	var refused: Dictionary = opened[1]
	if not refused.is_empty():
		return refused

	var node: Node = GdhSceneFile.node_at(scene.root, node_path)
	if not node:
		return scene.refuse(scene.not_found("Node not found: " + node_path, node_path))
	var fixed: String = scene.fixed(node, true)
	if not fixed.is_empty():
		return scene.refuse(fixed)

	var at: String = scene.path_of(node)
	var went: Array[String] = []
	for under: Node in node.find_children("*", "", true, false):
		if under.owner == scene.root:
			went.append(scene.path_of(under))
	var cut: Array[Dictionary] = _connections_with(scene, at)
	scene.removed(node)
	node.get_parent().remove_child(node)
	node.free()
	var carried: GdhPaths = GdhPaths.new()
	var _rewritten: int = carried.carry(scene, { at: "" })

	var written: Dictionary = scene.write(
		func(saved: Node) -> String:
			if saved.get_node_or_null(at) != null:
				return "%s would still be in the scene when it loads." % at
			return ""
	)
	if not written.is_empty():
		return written

	var answer: Dictionary = { "ok": true, "deletedNodePath": at }
	if not went.is_empty():
		answer["deletedWithIt"] = went
	if not cut.is_empty():
		answer["connectionsRemoved"] = cut
	answer.merge(GdhKin.follow(scene_path, at, "", carried, GdhDiskPaths.links_out_in(args)))
	return answer


static func _connections_with(scene: GdhSceneFile, at: String) -> Array[Dictionary]:
	var cut: Array[Dictionary] = []
	for held: Dictionary in scene.held_connections():
		var ends: Array[String] = [str(held["sourceNodePath"]), str(held["targetNodePath"])]
		for end: String in ends:
			if end == at or end.begins_with(at + "/"):
				cut.append(held)
				break
	return cut


func reparent_node(args: Dictionary) -> Dictionary:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var node_path: String = str(args.get("nodePath", ""))
	var new_parent_path: String = str(args.get("newParentPath", ""))

	if node_path.is_empty() or node_path == ".":
		return { "ok": false, "error": "Cannot reparent root node" }
	if new_parent_path.is_empty():
		return { "ok": false, "error": "Missing newParentPath" }

	var opened: Array = GdhSceneValues.open_scene(scene_path, true)
	var scene: GdhSceneFile = opened[0]
	var refused: Dictionary = opened[1]
	if not refused.is_empty():
		return refused

	var root: Node = scene.root
	var node: Node = GdhSceneFile.node_at(root, node_path)
	var new_parent: Node = GdhSceneFile.node_at(root, new_parent_path)
	var place: Variant = args.get("index")
	var barred: String = _barred_move(scene, node, new_parent, [node_path, new_parent_path], place)
	if not barred.is_empty():
		return scene.refuse(barred)

	var old_path: String = scene.path_of(node)
	var old_parent: Node = node.get_parent()
	var drawn_at: Dictionary = _drawn_at(node)
	var held_at: Transform3D = (
		(node as Node3D).transform if node is Node3D else Transform3D.IDENTITY
	)
	var stored_before: Dictionary = GdhHeadlessCheck.stored(node)
	# Unowned while it moves: a node taken out of the tree keeps its owner, and adding it under the
	# new parent warns that the owner is not above it.
	node.owner = null
	old_parent.remove_child(node)
	new_parent.add_child(node)
	GdhPlacing.place(node, place)
	GdhPlacing.own(node, root)
	if GdhRead.as_bool(args.get("keepGlobalTransform", true)):
		GdhPlacing.keep_in_place(node, old_parent)
	var placed: Array[String] = GdhHeadlessCheck.differing(node, stored_before, {})
	if not placed.is_empty():
		scene.asked(node, placed)
	var also_changed: Dictionary = _changed_by_move(node, drawn_at, placed, stored_before)
	var sheared: String = _note_sheared(node, held_at, new_parent_path, also_changed)

	var new_path: String = scene.path_of(node)
	var index: int = node.get_index()
	var carried: GdhPaths = GdhPaths.new()
	var _rewritten: int = carried.carry(
		scene,
		{ old_path: new_path } if new_path != old_path else {},
	)
	var written: Dictionary = scene.write(
		func(saved: Node) -> String:
			var misplaced: String = _misplaced(saved, old_path, new_path, index)
			if not misplaced.is_empty():
				return misplaced
			return _shared.kept(scene, saved, node, also_changed.keys())
	)
	if not written.is_empty():
		carried.put_back(scene_path)
		return written

	var answer: Dictionary = {
		"ok": true,
		"nodePath": old_path,
		"newParentPath": new_parent_path,
		"newNodePath": new_path,
		"index": index,
	}
	if not also_changed.is_empty():
		answer["alsoChanged"] = also_changed
	if not sheared.is_empty():
		answer["sheared"] = sheared
	if new_path != old_path:
		answer.merge(
			GdhKin.follow(
				scene_path, old_path, new_path, carried, GdhDiskPaths.links_out_in(args)
			)
		)
	return answer


func _barred_move(
	scene: GdhSceneFile, node: Node, new_parent: Node, paths: Array[String], place: Variant
) -> String:
	if not node:
		return scene.not_found("Node not found: " + paths[0], paths[0])
	if not new_parent:
		return scene.not_found("New parent not found: " + paths[1], paths[1])
	var fixed: String = scene.fixed(node)
	if not fixed.is_empty():
		return fixed
	if new_parent == node or node.is_ancestor_of(new_parent):
		return "%s cannot go under %s, which is itself or inside it." % [paths[0], paths[1]]
	var foreign: String = scene.foreign(new_parent)
	if not foreign.is_empty():
		return foreign
	var unusable: String = scene.unusable_name(new_parent, str(node.name), node)
	if not unusable.is_empty():
		return unusable
	return GdhPlacing.unplaceable(new_parent, node, place)


func _drawn_at(node: Node) -> Dictionary:
	var drawn_at: Dictionary = {}
	for property: String in GdhPlacing.placing(node):
		drawn_at[property] = _shared.properties.read_at(node, property)
	return drawn_at


static func _misplaced(saved: Node, old_path: String, new_path: String, index: int) -> String:
	var copy: Node = saved.get_node_or_null(new_path)
	if copy == null:
		return "%s would not be in the scene when it loads." % new_path
	if old_path != new_path and saved.get_node_or_null(old_path) != null:
		return "%s would still be in the scene as well when it loads." % old_path
	if copy.get_index() != index:
		return "%s would load at index %d, not %d." % [new_path, copy.get_index(), index]
	return ""


func _changed_by_move(
	node: Node, drawn_at: Dictionary, placed: Array[String], stored_before: Dictionary
) -> Dictionary:
	var also_changed: Dictionary = {}
	for property: String in drawn_at:
		var now: Variant = _shared.properties.read_at(node, property)
		if not GdhSame.same(now, drawn_at[property]):
			also_changed[property] = {
				"was": _shared.readable(
					node,
					drawn_at[property],
				), "now": _shared.readable(node, now),
			}
	var drawn_in: Array[String] = GdhPlacing.placed_in(node)
	for property: String in placed:
		if property in drawn_in or also_changed.has(property):
			continue
		var was: Variant = (
			stored_before[property]
			if stored_before.has(property)
			else GdhHeadlessCheck.default_of(node, property)
		)
		also_changed[property] = {
			"was": _shared.readable(node, was), "now": _shared.readable(node, node.get(property)),
		}
	return also_changed


func _note_sheared(
	node: Node, held_at: Transform3D, new_parent_path: String, also_changed: Dictionary
) -> String:
	if not node is Node3D or not GdhPlacing.sheared((node as Node3D).basis):
		return ""
	var spatial: Node3D = node
	also_changed["transform"] = {
		"was": _shared.readable(
			spatial,
			held_at,
		), "now": _shared.readable(spatial, spatial.transform),
	}
	return (
		(
			"%s keeps where it is drawn under %s, which is scaled unevenly across the way it "
			+ "is turned, so its basis is sheared: no position, rotation and scale describe "
			+ "it, and transform is what it holds. keepGlobalTransform false keeps its own "
			+ "transform instead."
		)
		% [str(spatial.name), new_parent_path]
	)
