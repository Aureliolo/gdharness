@tool
extends RefCounted

const GdhFileWalk = preload("../file_walk.gd")
const GdhRead = preload("../reading.gd")
const GdhSame = preload("../same_values.gd")
const GdhScriptClasses = preload("../script_classes.gd")
const POSITION_MODE: int = 0
const ANCHORS_MODE: int = 1


static func what_to_add(node_type: String, instance_path: String, scene_path: String) -> Array:
	if node_type.is_empty() == instance_path.is_empty():
		return [
			null,
			"add takes nodeType for a node of a class, or instancePath for a scene, and one of "
			+ "them only.",
		]
	if not instance_path.is_empty():
		if not ResourceLoader.exists(instance_path, "PackedScene"):
			var said: String = "No scene at %s to instance" % instance_path
			var offered: String = GdhFileWalk.new().with_nearest_files(said, instance_path)
			return [null, offered if offered != said else said + "."]
		var cycle: String = _instancing_cycle(scene_path, instance_path)
		if not cycle.is_empty():
			return [null, cycle]
		var packed: PackedScene = ResourceLoader.load(instance_path, "PackedScene") as PackedScene
		if packed == null or not packed.can_instantiate():
			return [null, "%s does not load as a scene that can be instanced." % instance_path]
		return [packed, ""]
	if node_type.begins_with("res://") or node_type.get_extension() in ["tscn", "scn"]:
		return [
			null,
			(
				(
					"nodeType must be a node class, and %s is a scene: pass it as instancePath to "
					+ "instance it."
				)
				% node_type
			),
		]
	if not ClassDB.class_exists(node_type) or not ClassDB.is_parent_class(node_type, "Node"):
		return [null, not_a_node_class("nodeType", node_type)]
	if not ClassDB.can_instantiate(node_type):
		return [null, "%s cannot be instantiated." % node_type]
	return [null, ""]


static func not_a_node_class(argument: String, given: String) -> String:
	var said: String = "%s must be a node class, and %s is not one" % [argument, given]
	if not ClassDB.class_exists(given):
		said = (
			"%s must be a node class or a class_name in the project's class list, and %s is neither"
			% [argument, given]
		)
	# Editor-only nodes are left out: a game scene holding one fails to load once exported.
	var classes: PackedStringArray = ["Node"]
	for inheriter: String in ClassDB.get_inheriters_from_class("Node"):
		if not inheriter.begins_with("Editor") and ClassDB.can_instantiate(inheriter):
			var _added: bool = classes.append(inheriter)
	var close: PackedStringArray = GdhRead.nearest(given, classes)
	if close.is_empty():
		return said + "."
	return "%s. The nearest %s." % [said, GdhRead.are_named(close)]


static func made(packed: PackedScene, node_type: String) -> Node:
	if packed != null:
		return packed.instantiate(PackedScene.GEN_EDIT_STATE_INSTANCE)
	var node: Object = ClassDB.instantiate(node_type)
	return node as Node


static func copied(source: Node, root: Node, copies: Dictionary) -> Node:
	var copy: Node = null
	if not source.scene_file_path.is_empty():
		# Node.duplicate makes a plain node of an instance's class, which would freeze its
		# properties into this scene.
		var packed: PackedScene = (
			ResourceLoader.load(source.scene_file_path, "PackedScene") as PackedScene
		)
		if packed == null:
			return null
		copy = packed.instantiate(PackedScene.GEN_EDIT_STATE_INSTANCE)
		for declared: Dictionary in source.get_property_list():
			if not (GdhRead.as_int(declared.get("usage", 0)) & PROPERTY_USAGE_STORAGE):
				continue
			var property: String = str(declared.get("name", ""))
			var value: Variant = source.get(property)
			if not GdhSame.same(copy.get(property), value):
				copy.set(property, value)
		for group: StringName in source.get_groups():
			if not copy.is_in_group(group):
				copy.add_to_group(group, true)
	else:
		copy = source.duplicate(Node.DUPLICATE_GROUPS | Node.DUPLICATE_SCRIPTS)
		for child: Node in copy.get_children():
			copy.remove_child(child)
			child.free()
	copy.name = source.name
	copies[source] = copy
	for child: Node in source.get_children():
		if child.owner == root:
			var under: Node = copied(child, root, copies)
			if under == null:
				return null
			copy.add_child(under)
	return copy


static func reconnect(copies: Dictionary, top: Node) -> void:
	for key: Variant in copies:
		var source: Node = key
		var copy: Node = copies[key]
		for info: Dictionary in source.get_signal_list():
			var signal_name: String = str(info.get("name", ""))
			for conn: Dictionary in source.get_signal_connection_list(signal_name):
				var flags: int = GdhRead.as_int(conn.get("flags", 0))
				var callable: Callable = conn.get("callable", Callable())
				var target: Object = callable.get_object()
				if not flags & Object.CONNECT_PERSIST or target == null:
					continue
				var to: Object = copies.get(target, target)
				if (
					to == target
					and target is Node
					and (target == top or top.is_ancestor_of(target as Node))
				):
					continue
				var joined: Callable = aimed(callable, to)
				if (
					not copy.is_connected(signal_name, joined)
					and copy.connect(signal_name, joined, flags) != OK
				):
					push_error(
						(
							"gdharness: could not copy the connection %s of %s"
							% [signal_name, source.name]
						)
					)


static func aimed(callable: Callable, to: Object) -> Callable:
	var aimed_at: Callable = Callable(to, callable.get_method())
	var unbound: int = callable.get_unbound_arguments_count()
	if unbound > 0:
		aimed_at = aimed_at.unbind(unbound)
	if callable.get_bound_arguments_count() > 0:
		aimed_at = aimed_at.bindv(callable.get_bound_arguments())
	return aimed_at


