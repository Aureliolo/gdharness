extends RefCounted

const GdhCallErrors = preload("call_errors.gd")
const GdhPaths = preload("runtime_paths.gd")
const GdhRead = preload("reading.gd")
const GdhSays = preload("runtime_says.gd")
const GdhScreen = preload("runtime_screen.gd")
const GdhValues = preload("runtime_values.gd")
const GdhWords = preload("runtime_words.gd")
const FIND_LIMIT: int = 100
const FILTERS: PackedStringArray = ["class", "script", "name", "group", "says"]
const LIMIT_CEILING: int = 5000

var _host: Node
var _values: GdhValues


func _init(host: Node, values: GdhValues) -> void:
	_host = host
	_values = values


func get_tree(params: Dictionary) -> Dictionary:
	var root_path: String = str(params.get("root", "/root"))
	var max_depth: int = GdhRead.as_int(params.get("depth", 3), 3)
	var include_properties: bool = GdhRead.as_bool(params.get("include_properties", false))
	var named: Array[String] = []
	var listed: Variant = params.get("properties", [])
	if listed is Array:
		for each: Variant in listed:
			named.append(str(each))
	else:
		return { "type": "error", "message": "properties must be a list of property names" }

	var reached: Dictionary = GdhValues.node_at(_host.get_tree().root, root_path)
	if reached.has("message"):
		return reached
	var root: Node = reached["node"]

	var scene: Node = _host.get_tree().current_scene
	var showing: Variant = null
	if scene != null:
		showing = { "path": str(scene.get_path()), "file": scene.scene_file_path }
	return {
		"type": "tree",
		"root": _serialize_node_tree(root, 0, max_depth, include_properties, named),
		"current_scene": showing,
	}


func find_nodes(params: Dictionary) -> Dictionary:
	var find: GdhFind = GdhFind.new(params)
	var refused: Dictionary = _find_refusal(find)
	if refused.has("message"):
		return refused

	var reached: Dictionary = GdhValues.node_at(_host.get_tree().root, find.root_path)
	if reached.has("message"):
		return reached
	var root: Node = reached["node"]
	_walk_find(root, find)
	return _find_answer(find)


func _find_refusal(find: GdhFind) -> Dictionary:
	if find.limit < 1 or find.limit > LIMIT_CEILING:
		return {
			"type": "error",
			"message": "limit is from 1 to %d, and %d was asked for" % [LIMIT_CEILING, find.limit],
		}

	if not _anything_asked(find.wanted):
		return {
			"type": "error", "message": "find_nodes needs at least one of " + ", ".join(FILTERS),
		}
	if not find.wanted["name"].is_empty() and find.names.is_empty():
		var bars_only: String = (
			'name "%s" is only bars, so it names no node. Write the names between them'
		)
		return { "type": "error", "message": bars_only % find.wanted["name"] }
	return {}


func _walk_find(root: Node, find: GdhFind) -> void:
	var pending: Array[Node] = [root]
	while not pending.is_empty():
		var node: Node = pending.pop_front()
		if _tally(node, find):
			break
		var children: Array[Node] = node.get_children(true)
		for index: int in range(children.size() - 1, -1, -1):
			pending.push_front(children[index])


func _tally(node: Node, find: GdhFind) -> bool:
	var rest: bool = _matches_apart_from_name(node, find.wanted)
	if rest and _named(node, find.names):
		return _tally_match(node, find)
	if rest and _contains_any(str(node.name), find.plain_names):
		if find.include_hidden or GdhScreen.readable(node):
			find.nearly += 1
		else:
			find.nearly_hidden += 1
	elif (
		not find.widened_says.is_empty()
		and _named(node, find.names)
		and _matches_apart_from_name(node, find.widened)
	):
		if find.include_hidden or GdhScreen.readable(node):
			find.nearly_said += 1
		else:
			find.nearly_said_hidden += 1
	return false


func _tally_match(node: Node, find: GdhFind) -> bool:
	if not find.include_hidden and not GdhScreen.shown(node):
		find.hidden += 1
	elif not find.include_hidden and not GdhScreen.in_view(node):
		find.out_of_view += 1
	elif find.found.size() >= find.limit:
		find.truncated = true
		return true
	else:
		find.found.append(_found(node, find.wanted_property))
		find.found_nodes.append(node)
	return false


func _find_answer(find: GdhFind) -> Dictionary:
	var answer: Dictionary = {
		"type": "nodes",
		"count": find.found.size(),
		"truncated": find.truncated,
		"nodes": find.found,
	}
	var notes: Array[String] = []
	for line: String in [_copies_note(find, answer), _near_name_note(find), _near_says_note(find)]:
		if not line.is_empty():
			notes.append(line)
	notes.append_array(_left_out_notes(find, answer))
	if not notes.is_empty():
		answer["note"] = ". ".join(notes) + "."
	return answer


