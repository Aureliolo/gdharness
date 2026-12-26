extends "runtime_clicks.gd"

const GdhTyping = preload("runtime_typing.gd")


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

	var focused: String = GdhValues.focus_path(host)
	_say_action(action, whole or held, strength)
	var shortcuts: Dictionary = { "shortcuts": [], "shortcut_pressed": null }
	if whole or held:
		shortcuts = await GdhValues.press_shortcuts(host.get_tree().root, action)
	var lasted: Variant = GdhValues.split_half("action %s" % action, held) if not whole else null
	if whole:
		lasted = await GdhValues.hold(host.get_tree(), frames)
		_say_action(action, false, strength)
	# The engine hands a parsed event on at the next frame, so the focus is read after one.
	await host.get_tree().process_frame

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
	return GdhValues.focus_noted(answer, focused, host)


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
	# whichever the bound event declares.
	event.physical_keycode = event.keycode
	event.key_label = event.keycode

	event.shift_pressed = GdhRead.as_bool(params.get("shift", false))
	event.ctrl_pressed = GdhRead.as_bool(params.get("ctrl", false))
	event.alt_pressed = GdhRead.as_bool(params.get("alt", false))

	# LineEdit and TextEdit insert `unicode` and ignore the keycode.
	event.unicode = GdhValues.glyph_of(event.keycode, event.shift_pressed)

	var focused: String = GdhValues.focus_path(host)
	var field: Control = GdhTyping.focus_owner(host.get_tree().root)
	var before: Dictionary = GdhTyping.field_before(field)
	Input.parse_input_event(event)
	var lasted: Variant = (
		GdhValues.split_half("key %d" % event.keycode, held) if not whole else null
	)
	if whole:
		lasted = await GdhValues.hold(host.get_tree(), frames)
		var up: InputEventKey = event.duplicate()
		up.pressed = false
		Input.parse_input_event(up)
	await host.get_tree().process_frame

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
	return GdhTyping.field_noted(GdhValues.focus_noted(answer, focused, host), field, before)


func inject_mouse_click(params: Dictionary) -> Dictionary:
	var aimed: Variant = GdhMouse.aim_of(params, host.get_tree().root)
	if aimed is String:
		return { "type": "error", "message": aimed }
	var aim: Dictionary = aimed
	var point: Variant = GdhMouse.read_point(params, "x", "y")
	if point is String:
		return { "type": "error", "message": point }
	var local: Vector2 = point
	var placed: Dictionary = GdhMouse.carried(aim, local, host.get_tree().root)
	var viewport: Viewport = placed["viewport"]
	var position: Vector2 = placed["position"]
	var button: int = GdhMouse.button_of(params.get("button", MOUSE_BUTTON_LEFT))
	if button < 0:
		return GdhMouse.no_such_button(params.get("button"))
	var held: bool = GdhRead.as_bool(params.get("pressed", true), true)
	var double: bool = GdhRead.as_bool(params.get("doubleClick", false))
	# A lone wheel press left the viewport's mouse focus on the control, so every later click landed
	# on it.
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

	var _moved: Vector2 = arrive(position)
	var supplied: bool = follow_in(viewport, position)
	var at: Array[Vector2] = [position]
	var where: Dictionary = GdhMouse.where(aim, viewport, at)
	var own: Viewport = own_of(aim, viewport)
	var pressing: Dictionary = hover.press_of(aim, viewport, position) if held else {}
	var focus_before: String = focus_of(viewport)
	if double and held and not notch:
		send(viewport, GdhMouse.button_event(position, button, true, false, held_in(viewport)))
		await host.get_tree().process_frame
		send(viewport, GdhMouse.button_event(position, button, false, false, held_in(viewport)))
		await host.get_tree().process_frame
	var press: InputEventMouseButton = GdhMouse.button_event(
		position, button, whole or held, double, held_in(viewport)
	)
	send(viewport, press)
	var lasted: Variant = GdhValues.split_half("mouse %d" % button, held) if not whole else null
	if notch:
		send(viewport, GdhMouse.button_event(position, button, false, false, held_in(viewport)))
	elif whole:
		lasted = await GdhValues.hold(host.get_tree(), frames)
		send(viewport, GdhMouse.button_event(position, button, false, false, held_in(viewport)))
	await host.get_tree().process_frame
	var hovered_path: Variant = path_hovered_in(own)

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
	return pointer_noted(hover_noted(focus_moved(answer, viewport, focus_before), supplied))


