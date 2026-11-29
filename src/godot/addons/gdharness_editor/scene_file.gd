@tool
extends RefCounted
## One scene file opened for a tool, read past the resource cache and written back only once what
## would be saved has been checked.
##
## Every scene tool edits a copy of the file rather than the editor's open scene, so three things
## the editor does for its own copy have to be done here. Measured on 4.7.2:
##
## - [code]load[/code] answers from the resource cache, and a write saves a new PackedScene without
##   touching the cached one. While anything held the scene (a preload, an exported PackedScene), a
##   second write started from the cached copy and saved over the first.
## - [code]instantiate()[/code] without an edit state keeps no record of which nodes came from
##   another scene, so the pack wrote an inherited scene out as a standalone copy of its base and
##   froze the root properties of every instanced scene into the instancing one.
## - [code]pack[/code] keeps only what the scene itself owns, so a property set on a node inside an
##   instance, a node deleted from one and a node moved out of one were answered as done and were
##   not in the file.
##
## A headless engine writes for a project no editor serves, and there one more thing differs: the
## editor gives a script that is not a tool a placeholder, and anywhere else instancing a scene runs
## every script in it. Measured on 4.7.2, an [code]_init[/code] setting modulate and an exported
## setter setting scale were both saved into the file by a write to another node, and a root whose
## script failed in [code]_init[/code] was saved without it. Outside the editor, then, what a node
## stores is put back to what the file holds wherever the tool did not ask for a change, before
## anything is saved, and a write is refused when that does not hold. See [GdhHeadlessCheck].

const GdhHeadlessCheck = preload("headless_check.gd")
## How many times what scripts changed is put back before a write is refused for it.
const PUTTING_BACK_PASSES: int = 4
## The bits of a property's name in a scene bundle that index its names, below the flag the engine
## marks a node path property with (packed_scene.h's FLAG_PROP_NAME_MASK).
const PROPERTY_NAME_MASK: int = (1 << 30) - 1
## The type of a node entry in a bundle for a node another file makes (TYPE_INSTANTIATED).
const NODE_MADE_ELSEWHERE: int = 0x7fffffff
## The bit that marks a node entry's parent or a connection's end as a path (FLAG_ID_IS_PATH).
const NAMED_BY_PATH: int = 1 << 30
const GdhFileReads = preload("file_reads.gd")
const GdhFileWalk = preload("file_walk.gd")
const GdhRead = preload("reading.gd")
const GdhSame = preload("same_values.gd")
const GdhSerialisation = preload("serialisation.gd")
const GdhSceneFile = preload("scene_file.gd")
const GdhSceneUids = preload("scene_uids.gd")
## How many links one path is followed through before it is taken to run in a ring.
const MOST_LINKS: int = 40

## Whether a scan asked for through [method scan_later] is still to start, which a caller waiting
## for the editor's files to settle has to wait through as well.
static var scan_due: bool = false
## Whether an engine started only to run one operation holds the scenes, with an editor's own hint
## on and no editor to serve. The editor's tabs, file list and scan do not exist there.
static var operating: bool = false
## Whether a refusal of this call was for what the scene's own scripts changed as it was instanced,
## which the call's answer says so that an engine started as the editor can try the write.
static var scripts_changed: bool = false
## What the saves of a call wrote on nodes it did not ask to change, differently from their file,
## gathered for that call's answer as [method _also_saved] finds them.
static var also_saved: Array[Dictionary] = []
## What a write said of the connections it kept in the file though the engine cannot make them,
## gathered for that call's answer as [member also_saved] is.
static var unmade_note: String = ""
## The editor's progress dialog, which Godot keeps for the editor's whole life and exposes no other
## way. Looked for once, and again only if it has gone.
static var _progress: Node = null
static var _progress_sought: bool = false

