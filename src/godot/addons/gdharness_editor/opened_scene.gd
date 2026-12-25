@tool
extends RefCounted

const GdhHeadlessCheck = preload("headless_check.gd")
const GdhRead = preload("reading.gd")

var root: Node = null
var path: String = ""
var loads_as: Dictionary = {}
var loads_untooled: Dictionary = {}
var _base_paths: Dictionary = {}
var _state: SceneState = null
var _filed: Dictionary = {}
var _asked: Dictionary = {}
var _before: Dictionary = {}
var _was_at: Dictionary = {}
var _copied_from: Dictionary = {}
var _reached: Dictionary = {}


func asked(node: Node, names: Array) -> void:
	var id: int = node.get_instance_id()
	var on: Dictionary = _asked.get_or_add(id, {})
	if not _before.has(id):
		_before[id] = GdhHeadlessCheck.stored(node)
		_was_at[id] = path_of(node)
	for name: Variant in names:
		var property: String = str(name)
		on[property] = true
		on[property.get_slice(":", 0)] = true
		GdhHeadlessCheck.spare(_reached, GdhHeadlessCheck.reached(node, property))


func reached_into(resource: Resource) -> void:
	var id: String = resource.get_scene_unique_id()
	if not id.is_empty():
		_reached[id] = true


func copied(copies: Dictionary) -> void:
	for source: Variant in copies:
		var original: Node = source
		var copy: Node = copies[source]
		_copied_from[copy.get_instance_id()] = original.get_instance_id()


func held_connections() -> Array[Dictionary]:
	var held: Array[Dictionary] = []
	for index: int in _state.get_connection_count():
		held.append(
			{
				"sourceNodePath": str(_state.get_connection_source(index)),
				"signalName": str(_state.get_connection_signal(index)),
				"targetNodePath": str(_state.get_connection_target(index)),
				"methodName": str(_state.get_connection_method(index)),
			}
		)
	return held


func path_of(node: Node) -> String:
	return str(root.get_path_to(node))


static func class_of(node: Node) -> Dictionary:
	var named: Dictionary = { "nodeType": node.get_class() }
	var script: Script = node.get_script()
	if script != null and not str(script.get_global_name()).is_empty():
		named["scriptClass"] = str(script.get_global_name())
	return named


static func node_at(top: Node, at: String) -> Node:
	if at == "." or at.is_empty():
		return top
	return top.get_node_or_null(at)


static func missing_on(node: Node, missing: String) -> String:
	var script: Script = node.get_script()
	if script == null or not str(script.get_instance_base_type()).is_empty():
		return missing
	return (
		"%s. Its script, %s, does not compile, so none of what it declares is known here."
		% [missing.trim_suffix("."), script.resource_path]
	)


func not_found(said: String, node_path: String) -> String:
	if root == null:
		return said
	if not root.has_node(NodePath(node_path.get_slice("/", 0))):
		var hinted: String = GdhRead.from_the_root(said, node_path, str(root.name))
		if hinted != said:
			return hinted
	var parts: PackedStringArray = node_path.trim_prefix("./").split("/", false)
	var at: Node = root
	var reached: PackedStringArray = []
	for part: String in parts:
		var below: Node = at.get_node_or_null(NodePath(part))
		if below == null:
			break
		at = below
		var _walked: bool = reached.append(part)
	if reached.size() >= parts.size():
		return said
	var names: PackedStringArray = []
	for child: Node in at.get_children():
		var _named: bool = names.append(str(child.name))
	return GdhRead.missing_below(said, str(root.name), reached, parts[reached.size()], names)


func foreign(node: Node) -> String:
	if node == root or node.owner == root:
		return ""
	if node.owner == null:
		return (
			(
				"%s is made by a script as the scene is instanced, and no scene file saves "
				+ "anything about it."
			)
			% path_of(node)
		)
	if root.is_editable_instance(node.owner):
		return ""
	var said: String = (
		(
			"%s belongs to the scene instanced at %s (%s), and this scene saves nothing about it. "
			+ "Edit that scene instead, which changes every instance of it"
		)
		% [path_of(node), path_of(node.owner), node.owner.scene_file_path]
	)
	var steps: PackedStringArray = []
	for closed: String in _closed_around(node):
		var _added: bool = steps.append("nodePath %s editableChildren true" % closed)
	if steps.is_empty():
		return said + "."
	return (
		said
		+ ", or have this scene keep its own values for this instance with scene_node set "
		+ ", then ".join(steps)
		+ "."
	)


