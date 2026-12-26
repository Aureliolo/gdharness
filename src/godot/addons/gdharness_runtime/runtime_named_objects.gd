extends RefCounted

const GdhPaths = preload("runtime_paths.gd")
const GdhRefusals = preload("runtime_refusals.gd")
const GdhValues = preload("runtime_values.gd")


static func object_at(root: Node, node: Node, node_path: String, given: Variant) -> Dictionary:
	var named: Variant = given
	if given is Dictionary:
		var record: Dictionary = given
		var tag: String = str(record.get("_type", ""))
		var filed: bool = (
			tag == "Resource"
			or (ClassDB.class_exists(tag) and ClassDB.is_parent_class(tag, "Resource"))
		)
		if not ((tag == "Node" or filed) and record.get("path") is String):
			return { "message": _no_path_in(record) }
		named = record["path"]
		if filed and tag != "Resource":
			return _resource_of_class(str(named), tag)
	var path: String = named
	if path.begins_with("res://") or path.begins_with("uid://"):
		return _resource_at(path)
	var start: Node = node
	var start_path: String = node_path
	var reaching: String = path
	if path.begins_with("/"):
		var colon: int = path.find(":")
		start_path = path if colon == -1 else path.substr(0, colon)
		var standing: Dictionary = GdhValues.node_at(root, start_path)
		if standing.has("message"):
			return { "message": str(standing["message"]) }
		start = standing["node"]
		if colon == -1:
			return { "object": start }
		reaching = path.substr(colon + 1)
	if reaching.is_empty():
		return { "message": "%s names nothing past the node" % path }
	var reached: Dictionary = GdhPaths.walk_to(start, start_path, reaching)
	if reached.has("message"):
		return { "message": str(reached["message"]) }
	var holder: Variant = reached["holder"]
	var name: String = reached["name"]
	if not GdhPaths.can_read(holder, name):
		return { "message": GdhRefusals.nothing_there(holder, name, str(reached["called"])) }
	var value: Variant = GdhPaths.read_under(holder, name)
	if not value is Object or not is_instance_valid(value):
		return {
			"message":
			"%s:%s holds %s, not an object" % [reached["called"], name, type_string(typeof(value))],
		}
	return { "object": value }


static func _no_path_in(record: Dictionary) -> String:
	if record.has("id"):
		return (
			"an object is named by its path, not by the record runtime_inspect answered with:"
			+ " its id does not survive the trip as a number"
		)
	var sort: String = str(record.get("_type", record.get("class", "")))
	if sort.is_empty():
		return (
			"an object is named by its path, or a resource by the res:// path of its file, and a"
			+ " dictionary names neither. An engine object that is neither a node nor a resource,"
			+ ' such as PhysicsPointQueryParameters2D, is built from {"_type": its class, and its'
			+ " properties}"
		)
	if ClassDB.class_exists(sort) and ClassDB.is_parent_class(sort, "Node"):
		return (
			"a node is named by its path, such as /root/Main/Player, and the %s given has none"
			% sort
		)
	return (
		(
			"a resource is named by the res:// path of its file, and the %s given has none. A"
			+ " resource built into a scene has no path. The call builds a resource from its"
			+ " properties only inside an object it builds, such as a"
			+ " PhysicsShapeQueryParameters2D's shape. resource_edit create writes a %s to a"
			+ " .tres file. Pass that file's res:// path here"
		)
		% [sort, sort]
	)


static func _resource_at(path: String) -> Dictionary:
	if path.contains("::"):
		return {
			"message":
			(
				"%s is a resource built into %s, and only that file can refer to it"
				% [path, path.get_slice("::", 0)]
			),
		}
	if not ResourceLoader.exists(path):
		if path.begins_with("res://") and FileAccess.file_exists(path):
			return {
				"message":
				(
					(
						"%s is there, but it has never been imported, so the game has no resource "
						+ "to load from it. project_import reimport with resourcePath %s imports it"
					)
					% [path, path]
				),
			}
		return { "message": "No resource at %s" % path }
	var loaded: Resource = load(path)
	if loaded == null:
		return { "message": "%s did not load. The game's output says why" % path }
	return { "object": loaded }


static func _resource_of_class(path: String, tag: String) -> Dictionary:
	if not (path.begins_with("res://") or path.begins_with("uid://")):
		return {
			"message":
			"a resource is named by the res:// path of its file, and %s is not one" % path,
		}
	var found: Dictionary = _resource_at(path)
	if found.has("object"):
		var loaded: Resource = found["object"]
		if not loaded.is_class(tag):
			return {
				"message":
				"%s holds a %s, not the %s given" % [path, loaded.get_class(), tag],
			}
	return found