var root: Node = null
var path: String = ""
## What the last write saved, for its answer to read what the file now stores.
var written_pack: PackedScene = null
## The properties a headless write put back on each node the tool changed, by instance id, as a
## set: what the node's script, which is not a tool, changed as the tool wrote, and the file was
## not given.
var restored_by_write: Dictionary = {}
## What the scene loads with where it stores what the tool gave, by node path and then property:
## the node's script changed the value as the copy the write checks loaded.
var loads_as: Dictionary = {}
## The node paths in [member loads_as] whose script is not a tool, so an editor does not run it.
var loads_untooled: Dictionary = {}
## The pack a write's check reads, for [method stores] to answer from.
var _checked_pack: PackedScene = null
## The path of each node a scene this one inherits gives, with the file that makes it.
var _base_paths: Dictionary = {}
var _state: SceneState = null
## What the file stores on each node it was opened with, by the node's instance id, so a node keeps
## its record when a tool moves or renames it. Only kept outside the editor.
var _filed: Dictionary = {}
## The instance id of every node the scene had when it was opened, so a node inside an instance the
## file kept nothing for is told apart from one a tool added.
var _opened_with: Dictionary = {}
## The properties a tool set on each node, by instance id: the differences it asked for.
var _asked: Dictionary = {}
## What each node a tool set properties on held before it did, by instance id.
var _before: Dictionary = {}
## Where each node a tool set properties on was before it did, by instance id.
var _was_at: Dictionary = {}
## Each copy a tool made, by instance id, to the instance id of the node it copies.
var _copied_from: Dictionary = {}
## What a tool wrote in the embedded resources it reached into, by their id in the file, as
## [method GdhHeadlessCheck.reached] answers it.
var _reached: Dictionary = {}
## The file as it was opened, to compare its embedded resources with what the write saves.
var _text: String = ""
## The hash of the file at [member _opened_at] when it was opened for writing, so a write to it
## finds a file someone else changed since and does not save over it. A write to another path, as
## a save as makes, has no earlier file to compare with.
var _opened_sha: String = ""
var _opened_at: String = ""
## The unique_id each placeholder put back as its instance had in the file, by the instance's object
## id. Scripts cannot set one, the engine gives the instance a new one as it packs it, and a scene
## inheriting this one finds a moved node by it.
var _held_ids: Dictionary = {}
## The unique_id each node a change of type replaced had in the file, by the new node's object id.
var _retyped_ids: Dictionary = {}
## The engine properties a put back did not take on a node, as "id:name": the engine derives them
## from where the node is, as it keeps layout_mode at Container under a container, and stores the
## same from an editor.
var _engine_kept: Dictionary = {}
## Each connection the file holds that the engine refused to make as it loaded the scene, as
## {source, target, from, signal, to, method, flags, binds, unbinds}: one passing binds or unbinds
## to a method its target lacks. A pack saves only the connections made, so [method write] puts
## these back.
var _unmade: Array[Dictionary] = []
## Each node this scene saves, by object id, as the file held it when it was opened, with its path.
## [method write] refuses to save the scene without one the call did not remove.
var _loaded: Dictionary = {}
## The object ids of the nodes a call took out of the scene on purpose, as [method removed] notes.
var _removed: Dictionary = {}


## Empties [member also_saved] and [member unmade_note] for the next call.
##
## Assigned here rather than from another script: in the editor, a member assigned on this script
## from outside marks the script changed, and every scene save then writes it back and reloads it.
static func clear_call_notes() -> void:
	also_saved.clear()
	unmade_note = ""


## [member unmade_note], emptied for the next call.
static func take_unmade_note() -> String:
	var note: String = unmade_note
	unmade_note = ""
	return note


## Opens [param scene_path], answering a refusal, or {} with [member root] set.
##
## A write is refused while the editor holds unsaved changes to the scene: the file is reloaded
## into the editor after a write, which discards them without a prompt, and the editor saving its
## copy later would discard the write instead. One is refused too while the scene names a file
## that is gone ([method missing_said]).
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


## Whether an editor is running that [code]EditorInterface[/code] answers for, as against an engine
## that took the editor's hint to load scenes as an editor does.
static func editor_serves() -> bool:
	return Engine.is_editor_hint() and not operating


## Why a write to the scene at [member path] is refused before it loads, or "": the path spells
## the file in another case than the disk holds it, the editor holds unsaved changes to it, or it
## names a file that is gone.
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


## Loads the scene at [member path] and sets [member root] from it. A write outside an editor has
## [param failed] listen for the scripts that fail to compile meanwhile.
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


## Records what the file holds for each node, as it was opened.
func _note_filed(for_writing: bool) -> void:
	# On a read as well, which would otherwise answer what the scripts set as what the file holds.
	if for_writing or not Engine.is_editor_hint():
		for index: int in _state.get_node_count():
			var node: Node = _node_at(str(_state.get_node_path(index)))
			if node != null:
				_filed[node.get_instance_id()] = _stored_at(_state, index)
		_note_opened(root)


## The paths of the nodes the file holds that the freshly instanced scene lacks, which a script
## moved or freed as the scene was made.
func _missing_on_open() -> PackedStringArray:
	var moved: PackedStringArray = []
	for index: int in _state.get_node_count():
		var at: String = str(_state.get_node_path(index))
		if _node_at(at) == null:
			var _added: bool = moved.append(_relative(at))
	return moved


## How a scene's nodes came to be missing, for the engine that instanced it. An editor's engine
## runs the scripts that are tools only, so its answer names that script as the thing to change.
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


## Records the nodes of the scene at [param top] that it saves, which are the ones it owns.
func _note_loaded(top: Node) -> void:
	_loaded[top.get_instance_id()] = path_of(top)
	for node: Node in top.find_children("*", "", true, true):
		if node.owner == root:
			_loaded[node.get_instance_id()] = path_of(node)


## Takes [param top] and everything under it as taken out of this scene by the call, so that a save
## without them is not refused.
func removed(top: Node) -> void:
	_removed[top.get_instance_id()] = true
	for node: Node in top.find_children("*", "", true, true):
		_removed[node.get_instance_id()] = true


## The paths, as the file held them, of the nodes the scene loaded with that [member root] no longer
## holds and the call did not remove. A node a change of type replaced counts as held by the node
## that took its place.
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


## Why a save is refused for nodes under instances not marked editable, or "".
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


## Why an open outside an editor is refused after the load, or "".
func _unsettled_on_open(for_writing: bool, failed: GdhHeadlessCheck.GdhParseErrors) -> String:
	if for_writing:
		_text = FileAccess.get_file_as_string(path)
	var unsettled: String = settle()
	if unsettled.is_empty() and for_writing:
		unsettled = failed.refusal(path)
	return unsettled


