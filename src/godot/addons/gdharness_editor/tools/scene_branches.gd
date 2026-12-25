@tool
extends Node

const GdhRead = preload("../reading.gd")
const GdhHeadlessCheck = preload("../headless_check.gd")
const GdhKin = preload("scene_kin.gd")
const GdhPaths = preload("scene_paths.gd")
const GdhPlacing = preload("scene_placing.gd")
const GdhSceneFile = preload("../scene_file.gd")
const GdhDiskPaths = preload("../disk_paths.gd")
const GdhEditorFiles = preload("../editor_files.gd")
const GdhScriptPaths = preload("script_paths.gd")
const GdhSceneValues = preload("scene_values.gd")


func save_branch(args: Dictionary) -> Dictionary:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var node_path: String = str(args.get("nodePath", ""))
	var branch_path: String = GdhSceneValues.new_scene_path(args, "newScenePath")
	var unbranchable: String = _unbranchable(scene_path, node_path, branch_path)
	if not unbranchable.is_empty():
		return { "ok": false, "error": unbranchable }

	var opened: Array = GdhSceneValues.open_scene(scene_path, true)
	var scene: GdhSceneFile = opened[0]
	var refused: Dictionary = opened[1]
	if not refused.is_empty():
		return refused
	var root: Node = scene.root
	var top: Node = GdhSceneFile.node_at(root, node_path)
	var barred: String = _barred_branch(scene, top, node_path)
	if not barred.is_empty():
		return scene.refuse(barred)

	var at: String = scene.path_of(top)
	var top_name: StringName = top.name
	var parent: Node = top.get_parent()
	var index: int = top.get_index()
	var unique: bool = top.unique_name_in_owner
	var placed_at: Dictionary = _placement_of(top)
	var sides: Array = _sides_of(root, top)
	var outside: Array[Node] = sides[0]
	var inside: Array[Node] = sides[1]

	var answer: Dictionary = { "ok": true, "nodePath": at, "newScenePath": branch_path }
	var enclosed: Dictionary = _enclosed_in(scene, inside, top)
	var held: Array[Array] = _holding_the_branch(outside, top)
	var crossing: Array[Array] = _crossing(outside, inside, top)
	_named_outside(scene, inside, top, answer)
	var scripts_out: Array[Dictionary] = _scripts_naming_outside(inside, top, branch_path)

	var split: Array = scene.split_off(top, branch_path)
	var branch: GdhSceneFile = split[0]
	var crossing_unmade: Array[Dictionary] = split[1]
	var editable: Array[Node] = _editable_in(root, inside, top)
	var below: Array[String] = []
	for node: Node in inside:
		below.append(str(top.get_path_to(node)))
	branch.asked(top, ["unique_name_in_owner"] + placed_at.keys())
	_detach_branch(parent, top, inside, editable)
	var written: Dictionary = branch.write(
		func(saved: Node) -> String: return _missing_below(saved, below, branch_path)
	)
	if not written.is_empty():
		scene.close()
		return written

	var instance: Node = _branch_instance(branch_path)
	if instance == null:
		return _unwritten(scene, branch_path, "%s did not instance once written." % branch_path)
	instance.name = top_name
	parent.add_child(instance)
	parent.move_child(instance, index)
	instance.owner = root
	for one: Array in held:
		var holder: Node = one[0]
		var holding: String = one[1]
		scene.asked(holder, [holding])
		holder.set(holding, _unmarked(one[2], instance))
	var unsettled: String = scene.settle()
	if not unsettled.is_empty():
		return _unwritten(scene, branch_path, unsettled)
	scene.asked(instance, ["unique_name_in_owner"] + placed_at.keys())
	instance.unique_name_in_owner = unique
	for property: String in placed_at:
		instance.set(property, placed_at[property])
	scene.unmade.rejoin(crossing_unmade, instance)
	var lost: Array[Dictionary] = _rejoined(scene, crossing, instance)
	if not lost.is_empty():
		answer["connectionsLost"] = lost
	var carried: GdhPaths = GdhPaths.new()
	var _rewritten: int = carried.carry_enclosed(scene, enclosed)

	written = scene.write(
		func(saved: Node) -> String: return _instance_misplaced(saved, at, branch_path, index)
	)
	if not written.is_empty():
		carried.put_back(scene_path)
		return _unwritten(null, branch_path, str(written.get("error", "")))
	answer["index"] = index
	var links_out: PackedStringArray = GdhDiskPaths.links_out_in(args)
	answer.merge(carried.answer(links_out))
	answer.merge(GdhKin.enclose(scene_path, at, links_out))
	if not scripts_out.is_empty():
		var naming: Array = answer.get_or_add("scriptsNaming", [])
		naming.append_array(scripts_out)
	return answer


