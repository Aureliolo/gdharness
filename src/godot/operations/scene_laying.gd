extends RefCounted

const GdhRead = preload("reading.gd")
const GdhFileWalk = preload("file_walk.gd")
const EXT_RESOURCE: String = "^\\[ext_resource [^\\]]*\\]"
const NODE_HEADING: String = "^\\[node [^\\]]*\\]"
const INSTANCE: String = 'instance=ExtResource\\(\\s*"([^"]+)"\\s*\\)'

# Built at first use, as the editor plugin calls this before static initialisers have run.
static var _unique_id_pattern: RegEx = null


static func laid(scene_path: String) -> Dictionary:
	if not FileAccess.file_exists(scene_path):
		var said: String = "Scene not found: " + scene_path
		return { "ok": false, "error": GdhFileWalk.new().with_nearest_files(said, scene_path) }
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
	var laid_out: Dictionary = laid_packed(packed, scene_path)
	if laid_out.get("ok", false):
		laid_out["unread"] = _unread(scene_path, packed.get_state())
	return laid_out


static func laid_packed(packed: PackedScene, scene_path: String) -> Dictionary:
	var nodes: Dictionary = {}
	var refused: String = _lay(packed.get_state(), ".", nodes, [scene_path], packed)
	if not refused.is_empty():
		return { "ok": false, "error": refused }
	if not nodes.has("."):
		return { "ok": false, "error": "%s holds no nodes" % scene_path }
	var base: SceneState = packed.get_state().get_base_scene_state()
	if base != null:
		nodes["."]["inherits"] = base.get_path()
	return { "ok": true, "nodes": nodes, "unread": {} }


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
			stopped_at = joined(".", path)
			stopped_by = str(resources.get(instanced.get_string(1), ""))
		var _listed: bool = unread.append(joined(".", path))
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
	if prefix == ".":
		for editable: String in _editable_in(state.get_path(), loaded):
			var at: String = joined(prefix, editable)
			var marked: Dictionary = nodes.get(at, {})
			if marked.has("editableChildren"):
				marked["editableChildren"] = true
	return ""


static func _lay_node(laying: GdhLaying, index: int) -> String:
	var state: SceneState = laying.state
	var nodes: Dictionary = laying.nodes
	var prefix: String = laying.prefix
	var path: String = joined(prefix, str(state.get_node_path(index)))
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
	if not recovered:
		nodes[path]["name"] = str(state.get_node_name(index))
	if fresh:
		if path != prefix:
			_place(
				nodes,
				joined(prefix, str(state.get_node_path(index, true))),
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
	var parent: String = joined(laying.prefix, str(laying.state.get_node_path(index, true)))
	return _by_id(nodes, owner_of(nodes, parent, laying.prefix), laying.ids[index])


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
	if laying.prefix == "." and laying.loaded == null:
		nodes[path]["inheritedFrom"] = state.get_path()
	return ""


static func _add_groups_and_properties(laying: GdhLaying, index: int, path: String) -> void:
	var state: SceneState = laying.state
	var nodes: Dictionary = laying.nodes
	var grouped: Array[String] = nodes[path]["groups"]
	for group: StringName in state.get_node_groups(index):
		if not grouped.has(str(group)):
			grouped.append(str(group))
	var held: Dictionary = nodes[path]["properties"]
	var entry: Dictionary = nodes[path]
	var set_here: Array = entry.get_or_add("setHere", [])
	for property: int in state.get_node_property_count(index):
		var named: String = str(state.get_node_property_name(index, property))
		held[named] = state.get_node_property_value(index, property)
		if laying.loaded != null and not set_here.has(named):
			set_here.append(named)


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


static func owner_of(nodes: Dictionary, parent: String, prefix: String) -> String:
	var at: String = parent
	while at != prefix and at != "." and nodes.has(at):
		var entry: Dictionary = nodes[at]
		if entry.has("instanceOf"):
			break
		at = "." if not at.contains("/") else at.get_base_dir()
	return at if nodes.has(at) else prefix


static func _by_id(nodes: Dictionary, owner: String, id: int) -> String:
	for path: String in nodes:
		if path == owner or not (owner == "." or path.begins_with(owner + "/")):
			continue
		var entry: Dictionary = nodes[path]
		if GdhRead.as_int(entry.get("uniqueId", -1), -1) != id:
			continue
		var above: String = "." if not path.contains("/") else path.get_base_dir()
		if owner_of(nodes, above, owner) == owner:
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


static func joined(prefix: String, given: String) -> String:
	var relative: String = given.trim_prefix("./")
	if relative == "." or relative.is_empty():
		return prefix
	if prefix == ".":
		return relative
	return prefix + "/" + relative


class GdhLaying:
	var state: SceneState
	var prefix: String = ""
	var nodes: Dictionary = {}
	var within: Array = []
	var loaded: PackedScene
	var ids: Array[int] = []
