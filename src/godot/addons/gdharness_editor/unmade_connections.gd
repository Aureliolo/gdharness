@tool
extends RefCounted

const GdhUnmadeConnections = preload("unmade_connections.gd")
const GdhDiskPaths = preload("disk_paths.gd")
const GdhEditorFiles = preload("editor_files.gd")

static var unmade_note: String = ""

var entries: Array[Dictionary] = []


# Assigned here: an outside assignment marks this script changed in the editor, and every save then
# reloads it.
static func clear_note() -> void:
	unmade_note = ""


static func take_unmade_note() -> String:
	var note: String = unmade_note
	unmade_note = ""
	return note


# Object.connect refuses a callable that binds or unbinds unless its target has the method.
static func found(root: Node, state: SceneState) -> Array[Dictionary]:
	var unmade: Array[Dictionary] = []
	for index: int in state.get_connection_count():
		var from: NodePath = state.get_connection_source(index)
		var to: NodePath = state.get_connection_target(index)
		var signal_name: StringName = state.get_connection_signal(index)
		var method: StringName = state.get_connection_method(index)
		var source: Node = root.get_node_or_null(from)
		var target: Node = root.get_node_or_null(to)
		var kind: String = "method"
		if source == null or target == null:
			kind = "node"
		elif not source.has_signal(signal_name):
			kind = "signal"
		else:
			var made: bool = false
			for conn: Dictionary in source.get_signal_connection_list(signal_name):
				var callable: Callable = conn.get("callable", Callable())
				if callable.get_object() == target and callable.get_method() == method:
					made = true
					break
			if made:
				continue
		unmade.append(
			{
				"kind": kind,
				"source": source,
				"target": target,
				"sourceGone": source == null,
				"targetGone": target == null,
				"from": str(from),
				"signal": str(signal_name),
				"to": str(to),
				"method": str(method),
				"flags": state.get_connection_flags(index),
				"binds": state.get_connection_binds(index),
				"unbinds": state.get_connection_unbinds(index),
			}
		)
	return unmade


func drop(from: String, signal_name: String, to: String, method: String) -> Dictionary:
	for index: int in entries.size():
		var held: Dictionary = entries[index]
		var ends: Array = [held["from"], held["signal"], held["to"], held["method"]]
		if ends == [from, signal_name, to, method]:
			entries.remove_at(index)
			return held
	return {}


func connection_lines(root: Node) -> PackedStringArray:
	var written: PackedStringArray = []
	var still: Array[Dictionary] = []
	for held: Dictionary in entries:
		var ends: Array[Node] = []
		var paths: Array[String] = []
		if not _ends(root, held, ends, paths):
			continue
		var from: String = paths[0]
		var to: String = paths[1]
		var bound: PackedStringArray = _bound(held)
		var _added: bool = written.append(_line(held, from, to) + "]")
		var named_from: String = str(ends[0].name) if ends[0] == root else from
		var named_to: String = str(ends[1].name) if ends[1] == root else to
		held["said"] = (
			"%s.%s to %s.%s%s"
			% [
				named_from,
				held["signal"],
				named_to,
				held["method"],
				"" if bound.is_empty() else " with " + " and ".join(bound),
			]
		)
		held["lacks"] = _lacks(held, named_from, named_to, [from, to])
		still.append(held)
	entries = still
	return written


static func _ends(root: Node, held: Dictionary, ends: Array[Node], paths: Array[String]) -> bool:
	for end: String in ["source", "target"]:
		if held[end + "Gone"]:
			ends.append(null)
			paths.append(str(held["from" if end == "source" else "to"]))
			continue
		var held_end: Variant = held[end]
		if not is_instance_valid(held_end) or not held_end is Node:
			return false
		var node: Node = held_end
		if node != root and not root.is_ancestor_of(node):
			return false
		ends.append(node)
		paths.append(str(root.get_path_to(node)))
	return true


static func _bound(held: Dictionary) -> PackedStringArray:
	var bound: PackedStringArray = []
	var unbinds: int = held["unbinds"]
	if unbinds > 0:
		var _unbinding: bool = bound.append("unbinds %d" % unbinds)
	var binds: Array = held["binds"]
	if not binds.is_empty():
		var _binding: bool = bound.append("binds " + var_to_str(binds))
	return bound