static func _unbranchable(scene_path: String, node_path: String, branch_path: String) -> String:
	if node_path.is_empty() or node_path == ".":
		return "The root is the whole scene, which scene_create save_as copies to a new file."
	if branch_path.is_empty():
		return "Missing newScenePath"
	if branch_path == scene_path:
		return "newScenePath is %s, the scene the branch is in." % scene_path
	if FileAccess.file_exists(branch_path):
		return "%s already exists, and save_branch writes a new scene only." % branch_path
	return ""


static func _barred_branch(scene: GdhSceneFile, top: Node, node_path: String) -> String:
	if top == null:
		return scene.not_found("Node not found: " + node_path, node_path)
	var fixed: String = scene.fixed(top)
	if not fixed.is_empty():
		return fixed
	if not top.scene_file_path.is_empty():
		return "%s is an instance of %s, its scene already." % [node_path, top.scene_file_path]
	return ""


static func _placement_of(top: Node) -> Dictionary:
	var placed_at: Dictionary = {}
	if top is Node2D or top is Node3D:
		for property: String in ["position", "rotation", "scale"]:
			placed_at[property] = top.get(property)
	return placed_at


static func _sides_of(root: Node, top: Node) -> Array:
	var outside: Array[Node] = [root]
	var inside: Array[Node] = [top]
	for node: Node in root.find_children("*", "", true, false):
		if node.owner == root and node != top:
			if top.is_ancestor_of(node):
				inside.append(node)
			else:
				outside.append(node)
	return [outside, inside]


static func _enclosed_in(scene: GdhSceneFile, inside: Array[Node], top: Node) -> Dictionary:
	var enclosed: Dictionary = {}
	for node: Node in inside:
		if node != top and node.unique_name_in_owner:
			enclosed[str(node.name)] = scene.path_of(node)
	return enclosed


static func _editable_in(root: Node, inside: Array[Node], top: Node) -> Array[Node]:
	var editable: Array[Node] = []
	for node: Node in inside:
		if node != top and not node.scene_file_path.is_empty() and root.is_editable_instance(node):
			editable.append(node)
	return editable


static func _detach_branch(
	parent: Node, top: Node, inside: Array[Node], editable: Array[Node]
) -> void:
	parent.remove_child(top)
	top.unique_name_in_owner = false
	top.owner = null
	for node: Node in inside:
		if node != top:
			node.owner = top
	for node: Node in editable:
		top.set_editable_instance(node, true)
	if top is Node2D:
		(top as Node2D).position = Vector2.ZERO
	elif top is Node3D:
		(top as Node3D).position = Vector3.ZERO


static func _missing_below(saved: Node, below: Array[String], branch_path: String) -> String:
	for one: String in below:
		if saved.get_node_or_null(one) == null:
			return "%s would not be in %s when it loads." % [one, branch_path]
	return ""


static func _branch_instance(branch_path: String) -> Node:
	var packed: PackedScene = ResourceLoader.load(branch_path, "PackedScene") as PackedScene
	return packed.instantiate(PackedScene.GEN_EDIT_STATE_INSTANCE) if packed != null else null


static func _instance_misplaced(
	saved: Node, at: String, branch_path: String, index: int
) -> String:
	var copy: Node = saved.get_node_or_null(at)
	if copy == null or copy.scene_file_path != branch_path:
		return "%s would not load as an instance of %s." % [at, branch_path]
	if copy.get_index() != index:
		return "%s would load at index %d, not %d." % [at, copy.get_index(), index]
	return ""


static func _unwritten(scene: GdhSceneFile, branch_path: String, why: String) -> Dictionary:
	if scene != null:
		scene.close()
	var _removed: Error = DirAccess.remove_absolute(branch_path)
	if GdhEditorFiles.editor_serves():
		GdhEditorFiles.scan_later()
	return { "ok": false, "error": why }