func _copies_note(find: GdhFind, answer: Dictionary) -> String:
	var found: Array[Dictionary] = find.found
	var copies: int = 0
	for index: int in range(find.found_nodes.size()):
		var at: int = -1
		for original: Node in GdhWords.copied_through(find.found_nodes[index]):
			var matched: int = find.found_nodes.find(original)
			if matched != -1:
				at = matched
		if at != -1:
			found[index]["copyOf"] = found[at]["path"]
			copies += 1
	if copies == 0:
		return ""
	answer["distinct"] = found.size() - copies
	return (
		(
			"%d of the %d matches %s drawn under a match saying the same words, as an "
			+ "outline or a glow is drawn, and %s it under copyOf: %d distinct"
		)
		% [
			copies,
			found.size(),
			"is a copy" if copies == 1 else "are copies",
			"names" if copies == 1 else "name",
			found.size() - copies,
		]
	)


func _near_name_note(find: GdhFind) -> String:
	if not find.found.is_empty() or find.nearly + find.nearly_hidden == 0:
		return ""
	var named_near: int = find.nearly if find.nearly > 0 else find.nearly_hidden
	var holding: String = "names contain" if named_near > 1 else "name contains"
	var near_words: Array[String] = []
	for named: String in find.plain_names:
		near_words.append('"%s"' % named)
	var opened: Array[String] = []
	for named: String in find.names:
		opened.append("*%s*" % named if GdhSays.is_plain(named) else named)
	return (
		(
			"name is matched as a glob against the whole name. %d %snode %s %s, which "
			+ '"%s"%s would find'
		)
		% [
			named_near,
			"" if find.nearly > 0 else "hidden or out-of-view ",
			holding,
			" or ".join(PackedStringArray(near_words)),
			GdhSays.joined_at_bars(opened),
			"" if find.nearly > 0 else " with includeHidden true",
		]
	)


func _near_says_note(find: GdhFind) -> String:
	if not find.found.is_empty() or find.nearly_said + find.nearly_said_hidden == 0:
		return ""
	var said_near: int = find.nearly_said if find.nearly_said > 0 else find.nearly_said_hidden
	return (
		(
			"says with a wildcard is matched as a glob against a node\'s whole text. "
			+ '"%s"%s would find %d %snode%s'
		)
		% [
			find.widened_says,
			"" if find.nearly_said > 0 else " with includeHidden true",
			said_near,
			"" if find.nearly_said > 0 else "hidden or out-of-view ",
			"" if said_near == 1 else "s",
		]
	)


func _left_out_notes(find: GdhFind, answer: Dictionary) -> Array[String]:
	var notes: Array[String] = []
	if find.hidden > 0:
		answer["hidden"] = find.hidden
		notes.append(
			(
				"%d matching node%s hidden and left out. includeHidden true answers with them too"
				% [find.hidden, "" if find.hidden == 1 else "s"]
			)
		)
	if find.out_of_view > 0:
		answer["out_of_view"] = find.out_of_view
		notes.append(
			(
				(
					"%d matching node%s drawn outside the viewport or scrolled out of a "
					+ "ScrollContainer and left out. includeHidden true answers with them too"
				)
				% [find.out_of_view, "" if find.out_of_view == 1 else "s"]
			)
		)
	return notes


func _found(node: Node, wanted_property: String) -> Dictionary:
	var entry: Dictionary = _serialize_node(node, false)
	if wanted_property.is_empty():
		return entry
	entry["property"] = wanted_property
	var made: GdhCallErrors.GdhCollected = GdhCallErrors.new_collected()
	var before: GdhCallErrors.GdhCollected = GdhCallErrors.bind(made)
	_read_found(entry, node, wanted_property)
	var _rebound: GdhCallErrors.GdhCollected = GdhCallErrors.bind(before)
	GdhCallErrors.attach(entry, made)
	return entry


func _read_found(entry: Dictionary, node: Node, wanted_property: String) -> void:
	var reached: Dictionary = GdhPaths.walk_to(node, str(entry["path"]), wanted_property)
	if reached.has("message"):
		entry["has_property"] = false
		return
	var holder: Variant = reached["holder"]
	var named: String = reached["name"]
	var has: bool = GdhPaths.can_read(holder, named)
	entry["has_property"] = has
	if has:
		entry["value"] = _values.serialize(GdhPaths.read_under(holder, named))
	elif GdhCallErrors.reads_only():
		GdhCallErrors.note(GdhPaths.nothing_under(holder, named, str(reached["called"])))


static func _anything_asked(wanted: Dictionary[String, String]) -> bool:
	for filter: String in wanted:
		if not wanted[filter].is_empty():
			return true
	return false


static func _named(node: Node, names: Array[String]) -> bool:
	if names.is_empty():
		return true
	var called: String = str(node.name)
	for pattern: String in names:
		if called.matchn(pattern):
			return true
	return false


