@tool
extends Node

const GdhDeclared = preload("../declared_values.gd")
const GdhSceneFileReads = preload("../scene_file_reads.gd")
const GdhGridmapTools = preload("gridmap_tools.gd")
const GdhRead = preload("../reading.gd")
const GdhGroups = preload("scene_groups.gd")
const GdhSame = preload("../same_values.gd")
const GdhSceneFile = preload("../scene_file.gd")
const GdhDiskPaths = preload("../disk_paths.gd")
const GdhEditorFiles = preload("../editor_files.gd")
const GdhTilesetTools = preload("tileset_tools.gd")
const GdhSceneValues = preload("scene_values.gd")
const GdhSceneLaying = preload("../scene_laying.gd")
const GdhSpatial = preload("scene_spatial.gd")

var _shared: GdhSceneValues = GdhSceneValues.new()


func list_scene_nodes(args: Dictionary) -> Dictionary:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var depth: int = GdhRead.as_int(args.get("depth", -1), -1)
	var include_properties: bool = GdhRead.as_bool(args.get("includeProperties", false))
	var include_defaults: bool = GdhRead.as_bool(args.get("includeDefaults", false))
	var filters: Dictionary = {
		"className": args.get("className", ""),
		"namePattern": args.get("namePattern", ""),
		"group": args.get("group", ""),
	}
	var from_editor: bool = str(args.get("from", "")) == "editor"
	var read: Dictionary = (
		_open_tree(scene_path, depth, include_properties, include_defaults, filters)
		if from_editor
		else GdhSceneFileReads.scene_tree(
			scene_path, depth, include_properties, include_defaults, filters
		)
	)
	if read.get("ok", false):
		read["readFrom"] = "editor" if from_editor else "file"
		read["unsavedInEditor"] = GdhEditorFiles.unsaved(scene_path)
	return read


func _open_tree(
	scene_path: String,
	depth: int,
	include_properties: bool,
	include_defaults: bool,
	filters: Dictionary
) -> Dictionary:
	var scene: GdhSceneFile = GdhSceneFile.new()
	var refused: Dictionary = scene.hold(scene_path)
	if not refused.is_empty():
		return refused
	var laid: Dictionary = GdhSceneLaying.laid_packed(scene.held_pack, scene_path)
	var read: Dictionary = GdhSceneFileReads.tree_of(
		laid, depth, include_properties, include_defaults, filters
	)
	var unsaved: Array[Dictionary] = []
	for node: Node in scene.root.find_children("*", "", true, false):
		if node.owner == null and _fits_live(node, filters):
			unsaved.append({ "path": scene.path_of(node), "type": node.get_class() })
	if read.get("ok", false) and not unsaved.is_empty():
		read["notSaved"] = unsaved.slice(0, GdhSceneFileReads.MATCH_LIMIT)
		if unsaved.size() > GdhSceneFileReads.MATCH_LIMIT:
			read["notSavedNotListed"] = unsaved.size() - GdhSceneFileReads.MATCH_LIMIT
	return read


func _fits_live(node: Node, filters: Dictionary) -> bool:
	var script: Script = node.get_script()
	return GdhSceneFileReads.fits(
		filters, str(node.name), node.get_class(), script, node.get_groups()
	)


func measure_nodes(args: Dictionary) -> Dictionary:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var opened: Array = _opened(scene_path, args)
	var scene: GdhSceneFile = opened[0]
	var refused: Dictionary = opened[1]
	if not refused.is_empty():
		return refused
	var ends: Array[Node] = []
	var paths: PackedStringArray = []
	for key: String in ["nodePath", "toNodePath"]:
		var asked: String = str(args.get(key, "."))
		var node: Node = GdhSceneFile.node_at(scene.root, asked)
		if not node:
			return scene.refuse(scene.not_found("Node not found: " + asked, asked))
		ends.append(node)
		var _added: bool = paths.append(scene.path_of(node))
	var measured: Dictionary = GdhSpatial.measure(ends[0], ends[1])
	if measured.is_empty():
		return scene.refuse(
			(
				"%s is %s and %s is %s: name two nodes that are both 3D, or both 2D or Control."
				% [paths[0], ends[0].get_class(), paths[1], ends[1].get_class()]
			)
		)
	var answer: Dictionary = {
		"ok": true, "readFrom": _source(args), "nodePath": paths[0], "toNodePath": paths[1],
	}
	answer.merge(measured)
	_note_unarranged(answer, ends[0])
	_note_unarranged(answer, ends[1])
	scene.close()
	_note_unsaved(answer, scene_path)
	return answer


func _opened(scene_path: String, args: Dictionary) -> Array:
	if _source(args) == "file":
		return GdhSceneValues.open_scene(scene_path, false)
	var scene: GdhSceneFile = GdhSceneFile.new()
	return [scene, scene.hold(scene_path)]


func _source(args: Dictionary) -> String:
	return "editor" if str(args.get("from", "")) == "editor" else "file"


func _note_unsaved(answer: Dictionary, scene_path: String) -> void:
	if GdhEditorFiles.editor_serves():
		answer["unsavedInEditor"] = GdhEditorFiles.unsaved(scene_path)


func _note_unarranged(answer: Dictionary, node: Node) -> void:
	if GdhSpatial.unarranged(node):
		answer["layoutNote"] = (
			"A container arranges this Control as the scene runs, which a read of the file does "
			+ "not do: from editor reads it as the editor laid it out."
		)