static func _holding_the_branch(outside: Array[Node], top: Node) -> Array[Array]:
	var held: Array[Array] = []
	for node: Node in outside:
		for property: Dictionary in node.get_property_list():
			if not GdhRead.as_int(property.get("usage", 0)) & PROPERTY_USAGE_STORAGE:
				continue
			var called: String = str(property["name"])
			var marked: Array = _marked(node.get(called), top)
			if marked[0]:
				held.append([node, called, marked[1]])
	return held


static func _marked(value: Variant, top: Node) -> Array:
	if typeof(value) == TYPE_OBJECT and is_instance_valid(value) and value is Node:
		var node: Node = value
		if node == top or top.is_ancestor_of(node):
			return [true, GdhBranchMark.new(top.get_path_to(node))]
	elif value is Array:
		var items: Array = value
		var changed: bool = false
		var copy: Array = items.duplicate()
		for at: int in items.size():
			var one: Array = _marked(items[at], top)
			if one[0]:
				copy[at] = one[1]
				changed = true
		return [changed, copy if changed else value]
	elif value is Dictionary:
		var pairs: Dictionary = value
		var changed: bool = false
		var copy: Dictionary = pairs.duplicate()
		for key: Variant in pairs:
			var one: Array = _marked(pairs[key], top)
			if one[0]:
				copy[key] = one[1]
				changed = true
		return [changed, copy if changed else value]
	return [false, value]


static func _unmarked(value: Variant, instance: Node) -> Variant:
	if value is GdhBranchMark:
		var mark: GdhBranchMark = value
		return instance.get_node_or_null(mark.below)
	if value is Array:
		var items: Array = value
		return items.map(func(item: Variant) -> Variant: return _unmarked(item, instance))
	if value is Dictionary:
		var pairs: Dictionary = value
		var copy: Dictionary = pairs.duplicate()
		for key: Variant in pairs:
			copy[key] = _unmarked(pairs[key], instance)
		return copy
	return value


func _named_outside(
	scene: GdhSceneFile, inside: Array[Node], top: Node, answer: Dictionary
) -> void:
	var named: Array[Dictionary] = []
	for node: Node in inside:
		for property: Dictionary in node.get_property_list():
			if not GdhRead.as_int(property.get("usage", 0)) & PROPERTY_USAGE_STORAGE:
				continue
			var called: String = str(property["name"])
			if GdhHeadlessCheck.at_default(node, called):
				continue
			var record: Dictionary = {
				"nodePath": str(top.get_path_to(node)), "property": called,
			}
			var kept: Array = _outside_of(node.get(called), node, top, scene, record, named)
			if kept[0]:
				scene.asked(node, [called])
				node.set(called, kept[1])
	if not named.is_empty():
		answer["namesOutside"] = named


static func _outside_of(
	value: Variant,
	holder: Node,
	top: Node,
	scene: GdhSceneFile,
	record: Dictionary,
	named: Array[Dictionary]
) -> Array:
	if value is NodePath:
		var path: NodePath = value
		var target: Node = (
			holder.get_node_or_null(NodePath(path.get_concatenated_names()))
			if path.get_name_count() > 0
			else null
		)
		if target != null and target != top and not top.is_ancestor_of(target):
			var entry: Dictionary = record.duplicate()
			entry["path"] = str(path)
			entry["names"] = scene.path_of(target)
			named.append(entry)
		return [false, value]
	if typeof(value) == TYPE_OBJECT and is_instance_valid(value) and value is Node:
		var node: Node = value
		if node == top or top.is_ancestor_of(node):
			return [false, value]
		var entry: Dictionary = record.duplicate()
		entry["names"] = scene.path_of(node)
		entry["cleared"] = true
		named.append(entry)
		return [true, null]
	if value is Array:
		var items: Array = value
		var changed: bool = false
		var copy: Array = items.duplicate()
		for at: int in items.size():
			var one: Array = _outside_of(items[at], holder, top, scene, record, named)
			if one[0]:
				copy[at] = one[1]
				changed = true
		return [changed, copy if changed else value]
	if value is Dictionary:
		var pairs: Dictionary = value
		var changed: bool = false
		var copy: Dictionary = pairs.duplicate()
		for key: Variant in pairs:
			var one: Array = _outside_of(pairs[key], holder, top, scene, record, named)
			if one[0]:
				copy[key] = one[1]
				changed = true
		return [changed, copy if changed else value]
	return [false, value]