func _closed_around(node: Node) -> PackedStringArray:
	var closed: PackedStringArray = []
	var instance: Node = node.owner
	while instance != root:
		if instance == null:
			return []
		if not root.is_editable_instance(instance):
			var _at: int = closed.insert(0, path_of(instance))
		instance = instance.owner
	return closed


func fixed(node: Node, deleting: bool = false) -> String:
	if node == root:
		return "The root of %s cannot be moved, renamed, copied or deleted." % path
	if node.owner == null:
		return foreign(node)
	if node.owner != root:
		var instanced: String = node.owner.scene_file_path
		var packed: PackedScene = load(instanced) as PackedScene
		var made_by: Dictionary = makers(packed.get_state()) if packed != null else {}
		var maker: String = str(made_by.get(str(node.owner.get_path_to(node)), instanced))
		var inside: String = (
			"%s is inside the scene instanced at %s (%s), which creates it again on load."
			% [path_of(node), path_of(node.owner), instanced]
		)
		return (
			inside + (_deleted_elsewhere(node, maker) if deleting else " Edit %s instead." % maker)
		)
	var at: String = path_of(node)
	if _base_paths.has(at):
		var maker: String = str(_base_paths[at])
		var made: String = (
			"%s is made by %s, a scene %s inherits, which creates it again on load."
			% [at, maker, path]
		)
		return made + (_deleted_elsewhere(node, maker) if deleting else " Edit that scene instead.")
	return ""


static func makers(state: SceneState) -> Dictionary:
	var made_by: Dictionary = {}
	var at: SceneState = state.get_base_scene_state()
	while at != null:
		for index: int in at.get_node_count():
			var given: String = _relative(str(at.get_node_path(index)))
			var made: bool = (
				at.get_node_instance(index) != null or not str(at.get_node_type(index)).is_empty()
			)
			if made or not made_by.has(given):
				made_by[given] = at.get_path()
		at = at.get_base_scene_state()
	return made_by


static func _deleted_elsewhere(node: Node, maker: String) -> String:
	var hidden: String = (
		"set its visible to false here to hide it in this scene alone, or "
		if "visible" in node
		else ""
	)
	return (
		(
			" No scene can delete a node another scene makes: %sdelete it in %s, which removes it "
			+ "from every scene using that one."
		)
		% [hidden, maker]
	)


static func unfit_name(node_name: String) -> String:
	if node_name.is_empty():
		return "A node needs a name."
	var valid: String = node_name.validate_node_name()
	if valid != node_name:
		return (
			(
				"%s is not a name a node can have. Godot would save it as %s. The characters "
				+ '. : @ / " %% cannot be in a node name.'
			)
			% [node_name, valid]
		)
	return ""


func unusable_name(parent: Node, child_name: String, moving: Node = null) -> String:
	var unfit: String = unfit_name(child_name)
	if not unfit.is_empty():
		return unfit
	var taken: Node = parent.get_node_or_null(NodePath(child_name))
	if taken != null and taken != moving and taken.get_parent() == parent:
		var holder: String = "The root, %s," % parent.name if parent == root else path_of(parent)
		return (
			"%s already has a child named %s. %s is free there."
			% [holder, child_name, _free_name(parent, child_name)]
		)
	return ""


static func _free_name(parent: Node, taken: String) -> String:
	var digits: int = 0
	while digits < taken.length() and taken[taken.length() - 1 - digits] in "0123456789":
		digits += 1
	var base: String = taken.left(taken.length() - digits)
	var at: int = 2 if digits == 0 else taken.right(digits).to_int() + 1
	while parent.has_node(NodePath(base + str(at))):
		at += 1
	return base + str(at)


