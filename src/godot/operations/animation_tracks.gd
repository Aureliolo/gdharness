extends RefCounted

const GdhPropertyPaths = preload("property_paths.gd")


static func missing(anim: Animation, track: int, from: Array, found: Callable) -> String:
	var path: NodePath = anim.track_get_path(track)
	var named: String = str(path.get_concatenated_names())
	var at: String = _from_scene_root(from + [named])
	if at.is_empty() or path.is_absolute():
		return ""
	var held: Array = found.call(at)
	if held.is_empty():
		return "node " + named
	var node: Node = held[0]
	if node == null or path.get_subname_count() == 0:
		return ""
	var kind: int = anim.track_get_type(track)
	var first: String = str(path.get_subname(0))
	if kind == Animation.TYPE_BLEND_SHAPE:
		var mesh: MeshInstance3D = node as MeshInstance3D
		if mesh != null and mesh.find_blend_shape_by_name(first) >= 0:
			return ""
		return "blend shape %s on %s" % [first, named]
	if kind in [Animation.TYPE_POSITION_3D, Animation.TYPE_ROTATION_3D, Animation.TYPE_SCALE_3D]:
		var skeleton: Skeleton3D = node as Skeleton3D
		if skeleton != null and skeleton.find_bone(first) >= 0:
			return ""
		return "bone %s on %s" % [first, named]
	if kind != Animation.TYPE_VALUE and kind != Animation.TYPE_BEZIER:
		return ""
	var property: String = _missing_property(node, held[1], path)
	return "" if property.is_empty() else "property %s on %s" % [property, named]


# Empty for a path that leaves the scene, which only the running game can follow.
static func _from_scene_root(paths: Array) -> String:
	var walked: PackedStringArray = []
	for path: String in paths:
		if path.begins_with("/"):
			return ""
		for part: String in path.split("/", false):
			if part == "..":
				if walked.is_empty():
					return ""
				walked.remove_at(walked.size() - 1)
			elif part != ".":
				var _added: bool = walked.append(part)
	return "." if walked.is_empty() else "/".join(walked)


static func _missing_property(node: Node, script: Variant, path: NodePath) -> String:
	var holder: Object = node
	var walked: PackedStringArray = []
	for index: int in path.get_subname_count():
		var property: String = str(path.get_subname(index))
		var _walked: bool = walked.append(property)
		var declared: Dictionary = GdhPropertyPaths.declared_on(holder, property)
		var held: Variant = script if holder == node else holder.get_script()
		var attached: Script = null
		if held is Script:
			attached = held
		# A tree lists its parameters only once it runs.
		if holder is AnimationTree and property.begins_with("parameters/"):
			return ""
		if declared.is_empty() and not _script_takes(attached, property):
			return ":".join(walked)
		var value: Variant = holder.get(property)
		if value is Object and value != null:
			holder = value
			continue
		var empty: bool = attached == null and declared.get("type") == TYPE_OBJECT
		if empty and index + 1 < path.get_subname_count():
			return str(path.get_concatenated_subnames())
		return ""
	return ""


static func _script_takes(script: Script, property: String) -> bool:
	if script == null:
		return false
	for method: Dictionary in script.get_script_method_list():
		if str(method.get("name", "")) in ["_get", "_set"]:
			return true
	return script.get_script_property_list().any(
		func(declared: Dictionary) -> bool: return str(declared.get("name", "")) == property
	)