## Puts back each placeholder this scene places as the instance itself, marked, as an editor opens
## it. An engine with no editor opens one as an InstancePlaceholder even in an edit state, and the
## scene then packs it as a node of that class with every value it holds, so a save lost the mark.
## The instance takes the placeholder's place, values, groups, connections and the node values
## naming it. One whose scene does not instance stays as it was.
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
		# replace_by moves the place and the groups.
		one.replace_by(instance, true)
		instance.owner = root
		instance.scene_file_path = one.get_instance_path()
		instance.set_scene_instance_load_placeholder(true)
		if not filed_id.is_empty():
			_held_ids[instance.get_instance_id()] = filed_id
		_repointed(root, one, instance)
		one.free()


## How a text scene opens the entry of the node at [param at], a path from the root.
static func _header_of(at: NodePath) -> String:
	var named: String = str(at.get_name(at.get_name_count() - 1))
	var parent: String = "." if at.get_name_count() == 1 else str(at).get_base_dir()
	return '[node name="%s" parent="%s"' % [named.c_escape(), parent.c_escape()]


## The unique_id [param text] gives the node whose entry opens with [param header], or "".
static func _filed_id(text: String, header: String) -> String:
	for line: String in text.split("\n"):
		if line.begins_with(header + " ") or line.begins_with(header + "]"):
			var found: int = GdhFileReads.unique_id_of(line)
			return "" if found < 0 else str(found)
	return ""


## Whether this scene inherits another, which then makes its root.
func inherits() -> bool:
	return _state != null and _state.get_base_scene_state() != null


## How a text scene opens the entry of [param node], a node of class [param type] that is not an
## instance: its name and type, then its parent's path unless it is the root.
func _typed_header(node: Node, type: String) -> String:
	var header: String = '[node name="%s" type="%s"' % [str(node.name).c_escape(), type]
	if node == root:
		return header
	return header + ' parent="%s"' % str(root.get_path_to(node.get_parent())).c_escape()


## The unique_id to write back on each placeholder put back as its instance and each node a change
## of type replaced, by its entry's header, for those still in the scene.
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


## Puts [param now] in [param was]'s place, as the editor's Change Type does: its place among its
## siblings, its children, its owner and groups, the values naming it and what the file stores on
## it. It keeps the unique_id the file gave it, which a scene inheriting this one finds it by. The
## engine gives a new node a new one, and a script cannot set it. [param was] is freed. Answers each
## value that held [param was] and is typed so it cannot hold [param now], as
## {nodePath, property}, which holds null now.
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


## Saves [param packed] at [param file_path] as [method save_packed] does, with the unique_ids in
## [param keep].
static func _saved_keeping_ids(packed: PackedScene, file_path: String, keep: Dictionary) -> Error:
	var saving: Error = GdhSceneUids.save_keeping_uid(packed, file_path)
	return saving if saving != OK else _keep_ids(file_path, keep)


## Writes back on the text scene at [param file_path] the unique_id of each entry in [param keep],
## by its header.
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


## Every InstancePlaceholder below [param top] that this scene places, into [param into].
func _placeholders_under(top: Node, into: Array[InstancePlaceholder]) -> void:
	for child: Node in top.get_children():
		if child is InstancePlaceholder and child.owner == root:
			into.append(child as InstancePlaceholder)
		else:
			_placeholders_under(child, into)


## Points every value of a node of this scene that holds [param was], alone or in an array, at
## [param now]. With [param unheld], each value is the tool's own change ([method asked]), and each
## typed so it cannot hold [param now] is cleared and named there as {nodePath, property}.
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


## The stored properties of [param top] that hold [param was], alone or in an array, by the class
## each is typed as.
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


## What a property holding [param was] holds once [param put] takes its place: the value itself, or
## a copy of the array with each [param was] swapped.
static func _repointed_value(value: Variant, was: Node, put: Variant) -> Variant:
	if not value is Array:
		return put
	var held: Array = value
	var listed: Array = held.duplicate()
	for index: int in listed.size():
		if listed[index] == was:
			listed[index] = put
	return listed


## Whether a value typed as [param type], an engine class or a script's class_name, can hold
## [param node]. An untyped one holds any.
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


## Whether a file a scene at [param scene_path] names by [param uid], by [param written] or both is
## there. A path without a scheme is read from the scene's own folder, as the engine loads it.
static func _named_file_there(scene_path: String, uid: String, written: String) -> bool:
	if uid.begins_with("uid://") and ResourceUID.has_id(ResourceUID.text_to_id(uid)):
		if FileAccess.file_exists(ResourceUID.get_id_path(ResourceUID.text_to_id(uid))):
			return true
	if written.is_empty() or written.contains("://"):
		return FileAccess.file_exists(written)
	return FileAccess.file_exists(scene_path.get_base_dir().path_join(written).simplify_path())


## The [ext_resource] entries of the text scene at [param scene_path] that name no file there, as
## {id: path or uid}.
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


## What a binary scene at [param scene_path] loads that is not there, as {dependency: path or uid}.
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


## The lines of [param text] that use a resource in [param gone], each as "line N on <node>,
## <line>".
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