static func own(node: Node, root: Node, placed: Dictionary = {}) -> void:
	node.owner = root
	for child: Node in node.get_children():
		if child.owner == root or placed.has(child):
			own(child, root, placed)


static func unplaceable(parent: Node, node: Node, asked: Variant) -> String:
	if asked == null:
		return ""
	var others: int = (
		parent.get_child_count() - (1 if node != null and node.get_parent() == parent else 0)
	)
	var at: int = GdhRead.as_int(asked, -1)
	if at < 0 or at > others:
		return (
			"index %s is not a place among the %d other children of %s: give 0 to %d, 0 for first."
			% [
				str(at) if asked is int or asked is float else JSON.stringify(asked),
				others,
				parent.name,
				others,
			]
		)
	return ""


static func cornered(node: Node, packed: PackedScene) -> bool:
	var control: Control = node as Control
	if control == null or packed == null:
		return false
	if GdhRead.as_int(control.get("layout_mode")) != POSITION_MODE:
		return false
	if control.offset_left == 0.0 and control.offset_top == 0.0:
		return false
	var state: SceneState = packed.get_state()
	while state != null:
		for property: int in state.get_node_property_count(0):
			if str(state.get_node_property_name(0, property)) == "layout_mode":
				var stored: int = GdhRead.as_int(state.get_node_property_value(0, property))
				return stored != POSITION_MODE and stored != ANCHORS_MODE
		state = state.get_base_scene_state()
	return false


static func place(node: Node, asked: Variant) -> void:
	if asked != null:
		node.get_parent().move_child(node, GdhRead.as_int(asked))


static func sheared(basis: Basis) -> bool:
	var x: Vector3 = basis.x.normalized()
	var y: Vector3 = basis.y.normalized()
	var z: Vector3 = basis.z.normalized()
	return absf(x.dot(y)) > 0.0001 or absf(x.dot(z)) > 0.0001 or absf(y.dot(z)) > 0.0001


static func placing(node: Node) -> Array[String]:
	if node is Node3D:
		return ["position", "rotation", "scale"]
	if node is Control:
		return ["position"]
	if node is Node2D:
		return ["position", "rotation", "scale", "skew"]
	return []


static func placed_in(node: Node) -> Array[String]:
	if node is Node3D:
		return ["transform"]
	if node is Control:
		return ["offset_left", "offset_top", "offset_right", "offset_bottom"]
	return placing(node)


static func keep_in_place(node: Node, was: Node) -> void:
	if node is Node3D:
		var spatial: Node3D = node
		var before: Transform3D = _spatial_space(was)
		var after: Transform3D = _spatial_space(node.get_parent())
		if not spatial.top_level and not before.is_equal_approx(after):
			spatial.transform = after.affine_inverse() * before * spatial.transform
	elif node is CanvasItem:
		var drawn: CanvasItem = node
		var before_2d: Transform2D = _canvas_space(was)
		var after_2d: Transform2D = _canvas_space(node.get_parent())
		if drawn.top_level or before_2d.is_equal_approx(after_2d):
			return
		var held: Transform2D = after_2d.affine_inverse() * before_2d * drawn.get_transform()
		if node is Control:
			var control: Control = node
			control.position = held.origin
		else:
			var flat: Node2D = node
			flat.transform = held


static func _spatial_space(parent: Node) -> Transform3D:
	var space: Transform3D = Transform3D.IDENTITY
	var at: Node = parent
	while at is Node3D:
		var spatial: Node3D = at
		space = spatial.transform * space
		if spatial.top_level:
			break
		at = at.get_parent()
	return space


static func _canvas_space(parent: Node) -> Transform2D:
	var space: Transform2D = Transform2D.IDENTITY
	var at: Node = parent
	while at is CanvasItem:
		var drawn: CanvasItem = at
		space = drawn.get_transform() * space
		if drawn.top_level:
			break
		at = at.get_parent()
	return space


static func _instancing_cycle(scene_path: String, instanced: String) -> String:
	var seen: Dictionary[String, bool] = {}
	var waiting: Array[String] = [instanced]
	while not waiting.is_empty():
		var at: String = waiting.pop_back()
		if at == scene_path:
			return (
				"%s cannot be instanced into %s: it %s, so the scene would hold itself."
				% [instanced, scene_path, "is that scene" if at == instanced else "instances it"]
			)
		if seen.has(at):
			continue
		seen[at] = true
		for dependency: String in ResourceLoader.get_dependencies(at):
			for part: String in dependency.split("::"):
				if part.begins_with("res://") and part.get_extension() in ["tscn", "scn"]:
					waiting.append(part)
	return ""


static func resolved_class(node_type: String) -> Dictionary:
	if node_type.is_empty() or ClassDB.class_exists(node_type):
		return { "type": node_type, "script": null }
	var declared: Dictionary = GdhScriptClasses.script_class(node_type, "Node")
	if declared.has("error"):
		return { "error": declared["error"] }
	var held: Variant = declared.get("script")
	if held is Script:
		return { "type": str(declared["base"]), "script": held }
	return { "type": node_type, "script": null }


static func placeholder_unkept(saved: Node, at: String, wanted: bool) -> String:
	var node: Node = saved.get_node_or_null(at)
	if node == null or _placeholder_of(node) == wanted:
		return ""
	return "%s would load with placeholder %s." % [at, not wanted]


static func _placeholder_of(node: Node) -> bool:
	return node is InstancePlaceholder or node.get_scene_instance_load_placeholder()
