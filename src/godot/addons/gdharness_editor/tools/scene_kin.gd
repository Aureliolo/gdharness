@tool
extends RefCounted

const GdhSceneFileReads = preload("../scene_file_reads.gd")
const GdhFileWalk = preload("../file_walk.gd")
const GdhPaths = preload("scene_paths.gd")
const GdhScriptClasses = preload("../script_classes.gd")
const GdhDiskPaths = preload("../disk_paths.gd")
const GdhEditorFiles = preload("../editor_files.gd")
const GdhSceneFile = preload("../scene_file.gd")
const GdhSceneUids = preload("../scene_uids.gd")


static func taken(scene_path: String) -> Dictionary:
	return {
		"ok": false,
		"error":
		(
			(
				"%s already exists, and scene_create op=create would replace everything in it. "
				+ "Edit it with scene_node (op=change_type changes its root class), or "
				+ "create the scene under another path."
			)
			% scene_path
		),
	}


static func inherited(
	args: Dictionary, scene_path: String, base_path: String, script_path: String
) -> Dictionary:
	if scene_path.is_empty():
		return { "ok": false, "error": "Missing scenePath" }
	if args.has("rootNodeType"):
		return {
			"ok": false,
			"error":
			(
				"inherits takes the root's class from %s, so rootNodeType is not given with it."
				% base_path
			),
		}
	if FileAccess.file_exists(scene_path):
		return taken(scene_path)
	var script: Script = null
	if not script_path.is_empty():
		var found: Variant = GdhScriptClasses.script_at(script_path)
		if found is String:
			return { "ok": false, "error": found }
		script = found
		var uncompiled: String = GdhScriptClasses.uncompiled(script, script_path)
		if not uncompiled.is_empty():
			return { "ok": false, "error": uncompiled }
	return inherit(scene_path, base_path, str(args.get("rootNodeName", "")), script)


static func inherit(
	scene_path: String, base_path: String, root_name: String, script: Script
) -> Dictionary:
	var base: Dictionary = GdhSceneFileReads.scene_node(base_path, ".")
	if not base.get("ok", false):
		return {
			"ok": false,
			"error": "inherits: " + str(base.get("error", "%s holds no nodes" % base_path)),
		}
	var root_type: String = str(base["type"])
	var name: String = str(base["name"]) if root_name.is_empty() else root_name
	var unfit: String = GdhSceneFile.unfit_name(name)
	if not unfit.is_empty():
		return { "ok": false, "error": unfit }
	if script != null:
		var extended: String = str(script.get_instance_base_type())
		if not ClassDB.is_parent_class(root_type, extended):
			return {
				"ok": false,
				"error":
				(
					"%s extends %s, so it cannot be on the %s root %s inherits."
					% [script.resource_path, extended, root_type, base_path]
				),
			}
	var folder: String = GdhDiskPaths.make_folder_for(scene_path)
	if not folder.is_empty():
		return { "ok": false, "error": folder }

	var lines: PackedStringArray = [
		'[gd_scene format=3 uid="%s"]' % ResourceUID.id_to_text(ResourceUID.create_id()),
		"",
		(
			'[ext_resource type="PackedScene"%s path="%s" id="1_base"]'
			% [GdhSceneUids.reference_uid(base_path), base_path]
		),
	]
	if script != null:
		var _resourced: bool = lines.append(
			(
				'[ext_resource type="Script"%s path="%s" id="2_script"]'
				% [GdhSceneUids.reference_uid(script.resource_path), script.resource_path]
			)
		)
	lines.append_array(["", '[node name="%s" instance=ExtResource("1_base")]' % name])
	if script != null:
		var _attached: bool = lines.append('script = ExtResource("2_script")')
	var file: FileAccess = FileAccess.open(scene_path, FileAccess.WRITE)
	if file == null or not file.store_string("\n".join(lines) + "\n"):
		return {
			"ok": false,
			"error":
			"Could not write %s: %s" % [scene_path, error_string(FileAccess.get_open_error())],
		}
	file.close()

	var loaded: PackedScene = ResourceLoader.load(
		scene_path, "PackedScene", ResourceLoader.CACHE_MODE_IGNORE
	)
	var instanced: PackedScene = loaded.get_state().get_node_instance(0) if loaded != null else null
	if instanced == null or instanced.resource_path != base_path:
		var _removed: Error = DirAccess.remove_absolute(scene_path)
		return {
			"ok": false,
			"error":
			(
				"%s did not load back as a scene inheriting %s, so it was removed."
				% [scene_path, base_path]
			),
		}
	GdhEditorFiles.refresh(scene_path)
	var answer: Dictionary = {
		"ok": true,
		"scenePath": scene_path,
		"inherits": base_path,
		"rootNodeType": root_type,
		"rootNodeName": name,
	}
	var properties: Dictionary = base["properties"]
	var carried: Variant = script if script != null else properties.get("script")
	if carried is Script:
		var carried_script: Script = carried
		answer["script"] = carried_script.resource_path
		if not str(carried_script.get_global_name()).is_empty():
			answer["scriptClass"] = str(carried_script.get_global_name())
	return answer


