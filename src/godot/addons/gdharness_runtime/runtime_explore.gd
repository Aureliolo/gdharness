extends RefCounted

const GdhCallErrors = preload("call_errors.gd")
const GdhRead = preload("reading.gd")
const KEYS: Array[String] = [
	"Space", "Enter", "Escape", "Up", "Down", "Left", "Right", "W", "A", "S", "D",
]
const UI_ACTIONS: Array[String] = [
	"ui_accept", "ui_cancel", "ui_up", "ui_down", "ui_left", "ui_right",
]
const MOST_HELD_FRAMES: int = 20

var taken: Array[Dictionary] = []
# The physics frame each taken step began on.
var began: Array[int] = []
var _host: Node
var _random: RandomNumberGenerator = RandomNumberGenerator.new()
var _frames: int = 0
var _until: int = -1
var _most_paused: int = 0
var _paused_since: int = -1
var _errors: GdhCallErrors = null


func _init(host: Node, plan: Dictionary) -> void:
	_host = host
	_most_paused = GdhRead.as_int(plan.get("maxPausedFrames", 0))
	var explore: Variant = plan.get("explore")
	if not explore is Dictionary:
		return
	var asked: Dictionary = explore
	_random.seed = GdhRead.as_int(asked["seed"])
	_frames = GdhRead.as_int(asked["frames"])
	_errors = GdhCallErrors.new()
	OS.add_logger(_errors)


func exploring() -> bool:
	return _frames > 0


func played_enough() -> bool:
	if _until < 0:
		_until = Engine.get_physics_frames() + _frames
	return Engine.get_physics_frames() >= _until


func trouble() -> String:
	if _errors != null and not _errors.raised.is_empty():
		var at: Array = _errors.ended_at.values()
		var where: String = "" if at.is_empty() else " at %s" % at[0]
		return _errors.raised[0] + where
	if _most_paused <= 0 or not _host.get_tree().paused:
		_paused_since = -1
		return ""
	if _paused_since < 0:
		_paused_since = Engine.get_physics_frames()
	if Engine.get_physics_frames() - _paused_since < _most_paused:
		return ""
	return "The game stayed paused through %d frames of input." % _most_paused


func next_step() -> Dictionary:
	began.append(Engine.get_physics_frames())
	var held: int = _random.randi_range(1, MOST_HELD_FRAMES)
	var kind: int = _random.randi_range(0, 9)
	var actions: Array[String] = _actions()
	var buttons: Array[Vector2] = _buttons()
	if kind <= 2 and not actions.is_empty():
		var action: String = actions[_random.randi_range(0, actions.size() - 1)]
		return _sent("action", { "action": action, "holdFrames": held })
	if kind <= 5 and not buttons.is_empty():
		var button: Vector2 = buttons[_random.randi_range(0, buttons.size() - 1)]
		return _sent("mouse_click", { "x": button.x, "y": button.y })
	if kind == 6:
		var size: Vector2 = _host.get_tree().root.get_visible_rect().size
		var x: int = _random.randi_range(0, maxi(int(size.x) - 1, 0))
		var y: int = _random.randi_range(0, maxi(int(size.y) - 1, 0))
		return _sent("mouse_click", { "x": x, "y": y })
	if kind <= 8:
		var key: String = KEYS[_random.randi_range(0, KEYS.size() - 1)]
		return _sent("key", { "keycode": key, "holdFrames": held })
	taken.append({ "frames": held })
	return { "label": "frames %d" % held, "command": "wait_physics", "params": { "frames": held } }


func _sent(op: String, params: Dictionary) -> Dictionary:
	var saved: Dictionary = { "input": op }
	saved.merge(params)
	taken.append(saved)
	return { "label": "input " + op, "command": "inject_" + op, "params": params }


func _actions() -> Array[String]:
	var named: Array[String] = []
	for action: StringName in InputMap.get_actions():
		if not action.begins_with("ui_") or UI_ACTIONS.has(String(action)):
			named.append(String(action))
	named.sort()
	return named


func _buttons() -> Array[Vector2]:
	var root: Window = _host.get_tree().root
	var centres: Array[Vector2] = []
	for node: Node in root.find_children("*", "BaseButton", true, false):
		var button: BaseButton = node
		if button.disabled or not button.is_visible_in_tree() or button.get_viewport() != root:
			continue
		var placed: Transform2D = button.get_global_transform_with_canvas()
		var centre: Vector2 = (placed * (button.size / 2)).round()
		if root.get_visible_rect().has_point(centre):
			centres.append(centre)
	return centres
