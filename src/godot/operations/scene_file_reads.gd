extends RefCounted

const GdhRead = preload("reading.gd")
const GdhSame = preload("same_values.gd")
const GdhSerialisation = preload("serialisation.gd")
const GdhSceneLaying = preload("scene_laying.gd")
const MATCH_LIMIT: int = 100
const NEEDS_EDITOR: String = (
	"from editor reads what an open editor holds, and no editor serves this project: open it in "
	+ "Godot with the gdharness plugin enabled, or leave from out to read the saved file."
)


static func scene_tree(
	scene_path: String,
	depth: int,
	include_properties: bool,
	include_defaults: bool,
	filters: Dictionary = {}
) -> Dictionary:
	return tree_of(
		GdhSceneLaying.laid(scene_path), depth, include_properties, include_defaults, filters
	)


static func tree_of(
	laid: Dictionary,
	depth: int,
	include_properties: bool,
	include_defaults: bool,
	filters: Dictionary
) -> Dictionary:
	if not laid.get("ok", false):
		return laid
	var nodes: Dictionary = laid["nodes"]
	var answer: Dictionary = { "ok": true }
	if filtering(filters):
		var found: Array[String] = []
		_find(nodes, ".", filters, depth, found)
		var matches: Array[Dictionary] = []
		for path: String in found.slice(0, MATCH_LIMIT):
			var entry: Dictionary = _entry(
				nodes, path, include_properties, include_defaults, 0, 0
			)
			var _erased: bool = entry.erase("children")
			var _also_erased: bool = entry.erase("childrenNotListed")
			matches.append(entry)
		answer["matches"] = matches
		answer["matchCount"] = found.size()
		if found.size() > MATCH_LIMIT:
			answer["matchesNotListed"] = found.size() - MATCH_LIMIT
	else:
		answer["tree"] = _entry(nodes, ".", include_properties, include_defaults, depth, 0)
	var unread: Dictionary = laid["unread"]
	if not unread.is_empty():
		answer["notRead"] = unread
	return answer


static func filtering(filters: Dictionary) -> bool:
	return filters.values().any(func(value: Variant) -> bool: return not str(value).is_empty())


static func fits(
	filters: Dictionary, name: String, type: String, script: Script, groups: Array
) -> bool:
	var pattern: String = str(filters.get("namePattern", ""))
	var group: String = str(filters.get("group", ""))
	var kind: String = str(filters.get("className", ""))
	if not pattern.is_empty() and not name.match(pattern):
		return false
	if not group.is_empty() and not groups.has(group):
		return false
	if kind.is_empty() or ClassDB.class_exists(type) and ClassDB.is_parent_class(type, kind):
		return true
	var at: Script = script
	while at != null:
		if str(at.get_global_name()) == kind:
			return true
		at = at.get_base_script()
	return false


static func _find(
	nodes: Dictionary, path: String, filters: Dictionary, depth: int, found: Array[String]
) -> void:
	var node: Dictionary = nodes[path]
	var held: Dictionary = node["properties"]
	var groups: Array[String] = node["groups"]
	var attached: Variant = held.get("script")
	var script: Script = attached if attached is Script else null
	if fits(filters, str(node["name"]), str(node["type"]), script, groups):
		found.append(path)
	if depth == 0:
		return
	var below: Array[String] = node["children"]
	for child: String in below:
		_find(nodes, child, filters, depth - 1, found)


static func scene_node(scene_path: String, node_path: String) -> Dictionary:
	var laid: Dictionary = GdhSceneLaying.laid(scene_path)
	if not laid.get("ok", false):
		return laid
	var nodes: Dictionary = laid["nodes"]
	return node_in(nodes, node_path)


static func node_in(nodes: Dictionary, node_path: String) -> Dictionary:
	var path: String = GdhSceneLaying.joined(".", "/".join(_parts_of(nodes, node_path)))
	if not nodes.has(path):
		return {}
	var found: Dictionary = nodes[path]
	return {
		"ok": true, "path": path, "name": found["name"], "type": found["type"],
		"properties": found["properties"],
	}


