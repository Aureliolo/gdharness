@tool
extends "opened_scene.gd"

const GdhSame = preload("same_values.gd")
const PUTTING_BACK_PASSES: int = 4
const PROPERTY_NAME_MASK: int = (1 << 30) - 1
const NODE_MADE_ELSEWHERE: int = 0x7fffffff
const NAMED_BY_PATH: int = 1 << 30

static var scripts_changed: bool = false

var restored_by_write: Dictionary = {}
var _engine_kept: Dictionary = {}
var _filed: Dictionary = {}


static func note_scripts_changed() -> void:
	scripts_changed = true


func settle() -> String:
	if Engine.is_editor_hint():
		return ""
	var packed: PackedScene = PackedScene.new()
	var packing: Error = packed.pack(root)
	if packing != OK:
		return "Failed to pack %s: %s" % [path, error_string(packing)]
	return _settled(packed)[1]


func _settled(packed: PackedScene) -> Array:
	var current: PackedScene = packed
	var left: Array[Array] = []
	for put_back: int in PUTTING_BACK_PASSES + 1:
		var stray: Array[Array] = _strays(current.get_state())
		var moved: Array[Array] = _moved_by_scripts()
		if stray.is_empty() and moved.is_empty():
			return [current, ""]
		if put_back == PUTTING_BACK_PASSES:
			left = stray
			left.append_array(moved)
			break
		for found: Array in stray:
			var node: Node = found[0]
			var name: String = found[1]
			var wanted: Variant = found[3] if found[2] else unset_value(node, name)
			var held: Variant = node.get(name)
			GdhHeadlessCheck.restore(node, name, wanted)
			if GdhHeadlessCheck.kept_by_engine(node, name, wanted, held):
				_engine_kept["%d:%s" % [node.get_instance_id(), name]] = true
		for found: Array in moved:
			var node: Node = found[0]
			var before: Dictionary = _before[node.get_instance_id()]
			var restored: Dictionary = restored_by_write.get_or_add(node.get_instance_id(), {})
			for name: String in found[1]:
				GdhHeadlessCheck.restore(
					node, name, before.get(name, GdhHeadlessCheck.default_of(node, name))
				)
				restored[name] = true
		current = PackedScene.new()
		var packing: Error = current.pack(root)
		if packing != OK:
			return [null, "Failed to pack %s: %s" % [path, error_string(packing)]]
	var first: Array = left[0]
	var stray_node: Node = first[0]
	var named: String = str(first[1])
	if first[1] is Array:
		var names: Array = first[1]
		named = str(names[0])
	scripts_changed = named != "script"
	return [null, _stray_text(stray_node, named)]


func _moved_by_scripts() -> Array[Array]:
	var moved: Array[Array] = []
	for key: Variant in _asked:
		var id: int = key
		var node: Node = instance_from_id(id) as Node
		if node == null or not root.is_ancestor_of(node) and node != root:
			continue
		var on: Dictionary = _asked[id]
		if not GdhHeadlessCheck.through_script(node, on):
			continue
		var before: Dictionary = _before[id]
		var changed: Array[String] = GdhHeadlessCheck.differing(node, before, on)
		changed = changed.filter(func(name: String) -> bool: return not _unsaved(node, name))
		if not changed.is_empty():
			moved.append([node, changed])
	return moved


func _strays(state: SceneState) -> Array[Array]:
	var stray: Array[Array] = []
	for index: int in state.get_node_count():
		var node: Node = _node_at(str(state.get_node_path(index)))
		if node == null:
			continue
		var id: int = node.get_instance_id()
		if _asked.has(id):
			continue
		var filed: Dictionary = _filed.get(id, _filed.get(_copied_from.get(id, 0), {}))
		if (
			not GdhHeadlessCheck.untooled(node.get_script())
			and not GdhHeadlessCheck.untooled(filed.get("script"))
		):
			continue
		var stored: Dictionary = _stored_at(state, index)
		var names: Dictionary = filed.duplicate()
		names.merge(stored)
		for key: Variant in names:
			var name: String = str(key)
			var held: bool = filed.has(name)
			if held == stored.has(name) and (not held or GdhSame.same(stored[name], filed[name])):
				continue
			if not held and (GdhHeadlessCheck.at_default(node, name) or _unsaved(node, name)):
				continue
			if held and not stored.has(name) and GdhSame.same(node.get(name), filed[name]):
				continue
			if _engine_kept.has("%d:%s" % [id, name]):
				continue
			stray.append([node, name, held, filed.get(name)])
	return stray


func _unsaved(node: Node, name: String) -> bool:
	var id: int = node.get_instance_id()
	var on: Dictionary = _asked.get(id, {})
	var filed: Dictionary = _filed.get(id, _filed.get(_copied_from.get(id, 0), {}))
	return (
		not on.has(name)
		and not filed.has(name)
		and GdhHeadlessCheck.left_out_by_editor(node, name)
	)