## Why a write to the scene at [param scene_path], whose text is [param text], is refused, or "":
## an [ext_resource] naming no file the project has, by its uid or by its path. The engine loads the
## scene without it, so a save drops the entry and every value set from it, and the answer could
## only call those values empty. With [param for_writing] false the refusal is a read's, since the
## editor does not open such a scene.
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


## The refusal of a read of the scene at [param scene_path], which names the files [param paths],
## none of them there.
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


## The connections the file holds, as it was opened, by their paths from [member root].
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


## The connections in [param state] the engine did not make on [member root]: Object.connect
## refuses a callable that binds or unbinds arguments unless its target has the method, and a
## connection from a signal its source lacks, or between nodes the scene lacks, is skipped. The
## scene loads without them, in the editor as well, and every save drops them. Each answers its
## [code]kind[/code]: "method", "signal" or "node". An end the scene lacks has its
## [code]sourceGone[/code] or [code]targetGone[/code] set, and its path stays as the file gave it.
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


## The connection the file holds that the engine could not make, from [param from].[param signal]
## to [param to].[param method], taken out of those a write refuses to drop, since the tool removes
## it; {} when there is none.
func drop_unmade(from: String, signal_name: String, to: String, method: String) -> Dictionary:
	for index: int in _unmade.size():
		var held: Dictionary = _unmade[index]
		var ends: Array = [held["from"], held["signal"], held["to"], held["method"]]
		if ends == [from, signal_name, to, method]:
			_unmade.remove_at(index)
			return held
	return {}


## The [code][connection][/code] lines that put back each connection the engine could not make, at
## its nodes' paths now. One whose source or target the call took out of the scene goes with it.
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


## Fills [param ends] and [param paths] with the source and target of [param held], and answers
## whether both are still in the scene.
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


## The unbinds and binds of [param held], each as a phrase for a sentence.
static func _unmade_bound(held: Dictionary) -> PackedStringArray:
	var bound: PackedStringArray = []
	var unbinds: int = held["unbinds"]
	if unbinds > 0:
		var _unbinding: bool = bound.append("unbinds %d" % unbinds)
	var binds: Array = held["binds"]
	if not binds.is_empty():
		var _binding: bool = bound.append("binds " + var_to_str(binds))
	return bound


## The [code][connection][/code] line of [param held] between [param from] and [param to], without
## its closing bracket.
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


## What [param held] lacks, as a clause. [param ends] holds the source and target paths.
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


## The connections [method _unmade_lines] kept, named for a sentence.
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


## What the connections [method _unmade_lines] kept wait for, to do anything.
func _unmade_waits() -> String:
	if _unmade.all(func(held: Dictionary) -> bool: return held["kind"] == "method"):
		return "the method exists"
	return "what they name exists"


## Adds [param lines] to the file just saved, answering "" or why they could not be added.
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


## Puts back what the scene's scripts changed on every node a tool has not asked to change, as
## [method write] does, answering "" or why that did not hold. Called once a node has come into the
## scene, so what its scripts did on the way in is not taken for the tool's own change.
func settle() -> String:
	if Engine.is_editor_hint():
		return ""
	var packed: PackedScene = PackedScene.new()
	var packing: Error = packed.pack(root)
	if packing != OK:
		return "Failed to pack %s: %s" % [path, error_string(packing)]
	return _settled(packed)[1]


## Takes [param names] on [param node] as the tool's own changes, which a write saves as they are.
## Called before the tool sets them.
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


## Takes [param resource], built into the scene, as one the tool changed, which a write saves as it
## is.
func reached_into(resource: Resource) -> void:
	var id: String = resource.get_scene_unique_id()
	if not id.is_empty():
		_reached[id] = true


## Takes each copy in [param copies], keyed by the node it was made from, as holding what that
## node's file entry holds.
func copied(copies: Dictionary) -> void:
	for source: Variant in copies:
		var original: Node = source
		var copy: Node = copies[source]
		_copied_from[copy.get_instance_id()] = original.get_instance_id()


## A scene to write at [param branch_path] whose root is [param top], a node of this one about to be
## taken out of it, keeping what this file stores on each node of [param top] and what the tool
## asked of them. A connection the engine could not make goes with it when both its ends are in
## [param top]. One with a single end there is taken out of this scene's and answered, that end
## given as its path from [param top] under sourceBelow or targetBelow, for [method rejoin_unmade].
## Answers [scene, those connections].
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


## Puts back each of [param crossing], from [method split_off], among the connections a write keeps,
## its end below the branch now on the node at that path below [param instance].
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


## Why [param scene_path] cannot be written while the editor has it open, or "".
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


## The res:// links out of the project the server hands a command in [param args] as linksOut, a
## folder with a closing slash and a file without. None when it hands none.
static func links_out_in(args: Dictionary) -> PackedStringArray:
	var links: PackedStringArray = []
	var given: Variant = args.get("linksOut", [])
	if not given is Array:
		return links
	var listed: Array = given
	for link: Variant in listed:
		var _added: bool = links.append(str(link))
	return links


## Why [param file] is not read or written here when it is one of [param links_out] or lies below
## one and does not come back into the project, or "". Case is ignored, since a scene may spell a
## file in another case where the file system ignores it.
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


