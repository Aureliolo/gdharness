@tool
extends "scene_settling.gd"

const GdhDiskPaths = preload("disk_paths.gd")
const GdhEditorFiles = preload("editor_files.gd")
const GdhMissingResources = preload("missing_resources.gd")
const GdhSceneSaving = preload("scene_saving.gd")
const GdhStaleParameters = preload("stale_parameters.gd")
const GdhUnmadeConnections = preload("unmade_connections.gd")
const GdhSceneFile = preload("scene_file.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhSceneFileReads = preload("scene_file_reads.gd")
const GdhSerialisation = preload("serialisation.gd")

static var also_saved: Array[Dictionary] = []
static var batched: GdhSceneFile = null

var written_pack: PackedScene = null
var held_pack: PackedScene = null
var follows: Array[Array] = []
var _borrowed: bool = false
var _checked_pack: PackedScene = null
var _opened_with: Dictionary = {}
var _text: String = ""
var _opened_sha: String = ""
var _opened_at: String = ""
var _held_ids: Dictionary = {}
var _retyped_ids: Dictionary = {}
var _loaded: Dictionary = {}
var _removed: Dictionary = {}
var unmade: GdhUnmadeConnections = GdhUnmadeConnections.new()


# Assigned here: an outside assignment marks this script changed in the editor, and every save then
# reloads it.
static func clear_call_notes() -> void:
	batched = null
	also_saved.clear()
	GdhUnmadeConnections.clear_note()


# The editor's own nodes, unsaved changes and all. They stay the editor's, so close leaves them.
func hold(scene_path: String) -> Dictionary:
	path = scene_path
	if not GdhEditorFiles.editor_serves():
		return { "ok": false, "error": GdhSceneFileReads.NEEDS_EDITOR }
	for open_root: Node in EditorInterface.get_open_scene_roots():
		if open_root.scene_file_path == scene_path:
			root = open_root
	if root == null:
		return {
			"ok": false,
			"error":
			(
				"%s is not open in the editor, so there is nothing unsaved to read: leave from out "
				+ "to read the saved file, or open it in the editor first."
			)
			% scene_path,
		}
	_borrowed = true
	held_pack = PackedScene.new()
	var packing: Error = held_pack.pack(root)
	if packing != OK:
		return refuse("Failed to pack %s: %s" % [scene_path, error_string(packing)])
	_state = held_pack.get_state()
	_base_paths = makers(_state)
	return {}


func hold_copy(scene_path: String) -> Dictionary:
	var refused: Dictionary = hold(scene_path)
	if refused.is_empty():
		root = held_pack.instantiate(PackedScene.GEN_EDIT_STATE_INSTANCE)
		_borrowed = false
	return refused


static func batch(scene: GdhSceneFile) -> void:
	batched = scene


func open(scene_path: String, for_writing: bool) -> Dictionary:
	path = scene_path
	if not FileAccess.file_exists(path):
		return {
			"ok": false,
			"error": GdhFileWalk.new().with_nearest_files("Scene not found: " + path, path),
		}
	if for_writing:
		var barred: String = _barred_from_writing()
		if not barred.is_empty():
			return { "ok": false, "error": barred }
	var failed: GdhHeadlessCheck.GdhParseErrors = GdhHeadlessCheck.GdhParseErrors.new()
	var packed: PackedScene = _load_packed(for_writing, failed)
	if packed == null:
		return { "ok": false, "error": "Failed to load %s as a scene" % path }
	if root == null:
		return { "ok": false, "error": "Failed to instantiate " + path }
	if not Engine.is_editor_hint():
		_unhold_placeholders()
	_state = packed.get_state()
	_base_paths = makers(_state)
	if for_writing:
		unmade.entries = GdhUnmadeConnections.found(root, _state)
	_note_filed(for_writing)
	if for_writing and not GdhEditorFiles.editor_serves():
		var moved: PackedStringArray = _missing_on_open()
		if not moved.is_empty():
			note_scripts_changed()
			return refuse(
				(
					"Nothing was written: %s holds %s, which %s not in the scene once %s. %s"
					% [
						path,
						", ".join(moved),
						"is" if moved.size() == 1 else "are",
						_instanced_said(),
						_scripts_ran_said(true),
					]
				)
			)
	_note_loaded(root)
	if not Engine.is_editor_hint():
		var unsettled: String = _unsettled_on_open(for_writing, failed)
		if not unsettled.is_empty():
			return refuse(("Nothing was written: " if for_writing else "Not read: ") + unsettled)
	return {}


func _barred_from_writing() -> String:
	var stored: String = GdhDiskPaths.stored_as(path)
	if not stored.is_empty():
		return "%s is stored as %s. Name it as stored." % [path, stored]
	_opened_sha = FileAccess.get_sha256(path)
	_opened_at = path
	var held_back: String = GdhEditorFiles.unsaved_in_editor(path)
	if not held_back.is_empty():
		return held_back
	var as_text: String = FileAccess.get_file_as_string(path) if path.ends_with(".tscn") else ""
	return GdhMissingResources.missing_said(path, as_text, true)


func _load_packed(for_writing: bool, failed: GdhHeadlessCheck.GdhParseErrors) -> PackedScene:
	var watching: bool = for_writing and not Engine.is_editor_hint()
	if watching:
		OS.add_logger(failed)
	var packed: PackedScene = (
		ResourceLoader.load(path, "PackedScene", ResourceLoader.CACHE_MODE_IGNORE) as PackedScene
	)
	if packed != null:
		var held: Array[Array] = GdhHeadlessCheck.embedded_held(packed)
		root = packed.instantiate(PackedScene.GEN_EDIT_STATE_MAIN)
		GdhHeadlessCheck.hold_embedded(held)
	if watching:
		OS.remove_logger(failed)
	return packed


func _note_filed(for_writing: bool) -> void:
	if for_writing or not Engine.is_editor_hint():
		for index: int in _state.get_node_count():
			var node: Node = _node_at(str(_state.get_node_path(index)))
			if node != null:
				_filed[node.get_instance_id()] = _stored_at(_state, index)
		_note_opened(root)


func _missing_on_open() -> PackedStringArray:
	var moved: PackedStringArray = []
	for index: int in _state.get_node_count():
		var at: String = str(_state.get_node_path(index))
		if _node_at(at) == null:
			var _added: bool = moved.append(_relative(at))
	return moved


func _instanced_said() -> String:
	if Engine.is_editor_hint():
		return (
			"it was instanced. A script that is a tool probably moves or frees it as the scene "
			+ "loads, and an editor holds the scene the same way, so change that script first"
		)
	return "a headless engine instanced it"


func _scripts_ran_said(always: bool = false) -> String:
	if Engine.is_editor_hint() or not (always or GdhHeadlessCheck.runs_untooled(_state, {})):
		return ""
	return (
		"The scene's scripts ran when a headless engine instanced it, as they do in the game and "
		+ "not in an editor. "
		+ GdhHeadlessCheck.REMEDY
	)


func _note_loaded(top: Node) -> void:
	_loaded[top.get_instance_id()] = path_of(top)
	for node: Node in top.find_children("*", "", true, true):
		if node.owner == root:
			_loaded[node.get_instance_id()] = path_of(node)


func removed_by_id(id: int) -> void:
	_removed[id] = true


func removed(top: Node) -> void:
	_removed[top.get_instance_id()] = true
	for node: Node in top.find_children("*", "", true, true):
		_removed[node.get_instance_id()] = true


func _dropped() -> PackedStringArray:
	var held: Dictionary = { root.get_instance_id(): true }
	for node: Node in root.find_children("*", "", true, true):
		var above: Node = node.get_parent()
		var in_instance: bool = above.owner != null and above.owner != root
		if node.owner == root and (held.has(above.get_instance_id()) or in_instance):
			held[node.get_instance_id()] = true
	for id: Variant in held.keys():
		held[_copied_from.get(id, 0)] = true
	var gone: PackedStringArray = []
	for id: Variant in _loaded:
		if not held.has(id) and not _removed.has(id):
			var _added: bool = gone.append(str(_loaded[id]))
	return gone


func _under_closed_instances() -> Dictionary:
	var closed: Dictionary = {}
	for node: Node in root.find_children("*", "", true, true):
		if node.owner != root or _removed.has(node.get_instance_id()):
			continue
		var above: Node = node.get_parent()
		while above != root:
			if above.owner != root and not root.is_editable_instance(above.owner):
				var at: String = path_of(above.owner)
				var names: PackedStringArray = closed.get_or_add(at, PackedStringArray())
				var _added: bool = names.append(path_of(node))
				closed[at] = names
				break
			above = above.get_parent()
	return closed


func _closed_instances_said() -> String:
	var closed: Dictionary = _under_closed_instances()
	if closed.is_empty():
		return ""
	var lost: PackedStringArray = []
	for names: PackedStringArray in closed.values():
		lost.append_array(names)
	var where: String = ", ".join(closed.keys())
	return (
		(
			"Nothing was written: saving would leave out %s, which %s added under %s, and Godot "
			+ "saves nothing below an instance that is not marked editable in the scene. Set "
			+ "editableChildren to true on %s first, which keeps them."
		)
		% [", ".join(lost), path, where, where]
	)


func _unsettled_on_open(for_writing: bool, failed: GdhHeadlessCheck.GdhParseErrors) -> String:
	if for_writing:
		_text = FileAccess.get_file_as_string(path)
	var unsettled: String = settle()
	if unsettled.is_empty() and for_writing:
		unsettled = failed.refusal(path)
	return unsettled


func _unhold_placeholders() -> void:
	var held: Array[InstancePlaceholder] = []
	_placeholders_under(root, held)
	var as_text: bool = path.ends_with(".tscn") and not held.is_empty()
	var text: String = FileAccess.get_file_as_string(path) if as_text else ""
	for one: InstancePlaceholder in held:
		var packed: PackedScene = (
			ResourceLoader.load(one.get_instance_path(), "PackedScene") as PackedScene
		)
		var instance: Node = (
			packed.instantiate(PackedScene.GEN_EDIT_STATE_INSTANCE) if packed != null else null
		)
		if instance == null:
			continue
		instance.name = one.name
		var values: Dictionary = one.get_stored_values()
		for key: Variant in values:
			instance.set(str(key), values[key])
		var filed_id: String = GdhSceneSaving.filed_id(
			text,
			GdhSceneSaving.header_of(root.get_path_to(one)),
		)
		one.replace_by(instance, true)
		instance.owner = root
		instance.scene_file_path = one.get_instance_path()
		instance.set_scene_instance_load_placeholder(true)
		if not filed_id.is_empty():
			_held_ids[instance.get_instance_id()] = filed_id
		_repointed(root, one, instance)
		one.free()


func inherits() -> bool:
	return _state != null and _state.get_base_scene_state() != null


func _typed_header(node: Node, type: String) -> String:
	var header: String = '[node name="%s" type="%s"' % [str(node.name).c_escape(), type]
	if node == root:
		return header
	return header + ' parent="%s"' % str(root.get_path_to(node.get_parent())).c_escape()


func _ids_to_keep() -> Dictionary:
	var keep: Dictionary = {}
	for key: Variant in _held_ids:
		var node: Node = instance_from_id(GdhRead.as_int(key)) as Node
		if node != null and root.is_ancestor_of(node):
			keep[GdhSceneSaving.header_of(root.get_path_to(node))] = _held_ids[key]
	for key: Variant in _retyped_ids:
		var node: Node = instance_from_id(GdhRead.as_int(key)) as Node
		if node != null and (node == root or root.is_ancestor_of(node)):
			keep[_typed_header(node, node.get_class())] = _retyped_ids[key]
	return keep


func replace(was: Node, now: Node) -> Array[Dictionary]:
	var text: String = FileAccess.get_file_as_string(path) if path.ends_with(".tscn") else ""
	var header: String = _typed_header(was, was.get_class())
	var filed_id: String = "" if text.is_empty() else GdhSceneSaving.filed_id(text, header)
	var rooted: bool = was == root
	was.replace_by(now, true)
	if rooted:
		root = now
	if not filed_id.is_empty():
		_retyped_ids[now.get_instance_id()] = filed_id
	var unheld: Array[Dictionary] = []
	_repointed(root, was, now, unheld, true)
	copied({ was: now })
	was.free()
	return unheld


func _placeholders_under(top: Node, into: Array[InstancePlaceholder]) -> void:
	for child: Node in top.get_children():
		if child is InstancePlaceholder and child.owner == root:
			into.append(child as InstancePlaceholder)
		else:
			_placeholders_under(child, into)


func _repointed(
	top: Node, was: Node, now: Node, unheld: Array[Dictionary] = [], own: bool = false
) -> void:
	if top.owner == root or top == root:
		var holding: Dictionary[String, String] = _holding(top, was)
		if own and not holding.is_empty():
			asked(top, holding.keys())
		for named: String in holding:
			var fits: bool = is_of(holding[named], now)
			top.set(named, _repointed_value(top.get(named), was, now if fits else null))
			if not fits and own:
				unheld.append({ "nodePath": path_of(top), "property": named })
	for child: Node in top.get_children():
		_repointed(child, was, now, unheld, own)


func _holding(top: Node, was: Node) -> Dictionary[String, String]:
	var holding: Dictionary[String, String] = {}
	for declared: Dictionary in top.get_property_list():
		if not GdhRead.as_int(declared.get("usage", 0)) & PROPERTY_USAGE_STORAGE:
			continue
		var named: String = str(declared["name"])
		var value: Variant = top.get(named)
		if value is Object and value == was:
			holding[named] = str(declared.get("class_name", ""))
		elif value is Array:
			var listed: Array = value
			# Not has(): a typed array raises an engine error for a node it could not hold.
			for item: Variant in listed:
				if is_same(item, was):
					holding[named] = str(listed.get_typed_class_name())
					break
	return holding


static func _repointed_value(value: Variant, was: Node, put: Variant) -> Variant:
	if not value is Array:
		return put
	var held: Array = value
	var listed: Array = held.duplicate()
	for index: int in listed.size():
		if listed[index] == was:
			listed[index] = put
	return listed


static func is_of(type: String, node: Node) -> bool:
	if type.is_empty() or ClassDB.class_exists(type):
		return type.is_empty() or node.is_class(type)
	var attached: Variant = node.get_script()
	var script: Script = attached if attached is Script else null
	while script != null:
		if str(script.get_global_name()) == type:
			return true
		script = script.get_base_script()
	return false


func split_off(top: Node, branch_path: String) -> Array:
	var branch: GdhSceneFile = GdhSceneFile.new()
	branch.root = top
	branch.path = branch_path
	branch._text = _text
	branch._reached = _reached.duplicate()
	var nodes: Array[Node] = [top]
	nodes.append_array(top.find_children("*", "", true, false))
	removed(top)
	for node: Node in nodes:
		var id: int = node.get_instance_id()
		if _filed.has(id):
			branch._filed[id] = _filed[id]
		if _opened_with.has(id):
			branch._opened_with[id] = true
		if _asked.has(id):
			branch._asked[id] = _asked[id]
		if _before.has(id):
			branch._before[id] = _before[id]
	var crossing: Array[Dictionary] = unmade.divide(top, branch.unmade)
	return [branch, crossing]


func refuse(error: String) -> Dictionary:
	close()
	return { "ok": false, "error": error }


func close() -> void:
	if self != batched and root != null and not _borrowed:
		root.free()
		root = null


func kept(saved: Node, loaded: Variant, given: Variant) -> bool:
	if loaded is Node and given is Node:
		var loaded_node: Node = loaded
		var given_node: Node = given
		return str(saved.get_path_to(loaded_node)) == str(root.get_path_to(given_node))
	if loaded is Array and given is Array:
		var loaded_items: Array = loaded
		var given_items: Array = given
		if given_items.any(func(item: Variant) -> bool: return item is Node):
			if loaded_items.size() != given_items.size():
				return false
			for index: int in given_items.size():
				if not kept(saved, loaded_items[index], given_items[index]):
					return false
			return true
	return GdhSame.same(loaded, given)


func stores(at: String, property: String, given: Variant) -> bool:
	if _checked_pack == null:
		return false
	var state: SceneState = _checked_pack.get_state()
	for index: int in state.get_node_count():
		if _relative(str(state.get_node_path(index))) == at:
			var stored: Dictionary = _stored_at(state, index)
			return stored.has(property) and GdhSame.same(stored[property], given)
	return false


func write(check: Callable = Callable()) -> Dictionary:
	if self == batched:
		return _tried(check)
	var unmade_lines: PackedStringArray = unmade.connection_lines(root)
	if not unmade_lines.is_empty() and not path.ends_with(".tscn"):
		return refuse(
			(
				"Nothing was written: %s holds %s, and a binary scene saves only the connections "
				+ "the engine made. %s"
			)
			% [path, unmade.named(), unmade.remedy()]
		)
	var written: Dictionary = _write(check)
	if written.is_empty() and not unmade_lines.is_empty():
		var unkept: String = unmade.keep(path, unmade_lines)
		if not unkept.is_empty():
			return refuse(unkept)
	return written


func _lost_said() -> String:
	var closed: String = _closed_instances_said()
	if not closed.is_empty():
		return closed
	var dropped: PackedStringArray = _dropped()
	if dropped.is_empty():
		return ""
	note_scripts_changed()
	return (
		(
			"Nothing was written: saving would hold fewer nodes than %s did when it was read, "
			+ "and this call removes none of them. Missing: %s. A script that is a tool "
			+ "probably takes them out as the scene loads, and an editor saves the scene the "
			+ "same way, so change that script first. %s"
		)
		% [path, ", ".join(dropped), _scripts_ran_said()]
	)


func _tried(check: Callable) -> Dictionary:
	var checked: Array = _checked(check)
	var packed: PackedScene = checked[0]
	if packed == null:
		return checked[1]
	written_pack = packed
	_state = packed.get_state()
	_was_at.clear()
	return {}


func _checked(check: Callable) -> Array:
	var lost: String = _lost_said()
	if not lost.is_empty():
		return [null, refuse(lost)]
	var packed: PackedScene = PackedScene.new()
	var packing: Error = packed.pack(root)
	if packing != OK:
		return [null, refuse("Failed to pack %s: %s" % [path, error_string(packing)])]
	if not Engine.is_editor_hint():
		var settled: Array = _headless_packed(packed)
		var unsettled: String = str(settled[1])
		if not unsettled.is_empty():
			return [null, refuse(unsettled)]
		packed = settled[0]
	if check.is_valid():
		var failed: String = _failed_check(packed, check)
		if not failed.is_empty():
			return [null, refuse(failed)]
	return [packed, {}]


func _write(check: Callable) -> Dictionary:
	var checked: Array = _checked(check)
	var packed: PackedScene = checked[0]
	if packed == null:
		return checked[1]
	var headless: bool = not Engine.is_editor_hint()
	if path == _opened_at and FileAccess.get_sha256(path) != _opened_sha:
		return refuse(
			(
				"Nothing was written: %s changed on disk after it was read, and saving would write "
				+ "over that change. Ask again to start from the file as it is now."
			)
			% path
		)
	var also: Array[Dictionary] = _also_saved(packed.get_state())
	var keep: Dictionary = _ids_to_keep() if path.ends_with(".tscn") else {}
	close()
	var previous: Variant = null
	if FileAccess.file_exists(path):
		previous = FileAccess.get_file_as_bytes(path)
	written_pack = packed
	var state: SceneState = packed.get_state()
	var values: Array = []
	for index: int in state.get_node_count():
		values.append_array(_stored_at(state, index).values())
	var carried: Dictionary = GdhHeadlessCheck.embedded_in(values, {})
	var written: Dictionary = GdhSceneSaving.save_packed(packed, path, keep)
	if written.is_empty() and not (headless and path.ends_with(".tscn")):
		also_saved.append_array(also)
	elif written.is_empty():
		written = _settled_write(packed, keep, values, carried, previous, also)
	if written.is_empty():
		var unkept: String = GdhStaleParameters.keep(path, previous, carried)
		if not unkept.is_empty():
			return refuse(unkept)
	return written


func _failed_check(packed: PackedScene, check: Callable) -> String:
	var held: Array[Array] = GdhHeadlessCheck.embedded_held(packed)
	var saved: Node = packed.instantiate(PackedScene.GEN_EDIT_STATE_MAIN)
	GdhHeadlessCheck.hold_embedded(held)
	if saved == null:
		return "The packed copy of %s did not instantiate, so nothing was written." % path
	_checked_pack = packed
	var missing: String = str(check.call(saved))
	saved.free()
	if missing.is_empty():
		return ""
	return "Nothing was written: " + missing


func _settled_write(
	packed: PackedScene,
	keep: Dictionary,
	values: Array,
	carried: Dictionary,
	previous: Variant,
	also: Array[Dictionary],
) -> Dictionary:
	var just_saved: GdhHeadlessCheck.GdhSaved = GdhHeadlessCheck.GdhSaved.new(
		path, _text, func() -> Error: return GdhSceneSaving.saved_keeping_ids(packed, path, keep)
	)
	var unkept: String = GdhHeadlessCheck.settle_saved(
		just_saved,
		values,
		null,
		{},
		_reached,
		carried,
	)
	if unkept.is_empty():
		also_saved.append_array(also)
		return {}
	return {
		"ok": false,
		"error": "Nothing was written: " + unkept + GdhHeadlessCheck.put_back(path, previous),
	}


func _also_saved(state: SceneState) -> Array[Dictionary]:
	var noted: Array[Dictionary] = []
	var values: GdhSerialisation = GdhSerialisation.new()
	for index: int in state.get_node_count():
		var node: Node = _node_at(str(state.get_node_path(index)))
		if node == null:
			continue
		var id: int = node.get_instance_id()
		if not _opened_with.has(id):
			continue
		var on: Dictionary = _asked.get(id, {})
		var filed: Dictionary = _filed.get(id, {})
		var stored: Dictionary = _stored_at(state, index)
		var restated: Dictionary = _restated_in_parts(filed, stored)
		var names: Dictionary = filed.duplicate()
		names.merge(stored)
		for key: Variant in names:
			var name: String = str(key)
			if on.has(name) or restated.has(name):
				continue
			var held: bool = filed.has(name)
			if held == stored.has(name) and (not held or GdhSame.same(stored[name], filed[name])):
				continue
			var entry: Dictionary = { "node": path_of(node), "property": name }
			if held:
				entry["was"] = values.serialize_value(filed[name])
			if stored.has(name):
				entry["saved"] = values.serialize_value(stored[name])
			noted.append(entry)
	return noted


func _note_opened(node: Node) -> void:
	_opened_with[node.get_instance_id()] = true
	for child: Node in node.get_children(true):
		_note_opened(child)


static func _restated_in_parts(filed: Dictionary, stored: Dictionary) -> Dictionary:
	var restated: Dictionary = {}
	for key: Variant in filed:
		var name: String = str(key)
		if stored.has(name) or typeof(filed[key]) != TYPE_DICTIONARY:
			continue
		var whole: Dictionary = filed[key]
		var parts: Array[String] = []
		for stored_key: Variant in stored:
			if str(stored_key).begins_with(name + "/"):
				parts.append(str(stored_key))
		if parts.size() != whole.size():
			continue
		var same: bool = true
		for part_key: Variant in whole:
			var part: String = name + "/" + str(part_key)
			if not stored.has(part) or not GdhSame.same(stored[part], whole[part_key]):
				same = false
				break
		if same:
			restated[name] = true
			for part: String in parts:
				restated[part] = true
	return restated