func _leave_out_unsaved(packed: PackedScene) -> String:
	var bundled: Dictionary = packed.get("_bundled")
	var names: PackedStringArray = bundled["names"]
	var nodes: PackedInt32Array = bundled["nodes"]
	var state: SceneState = packed.get_state()
	var entries: Array[PackedInt32Array] = []
	var emptied: Dictionary[int, bool] = {}
	var left_out: bool = false
	var at: int = 0
	for index: int in state.get_node_count():
		var node: Node = _node_at(str(state.get_node_path(index)))
		var entry: PackedInt32Array = nodes.slice(at, at + 5)
		var listed: int = nodes[at + 5]
		at += 6
		var properties: PackedInt32Array = []
		var count: int = 0
		for _property: int in listed:
			var name: String = names[nodes[at] & PROPERTY_NAME_MASK]
			if node != null and _unsaved(node, name):
				left_out = true
			else:
				properties.append_array(nodes.slice(at, at + 2))
				count += 1
			at += 2
		var groups: int = nodes[at]
		var _counted: bool = entry.append(count)
		entry.append_array(properties)
		entry.append_array(nodes.slice(at, at + 1 + groups))
		at += 1 + groups
		if index > 0 and listed > 0 and count == 0 and groups == 0:
			if entry[2] == NODE_MADE_ELSEWHERE and entry[4] == -1:
				emptied[index] = true
		entries.append(entry)
	if not left_out:
		return ""
	var conns: PackedInt32Array = bundled["conns"]
	for entry: PackedInt32Array in entries:
		var _parent: bool = emptied.erase(entry[0])
		var _owner: bool = emptied.erase(entry[1])
	at = 0
	for _connection: int in GdhRead.as_int(bundled["conn_count"]):
		var _from: bool = emptied.erase(conns[at])
		var _to: bool = emptied.erase(conns[at + 1])
		at += 7 + conns[at + 5]
	var placed: Array[int] = []
	var laid: PackedInt32Array = []
	var ids: PackedInt32Array = bundled["node_ids"]
	var laid_ids: PackedInt32Array = []
	for index: int in entries.size():
		placed.append(index - placed.count(-1) if not emptied.has(index) else -1)
		if emptied.has(index):
			continue
		var entry: PackedInt32Array = entries[index]
		entry[0] = _placed_at(placed, entry[0])
		entry[1] = _placed_at(placed, entry[1])
		laid.append_array(entry)
		if index < ids.size():
			var _id: bool = laid_ids.append(ids[index])
	at = 0
	for _connection: int in GdhRead.as_int(bundled["conn_count"]):
		conns[at] = _placed_at(placed, conns[at])
		conns[at + 1] = _placed_at(placed, conns[at + 1])
		at += 7 + conns[at + 5]
	bundled["nodes"] = laid
	bundled["node_count"] = entries.size() - emptied.size()
	bundled["node_ids"] = laid_ids
	bundled["conns"] = conns
	packed.set("_bundled", bundled)
	return ""


static func _placed_at(placed: Array[int], named: int) -> int:
	if named < 0 or named & NAMED_BY_PATH != 0 or named >= placed.size():
		return named
	return placed[named]


func _stray_text(node: Node, name: String) -> String:
	var at: String = str(root.name) if node == root else path_of(node)
	if name == "script":
		return (
			(
				(
					"the script of %s did not start when a headless engine instanced %s, so the "
					+ "node would be saved without it. The engine's messages give its errors. "
				)
				% [at, path]
			)
			+ GdhHeadlessCheck.REMEDY
		)
	return (
		(
			(
				"%s.%s would be saved differently from what %s holds, and the call did not ask for "
				+ "it: the scene's scripts ran when a headless engine instanced it, as they do in "
				+ "the game and not in an editor. "
			)
			% [at, name, path]
		)
		+ GdhHeadlessCheck.REMEDY
	)


func _headless_packed(packed: PackedScene) -> Array:
	var settled: Array = _settled(packed)
	if not str(settled[1]).is_empty():
		return [null, "Nothing was written: " + str(settled[1])]
	var settled_pack: PackedScene = settled[0]
	var unleft: String = _leave_out_unsaved(settled_pack)
	if not unleft.is_empty():
		return [null, "Nothing was written: " + unleft]
	if not path.ends_with(".tscn") and _holds_scripted_embedded():
		var binary: String = (
			"Nothing was written: %s is a binary scene holding an embedded resource with a "
			+ "script that is not a tool, and what that script changed when a headless engine "
			+ "loaded it cannot be told apart from the file here. "
		)
		return [null, binary % path + GdhHeadlessCheck.REMEDY]
	return [settled_pack, ""]


func _holds_scripted_embedded() -> bool:
	var seen: Dictionary = {}
	var nodes: Array[Node] = [root]
	while not nodes.is_empty():
		var node: Node = nodes.pop_back()
		if GdhHeadlessCheck.holds_scripted_embedded(node, seen):
			return true
		nodes.append_array(node.get_children())
	return false
