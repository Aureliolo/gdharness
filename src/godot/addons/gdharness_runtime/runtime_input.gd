extends RefCounted
## Input handed to the running game as if a player had given it: actions, keys, the mouse, and a
## whole click on a Control or a 3D node found by path. Typing and menu choices are in
## runtime_typing.gd.

const GdhValues = preload("runtime_values.gd")
## Where a 3D node is drawn, asked of the query module so the place a click aims at and the place a
## rect reports are the same by construction.
const GdhQueries = preload("runtime_queries.gd")
const GdhRead = preload("reading.gd")
const GdhHover = preload("runtime_hover.gd")
const GdhItems = preload("runtime_items.gd")
const GdhScreen = preload("runtime_screen.gd")
const GdhTargets = preload("runtime_targets.gd")
const GdhMouse = preload("runtime_mouse.gd")
const GdhTyping = preload("runtime_typing.gd")
const GdhSays = preload("runtime_says.gd")
## Set, to the desktop's name, for a process gdharness started on a desktop of its own and
## everything it starts. Kept in step with `DESKTOP_VARIABLE` in src/desktop.ts.
const DESKTOP_VARIABLE: String = "GDHARNESS_DESKTOP"

static var _pointer_explained: bool = false
static var _hover_explained: bool = false

var _host: Node
var _values: GdhValues
var _hover: GdhHover = GdhHover.new()
## Where the last injected pointer event put the pointer, once one has. The root's
## get_mouse_position reads the operating system's pointer, which an injected event never moves.
## Only a headless run follows injected events.
var _pointer: Vector2 = Vector2.ZERO
var _pointer_placed: bool = false
## When the pointer last arrived, and how long it took over the arrival before that, in seconds:
## what turns a distance into a speed.
var _pointer_at_usec: int = 0
var _arrival_seconds: float = 1.0 / 60.0
## The buttons a press pushed into a window other than the game's holds, which Input never hears of.
var _pushed_held: int = 0


func _init(host: Node, values: GdhValues) -> void:
	_host = host
	_values = values


## [param answer], saying what a desktop of gdharness's own does to the game's reading of the
## pointer: GetCursorPos fails on a desktop not in use and the engine does not check, so
## get_mouse_position() reads garbage.
static func _pointer_noted(answer: Dictionary) -> Dictionary:
	if OS.get_environment(DESKTOP_VARIABLE) == "":
		return answer
	# The fact on every answer and the explanation on the first of the run: the same four hundred
	# characters on each pointer call was most of the reply.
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


static func _hover_noted(answer: Dictionary, supplied: bool) -> Dictionary:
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


## Hovers what is under [param position] when the engine cannot: see runtime_hover.gd. The path of
## the Control holding [param gui]'s keyboard focus, or "" when none does. A path, so a click that
## frees the control is still compared.
static func _focus_of(gui: Viewport) -> String:
	var holding: Control = gui.gui_get_focus_owner()
	return "" if holding == null else str(holding.get_path())


## [param answer] with focused_after when a click moved [param gui]'s focus from [param before].
## [param gui] is a Variant because the click can free it, and a parameter typed Viewport refuses a
## freed object before the check runs.
static func _focus_moved(answer: Dictionary, gui: Variant, before: String) -> Dictionary:
	if not is_instance_valid(gui):
		return answer
	var held: Object = gui
	var now: String = _focus_of(held as Viewport)
	if now.is_empty() and not before.is_empty():
		answer["focused_after"] = null
	elif now != before:
		answer["focused_after"] = now
	return answer


func _follow_in(viewport: Viewport, position: Vector2) -> bool:
	return _hover.follow(viewport, viewport.get_final_transform().affine_inverse() * position)


## Sends one event of a mouse_click, mouse_motion or mouse_drag into [param viewport]: through Input
## for the game's window, pushed into any other, since Input reaches only the game's window.
## [param viewport] is a Variant because a press can close its window.
func _send(viewport: Variant, event: InputEventMouse) -> void:
	if not is_instance_valid(viewport):
		return
	if viewport == _host.get_tree().root:
		Input.parse_input_event(event)
		return
	if event is InputEventMouseButton:
		_pushed_held = event.button_mask
	var held: Object = viewport
	(held as Viewport).push_input(event)


## The buttons held in [param viewport] before the next event sent there. A Variant for the reason
## [method _send] gives.
func _held_in(viewport: Variant) -> int:
	return Input.get_mouse_button_mask() if viewport == _host.get_tree().root else _pushed_held


## The viewport whose GUI says what is under the pointer: the named node's own, which for an
## embedded window is not [param viewport]. Read before the events, since they may free the node.
static func _own_of(aim: Dictionary, viewport: Viewport) -> Viewport:
	if not aim.has("node"):
		return viewport
	var named: Node = aim["node"]
	return named.get_viewport()


## The path of the control under the pointer in [param own], or null, read once the events are
## handled. A Variant for the reason [method _send] gives.
func _hovered_path(own: Variant) -> Variant:
	if not is_instance_valid(own):
		return null
	var held: Object = own
	var hovered: Control = _hover.hovered_in(held as Viewport)
	if hovered == null:
		return null
	return str(hovered.get_path())


