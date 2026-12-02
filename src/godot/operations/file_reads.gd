extends RefCounted
## Scenes and resources read from their files, so a read answers the same in the editor or headless.
## A scene is read off its SceneState, not instantiated: outside the editor that runs every script's
## member initialisers and _init. Loading the file still runs static initialisers.

const GdhRead = preload("reading.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhSame = preload("same_values.gd")
const GdhSerialisation = preload("serialisation.gd")
const GdhShapes = preload("value_shapes.gd")
const EXT_RESOURCE: String = "^\\[ext_resource [^\\]]*\\]"
const NODE_HEADING: String = "^\\[node [^\\]]*\\]"
const INSTANCE: String = 'instance=ExtResource\\(\\s*"([^"]+)"\\s*\\)'

## Built at first use, as the editor plugin calls this before static initialisers have run.
static var _unique_id_pattern: RegEx = null


## Defaults the file leaves alone are counted as defaultsLeftOut unless [param include_defaults] is
## set. [param depth] -1 reads every level.
static func scene_tree(
	scene_path: String, depth: int, include_properties: bool, include_defaults: bool
) -> Dictionary:
	var laid: Dictionary = _laid(scene_path)
	if not laid.get("ok", false):
		return laid
	var nodes: Dictionary = laid["nodes"]
	var answer: Dictionary = {
		"ok": true,
		"tree": _entry(nodes, ".", include_properties, include_defaults, depth, 0),
	}
	var unread: Dictionary = laid["unread"]
	if not unread.is_empty():
		answer["notRead"] = unread
	return answer


## {} when the scene has no node there, and a refusal when the file does not read as a scene.
static func scene_node(scene_path: String, node_path: String) -> Dictionary:
	var laid: Dictionary = _laid(scene_path)
	if not laid.get("ok", false):
		return laid
	var nodes: Dictionary = laid["nodes"]
	var path: String = _joined(".", "/".join(_parts_of(nodes, node_path)))
	if not nodes.has(path):
		return {}
	var found: Dictionary = nodes[path]
	return {
		"ok": true, "name": found["name"], "type": found["type"], "properties": found["properties"],
	}


## Otherwise a refusal says what the scene has there and where nodes of that kind are. The file is
## read
## once, as every load prints the engine's warnings again.
static func scene_node_of_kind(scene_path: String, node_path: String, kind: String) -> Dictionary:
	var laid: Dictionary = _laid(scene_path)
	if not laid.get("ok", false):
		return laid
	var nodes: Dictionary = laid["nodes"]
	var parts: PackedStringArray = _parts_of(nodes, node_path)
	var path: String = _joined(".", "/".join(parts))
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
		if not nodes.has(_joined(".", node_path.get_slice("/", 0))):
			hinted = GdhRead.from_the_root(said, node_path, str(nodes["."]["name"]))
		said = hinted if hinted != said else _missing_in(nodes, said, parts)
	var held: PackedStringArray = []
	for at: Variant in nodes:
		var type: String = str(nodes[at]["type"])
		if ClassDB.class_exists(type) and ClassDB.is_parent_class(type, kind):
			var _held: bool = held.append(str(at))
	return { "ok": false, "error": GdhRead.not_of_kind(said, node_path, found, kind, held) }


## Read as the engine's get_node does: doubled or trailing slashes and "." mean nothing, ".." steps
## back, "%Name" is a unique name, "/root/" plus the root's name starts at the root.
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


## A node under an instance belongs to that instance's file, whose unique names are its own.
static func _unique_in(nodes: Dictionary, name: String) -> String:
	for path: String in nodes:
		var entry: Dictionary = nodes[path]
		if path == "." or str(entry["name"]) != name:
			continue
		var held: Dictionary = entry["properties"]
		var above: String = "." if not path.contains("/") else path.get_base_dir()
		if held.get("unique_name_in_owner", false) == true and _owner_of(nodes, above, ".") == ".":
			return path
	return ""


static func _missing_in(nodes: Dictionary, said: String, parts: PackedStringArray) -> String:
	var at: String = "."
	var reached: PackedStringArray = []
	for part: String in parts:
		var below: String = _joined(at, part)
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


static func _laid(scene_path: String) -> Dictionary:
	if not FileAccess.file_exists(scene_path):
		var said: String = "Scene not found: " + scene_path
		return { "ok": false, "error": GdhFileWalk.new().with_nearest_files(said, scene_path) }
	# Loaded without a type, so a resource handed in by mistake can be named in the refusal instead
	# of printing a loader error.
	var loaded: Resource = ResourceLoader.load(scene_path, "", ResourceLoader.CACHE_MODE_IGNORE)
	if loaded == null:
		return { "ok": false, "error": "Failed to load %s as a scene" % scene_path }
	if not loaded is PackedScene:
		var sort: String = GdhRead.with_article(loaded.get_class())
		return {
			"ok": false,
			"error":
			"%s is %s, not a scene: resource_edit read reads its properties." % [scene_path, sort],
		}
	var packed: PackedScene = loaded
	var nodes: Dictionary = {}
	var refused: String = _lay(packed.get_state(), ".", nodes, [scene_path], packed)
	if not refused.is_empty():
		return { "ok": false, "error": refused }
	if not nodes.has("."):
		return { "ok": false, "error": "%s holds no nodes" % scene_path }
	var base: SceneState = packed.get_state().get_base_scene_state()
	if base != null:
		nodes["."]["inherits"] = base.get_path()
	return { "ok": true, "nodes": nodes, "unread": _unread(scene_path, packed.get_state()) }


## Measured on 4.7.2: the engine stops reading at a node instancing a scene it cannot load and drops
## every node
## after it. A missing texture or script does not stop it.
static func _unread(scene_path: String, state: SceneState) -> Dictionary:
	if not scene_path.ends_with(".tscn"):
		return {}
	var read: Dictionary = {}
	for index: int in state.get_node_count():
		read[str(state.get_node_path(index))] = index
	var resources: Dictionary = {}
	var resource_line: RegEx = RegEx.create_from_string(EXT_RESOURCE)
	var node_line: RegEx = RegEx.create_from_string(NODE_HEADING)
	var unread: PackedStringArray = []
	var stopped_at: String = ""
	var stopped_by: String = ""
	for line: String in FileAccess.get_file_as_string(scene_path).split("\n"):
		var external: RegExMatch = resource_line.search(line)
		if external != null:
			resources[_attribute(external.get_string(0), "id")] = _attribute(
				external.get_string(0), "path"
			)
			continue
		var heading: RegExMatch = node_line.search(line)
		if heading == null:
			continue
		var said: String = heading.get_string(0)
		var name: String = _attribute(said, "name")
		var parent: String = _attribute(said, "parent")
		var path: String = (
			"."
			if not said.contains(' parent="')
			else "./" + (name if parent == "." else "%s/%s" % [parent, name])
		)
		var instanced: RegExMatch = RegEx.create_from_string(INSTANCE).search(said)
		var index: int = GdhRead.as_int(read.get(path, -1), -1)
		var unmade: bool = (
			index >= 0
			and instanced != null
			and state.get_node_instance(index) == null
			and not state.is_node_instance_placeholder(index)
		)
		if index >= 0 and not unmade:
			continue
		if unmade and stopped_at.is_empty():
			stopped_at = _joined(".", path)
			stopped_by = str(resources.get(instanced.get_string(1), ""))
		var _listed: bool = unread.append(_joined(".", path))
	if unread.is_empty():
		return {}
	var note: String = (
		"The engine does not read these nodes of the file, so a game loads the scene without them."
	)
	if not stopped_at.is_empty():
		note = (
			(
				"The engine stops reading %s at %s, which instances %s, a scene it could not load,"
				+ " so a game loads the scene without these nodes. The tree is the scene as the"
				+ " engine reads it."
			)
			% [scene_path, stopped_at, stopped_by]
		)
	return { "nodes": unread, "note": note }


static func _attribute(heading: String, attribute: String) -> String:
	var found: RegExMatch = RegEx.create_from_string('\\b%s="([^"]*)"' % attribute).search(heading)
	return "" if found == null else found.get_string(1)


## [param within] is the files being laid, outermost first, so a scene instancing one of them is
## refused.
## The engine refuses to load such a scene, so only a state built another way reaches it.
static func _lay(
	state: SceneState, prefix: String, nodes: Dictionary, within: Array, loaded: PackedScene = null
) -> String:
	var base: SceneState = state.get_base_scene_state()
	if base != null and not nodes.has(prefix):
		var refused: String = _lay(base, prefix, nodes, within)
		if not refused.is_empty():
			return refused
	var laying: GdhLaying = GdhLaying.new()
	laying.state = state
	laying.prefix = prefix
	laying.nodes = nodes
	laying.within = within
	laying.loaded = loaded
	laying.ids = _unique_ids(state.get_path(), state.get_node_count())
	for index: int in state.get_node_count():
		var refused: String = _lay_node(laying, index)
		if not refused.is_empty():
			return refused
	# Only the scene being read and the scenes it inherits share its root owner. A file instanced
	# below has its own.
	if prefix == ".":
		for editable: String in _editable_in(state.get_path(), loaded):
			var at: String = _joined(prefix, editable)
			var marked: Dictionary = nodes.get(at, {})
			if marked.has("editableChildren"):
				marked["editableChildren"] = true
	return ""


static func _lay_node(laying: GdhLaying, index: int) -> String:
	var state: SceneState = laying.state
	var nodes: Dictionary = laying.nodes
	var prefix: String = laying.prefix
	var path: String = _joined(prefix, str(state.get_node_path(index)))
	var found: String = _recovered_path(laying, index, path)
	var recovered: bool = not found.is_empty()
	if recovered:
		path = found
	var fresh: bool = not nodes.has(path)
	if fresh:
		if _vanished(state, index):
			return ""
		var refused: String = _make_node(laying, index, path)
		if not refused.is_empty():
			return refused
	# The state's name wins even for an entry laid already, as an inherited scene names its own
	# root.
	if not recovered:
		nodes[path]["name"] = str(state.get_node_name(index))
	if fresh:
		if path != prefix:
			_place(
				nodes,
				_joined(prefix, str(state.get_node_path(index, true))),
				path,
				state.get_node_index(index)
			)
	_add_groups_and_properties(laying, index, path)
	return ""


static func _recovered_path(laying: GdhLaying, index: int, path: String) -> String:
	var nodes: Dictionary = laying.nodes
	if nodes.has(path) or index == 0 or laying.ids[index] < 0:
		return ""
	if not _overrides(laying.state, index):
		return ""
	# The engine finds a moved or renamed node in its scene by unique_id, and keeps the new name.
	var parent: String = _joined(laying.prefix, str(laying.state.get_node_path(index, true)))
	return _by_id(nodes, _owner_of(nodes, parent, laying.prefix), laying.ids[index])


static func _vanished(state: SceneState, index: int) -> bool:
	if state.get_node_instance(index) != null or state.is_node_instance_placeholder(index):
		return false
	return str(state.get_node_type(index)).is_empty()


static func _make_node(laying: GdhLaying, index: int, path: String) -> String:
	var state: SceneState = laying.state
	var nodes: Dictionary = laying.nodes
	var instance: PackedScene = state.get_node_instance(index)
	if instance != null:
		if laying.within.has(instance.resource_path):
			return (
				"%s instances %s, which holds it" % [laying.within.back(), instance.resource_path]
			)
		var refused: String = _lay(
			instance.get_state(), path, nodes, laying.within + [instance.resource_path]
		)
		if not refused.is_empty():
			return refused
		if not nodes.has(path):
			return "%s holds no nodes" % instance.resource_path
		nodes[path]["instanceOf"] = instance.resource_path
		nodes[path]["editableChildren"] = false
	elif state.is_node_instance_placeholder(index):
		nodes[path] = _made("InstancePlaceholder")
		nodes[path]["instanceOf"] = state.get_node_instance_placeholder(index)
		nodes[path]["placeholder"] = true
	else:
		nodes[path] = _made(str(state.get_node_type(index)))
		nodes[path]["madeHere"] = laying.loaded != null
	if laying.ids[index] >= 0:
		nodes[path]["uniqueId"] = laying.ids[index]
	# A root laid with no scene handed in is a scene the one being read inherits, laid deepest
	# first.
	if laying.prefix == "." and laying.loaded == null:
		nodes[path]["inheritedFrom"] = state.get_path()
	return ""


static func _add_groups_and_properties(laying: GdhLaying, index: int, path: String) -> void:
	var state: SceneState = laying.state
	var nodes: Dictionary = laying.nodes
	# Every file on the way adds its own groups: the scene making the node and each scene instancing
	# or inheriting it.
	var grouped: Array[String] = nodes[path]["groups"]
	for group: StringName in state.get_node_groups(index):
		if not grouped.has(str(group)):
			grouped.append(str(group))
	var held: Dictionary = nodes[path]["properties"]
	# Kept apart for a node another file makes, whose values read the same either way.
	var laid: Dictionary = nodes[path]
	var set_here: Array = laid.get_or_add("setHere", [])
	for property: int in state.get_node_property_count(index):
		var named: String = str(state.get_node_property_name(index, property))
		held[named] = state.get_node_property_value(index, property)
		if laying.loaded != null and not set_here.has(named):
			set_here.append(named)


## SceneState does not give editable children to a script, so they come from the bundle. [param
## given_scene] spares a reload, which would print its warnings again.
static func _editable_in(scene_path: String, given_scene: PackedScene = null) -> PackedStringArray:
	var found: PackedStringArray = []
	var loaded: Resource = given_scene
	if loaded == null:
		loaded = ResourceLoader.load(scene_path, "", ResourceLoader.CACHE_MODE_IGNORE)
	if not loaded is PackedScene:
		return found
	var given: Variant = loaded.get("_bundled")
	if not given is Dictionary:
		return found
	var bundled: Dictionary = given
	var listed: Variant = bundled.get("editable_instances", [])
	if listed is Array:
		for one: Variant in listed:
			var _kept: bool = found.append(str(one))
	return found


## All -1 for a binary scene or when the entries do not number [param count], as SceneState hides
## the ids.
static func _unique_ids(scene_path: String, count: int) -> Array[int]:
	var ids: Array[int] = []
	var _sized: int = ids.resize(count)
	ids.fill(-1)
	if not scene_path.ends_with(".tscn") or not FileAccess.file_exists(scene_path):
		return ids
	var read: Array[int] = []
	for line: String in FileAccess.get_file_as_string(scene_path).split("\n"):
		if line.begins_with("[node "):
			read.append(unique_id_of(line))
	return read if read.size() == count else ids


static func unique_id_of(line: String) -> int:
	if _unique_id_pattern == null:
		_unique_id_pattern = RegEx.create_from_string(" unique_id=(\\d+)")
	var found: RegExMatch = _unique_id_pattern.search(line)
	return int(found.get_string(1)) if found != null else -1


static func _overrides(state: SceneState, index: int) -> bool:
	return (
		state.get_node_instance(index) == null
		and not state.is_node_instance_placeholder(index)
		and str(state.get_node_type(index)).is_empty()
	)


static func _owner_of(nodes: Dictionary, parent: String, prefix: String) -> String:
	var at: String = parent
	while at != prefix and at != "." and nodes.has(at):
		var entry: Dictionary = nodes[at]
		if entry.has("instanceOf"):
			break
		at = "." if not at.contains("/") else at.get_base_dir()
	return at if nodes.has(at) else prefix


## An instance nested below [param owner] has its own file, whose ids are numbered apart.
static func _by_id(nodes: Dictionary, owner: String, id: int) -> String:
	for path: String in nodes:
		if path == owner or not (owner == "." or path.begins_with(owner + "/")):
			continue
		var entry: Dictionary = nodes[path]
		if GdhRead.as_int(entry.get("uniqueId", -1), -1) != id:
			continue
		var above: String = "." if not path.contains("/") else path.get_base_dir()
		if _owner_of(nodes, above, owner) == owner:
			return path
	return ""


static func _made(type: String) -> Dictionary:
	var children: Array[String] = []
	var groups: Array[String] = []
	return { "name": "", "type": type, "properties": {}, "children": children, "groups": groups }


static func _place(nodes: Dictionary, parent: String, path: String, at: int) -> void:
	if not nodes.has(parent):
		return
	var children: Array[String] = nodes[parent]["children"]
	if at >= 0 and at < children.size():
		var _placed: int = children.insert(at, path)
	else:
		children.append(path)


static func _joined(prefix: String, given: String) -> String:
	var relative: String = given.trim_prefix("./")
	if relative == "." or relative.is_empty():
		return prefix
	if prefix == ".":
		return relative
	return prefix + "/" + relative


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
	# Counted, as an empty list would read as a node with no children.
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
	# The root's file is the scene being read, so only another node names a second scene.
	if path != "." and node.has("instanceOf"):
		data["instanceOf"] = node["instanceOf"]
		if node.has("editableChildren"):
			data["editableChildren"] = node["editableChildren"]
		if node.has("placeholder"):
			data["placeholder"] = true
	# An inherited scene's file holds only what it changes, so the read says what comes from there,
	# as the editor greys them.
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


## The file keeps cells as packed bytes. Only cells the file sets count, as an instance's come from
## its own scene.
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


## The engine's half is read off a bare node with the file's values set, as setters set others. The
## script's half is its declared defaults under the file's values. Without [param include_defaults]
## only what the file sets or what differs is kept.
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
	# Given last, to keep what a bare node cannot hold: the script and a node path for a property
	# holding the node.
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


## Read from the file, not a cached copy, as the file is what writes change. [param res_path] may
## name
## an embedded resource, as "res://hero.tscn::Animation_jump".
static func resource(res_path: String, include_defaults: bool) -> Dictionary:
	var file: String = res_path.get_slice("::", 0)
	if not FileAccess.file_exists(file):
		return {
			"ok": false,
			"error": GdhFileWalk.new().with_nearest_files("No resource at " + file, file),
		}
	var whole: Resource = ResourceLoader.load(file, "", ResourceLoader.CACHE_MODE_IGNORE)
	if whole == null:
		return { "ok": false, "error": "%s did not load as a resource." % file }
	# Held until the read is done, as what it keeps can depend on it: a TileSet that goes unlinks
	# its sources.
	var loaded: Resource = whole
	if file != res_path:
		var id: String = res_path.trim_prefix(file + "::")
		var inner: Resource = _kept_in(whole, file, id, {})
		if inner == null:
			return { "ok": false, "error": "%s keeps no resource with the id %s." % [file, id] }
		loaded = inner
	if loaded is PackedScene:
		return {
			"ok": false,
			"error":
			(
				(
					"%s is a scene: scene_tree reads its nodes, and scene_node get one node's "
					+ "properties."
				)
				% res_path
			),
		}

	var script: Script = loaded.get_script()
	var properties: Dictionary = _read_properties(loaded, script, file, res_path, include_defaults)
	var answer: Dictionary = {
		"ok": true,
		"resourcePath": res_path,
		"resourceType": loaded.get_class(),
		"properties": properties,
	}
	# A line the engine does not load, such as a shader parameter whose uniform no longer exists, would
	# be dropped on the next save.
	var unloaded: Array[String] = _not_loaded(loaded, file, res_path)
	if not unloaded.is_empty():
		answer["notLoaded"] = unloaded
	if loaded is OptimizedTranslation:
		answer["messagesNote"] = _hashed_note(file)
	if script != null:
		answer["script"] = script.resource_path
		# resourceType is the engine class under the script, so Resource for a project class.
		var declared_class: String = str(script.get_global_name())
		if not declared_class.is_empty():
			answer["scriptClass"] = declared_class
	if loaded is Shader and file == res_path:
		var errors: Array[Dictionary] = shader_errors(file)
		answer["compiles"] = errors.is_empty()
		if not errors.is_empty():
			answer["compileErrors"] = errors
	return answer


static func _read_properties(
	loaded: Resource, script: Script, file: String, res_path: String, include_defaults: bool
) -> Dictionary:
	var scripted: Dictionary = {}
	if script != null:
		for declared: Dictionary in script.get_script_property_list():
			scripted[str(declared.get("name", ""))] = true
	var serialiser: GdhSerialisation = GdhSerialisation.new()
	serialiser.with_defaults = include_defaults
	var properties: Dictionary = {}
	var from_file: bool = _read_from_file_lines(loaded, script, file)
	var set_in_file: Dictionary = (
		_names_set_in(
			FileAccess.get_file_as_string(file), res_path.trim_prefix(file).trim_prefix("::")
		)
		if from_file
		else {}
	)
	var fresh: Object = (
		ClassDB.instantiate(loaded.get_class())
		if GdhShapes.STORED_APART.has(loaded.get_class())
		else null
	)
	for p: Dictionary in GdhShapes.read_properties(loaded):
		var property: String = str(p.get("name", ""))
		if property.is_empty() or property == "script":
			continue
		var value: Variant = loaded.get(property)
		if not include_defaults:
			var default: Variant = _default_of(
				loaded,
				script,
				scripted.has(property),
				fresh,
				property,
			)
			if GdhSame.same(value, default):
				continue
			if from_file and not set_in_file.has(property):
				continue
		properties[property] = serialiser.serialize_value(value)
	return properties


static func _read_from_file_lines(loaded: Resource, script: Script, file: String) -> bool:
	# A headless engine runs a non-tool script as the file loads, so its _init and setters' values
	# would read as the file's. The file's lines say which. The editor runs no such script.
	var untooled: bool = script != null and not script.is_tool() and not Engine.is_editor_hint()
	return (
		untooled and file.ends_with(".tres") and not GdhShapes.STORED_APART.has(loaded.get_class())
	)


static func _default_of(
	loaded: Resource, script: Script, scripted: bool, fresh: Object, property: String
) -> Variant:
	if scripted:
		return script.get_property_default_value(property)
	if fresh != null:
		return fresh.get(property)
	return ClassDB.class_get_property_default_value(loaded.get_class(), property)


## A shader is compiled only once something reads it, so a create answering the path alone would
## hide a syntax error.
static func shader_errors(path: String) -> Array[Dictionary]:
	# Headless output comes back with the answer, so these errors would come twice. The ASIDE and
	# RESUMED marks are logger.gd's, which the editor addon does not ship.
	var headless: bool = not Engine.is_editor_hint()
	if headless:
		printerr("[gdharness] aside")
	var caught: GdhShaderErrors = GdhShaderErrors.new()
	var set_aside: Dictionary = {}
	_cache_includes_from_disk(path, set_aside)
	OS.add_logger(caught)
	var shader: Shader = (
		ResourceLoader.load(path, "Shader", ResourceLoader.CACHE_MODE_IGNORE) as Shader
	)
	if shader != null:
		var _uniforms: Array = shader.get_shader_uniform_list()
	OS.remove_logger(caught)
	# Back in the cache first, so the editor keeps the copies it holds.
	for included: String in set_aside:
		var pair: Array = set_aside[included]
		var held: ShaderInclude = pair[0]
		var fresh: ShaderInclude = pair[1]
		if fresh != null:
			fresh.resource_path = ""
		held.take_over_path(included)
	if headless:
		printerr("[gdharness] resumed")
	# A headless dummy renderer compiles nothing without a shader type and says so as an engine
	# error, so non-shader text must not read as compiling.
	if shader != null and caught.raised.is_empty() and not _declares_type(shader.code):
		caught.raised.append(
			{
				"line": 1,
				"message":
				(
					"Expected 'shader_type' at the beginning of shader. Valid types are: spatial,"
					+ " canvas_item, particles, sky, fog."
				),
			}
		)
	return caught.raised


## The shader compiler takes an include from the cache, so one the editor loaded earlier would
## compile against old text.
## Reloading in place would drop the editor's unsaved edits.
static func _cache_includes_from_disk(
	file: String, set_aside: Dictionary, seen: Dictionary = {}
) -> void:
	# ResourceLoader.get_dependencies answers an empty list for a shader with includes, and
	# reloading compiles against the cached copy, so the lines are read from the text.
	var finder: RegEx = RegEx.create_from_string('(?m)^\\s*#\\s*include\\s+"([^"\\n]+)"')
	for found: RegExMatch in finder.search_all(FileAccess.get_file_as_string(file)):
		var included: String = _include_path(found.get_string(1), file)
		if included.is_empty() or seen.has(included):
			continue
		seen[included] = true
		# Only a cached include is stale. Anything else under that path, such as the shader itself,
		# is left alone.
		var held: ShaderInclude = ResourceLoader.get_cached_ref(included) as ShaderInclude
		if not FileAccess.file_exists(included):
			if held != null:
				set_aside[included] = [held, null]
				held.resource_path = ""
			continue
		if held != null:
			var current: ShaderInclude = (
				ResourceLoader.load(included, "ShaderInclude", ResourceLoader.CACHE_MODE_IGNORE)
				as ShaderInclude
			)
			if current != null:
				set_aside[included] = [held, current]
				# A load that skips the cache still names its path, making take_over_path a no-op,
				# so both copies give it up first.
				held.resource_path = ""
				current.resource_path = ""
				current.take_over_path(included)
		_cache_includes_from_disk(included, set_aside, seen)


static func _include_path(named: String, file: String) -> String:
	if named.begins_with("uid://"):
		var id: int = ResourceUID.text_to_id(named)
		return ResourceUID.get_id_path(id).simplify_path() if ResourceUID.has_id(id) else ""
	if named.is_absolute_path():
		return named.simplify_path()
	return file.get_base_dir().path_join(named).simplify_path()


static func _declares_type(code: String) -> bool:
	var uncommented: RegEx = RegEx.create_from_string("(?s)/\\*.*?\\*/|//[^\\n]*")
	return uncommented.sub(code, "", true).strip_edges().begins_with("shader_type")


static func _hashed_note(file: String) -> String:
	var said: String = (
		"An OptimizedTranslation keeps a hash of each key rather than the key, so it lists no "
		+ "messages."
	)
	var source: String = _imported_from(file)
	if source.is_empty():
		return said
	return said + " %s, which it was imported from, holds them." % source


static func _imported_from(file: String) -> String:
	var folder: String = file.get_base_dir()
	var at: DirAccess = DirAccess.open(folder)
	if at == null:
		return ""
	for name: String in at.get_files():
		if not name.ends_with(".import"):
			continue
		var sidecar: ConfigFile = ConfigFile.new()
		if sidecar.load(folder.path_join(name)) != OK:
			continue
		var listed: Variant = sidecar.get_value("deps", "dest_files", [])
		if not listed is Array:
			continue
		var outputs: Array = listed
		if outputs.has(file):
			return folder.path_join(name.trim_suffix(".import"))
	return ""


static func _not_loaded(loaded: Resource, file: String, res_path: String) -> Array[String]:
	var unloaded: Array[String] = []
	if not (file.ends_with(".tres") or file.ends_with(".tscn")):
		return unloaded
	var loads: Dictionary = {}
	for listed: Dictionary in loaded.get_property_list():
		loads[str(listed.get("name", ""))] = true
	var set_in_file: Dictionary = _names_set_in(
		FileAccess.get_file_as_string(file), res_path.trim_prefix(file).trim_prefix("::")
	)
	for name: String in set_in_file:
		if not loads.has(name):
			unloaded.append(name)
	unloaded.sort()
	return unloaded


static func _names_set_in(text: String, id: String) -> Dictionary:
	var names: Dictionary = {}
	var inside: bool = false
	var key: RegEx = RegEx.create_from_string("^([^\\s=\\[][^=]*?) = ")
	# A string value runs over lines, and dialogue or an embedded script inside one would read as a
	# property.
	var in_string: bool = false
	for line: String in text.split("\n"):
		var opened: bool = in_string
		in_string = _ends_in_string(line, in_string)
		if opened:
			continue
		if line.begins_with("["):
			inside = (
				line.begins_with("[resource]")
				if id.is_empty()
				else line.begins_with("[sub_resource") and line.contains('id="%s"' % id)
			)
			continue
		var found: RegExMatch = key.search(line) if inside else null
		if found != null:
			names[found.get_string(1)] = true
	return names


static func _ends_in_string(line: String, open: bool) -> bool:
	var escaped: bool = false
	for character: String in line:
		if escaped:
			escaped = false
		elif open and character == "\\":
			escaped = true
		elif character == '"':
			open = not open
	return open


## The engine loads such a path only while the file is cached and a read loads uncached, so it is
## looked for among what the file holds. A resource of another file is not taken, as ids are per
## file.
static func _kept_in(value: Variant, file: String, id: String, seen: Dictionary) -> Resource:
	if value is Resource:
		var held: Resource = value
		if seen.has(held.get_instance_id()):
			return null
		seen[held.get_instance_id()] = true
		var at: String = held.resource_path
		if not at.is_empty() and at.get_slice("::", 0) != file:
			return null
		if held.resource_scene_unique_id == id:
			return held
		for p: Dictionary in held.get_property_list():
			if GdhRead.as_int(p.get("usage", 0)) & PROPERTY_USAGE_STORAGE:
				var found: Resource = _kept_in(held.get(str(p.get("name", ""))), file, id, seen)
				if found != null:
					return found
	elif value is Array:
		var items: Array = value
		for item: Variant in items:
			var found: Resource = _kept_in(item, file, id, seen)
			if found != null:
				return found
	elif value is Dictionary:
		var entries: Dictionary = value
		for key: Variant in entries:
			for side: Variant in [key, entries[key]]:
				var found: Resource = _kept_in(side, file, id, seen)
				if found != null:
					return found
	return null


class GdhLaying:
	var state: SceneState
	var prefix: String = ""
	var nodes: Dictionary = {}
	var within: Array = []
	var loaded: PackedScene
	var ids: Array[int] = []


class GdhShaderErrors:
	extends Logger

	var raised: Array[Dictionary] = []

	func _log_message(_message: String, _error: bool) -> void:
		pass

	# The engine's own signature for a Logger, eight parameters and not this project's to shape.
	# gdstyle:ignore=quality/max-parameters
	func _log_error(
		_function: String,
		_file: String,
		line: int,
		code: String,
		rationale: String,
		_editor_notify: bool,
		error_type: int,
		_script_backtraces: Array[ScriptBacktrace],
	) -> void:
		if error_type == Logger.ERROR_TYPE_SHADER:
			raised.append({ "line": line, "message": code if rationale.is_empty() else rationale })