## Whether [param file] is one of [param links_out] or lies below one, wherever the link ends, so a
## scene found there is left unread. Case is ignored as [method out_through_link] says.
static func behind_a_link_out(file: String, links_out: PackedStringArray) -> bool:
	return not link_out_over(file, links_out).is_empty()


## The first of [param links_out] that [param file] is or lies below, or "".
static func link_out_over(file: String, links_out: PackedStringArray) -> String:
	# Windows and macOS name a file in any case, Linux only in the case it was made in.
	var any_case: bool = OS.get_name() in ["Windows", "macOS"]
	var lowered: String = file.to_lower() if any_case else file
	for link: String in links_out:
		var held: String = link.to_lower() if any_case else link
		if lowered == held or (held.ends_with("/") and lowered.begins_with(held)):
			return link
	return ""


## Where [param file], a res:// path, ends once each link on it is followed: "inside" the project,
## as a path out through one link and back in through another does, "outside" it, or "unknown"
## when a ring, more than [constant MOST_LINKS] links or a link that cannot be read stops the
## following. Only link targets are read, never file contents. The project's folder and where a link
## ends can be spelt differently (a short 8.3 name against the long one, a substituted drive against
## its folder), so the end is inside when a folder above it is the project's folder on disk.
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


## Whether [param led] is the absolute folder [param inside] or lies below it, whatever way each
## is spelt, by asking the disk whether a folder above [param led] is [param inside].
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


## Where the absolute path [param given] leads, each link on it followed in turn, or "" after
## [constant MOST_LINKS] links, which is a ring, or when a link's target is gone or cannot be read.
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


## Where the project's folder lies on disk, each link on the way followed and each name spelt as
## its folder lists it, or "" when a link cannot be followed. A link's target is read in the
## disk's own spelling, and the project may be given in another, such as a lower-case drive or a
## short 8.3 name.
static func disk_project() -> String:
	return _disk_spelt(_followed(ProjectSettings.globalize_path("res://")).trim_suffix("/"))


## The absolute path [param led], with no link left on it, with each name as its folder lists it
## where the file system ignores case and short names. Answers "" for "".
static func _disk_spelt(led: String) -> String:
	if led.is_empty() or not OS.get_name() in ["Windows", "macOS"]:
		return led
	var parts: PackedStringArray = led.split("/")
	var top: String = parts[0].to_upper() + "/"
	return top + "/".join(_as_listed(top, parts.slice(1)))


## [param names], the parts of a path below the folder [param folder], each as the folder above it
## lists it. A part spelt in another case takes the listed spelling the disk says is the same entry.
## A part with no such entry stays as given.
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


## The one of [param entries], listed in [param at], that the disk says is [param name] there, or
## [param name]. The disk decides. The entries asked about first are those of the same letters in
## any case, then, for a short 8.3 name such as RUNNER~1, those starting with its letters before
## the tilde, and only then every entry.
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


## The res:// spelling the disk holds for [param file], a res:// path, when it holds it in another
## case, or "". A save renames a new file over the old one under the spelling it is given, so a
## write asked in another case would rename the file.
static func stored_as(file: String) -> String:
	if not OS.get_name() in ["Windows", "macOS"] or not file.begins_with("res://"):
		return ""
	var names: PackedStringArray = file.trim_prefix("res://").split("/", false)
	var listed: PackedStringArray = _as_listed(ProjectSettings.globalize_path("res://"), names)
	var stored: String = "res://" + "/".join(listed)
	return "" if stored == file else stored


## Where [param name] in [param folder], a folder on disk with no link left on its path, leads:
## the entry itself, or where it points when it is a link, each further link followed. Answers ""
## when [param folder] is "" or a ring or a link that cannot be read stops the following. Only the
## last part is asked about, so a caller walking down a tree pays one look per entry.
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


## The file a save asked at [param file_path] writes: where a file link there leads, each link in
## turn, when that is inside the project, or [param file_path] itself. Setting a uid, and every
## write in the editor, whose safe save is on by default, write a new file and rename it over the
## old one. Over a link that left a copy in its place, cut off from the file it led to.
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


## The absolute path the link [param at], found in the folder [param folder], points to.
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


## Frees [member root] and answers [param error] as a refusal.
func refuse(error: String) -> Dictionary:
	close()
	return { "ok": false, "error": error }


## [param said], the refusal for [param node_path] found nowhere in this scene, with how a path is
## read when it starts with the root's own name, and otherwise with the last node of the path the
## scene has and what is under it, as after a node was moved or renamed.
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


## What the file holds under the instance at [param at] that goes once its children are not
## editable, as {values, nodes}: the paths of the instance's nodes it sets values on, which stay
## with the instance's own values, and of the nodes the scene added below one of them, which are
## gone, since the packer skips everything below a node of an instance that is not editable. A node
## added straight under [param at] is the scene's own and stays.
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


## The path of [param node] as a tool names it: "." for the root.
func path_of(node: Node) -> String:
	return str(root.get_path_to(node))


## The class of [param node] as a read answers it: nodeType the engine class, and scriptClass the
## class its script declares, when it declares one.
static func class_of(node: Node) -> Dictionary:
	var named: Dictionary = { "nodeType": node.get_class() }
	var script: Script = node.get_script()
	if script != null and not str(script.get_global_name()).is_empty():
		named["scriptClass"] = str(script.get_global_name())
	return named