## The movement a pointer arriving at [param position] carries: the distance from where the last
## injected event put it, none for the first. Recorded with how long it took, at least a frame.
func _arrive(position: Vector2) -> Vector2:
	var now: int = Time.get_ticks_usec()
	var relative: Vector2 = position - _pointer if _pointer_placed else Vector2.ZERO
	var took: float = float(now - _pointer_at_usec) / 1_000_000.0 if _pointer_placed else 0.0
	_arrival_seconds = maxf(took, 1.0 / 60.0)
	_pointer_at_usec = now
	_pointer = position
	_pointer_placed = true
	return relative


## Presses [param params].action and lets go unless asked to hold it. Whole by default, as
## [method click] is: an action left down is a press that never ends. `pressed` true holds it down,
## false lets go of one being held.
func inject_action(params: Dictionary) -> Dictionary:
	var action: String = str(params.get("action", ""))
	var held: bool = GdhRead.as_bool(params.get("pressed", true), true)
	var whole: bool = not params.has("pressed")
	var strength: float = GdhRead.as_float(params.get("strength", 1.0), 1.0)

	if action.is_empty():
		return { "type": "error", "message": "Action name required" }

	if not InputMap.has_action(action):
		return { "type": "error", "message": GdhValues.no_action(action) }
	var holding: Variant = GdhValues.held_for(params)
	if holding is String:
		return { "type": "error", "message": holding }
	var frames: int = holding

	var focused: String = GdhValues.focus_path(_host)
	_say_action(action, whole or held, strength)
	var shortcuts: Dictionary = { "shortcuts": [], "shortcut_pressed": null }
	if whole or held:
		shortcuts = await GdhValues.press_shortcuts(_host.get_tree().root, action)
	var lasted: Variant = GdhValues.split_half("action %s" % action, held) if not whole else null
	if whole:
		# A frame between the halves at least, as a click has, so a press listener and a release
		# listener each get a frame.
		lasted = await GdhValues.hold(_host.get_tree(), frames)
		_say_action(action, false, strength)
	# The engine hands a parsed event on at the next frame, so the focus is read after one.
	await _host.get_tree().process_frame

	var answer: Dictionary = {
		"type": "input_injected",
		"input_type": "action",
		"action": action,
		"shortcuts": shortcuts["shortcuts"],
		"shortcut_pressed": shortcuts["shortcut_pressed"],
		"pressed": held and not whole,
		"whole": whole,
		"held_frames": GdhValues.held_answer(lasted),
		"held_for": lasted,
	}
	return GdhValues.focus_noted(answer, focused, _host)


func _say_action(action: String, down: bool, strength: float) -> void:
	var event: InputEventAction = InputEventAction.new()
	event.action = action
	event.pressed = down
	event.strength = strength
	Input.parse_input_event(event)


func inject_key(params: Dictionary) -> Dictionary:
	var keycode_raw: Variant = params.get("keycode", 0)
	var held: bool = GdhRead.as_bool(params.get("pressed", true), true)
	var whole: bool = not params.has("pressed")
	var named: String = keycode_raw if keycode_raw is String else ""
	var keycode: int = 0 if keycode_raw is String else GdhRead.as_int(keycode_raw)
	var holding: Variant = GdhValues.held_for(params)
	if holding is String:
		return { "type": "error", "message": holding }
	var frames: int = holding

	var event: InputEventKey = InputEventKey.new()
	event.pressed = whole or held

	if not named.is_empty():
		event.keycode = OS.find_keycode_from_string(named)
		if event.keycode == KEY_NONE:
			return { "type": "error", "message": GdhValues.unknown_key(named) }
	elif keycode > 0:
		event.keycode = keycode as Key
	else:
		return {
			"type": "error",
			"message":
			'keycode is required: a key name, such as "Space" or "A", or its Godot keycode.',
		}

	# A real key event carries keycode, physical_keycode and key_label, and InputMap consults
	# whichever the bound event declares. With only keycode set, an action bound by physical key
	# would never match.
	event.physical_keycode = event.keycode
	event.key_label = event.keycode

	event.shift_pressed = GdhRead.as_bool(params.get("shift", false))
	event.ctrl_pressed = GdhRead.as_bool(params.get("ctrl", false))
	event.alt_pressed = GdhRead.as_bool(params.get("alt", false))

	# The fourth thing a real event carries, and the only one a text field reads: LineEdit and
	# TextEdit insert `unicode` and ignore the keycode. Godot's keycodes for printable keys are the
	# code points.
	event.unicode = GdhValues.glyph_of(event.keycode, event.shift_pressed)

	var focused: String = GdhValues.focus_path(_host)
	var field: Control = GdhTyping.focus_owner(_host.get_tree().root)
	var before: Dictionary = GdhTyping.field_before(field)
	Input.parse_input_event(event)
	var lasted: Variant = (
		GdhValues.split_half("key %d" % event.keycode, held) if not whole else null
	)
	if whole:
		lasted = await GdhValues.hold(_host.get_tree(), frames)
		var up: InputEventKey = event.duplicate()
		up.pressed = false
		Input.parse_input_event(up)
	await _host.get_tree().process_frame

	var answer: Dictionary = {
		"type": "input_injected",
		"input_type": "key",
		"held_frames": GdhValues.held_answer(lasted),
		"held_for": lasted,
		"keycode": event.keycode,
		"physical_keycode": event.physical_keycode,
		"shift": event.shift_pressed,
		"ctrl": event.ctrl_pressed,
		"alt": event.alt_pressed,
		"unicode": event.unicode,
		"actions": GdhValues.actions_of(event),
		"pressed": held and not whole,
		"whole": whole,
	}
	return GdhTyping.field_noted(GdhValues.focus_noted(answer, focused, _host), field, before)


