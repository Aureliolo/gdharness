@tool
extends RefCounted
## A scene file opened for a tool, read past the resource cache (a cached copy made a second write
## save over the first) and written only once checked. A headless engine runs every script on
## instancing, so node values go back to the file's unless asked. See [GdhHeadlessCheck].

const GdhHeadlessCheck = preload("headless_check.gd")
const PUTTING_BACK_PASSES: int = 4
## packed_scene.h FLAG_PROP_NAME_MASK.
const PROPERTY_NAME_MASK: int = (1 << 30) - 1
## packed_scene.h TYPE_INSTANTIATED.
const NODE_MADE_ELSEWHERE: int = 0x7fffffff
## packed_scene.h FLAG_ID_IS_PATH.
const NAMED_BY_PATH: int = 1 << 30
const GdhFileReads = preload("file_reads.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhRead = preload("reading.gd")
const GdhSame = preload("same_values.gd")
const GdhSerialisation = preload("serialisation.gd")
const GdhSceneFile = preload("scene_file.gd")
const GdhSceneUids = preload("scene_uids.gd")
const MOST_LINKS: int = 40

static var scan_due: bool = false
static var operating: bool = false
static var scripts_changed: bool = false
static var also_saved: Array[Dictionary] = []
static var unmade_note: String = ""
## Godot keeps the editor's progress dialog for the editor's whole life and exposes no other way to
## it.
static var _progress: Node = null
static var _progress_sought: bool = false

var root: Node = null
var path: String = ""
var written_pack: PackedScene = null
var restored_by_write: Dictionary = {}
var loads_as: Dictionary = {}
var loads_untooled: Dictionary = {}
var _checked_pack: PackedScene = null
var _base_paths: Dictionary = {}
var _state: SceneState = null
var _filed: Dictionary = {}
var _opened_with: Dictionary = {}
var _asked: Dictionary = {}
var _before: Dictionary = {}
var _was_at: Dictionary = {}
var _copied_from: Dictionary = {}
var _reached: Dictionary = {}
var _text: String = ""
## Lets a write notice a file changed since it was opened. A write to another path has none to
## compare.
var _opened_sha: String = ""
var _opened_at: String = ""
## The file's unique_id of each placeholder put back, by object id. Scripts cannot set one, and a
## scene inheriting this one finds a moved node by it.
var _held_ids: Dictionary = {}
var _retyped_ids: Dictionary = {}
## Engine-derived properties a put back did not take, as "id:name", such as layout_mode under a
## container.
var _engine_kept: Dictionary = {}
## Connections the engine refused as it loaded. A pack saves only those made, so [method write] puts
## these back.
var _unmade: Array[Dictionary] = []
var _loaded: Dictionary = {}
var _removed: Dictionary = {}


## Assigned here, not from another script: an outside assignment marks this script changed in the
## editor, and every scene save then writes it back and reloads it.
static func clear_call_notes() -> void:
	also_saved.clear()
	unmade_note = ""


## [member unmade_note], emptied for the next call.
static func take_unmade_note() -> String:
	var note: String = unmade_note
	unmade_note = ""
	return note


## A write is refused while the editor holds unsaved changes to the scene, since the reload after a
## write discards them without a prompt, and while the scene names a file that is gone ([method
## missing_said]).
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
	# A script the scene's scripts load that fails to compile names no node, so nothing else sees
	# it.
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
		_unmade = _unmade_connections(_state)
	_note_filed(for_writing)
	if for_writing and not editor_serves():
		var moved: PackedStringArray = _missing_on_open()
		if not moved.is_empty():
			scripts_changed = true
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


static func editor_serves() -> bool:
	return Engine.is_editor_hint() and not operating


func _barred_from_writing() -> String:
	var stored: String = stored_as(path)
	if not stored.is_empty():
		return "%s is stored as %s. Name it as stored." % [path, stored]
	_opened_sha = FileAccess.get_sha256(path)
	_opened_at = path
	var held_back: String = unsaved_in_editor(path)
	if not held_back.is_empty():
		return held_back
	var as_text: String = FileAccess.get_file_as_string(path) if path.ends_with(".tscn") else ""
	return missing_said(path, as_text, true)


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
	# On a read as well, which would otherwise answer what the scripts set as what the file holds.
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


## How a scene's nodes came to be missing, for the engine that instanced it. An editor's engine runs
## the scripts that are tools only, so its answer names that script as the thing to change.
func _instanced_said() -> String:
	if Engine.is_editor_hint():
		return (
			"it was instanced. A script that is a tool probably moves or frees it as the scene "
			+ "loads, and an editor holds the scene the same way, so change that script first"
		)
	return "a headless engine instanced it"


## Why a node can be missing from a scene a headless engine instanced, and the way round it, or ""
## in an editor and for a scene none of whose scripts an editor would not run. [param always] says
## it anyway.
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


func removed(top: Node) -> void:
	_removed[top.get_instance_id()] = true
	for node: Node in top.find_children("*", "", true, true):
		_removed[node.get_instance_id()] = true


func _dropped() -> PackedStringArray:
	var held: Dictionary = { root.get_instance_id(): true }
	# A node under one the scene does not own is not saved, so it is as good as gone.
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


## The instances inside this scene that hold nodes the scene adds but are not marked editable, as
## paths from the root, with the paths of those nodes. Godot's save stops at an instance that is not
## editable here, so it leaves everything the scene adds beneath it out. Such a file loads whole.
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


## Puts back each placeholder this scene places as the instance itself, as an editor opens it. An
## engine with no editor opens one as an InstancePlaceholder, and the pack then saves it as a plain
## node, losing the mark.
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
		var filed_id: String = _filed_id(text, _header_of(root.get_path_to(one)))
		one.replace_by(instance, true)
		instance.owner = root
		instance.scene_file_path = one.get_instance_path()
		instance.set_scene_instance_load_placeholder(true)
		if not filed_id.is_empty():
			_held_ids[instance.get_instance_id()] = filed_id
		_repointed(root, one, instance)
		one.free()


static func _header_of(at: NodePath) -> String:
	var named: String = str(at.get_name(at.get_name_count() - 1))
	var parent: String = "." if at.get_name_count() == 1 else str(at).get_base_dir()
	return '[node name="%s" parent="%s"' % [named.c_escape(), parent.c_escape()]


static func _filed_id(text: String, header: String) -> String:
	for line: String in text.split("\n"):
		if line.begins_with(header + " ") or line.begins_with(header + "]"):
			var found: int = GdhFileReads.unique_id_of(line)
			return "" if found < 0 else str(found)
	return ""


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
			keep[_header_of(root.get_path_to(node))] = _held_ids[key]
	for key: Variant in _retyped_ids:
		var node: Node = instance_from_id(GdhRead.as_int(key)) as Node
		if node != null and (node == root or root.is_ancestor_of(node)):
			keep[_typed_header(node, node.get_class())] = _retyped_ids[key]
	return keep


## Keeps the unique_id the file gave the node, which a scene inheriting this one finds it by.
func replace(was: Node, now: Node) -> Array[Dictionary]:
	var text: String = FileAccess.get_file_as_string(path) if path.ends_with(".tscn") else ""
	var header: String = _typed_header(was, was.get_class())
	var filed_id: String = "" if text.is_empty() else _filed_id(text, header)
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


static func _saved_keeping_ids(packed: PackedScene, file_path: String, keep: Dictionary) -> Error:
	var saving: Error = GdhSceneUids.save_keeping_uid(packed, file_path)
	return saving if saving != OK else _keep_ids(file_path, keep)


static func _keep_ids(file_path: String, keep: Dictionary) -> Error:
	if keep.is_empty():
		return OK
	var lines: PackedStringArray = FileAccess.get_file_as_string(file_path).split("\n")
	var changed: bool = false
	for index: int in lines.size():
		for header: Variant in keep:
			var opening: String = str(header)
			# The root's header names no parent, and so begins a child's of the same name and type.
			if not opening.contains(" parent=") and lines[index].contains(" parent="):
				continue
			if lines[index].begins_with(opening + " ") or lines[index].begins_with(opening + "]"):
				var filed: int = GdhFileReads.unique_id_of(lines[index])
				if filed >= 0:
					lines[index] = lines[index].replace(
						" unique_id=%d" % filed, " unique_id=" + str(keep[header])
					)
					changed = true
	if not changed:
		return OK
	var file: FileAccess = FileAccess.open(written_at(file_path), FileAccess.WRITE)
	if file == null:
		return FileAccess.get_open_error()
	if not file.store_string("\n".join(lines)):
		return ERR_FILE_CANT_WRITE
	file.close()
	return OK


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
			var fits: bool = _takes(holding[named], now)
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


static func _takes(type: String, node: Node) -> bool:
	if type.is_empty() or ClassDB.class_exists(type):
		return type.is_empty() or node.is_class(type)
	var attached: Variant = node.get_script()
	var script: Script = attached if attached is Script else null
	while script != null:
		if str(script.get_global_name()) == type:
			return true
		script = script.get_base_script()
	return false


static func _named_file_there(scene_path: String, uid: String, written: String) -> bool:
	if uid.begins_with("uid://") and ResourceUID.has_id(ResourceUID.text_to_id(uid)):
		if FileAccess.file_exists(ResourceUID.get_id_path(ResourceUID.text_to_id(uid))):
			return true
	if written.is_empty() or written.contains("://"):
		return FileAccess.file_exists(written)
	return FileAccess.file_exists(scene_path.get_base_dir().path_join(written).simplify_path())


static func _gone_in_text(scene_path: String, text: String) -> Dictionary:
	var gone: Dictionary = {}
	var entry: RegEx = RegEx.create_from_string("(?m)^\\[ext_resource\\b[^\\n]*\\]")
	var field: RegEx = RegEx.create_from_string('\\b(path|uid|id)="([^"]*)"')
	for found: RegExMatch in entry.search_all(text):
		var fields: Dictionary = {}
		for one: RegExMatch in field.search_all(found.get_string()):
			fields[one.get_string(1)] = one.get_string(2)
		var uid: String = str(fields.get("uid", ""))
		var named: String = str(fields.get("path", ""))
		if _named_file_there(scene_path, uid, named):
			continue
		gone[str(fields.get("id", ""))] = named if not named.is_empty() else uid
	return gone


## A binary scene has no entries to read, but the engine lists what it loads.
static func _gone_in_binary(scene_path: String) -> Dictionary:
	var gone: Dictionary = {}
	for dependency: String in ResourceLoader.get_dependencies(scene_path):
		var uid: String = dependency.get_slice("::", 0) if dependency.begins_with("uid://") else ""
		var named: String = (
			dependency.substr(dependency.rfind("::") + 2) if dependency.contains("::") else ""
		)
		if uid.is_empty() and named.is_empty():
			named = dependency
		if not _named_file_there(scene_path, uid, named):
			gone[dependency] = named if not named.is_empty() else uid
	return gone


static func _lines_using(text: String, gone: Dictionary) -> PackedStringArray:
	var uses: PackedStringArray = []
	var on: String = ""
	var lines: PackedStringArray = text.split("\n")
	var header: RegEx = RegEx.create_from_string('^\\[node name="([^"]*)"')
	var parented: RegEx = RegEx.create_from_string('\\bparent="([^"]*)"')
	for index: int in lines.size():
		var line: String = lines[index]
		if line.begins_with("["):
			var node: RegExMatch = header.search(line)
			var under: RegExMatch = parented.search(line)
			if node == null:
				on = line.get_slice(" ", 0).trim_prefix("[")
			elif under == null or under.get_string(1) == ".":
				on = node.get_string(1)
			else:
				on = under.get_string(1).path_join(node.get_string(1))
			continue
		for id: String in gone:
			if line.contains('ExtResource("%s")' % id):
				var said: String = "line %d on %s, %s" % [index + 1, on, line.strip_edges()]
				var _used: bool = uses.append(said)
				break
	return uses


## The engine loads the scene without an [ext_resource] naming no file, so a save would drop the
## entry and every value set from it.
static func missing_said(scene_path: String, text: String, for_writing: bool) -> String:
	var gone: Dictionary = (
		_gone_in_text(scene_path, text)
		if scene_path.ends_with(".tscn")
		else _gone_in_binary(scene_path)
	)
	if gone.is_empty():
		return ""
	var uses: PackedStringArray = _lines_using(text, gone)
	var paths: PackedStringArray = []
	for id: String in gone:
		var _named: bool = paths.append(str(gone[id]))
	if not for_writing:
		return _gone_read_said(scene_path, paths)
	var one_file: bool = paths.size() == 1
	return (
		(
			"Nothing was written: %s names %s, which %s not there, so the engine loads the scene "
			+ "without %s, and a save would drop %s%s. Put the %s back at %s, or change the "
			+ "[ext_resource] %s in the scene to %s that exists."
		)
		% [
			scene_path,
			", ".join(paths),
			"is" if one_file else "are",
			"it" if one_file else "them",
			"it" if one_file else "them",
			"" if uses.is_empty() else " and what is set from %s: %s" % [
				"it" if one_file else "them", "; ".join(uses),
			],
			"file" if one_file else "files",
			"that path" if one_file else "those paths",
			"line" if one_file else "lines",
			"one" if one_file else "ones",
		]
	)


static func _gone_read_said(scene_path: String, paths: PackedStringArray) -> String:
	var one_file: bool = paths.size() == 1
	return (
		(
			"Not read: %s names %s, which %s not there, so the editor does not open the scene. "
			+ "Put the %s back at %s, or change the [ext_resource] %s in the scene to %s that "
			+ "exists."
		)
		% [
			scene_path,
			", ".join(paths),
			"is" if one_file else "are",
			"file" if one_file else "files",
			"that path" if one_file else "those paths",
			"line" if one_file else "lines",
			"one" if one_file else "ones",
		]
	)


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


## Object.connect refuses a callable that binds or unbinds unless its target has the method.
func _unmade_connections(state: SceneState) -> Array[Dictionary]:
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


func drop_unmade(from: String, signal_name: String, to: String, method: String) -> Dictionary:
	for index: int in _unmade.size():
		var held: Dictionary = _unmade[index]
		var ends: Array = [held["from"], held["signal"], held["to"], held["method"]]
		if ends == [from, signal_name, to, method]:
			_unmade.remove_at(index)
			return held
	return {}


## Read before the write frees [member root].
func _unmade_lines() -> PackedStringArray:
	var lines: PackedStringArray = []
	var still: Array[Dictionary] = []
	for held: Dictionary in _unmade:
		var ends: Array[Node] = []
		var paths: Array[String] = []
		if not _unmade_ends(held, ends, paths):
			continue
		var from: String = paths[0]
		var to: String = paths[1]
		var bound: PackedStringArray = _unmade_bound(held)
		var _added: bool = lines.append(_unmade_line(held, from, to) + "]")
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
		held["lacks"] = _unmade_lacks(held, named_from, named_to, [from, to])
		still.append(held)
	_unmade = still
	return lines


func _unmade_ends(held: Dictionary, ends: Array[Node], paths: Array[String]) -> bool:
	for end: String in ["source", "target"]:
		if held[end + "Gone"]:
			# No node to follow, so the path stays as the file gave it.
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
		paths.append(path_of(node))
	return true


static func _unmade_bound(held: Dictionary) -> PackedStringArray:
	var bound: PackedStringArray = []
	var unbinds: int = held["unbinds"]
	if unbinds > 0:
		var _unbinding: bool = bound.append("unbinds %d" % unbinds)
	var binds: Array = held["binds"]
	if not binds.is_empty():
		var _binding: bool = bound.append("binds " + var_to_str(binds))
	return bound


static func _unmade_line(held: Dictionary, from: String, to: String) -> String:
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


static func _unmade_lacks(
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


func _unmade_named() -> String:
	var said: PackedStringArray = []
	var lacking: PackedStringArray = []
	for held: Dictionary in _unmade:
		var _said: bool = said.append(str(held["said"]))
		var _lacks: bool = lacking.append(str(held["lacks"]))
	return (
		"%s the engine cannot make as it loads the scene, %s, since %s"
		% [
			"a connection" if _unmade.size() == 1 else "connections",
			"; ".join(said),
			", ".join(lacking),
		]
	)


func _unmade_remedy() -> String:
	var said: PackedStringArray = []
	if _unmade.any(func(held: Dictionary) -> bool: return held["kind"] == "method"):
		var _method: bool = said.append(
			(
				"The engine connects a signal that binds or unbinds arguments only to a method its "
				+ "target has: add the method to the target's script, or scene_signal disconnect "
				+ "takes the connection out."
			)
		)
	if _unmade.any(func(held: Dictionary) -> bool: return held["kind"] != "method"):
		var _other: bool = said.append(
			(
				"The engine connects only a signal its source declares, between nodes the scene "
				+ "has: add the signal or the node, or scene_signal disconnect takes the "
				+ "connection out."
			)
		)
	return " ".join(said)


func _unmade_waits() -> String:
	if _unmade.all(func(held: Dictionary) -> bool: return held["kind"] == "method"):
		return "the method exists"
	return "what they name exists"


func _keep_unmade(lines: PackedStringArray) -> String:
	var saved: String = FileAccess.get_file_as_string(path)
	var file: FileAccess = FileAccess.open(written_at(path), FileAccess.WRITE)
	if file == null:
		return (
			"%s was saved without %s, and could not be opened again to put it back: %s"
			% [path, _unmade_named(), error_string(FileAccess.get_open_error())]
		)
	var joined: String = "\n".join(lines) + "\n"
	var _stored: bool = file.store_string(
		saved + joined if saved.contains("\n[connection ") else saved + "\n" + joined
	)
	file.close()
	refresh(path)
	unmade_note = (
		"%s holds %s. This write kept %s as the file held %s, and %s nothing until %s. %s"
	) % [
		path,
		_unmade_named(),
		"it" if _unmade.size() == 1 else "them",
		"it" if _unmade.size() == 1 else "them",
		"it does" if _unmade.size() == 1 else "they do",
		_unmade_waits(),
		_unmade_remedy(),
	]
	return ""


func settle() -> String:
	if Engine.is_editor_hint():
		return ""
	var packed: PackedScene = PackedScene.new()
	var packing: Error = packed.pack(root)
	if packing != OK:
		return "Failed to pack %s: %s" % [path, error_string(packing)]
	return _settled(packed)[1]


## Call before the tool sets them.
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
	var crossing: Array[Dictionary] = []
	var still: Array[Dictionary] = []
	for held: Dictionary in _unmade:
		var source_in: bool = _within(held["source"], top)
		var target_in: bool = _within(held["target"], top)
		if source_in and target_in:
			branch._unmade.append(held)
			continue
		if not source_in and not target_in:
			still.append(held)
			continue
		var end: String = "source" if source_in else "target"
		var below: Node = held[end]
		held[end + "Below"] = str(top.get_path_to(below))
		crossing.append(held)
	_unmade = still
	return [branch, crossing]


func rejoin_unmade(crossing: Array[Dictionary], instance: Node) -> void:
	for held: Dictionary in crossing:
		for end: String in ["source", "target"]:
			if held.has(end + "Below"):
				held[end] = instance.get_node_or_null(NodePath(str(held[end + "Below"])))
		_unmade.append(held)


static func _within(held: Variant, top: Node) -> bool:
	if not is_instance_valid(held) or not held is Node:
		return false
	var node: Node = held
	return node == top or top.is_ancestor_of(node)


static func unsaved_in_editor(scene_path: String) -> String:
	if not editor_serves() or not EditorInterface.get_unsaved_scenes().has(scene_path):
		return ""
	return (
		(
			"%s has unsaved changes in the editor, and writing the file would discard them when "
			+ "the editor reloads it. Save it first (scene_create op=save) or close it without "
			+ "saving."
		)
		% scene_path
	)


static func links_out_in(args: Dictionary) -> PackedStringArray:
	var links: PackedStringArray = []
	var given: Variant = args.get("linksOut", [])
	if not given is Array:
		return links
	var listed: Array = given
	for link: Variant in listed:
		var _added: bool = links.append(str(link))
	return links


## Case is ignored: a scene may spell a file in another case where the file system ignores it.
static func out_through_link(file: String, links_out: PackedStringArray) -> String:
	var link: String = link_out_over(file, links_out)
	if link.is_empty():
		return ""
	var ends: String = _ends_at(file, OS.get_name() in ["Windows", "macOS"])
	if ends == "inside":
		return ""
	if ends == "unknown":
		return (
			(
				"%s runs through links that cannot be followed to the end (more than %d, a "
				+ "ring, or one that cannot be read), so whether it leads out of the "
				+ "project is not known, and it is not written here."
			)
			% [file, MOST_LINKS]
		)
	return (
		(
			"%s leads out of the project through the link %s, and only what is inside "
			+ "the project is written here."
		)
		% [file, link]
	)


static func behind_a_link_out(file: String, links_out: PackedStringArray) -> bool:
	return not link_out_over(file, links_out).is_empty()


static func link_out_over(file: String, links_out: PackedStringArray) -> String:
	# Windows and macOS name a file in any case, Linux only in the case it was made in.
	var any_case: bool = OS.get_name() in ["Windows", "macOS"]
	var lowered: String = file.to_lower() if any_case else file
	for link: String in links_out:
		var held: String = link.to_lower() if any_case else link
		if lowered == held or (held.ends_with("/") and lowered.begins_with(held)):
			return link
	return ""


## "unknown" when a ring, over [constant MOST_LINKS] links or an unreadable link stops it.
static func _ends_at(file: String, any_case: bool) -> String:
	var inside: String = _followed(ProjectSettings.globalize_path("res://")).trim_suffix("/")
	var led: String = _followed(ProjectSettings.globalize_path(file))
	if inside.is_empty() or led.is_empty():
		return "unknown"
	var held: String = inside.to_lower() if any_case else inside
	var there: String = led.to_lower() if any_case else led
	if there == held or there.begins_with(held + "/"):
		return "inside"
	return "inside" if _is_below(led, inside) else "outside"


static func _is_below(led: String, inside: String) -> bool:
	var disk: DirAccess = DirAccess.open(inside.get_slice("/", 0) + "/")
	if disk == null:
		return false
	var above: String = led
	while above.contains("/"):
		if disk.is_equivalent(above, inside):
			return true
		var parent: String = above.get_base_dir()
		if parent == above or parent.ends_with(":"):
			break
		above = parent
	return false


static func _followed(given: String) -> String:
	var parts: PackedStringArray = given.replace("\\", "/").simplify_path().split("/")
	var disk: DirAccess = DirAccess.open(parts[0] + "/")
	if disk == null:
		return ""
	var current: String = parts[0]
	var index: int = 1
	var links: int = 0
	while index < parts.size():
		var next: String = current + "/" + parts[index]
		index += 1
		if not disk.is_link(next):
			current = next
			continue
		links += 1
		if links > MOST_LINKS:
			return ""
		var rest: PackedStringArray = parts.slice(index)
		var target: String = _target_of(disk, next, current)
		# A link the engine cannot read leads somewhere unknown, which is not inside.
		if target.is_empty():
			return ""
		parts = target.split("/")
		current = parts[0]
		index = 1
		parts.append_array(rest)
	return current


## A link's target is read in the disk's own spelling, such as a lower-case drive or a short 8.3
## name.
static func disk_project() -> String:
	return _disk_spelt(_followed(ProjectSettings.globalize_path("res://")).trim_suffix("/"))


static func _disk_spelt(led: String) -> String:
	if led.is_empty() or not OS.get_name() in ["Windows", "macOS"]:
		return led
	var parts: PackedStringArray = led.split("/")
	var top: String = parts[0].to_upper() + "/"
	return top + "/".join(_as_listed(top, parts.slice(1)))


static func _as_listed(folder: String, names: PackedStringArray) -> PackedStringArray:
	var listed: PackedStringArray = []
	var at: String = folder.trim_suffix("/")
	for name: String in names:
		var stored: String = name
		var listing: DirAccess = DirAccess.open(at + "/")
		if listing != null:
			listing.include_hidden = true
			var entries: PackedStringArray = listing.get_files() + listing.get_directories()
			if not entries.has(name):
				stored = _same_entry(listing, at, name, entries)
		var _added: bool = listed.append(stored)
		at = at + "/" + stored
	return listed


## Tries entries of the same letters in any case, then a short 8.3 name's letters before the tilde,
## then all.
static func _same_entry(
	listing: DirAccess, at: String, name: String, entries: PackedStringArray
) -> String:
	var upper: String = name.to_upper()
	var short: bool = name.contains("~")
	var stem: String = upper.get_slice("~", 0)
	var rounds: Array[Callable] = [
		func(entry: String) -> bool: return entry.to_upper() == upper,
		func(entry: String) -> bool: return short and entry.to_upper().begins_with(stem),
		func(_entry: String) -> bool: return true,
	]
	for fits: Callable in rounds:
		for entry: String in entries:
			if fits.call(entry) and listing.is_equivalent(at + "/" + entry, at + "/" + name):
				return entry
	return name


## A save renames a new file over the old one under the spelling it is given, so a write asked in
## another case would rename the file.
static func stored_as(file: String) -> String:
	if not OS.get_name() in ["Windows", "macOS"] or not file.begins_with("res://"):
		return ""
	var names: PackedStringArray = file.trim_prefix("res://").split("/", false)
	var listed: PackedStringArray = _as_listed(ProjectSettings.globalize_path("res://"), names)
	var stored: String = "res://" + "/".join(listed)
	return "" if stored == file else stored


## Only the last part is asked about, so a walk pays one look per entry.
static func disk_entry(disk: DirAccess, folder: String, name: String) -> String:
	if folder.is_empty():
		return ""
	var there: String = folder.path_join(name)
	if not disk.is_link(there):
		return there
	var target: String = _target_of(disk, there, folder)
	# A link may name its target by another spelling than the listing's, such as a short name,
	# which would key one file twice.
	return "" if target.is_empty() else _disk_spelt(_followed(target))


## A save renames a new file over the old one, which over a link left a copy cut off from the file
## it led to.
static func written_at(file_path: String) -> String:
	var at: String = ProjectSettings.globalize_path(file_path)
	var disk: DirAccess = DirAccess.open(at.get_base_dir())
	if disk == null or not disk.is_link(at):
		return file_path
	var led: String = _followed(at)
	var inside: String = disk_project()
	if led.is_empty() or inside.is_empty():
		return file_path
	# The disk says which folder above the target is the project's, so neither a junction to the
	# project nor another spelling of its folder hides the target.
	var disk_root: DirAccess = DirAccess.open(inside.get_slice("/", 0) + "/")
	var above: String = led.get_base_dir()
	while disk_root != null:
		if disk_root.is_equivalent(above, inside):
			return "res://" + led.substr(above.trim_suffix("/").length() + 1)
		var parent: String = above.get_base_dir()
		if parent == above:
			break
		above = parent
	return file_path


static func _target_of(disk: DirAccess, at: String, folder: String) -> String:
	var target: String = disk.read_link(at).replace("\\", "/")
	if target.is_empty():
		return ""
	# A junction's target may carry the prefix Windows gives a path that skips its own parsing.
	for prefix: String in ["//?/", "/??/"]:
		target = target.trim_prefix(prefix)
	if not target.is_absolute_path():
		target = folder.path_join(target)
	target = target.simplify_path()
	# Linux and macOS name the target of a dangling link and Windows does not, so a target that is
	# not there is unreadable everywhere.
	return target if disk.dir_exists(target) or disk.file_exists(target) else ""


func refuse(error: String) -> Dictionary:
	close()
	return { "ok": false, "error": error }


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


func close() -> void:
	if root != null:
		root.free()
		root = null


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


func path_of(node: Node) -> String:
	return str(root.get_path_to(node))


static func class_of(node: Node) -> Dictionary:
	var named: Dictionary = { "nodeType": node.get_class() }
	var script: Script = node.get_script()
	if script != null and not str(script.get_global_name()).is_empty():
		named["scriptClass"] = str(script.get_global_name())
	return named


static func res_path(given: String) -> String:
	var p: String = given.strip_edges()
	return p if p.begins_with("res://") else "res://" + p


static func node_at(top: Node, at: String) -> Node:
	if at == "." or at.is_empty():
		return top
	return top.get_node_or_null(at)


## A script that does not compile leaves the editor holding a placeholder with no properties or
## signals.
static func missing_on(node: Node, missing: String) -> String:
	var script: Script = node.get_script()
	if script == null or not str(script.get_instance_base_type()).is_empty():
		return missing
	return (
		"%s. Its script, %s, does not compile, so none of what it declares is known here."
		% [missing.trim_suffix("."), script.resource_path]
	)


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
		# Editable children keep values here and no more. The scene instanced may have the node from
		# a scene it inherits, which is the one to edit.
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


## The engine makes no folder when it saves.
static func make_folder_for(file_path: String) -> String:
	var folder: String = file_path.get_base_dir()
	if DirAccess.dir_exists_absolute(folder):
		return ""
	var made: Error = DirAccess.make_dir_recursive_absolute(folder)
	return "" if made == OK else "Could not make the folder %s: %s" % [folder, error_string(made)]


## A path nothing is at still loads, answering with the engine's own load errors.
static func script_at(script_path: String) -> Variant:
	if not ResourceLoader.exists(script_path):
		var missing: String = GdhFileWalk.new().with_nearest_files(
			"No script at %s" % script_path, script_path
		)
		return "%s script_edit create writes a new one there first." % missing
	var script: Script = load(script_path) as Script
	if script == null:
		return "No script loads from %s" % script_path
	return script


## A script that did not compile has no base type, so the refusal read "extends , " about a good
## script.
static func uncompiled(script: Script, script_path: String) -> String:
	if not str(script.get_instance_base_type()).is_empty():
		return ""
	if not editor_serves():
		return (
			(
				"%s does not compile, so it cannot be attached. script_diagnostics on it gives the "
				+ "parser's errors."
			)
			% script_path
		)
	return (
		(
			"%s does not compile in the editor, so it cannot be attached. script_diagnostics on it "
			+ "gives the parser's errors. If they deny a member that another class's file "
			+ "declares, the editor's copy of that class is behind: editor_rescan with "
			+ "reloadScript on that class, then ask again."
		)
		% script_path
	)


## ClassDB knows only the engine's classes.
static func script_class(type_name: String, kind: String) -> Dictionary:
	for entry: Dictionary in ProjectSettings.get_global_class_list():
		if str(entry.get("class", "")) != type_name:
			continue
		var declaring: String = str(entry.get("path", ""))
		if entry.get("is_abstract", false) == true:
			return {
				"error":
				(
					"%s, declared in %s, is abstract, so nothing can be made of it."
					% [type_name, declaring]
				),
			}
		var script: Script = load(declaring) as Script
		if script == null:
			return {
				"error": "%s is declared in %s, which does not load." % [type_name, declaring],
			}
		var failed: String = uncompiled(script, declaring)
		if not failed.is_empty():
			return { "error": failed }
		var base: String = str(script.get_instance_base_type())
		if not ClassDB.is_parent_class(base, kind):
			return {
				"error":
				(
					"%s, declared in %s, extends %s, which is not a %s."
					% [type_name, declaring, base, kind]
				),
			}
		return { "script": script, "path": declaring, "base": base }
	return {}


static func made_as(type_name: String, given: String, kind: String, argument: String) -> Dictionary:
	if ClassDB.class_exists(type_name):
		return { "type": type_name, "script": given }
	var declared: Dictionary = script_class(type_name, kind)
	if declared.has("error"):
		return declared
	if declared.is_empty():
		return { "type": type_name, "script": given }
	var declaring: String = str(declared["path"])
	if not given.is_empty() and given != declaring:
		return {
			"error":
			(
				"%s %s is the class %s declares, and script names %s: pass one of them."
				% [argument, type_name, declaring, given]
			),
		}
	return { "type": str(declared["base"]), "script": declaring }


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


## Godot renames a node whose name is taken or holds a character a path cannot, so the next call
## naming it would reach another node.
func unusable_name(parent: Node, child_name: String, moving: Node = null) -> String:
	var unfit: String = unfit_name(child_name)
	if not unfit.is_empty():
		return unfit
	var taken: Node = parent.get_node_or_null(NodePath(child_name))
	if taken != null and taken != moving and taken.get_parent() == parent:
		# The root by its name, since its path is ".", and ". already has a child" read as a typo.
		var holder: String = "The root, %s," % parent.name if parent == root else path_of(parent)
		return (
			"%s already has a child named %s. %s is free there."
			% [holder, child_name, _free_name(parent, child_name)]
		)
	return ""


## Numbered as Godot numbers a duplicate: Crate2 after Crate.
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


## A set that renames the node moves it, so this is the path before any set.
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


## A node is compared by where it sits in each: the copy's nodes are others with the same places.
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


## Frees [member root] either way. Unmade connections are written back after the save, since a pack
## saves only those made.
func write(check: Callable = Callable()) -> Dictionary:
	var unmade_lines: PackedStringArray = _unmade_lines()
	if not unmade_lines.is_empty() and not path.ends_with(".tscn"):
		return refuse(
			(
				"Nothing was written: %s holds %s, and a binary scene saves only the connections "
				+ "the engine made. %s"
			)
			% [path, _unmade_named(), _unmade_remedy()]
		)
	var written: Dictionary = _write(check)
	if written.is_empty() and not unmade_lines.is_empty():
		var unkept: String = _keep_unmade(unmade_lines)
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
	scripts_changed = true
	return (
		(
			"Nothing was written: saving would hold fewer nodes than %s did when it was read, "
			+ "and this call removes none of them. Missing: %s. A script that is a tool "
			+ "probably takes them out as the scene loads, and an editor saves the scene the "
			+ "same way, so change that script first. %s"
		)
		% [path, ", ".join(dropped), _scripts_ran_said()]
	)


func _write(check: Callable) -> Dictionary:
	var lost: String = _lost_said()
	if not lost.is_empty():
		return refuse(lost)
	var packed: PackedScene = PackedScene.new()
	var packing: Error = packed.pack(root)
	if packing != OK:
		return refuse("Failed to pack %s: %s" % [path, error_string(packing)])
	var headless: bool = not Engine.is_editor_hint()
	if headless:
		var settled: Array = _headless_packed(packed)
		var unsettled: String = str(settled[1])
		if not unsettled.is_empty():
			return refuse(unsettled)
		packed = settled[0]
	if check.is_valid():
		var failed: String = _failed_check(packed, check)
		if not failed.is_empty():
			return refuse(failed)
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
	var written: Dictionary = save_packed(packed, path, keep)
	if written.is_empty() and not (headless and path.ends_with(".tscn")):
		also_saved.append_array(also)
	elif written.is_empty():
		written = _settled_write(packed, keep, values, carried, previous, also)
	if written.is_empty():
		var unkept: String = _keep_stale_parameters(previous, carried)
		if not unkept.is_empty():
			return refuse(unkept)
	return written


## The engine lists only declared shader parameters, so a save leaves out the others.
func _keep_stale_parameters(previous: Variant, carried: Dictionary) -> String:
	if not path.ends_with(".tscn") or not previous is PackedByteArray:
		return ""
	var bytes: PackedByteArray = previous
	var saved: String = FileAccess.get_file_as_string(path)
	var lost: Dictionary = _stale_parameter_lines(
		GdhHeadlessCheck.sections(bytes.get_string_from_utf8()),
		GdhHeadlessCheck.sections(saved),
		carried
	)
	if lost.is_empty():
		return ""
	var file: FileAccess = FileAccess.open(written_at(path), FileAccess.WRITE)
	if file == null:
		return (
			(
				"%s was saved without the shader parameters its shaders no longer declare, and "
				+ "could not be opened again to put them back: %s"
			)
			% [path, error_string(FileAccess.get_open_error())]
		)
	var _stored: bool = file.store_string(_with_lines_added(saved, lost))
	file.close()
	refresh(path)
	return ""


static func _stale_parameter_lines(
	before: Dictionary, after: Dictionary, carried: Dictionary
) -> Dictionary:
	var lost: Dictionary = {}
	for key: Variant in before:
		var section: String = str(key)
		var held: Variant = carried.get(section.trim_prefix("sub:"))
		if not held is ShaderMaterial or not section.begins_with("sub:") or not after.has(key):
			continue
		var material: ShaderMaterial = held
		var was_section: Dictionary = before[key]
		var now_section: Dictionary = after[key]
		var filed: Dictionary = GdhHeadlessCheck.entries_of(was_section)
		var saved: Dictionary = GdhHeadlessCheck.entries_of(now_section)
		var lines: Array = []
		var anchor: String = ""
		for name: Variant in filed:
			var property: String = str(name)
			var stale: bool = (
				property.begins_with("shader_parameter/")
				and not saved.has(property)
				and material.get(property) != null
				and not _declares(material, property.trim_prefix("shader_parameter/"))
			)
			if stale:
				lines.append([anchor, "%s = %s" % [property, filed[name]]])
			if stale or saved.has(property):
				anchor = property
		if not lines.is_empty():
			lost[section.trim_prefix("sub:")] = lines
	return lost


static func _declares(material: ShaderMaterial, uniform: String) -> bool:
	if material.shader == null:
		return false
	for entry: Dictionary in material.shader.get_shader_uniform_list():
		if str(entry["name"]) == uniform:
			return true
	return false


static func _with_lines_added(text: String, lost: Dictionary) -> String:
	var lines: PackedStringArray = text.split("\n")
	for id: Variant in lost:
		var head: String = 'id="%s"' % str(id)
		for index: int in lines.size():
			if not (lines[index].begins_with("[sub_resource") and lines[index].contains(head)):
				continue
			var end: int = index + 1
			while end < lines.size() and not lines[end].begins_with("["):
				end += 1
			while lines[end - 1].is_empty():
				end -= 1
			var added: Array = lost[id]
			for pair: Array in added:
				var at: int = _after_entry(lines, index, end, str(pair[0]))
				var _inserted: int = lines.insert(at, str(pair[1]))
				end += 1
			break
	return "\n".join(lines)


static func _after_entry(lines: PackedStringArray, from: int, end: int, name: String) -> int:
	var at: int = from + 1
	while at < end and not lines[at].begins_with(name + " = "):
		at += 1
	if name.is_empty() or at >= end:
		return end
	at += 1
	while at < end and not lines[at].is_empty() and not lines[at].contains(" = "):
		at += 1
	return at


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


func _failed_check(packed: PackedScene, check: Callable) -> String:
	# The copy holds the scene's own embedded resources, and its scripts run on them once more.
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
		path, _text, func() -> Error: return _saved_keeping_ids(packed, path, keep)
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


## One property can set others as it loads (anchors_preset gives a Control its grow directions), so
## a foreign file gains lines.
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
		# What the call set on it, and what the engine moved as it did, which the answer gives as
		# alsoChanged.
		var on: Dictionary = _asked.get(id, {})
		# A node inside an instance that the file kept nothing for gains an entry of its own.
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


## The engine writes an AnimationPlayer's libraries as one property per key, so a file holding them
## as one dictionary saves the same libraries under other names, which read as lost.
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


func _holds_scripted_embedded() -> bool:
	var seen: Dictionary = {}
	var nodes: Array[Node] = [root]
	while not nodes.is_empty():
		var node: Node = nodes.pop_back()
		if GdhHeadlessCheck.holds_scripted_embedded(node, seen):
			return true
		nodes.append_array(node.get_children())
	return false


static func save_packed(
	packed: PackedScene, scene_path: String, keep: Dictionary = {}
) -> Dictionary:
	var folder_refused: String = make_folder_for(scene_path)
	if not folder_refused.is_empty():
		return { "ok": false, "error": folder_refused }
	var saving: Error = GdhSceneUids.save_keeping_uid(packed, scene_path)
	if saving != OK:
		return {
			"ok": false,
			"error": "Failed to save %s: %s" % [scene_path, error_string(saving)],
		}
	var ids_kept: Error = _keep_ids(scene_path, keep)
	refresh(scene_path)
	if ids_kept != OK:
		return {
			"ok": false,
			"error": "Failed to save %s: %s" % [scene_path, error_string(ids_kept)],
		}
	return {}


static func refresh(scene_path: String) -> void:
	if ResourceLoader.has_cached(scene_path):
		var _replaced: Resource = ResourceLoader.load(
			scene_path, "", ResourceLoader.CACHE_MODE_REPLACE
		)
	if not editor_serves():
		return
	scan_later()
	if EditorInterface.get_open_scenes().has(scene_path):
		EditorInterface.reload_scene_from_path(scene_path)


## A scan's thread ends by writing the editor's file list while each save updates an entry on the
## main thread, so a scan started at the end of the frame follows every save of the call.
static func scan_later() -> void:
	if scan_due:
		return
	scan_due = true
	_start_scan.call_deferred()


## It waits out a task of the progress dialog too, whose steps run editor frames and register the
## classes a scan found.
static func _start_scan() -> void:
	var filesystem: EditorFileSystem = EditorInterface.get_resource_filesystem()
	var tree: SceneTree = Engine.get_main_loop()
	while scan_unfinished(filesystem) or filesystem.is_importing() or in_a_task():
		await tree.process_frame
	filesystem.scan()
	scan_due = false


## Counts the frames after a scan stops reporting itself and before the editor registers the classes
## it found. A save in those frames crashed.
static func scan_unfinished(filesystem: EditorFileSystem) -> bool:
	return filesystem.is_scanning() or filesystem.is_processing()


static func in_a_task() -> bool:
	if _progress != null and not is_instance_valid(_progress):
		_progress = null
		_progress_sought = false
	if not _progress_sought:
		_progress_sought = true
		_progress = _found_progress((Engine.get_main_loop() as SceneTree).root)
	return _progress is CanvasItem and (_progress as CanvasItem).visible


static func task_labels() -> Array[String]:
	var labels: Array[String] = []
	if not in_a_task():
		return labels
	for label: Node in _progress.find_children("*", "Label", true, false):
		labels.append(str(label.get("text")))
	return labels


static func _found_progress(top: Node) -> Node:
	var pending: Array[Node] = [top]
	while not pending.is_empty():
		var node: Node = pending.pop_back()
		if node.is_class("ProgressDialog"):
			return node
		pending.append_array(node.get_children(true))
	return null


static func unsaved(scene_path: String) -> bool:
	return editor_serves() and EditorInterface.get_unsaved_scenes().has(scene_path)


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
	# A script that did not start is not one an editor would run either way, so it stays refused.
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
		# What an editor's save leaves out is taken out of the pack, so it is not written at all.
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
		# A node is instanced before it is added to its parent, which is before its children, so
		# what a script does as a scene loads stays on the script's own node. Anything else a pack
		# changes is Godot's doing and the editor's pack does it too.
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
			# Set in the file to what the node would have anyway, such as an instance naming the
			# script its own scene gives it. The pack leaves it out, as the editor's does, and the
			# node loads the same.
			if held and not stored.has(name) and GdhSame.same(node.get(name), filed[name]):
				continue
			if _engine_kept.has("%d:%s" % [id, name]):
				continue
			stray.append([node, name, held, filed.get(name)])
	return stray


## Left in, the line keeps the scene at what the script gave, whatever it gives later.
func _unsaved(node: Node, name: String) -> bool:
	var id: int = node.get_instance_id()
	var on: Dictionary = _asked.get(id, {})
	var filed: Dictionary = _filed.get(id, _filed.get(_copied_from.get(id, 0), {}))
	return (
		not on.has(name)
		and not filed.has(name)
		and GdhHeadlessCheck.left_out_by_editor(node, name)
	)


## A script cannot remove one from a scene's state, so it comes out of the bundle the state is built
## from (packed_scene.cpp).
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
