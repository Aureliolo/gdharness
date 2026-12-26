@tool
extends Node

const GdhKin = preload("scene_kin.gd")
const GdhPlacing = preload("scene_placing.gd")
const GdhSceneFile = preload("../scene_file.gd")
const GdhDiskPaths = preload("../disk_paths.gd")
const GdhScriptClasses = preload("../script_classes.gd")
const GdhEditorFiles = preload("../editor_files.gd")
const GdhSceneSaving = preload("../scene_saving.gd")
const GdhShownScene = preload("../shown_scene.gd")
const GdhSceneValues = preload("scene_values.gd")
const SAVING: String = "saving a scene"


func create_scene(args: Dictionary) -> Dictionary:
	if str(args.get("inherits", "")).is_empty():
		return _create_of_a_class(args)
	return _inherited(args)


func _inherited(args: Dictionary) -> Dictionary:
	var script_path: String = str(args.get("script", ""))
	return GdhKin.inherited(
		args,
		GdhSceneValues.new_scene_path(args),
		GdhDiskPaths.res_path(str(args.get("inherits", ""))),
		"" if script_path.is_empty() else GdhDiskPaths.res_path(script_path)
	)


func _create_of_a_class(args: Dictionary) -> Dictionary:
	var scene_path: String = GdhSceneValues.new_scene_path(args)
	var root_node_type: String = str(args.get("rootNodeType", "Node"))
	var root_node_name: String = str(args.get("rootNodeName", root_node_type))
	var script_path: String = str(args.get("script", ""))

	if scene_path.is_empty():
		return { "ok": false, "error": "Missing scenePath" }
	var made: Dictionary = GdhScriptClasses.made_as(
		root_node_type,
		"" if script_path.is_empty() else GdhDiskPaths.res_path(script_path),
		"Node",
		"rootNodeType"
	)
	if made.has("error"):
		return { "ok": false, "error": made["error"] }
	root_node_type = str(made["type"])
	script_path = str(made["script"])
	if (
		not ClassDB.class_exists(root_node_type)
		or not ClassDB.is_parent_class(root_node_type, "Node")
	):
		return { "ok": false, "error": GdhPlacing.not_a_node_class("rootNodeType", root_node_type) }
	if not ClassDB.can_instantiate(root_node_type):
		return { "ok": false, "error": "%s cannot be instantiated." % root_node_type }
	var unfit: String = GdhSceneFile.unfit_name(root_node_name)
	if not unfit.is_empty():
		return { "ok": false, "error": unfit }
	if FileAccess.file_exists(scene_path):
		return GdhKin.taken(scene_path)

	var root: Node = ClassDB.instantiate(root_node_type)
	root.name = root_node_name
	var scene: GdhSceneFile = GdhSceneFile.new()
	scene.root = root
	scene.path = scene_path
	scene.asked(root, ["script"])

	if not script_path.is_empty():
		var unusable: String = _script_on_root(root, GdhDiskPaths.res_path(script_path))
		if not unusable.is_empty():
			root.free()
			return { "ok": false, "error": unusable }
		# Named again, since a headless engine runs the script's _init as it is attached, and a
		# node's name is no property the write compares.
		root.name = root_node_name

	var had_folder: bool = DirAccess.dir_exists_absolute(scene_path.get_base_dir())
	var folder: String = GdhDiskPaths.make_folder_for(scene_path)
	if not folder.is_empty():
		root.free()
		return { "ok": false, "error": folder }
	var root_class: Dictionary = GdhSceneFile.class_of(root)
	var written: Dictionary = scene.write()
	if not written.is_empty():
		return written

	var answer: Dictionary = {
		"ok": true,
		"scenePath": scene_path,
		"rootNodeType": root_class["nodeType"],
		"rootNodeName": root_node_name,
	}
	if root_class.has("scriptClass"):
		answer["scriptClass"] = root_class["scriptClass"]
	if not script_path.is_empty():
		answer["script"] = script_path
	if not had_folder:
		answer["madeFolder"] = scene_path.get_base_dir()
	return answer