## Clicks a mouse button at a position and lets go unless asked to hold it. Whole by default,
## because much of a UI acts on the release: a rich label opens its link then. `pressed` asks for
## one half, true holding the button down, false letting go of one being held.
func inject_mouse_click(params: Dictionary) -> Dictionary:
	var aimed: Variant = GdhMouse.aim_of(params, _host.get_tree().root)
	if aimed is String:
		return { "type": "error", "message": aimed }
	var aim: Dictionary = aimed
	var point: Variant = GdhMouse.read_point(params, "x", "y")
	if point is String:
		return { "type": "error", "message": point }
	var local: Vector2 = point
	var placed: Dictionary = GdhMouse.carried(aim, local, _host.get_tree().root)
	var viewport: Viewport = placed["viewport"]
	var position: Vector2 = placed["position"]
	var button: int = GdhMouse.button_of(params.get("button", MOUSE_BUTTON_LEFT))
	if button < 0:
		return GdhMouse.no_such_button(params.get("button"))
	var held: bool = GdhRead.as_bool(params.get("pressed", true), true)
	var double: bool = GdhRead.as_bool(params.get("doubleClick", false))
	# A wheel step is a press and a release together, as a mouse sends one. A lone wheel press left
	# the viewport's mouse focus on the control with the wheel's bit in the mask, so every later
	# click landed on it.
	var notch: bool = held and GdhMouse.mask_of(button) == 0
	var whole: bool = notch or not params.has("pressed")
	var holding: Variant = GdhValues.held_for(params)
	if holding is String:
		return { "type": "error", "message": holding }
	var frames: int = holding
	if notch and params.has("holdFrames"):
		return {
			"type": "error",
			"message": "A wheel step is pressed and let go at once, so holdFrames cannot hold one.",
		}

	# A button pressed somewhere puts the pointer there: the motion after a held press measures its
	# drag from the press.
	var _moved: Vector2 = _arrive(position)
	var supplied: bool = _follow_in(viewport, position)
	var at: Array[Vector2] = [position]
	var where: Dictionary = GdhMouse.where(aim, viewport, at)
	var own: Viewport = _own_of(aim, viewport)
	var pressing: Dictionary = _hover.press_of(aim, viewport, position) if held else {}
	# Read in the viewport the click lands in, since a click into a SubViewport moves that one's
	# focus and leaves the root's alone.
	var focus_before: String = _focus_of(viewport)
	# A double click's first click goes whole before it, as [method _click_button] sends one.
	if double and held and not notch:
		_send(viewport, GdhMouse.button_event(position, button, true, false, _held_in(viewport)))
		await _host.get_tree().process_frame
		_send(viewport, GdhMouse.button_event(position, button, false, false, _held_in(viewport)))
		await _host.get_tree().process_frame
	var press: InputEventMouseButton = GdhMouse.button_event(
		position, button, whole or held, double, _held_in(viewport)
	)
	_send(viewport, press)
	var lasted: Variant = GdhValues.split_half("mouse %d" % button, held) if not whole else null
	if notch:
		_send(viewport, GdhMouse.button_event(position, button, false, false, _held_in(viewport)))
	elif whole:
		# A frame between the halves at least, as inject_action has.
		lasted = await GdhValues.hold(_host.get_tree(), frames)
		_send(viewport, GdhMouse.button_event(position, button, false, false, _held_in(viewport)))
	# Input hands the events on at the next frame, so the control under the pointer is read after
	# it.
	await _host.get_tree().process_frame
	var hovered_path: Variant = _hovered_path(own)

	var answer: Dictionary = {
		"type": "input_injected",
		"input_type": "mouse_click",
		"held_frames": GdhValues.held_answer(lasted),
		"held_for": lasted,
		"position": [position.x, position.y],
		"button": button,
		"hovered": hovered_path,
		"actions": GdhValues.actions_of(press),
		"pressed": held and not whole,
		"whole": whole,
		"double": double,
	}
	answer.merge(where)
	answer.merge(pressing)
	return _pointer_noted(_hover_noted(_focus_moved(answer, viewport, focus_before), supplied))


