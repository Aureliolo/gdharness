@tool
extends RefCounted

const GdhRead = preload("../reading.gd")
const GdhHeadlessCheck = preload("../headless_check.gd")
const GdhPropertyValues = preload("../property_values.gd")
const GdhSceneFile = preload("../scene_file.gd")
const GdhDiskPaths = preload("../disk_paths.gd")
const GdhSerialisation = preload("../serialisation.gd")

var values: GdhSerialisation = GdhSerialisation.new()
var properties: GdhPropertyValues = GdhPropertyValues.new()


static func open_scene(scene_path: String, for_writing: bool) -> Array:
	if GdhSceneFile.batched != null:
		return [GdhSceneFile.batched, {}]
	var scene: GdhSceneFile = GdhSceneFile.new()
	return [scene, scene.open(scene_path, for_writing)]


func kept(scene: GdhSceneFile, saved: Node, node: Node, names: Array) -> String:
	var at: String = scene.path_of(node)
	var copy: Node = saved.get_node_or_null(at)
	if copy == null:
		return "%s is not in the scene as it would be saved." % at
	for key: Variant in names:
		var property: String = str(key)
		var loaded: Variant = properties.read_at(copy, property)
		var given: Variant = properties.read_at(node, property)
		if not scene.kept(saved, loaded, given) and not _same_turn(copy, node, property):
			if scene.stores(at, property, given):
				var on: Dictionary = scene.loads_as.get_or_add(at, {})
				if GdhHeadlessCheck.untooled(copy.get_script()):
					scene.loads_untooled[at] = true
				on[property] = values.serialize_value(loaded)
				continue
			return (
				(
					"%s.%s would load from the file as %s: the scene does not keep it, because the "
					+ "property is not one a scene stores or the node belongs to another scene."
				)
				% [at, property, JSON.stringify(values.serialize_value(loaded), "", false)]
			)
	return ""


func _same_turn(copy: Node, node: Node, property: String) -> bool:
	if not (copy is Node3D and node is Node3D):
		return false
	if property.get_slice(":", 0) not in ["rotation", "rotation_degrees"]:
		return false
	var loaded: Node3D = copy
	var given: Node3D = node
	return loaded.basis.is_equal_approx(given.basis)


func readable(node: Node, value: Variant) -> Variant:
	if value is Node and node != null:
		var target: Node = value
		return values.serialize_value(node.get_path_to(target))
	if value is Array:
		var items: Array = value
		var typed: bool = items.is_typed()
		return items.map(
			func(item: Variant) -> Variant:
				return (
					readable(node, item)
					if item is Node or item is Array
					else values.serialize_member(item, typed)
				)
		)
	return values.serialize_value(value)


static func parse_properties_arg(raw_properties: Variant) -> Dictionary:
	if typeof(raw_properties) == TYPE_DICTIONARY:
		return raw_properties
	if typeof(raw_properties) == TYPE_STRING:
		var text: String = str(raw_properties)
		if text.strip_edges().is_empty():
			return {}
		var parsed: Variant = GdhRead.json_or_null(text)
		if typeof(parsed) == TYPE_DICTIONARY:
			return parsed
	return {}


static func new_scene_path(args: Dictionary, argument: String = "scenePath") -> String:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get(argument, "")))
	if scene_path == "res://":
		return ""
	return scene_path if scene_path.ends_with(".tscn") else scene_path + ".tscn"


static func note_loads_as(answer: Dictionary, scene: GdhSceneFile, at: String) -> void:
	var on: Dictionary = scene.loads_as.get(at, {})
	if on.is_empty():
		return
	answer["loadsAs"] = on
	var names: Array = on.keys()
	var pronoun: String = "it" if names.size() == 1 else "them"
	if scene.loads_untooled.has(at):
		answer["loadsAsNote"] = (
			(
				"The file holds %s as given, which the editor shows. %s's script is not a tool, so "
				+ "in the game it runs as the scene loads and changes %s to what loadsAs gives."
			)
			% [", ".join(names), at, pronoun]
		)
	else:
		answer["loadsAsNote"] = (
			(
				"The file holds %s as given. %s's script runs as the scene loads, in the editor "
				+ "and in the game, and changes %s to what loadsAs gives."
			)
			% [", ".join(names), at, pronoun]
		)


static func note_put_back(answer: Dictionary, scene: GdhSceneFile, id: int, at: String) -> void:
	var restored: Dictionary = scene.restored_by_write.get(id, {})
	GdhHeadlessCheck.move_script_set(answer, restored.keys(), at)