static func scene_node_of_kind(scene_path: String, node_path: String, kind: String) -> Dictionary:
	var laid: Dictionary = GdhSceneLaying.laid(scene_path)
	if not laid.get("ok", false):
		return laid
	var nodes: Dictionary = laid["nodes"]
	var parts: PackedStringArray = _parts_of(nodes, node_path)
	var path: String = GdhSceneLaying.joined(".", "/".join(parts))
	var said: String = "%s not found at: %s" % [kind, node_path]
	var found: String = ""
	if nodes.has(path):
		found = str(nodes[path]["type"])
		if ClassDB.class_exists(found) and ClassDB.is_parent_class(found, kind):
			return {
				"ok": true,
				"name": nodes[path]["name"],
				"type": found,
				"properties": nodes[path]["properties"],
			}
	else:
		var hinted: String = said
		if not nodes.has(GdhSceneLaying.joined(".", node_path.get_slice("/", 0))):
			hinted = GdhRead.from_the_root(said, node_path, str(nodes["."]["name"]))
		said = hinted if hinted != said else _missing_in(nodes, said, parts)
	var held: PackedStringArray = []
	for at: Variant in nodes:
		var type: String = str(nodes[at]["type"])
		if ClassDB.class_exists(type) and ClassDB.is_parent_class(type, kind):
			var _held: bool = held.append(str(at))
	return { "ok": false, "error": GdhRead.not_of_kind(said, node_path, found, kind, held) }


static func _parts_of(nodes: Dictionary, node_path: String) -> PackedStringArray:
	var parts: PackedStringArray = node_path.split("/", false)
	if node_path.begins_with("/") and parts.size() > 1 and parts[0] == "root":
		if parts[1] == str(nodes["."]["name"]):
			parts = parts.slice(2)
	var walked: PackedStringArray = []
	for part: String in parts:
		if part == ".":
			continue
		if part == ".." and not walked.is_empty() and walked[-1] != "..":
			walked.remove_at(walked.size() - 1)
		elif part.begins_with("%") and not _unique_in(nodes, part.trim_prefix("%")).is_empty():
			walked = _unique_in(nodes, part.trim_prefix("%")).split("/")
		else:
			var _added: bool = walked.append(part)
	return walked


static func _unique_in(nodes: Dictionary, name: String) -> String:
	for path: String in nodes:
		var entry: Dictionary = nodes[path]
		if path == "." or str(entry["name"]) != name:
			continue
		var held: Dictionary = entry["properties"]
		var above: String = "." if not path.contains("/") else path.get_base_dir()
		if held.get(
			"unique_name_in_owner",
			false,
		) == true and GdhSceneLaying.owner_of(nodes, above, ".") == ".":
			return path
	return ""


static func _missing_in(nodes: Dictionary, said: String, parts: PackedStringArray) -> String:
	var at: String = "."
	var reached: PackedStringArray = []
	for part: String in parts:
		var below: String = GdhSceneLaying.joined(at, part)
		if not nodes.has(below):
			break
		at = below
		var _walked: bool = reached.append(part)
	if reached.size() >= parts.size():
		return said
	var names: PackedStringArray = []
	var children: Array[String] = nodes[at]["children"]
	for child: String in children:
		var _named: bool = names.append(str(nodes[child]["name"]))
	return GdhRead.missing_below(
		said, str(nodes["."]["name"]), reached, parts[reached.size()], names
	)


static func _entry(
	nodes: Dictionary,
	path: String,
	include_properties: bool,
	include_defaults: bool,
	depth: int,
	current_depth: int
) -> Dictionary:
	var node: Dictionary = nodes[path]
	var children: Array[Dictionary] = []
	var data: Dictionary = {
		"name": node["name"], "type": node["type"], "path": path, "children": children,
	}
	var given_values: Dictionary = node["properties"]
	var attached: Variant = given_values.get("script")
	if attached is Script:
		var script: Script = attached
		if not str(script.get_global_name()).is_empty():
			data["scriptClass"] = str(script.get_global_name())
	_add_scene_links(data, node, path)
	var groups: Array[String] = node["groups"]
	if not groups.is_empty():
		var sorted: Array[String] = groups.duplicate()
		sorted.sort()
		data["groups"] = sorted
	if include_properties:
		_add_stored_properties(data, node, path, include_defaults)
	var below: Array[String] = node["children"]
	if depth >= 0 and current_depth >= depth:
		if not below.is_empty():
			data["childrenNotListed"] = below.size()
		return data
	for child: String in below:
		children.append(
			_entry(nodes, child, include_properties, include_defaults, depth, current_depth + 1)
		)
	return data