## Moves the pointer to a position, with the movement taken from where the last injected event put
## it unless the caller says otherwise. A real pointer never arrives without a `relative`, and a
## control that drags reads it rather than the position.
func inject_mouse_motion(params: Dictionary) -> Dictionary:
	var aimed: Variant = GdhMouse.aim_of(params, _host.get_tree().root)
	if aimed is String:
		return { "type": "error", "message": aimed }
	var aim: Dictionary = aimed
	var point: Variant = GdhMouse.read_point(params, "x", "y")
	if point is String:
		return { "type": "error", "message": point }
	var local: Vector2 = point
	var placed: Dictionary = GdhMouse.carried(aim, local, _host.get_tree().root)
	var viewport: Viewport = placed["viewport"]
	var position: Vector2 = placed["position"]
	var relative: Vector2 = _arrive(position)
	if params.has("relativeX") or params.has("relativeY"):
		relative = Vector2(
			GdhRead.as_float(params.get("relativeX", 0.0)),
			GdhRead.as_float(params.get("relativeY", 0.0))
		)

	var supplied: bool = _follow_in(viewport, position)
	var at: Array[Vector2] = [position]
	var where: Dictionary = GdhMouse.where(aim, viewport, at)
	var own: Viewport = _own_of(aim, viewport)
	_send(viewport, _motion(position, relative, _held_in(viewport)))
	await _host.get_tree().process_frame

	var answer: Dictionary = {
		"type": "input_injected",
		"input_type": "mouse_motion",
		"position": [position.x, position.y],
		"relative": [relative.x, relative.y],
		"hovered": _hovered_path(own),
	}
	answer.merge(where)
	return _pointer_noted(_hover_noted(answer, supplied))


## Drags with a mouse button from one point to another through any points between: the press, one
## motion each process frame along the stroke, and the release a frame after. One motion a frame
## because the engine merges the motions of one frame into a single event.
func inject_mouse_drag(params: Dictionary) -> Dictionary:
	var aimed: Variant = GdhMouse.aim_of(params, _host.get_tree().root)
	if aimed is String:
		return { "type": "error", "message": aimed }
	var aim: Dictionary = aimed
	var stroke: Variant = GdhMouse.stroke_of(params)
	if stroke is String:
		return { "type": "error", "message": stroke }
	var named: Array[Vector2] = stroke
	var points: Array[Vector2] = []
	var viewport: Viewport = _host.get_tree().root
	for local: Vector2 in named:
		var placed: Dictionary = GdhMouse.carried(aim, local, _host.get_tree().root)
		viewport = placed["viewport"]
		points.append(placed["position"])
	var button: int = GdhMouse.button_of(params.get("button", MOUSE_BUTTON_LEFT))
	if button < 0:
		return GdhMouse.no_such_button(params.get("button"))
	var own: int = GdhMouse.mask_of(button)
	if own == 0:
		return {
			"type": "error",
			"message":
			"A wheel step has no held position to drag from: give left, right or middle.",
		}
	var frames: int = GdhRead.as_int(params.get("frames", 0), 0)
	if frames < 1 or frames > GdhValues.MOST_HELD:
		return {
			"type": "error",
			"message": "frames is %d, and it takes 1 to %d." % [frames, GdhValues.MOST_HELD],
		}

	var lengths: Array[float] = GdhMouse.lengths_of(points)
	var start: Vector2 = points[0]
	var end: Vector2 = points[points.size() - 1]
	var _moved: Vector2 = _arrive(start)
	var supplied: bool = _follow_in(viewport, start)
	var where: Dictionary = GdhMouse.where(aim, viewport, points)
	var hovered_in: Viewport = _own_of(aim, viewport)
	var pressing: Dictionary = _hover.press_of(aim, viewport, start)
	_send(viewport, GdhMouse.button_event(start, button, true, false, _held_in(viewport)))
	var travelled: Vector2 = Vector2.ZERO
	var sent: int = 0
	for step: int in range(1, frames + 2):
		await _host.get_tree().process_frame
		# A window other than the game's can be closed by what the stroke moves, leaving nothing for
		# the rest to go to.
		if not is_instance_valid(viewport):
			return {
				"type": "error",
				"message":
				(
					(
						"%s was freed after the press and %d of %d motions, so the rest of the "
						+ "stroke and the release went nowhere"
					)
					% [where["window"], sent, frames]
				),
			}
		if step > frames:
			break
		var at: Vector2 = GdhMouse.along(points, lengths, float(step) / frames)
		var relative: Vector2 = _arrive(at)
		travelled += relative
		supplied = _follow_in(viewport, at) or supplied
		_send(viewport, _motion(at, relative, _held_in(viewport)))
		sent += 1
	_send(viewport, GdhMouse.button_event(end, button, false, false, _held_in(viewport)))
	await _host.get_tree().process_frame

	var answer: Dictionary = {
		"type": "input_injected",
		"input_type": "mouse_drag",
		"from": [start.x, start.y],
		"to": [end.x, end.y],
		"button": button,
		"motions": frames,
		"relative_total": [travelled.x, travelled.y],
		"hovered": _hovered_path(hovered_in),
	}
	answer.merge(where)
	answer.merge(pressing)
	return _pointer_noted(_hover_noted(answer, supplied))