static func set_editable(scene: GdhSceneFile, node: Node, editable: bool) -> String:
	if node.owner == null or node.scene_file_path.is_empty():
		return (
			"editableChildren is a setting of an instance in this scene, and %s is not one."
			% scene.path_of(node)
		)
	scene.root.set_editable_instance(node, editable)
	if not editable:
		for added: Node in node.find_children("*", "", true, true):
			if added.owner == scene.root:
				scene.removed(added)
	return ""


static func follow(
	changed: String,
	old_path: String,
	new_path: String,
	carried: GdhPaths,
	links_out: PackedStringArray,
) -> Dictionary:
	if GdhSceneFile.batched != null:
		GdhSceneFile.batched.follows.append([changed, old_path, new_path, carried, links_out])
		return {}
	var scenes: GdhScenes = GdhScenes.new(links_out)
	var run: GdhFollow = GdhFollow.new(scenes.one(changed), old_path, new_path, carried, scenes)
	var kin: Array[String] = _kin_of(run.changed, scenes)
	for scene_path: String in kin:
		_follow_scene(scene_path, run)
	run.not_followed.append_array(_links_left(links_out))
	var answer: Dictionary = carried.answer(links_out)
	if not run.followed.is_empty():
		answer["followed"] = run.followed
	if not run.not_followed.is_empty():
		answer["notFollowed"] = run.not_followed
	if not run.dropped.is_empty():
		answer["dropped"] = run.dropped
	return answer


static func _follow_scene(scene_path: String, run: GdhFollow) -> void:
	if scene_path == run.changed:
		return
	var read: Dictionary = GdhSceneFileReads.scene_tree(scene_path, -1, false, false)
	if not read.get("ok", false):
		run.not_followed.append({ "scenePath": scene_path, "reason": str(read.get("error", "")) })
		return
	var tree: Dictionary = read["tree"]
	var moves: Dictionary = {}
	for at: String in _placements(scene_path, tree, run.changed, run.scenes):
		var moved_to: String = "" if run.new_path.is_empty() else _under(at, run.new_path)
		moves[_under(at, run.old_path)] = moved_to
	var text: String = run.scenes.texts[scene_path]
	var unsaved: String = GdhEditorFiles.unsaved_in_editor(scene_path)
	var vanished: Array[Dictionary] = []
	var rewritten: String = text
	if not run.new_path.is_empty():
		rewritten = _rewritten(
			text, moves, run.old_path.get_base_dir() != run.new_path.get_base_dir()
		)
	if run.new_path.is_empty() and not moves.is_empty():
		rewritten = _without_vanished(text, moves, scene_path, vanished)
	if rewritten != text:
		if not _store_scene(scene_path, rewritten, unsaved, run):
			return
		run.dropped.append_array(vanished)
	_carry_paths(scene_path, text, moves, unsaved, run)