## [param given] as a res:// path. The server hands over a path inside the project as one, so a path
## that is not one is taken relative to the project.
static func res_path(given: String) -> String:
	var p: String = given.strip_edges()
	return p if p.begins_with("res://") else "res://" + p


## The node at [param at] under [param top], "." or "" naming [param top] itself, or null.
static func node_at(top: Node, at: String) -> Node:
	if at == "." or at.is_empty():
		return top
	return top.get_node_or_null(at)


## Why the property or signal [param missing] could not be found on [param node], adding the one
## cause the name alone does not show: a script that does not compile leaves the editor holding a
## placeholder with no properties or signals at all, and the refusal named the property instead.
## Such a script has no engine class beneath it. Compiling a copy of the source to find out failed
## on every script with a class_name, since the copy hides the global class the original declares.
static func missing_on(node: Node, missing: String) -> String:
	var script: Script = node.get_script()
	if script == null or not str(script.get_instance_base_type()).is_empty():
		return missing
	return (
		"%s. Its script, %s, does not compile, so none of what it declares is known here."
		% [missing.trim_suffix("."), script.resource_path]
	)


## Why [param node]'s own properties and connections cannot be written, or "". A node inside an
## instanced scene belongs to that scene's file unless its children were made editable here.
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


## The instances around [param node] whose children are not editable, outermost first: each must be
## made editable, in that order, before this scene keeps values of its own for [param node], since
## the packer skips every node under an instance that is not. Empty when nothing would let it.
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


## Why [param node] cannot be moved, renamed, copied or deleted, or "": the scene may only
## restructure nodes it declares itself, not ones its base scene or an instance creates. With
## [param deleting], the refusal says what can be done instead, since nothing in this scene can.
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


## Each node the scenes [param state] inherits give it, by path, with the deepest file making it
## more than values. A node [param state] makes itself is not in it.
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


## What a caller can do with [param node], made by [param maker], instead of deleting it here.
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


## Why the folder a new file at [param file_path] goes in cannot be made, or "" once it is there.
## The engine makes no folder when it saves, so a create into one not yet made failed with no more
## than the engine's error, while script_edit create made its folder and went ahead.
static func make_folder_for(file_path: String) -> String:
	var folder: String = file_path.get_base_dir()
	if DirAccess.dir_exists_absolute(folder):
		return ""
	var made: Error = DirAccess.make_dir_recursive_absolute(folder)
	return "" if made == OK else "Could not make the folder %s: %s" % [folder, error_string(made)]


## The script at [param script_path], or why there is none as a String. A path nothing is at was
## loaded all the same, and answered with the engine's own load errors and no word of the file.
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


## Why [param script], loaded from [param script_path], cannot be attached because the editor could
## not compile it, or "". A script that did not compile has no base type, and the refusal built from
## that said "start.gd extends , so it cannot be on a Control root" about a script that was fine,
## whose failure was a class it called being behind in the editor. A headless engine compiles every
## script from its file, so only an editor can hold a copy that is behind.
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


## The script a project declares [param type_name] in with class_name, as {"script", "path",
## "base"} with base the engine class its objects are made as, or {"error"} when that script cannot
## make one, or an empty dictionary when no script declares it. The editor's create dialogs offer
## these classes beside the engine's, and ClassDB knows only the engine's.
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


## The engine class and the script a create makes for [param type_name] and [param given], the
## res:// path of the script the call named or "", as {"type", "script"}, or {"error"}. A class_name
## a project script declares is that script on its engine class; [param argument] names the
## argument the type came in, for the refusal when the call also named another script.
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


## Why no node can be called [param node_name], wherever it sits, or "".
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


## Why [param child_name] cannot be given to a child of [param parent], or "". Godot renames a node
## whose name is taken or holds a character a path cannot, and the next call naming it would then
## reach another node.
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


## The first name after [param taken] that no child of [param parent] has, numbered as Godot numbers
## a duplicate: Crate2 after Crate, Crate4 after Crate3 when that is taken too. The refusal alone
## left a caller guessing at a name that might be taken as well.
static func _free_name(parent: Node, taken: String) -> String:
	var digits: int = 0
	while digits < taken.length() and taken[taken.length() - 1 - digits] in "0123456789":
		digits += 1
	var base: String = taken.left(taken.length() - digits)
	var at: int = 2 if digits == 0 else taken.right(digits).to_int() + 1
	while parent.has_node(NodePath(base + str(at))):
		at += 1
	return base + str(at)


## The properties this scene's own file sets on [param node], each with the value the file gives it.
func set_here(node: Node) -> Dictionary:
	return set_at(filed_path(node))


## The path this scene's file holds [param node] at: where it was before a tool set anything on it,
## since a set that renames the node moves it.
func filed_path(node: Node) -> String:
	return str(_was_at.get(node.get_instance_id(), path_of(node)))


## Where the values of [param node], at [param at] in the file, come from when the file does not set
## them: "" for a node this scene makes, which holds them all, or the scene that makes the node, the
## one it is instanced from or one this scene inherits.
func values_from(node: Node, at: String) -> String:
	if node != root and not node.scene_file_path.is_empty():
		return node.scene_file_path
	if node != root and node.owner != root:
		return node.owner.scene_file_path if node.owner != null else ""
	return str(_base_paths.get(at, ""))


