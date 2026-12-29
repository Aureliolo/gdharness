@tool
extends Node

const GdhDiskPaths = preload("../disk_paths.gd")
const GdhRead = preload("../reading.gd")
const GdhShownScene = preload("../shown_scene.gd")
const EXTERNAL_EDITOR: String = "text_editor/external/use_external_editor"


func read_selection(_args: Dictionary) -> Dictionary:
	var root: Node = EditorInterface.get_edited_scene_root()
	return {
		"ok": true,
		"scenePath": _current_path(),
		"nodes": _selected_nodes(root),
		"files": Array(EditorInterface.get_selected_paths()),
	}


func select_nodes(args: Dictionary) -> Dictionary:
	var scene_path: String = _scene_of(args)
	if not scene_path.is_empty():
		var shown: Dictionary = await open_scene(args)
		if shown.get("ok", false) != true:
			return shown
	var root: Node = EditorInterface.get_edited_scene_root()
	if root == null:
		return _no_scene()
	var found: Array[Node] = []
	var given: Variant = args.get("nodePaths", [])
	var paths: Array = given if given is Array else [given]
	for path: Variant in paths:
		var node: Node = root.get_node_or_null(NodePath(str(path)))
		var refusal: String = _unselectable(root, node, str(path))
		if not refusal.is_empty():
			return { "ok": false, "error": refusal }
		found.append(node)
	var selection: EditorSelection = EditorInterface.get_selection()
	selection.clear()
	for node: Node in found:
		selection.add_node(node)
	return { "ok": true, "scenePath": _current_path(), "nodes": _selected_nodes(root) }


func list_open_scenes(_args: Dictionary) -> Dictionary:
	var current: String = _current_path()
	var unsaved: PackedStringArray = EditorInterface.get_unsaved_scenes()
	var scenes: Array[Dictionary] = []
	var shown: bool = EditorInterface.get_edited_scene_root() != null
	for path: String in EditorInterface.get_open_scenes():
		scenes.append(
			{
				"scenePath": path,
				"current": shown and path == current,
				"unsaved": unsaved.has(path),
			}
		)
	return { "ok": true, "scenes": scenes }


func open_scene(args: Dictionary) -> Dictionary:
	var scene_path: String = _scene_of(args)
	var unloaded: Dictionary = GdhShownScene.loads(scene_path, false)
	if not unloaded.is_empty():
		return unloaded
	var was_open: bool = EditorInterface.get_open_scenes().has(scene_path)
	EditorInterface.open_scene_from_path(scene_path)
	await GdhShownScene.settled()
	if not GdhShownScene.in_front(scene_path):
		return { "ok": false, "error": _not_in_front(scene_path) }
	return { "ok": true, "scenePath": scene_path, "wasOpen": was_open }


func close_scene(args: Dictionary) -> Dictionary:
	var before: String = _current_path()
	var target: String = _scene_of(args)
	if target.is_empty():
		if EditorInterface.get_edited_scene_root() == null:
			return _no_scene()
		target = before
	elif not EditorInterface.get_open_scenes().has(target):
		return {
			"ok": false,
			"error":
			(
				"%s is not open in the editor, so there is nothing to close. editor_launch scenes "
				+ "lists the open ones."
			)
			% target,
		}
	var unsaved: bool = EditorInterface.get_unsaved_scenes().has(target)
	if unsaved and not GdhRead.as_bool(args.get("discardUnsaved", false)):
		return {
			"ok": false,
			"error":
			(
				"%s has unsaved changes in the editor, which closing would lose. Save it first "
				+ "(scene_create op=save), or pass discardUnsaved: true to close it and lose them."
			)
			% (target if not target.is_empty() else "The scene never saved"),
		}
	if target != before:
		EditorInterface.open_scene_from_path(target)
		await GdhShownScene.settled()
		if not GdhShownScene.in_front(target):
			return { "ok": false, "error": _not_in_front(target) }
	var closing: Error = EditorInterface.close_scene()
	if closing != OK:
		return { "ok": false, "error": "Closing %s: %s" % [target, error_string(closing)] }
	await GdhShownScene.settled()
	if target != before and not before.is_empty():
		EditorInterface.open_scene_from_path(before)
		await GdhShownScene.settled()
	return {
		"ok": true,
		"closed": target,
		"discardedChanges": unsaved,
		"currentScene": _current_path(),
	}