func inject_mouse_motion(params: Dictionary) -> Dictionary:
	var aimed: Variant = GdhMouse.aim_of(params, host.get_tree().root)
	if aimed is String:
		return { "type": "error", "message": aimed }
	var aim: Dictionary = aimed
	var point: Variant = GdhMouse.read_point(params, "x", "y")
	if point is String:
		return { "type": "error", "message": point }
	var local: Vector2 = point
	var placed: Dictionary = GdhMouse.carried(aim, local, host.get_tree().root)
	var viewport: Viewport = placed["viewport"]
	var position: Vector2 = placed["position"]
	var relative: Vector2 = arrive(position)
	if params.has("relativeX") or params.has("relativeY"):
		relative = Vector2(
			GdhRead.as_float(params.get("relativeX", 0.0)),
			GdhRead.as_float(params.get("relativeY", 0.0))
		)

	var supplied: bool = follow_in(viewport, position)
	var at: Array[Vector2] = [position]
	var where: Dictionary = GdhMouse.where(aim, viewport, at)
	var own: Viewport = own_of(aim, viewport)
	send(viewport, motion(position, relative, held_in(viewport)))
	await host.get_tree().process_frame

	var answer: Dictionary = {
		"type": "input_injected",
		"input_type": "mouse_motion",
		"position": [position.x, position.y],
		"relative": [relative.x, relative.y],
		"hovered": path_hovered_in(own),
	}
	answer.merge(where)
	return pointer_noted(hover_noted(answer, supplied))


func inject_mouse_drag(params: Dictionary) -> Dictionary:
	var aimed: Variant = GdhMouse.aim_of(params, host.get_tree().root)
	if aimed is String:
		return { "type": "error", "message": aimed }
	var aim: Dictionary = aimed
	var stroke: Variant = GdhMouse.stroke_of(params)
	if stroke is String:
		return { "type": "error", "message": stroke }
	var named: Array[Vector2] = stroke
	var points: Array[Vector2] = []
	var viewport: Viewport = host.get_tree().root
	for local: Vector2 in named:
		var placed: Dictionary = GdhMouse.carried(aim, local, host.get_tree().root)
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
	var _moved: Vector2 = arrive(start)
	var supplied: bool = follow_in(viewport, start)
	var where: Dictionary = GdhMouse.where(aim, viewport, points)
	var hovered_in: Viewport = own_of(aim, viewport)
	var pressing: Dictionary = hover.press_of(aim, viewport, start)
	send(viewport, GdhMouse.button_event(start, button, true, false, held_in(viewport)))
	var travelled: Vector2 = Vector2.ZERO
	var sent: int = 0
	for step: int in range(1, frames + 2):
		await host.get_tree().process_frame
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
		var relative: Vector2 = arrive(at)
		travelled += relative
		supplied = follow_in(viewport, at) or supplied
		send(viewport, motion(at, relative, held_in(viewport)))
		sent += 1
	send(viewport, GdhMouse.button_event(end, button, false, false, held_in(viewport)))
	await host.get_tree().process_frame

	var answer: Dictionary = {
		"type": "input_injected",
		"input_type": "mouse_drag",
		"from": [start.x, start.y],
		"to": [end.x, end.y],
		"button": button,
		"motions": frames,
		"relative_total": [travelled.x, travelled.y],
		"hovered": path_hovered_in(hovered_in),
	}
	answer.merge(where)
	answer.merge(pressing)
	return pointer_noted(hover_noted(answer, supplied))
