@tool
extends Node

const GdhRead = preload("../reading.gd")
const GdhGroups = preload("scene_groups.gd")
const GdhHeadlessCheck = preload("../headless_check.gd")
const GdhKin = preload("scene_kin.gd")
const GdhNavigationBake = preload("navigation_bake.gd")
const GdhPaths = preload("scene_paths.gd")
const GdhPlacing = preload("scene_placing.gd")
const GdhSame = preload("../same_values.gd")
const GdhSceneFile = preload("../scene_file.gd")
const GdhDiskPaths = preload("../disk_paths.gd")
const GdhSceneSharing = preload("scene_sharing.gd")
const GdhUnset = preload("../unset_values.gd")
const GdhSceneValues = preload("scene_values.gd")

var _shared: GdhSceneValues = GdhSceneValues.new()


func set_node_properties(args: Dictionary) -> Dictionary:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var node_path: String = str(args.get("nodePath", "."))
	var properties: Dictionary = GdhSceneValues.parse_properties_arg(args.get("properties", {}))
	var editable: Variant = args.get("editableChildren")
	var adding: Array = GdhGroups.asked(args, "addGroups")
	var removing: Array = GdhGroups.asked(args, "removeGroups")
	var placeholder: Variant = args.get("placeholder")
	var unsetting: Array[String] = GdhUnset.asked(args)
	if _sets_nothing(properties, unsetting, [editable, placeholder], [adding, removing]):
		return {
			"ok": false,
			"error":
			(
				"set takes properties, unset, editableChildren, placeholder, addGroups or "
				+ "removeGroups."
			),
		}

	var opened: Array = GdhSceneValues.open_scene(scene_path, true)
	var scene: GdhSceneFile = opened[0]
	var refused: Dictionary = opened[1]
	if not refused.is_empty():
		return refused

	var node: Node = GdhSceneFile.node_at(scene.root, node_path)
	var barred: String = _barred_set(scene, node, node_path, properties)
	if not barred.is_empty():
		return scene.refuse(barred)

	var conflict: String = _instance_modes_conflict(scene, node, editable, placeholder)
	if not conflict.is_empty():
		return scene.refuse(conflict)

	var dropped: Dictionary = {}
	var unmodal: String = _apply_instance_modes(scene, node, editable, placeholder, dropped)
	if not unmodal.is_empty():
		return scene.refuse(unmodal)

	var old_path: String = scene.path_of(node)
	var ungrouped: String = _set_and_group(scene, node, properties, [adding, removing])
	if not ungrouped.is_empty():
		return scene.refuse(ungrouped)
	var reverted: Dictionary = {}
	var followed: Array[String] = []
	var unrefused: String = _unset_on(scene, node, unsetting, properties, reverted, followed)
	if not unrefused.is_empty():
		return scene.refuse(unrefused)

	var new_path: String = scene.path_of(node)
	var answer: Dictionary = {
		"ok": true, "nodePath": new_path, "properties": _held_after(node, properties),
	}
	if not reverted.is_empty():
		answer["unset"] = reverted
	_shared.properties.note_write(answer, node)
	_note_shared(answer, scene, node, properties.keys() + unsetting)
	if not adding.is_empty() or not removing.is_empty():
		answer["groups"] = GdhGroups.read(scene, node).get("groups", [])
	var named: Array[String] = _named_properties(node, properties)
	var source: String = scene.values_from(node, old_path)
	var unsaved: Array[String] = _unsaved_names(node, named)
	var carried: GdhPaths = GdhPaths.new()
	var _rewritten: int = carried.carry(
		scene,
		{ old_path: new_path } if new_path != old_path else {},
	)
	var id: int = node.get_instance_id()
	var written: Dictionary = scene.write(
		func(saved: Node) -> String:
			var unkept: String = _shared.kept(scene, saved, node, properties.keys() + unsetting)
			if unkept.is_empty():
				unkept = GdhGroups.unkept(saved.get_node(new_path), adding, removing)
			if unkept.is_empty():
				unkept = _modes_unkept(saved, new_path, editable, placeholder)
			return unkept
	)
	if not written.is_empty():
		carried.put_back(scene_path)
		return written

	_note_instance_modes(answer, editable, placeholder, dropped)
	GdhSceneValues.note_put_back(answer, scene, id, new_path)
	GdhSceneValues.note_loads_as(answer, scene, new_path)
	_note_left_out(answer, scene.written_pack, new_path, named, unsaved, source)
	_note_followed(answer, followed, source)
	if new_path != old_path:
		answer.merge(
			GdhKin.follow(
				scene_path, old_path, new_path, carried, GdhDiskPaths.links_out_in(args)
			)
		)
	return answer


static func _sets_nothing(
	properties: Dictionary, unsetting: Array[String], modes: Array, groups: Array
) -> bool:
	var adding: Array = groups[0]
	var removing: Array = groups[1]
	return (
		properties.is_empty()
		and unsetting.is_empty()
		and modes[0] == null
		and modes[1] == null
		and adding.is_empty()
		and removing.is_empty()
	)