static func _store_scene(
	scene_path: String, rewritten: String, unsaved: String, run: GdhFollow
) -> bool:
	if not unsaved.is_empty():
		run.not_followed.append({ "scenePath": scene_path, "reason": unsaved })
		return false
	var file: FileAccess = FileAccess.open(GdhDiskPaths.written_at(scene_path), FileAccess.WRITE)
	if file == null or not file.store_string(rewritten):
		run.not_followed.append(
			{ "scenePath": scene_path, "reason": error_string(FileAccess.get_open_error()) }
		)
		return false
	file.close()
	GdhEditorFiles.refresh(scene_path)
	run.followed.append(scene_path)
	return true


static func _carry_paths(
	scene_path: String, text: String, moves: Dictionary, unsaved: String, run: GdhFollow
) -> void:
	var holds_paths: bool = text.contains("NodePath(")
	if moves.is_empty() or not (holds_paths or text.contains('Script"')):
		return
	if holds_paths and not unsaved.is_empty() and not run.new_path.is_empty():
		run.not_followed.append({ "scenePath": scene_path, "reason": unsaved })
		return
	var before: int = run.carried.retargeted.size()
	var unwritten: String = run.carried.carry_into(scene_path, moves)
	if not unwritten.is_empty() and not run.followed.has(scene_path):
		run.not_followed.append({ "scenePath": scene_path, "reason": unwritten })
	elif run.carried.retargeted.size() > before and not run.followed.has(scene_path):
		run.followed.append(scene_path)


static func _without_vanished(
	text: String, moves: Dictionary, scene_path: String, dropped: Array[Dictionary]
) -> String:
	var lines: PackedStringArray = text.split("\n")
	var kept: PackedStringArray = []
	var dropping: bool = false
	for at: int in lines.size():
		var line: String = lines[at]
		var one_line: bool = line.begins_with("[connection ") or line.begins_with("[editable ")
		if one_line or (line.begins_with("[") and (at == 0 or lines[at - 1].is_empty())):
			var record: Dictionary = _vanished(line, moves)
			dropping = not record.is_empty()
			if dropping:
				record["scenePath"] = scene_path
				dropped.append(record)
				dropping = line.begins_with("[node ")
				continue
		elif dropping:
			if line.is_empty():
				dropping = false
			continue
		var _kept: bool = kept.push_back(line)
	return "\n".join(kept)


static func _vanished(line: String, moves: Dictionary) -> Dictionary:
	if line.begins_with("[node ") and line.contains(' parent="'):
		var whole: String = _under(_attribute(line, "parent"), _attribute(line, "name"))
		if not _gone(whole, moves):
			return {}
		var made: bool = line.contains(" type=") or line.contains(" instance=")
		return { "nodePath": whole, "entry": "node" if made else "values" }
	if line.begins_with("[editable "):
		var path: String = _attribute(line, "path")
		return { "nodePath": path, "entry": "editable" } if _gone(path, moves) else {}
	if line.begins_with("[connection "):
		for end: String in ["from", "to"]:
			var path: String = _attribute(line, end)
			if _gone(path, moves):
				return {
					"nodePath": path,
					"entry": "connection",
					"signal": _attribute(line, "signal"),
					"method": _attribute(line, "method"),
				}
	return {}


static func _gone(path: String, moves: Dictionary) -> bool:
	return not path.is_empty() and GdhPaths.moved(path, moves).is_empty()


