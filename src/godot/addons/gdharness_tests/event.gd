class_name GdhEvent
extends RefCounted
## Input events built in one line. A position is the window point, which is where
## `Input.parse_input_event` delivers and what `_gui_input` reads. The global position is set
## to the same point, as the window's own events carry it.


static func click(
	at: Vector2, button: MouseButton = MOUSE_BUTTON_LEFT, pressed: bool = true
) -> InputEventMouseButton:
	var made: InputEventMouseButton = InputEventMouseButton.new()
	made.button_index = button
	made.pressed = pressed
	made.position = at
	made.global_position = at
	if pressed:
		made.button_mask = _mask_of(button)
	return made


static func release(at: Vector2, button: MouseButton = MOUSE_BUTTON_LEFT) -> InputEventMouseButton:
	return click(at, button, false)


static func wheel(at: Vector2, up: bool = true) -> InputEventMouseButton:
	return click(at, MOUSE_BUTTON_WHEEL_UP if up else MOUSE_BUTTON_WHEEL_DOWN)


static func motion(
	at: Vector2, moved: Vector2 = Vector2.ZERO, held: int = 0
) -> InputEventMouseMotion:
	var made: InputEventMouseMotion = InputEventMouseMotion.new()
	made.position = at
	made.global_position = at
	made.relative = moved
	made.button_mask = held
	return made


## The key is set as both keycode and physical keycode, so a binding to either matches.
static func key(key_pressed: Key, pressed: bool = true) -> InputEventKey:
	var made: InputEventKey = InputEventKey.new()
	made.keycode = key_pressed
	made.physical_keycode = key_pressed
	made.pressed = pressed
	return made


static func pad(button: JoyButton, pressed: bool = true, device: int = 0) -> InputEventJoypadButton:
	var made: InputEventJoypadButton = InputEventJoypadButton.new()
	made.button_index = button
	made.pressed = pressed
	made.pressure = 1.0 if pressed else 0.0
	made.device = device
	return made


static func axis(axis_moved: JoyAxis, value: float, device: int = 0) -> InputEventJoypadMotion:
	var made: InputEventJoypadMotion = InputEventJoypadMotion.new()
	made.axis = axis_moved
	made.axis_value = value
	made.device = device
	return made


static func action(
	action_named: StringName, pressed: bool = true, strength: float = 1.0
) -> InputEventAction:
	var made: InputEventAction = InputEventAction.new()
	made.action = action_named
	made.pressed = pressed
	made.strength = strength if pressed else 0.0
	return made


## Parses [param event], a press, then the same event let go, flushing each. A press never let
## go stays held in [Input] for every later suite in the same engine.
static func press_and_release(event: InputEvent) -> void:
	Input.parse_input_event(event)
	Input.flush_buffered_events()
	var let_go: InputEvent = event.duplicate() as InputEvent
	let_go.set(&"pressed", false)
	if let_go is InputEventMouseButton:
		(let_go as InputEventMouseButton).button_mask = 0
	elif let_go is InputEventJoypadButton:
		(let_go as InputEventJoypadButton).pressure = 0.0
	elif let_go is InputEventAction:
		(let_go as InputEventAction).strength = 0.0
	Input.parse_input_event(let_go)
	Input.flush_buffered_events()


static func _mask_of(button: MouseButton) -> int:
	match button:
		MOUSE_BUTTON_LEFT:
			return MOUSE_BUTTON_MASK_LEFT
		MOUSE_BUTTON_RIGHT:
			return MOUSE_BUTTON_MASK_RIGHT
		MOUSE_BUTTON_MIDDLE:
			return MOUSE_BUTTON_MASK_MIDDLE
	return 0