## A whole click on a Control: the pointer moves onto its centre, the button goes down, a frame
## passes, the button comes up, since BaseButton fires on the release. A control out of sight in a
## ScrollContainer is scrolled to first. `says` finds and presses in one frame.
func click(params: Dictionary) -> Dictionary:
	var target: Dictionary = _click_target(params)
	if target.has("message"):
		return target
	var node_path: String = target["path"]
	var wanted: String = str(params.get("says", ""))
	var found: Variant = target["found"]
	var item: Variant = target["item"]

	var standing: Dictionary = GdhValues.node_at(_host.get_tree().root, node_path)
	if standing.has("message"):
		return standing
	var node: Node = standing["node"]
	var named_point: Variant = GdhMouse.point_in(params, node, node_path, item != null)
	if named_point is String:
		return { "type": "error", "message": named_point }
	if node is Node3D:
		var spatial: Node3D = node
		return await _click_in_the_world(node_path, spatial, params)
	var refused: String = _click_refusal(node, node_path)
	if not refused.is_empty():
		return { "type": "error", "message": refused }
	var control: Control = node

	var aiming: Dictionary = await _click_aim(control, node_path, named_point, item, found, wanted)
	if aiming.has("message"):
		return aiming
	var aim: Vector2 = aiming["aim"]

	# In the control's own viewport first, which is the space its scrolling happens in.
	var own: Viewport = control.get_viewport()
	var item_scrolled: bool = aiming["scrolled"]
	var at_centre: bool = aiming["at_centre"]
	var scrolling: Dictionary = await _click_scrolled(control, node_path, aim, item_scrolled)
	if scrolling.has("message"):
		return scrolling
	var scrolled: bool = scrolling["scrolled"]
	var local: Vector2 = scrolling["local"]

	# A control taller or wider than what shows it has its centre out of sight at every scroll, and
	# a player clicks the part they can see.
	var on_part: bool = false
	var middle: Variant = _middle_of_shown_part(control, own, local, at_centre)
	if middle != null:
		local = middle
		on_part = true

	var reached: Dictionary = GdhScreen.reach(own, local)
	var viewport: Viewport = reached["viewport"]
	var centre: Vector2 = reached["point"]
	var position: Vector2 = viewport.get_final_transform() * centre
	# The GUI only delivers to what is inside the viewport, so a centre outside the viewport it is
	# drawn in, the one showing that on the screen, or clipped by a ScrollContainer would reach
	# nothing. Said of the one at fault, with its rect and the point in it.
	var aimed: String = (
		"its centre" if named_point == null else "the point %s clicked" % [named_point]
	)
	var out_there: String = _out_of_reach(control, node_path, local, reached, scrolled, aimed)
	if not out_there.is_empty():
		return { "type": "error", "message": out_there }
	var button: int = GdhMouse.button_of(params.get("button", MOUSE_BUTTON_LEFT))
	if button < 0:
		return GdhMouse.no_such_button(params.get("button"))
	var double: bool = GdhRead.as_bool(params.get("double", false))

	var arrival: Dictionary = _click_arrival(control, node_path, viewport, position, centre)
	var gui: Viewport = control.get_viewport()
	var focus_before: String = _focus_of(gui)
	var watch: GdhClickWatch = GdhClickWatch.new(control)
	var press: InputEventMouseButton = await _click_button(viewport, position, button, double)
	# The release is what a button acts on, and a queue_free it causes lands at the end of this
	# frame, so a frame passes first.
	await _host.get_tree().process_frame
	watch.stop()

	# What became of the control: still in the tree, taken out of it, or freed. A button that opened
	# another screen is the second or third.
	var afterwards: String = GdhValues.afterwards(control)

	var answer: Dictionary = {
		"type": "clicked",
		"path": node_path,
		"position": _values.serialize(position),
		"button": button,
		"double": double,
		"hovered": arrival["hovered_path"],
		"landed": arrival["landed"],
		"actions": GdhValues.actions_of(press),
		"control_afterwards": afterwards,
		"scrolled_into_view": scrolled,
	}
	var why_not_landed: String = arrival["why_not_landed"]
	_click_noted(answer, on_part, why_not_landed, found)
	watch.describe(answer)
	if not watch.links.is_empty():
		answer["link_meta"] = _values.serialize(watch.links.back())
	var supplied: bool = arrival["supplied"]
	return _pointer_noted(_hover_noted(_focus_moved(answer, gui, focus_before), supplied))


