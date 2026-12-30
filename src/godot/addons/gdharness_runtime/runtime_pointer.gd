extends RefCounted

const GdhHover = preload("runtime_hover.gd")
const GdhReplay = preload("runtime_replay.gd")
const DESKTOP_VARIABLE: String = "GDHARNESS_DESKTOP"

static var _pointer_explained: bool = false
static var _hover_explained: bool = false

var host: Node
var hover: GdhHover = GdhHover.new()
var _pointer: Vector2 = Vector2.ZERO
var _pointer_placed: bool = false
var _pointer_at_usec: int = 0
var _arrival_seconds: float = 1.0 / 60.0
var _pushed_held: int = 0


func _init(game_host: Node) -> void:
	host = game_host


static func pointer_noted(answer: Dictionary) -> Dictionary:
	if OS.get_environment(DESKTOP_VARIABLE) == "":
		return answer
	answer["pointer_on_hidden_desktop"] = true
	if not _pointer_explained:
		_pointer_explained = true
		answer["pointer_note"] = (
			"This game is on gdharness's own desktop, where Windows refuses to say where the "
			+ "pointer is, so get_mouse_position() on the root window, and "
			+ "get_global_mouse_position() and get_local_mouse_position() on what is drawn there, "
			+ "read a meaningless position rather than where this put it. What reads the event "
			+ "itself gets this position: the control under the pointer, its hover and tooltip, "
			+ "and the game's input handlers. Said once a run. pointer_on_hidden_desktop marks "
			+ "every answer it applies to."
		)
	return answer


static func hover_noted(answer: Dictionary, supplied: bool) -> Dictionary:
	if not supplied:
		return answer
	answer["hover_supplied"] = true
	if not _hover_explained:
		_hover_explained = true
		answer["hover_note"] = (
			"This window has had no pointer enter from the operating system, and with subwindow "
			+ "embedding off Godot hovers nothing in a native window until it has, so a Button "
			+ "there takes no press. The runtime gave the controls under the pointer the hover the "
			+ "engine would have: their mouse_entered and mouse_exited, and the hover a Button "
			+ "presses on, and told the window the pointer is in it, so a motion reaches the "
			+ "control under it. Viewport.gui_get_hovered_control() still answers null in this "
			+ "window. Said once a run. hover_supplied marks every answer it applies to."
		)
	return answer


static func focus_of(gui: Viewport) -> String:
	var holding: Control = gui.gui_get_focus_owner()
	return "" if holding == null else str(holding.get_path())


static func focus_moved(answer: Dictionary, gui: Variant, before: String) -> Dictionary:
	if not is_instance_valid(gui):
		return answer
	var held: Object = gui
	var now: String = focus_of(held as Viewport)
	if now.is_empty() and not before.is_empty():
		answer["focused_after"] = null
	elif now != before:
		answer["focused_after"] = now
	return answer


func follow_in(viewport: Viewport, position: Vector2) -> bool:
	return hover.follow(viewport, viewport.get_final_transform().affine_inverse() * position)


func send(viewport: Variant, event: InputEventMouse) -> void:
	if not is_instance_valid(viewport):
		return
	if viewport == host.get_tree().root:
		Input.parse_input_event(event)
		return
	if event is InputEventMouseButton:
		_pushed_held = event.button_mask
	var held: Object = viewport
	GdhReplay.pushed(held as Viewport, event)
	(held as Viewport).push_input(event)


func held_in(viewport: Variant) -> int:
	return Input.get_mouse_button_mask() if viewport == host.get_tree().root else _pushed_held


static func own_of(aim: Dictionary, viewport: Viewport) -> Viewport:
	if not aim.has("node"):
		return viewport
	var named: Node = aim["node"]
	return named.get_viewport()


func path_hovered_in(own: Variant) -> Variant:
	if not is_instance_valid(own):
		return null
	var held: Object = own
	var hovered: Control = hover.hovered_in(held as Viewport)
	if hovered == null:
		return null
	return str(hovered.get_path())


func arrive(position: Vector2) -> Vector2:
	var now: int = Time.get_ticks_usec()
	var relative: Vector2 = position - _pointer if _pointer_placed else Vector2.ZERO
	var took: float = float(now - _pointer_at_usec) / 1_000_000.0 if _pointer_placed else 0.0
	_arrival_seconds = maxf(took, 1.0 / 60.0)
	_pointer_at_usec = now
	_pointer = position
	_pointer_placed = true
	return relative


func motion(position: Vector2, relative: Vector2, held: int = -1) -> InputEventMouseMotion:
	var event: InputEventMouseMotion = InputEventMouseMotion.new()
	event.position = position
	event.global_position = position
	event.relative = relative
	event.screen_relative = relative
	event.velocity = relative / _arrival_seconds
	event.screen_velocity = event.velocity
	event.button_mask = Input.get_mouse_button_mask() if held < 0 else held
	return event