static func _script_on_root(root: Node, full_script_path: String) -> String:
	var found: Variant = GdhScriptClasses.script_at(full_script_path)
	if found is String:
		return str(found)
	var script: Script = found
	var uncompiled: String = GdhScriptClasses.uncompiled(script, full_script_path)
	if not uncompiled.is_empty():
		return uncompiled
	var base: String = str(script.get_instance_base_type())
	var root_type: String = root.get_class()
	if not ClassDB.is_parent_class(root_type, base):
		return "%s extends %s, so it cannot be on a %s root." % [full_script_path, base, root_type]
	root.set_script(script)
	return ""


func save_scene(args: Dictionary) -> Dictionary:
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var new_path_raw: String = str(args.get("newPath", ""))
	var target_path: String = scene_path
	if not new_path_raw.is_empty():
		target_path = GdhDiskPaths.res_path(new_path_raw)

	if target_path != scene_path:
		if FileAccess.file_exists(target_path):
			return {
				"ok": false,
				"error":
				(
					(
						"%s already exists. save_as writes a new scene only. Give newPath a path "
						+ "with no file, or change that scene with scene_node."
					)
					% target_path
				),
			}
		var unsaved: String = GdhEditorFiles.unsaved_in_editor(target_path)
		if not unsaved.is_empty():
			return { "ok": false, "error": unsaved }

	var open_root: Node = _open_root(scene_path)
	if target_path == scene_path and (open_root != null or _asked_of_the_editor(args)):
		var unloaded: Dictionary = (
			{} if open_root != null else GdhShownScene.loads(scene_path, true)
		)
		if not unloaded.is_empty():
			return unloaded
		return await _save_open_scene(scene_path)

	var written: Dictionary = {}
	if open_root != null:
		var packed: PackedScene = PackedScene.new()
		var packing: Error = packed.pack(open_root)
		if packing != OK:
			return {
				"ok": false, "error": "Failed to pack %s: %s" % [scene_path, error_string(packing)],
			}
		written = GdhSceneSaving.save_packed(packed, target_path)
	else:
		var scene: GdhSceneFile = GdhSceneFile.new()
		var refused: Dictionary = scene.open(scene_path, true)
		if not refused.is_empty():
			return refused
		scene.path = target_path
		written = scene.write()
	if not written.is_empty():
		return written

	return {
		"ok": true,
		"scenePath": scene_path,
		"savedPath": target_path,
		"from": "editor" if open_root != null else "file",
	}


static func _open_root(scene_path: String) -> Node:
	if not GdhEditorFiles.editor_serves():
		return null
	for open: Node in EditorInterface.get_open_scene_roots():
		if open.scene_file_path == scene_path:
			return open
	return null


static func _asked_of_the_editor(args: Dictionary) -> bool:
	return GdhEditorFiles.editor_serves() and str(args.get("from", "")) == "editor"


func _save_open_scene(scene_path: String) -> Dictionary:
	var was_open: bool = EditorInterface.get_open_scenes().has(scene_path)
	var refusal: String = await GdhShownScene.show(scene_path, SAVING)
	if not refusal.is_empty():
		return { "ok": false, "error": refusal }
	var saving: Error = EditorInterface.save_scene()
	var unsaved: bool = GdhEditorFiles.unsaved(scene_path)
	var left: bool = await GdhShownScene.leave()
	if saving != OK:
		return {
			"ok": false,
			"error": "The editor failed to save %s: %s" % [scene_path, error_string(saving)],
		}
	var answer: Dictionary = {
		"ok": true,
		"scenePath": scene_path,
		"savedPath": scene_path,
		"from": "editor",
		"unsavedInEditor": unsaved,
	}
	if not was_open:
		answer["openedFirst" if left else "stillOpen"] = true
	return answer