## Who a click is for: `{"path", "found", "item"}`, or the refusal when there is none or the path is
## missing.
func _click_target(params: Dictionary) -> Dictionary:
	var node_path: String = str(params.get("path", ""))
	var wanted: String = str(params.get("says", ""))
	var found: Variant = null
	var item: Variant = null
	if not wanted.is_empty():
		var picked: Dictionary = GdhTargets.control_saying(
			_host.get_tree().root,
			"/root" if node_path.is_empty() else node_path,
			wanted,
			params.get("index")
		)
		if picked.has("message"):
			return picked
		node_path = picked["path"]
		found = picked["found"]
		item = picked.get("item")
	if node_path.is_empty():
		return {
			"type": "error",
			"message": "click needs a path, or says to find the control by its words",
		}
	return { "path": node_path, "found": found, "item": item }


func _click_refusal(node: Node, node_path: String) -> String:
	if not node is Control:
		return "%s is a %s, not a Control or a Node3D" % [node_path, node.get_class()]
	var control: Control = node
	return GdhMouse.takes_no_click(control, node_path, _host.get_tree().paused)


## Where in [param control] a click goes: `{"aim", "at_centre", "scrolled"}`, or the refusal from
## placing an item of a list.
func _click_aim(
	control: Control,
	node_path: String,
	named_point: Variant,
	item: Variant,
	found: Variant,
	wanted: String
) -> Dictionary:
	# Words that are part of a rich label are pressed where they are drawn, since its middle can be
	# on other words, a link among them.
	var aim: Vector2 = control.size * 0.5
	var at_centre: bool = true
	var item_scrolled: bool = false
	if named_point != null:
		aim = named_point
		at_centre = false
	if item != null:
		var found_by_words: Dictionary = found
		var placed_item: Dictionary = await GdhItems.in_view(
			_host.get_tree(), control, node_path, item, wanted, found_by_words
		)
		if placed_item.has("message"):
			return placed_item
		aim = placed_item["point"]
		at_centre = false
		item_scrolled = placed_item["scrolled"]
	var rich: RichTextLabel = control as RichTextLabel
	if found != null and rich != null and named_point == null:
		var placed: Dictionary = GdhSays.point_on_words(rich, wanted)
		var found_here: Dictionary = found
		if placed.has("point"):
			aim = placed["point"]
			at_centre = false
			found_here["pressedOn"] = "the words"
		elif placed.has("unplaced"):
			found_here["pressedOn"] = "the middle of the label"
			found_here["note"] = "%s, so the press went to the label's middle" % placed["unplaced"]
	return { "aim": aim, "at_centre": at_centre, "scrolled": item_scrolled }


## Brings [param control] into sight when it is not, and answers `{"scrolled", "local"}`. The
## refusal when the control left the tree while it scrolled.
func _click_scrolled(
	control: Control, node_path: String, aim: Vector2, item_scrolled: bool
) -> Dictionary:
	var own: Viewport = control.get_viewport()
	var local: Vector2 = control.get_global_transform_with_canvas() * aim

	# A control out of sight inside a ScrollContainer is one scroll away. Out of sight is judged
	# against what it is clipped to, not the viewport: a row scrolled off the top of its container
	# is inside the viewport behind whatever is drawn there.
	var scrolled: bool = item_scrolled
	if not GdhScreen.in_sight(control, own, local):
		scrolled = await GdhScreen.scroll_into_view(control, _host.get_tree()) or item_scrolled
		var left: String = GdhValues.afterwards(control)
		if left != "in_tree":
			return {
				"type": "error",
				"message":
				(
					"%s was %s while it was being scrolled into view, so nothing was clicked"
					% [node_path, "freed" if left == "freed" else "taken out of the tree"]
				),
			}
		local = control.get_global_transform_with_canvas() * aim
	return { "scrolled": scrolled, "local": local }


## The middle of the part of [param control] on screen, in the viewport [param own], when the click
## is at its centre, the centre is out of sight and that middle lies on the control. Null otherwise.
func _middle_of_shown_part(
	control: Control, own: Viewport, local: Vector2, at_centre: bool
) -> Variant:
	if not at_centre or GdhScreen.in_sight(control, own, local):
		return null
	var part: Variant = GdhScreen.shown_part(control)
	if not part is Rect2:
		return null
	var seen: Rect2 = part
	var middle: Vector2 = seen.get_center()
	var back: Vector2 = control.get_global_transform_with_canvas().affine_inverse() * middle
	if seen.has_area() and Rect2(Vector2.ZERO, control.size).has_point(back):
		return middle
	return null


func _click_arrival(
	control: Control, node_path: String, viewport: Viewport, position: Vector2, centre: Vector2
) -> Dictionary:
	# Pushed into the viewport rather than through Input, which flushes at the next frame, so the
	# hovered control read below would be the one from before the move.
	viewport.push_input(_motion(position, _arrive(position)))
	var supplied: bool = _hover.follow(viewport, centre)
	# What the engine thinks is under the pointer, read before the press and in full, path included:
	# a button that opens the next screen takes the menu out of the tree. Asked of the control's own
	# viewport, since for an embedded window the window keeps the GUI state.
	var hovered: Control = _hover.hovered_in(control.get_viewport())
	var hovered_path: Variant = null
	if hovered != null:
		hovered_path = str(hovered.get_path())
	var landed: bool = hovered == control or (hovered != null and control.is_ancestor_of(hovered))
	# Why a miss missed, said before the press: the press can free the control and what covers it,
	# and restacks windows.
	var why_not_landed: String = ""
	# A Label and a TextureRect ignore the pointer unless told otherwise, so the click goes to what
	# is under them.
	if not landed and control.mouse_filter == Control.MOUSE_FILTER_IGNORE:
		why_not_landed = (
			"%s's mouse_filter is ignore, so the pointer passes through it to what is under it"
			% node_path
		)
	elif not landed:
		var cover: Node = GdhTargets.drawn_over(control)
		if cover != null:
			why_not_landed = "%s is drawn over it at the point clicked" % cover.get_path()
	return {
		"supplied": supplied,
		"hovered_path": hovered_path,
		"landed": landed,
		"why_not_landed": why_not_landed,
	}