static func enclose(asked: String, at: String, links_out: PackedStringArray) -> Dictionary:
	var scenes: GdhScenes = GdhScenes.new(links_out)
	var changed: String = scenes.one(asked)
	var followed: Array[String] = []
	var not_followed: Array[Dictionary] = []
	for scene_path: String in _kin_of(changed, scenes):
		if scene_path == changed:
			continue
		var read: Dictionary = GdhSceneFileReads.scene_tree(scene_path, -1, false, false)
		if not read.get("ok", false):
			not_followed.append({ "scenePath": scene_path, "reason": str(read.get("error", "")) })
			continue
		var tree: Dictionary = read["tree"]
		var moves: Dictionary = {}
		for root: String in _placements(scene_path, tree, changed, scenes):
			moves[_under(root, at)] = _under(root, at)
		var text: String = scenes.texts[scene_path]
		var marks: PackedStringArray = []
		for path: String in moves:
			var mark: String = '[editable path="%s"]' % path
			if not text.contains(mark) and _holds_below(text, path):
				var _marked: bool = marks.append(mark)
		if marks.is_empty():
			continue
		var unsaved: String = GdhEditorFiles.unsaved_in_editor(scene_path)
		if not unsaved.is_empty():
			not_followed.append({ "scenePath": scene_path, "reason": unsaved })
			continue
		var file: FileAccess = FileAccess.open(
			GdhDiskPaths.written_at(scene_path), FileAccess.WRITE
		)
		if (file == null
				or not file.store_string(text.rstrip("\n") + "\n\n" + "\n".join(marks) + "\n")):
			not_followed.append(
				{ "scenePath": scene_path, "reason": error_string(FileAccess.get_open_error()) }
			)
			continue
		file.close()
		GdhEditorFiles.refresh(scene_path)
		followed.append(scene_path)
	not_followed.append_array(_links_left(links_out))
	var answer: Dictionary = {}
	if not followed.is_empty():
		answer["followed"] = followed
	if not not_followed.is_empty():
		answer["notFollowed"] = not_followed
	return answer


static func _holds_below(text: String, path: String) -> bool:
	for line: String in text.split("\n"):
		if not line.begins_with("[node "):
			continue
		var parent: String = _attribute(line, "parent")
		if parent.is_empty():
			continue
		var full: String = _under(parent, _attribute(line, "name"))
		if full.begins_with(path + "/"):
			return true
	return false


static func _kin_of(changed: String, scenes: GdhScenes) -> Array[String]:
	var kin: Array[String] = [changed]
	var named: Dictionary[String, PackedStringArray] = {}
	for scene_path: String in scenes.texts:
		var spelt: PackedStringArray = []
		for path: String in _named_in(str(scenes.texts[scene_path]), scene_path):
			var _added: bool = spelt.append(scenes.one(path))
		named[scene_path] = spelt
	var grew: bool = true
	while grew:
		grew = false
		for scene_path: String in scenes.texts:
			if kin.has(scene_path):
				continue
			for one: String in kin:
				if named[scene_path].has(one):
					kin.append(scene_path)
					grew = true
					break
	return kin


static func _named_in(text: String, scene_path: String) -> PackedStringArray:
	var named: PackedStringArray = []
	var each: RegEx = RegEx.create_from_string("\\[ext_resource [^\\n]*\\]")
	for found: RegExMatch in each.search_all(text):
		var _added: bool = named.append(_loaded_from(found.get_string(), scene_path))
	return named


static func _loaded_from(entry: String, scene_path: String) -> String:
	var uid: String = _attribute(entry, "uid")
	if not uid.is_empty():
		var id: int = ResourceUID.text_to_id(uid)
		if id != ResourceUID.INVALID_ID and ResourceUID.has_id(id):
			return ResourceUID.get_id_path(id)
	return _resolved(_attribute(entry, "path"), scene_path)


static func _resolved(path: String, scene_path: String) -> String:
	if path.contains("://"):
		return path
	return scene_path.get_base_dir().path_join(path).simplify_path()