func read_open_script(_args: Dictionary) -> Dictionary:
	var scripts: ScriptEditor = EditorInterface.get_script_editor()
	var open: Array[String] = []
	for script: Script in scripts.get_open_scripts():
		open.append(script.resource_path)
	var current: Script = scripts.get_current_script()
	var code: CodeEdit = _current_code()
	if current == null or code == null:
		return { "ok": true, "scriptPath": "", "openScripts": open }
	var line: int = code.get_caret_line()
	return {
		"ok": true,
		"scriptPath": current.resource_path,
		"line": line + 1,
		"column": code.get_caret_column() + 1,
		"lineText": code.get_line(line),
		"selectedText": code.get_selected_text(),
		"unsaved": scripts.get_unsaved_files().has(current.resource_path),
		"openScripts": open,
	}


func open_script(args: Dictionary) -> Dictionary:
	var path: String = GdhDiskPaths.res_path(str(args.get("scriptPath", "")))
	var settings: EditorSettings = EditorInterface.get_editor_settings()
	if GdhRead.as_bool(settings.get_setting(EXTERNAL_EDITOR)):
		return {
			"ok": false,
			"error":
			(
				"This editor hands scripts to an external program, which would take the focus. "
				+ "Turn off Editor Settings > Text Editor > External > Use External Editor."
			),
		}
	if not ResourceLoader.exists(path, "Script"):
		return { "ok": false, "error": "No script at %s. project_search finds it by name." % path }
	var script: Script = load(path)
	if script == null:
		return { "ok": false, "error": "%s did not load. editor_output op editor says why." % path }
	var line: int = GdhRead.as_int(args.get("line", 0))
	EditorInterface.set_main_screen_editor("Script")
	EditorInterface.edit_script(script, -1, 0, false)
	await GdhShownScene.settled()
	var code: CodeEdit = _current_code()
	if code == null or EditorInterface.get_script_editor().get_current_script() != script:
		return { "ok": false, "error": "The script editor did not show %s." % path }
	if line > code.get_line_count():
		return {
			"ok": false,
			"error":
			(
				"%s has %d lines, so there is no line %d. Pass a line up to that."
				% [path, code.get_line_count(), line]
			),
		}
	if line > 0:
		code.set_caret_line(line - 1)
		code.set_caret_column(maxi(GdhRead.as_int(args.get("column", 1)) - 1, 0))
		code.center_viewport_to_caret()
	return read_open_script({})


func show_message(args: Dictionary) -> Dictionary:
	var severities: Dictionary = {
		"info": EditorToaster.SEVERITY_INFO,
		"warning": EditorToaster.SEVERITY_WARNING,
		"error": EditorToaster.SEVERITY_ERROR,
	}
	var severity: String = str(args.get("severity", "info"))
	var message: String = str(args.get("message", ""))
	var level: EditorToaster.Severity = severities.get(severity, EditorToaster.SEVERITY_INFO)
	EditorInterface.get_editor_toaster().push_toast(message, level)
	return { "ok": true, "shown": message, "severity": severity }


func show_main_screen(args: Dictionary) -> Dictionary:
	var screen: String = str(args.get("screen", ""))
	EditorInterface.set_main_screen_editor(screen)
	return { "ok": true, "screen": screen }


static func _current_code() -> CodeEdit:
	var shown: ScriptEditorBase = EditorInterface.get_script_editor().get_current_editor()
	return null if shown == null else shown.get_base_editor() as CodeEdit


static func _scene_of(args: Dictionary) -> String:
	var given: String = str(args.get("scenePath", ""))
	return "" if given.is_empty() else GdhDiskPaths.res_path(given)


static func _current_path() -> String:
	var root: Node = EditorInterface.get_edited_scene_root()
	return "" if root == null else root.scene_file_path


static func _not_in_front(scene_path: String) -> String:
	return (
		"The editor did not bring %s to the front. editor_output op editor says why." % scene_path
	)


static func _no_scene() -> Dictionary:
	return {
		"ok": false,
		"error": "No scene is open in the editor. editor_launch open_scene opens one.",
	}


static func _unselectable(root: Node, node: Node, path: String) -> String:
	if node == null or (node != root and not root.is_ancestor_of(node)):
		return (
			"No node %s in %s. Paths are from the root, which is \".\". scene_tree lists them."
			% [path, root.scene_file_path]
		)
	var owner_node: Node = node.owner
	if node == root or owner_node == root:
		return ""
	if owner_node != null and root.is_editable_instance(owner_node):
		return ""
	while node.owner != root and node.get_parent() != root:
		node = node.get_parent()
	return (
		"%s is inside an instanced scene, which the Scene dock does not show. Select %s instead."
		% [path, root.get_path_to(node)]
	)


static func _selected_nodes(root: Node) -> Array[Dictionary]:
	var nodes: Array[Dictionary] = []
	if root == null:
		return nodes
	for node: Node in EditorInterface.get_selection().get_selected_nodes():
		nodes.append({ "nodePath": str(root.get_path_to(node)), "type": node.get_class() })
	return nodes