func _click_noted(
	answer: Dictionary,
	on_part: bool,
	why_not_landed: String,
	found: Variant,
) -> void:
	if on_part:
		answer["pressed_on"] = (
			"the middle of the part on screen, since no scroll brings its centre into view"
		)
	if not why_not_landed.is_empty():
		answer["why_not_landed"] = why_not_landed
	if found != null:
		answer["found"] = found


## Why a click at [param control]'s centre, or at the point [param aimed] names, would reach
## nothing, or "": the point is outside its viewport, outside the one showing that on screen, or
## clipped by a ScrollContainer. A refusal names the one at fault with the point in its own space.
func _out_of_reach(
	control: Control,
	node_path: String,
	local: Vector2,
	reached: Dictionary,
	scrolled: bool,
	aimed: String
) -> String:
	var after: String = (
		". It was scrolled as far as what holds it goes and is still out there" if scrolled else ""
	)
	for place: Array in [[control.get_viewport(), local], [reached["viewport"], reached["point"]]]:
		var viewport: Viewport = place[0]
		var point: Vector2 = place[1]
		if viewport.get_visible_rect().has_point(point):
			continue
		var which: String = (
			"" if viewport == _host.get_tree().root else " of %s" % viewport.get_path()
		)
		return (
			"%s has %s at %s, outside the viewport%s %s, so nothing can click it%s%s"
			% [
				node_path,
				aimed,
				point,
				which,
				viewport.get_visible_rect(),
				after,
				_no_window_note(viewport),
			]
		)
	var holder: ScrollContainer = GdhScreen.clipped_by(control, local)
	if holder == null:
		return ""
	return (
		"%s has %s at %s, outside the part of %s that shows it, so nothing can click it%s"
		% [
			node_path,
			aimed,
			local,
			holder.get_path(),
			after if scrolled else ". It could not be scrolled into view",
		]
	)


func _no_window_note(viewport: Viewport) -> String:
	return GdhTargets.no_window_note(viewport, _host.get_tree().root)


## Sends a click's press or release into [param viewport], through Input for the game's own window
## so Input knows a button is held: a PopupMenu lets the release go by only then. Any other viewport
## is pushed into directly. A double click is a whole click, then a second press marked double.
func _click_button(
	viewport: Viewport, position: Vector2, button: int, double: bool
) -> InputEventMouseButton:
	if double:
		_press_button(viewport, GdhMouse.button_event(position, button, true, false))
		await _host.get_tree().process_frame
		_press_button(viewport, GdhMouse.button_event(position, button, false, false))
		await _host.get_tree().process_frame
	var press: InputEventMouseButton = GdhMouse.button_event(position, button, true, double)
	_press_button(viewport, press)
	await _host.get_tree().process_frame
	_press_button(viewport, GdhMouse.button_event(position, button, false, false))
	return press


## A Variant for the reason [method _send] gives.
func _press_button(viewport: Variant, event: InputEventMouseButton) -> void:
	if not is_instance_valid(viewport):
		return
	if viewport == _host.get_tree().root:
		Input.parse_input_event(event)
		# Delivered now, as a push is: the answer is read a frame after the release, and a button
		# that frees itself has to be gone by then.
		Input.flush_buffered_events()
	else:
		var held: Object = viewport
		(held as Viewport).push_input(event)


