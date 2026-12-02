@tool
extends RefCounted
## The editor lays a scene out and runs its @tool scripts over the frames after it opens, and can
## switch tabs of its own, so each step waits and the scene is confirmed in front before it is used.

const GdhSceneFile = preload("scene_file.gd")
## The first frame lays the screen out, the next run the redraws and layouts the @tool scripts
## queued.
const SETTLING_FRAMES: int = 3
const OPEN_ATTEMPTS: int = 3

static var _held: GdhHeld = null


static func show(scene_path: String, label: String) -> String:
	var held: GdhHeld = _hold()
	held.label = label
	held.scene = scene_path
	await settled()
	var current: Node = EditorInterface.get_edited_scene_root()
	held.previous = current.scene_file_path if current != null else ""
	held.opened = not EditorInterface.get_open_scenes().has(scene_path)
	var opens: int = 0
	while not in_front(scene_path) and opens < OPEN_ATTEMPTS:
		EditorInterface.open_scene_from_path(scene_path)
		opens += 1
		await settled()
	if in_front(scene_path):
		return ""
	var showing: String = _front_path()
	var refusal: String = (
		"The editor did not keep %s in front: after %d opens it showed %s."
		% [scene_path, opens, showing if not showing.is_empty() else "no scene"]
	)
	if not await leave():
		refusal += " It still holds %s open." % scene_path
	return refusal


static func settled() -> void:
	var tree: SceneTree = Engine.get_main_loop() as SceneTree
	for frame: int in SETTLING_FRAMES:
		await tree.process_frame
	var filesystem: EditorFileSystem = EditorInterface.get_resource_filesystem()
	while (
		GdhSceneFile.scan_unfinished(filesystem)
		or filesystem.is_importing()
		or GdhSceneFile.in_a_task()
	):
		await tree.process_frame


static func in_front(scene_path: String) -> bool:
	return _front_path() == scene_path


static func doing() -> String:
	return _hold().label


## A scene [method show] opened is closed in the frame that confirms it in front, since closing any
## other tab would drop its unsaved edits without a prompt.
static func leave() -> bool:
	var held: GdhHeld = _hold()
	await settled()
	if held.opened:
		var opens: int = 0
		while not in_front(held.scene) and opens < OPEN_ATTEMPTS:
			EditorInterface.open_scene_from_path(held.scene)
			opens += 1
			await settled()
		if in_front(held.scene):
			_close_front(held.scene)
		await settled()
	if not held.previous.is_empty() and not in_front(held.previous):
		EditorInterface.open_scene_from_path(held.previous)
		await settled()
	var still_open: bool = held.opened and EditorInterface.get_open_scenes().has(held.scene)
	held.label = ""
	return not still_open


## The editor answers a scene that does not load with a dialog that stays up, so it is not asked.
static func loads(scene_path: String, for_writing: bool) -> Dictionary:
	if EditorInterface.get_open_scenes().has(scene_path):
		return {}
	if not for_writing and FileAccess.file_exists(scene_path):
		var as_text: String = (
			FileAccess.get_file_as_string(scene_path) if scene_path.ends_with(".tscn") else ""
		)
		var gone: String = GdhSceneFile.missing_said(scene_path, as_text, false)
		if not gone.is_empty():
			return { "ok": false, "error": gone }
	var scene: GdhSceneFile = GdhSceneFile.new()
	var refused: Dictionary = scene.open(scene_path, for_writing)
	scene.close()
	return refused


static func _close_front(scene_path: String) -> void:
	var closing: Error = EditorInterface.close_scene()
	if closing != OK:
		push_warning("gdharness: closing %s: %s" % [scene_path, error_string(closing)])


static func _front_path() -> String:
	var root: Node = EditorInterface.get_edited_scene_root()
	return root.scene_file_path if root != null else ""


static func _hold() -> GdhHeld:
	if _held == null:
		_held = GdhHeld.new()
	return _held


class GdhHeld:
	var label: String = ""
	var scene: String = ""
	var previous: String = ""
	var opened: bool = false