func set_here(node: Node) -> Dictionary:
	return set_at(filed_path(node))


func filed_path(node: Node) -> String:
	return str(_was_at.get(node.get_instance_id(), path_of(node)))


func values_from(node: Node, at: String) -> String:
	if node != root and not node.scene_file_path.is_empty():
		return node.scene_file_path
	if node != root and node.owner != root:
		return node.owner.scene_file_path if node.owner != null else ""
	return str(_base_paths.get(at, ""))


func groups_at(at: String) -> PackedStringArray:
	var named: PackedStringArray = []
	if _state == null:
		return named
	for index: int in _state.get_node_count():
		if _relative(str(_state.get_node_path(index))) == at:
			named.append_array(_state.get_node_groups(index))
	return named


func set_at(at: String) -> Dictionary:
	var held: Dictionary = {}
	if _state == null:
		return held
	for index: int in _state.get_node_count():
		if _relative(str(_state.get_node_path(index))) != at:
			continue
		for p: int in _state.get_node_property_count(index):
			held[str(_state.get_node_property_name(index, p))] = _state.get_node_property_value(
				index, p
			)
	return held


func held_under(at: String) -> Dictionary:
	var values: Array[String] = []
	var nodes: Array[String] = []
	for index: int in _state.get_node_count():
		var entry: String = _relative(str(_state.get_node_path(index)))
		var parent: String = _relative(str(_state.get_node_path(index, true)))
		var values_only: bool = (
			_state.get_node_instance(index) == null and str(_state.get_node_type(index)).is_empty()
		)
		if values_only and entry.begins_with(at + "/"):
			values.append(entry)
		elif not values_only and parent.begins_with(at + "/"):
			nodes.append(entry)
	return { "values": values, "nodes": nodes }


func unset_value(node: Node, name: String) -> Variant:
	var base: SceneState = _state.get_base_scene_state() if _state != null else null
	if node == root or _base_paths.has(path_of(node)):
		return _value_in(base, path_of(node), node, name)
	var top: Node = node
	while top != root and top.owner != root:
		top = top.get_parent()
	if top == root or top.scene_file_path.is_empty():
		return GdhHeadlessCheck.default_of(node, name)
	if _base_paths.has(path_of(top)):
		return _value_in(base, path_of(node), node, name)
	var instanced: PackedScene = ResourceLoader.load(top.scene_file_path) as PackedScene
	return _value_in(
		instanced.get_state() if instanced != null else null, str(top.get_path_to(node)), node, name
	)


func _value_in(state: SceneState, at: String, node: Node, name: String) -> Variant:
	while state != null:
		var inside: String = ""
		var instanced: PackedScene = null
		for index: int in state.get_node_count():
			var here: String = _relative(str(state.get_node_path(index)))
			if here == at:
				for property: int in state.get_node_property_count(index):
					if str(state.get_node_property_name(index, property)) == name:
						return state.get_node_property_value(index, property)
			var scene: PackedScene = state.get_node_instance(index)
			if scene == null:
				continue
			var encloses: bool = here == at or here == "." or at.begins_with(here + "/")
			if encloses and (instanced == null or here.length() > inside.length() or inside == "."):
				inside = here
				instanced = scene
		if instanced != null:
			if inside == at:
				at = "."
			elif inside != ".":
				at = at.substr(inside.length() + 1)
			state = instanced.get_state()
		else:
			state = state.get_base_scene_state()
	return GdhHeadlessCheck.default_of(node, name)


func _node_at(node_path: String) -> Node:
	var at: String = _relative(node_path)
	return root if at == "." else root.get_node_or_null(NodePath(at))


static func _stored_at(state: SceneState, index: int) -> Dictionary:
	var stored: Dictionary = {}
	for property: int in state.get_node_property_count(index):
		stored[str(state.get_node_property_name(index, property))] = (state.get_node_property_value(
			index, property
		))
	return stored


static func _relative(node_path: String) -> String:
	return node_path.trim_prefix("./")
