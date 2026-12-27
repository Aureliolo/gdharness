extends "runtime_stage.gd"


func checks() -> void:
	# Headless has no native windows, so the menu there is embedded in the one it covers.
	root.gui_embed_subwindows = DisplayServer.get_name() == "headless"
	var menu: PopupMenu = PopupMenu.new()
	menu.name = "Over"
	menu.add_item("One")
	menu.add_item("Two")
	var chosen: Array[int] = []
	Checked.done(
		menu.index_pressed.connect(func(index: int) -> void: chosen.append(index)) as Error,
		"noting which item was chosen"
	)
	root.add_child(menu)
	button.grab_focus()
	await process_frame
	if not button.has_focus():
		fail("the button behind should hold the focus before the menu opens")
	menu.popup(Rect2i(40, 30, 120, 60))
	await process_frame
	if not menu.visible or menu.is_embedded() != root.gui_embed_subwindows:
		fail("the menu should be open over the button: %s, %s" % [menu.visible, menu.is_embedded()])

	var took: Dictionary = await node._execute_command(
		"choose",
		{ "path": "/root/Over", "index": 1 },
	)
	await process_frame
	await process_frame

	if took.get("type") != "chosen" or chosen != [1]:
		fail("the item should be chosen once: %s, %s" % [str(chosen), str(took)])
	if presses != 0:
		fail("the focused button behind the menu was pressed %d times" % presses)
