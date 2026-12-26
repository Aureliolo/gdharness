@tool
extends RefCounted

static var scan_due: bool = false
static var operating: bool = false
static var _progress: Node = null
static var _progress_sought: bool = false


static func editor_serves() -> bool:
	return Engine.is_editor_hint() and not operating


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


static func scan_later() -> void:
	if scan_due:
		return
	scan_due = true
	_start_scan.call_deferred()


static func _start_scan() -> void:
	var filesystem: EditorFileSystem = EditorInterface.get_resource_filesystem()
	var tree: SceneTree = Engine.get_main_loop()
	while scan_unfinished(filesystem) or filesystem.is_importing() or in_a_task():
		await tree.process_frame
	filesystem.scan()
	scan_due = false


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