static func _line(held: Dictionary, from: String, to: String) -> String:
	var line: String = (
		'[connection signal="%s" from="%s" to="%s" method="%s"'
		% [
			str(held["signal"]).c_escape(),
			from.c_escape(),
			to.c_escape(),
			str(held["method"]).c_escape(),
		]
	)
	var flags: int = held["flags"]
	if flags != Object.CONNECT_PERSIST:
		line += " flags=%d" % flags
	var unbinds: int = held["unbinds"]
	if unbinds > 0:
		line += " unbinds=%d" % unbinds
	var binds: Array = held["binds"]
	if not binds.is_empty():
		line += " binds= " + var_to_str(binds)
	return line


static func _lacks(
	held: Dictionary, named_from: String, named_to: String, ends: Array[String]
) -> String:
	match str(held["kind"]):
		"method":
			return "%s has no method %s" % [named_to, held["method"]]
		"signal":
			return "%s has no signal %s" % [named_from, held["signal"]]
	var absent: PackedStringArray = []
	if held["sourceGone"]:
		var _source_named: bool = absent.append(ends[0])
	if held["targetGone"]:
		var _target_named: bool = absent.append(ends[1])
	return "%s is not in the scene" % " and ".join(absent)


func named() -> String:
	var said: PackedStringArray = []
	var lacking: PackedStringArray = []
	for held: Dictionary in entries:
		var _said: bool = said.append(str(held["said"]))
		var _added: bool = lacking.append(str(held["lacks"]))
	return (
		"%s the engine cannot make as it loads the scene, %s, since %s"
		% [
			"a connection" if entries.size() == 1 else "connections",
			"; ".join(said),
			", ".join(lacking),
		]
	)


func remedy() -> String:
	var said: PackedStringArray = []
	if entries.any(func(held: Dictionary) -> bool: return held["kind"] == "method"):
		var _method: bool = said.append(
			(
				"The engine connects a signal that binds or unbinds arguments only to a method its "
				+ "target has: add the method to the target's script, or scene_signal disconnect "
				+ "takes the connection out."
			)
		)
	if entries.any(func(held: Dictionary) -> bool: return held["kind"] != "method"):
		var _other: bool = said.append(
			(
				"The engine connects only a signal its source declares, between nodes the scene "
				+ "has: add the signal or the node, or scene_signal disconnect takes the "
				+ "connection out."
			)
		)
	return " ".join(said)


func _waits() -> String:
	if entries.all(func(held: Dictionary) -> bool: return held["kind"] == "method"):
		return "the method exists"
	return "what they name exists"


func keep(path: String, lines: PackedStringArray) -> String:
	var saved: String = FileAccess.get_file_as_string(path)
	var file: FileAccess = FileAccess.open(GdhDiskPaths.written_at(path), FileAccess.WRITE)
	if file == null:
		return (
			"%s was saved without %s, and could not be opened again to put it back: %s"
			% [path, named(), error_string(FileAccess.get_open_error())]
		)
	var joined: String = "\n".join(lines) + "\n"
	var _stored: bool = file.store_string(
		saved + joined if saved.contains("\n[connection ") else saved + "\n" + joined
	)
	file.close()
	GdhEditorFiles.refresh(path)
	unmade_note = (
		"%s holds %s. This write kept %s as the file held %s, and %s nothing until %s. %s"
	) % [
		path,
		named(),
		"it" if entries.size() == 1 else "them",
		"it" if entries.size() == 1 else "them",
		"it does" if entries.size() == 1 else "they do",
		_waits(),
		remedy(),
	]
	return ""


func rejoin(crossing: Array[Dictionary], instance: Node) -> void:
	for held: Dictionary in crossing:
		for end: String in ["source", "target"]:
			if held.has(end + "Below"):
				held[end] = instance.get_node_or_null(NodePath(str(held[end + "Below"])))
		entries.append(held)


func divide(top: Node, branch: GdhUnmadeConnections) -> Array[Dictionary]:
	var crossing: Array[Dictionary] = []
	var still: Array[Dictionary] = []
	for held: Dictionary in entries:
		var source_in: bool = _within(held["source"], top)
		var target_in: bool = _within(held["target"], top)
		if source_in and target_in:
			branch.entries.append(held)
			continue
		if not source_in and not target_in:
			still.append(held)
			continue
		var end: String = "source" if source_in else "target"
		var below: Node = held[end]
		held[end + "Below"] = str(top.get_path_to(below))
		crossing.append(held)
	entries = still
	return crossing


static func _within(held: Variant, top: Node) -> bool:
	if not is_instance_valid(held) or not held is Node:
		return false
	var node: Node = held
	return node == top or top.is_ancestor_of(node)