static func _note_followed(answer: Dictionary, followed: Array[String], source: String) -> void:
	if not followed.is_empty() and not source.is_empty():
		answer["unsetNote"] = (
			"%s now %s what %s gives this node, and a change there reaches it."
			% [", ".join(followed), "holds" if followed.size() == 1 else "hold", source]
		)


func _barred_set(
	scene: GdhSceneFile, node: Node, node_path: String, properties: Dictionary
) -> String:
	if not node:
		return scene.not_found("Node not found: " + node_path, node_path)
	if properties.has("name") and node != scene.root:
		var fixed: String = scene.fixed(node)
		if not fixed.is_empty():
			return fixed
		var unusable: String = scene.unusable_name(node.get_parent(), str(properties["name"]), node)
		if not unusable.is_empty():
			return unusable
	return scene.foreign(node)


func _instance_modes_conflict(
	scene: GdhSceneFile, node: Node, editable: Variant, placeholder: Variant
) -> String:
	var wants_placeholder: bool = placeholder != null and GdhRead.as_bool(placeholder)
	var wants_editable: bool = editable != null and GdhRead.as_bool(editable)
	if wants_placeholder and wants_editable:
		return (
			"placeholder and editableChildren cannot both be true, "
			+ "since a placeholder loads without its children."
		)
	var children_open: bool = node != scene.root and scene.root.is_editable_instance(node)
	if wants_placeholder and editable == null and children_open:
		return (
			(
				"%s has editable children, which a placeholder cannot keep. Pass "
				+ "editableChildren false with placeholder true to drop their saved values."
			)
			% scene.path_of(node)
		)
	if wants_editable and placeholder == null and node.get_scene_instance_load_placeholder():
		return (
			(
				"%s is a placeholder, which loads without its children. "
				+ "Pass placeholder false with editableChildren true."
			)
			% scene.path_of(node)
		)
	return ""


func _apply_instance_modes(
	scene: GdhSceneFile, node: Node, editable: Variant, placeholder: Variant, dropped: Dictionary
) -> String:
	if editable != null:
		var not_an_instance: String = GdhKin.set_editable(scene, node, GdhRead.as_bool(editable))
		if not not_an_instance.is_empty():
			return not_an_instance
		if not GdhRead.as_bool(editable):
			dropped.merge(scene.held_under(scene.path_of(node)))
	if placeholder != null:
		if node == scene.root or node.owner != scene.root or node.scene_file_path.is_empty():
			return (
				"placeholder is a setting of an instance this scene places, and %s is not one."
				% scene.path_of(node)
			)
		node.set_scene_instance_load_placeholder(GdhRead.as_bool(placeholder))
	return ""


func _set_and_group(
	scene: GdhSceneFile, node: Node, properties: Dictionary, groups: Array
) -> String:
	var called: String = node.name
	scene.asked(node, properties.keys())
	var refused_property: String = _shared.properties.write_all(node, properties)
	scene.asked(node, _shared.properties.moved_by_engine.keys())
	if not refused_property.is_empty():
		return GdhHeadlessCheck.setter_ran(
			node, _shared.properties.unheld, GdhSceneFile.missing_on(node, refused_property)
		)
	var adding: Array = groups[0]
	var removing: Array = groups[1]
	return GdhGroups.change(scene, node, adding, removing, called)


func _held_after(node: Node, properties: Dictionary) -> Dictionary:
	var held: Dictionary = {}
	var removed: Array[String] = _shared.properties.metadata_removed.duplicate()
	for key: Variant in properties:
		if not removed.has(str(key)):
			held[str(key)] = _shared.readable(node, _shared.properties.read_at(node, str(key)))
	return held


static func _note_shared(
	answer: Dictionary, scene: GdhSceneFile, node: Node, keys: Array
) -> void:
	var shared: Dictionary = {}
	for key: Variant in keys:
		var holders: Array[Dictionary] = GdhSceneSharing.holders(scene, node, str(key))
		if not holders.is_empty():
			shared[str(key)] = holders
	if not shared.is_empty():
		answer["sharedWith"] = shared


static func _named_properties(node: Node, properties: Dictionary) -> Array[String]:
	var declared_names: Dictionary = {}
	for declared: Dictionary in node.get_property_list():
		declared_names[str(declared.get("name", ""))] = true
	var named: Array[String] = []
	for key: Variant in properties:
		var property: String = str(key).get_slice(":", 0)
		if property != "name" and declared_names.has(property) and not named.has(property):
			named.append(property)
	return named


static func _unsaved_names(node: Node, named: Array[String]) -> Array[String]:
	var unsaved: Array[String] = []
	for declared: Dictionary in node.get_property_list():
		var declared_name: String = str(declared.get("name", ""))
		if (
			named.has(declared_name)
			and not GdhRead.as_int(declared.get("usage", 0)) & PROPERTY_USAGE_STORAGE
		):
			unsaved.append(declared_name)
	return unsaved