## The groups this scene's own file puts the node at [param at] in.
func groups_at(at: String) -> PackedStringArray:
	var named: PackedStringArray = []
	if _state == null:
		return named
	for index: int in _state.get_node_count():
		if _relative(str(_state.get_node_path(index))) == at:
			named.append_array(_state.get_node_groups(index))
	return named


## The properties this scene's own file sets on the node at [param at], with the values it gives.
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


## Whether [param loaded], read off [param saved] (a copy instantiated from the pack), is
## [param given], held by the node in [member root]. A node is compared by where it sits in each,
## in a list of nodes as much as alone: the copy's nodes are others with the same places.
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


## Whether the pack a write is checking stores [param given] for [param property] on the node at
## [param at], a path from the root.
func stores(at: String, property: String, given: Variant) -> bool:
	if _checked_pack == null:
		return false
	var state: SceneState = _checked_pack.get_state()
	for index: int in state.get_node_count():
		if _relative(str(state.get_node_path(index))) == at:
			var stored: Dictionary = _stored_at(state, index)
			return stored.has(property) and GdhSame.same(stored[property], given)
	return false


## Packs [member root], has [param check] read the result as the file will hold it, and writes the
## file only if the check answers "". Frees [member root] either way.
##
## The check reads a scene instantiated from the pack, which is what loading the file gives, so
## anything the pack leaves out (a property with no storage, a node the scene does not own) is seen
## as missing before the file is touched.
##
## A connection the file holds that the engine could not make is written back after the save as the
## file held it, at its nodes' paths now, and goes only with a node of it the call deleted, since a
## pack saves only the connections made. A binary scene cannot be added to, so there the write is
## refused.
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


## Why a save would hold fewer nodes than the file did, or "".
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


## Puts back into the text scene just saved each shader parameter the file held that its material
## still holds and its shader does not declare. The engine lists only the parameters a shader
## declares, so a save leaves out the others, though a call that never asked for them gone had no
## reason to lose their lines. An unset takes the value off the material, and so is not put back.
## [param previous] is the file before the save and [param carried] the resources the pack holds,
## by id. Answers "" or why the file could not be written again.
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


## The lines of the shader parameters in [param before], the sections of the file before a save,
## that [param after], those of the file saved, lacks while the ShaderMaterial of [param carried]
## still holds them and its shader declares no such uniform, as an array of lines by the id of the
## sub-resource.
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


## Whether the shader of [param material] declares the uniform [param uniform].
static func _declares(material: ShaderMaterial, uniform: String) -> bool:
	if material.shader == null:
		return false
	for entry: Dictionary in material.shader.get_shader_uniform_list():
		if str(entry["name"]) == uniform:
			return true
	return false


## [param text], a text scene, with the lines of [param lost], by sub-resource id, each added as
## [code][after, line][/code] after the entry named [code]after[/code] in that sub-resource's
## section, or at its end where it has none.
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


## The line after the entry named [param name], and any lines its value runs over, between
## [param from] and [param end] of [param lines], or [param end] when there is no such entry.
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


## What a write outside an editor does to [param packed] before it saves, as [packed scene,
## refusal].
## The refusal is "" when nothing stands in the way, and holds the whole text otherwise.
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


## The refusal [param check] gives for a copy of [param packed] instantiated, or "".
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


## Settles the text scene just saved from [param packed] against what the headless load changed.
## [param values] and [param carried] are what the pack holds, [param previous] the file before it
## and [param also] what [method _also_saved] found.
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


## Each property [param state] stores differently from the file, on a node the scene held, that the
## call neither asked for nor changed, as {node, property, was, saved}: was left out where the file
## did not set it, saved where the write does not. The engine writes a node as it holds it once the
## file has loaded, and one property can set others as it loads, as anchors_preset gives a centred
## Control both grow directions, so a file not written by the editor gains lines on any node, the
## one a set names among them. What the call's own change moved on that node is its answer's
## alsoChanged.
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


## Each dictionary of [param filed] that [param stored] holds as one property per key, name/key,
## with the same values, by its name and its parts' names. The engine writes an AnimationPlayer's
## libraries that way, so a file holding them as one dictionary saves the same libraries under
## other names, which read as the libraries lost.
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


