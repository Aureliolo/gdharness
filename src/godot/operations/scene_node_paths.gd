extends RefCounted

const GdhFileWalk = preload("file_walk.gd")
const GdhSceneLaying = preload("scene_laying.gd")


func lost() -> Array[Dictionary]:
	var found: Array[Dictionary] = []
	var files: GdhFileWalk = GdhFileWalk.new()
	for scene: String in files.find_files_with_extensions("res://", ["tscn", "scn"]):
		# A load prints engine errors, which fail the operation. Validation reports the faults
		# itself.
		var printed: bool = Engine.print_error_messages
		Engine.print_error_messages = false
		var laid: Dictionary = GdhSceneLaying.laid(scene)
		Engine.print_error_messages = printed
		if not laid.get("ok", false):
			continue
		var unread: Dictionary = laid["unread"]
		if unread.is_empty():
			var nodes: Dictionary = laid["nodes"]
			_note_lost(scene, nodes, found)
	return found


static func lost_line(entry: Dictionary) -> String:
	return (
		'%s node %s holds NodePath("%s") in %s, and the scene has no node there.'
		% [entry["scene"], entry["node"], entry["path"], entry["property"]]
	)


static func _note_lost(scene: String, nodes: Dictionary, into: Array[Dictionary]) -> void:
	var unique: Dictionary = _unique_names(nodes)
	for node: String in nodes:
		var entry: Dictionary = nodes[node]
		var properties: Dictionary = entry["properties"]
		var set_here: Array = entry.get("setHere", [])
		for property: String in set_here:
			for stored: NodePath in _paths_in(properties[property]):
				if not _reaches(nodes, unique, node, stored):
					var lost_one: Dictionary = {
						"scene": scene, "node": node, "property": property, "path": str(stored),
					}
					into.append(lost_one)


static func _unique_names(nodes: Dictionary) -> Dictionary:
	var named: Dictionary = {}
	for node: String in nodes:
		var entry: Dictionary = nodes[node]
		var properties: Dictionary = entry["properties"]
		if properties.get("unique_name_in_owner", false):
			var key: String = "%" + str(entry["name"])
			var owners: Array = named.get_or_add(key, [])
			owners.append(node)
	return named


static func _paths_in(value: Variant) -> Array[NodePath]:
	var held: Array[NodePath] = []
	var listed: Array = [value]
	if value is Array:
		listed = value
	for one: Variant in listed:
		if one is NodePath:
			var stored: NodePath = one
			if not stored.is_empty() and not stored.is_absolute():
				held.append(stored)
	return held


static func _reaches(
	nodes: Dictionary, unique: Dictionary, from: String, stored: NodePath, at: int = 0
) -> bool:
	if at >= stored.get_name_count():
		return true
	var name: String = stored.get_name(at)
	if name.begins_with("%"):
		var owners: Array = unique.get(name, [])
		return owners.any(
			func(node: String) -> bool: return _reaches(nodes, unique, node, stored, at + 1)
		)
	if name == ".":
		return _reaches(nodes, unique, from, stored, at + 1)
	# Above the root is whatever the scene is put into.
	if name == "..":
		if from == ".":
			return true
		var above: String = from.get_base_dir() if from.contains("/") else "."
		return _reaches(nodes, unique, above, stored, at + 1)
	var child: String = GdhSceneLaying.joined(from, name)
	if nodes.has(child):
		return _reaches(nodes, unique, child, stored, at + 1)
	var holder: Dictionary = nodes[from]
	return holder.get("placeholder", false)
