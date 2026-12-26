extends "runtime_stage.gd"

const GdhRead = preload("res://addons/gdharness_runtime/reading.gd")


func checks() -> void:
	await _check_click()


func _check_click() -> void:
	var clicked: Dictionary = await node._execute_command("click", { "path": "/root/Panel/Go" })
	if clicked.get("type") != "clicked":
		fail("click: %s" % str(clicked))
		return
	if clicked.get("landed") != true or clicked.get("hovered") != "/root/Panel/Go":
		fail("the click should land on the button it was aimed at: %s" % str(clicked))
	var position: Dictionary = clicked.get("position", {})
	if position.get("x") != 80.0 or position.get("y") != 75.0:
		fail("the click should be at the button's centre in window pixels: %s" % str(clicked))
	if presses != 1:
		fail("one click should press the button once, pressed %d times" % presses)

	var doubled: Dictionary = await node._execute_command(
		"click", { "path": "/root/Panel/Go", "double": true }
	)
	if doubled.get("double") != true:
		fail("a double click should say so: %s" % str(doubled))

	button.hide()
	var hidden: Dictionary = await node._execute_command("click", { "path": "/root/Panel/Go" })
	if hidden.get("type") != "error":
		fail("a hidden control cannot be clicked: %s" % str(hidden))
	button.show()

	var not_control: Dictionary = await node._execute_command("click", { "path": "/root" })
	if not_control.get("type") != "error":
		fail("a node that is not a Control cannot be clicked: %s" % str(not_control))

	var far: Button = Button.new()
	far.name = "Far"
	far.position = Vector2(900, 900)
	far.size = Vector2(80, 30)
	button.get_parent().add_child(far)
	var off_screen: Dictionary = await node._execute_command("click", { "path": "/root/Panel/Far" })
	if (
		off_screen.get("type") != "error"
		or not str(off_screen.get("message", "")).contains("outside the viewport")
	):
		fail(
			(
				"a control outside the window cannot be clicked, and the answer says so: %s"
				% str(off_screen)
			)
		)
	var said: String = str(off_screen.get("message", ""))
	if not said.contains("This game has no window, and its viewport is 640 by 480"):
		fail("and names the viewport the game has: %s" % str(off_screen))
	if said.contains("run it with a window") or said.contains("64 by 64"):
		fail("and neither offers a window nor claims the engine's own size: %s" % str(off_screen))
	far.free()

	await _check_below_the_fold()
	await _check_a_dialog()

	if clicked.get("control_afterwards") != "in_tree":
		fail("a button that stays put should be reported in the tree: %s" % str(clicked))

	var freed: Dictionary = await _click_a_button_that(
		func(going: Button) -> void: going.get_parent().queue_free()
	)
	if freed.get("type") != "clicked" or freed.get("landed") != true:
		fail("a click on a button that frees its panel should still land: %s" % str(freed))
	if freed.get("control_afterwards") != "freed":
		fail("a button freed by its own click should be reported freed: %s" % str(freed))

	var removed: Dictionary = await _click_a_button_that(
		func(going: Button) -> void: going.get_parent().remove_child(going)
	)
	if removed.get("control_afterwards") != "removed":
		fail(
			(
				"a button taken out of the tree by its own click should be reported removed: %s"
				% str(removed)
			)
		)


func _check_a_dialog() -> void:
	var dialog: ConfirmationDialog = ConfirmationDialog.new()
	dialog.name = "AreYouSure"
	dialog.dialog_text = "Do the irreversible thing?"
	var confirmed: Array[int] = []
	Checked.done(
		dialog.confirmed.connect(func() -> void: confirmed.append(1)) as Error, "noting the confirm"
	)
	root.add_child(dialog)
	dialog.popup_centered(Vector2i(240, 120))
	await process_frame

	var buttons: Dictionary = await node._execute_command(
		"find_nodes", { "class": "Button", "root": "/root/AreYouSure" }
	)
	if GdhRead.as_int(buttons.get("count", 0)) < 2:
		fail("a dialog's own buttons should be findable: %s" % str(buttons))

	var answered: Dictionary = await node._execute_command(
		"click", { "path": str(dialog.get_ok_button().get_path()) }
	)
	if answered.get("type") != "clicked" or answered.get("landed") != true:
		fail("a click on a dialog's Yes should land on it: %s" % str(answered))
	if confirmed.size() != 1:
		fail("and should confirm it once, confirmed %d times" % confirmed.size())

	dialog.free()


func _check_below_the_fold() -> void:
	var scroller: ScrollContainer = ScrollContainer.new()
	scroller.name = "Ledger"
	scroller.position = Vector2(350, 20)
	scroller.size = Vector2(200, 120)
	root.add_child(scroller)
	var column: VBoxContainer = VBoxContainer.new()
	column.name = "Column"
	scroller.add_child(column)
	for filler: int in 20:
		var spacer: Control = Control.new()
		spacer.custom_minimum_size = Vector2(180, 40)
		column.add_child(spacer)
	var buried: Button = Button.new()
	buried.name = "Buried"
	buried.custom_minimum_size = Vector2(180, 40)
	var pressed: Array[int] = []
	Checked.done(
		buried.pressed.connect(func() -> void: pressed.append(1)) as Error, "noting the press"
	)
	column.add_child(buried)
	await process_frame

	var reached: Dictionary = await node._execute_command(
		"click", { "path": "/root/Ledger/Column/Buried" }
	)

	if reached.get("type") != "clicked" or reached.get("landed") != true:
		fail("a button below the fold should be scrolled to and clicked: %s" % str(reached))
	if reached.get("scrolled_into_view") != true:
		fail("and the answer should say the view moved: %s" % str(reached))
	if pressed.size() != 1:
		fail("a button below the fold should be pressed once, pressed %d times" % pressed.size())

	var first: Button = Button.new()
	first.name = "Topmost"
	first.custom_minimum_size = Vector2(180, 40)
	var early: Array[int] = []
	Checked.done(
		first.pressed.connect(func() -> void: early.append(1)) as Error, "noting the early press"
	)
	column.add_child(first)
	column.move_child(first, 0)
	scroller.set_deferred("scroll_vertical", 400)
	await process_frame
	await process_frame

	var above: Dictionary = await node._execute_command(
		"click", { "path": "/root/Ledger/Column/Topmost" }
	)

	if above.get("type") != "clicked" or above.get("landed") != true:
		fail("a button above the fold should be scrolled to and clicked: %s" % str(above))
	if early.size() != 1:
		fail("a button above the fold should be pressed once, pressed %d times" % early.size())

	var on_screen: Dictionary = await node._execute_command("click", { "path": "/root/Panel/Go" })
	if on_screen.get("scrolled_into_view") != false:
		fail("a control already on screen should not report a scroll: %s" % str(on_screen))

	scroller.free()


func _click_a_button_that(to_it: Callable) -> Dictionary:
	var panel: Panel = Panel.new()
	panel.name = "Doomed"
	panel.position = Vector2(10, 250)
	panel.size = Vector2(300, 100)
	root.add_child(panel)
	var going: Button = Button.new()
	going.name = "Go"
	going.position = Vector2(30, 20)
	going.size = Vector2(80, 30)
	Checked.done(
		going.pressed.connect(func() -> void: to_it.call(going)) as Error, "noting the press"
	)
	panel.add_child(going)
	await process_frame

	var answer: Dictionary = await node._execute_command("click", { "path": "/root/Doomed/Go" })
	if is_instance_valid(going) and not going.is_inside_tree():
		going.free()
	if is_instance_valid(panel):
		panel.free()
	return answer