static func _links_left(links_out: PackedStringArray) -> Array[Dictionary]:
	var rows: Array[Dictionary] = []
	for link: String in links_out:
		if not link.ends_with("/") and not ["tscn", "scn"].has(link.get_extension().to_lower()):
			continue
		rows.append(
			{
				"scenePath": link,
				"reason":
				(
					"a link that leads out of the project, so no scene reached only through it "
					+ "was read or changed"
				),
			}
		)
	return rows


static func _inherits(scene_path: String, changed: String, scenes: GdhScenes) -> bool:
	var at: String = scenes.one(scene_path)
	var seen: Array[String] = [at]
	var base: String = scenes.one(_base_of(str(scenes.texts.get(at, "")), at))
	while not base.is_empty() and not seen.has(base):
		if base == changed:
			return true
		seen.append(base)
		base = scenes.one(_base_of(str(scenes.texts.get(base, "")), base))
	return false


static func _base_of(text: String, scene_path: String) -> String:
	for line: String in text.split("\n"):
		if not line.begins_with("[node "):
			continue
		var instanced: RegExMatch = (
			RegEx.create_from_string('instance=ExtResource\\("([^"]+)"\\)').search(line)
		)
		if instanced == null or line.contains(" parent="):
			return ""
		var named: RegExMatch = (
			RegEx
			.create_from_string('\\[ext_resource [^\\n]* id="%s"\\]' % instanced.get_string(1))
			.search(text)
		)
		return _loaded_from(named.get_string(), scene_path) if named != null else ""
	return ""


static func _placements(
	scene_path: String, tree: Dictionary, changed: String, scenes: GdhScenes
) -> Array[String]:
	var placements: Array[String] = []
	if _inherits(scene_path, changed, scenes):
		placements.append(".")
	_instances_in(tree, changed, scenes, placements)
	return placements


static func _instances_in(
	entry: Dictionary, changed: String, scenes: GdhScenes, placements: Array[String]
) -> void:
	var instanced: String = scenes.one(str(entry.get("instanceOf", "")))
	if instanced == changed or (not instanced.is_empty() and _inherits(instanced, changed, scenes)):
		placements.append(str(entry["path"]))
	var children: Array = entry.get("children", [])
	for child: Variant in children:
		if child is Dictionary:
			var below: Dictionary = child
			_instances_in(below, changed, scenes, placements)


static func _rewritten(text: String, moves: Dictionary, reparented: bool) -> String:
	if moves.is_empty():
		return text
	var lines: PackedStringArray = text.split("\n")
	for at: int in lines.size():
		var line: String = lines[at]
		if line.begins_with("[editable "):
			line = _attribute_moved(line, "path", "", moves, reparented)
		elif line.begins_with("[connection "):
			line = _attribute_moved(line, "from", "from_uid_path", moves, reparented)
			line = _attribute_moved(line, "to", "to_uid_path", moves, reparented)
		elif line.begins_with("[node ") and line.contains(' parent="'):
			var parent: String = _attribute(line, "parent")
			var whole: String = _under(parent, _attribute(line, "name"))
			if moves.has(whole):
				var moved: String = moves[whole]
				var moved_parent: String = moved.get_base_dir()
				line = _attribute_set(line, "name", moved.get_file())
				var placed: String = _attribute_set(
					line, "parent", "." if moved_parent.is_empty() else moved_parent
				)
				line = (
					_without_ids(placed, "parent_id_path")
					if placed != line and reparented
					else placed
				)
			else:
				line = _attribute_moved(line, "parent", "parent_id_path", moves, reparented)
		lines[at] = line
	return "\n".join(lines)


static func _under(at: String, path: String) -> String:
	return path if at == "." else at + "/" + path


static func _attribute(line: String, attribute: String) -> String:
	var found: RegExMatch = RegEx.create_from_string(' %s="([^"]*)"' % attribute).search(line)
	return found.get_string(1) if found != null else ""


static func _attribute_set(line: String, attribute: String, value: String) -> String:
	var found: RegExMatch = RegEx.create_from_string(' %s="([^"]*)"' % attribute).search(line)
	if found == null:
		return line
	return line.substr(0, found.get_start(1)) + value + line.substr(found.get_end(1))


