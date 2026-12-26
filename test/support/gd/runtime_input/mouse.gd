extends "keys.gd"

const GdhMouse = preload("res://addons/gdharness_runtime/runtime_mouse.gd")


func check_mouse(input: GdhInputCommands) -> void:
	var flat: Dictionary = await input.inject_mouse_click({ "x": 10, "y": 20, "button": "right" })
	if flat.get("position", []) != [10.0, 20.0] or flat.get("button", 0) != MOUSE_BUTTON_RIGHT:
		fail("flat click: %s" % JSON.stringify(flat))

	var numbered: Dictionary = await input.inject_mouse_click({ "x": 1, "y": 2, "button": 3 })
	if (
		numbered.get("position", []) != [1.0, 2.0]
		or numbered.get("button", 0) != MOUSE_BUTTON_MIDDLE
	):
		fail("click by button number: %s" % JSON.stringify(numbered))

	var short: Dictionary = await input.inject_mouse_click({ "x": 1 })
	var refusal: String = str(short.get("message", ""))
	if short.get("type", "") != "error" or not refusal.contains("x and y"):
		fail("a point missing y should be refused: %s" % JSON.stringify(short))

	var motion: Dictionary = await input.inject_mouse_motion(
		{ "x": 1, "y": 2, "relativeX": 3, "relativeY": 4 }
	)
	if motion.get("position", []) != [1.0, 2.0] or motion.get("relative", []) != [3.0, 4.0]:
		fail("flat motion: %s" % JSON.stringify(motion))

	var position_only: Dictionary = await input.inject_mouse_motion({ "position": [5, 6] })
	if position_only.get("type", "") != "error":
		fail("a position list is not a point: %s" % JSON.stringify(position_only))

	if GdhMouse.button_of("WHEEL_UP") != MOUSE_BUTTON_WHEEL_UP:
		fail("button names are read in any case")
	if GdhMouse.button_of(2) != MOUSE_BUTTON_RIGHT:
		fail("a numeric button is taken as it is")

	var unknown: Dictionary = await input.inject_mouse_click(
		{ "x": 1, "y": 1, "button": "scroll_up" }
	)
	if unknown.get("type", "") != "error":
		fail("a button name that is not one should be refused: %s" % JSON.stringify(unknown))
	for number: int in [0, 10, -3]:
		var none: Dictionary = await input.inject_mouse_click({ "x": 1, "y": 1, "button": number })
		if none.get("type", "") != "error":
			fail(
				(
					"button %d is not a button and should be refused: %s"
					% [number, JSON.stringify(none)]
				)
			)


func check_a_wheel_step(input: GdhInputCommands) -> void:
	var taker: Counter = Counter.new()
	taker.position = Vector2(0, 0)
	taker.size = Vector2(100, 100)
	root.add_child(taker)
	var other: Counter = Counter.new()
	other.position = Vector2(200, 0)
	other.size = Vector2(100, 100)
	root.add_child(other)
	await process_frame

	var notch: Dictionary = await input.inject_mouse_click(
		{ "x": 50, "y": 50, "button": "wheel_down", "pressed": true }
	)
	await process_frame
	if notch.get("whole") != true or notch.get("pressed") != false:
		fail("a wheel click held down is still a whole step: %s" % JSON.stringify(notch))
	if (
		taker.presses.get(MOUSE_BUTTON_WHEEL_DOWN, 0) != 1
		or taker.releases.get(MOUSE_BUTTON_WHEEL_DOWN, 0) != 1
	):
		fail(
			(
				(
					"the control under a wheel click is handed both halves of the step: presses "
					+ "%s, releases %s"
				)
				% [JSON.stringify(taker.presses), JSON.stringify(taker.releases)]
			)
		)

	var _clicked: Dictionary = await input.inject_mouse_click({ "x": 250, "y": 50 })
	if other.presses.get(MOUSE_BUTTON_LEFT, 0) != 1 or taker.presses.get(MOUSE_BUTTON_LEFT, 0) != 0:
		fail(
			(
				(
					"a click after a wheel step lands under the pointer rather than on the control"
					+ " that took the wheel: other %s, taker %s"
				)
				% [JSON.stringify(other.presses), JSON.stringify(taker.presses)]
			)
		)

	taker.queue_free()
	other.queue_free()


func check_a_whole_click(input: GdhInputCommands) -> void:
	var button: Button = small_button(root, "Go", Vector2(4, 4))
	var link: RichTextLabel = RichTextLabel.new()
	link.bbcode_enabled = true
	link.text = "[url=onward]Onward[/url]"
	link.position = Vector2(0, 24)
	link.size = Vector2(64, 30)
	var opened: Array[String] = []
	Checked.done(
		link.meta_clicked.connect(func(meta: Variant) -> void: opened.append(str(meta))),
		"counting the links opened"
	)
	root.add_child(link)
	await process_frame

	var whole: Dictionary = await input.inject_mouse_click({ "x": 17, "y": 10 })
	if whole.get("whole") != true or whole.get("pressed") != false or presses(button) != 1:
		fail(
			(
				"a click with no pressed presses a button that acts on the release: presses %d, %s"
				% [presses(button), JSON.stringify(whole)]
			)
		)
	if Input.is_mouse_button_pressed(MOUSE_BUTTON_LEFT):
		fail("a whole click leaves the button up")

	var _on_link: Dictionary = await input.inject_mouse_click({ "x": 8, "y": 34 })
	if opened != ["onward"]:
		fail("a click on a rich label's link opens it: %s" % JSON.stringify(opened))

	var down: Dictionary = await input.inject_mouse_click({ "x": 17, "y": 10, "pressed": true })
	await process_frame
	if down.get("whole") != false or down.get("pressed") != true or presses(button) != 1:
		fail(
			(
				"a held press is only the press: presses %d, %s"
				% [presses(button), JSON.stringify(down)]
			)
		)
	if not Input.is_mouse_button_pressed(MOUSE_BUTTON_LEFT):
		fail("a held press leaves the button down")
	var _up: Dictionary = await input.inject_mouse_click({ "x": 17, "y": 10, "pressed": false })
	await process_frame
	if presses(button) != 2:
		fail("the release after a held press finishes the click: presses %d" % presses(button))

	button.queue_free()
	link.queue_free()