## Writes [param packed] to [param scene_path], making its directory, with the unique_ids in
## [param keep], and brings the editor up to date with it once the file holds them, since the cached
## copy and the editor's tab are read from the file. Answers a refusal, or {}.
static func save_packed(
	packed: PackedScene, scene_path: String, keep: Dictionary = { }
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


## Brings the editor up to date with a scene file written under it: the cached copy anything holds,
## the editor's file list, and the tab showing it, whether current or not.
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


## Has the editor scan its files once the call in hand has answered, rather than now.
##
## A scan's thread ends by writing the editor's file list to its cache, walking the list as it goes,
## while each save made in the editor updates an entry of that list on the main thread and frees
## what the entry held (4.7.2's [code]_save_filesystem_cache[/code] and
## [code]EditorNode::_resource_saved[/code]). A scene saved 250 ms after a resource's scan began was
## followed by garbage decoded as text and a dropped connection. Started at the end of the frame,
## the scan begins after every save the call makes, and the plugin turns away calls that could save
## until it is over.
static func scan_later() -> void:
	if scan_due:
		return
	scan_due = true
	_start_scan.call_deferred()


## It waits out a task of the progress dialog too, whose every step runs a frame of the editor from
## inside itself. A scan's end registers the classes it found in such a task (4.7.2's
## [code]EditorFileSystem::_notification[/code]). A scan started from that frame ran beside the end
## of the one before, which crashed the editor or left it scanning.
static func _start_scan() -> void:
	var filesystem: EditorFileSystem = EditorInterface.get_resource_filesystem()
	var tree: SceneTree = Engine.get_main_loop()
	while scan_unfinished(filesystem) or filesystem.is_importing() or in_a_task():
		await tree.process_frame
	filesystem.scan()
	scan_due = false


## Whether the editor scans its files, counting the frames after a scan stops reporting itself and
## before the editor handles its end. That end swaps in the new file list and registers the classes
## the scan found, from a frame of the editor. A save in those frames registered the classes as
## well,
## inside its own task, and the editor crashed or logged "Task 'update_scripts_classes' already
## exists". [method EditorFileSystem.scan] also does nothing then, without a word. The editor
## processes from the start of a scan until it has handled the end (4.7.2's
## [code]EditorFileSystem::scan[/code] and [code]_notification[/code]).
static func scan_unfinished(filesystem: EditorFileSystem) -> bool:
	return filesystem.is_scanning() or filesystem.is_processing()


## Whether the editor's progress dialog is showing, which it does for as long as a task is open.
static func in_a_task() -> bool:
	if _progress != null and not is_instance_valid(_progress):
		_progress = null
		_progress_sought = false
	if not _progress_sought:
		_progress_sought = true
		_progress = _found_progress((Engine.get_main_loop() as SceneTree).root)
	return _progress is CanvasItem and (_progress as CanvasItem).visible


## The labels of the progress dialog's open tasks, each task's title then the step it is on, which
## change as the task goes on. Empty when no task is open.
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


## Whether the editor holds unsaved changes to [param scene_path], for a read to say that the file
## it answers from is not what the editor shows.
static func unsaved(scene_path: String) -> bool:
	return editor_serves() and EditorInterface.get_unsaved_scenes().has(scene_path)


## [param packed] with what the scene's scripts changed put back, as [pack, ""], or [null, why not].
##
## On a node the tool did not ask to change, a difference is put back to what the file holds, or,
## for a property the file does not set, to what the node would load with without it. On a node it
## did ask to change, through a script that is not a tool, every property it did not name is put
## back to what it held before. Packed again afterwards and put back again until nothing differs,
## since putting one property back can run a setter that changes another already put back (a script
## setting speed in _init, whose setter tints modulate), and refused if something still does.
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


## Each node the tool asked to change through a script that is not a tool, with the properties it
## did not name that no longer hold what they held before, as [node, names].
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


## Every property [param state] stores differently from the file, on a node the tool did not ask to
## change it on, as [node, name, whether the file stores it, the file's value].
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
		# A node is instanced before it is added to its parent, which is before its children are, so
		# what a script does as a scene loads stays on the script's own node. Anything else a pack
		# changes is Godot's doing and the editor's pack does it too: a Control saved without its
		# grow directions gets them back from anchors_preset's setter, and loses an anchors_preset
		# its layout mode does not store.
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


## Whether an editor's save would leave [param name] out of [param node]'s entry, which neither the
## file nor the call sets, where putting it back cannot
## ([method GdhHeadlessCheck.left_out_by_editor]). Left in, the line keeps the scene at what the
## script gave, whatever it gives later. One with a default is put back instead, so that a read and
## the answer give it as the file holds it.
func _unsaved(node: Node, name: String) -> bool:
	var id: int = node.get_instance_id()
	var on: Dictionary = _asked.get(id, {})
	var filed: Dictionary = _filed.get(id, _filed.get(_copied_from.get(id, 0), {}))
	return (
		not on.has(name)
		and not filed.has(name)
		and GdhHeadlessCheck.left_out_by_editor(node, name)
	)


## Takes out of [param packed] each property [method _unsaved] names. A script cannot remove one
## from a scene's state, so it comes out of the bundle the state is built from: per node its parent,
## owner, type, name and instance, the count of its properties, a name and a value for each, the
## count of its groups, and the groups (packed_scene.cpp's get_bundled_scene).
##
## A node another file makes is written only for what it changes, so one left with nothing goes too,
## as it would from the editor's pack. One that a later node or a connection names by its place
## stays, with nothing in it. Answers why nothing can be left out, or "".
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


## Where the node a bundle names by its place [param named] sits once [param placed] has moved them,
## a name by path or no node left as it is.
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


## What [param node] would load with for [param name] if this file did not set it: what the scenes
## it comes from store, followed down through every scene instanced or inherited, else its script's
## or class's default. Read from their files, since instancing them would run their scripts.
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


## What [param state] gives the node at [param at] for [param name], following it into the scene an
## enclosing node instances, or into the base scene, until a file sets it.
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