static func _contains_any(called: String, words: Array[String]) -> bool:
	for word: String in words:
		if called.containsn(word):
			return true
	return false


func _matches_apart_from_name(node: Node, wanted: Dictionary[String, String]) -> bool:
	if not wanted["group"].is_empty() and not node.is_in_group(wanted["group"]):
		return false
	if not wanted["says"].is_empty() and not GdhSays.says(node, wanted["says"]):
		return false
	var script: Variant = node.get_script()
	if not wanted["script"].is_empty():
		if not script is Script:
			return false
		var attached: Script = script
		if attached.resource_path != wanted["script"]:
			return false
	if not wanted["class"].is_empty() and not node.is_class(wanted["class"]):
		if not script is Script:
			return false
		var attached: Script = script
		if not _script_is(attached, wanted["class"]):
			return false
	return true


static func _script_is(attached: Script, wanted: String) -> bool:
	var walk: Script = attached
	while walk != null:
		if walk.get_global_name() == wanted:
			return true
		walk = walk.get_base_script()
	return false


func _serialize_node_tree(
	node: Node, depth: int, max_depth: int, include_properties: bool, named: Array[String]
) -> Dictionary:
	var result: Dictionary = _serialize_node(node, include_properties)
	if not named.is_empty():
		var made: GdhCallErrors.GdhCollected = GdhCallErrors.new_collected()
		var before: GdhCallErrors.GdhCollected = GdhCallErrors.bind(made)
		result["properties"] = _named_properties_of(node, str(result["path"]), named)
		var _rebound: GdhCallErrors.GdhCollected = GdhCallErrors.bind(before)
		GdhCallErrors.attach(result, made)

	if depth < max_depth:
		var children: Array = []
		for child: Node in node.get_children(true):
			children.append(
				_serialize_node_tree(child, depth + 1, max_depth, include_properties, named)
			)
		result["children"] = children
	else:
		var below: int = node.get_child_count(true)
		if below > 0:
			result["children_not_shown"] = below

	return result


func _named_properties_of(node: Node, path: String, named: Array[String]) -> Dictionary:
	var properties: Dictionary = {}
	for wanted: String in named:
		var reached: Dictionary = GdhPaths.walk_to(node, path, wanted)
		if reached.has("message"):
			continue
		var holder: Variant = reached["holder"]
		var name: String = reached["name"]
		if GdhPaths.can_read(holder, name):
			properties[wanted] = _values.serialize(GdhPaths.read_under(holder, name))
		elif GdhCallErrors.reads_only():
			GdhCallErrors.note(GdhPaths.nothing_under(holder, name, str(reached["called"])))
	return properties


func _serialize_node(node: Node, include_properties: bool) -> Dictionary:
	var result: Dictionary = {
		"name": node.name, "type": node.get_class(), "path": str(node.get_path()),
	}

	var script: Variant = node.get_script()
	if script is Script:
		var attached: Script = script
		result["script"] = attached.resource_path

	if include_properties:
		var properties: Dictionary = {}
		for prop: Dictionary in node.get_property_list():
			if prop["usage"] & (PROPERTY_USAGE_STORAGE | PROPERTY_USAGE_SCRIPT_VARIABLE):
				var property_name: String = prop["name"]
				if not property_name.begins_with("_"):
					properties[property_name] = _values.serialize(node.get(property_name))
		result["properties"] = properties

	return result


class GdhFind:
	extends RefCounted

	var root_path: String
	var wanted: Dictionary[String, String] = {}
	var wanted_property: String
	var include_hidden: bool
	var limit: int
	var names: Array[String]
	var plain_names: Array[String] = []
	var widened_says: String
	var widened: Dictionary[String, String] = {}
	var found: Array[Dictionary] = []
	var found_nodes: Array[Node] = []
	var truncated: bool = false
	var nearly: int = 0
	var nearly_said: int = 0
	var nearly_hidden: int = 0
	var nearly_said_hidden: int = 0
	var hidden: int = 0
	var out_of_view: int = 0

	func _init(params: Dictionary) -> void:
		root_path = str(params.get("root", "/root"))
		for filter: String in FILTERS:
			wanted[filter] = str(params.get(filter, ""))
		wanted_property = str(params.get("property", ""))
		include_hidden = GdhRead.as_bool(params.get("include_hidden", true), true)
		limit = GdhRead.as_int(params.get("limit", FIND_LIMIT), FIND_LIMIT)
		if not wanted["script"].is_empty() and not wanted["script"].begins_with("res://"):
			wanted["script"] = "res://" + wanted["script"]
		names = GdhSays.split_at_bars(wanted["name"])
		for named: String in names:
			if GdhSays.is_plain(named):
				plain_names.append(named)
		widened_says = GdhSays.widened(wanted["says"])
		for filter: String in wanted:
			widened[filter] = widened_says if filter == "says" else wanted[filter]
