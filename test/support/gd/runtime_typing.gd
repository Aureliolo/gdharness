extends "runtime_click_base.gd"

const GdhTyping = preload("res://addons/gdharness_runtime/runtime_typing.gd")

var typing: GdhTyping = null


func checks(host: Node) -> Array[Callable]:
	typing = GdhTyping.new(host)
	return [
		_check_typing_where_the_keys_go,
		_check_choosing,
		_check_choosing_by_what_it_says,
	]


func _check_typing_where_the_keys_go() -> void:
	var outside: LineEdit = LineEdit.new()
	outside.name = "Outside"
	root.add_child(outside)
	outside.grab_focus()
	var box: AcceptDialog = AcceptDialog.new()
	box.name = "Box"
	root.add_child(box)
	var inside: LineEdit = LineEdit.new()
	inside.name = "Inside"
	box.add_child(inside)
	box.popup(Rect2i(0, 0, 60, 60))
	await process_frame
	inside.grab_focus()
	inside.edit()
	await process_frame
	var typed: Dictionary = typing.inject_text({ "text": "ab" })
	if (
		typed.get("into") != str(inside.get_path())
		or typed.get("holds") != "ab"
		or inside.text != "ab"
	):
		fail("typing says the dialog's field it went into: %s" % JSON.stringify(typed))
	if outside.text != "":
		fail("and nothing lands in the field behind it: %s" % outside.text)
	box.hide()
	box.queue_free()

	for field: Control in [LineEdit.new(), TextEdit.new()]:
		field.name = "Fixed"
		field.set("editable", false)
		field.set("text", "fixed")
		root.add_child(field)
		field.grab_focus()
		await process_frame
		var shut: Dictionary = typing.inject_text({ "text": "x", "replace": true })
		if not says(shut, "is read-only") or field.get("text") != "fixed":
			fail("a read-only %s is refused: %s" % [field.get_class(), JSON.stringify(shut)])
		field.queue_free()
		await process_frame

	var leaving: LineEdit = LineEdit.new()
	leaving.name = "Leaving"
	root.add_child(leaving)
	var gone: Callable = func(_said: String) -> void: root.remove_child(leaving)
	Checked.done(leaving.text_submitted.connect(gone) as Error, "taking the field away on Enter")
	leaving.grab_focus()
	leaving.edit()
	await process_frame
	var submitted: Dictionary = typing.inject_text({ "text": "Ada\n" })
	if submitted.get("into") != "/root/Leaving" or leaving.is_inside_tree():
		fail("a field that leaves on Enter is named: %s" % JSON.stringify(submitted))
	leaving.free()
	outside.queue_free()
	await process_frame


func _rebuild(menu: PopupMenu) -> void:
	menu.clear()
	menu.add_item("zero")
	menu.add_item("new first")
	menu.add_item("new second")