func _note_spatial(answer: Dictionary, node: Node, args: Dictionary) -> void:
	if GdhRead.as_bool(args.get("global", false)):
		var placed: Dictionary = GdhSpatial.placed(node)
		if placed.is_empty():
			answer["globalNote"] = "A %s has no position." % node.get_class()
		else:
			answer["global"] = placed
			_note_unarranged(answer, node)
	if GdhRead.as_bool(args.get("bounds", false)):
		var box: Dictionary = GdhSpatial.bounds(node)
		if box.is_empty():
			answer["boundsNote"] = "Nothing at or under this node has a size to measure."
		else:
			answer["bounds"] = box


func get_node_properties(args: Dictionary) -> Dictionary:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var node_path: String = str(args.get("nodePath", "."))
	var include_defaults: bool = GdhRead.as_bool(args.get("includeDefaults", false))

	var opened: Array = _opened(scene_path, args)
	var scene: GdhSceneFile = opened[0]
	var refused: Dictionary = opened[1]
	if not refused.is_empty():
		return refused

	var node: Node = GdhSceneFile.node_at(scene.root, node_path)
	if not node:
		return scene.refuse(scene.not_found("Node not found: " + node_path, node_path))

	var set_here: Dictionary = scene.set_here(node)
	var props: Dictionary = _properties_of(node, include_defaults, set_here)
	var cells: Dictionary = GdhTilesetTools.cells_of(node)
	var level: Dictionary = GdhGridmapTools.facts(node)
	var at: String = scene.path_of(node)
	var here: Array = set_here.keys()
	here.sort()
	var answer: Dictionary = { "ok": true, "nodePath": at, "properties": props, "setHere": here }
	answer["readFrom"] = _source(args)
	_note_spatial(answer, node, args)
	_note_placement(answer, node, props)
	_note_missing_bus(answer, node, props, set_here, at)
	var layers: Dictionary = _layers_of(node, props)
	if not layers.is_empty():
		answer["layers"] = layers
	answer.merge(GdhSceneFile.class_of(node))
	answer.merge(GdhGroups.read(scene, node))
	var from: String = scene.values_from(node, at)
	if not from.is_empty():
		answer["valuesFrom"] = from
	if node != scene.root and node.owner != null and not node.scene_file_path.is_empty():
		answer["instanceOf"] = node.scene_file_path
		answer["editableChildren"] = scene.root.is_editable_instance(node)
		answer["placeholder"] = node.get_scene_instance_load_placeholder()
	scene.close()
	_note_unsaved(answer, scene_path)
	answer.merge(cells)
	answer.merge(level)
	if props.is_empty() and not include_defaults:
		answer["note"] = (
			"Every property of this node is at its default, so none is listed. "
			+ "includeDefaults: true lists them all."
		)
	return answer


func _properties_of(node: Node, include_defaults: bool, set_here: Dictionary) -> Dictionary:
	var script: Script = node.get_script()
	var scripted: Dictionary = {}
	if script != null:
		for declared: Dictionary in script.get_script_property_list():
			scripted[str(declared.get("name", ""))] = true
	var props: Dictionary = {}
	_shared.values.with_defaults = include_defaults
	for p: Dictionary in node.get_property_list():
		if not (GdhRead.as_int(p.get("usage", 0)) & PROPERTY_USAGE_STORAGE):
			continue
		var property: String = str(p.get("name", ""))
		if property.is_empty():
			continue
		var value: Variant = node.get(property)
		if not include_defaults and not set_here.has(property):
			var default: Variant = (
				script.get_property_default_value(property)
				if scripted.has(property)
				else ClassDB.class_get_property_default_value(node.get_class(), property)
			)
			if GdhSame.same(value, default):
				continue
		props[property] = _shared.readable(node, value)
	_shared.values.with_defaults = false
	return props


func _note_placement(answer: Dictionary, node: Node, props: Dictionary) -> void:
	var placed: Node3D = node as Node3D
	var rebuilt: Transform3D = Transform3D()
	if placed != null:
		var turned: Basis = Basis.from_euler(placed.rotation, placed.rotation_order)
		rebuilt = Transform3D(turned * Basis.from_scale(placed.scale), placed.position)
	if placed != null and props.has("transform") and rebuilt.is_equal_approx(placed.transform):
		var step: Vector3 = Vector3.ONE * 0.00001
		answer["placement"] = {
			"position": _shared.readable(node, placed.position.snapped(step)),
			"rotation_degrees": _shared.readable(node, placed.rotation_degrees.snapped(step)),
			"scale": _shared.readable(node, placed.scale.snapped(step)),
		}


func _note_missing_bus(
	answer: Dictionary, node: Node, props: Dictionary, set_here: Dictionary, at: String
) -> void:
	var bus: String = str(set_here.get("bus", ""))
	var plays: bool = (
		node is AudioStreamPlayer or node is AudioStreamPlayer2D or node is AudioStreamPlayer3D
	)
	if plays and not bus.is_empty() and AudioServer.get_bus_index(bus) == -1:
		props["bus"] = bus
		var buses: PackedStringArray = []
		for index: int in AudioServer.bus_count:
			var _added: bool = buses.append(AudioServer.get_bus_name(index))
		answer["busNote"] = (
			(
				"%s names the bus %s, which the project's bus layout does not have, so it plays on "
				+ "%s. The buses are %s."
			)
			% [
				str(node.name) if at == "." else at,
				bus,
				AudioServer.get_bus_name(0),
				", ".join(buses),
			]
		)


static func _layers_of(node: Node, props: Dictionary) -> Dictionary:
	var layers: Dictionary = {}
	for declared: Dictionary in node.get_property_list():
		var hint: int = GdhRead.as_int(declared.get("hint", PROPERTY_HINT_NONE))
		var named: String = str(declared.get("name", ""))
		var mask: Variant = node.get(named) if props.has(named) else null
		if hint in GdhDeclared.LAYER_NAMES and mask is int:
			layers[named] = GdhDeclared.layers_in(hint, GdhRead.as_int(mask))
	return layers