static func _add_scene_links(data: Dictionary, node: Dictionary, path: String) -> void:
	if path != "." and node.has("instanceOf"):
		data["instanceOf"] = node["instanceOf"]
		if node.has("editableChildren"):
			data["editableChildren"] = node["editableChildren"]
		if node.has("placeholder"):
			data["placeholder"] = true
	if node.has("inherits"):
		data["inherits"] = node["inherits"]
	elif node.has("inheritedFrom"):
		data["inheritedFrom"] = node["inheritedFrom"]


static func _add_stored_properties(
	data: Dictionary, node: Dictionary, path: String, include_defaults: bool
) -> void:
	var given: Dictionary = node["properties"]
	var stored: Dictionary = _stored(str(node["type"]), given, include_defaults)
	data["properties"] = stored["properties"]
	if stored["left_out"] > 0:
		data["defaultsLeftOut"] = stored["left_out"]
	var cells: int = _cell_count(str(node["type"]), given)
	if cells >= 0:
		data["cellCount"] = cells
		data["cellsListedBy"] = (
			"scene_node get with nodePath %s, which lists them as set_tilemap_cells takes them"
			% path
		)
	if not node.get("madeHere", false):
		var kept: Array = node.get("setHere", [])
		var set_here: Array = kept.duplicate()
		set_here.sort()
		data["setHere"] = set_here


static func _cell_count(type: String, given: Dictionary) -> int:
	if not ClassDB.class_exists(type) or not ClassDB.can_instantiate(type):
		return -1
	var single: bool = ClassDB.is_parent_class(type, "TileMapLayer")
	if not single and not ClassDB.is_parent_class(type, "TileMap"):
		return -1
	var painted: bool = false
	for property: Variant in given:
		var named: String = str(property)
		if (
			named == "tile_map_data"
			or (named.begins_with("layer_") and named.ends_with("/tile_data"))
		):
			painted = true
	if not painted:
		return -1
	var bare: Node = ClassDB.instantiate(type)
	for property: Variant in given:
		if property != "script":
			bare.set(str(property), given[property])
	var count: int = 0
	if single:
		count = (bare as TileMapLayer).get_used_cells().size()
	else:
		var layered: TileMap = bare as TileMap
		for layer: int in layered.get_layers_count():
			count += layered.get_used_cells(layer).size()
	bare.free()
	return count


static func _stored(type: String, given: Dictionary, include_defaults: bool) -> Dictionary:
	var attached: Variant = given.get("script")
	var script: Script = attached if attached is Script else null
	var scripted: Dictionary = {}
	if script != null:
		for declared: Dictionary in script.get_script_property_list():
			var property: String = str(declared.get("name", ""))
			if (
				not property.is_empty()
				and GdhRead.as_int(declared.get("usage", 0)) & PROPERTY_USAGE_STORAGE
			):
				scripted[property] = script.get_property_default_value(property)
	var values: Dictionary = {}
	var defaults: Dictionary = {}
	if ClassDB.class_exists(type) and ClassDB.can_instantiate(type):
		var bare: Object = ClassDB.instantiate(type)
		var plain: Object = ClassDB.instantiate(type)
		for property: Variant in given:
			if property != "script" and not scripted.has(property):
				bare.set(str(property), given[property])
		for declared: Dictionary in bare.get_property_list():
			var property: String = str(declared.get("name", ""))
			if (
				not property.is_empty()
				and GdhRead.as_int(declared.get("usage", 0)) & PROPERTY_USAGE_STORAGE
			):
				values[property] = bare.get(property)
				defaults[property] = plain.get(property)
		for made: Object in [bare, plain]:
			if made is Node:
				made.free()
	for property: String in scripted:
		values[property] = scripted[property]
		defaults[property] = scripted[property]
	values.merge(given, true)
	var serialiser: GdhSerialisation = GdhSerialisation.new()
	serialiser.with_defaults = include_defaults
	var answered: Dictionary = {}
	var left_out: int = 0
	for property: Variant in values:
		var as_default: bool = (
			not given.has(property)
			and defaults.has(property)
			and GdhSame.same(values[property], defaults[property])
		)
		if as_default and not include_defaults:
			left_out += 1
			continue
		answered[property] = serialiser.serialize_value(values[property])
	return { "properties": answered, "left_out": left_out }