static func _modes_unkept(
	saved: Node, new_path: String, editable: Variant, placeholder: Variant
) -> String:
	if editable != null:
		if saved.is_editable_instance(saved.get_node(new_path)) != GdhRead.as_bool(editable):
			return "%s would load with editableChildren %s." % [
				new_path,
				not GdhRead.as_bool(editable),
			]
	if placeholder != null:
		return GdhPlacing.placeholder_unkept(saved, new_path, GdhRead.as_bool(placeholder))
	return ""


static func _note_instance_modes(
	answer: Dictionary, editable: Variant, placeholder: Variant, dropped: Dictionary
) -> void:
	if editable != null:
		answer["editableChildren"] = GdhRead.as_bool(editable)
	if placeholder != null:
		answer["placeholder"] = GdhRead.as_bool(placeholder)
	if not dropped.is_empty():
		answer["droppedValues"] = dropped["values"]
		answer["droppedNodes"] = dropped["nodes"]


func _unset_on(
	scene: GdhSceneFile,
	node: Node,
	paths: Array[String],
	given: Dictionary,
	reverted: Dictionary,
	followed: Array[String],
) -> String:
	var at: String = scene.filed_path(node)
	var places: Array[Array] = []
	for path: String in paths:
		var place: Array = GdhUnset.place_of(node, path, given)
		if place[0] == null:
			return str(place[1])
		var leaf: String = place[1]
		if place[0] == node:
			var here: Dictionary = scene.set_here(node)
			# Godot before 4.8 writes every library in one "libraries" line.
			if here.has(leaf) or (leaf.begins_with("libraries/") and here.has("libraries")):
				places.append([node, leaf, scene.unset_value(node, leaf)])
				followed.append(path)
				continue
			var source: String = scene.values_from(node, at)
			var elsewhere: Variant = scene.unset_value(node, leaf)
			if (
				not source.is_empty()
				and not GdhSame.same(elsewhere, GdhHeadlessCheck.default_of(node, leaf))
			):
				return (
					(
						"%s holds no line for %s on %s: its value comes from %s, so it is unset "
						+ "there, with scene_node set on that scene."
					)
					% [scene.path, path, at, source]
				)
			return GdhUnset.not_stored(path, leaf, scene.path, here.keys())
		var resource: Resource = place[0]
		if not GdhUnset.resource_stores(scene.path, resource, null, leaf):
			var lines: Array = GdhUnset.resource_lines(scene.path, resource, null)
			return GdhUnset.not_stored(path, leaf, scene.path, lines)
		places.append([resource, leaf, GdhUnset.resource_default(resource, leaf)])
	scene.asked(node, paths)
	for place: Array in places:
		var held_by: Object = place[0]
		GdhUnset.take_back(held_by, str(place[1]), place[2])
	for path: String in paths:
		reverted[path] = _shared.readable(node, _shared.properties.read_at(node, path))
	return ""


static func _note_left_out(
	answer: Dictionary,
	pack: PackedScene,
	at: String,
	named: Array[String],
	unsaved: Array[String],
	source: String
) -> void:
	var stored: Dictionary = {}
	var state: SceneState = pack.get_state()
	for index: int in state.get_node_count():
		if str(state.get_node_path(index)).trim_prefix("./") == at:
			for property: int in state.get_node_property_count(index):
				stored[str(state.get_node_property_name(index, property))] = true
	var also: Dictionary = answer.get("alsoChanged", {})
	var held_with_it: bool = also.keys().any(func(other: Variant) -> bool: return stored.has(other))
	var left: Array[String] = []
	for asked: String in named:
		if not stored.has(asked) and not (held_with_it and unsaved.has(asked)):
			left.append(asked)
	if left.is_empty():
		return
	answer["notStored"] = left
	var names: String = ", ".join(left)
	var verb: String = "holds" if left.size() == 1 else "hold"
	var pronoun: String = "it" if left.size() == 1 else "them"
	if source.is_empty():
		answer["notStoredNote"] = (
			"%s now %s the default, so the file does not store %s." % [names, verb, pronoun]
		)
	else:
		answer["notStoredNote"] = (
			(
				"%s now %s what %s gives this node, so the file does not store %s, and a change "
				+ "there reaches this node."
			)
			% [names, verb, source, pronoun]
		)


func bake_navigation(args: Dictionary) -> Dictionary:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var node_path: String = str(args.get("nodePath", "."))
	var opened: Array = GdhSceneValues.open_scene(scene_path, true)
	var scene: GdhSceneFile = opened[0]
	var refused: Dictionary = opened[1]
	if not refused.is_empty():
		return refused
	var node: Node = GdhSceneFile.node_at(scene.root, node_path)
	if not node:
		return scene.refuse(scene.not_found("Node not found: " + node_path, node_path))
	var foreign: String = scene.foreign(node)
	if not foreign.is_empty():
		return scene.refuse(foreign)
	return GdhNavigationBake.bake(scene, node, GdhDiskPaths.links_out_in(args))