static func _crossing(outside: Array[Node], inside: Array[Node], top: Node) -> Array[Array]:
	var crossing: Array[Array] = []
	for from_inside: bool in [false, true]:
		var sources: Array[Node] = inside if from_inside else outside
		for source: Node in sources:
			for info: Dictionary in source.get_signal_list():
				var signal_name: String = str(info.get("name", ""))
				for conn: Dictionary in source.get_signal_connection_list(signal_name):
					var flags: int = GdhRead.as_int(conn.get("flags", 0))
					var callable: Callable = conn.get("callable", Callable())
					var target: Node = callable.get_object() as Node
					if not flags & Object.CONNECT_PERSIST or target == null:
						continue
					if (target == top or top.is_ancestor_of(target)) == from_inside:
						continue
					crossing.append(
						[
							null if from_inside else source,
							signal_name,
							callable,
							flags,
							str(top.get_path_to(source)) if from_inside else "",
							"" if from_inside else str(top.get_path_to(target)),
						]
					)
					source.disconnect(signal_name, callable)
	return crossing


func _rejoined(scene: GdhSceneFile, crossing: Array[Array], instance: Node) -> Array[Dictionary]:
	var made: Array[Array] = []
	for one: Array in crossing:
		var callable: Callable = one[2]
		var source: Node = one[0]
		if not str(one[4]).is_empty():
			source = instance.get_node_or_null(NodePath(str(one[4])))
		var target: Object = (
			instance.get_node_or_null(NodePath(str(one[5])))
			if not str(one[5]).is_empty()
			else callable.get_object()
		)
		if source == null or target == null:
			continue
		var aimed: Callable = GdhPlacing.aimed(callable, target)
		if source.connect(str(one[1]), aimed, GdhRead.as_int(one[3])) == OK:
			made.append([source, str(one[1]), aimed, target])
	var lost: Array[Dictionary] = []
	if made.is_empty():
		return lost
	var probe: PackedScene = PackedScene.new()
	if probe.pack(scene.root) != OK:
		return lost
	var state: SceneState = probe.get_state()
	var saved: Dictionary = {}
	for at: int in state.get_connection_count():
		var key: String = "%s|%s|%s|%s" % [
			str(state.get_connection_source(at)).trim_prefix("./"),
			state.get_connection_signal(at),
			str(state.get_connection_target(at)).trim_prefix("./"),
			state.get_connection_method(at),
		]
		saved[key] = true
	for one: Array in made:
		var source: Node = one[0]
		var aimed: Callable = one[2]
		var target: Node = one[3]
		var held: Dictionary = {
			"sourceNodePath": scene.path_of(source),
			"signalName": one[1],
			"targetNodePath": scene.path_of(target),
			"methodName": str(aimed.get_method()),
		}
		var key: String = "%s|%s|%s|%s" % held.values()
		if not saved.has(key):
			source.disconnect(str(one[1]), aimed)
			lost.append(held)
	return lost


static func _scripts_naming_outside(
	inside: Array[Node], top: Node, branch_path: String
) -> Array[Dictionary]:
	var found: Array[Dictionary] = []
	var seen: Dictionary = {}
	for node: Node in inside:
		var script: Script = node.get_script()
		while script is GDScript:
			var file: String = script.resource_path
			var source: String = (script as GDScript).source_code
			if source.is_empty() and FileAccess.file_exists(file):
				source = FileAccess.get_file_as_string(file)
			for named: Dictionary in GdhScriptPaths.named(source):
				var path: String = named["path"]
				if not path.begins_with("%"):
					continue
				var through: Node = node.get_node_or_null(NodePath(path.get_slice("/", 0)))
				if through == null or through == top or top.is_ancestor_of(through):
					continue
				var record: Dictionary = {
					"scenePath": branch_path,
					"nodePath": str(top.get_path_to(node)),
					"script": file,
					"line": named["line"],
					"from": path,
				}
				var key: String = "%s:%d:%s:%s" % [file, named["line"], path, record["nodePath"]]
				if not seen.has(key):
					seen[key] = true
					found.append(record)
			script = script.get_base_script()
	return found


class GdhBranchMark:
	var below: NodePath

	func _init(at: NodePath) -> void:
		below = at