static func _attribute_moved(
	line: String, attribute: String, ids: String, moves: Dictionary, reparented: bool
) -> String:
	var found: RegExMatch = RegEx.create_from_string(' %s="([^"]*)"' % attribute).search(line)
	if found == null:
		return line
	var moved: String = GdhPaths.moved(found.get_string(1), moves)
	if moved == found.get_string(1):
		return line
	var placed: String = _attribute_set(line, attribute, moved)
	return _without_ids(placed, ids) if reparented and not ids.is_empty() else placed


static func _without_ids(line: String, ids: String) -> String:
	return RegEx.create_from_string(" %s=PackedInt32Array\\([^)]*\\)" % ids).sub(line, "")


class GdhFollow:
	var changed: String
	var old_path: String
	var new_path: String
	var carried: GdhPaths
	var scenes: GdhScenes
	var followed: Array[String] = []
	var not_followed: Array[Dictionary] = []
	var dropped: Array[Dictionary] = []


	func _init(
		changed_scene: String,
		from_path: String,
		to_path: String,
		paths: GdhPaths,
		read: GdhScenes,
	) -> void:
		changed = changed_scene
		old_path = from_path
		new_path = to_path
		carried = paths
		scenes = read


class GdhScenes:
	var texts: Dictionary = {}
	var _spelt: Dictionary = {}
	var _folders: Dictionary = {}
	var _kept: Dictionary = {}
	var asked: int = 0
	var _project: String = ""
	var _disk: DirAccess = null


	func _init(links_out: PackedStringArray) -> void:
		_project = GdhDiskPaths.disk_project()
		_folders["res://"] = _project
		if not _project.is_empty():
			_disk = DirAccess.open(_project.get_slice("/", 0) + "/")
		for path: String in GdhFileWalk.new().find_files("res://", ".tscn", true):
			if GdhDiskPaths.behind_a_link_out(path, links_out):
				continue
			var file: String = _file(path)
			var held: String = str(_spelt.get(file, ""))
			if file.is_empty() or held.is_empty():
				if not file.is_empty():
					_spelt[file] = path
				texts[path] = FileAccess.get_file_as_string(path)
			elif _plain(path, file) and not _plain(held, file):
				_spelt[file] = path
				texts[path] = texts[held]
				var _erased: bool = texts.erase(held)


	func one(path: String) -> String:
		if texts.has(path) or not path.begins_with("res://") or not _may_be_scene(path):
			return path
		if not FileAccess.file_exists(path):
			return path
		var file: String = _file(path)
		if _spelt.has(file):
			return _spelt[file]
		var stored: String = _stored(path)
		return str(_spelt.get(_file(stored), path)) if not stored.is_empty() else path


	func _may_be_scene(path: String) -> bool:
		var extension: String = path.get_extension()
		var ascii: bool = extension.to_utf8_buffer().size() == extension.length()
		return extension.to_lower() == "tscn" or not ascii


	func _stored(path: String) -> String:
		if not _kept.has(path):
			asked += 1
			_kept[path] = GdhDiskPaths.stored_as(path)
		return _kept[path]


	func _file(path: String) -> String:
		if _disk == null:
			return ""
		return GdhDiskPaths.disk_entry(_disk, _folder(path.get_base_dir()), path.get_file())


	func _folder(folder: String) -> String:
		if _folders.has(folder):
			return _folders[folder]
		var parent: String = folder.get_base_dir()
		var found: String = (
			"" if parent == folder else GdhDiskPaths.disk_entry(
				_disk,
				_folder(parent),
				folder.get_file(),
			)
		)
		_folders[folder] = found
		return found


	func _plain(path: String, file: String) -> bool:
		var spelt: String = _project.path_join(path.trim_prefix("res://"))
		return file == spelt
