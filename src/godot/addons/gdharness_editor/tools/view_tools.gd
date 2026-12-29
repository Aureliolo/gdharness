@tool
extends Node

const GdhRead = preload("../reading.gd")
const GdhDiskPaths = preload("../disk_paths.gd")
const GdhEditorFiles = preload("../editor_files.gd")
const GdhShownScene = preload("../shown_scene.gd")
const GdhPictures = preload("../picture_saves.gd")
const GdhAngleSheet = preload("../angle_sheet.gd")
const HEADLESS_DISPLAY: String = "headless"

var _editor_plugin: EditorPlugin = null
var _screen: String = ""


func set_editor_plugin(plugin: EditorPlugin) -> void:
	_editor_plugin = plugin
	if not plugin.main_screen_changed.is_connected(_on_main_screen_changed):
		var joined: int = plugin.main_screen_changed.connect(_on_main_screen_changed)
		if joined != OK:
			push_warning("gdharness: following the editor's main screen: %s" % error_string(joined))


func _on_main_screen_changed(screen_name: String) -> void:
	_screen = screen_name


func capture_editor_view(args: Dictionary) -> Dictionary:
	var output_path: String = str(args.get("output_path", ""))
	var scene_path: String = GdhDiskPaths.res_path(str(args.get("scenePath", "")))
	var unavailable: Dictionary = _capture_unavailable(output_path, scene_path)
	if not unavailable.is_empty():
		return unavailable
	if args.has("angles"):
		return await _capture_angles(args, output_path, scene_path)
	var view: String = str(args.get("view", ""))
	var screen_before: String = _screen

	var refusal: String = await GdhShownScene.show(scene_path, "capturing its view")
	if not refusal.is_empty():
		return { "ok": false, "error": refusal }
	if view.is_empty():
		view = "3d" if EditorInterface.get_edited_scene_root() is Node3D else "2d"
	await _switch_view(view)
	if not GdhShownScene.in_front(scene_path):
		var kept_open: String = "" if await GdhShownScene.leave() else " It still holds it open."
		_restore_screen(screen_before, view)
		return {
			"ok": false,
			"error": "The editor did not keep %s in front.%s" % [scene_path, kept_open],
		}
	var viewport: SubViewport = (
		EditorInterface.get_editor_viewport_3d(0)
		if view == "3d"
		else EditorInterface.get_editor_viewport_2d()
	)
	var image: Image = viewport.get_texture().get_image()
	var unsaved: bool = GdhEditorFiles.unsaved(scene_path)

	var left: bool = await GdhShownScene.leave()
	_restore_screen(screen_before, view)
	if not left:
		push_warning("gdharness: %s is still open after its capture" % scene_path)

	return _save_capture(image, args, output_path, [scene_path, view], unsaved)


func _capture_angles(args: Dictionary, output_path: String, scene_path: String) -> Dictionary:
	var given: Variant = args.get("angles", [])
	var angles: Array = given if given is Array else [given]
	var width: int = GdhRead.as_int(args.get("width", 0))
	var height: int = GdhRead.as_int(args.get("height", 0))
	var cell: Vector2i = Vector2i(width if width > 0 else GdhAngleSheet.CELL, height)
	if cell.y <= 0:
		cell.y = cell.x
	var sheet: Dictionary = await GdhAngleSheet.taken(
		self, scene_path, angles, str(args.get("frame", "")), cell
	)
	if not sheet["ok"]:
		return sheet
	var image: Image = sheet["image"]
	var shown: Array[String] = [scene_path, "3d"]
	var answer: Dictionary = _save_capture(
		image, {}, output_path, shown, GdhEditorFiles.unsaved(scene_path)
	)
	if answer["ok"]:
		answer["angles"] = angles
	return answer


static func _switch_view(view: String) -> void:
	EditorInterface.set_main_screen_editor("3D" if view == "3d" else "2D")
	await GdhShownScene.settled()


static func _capture_unavailable(output_path: String, scene_path: String) -> Dictionary:
	if output_path.is_empty():
		return { "ok": false, "error": "output_path required" }
	var unloaded: Dictionary = GdhShownScene.loads(scene_path, false)
	if not unloaded.is_empty():
		return unloaded
	if DisplayServer.get_name() == HEADLESS_DISPLAY:
		var way: String = (
			"editor_launch open with hidden: true and draws: true"
			if OS.get_name() == "Windows"
			else "a visible editor"
		)
		return {
			"ok": false,
			"error":
			(
				"editor_capture needs an editor that draws, and this one runs headless. Use %s."
				% way
			),
		}
	return {}


static func _restore_screen(screen_before: String, view: String) -> void:
	if not screen_before.is_empty() and screen_before != ("3D" if view == "3d" else "2D"):
		EditorInterface.set_main_screen_editor(screen_before)


static func _save_capture(
	image: Image, args: Dictionary, output_path: String, shown: Array[String], unsaved: bool
) -> Dictionary:
	if image == null or image.is_empty():
		return {
			"ok": false,
			"error": "The editor's %s view held no picture." % shown[1].to_upper(),
		}
	var drawn: Vector2i = image.get_size()
	var target: Vector2i = GdhPictures.scaled_to(
		drawn, GdhRead.as_int(args.get("width", 0)), GdhRead.as_int(args.get("height", 0))
	)
	if target != drawn:
		image.resize(target.x, target.y)
	if not DirAccess.dir_exists_absolute(output_path.get_base_dir()):
		return {
			"ok": false,
			"error":
			(
				"The folder to save the capture in, %s, is gone because the server that asked "
				+ "for it stopped waiting."
			)
			% output_path.get_base_dir(),
		}
	var answer: Dictionary = GdhPictures.saved(image, output_path)
	if answer.get("type", "") == "error":
		return { "ok": false, "error": str(answer.get("message", "")) }
	answer["ok"] = true
	answer["scenePath"] = shown[0]
	answer["view"] = shown[1]
	if target != drawn:
		answer["drawnAt"] = { "width": drawn.x, "height": drawn.y }
	if unsaved:
		answer["unsavedInEditor"] = true
	return answer