func _check_choosing() -> void:
	var option: OptionButton = OptionButton.new()
	option.name = "Option"
	option.add_item("one")
	option.add_item("two")
	root.add_child(option)
	option.disabled = true
	await process_frame
	var shut: Dictionary = await typing.choose({ "path": "/root/Option", "index": 1 })
	if not says(shut, "is disabled") or option.selected != 0:
		fail("a disabled dropdown is refused: %s" % JSON.stringify(shut))
	option.disabled = false
	option.visible = false
	var unseen: Dictionary = await typing.choose({ "path": "/root/Option", "index": 1 })
	if not says(unseen, "is not visible") or option.selected != 0:
		fail("and so is a hidden one: %s" % JSON.stringify(unseen))
	option.visible = true

	var saved: Array[InputEvent] = InputMap.action_get_events("ui_accept")
	InputMap.action_erase_events("ui_accept")
	var picked: Dictionary = await typing.choose({ "path": "/root/Option", "index": 1 })
	for event: InputEvent in saved:
		InputMap.action_add_event("ui_accept", event)
	if picked.get("type") != "chosen" or option.selected != 1:
		fail("an item is chosen whatever ui_accept is bound to: %s" % JSON.stringify(picked))
	option.queue_free()

	var recent: MenuButton = MenuButton.new()
	recent.name = "Recent"
	root.add_child(recent)
	var menu: PopupMenu = recent.get_popup()
	menu.add_item("old first")
	menu.add_item("old second")
	Checked.done(
		recent.about_to_popup.connect(_rebuild.bind(menu)) as Error, "filling the menu as it opens"
	)
	await process_frame
	var fired: Array[int] = []
	var heard: Callable = func(at: int) -> void: fired.append(at)
	Checked.done(menu.index_pressed.connect(heard) as Error, "hearing the item pressed")
	var fresh: Dictionary = await typing.choose({ "path": "/root/Recent", "text": "new second" })
	if fresh.get("text") != "new second" or fired != [2]:
		fail(
			(
				"an item of a menu filled as it opens is found in the new items: %s %s"
				% [JSON.stringify(fresh), fired]
			)
		)
	var stale: Dictionary = await typing.choose({ "path": "/root/Recent", "text": "old second" })
	if not says(stale, "has no such item") or menu.visible:
		fail(
			(
				"an item only the old list had is refused and the menu shut again: %s"
				% JSON.stringify(stale)
			)
		)
	recent.queue_free()

	var closing: MenuButton = MenuButton.new()
	closing.name = "Closing"
	root.add_child(closing)
	var closing_menu: PopupMenu = closing.get_popup()
	closing_menu.add_item("only")
	var shut_it: Callable = func() -> void: closing_menu.hide.call_deferred()
	Checked.done(closing.about_to_popup.connect(shut_it) as Error, "shutting the menu as it opens")
	await process_frame
	var untaken: Dictionary = await typing.choose({ "path": "/root/Closing", "index": 0 })
	if not says(untaken, "did not take it"):
		fail(
			"a press the menu did not take is not answered as chosen: %s" % JSON.stringify(untaken)
		)
	closing.queue_free()
	await process_frame


func _check_choosing_by_what_it_says() -> void:
	var doors: MenuButton = MenuButton.new()
	doors.name = "Doors"
	root.add_child(doors)
	var menu: PopupMenu = doors.get_popup()
	for item: String in ["The manual", "Leave", "Leave the shop", "Leave quietly"]:
		menu.add_item(item)
	menu.set_item_disabled(3, true)
	await process_frame
	var fired: Array[int] = []
	var heard: Callable = func(at: int) -> void: fired.append(at)
	Checked.done(menu.index_pressed.connect(heard) as Error, "hearing the item pressed")
	var missing: Dictionary = await typing.choose({ "path": "/root/Doors", "text": "Stay" })
	if not says(missing, "has no such item"):
		fail("words no item says are refused: %s" % JSON.stringify(missing))
	for case: Array in [["shop", 2], ["Leave", 1], ["quietly|shop", 2], ["The*", 0]]:
		fired.clear()
		var chosen: Dictionary = await typing.choose({ "path": "/root/Doors", "text": case[0] })
		if chosen.get("index") != case[1] or fired != [case[1]]:
			fail("%s chooses item %d: %s %s" % [case[0], case[1], JSON.stringify(chosen), fired])
	var ties: Dictionary[String, String] = {
		"Leave*": "1: Leave, 2: Leave the shop",
		"manual|shop": "0: The manual, 2: Leave the shop",
	}
	for tie: String in ties:
		fired.clear()
		var tied: Dictionary = await typing.choose({ "path": "/root/Doors", "text": tie })
		var named: String = str(tied.get("message", ""))
		if not says(tied, "items that say") or not fired.is_empty() or menu.visible:
			fail(
				"%s matching two items chooses neither: %s %s" % [tie, JSON.stringify(tied), fired]
			)
		elif not named.contains(ties[tie]):
			fail("and names both: %s" % named)
	fired.clear()
	var retried: Dictionary = await typing.choose(
		{ "path": "/root/Doors", "text": "Leave the shop" }
	)
	if retried.get("index") != 2 or fired != [2]:
		fail("a choice after a refusal is taken: %s %s" % [JSON.stringify(retried), fired])
	doors.queue_free()
	await process_frame