func check_a_click_opening_a_menu_over_itself(input: GdhInputCommands) -> void:
	var dropdown: OptionButton = OptionButton.new()
	dropdown.position = Vector2(2, 30)
	dropdown.size = Vector2(60, 20)
	dropdown.add_item("Windowed", 1)
	dropdown.add_item("Fullscreen", 2)
	var picked: Array[int] = []
	var note: Callable = func(index: int) -> void: picked.append(index)
	Checked.done(dropdown.item_selected.connect(note) as Error, "noting a pick")
	root.add_child(dropdown)
	await root.get_tree().process_frame

	var opened: Dictionary = await input.click({ "path": str(dropdown.get_path()) })
	var menu: PopupMenu = dropdown.get_popup()
	var centre: Vector2 = dropdown.get_global_rect().get_center()
	var over: bool = Rect2(Vector2(menu.position), Vector2(menu.size)).has_point(centre)
	if not over:
		fail(
			(
				(
					"the menu should open over the button for this case to mean anything: menu %s, "
					+ "button centre %s"
				)
				% [Rect2(Vector2(menu.position), Vector2(menu.size)), centre]
			)
		)
	if not picked.is_empty() or dropdown.selected != 0:
		fail(
			(
				"a click opening a menu over itself chooses nothing: %s, picked %s"
				% [JSON.stringify(opened), picked]
			)
		)
	if not menu.visible:
		fail("and leaves the menu open, as a player's click does: %s" % JSON.stringify(opened))

	# The menu is an embedded window, so the root viewport has to hand the motion on.
	var over_second: Vector2 = Vector2(menu.position) + Vector2(menu.size) * Vector2(0.5, 0.75)
	var moved: Dictionary = await input.inject_mouse_motion(
		{ "x": over_second.x, "y": over_second.y }
	)
	await root.get_tree().process_frame
	await root.get_tree().process_frame
	if menu.get_focused_item() != 1:
		fail(
			(
				(
					"a motion over an open menu's second item is over it, as a real pointer is: "
					+ "focused %d after %s"
				)
				% [menu.get_focused_item(), JSON.stringify(moved)]
			)
		)
	menu.hide()
	dropdown.queue_free()
	await root.get_tree().process_frame

	var frame: SubViewportContainer = SubViewportContainer.new()
	frame.stretch = true
	frame.size = Vector2(64, 64)
	root.add_child(frame)
	var inner: SubViewport = SubViewport.new()
	frame.add_child(inner)
	var nested: OptionButton = OptionButton.new()
	nested.position = Vector2(2, 30)
	nested.size = Vector2(60, 20)
	nested.add_item("Windowed", 1)
	nested.add_item("Fullscreen", 2)
	var nested_picked: Array[int] = []
	var nested_note: Callable = func(index: int) -> void: nested_picked.append(index)
	Checked.done(nested.item_selected.connect(nested_note) as Error, "noting a nested pick")
	inner.add_child(nested)
	await root.get_tree().process_frame
	await root.get_tree().process_frame
	var inside: Dictionary = await input.click({ "path": str(nested.get_path()) })
	var nested_menu: PopupMenu = nested.get_popup()
	if not nested_picked.is_empty() or not nested_menu.visible:
		fail(
			(
				(
					"a dropdown in a SubViewport opens its menu and chooses nothing: %s, picked "
					+ "%s, open %s"
				)
				% [JSON.stringify(inside), nested_picked, nested_menu.visible]
			)
		)
	nested_menu.hide()
	frame.queue_free()
	await root.get_tree().process_frame

	var halved: SubViewportContainer = SubViewportContainer.new()
	halved.stretch = true
	halved.stretch_shrink = 2
	halved.size = Vector2(64, 64)
	root.add_child(halved)
	var small: SubViewport = SubViewport.new()
	halved.add_child(small)
	var corner: Button = small_button(small, "", Vector2(20, 20))
	corner.size = Vector2(8, 8)
	await root.get_tree().process_frame
	await root.get_tree().process_frame
	var pressed: Dictionary = await input.click({ "path": str(corner.get_path()) })
	if presses(corner) != 1 or pressed.get("landed") != true:
		fail(
			(
				"a button in a shrunk SubViewport is pressed where it is drawn: %s"
				% JSON.stringify(pressed)
			)
		)
	halved.queue_free()
	await root.get_tree().process_frame


class Counter:
	extends Control

	var presses: Dictionary = {}

	var releases: Dictionary = {}

	func _gui_input(event: InputEvent) -> void:
		if event is not InputEventMouseButton:
			return
		var button: InputEventMouseButton = event
		var tally: Dictionary = presses if button.pressed else releases
		var so_far: int = GdhRead.as_int(tally.get(button.button_index, 0), 0)
		tally[button.button_index] = so_far + 1