## A whole click aimed at where a 3D node is drawn, for a game that picks with a ray out of the
## cursor. It says where the click went and whether the interface took it. Whether the game's own
## picking chose this node is the game's rule and is not claimed.
func _click_in_the_world(node_path: String, item: Node3D, params: Dictionary) -> Dictionary:
	if not item.is_visible_in_tree():
		return {
			"type": "error",
			"message":
			(
				"%s is not visible%s, so nothing can click it"
				% [node_path, GdhTargets.why_hidden(item)]
			),
		}

	var found: Dictionary = GdhQueries.in_frame(item)
	if found.is_empty():
		return {
			"type": "error",
			"message":
			(
				"%s is not in a viewport with a current Camera3D, so there is nowhere to click it"
				% node_path
			),
		}
	if not found.has("aim"):
		return {
			"type": "error",
			"message":
			"%s is behind the camera drawing it, so it is not on screen to click" % node_path,
		}

	var viewport: Viewport = item.get_viewport()
	var aim: Vector2 = found["aim"]
	if not viewport.get_visible_rect().has_point(aim):
		return {
			"type": "error",
			"message":
			(
				"%s is drawn at %s, outside the viewport %s, so nothing can click it%s"
				% [node_path, aim, viewport.get_visible_rect(), _no_window_note(viewport)]
			),
		}

	var out: Array[Dictionary] = GdhScreen.steps_out(viewport, aim)
	var arriving: Viewport = out.back()["viewport"]
	var reached_point: Vector2 = out.back()["point"]
	# Checked where the pointer arrives as well as where the node is drawn: a room in a SubViewport
	# larger than its container has points outside everything on screen.
	if arriving != viewport and not arriving.get_visible_rect().has_point(reached_point):
		return {
			"type": "error",
			"message":
			(
				(
					"%s is drawn at %s, which is %s on the screen, outside the viewport %s, so "
					+ "nothing can click it%s"
				)
				% [
					node_path,
					aim,
					reached_point,
					arriving.get_visible_rect(),
					_no_window_note(arriving),
				]
			),
		}
	var position: Vector2 = arriving.get_final_transform() * reached_point
	var button: int = GdhMouse.button_of(params.get("button", MOUSE_BUTTON_LEFT))
	if button < 0:
		return GdhMouse.no_such_button(params.get("button"))
	var double: bool = GdhRead.as_bool(params.get("double", false))

	arriving.push_input(_motion(position, _arrive(position)))
	var supplied: bool = _hover.follow(arriving, reached_point)
	# Read before the press, for the reason the Control click reads it: a panel may sit over the
	# room, and the press can change that.
	var through: Dictionary = GdhScreen.through_the_interface(out, _hover)
	var hovered_path: Variant = through["hovered"]

	var _press: InputEventMouseButton = await _click_button(arriving, position, button, double)
	await _host.get_tree().process_frame

	return _pointer_noted(
		_hover_noted(
			{
				"type": "clicked",
				"path": node_path,
				"position": _values.serialize(position),
				"button": button,
				"double": double,
				"hovered": hovered_path,
				# The interface did not take it, so it reached the game's own input: as near to
				# "landed" as anything outside the game can say.
				"landed": through["landed"],
				"camera": found["camera"],
			},
			supplied
		)
	)


## The buttons a real pointer event carries are those held as it happens, so a motion between a held
## click and its release is a drag to a control reading the mask. Also the speed, which only the
## platform fills in: a menu ignores a motion with none.
func _motion(position: Vector2, relative: Vector2, held: int = -1) -> InputEventMouseMotion:
	var event: InputEventMouseMotion = InputEventMouseMotion.new()
	event.position = position
	event.global_position = position
	event.relative = relative
	event.screen_relative = relative
	event.velocity = relative / _arrival_seconds
	event.screen_velocity = event.velocity
	event.button_mask = Input.get_mouse_button_mask() if held < 0 else held
	return event


## What a click on one control heard: a rich label link, a toggle's state either side of the press
## and its pressed signal. It listens from construction until [method stop].
class GdhClickWatch:
	extends RefCounted

	var links: Array = []
	var _rich: RichTextLabel
	var _toggle: BaseButton
	var _was_pressed: Variant = null
	var _fired: bool = false
	var _on_rich_text: bool = false

	func _init(control: Control) -> void:
		# The link a rich label says was pressed.
		_rich = control as RichTextLabel
		_on_rich_text = _rich != null
		if _on_rich_text:
			var _listening: int = _rich.meta_clicked.connect(_heard_link)
		# A toggle's state either side of the press, since landing says nothing of it. A click the
		# game undid reads the same before and after.
		_toggle = control as BaseButton
		if _toggle != null and _toggle.toggle_mode:
			_was_pressed = _toggle.button_pressed
		# Whether the button's own pressed signal came, which landing does not say either.
		if _toggle != null:
			var _hearing: int = _toggle.pressed.connect(_heard_press)

	func _heard_link(meta: Variant) -> void:
		links.append(meta)

	func _heard_press() -> void:
		_fired = true

	func stop() -> void:
		if (_rich != null
				and is_instance_valid(_rich)
				and _rich.meta_clicked.is_connected(_heard_link)):
			_rich.meta_clicked.disconnect(_heard_link)
		if (
			_toggle != null
			and is_instance_valid(_toggle)
			and _toggle.pressed.is_connected(_heard_press)
		):
			_toggle.pressed.disconnect(_heard_press)

	func describe(answer: Dictionary) -> void:
		if _was_pressed != null:
			var now_pressed: Variant = null
			if is_instance_valid(_toggle):
				now_pressed = _toggle.button_pressed
			answer["pressed"] = { "before": _was_pressed, "after": now_pressed }
		if _toggle != null:
			answer["pressed_signal"] = _fired
		# Whether a link was pressed apart from what it carries: a bare [url] reports an empty meta,
		# which would read like a press that reached no link.
		if _on_rich_text:
			answer["link_pressed"] = not links.is_empty()
