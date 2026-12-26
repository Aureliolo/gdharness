extends "runtime_stage.gd"


func checks() -> void:
	await _check_a_menu()
	await _check_a_translated_menu()


func _check_a_menu() -> void:
	var picker: OptionButton = OptionButton.new()
	picker.name = "Picker"
	picker.position = Vector2(350, 200)
	picker.size = Vector2(160, 30)
	picker.add_item("Everything", 10)
	picker.add_item("Heard back", 20)
	picker.add_item("Problems", 30)
	picker.set_item_disabled(2, true)
	var chosen: Array[int] = []
	Checked.done(
		picker.item_selected.connect(func(index: int) -> void: chosen.append(index)) as Error,
		"noting which item was chosen"
	)
	root.add_child(picker)
	await process_frame

	await _check_choosing_by_what_it_says(chosen)
	await _check_choosing_by_where_it_is()
	await _check_a_menu_says_no()

	picker.free()
	await _check_a_heading_is_not_a_choice()
	await _check_a_pick_that_frees_the_menu()


func _check_a_pick_that_frees_the_menu() -> void:
	var setting: OptionButton = OptionButton.new()
	setting.name = "Setting"
	setting.position = Vector2(350, 200)
	setting.size = Vector2(160, 30)
	setting.add_item("Windowed", 1)
	setting.add_item("Fullscreen", 2)
	var rebuilt: Array[int] = []
	var rebuild: Callable = func(index: int) -> void:
		rebuilt.append(index)
		setting.queue_free()
	Checked.done(setting.item_selected.connect(rebuild) as Error, "rebuilding the screen on a pick")
	root.add_child(setting)
	await process_frame

	var took: Dictionary = await node._execute_command(
		"choose", { "path": "/root/Setting", "index": 1 }
	)
	if (
		took.get("type") != "chosen"
		or took.get("text") != "Fullscreen"
		or took.get("id") != 2
		or took.get("control_afterwards") != "freed"
	):
		fail(
			(
				"a pick that frees its menu answers with the item and says the button went: %s"
				% str(took)
			)
		)
	if took.has("selected") or took.has("shows"):
		fail("and reads nothing off a button that is gone: %s" % str(took))
	if rebuilt != [1]:
		fail("and the pick took: %s" % str(rebuilt))


func _check_a_heading_is_not_a_choice() -> void:
	var filter: OptionButton = OptionButton.new()
	filter.name = "Filter"
	filter.position = Vector2(350, 200)
	filter.size = Vector2(160, 30)
	filter.add_item("Everything", 10)
	filter.add_separator("Orders")
	filter.add_item("Orders", 20)
	filter.add_separator()
	filter.add_separator("The tasks")
	filter.add_item("Staffing", 30)
	root.add_child(filter)
	await process_frame

	var took: Dictionary = await node._execute_command(
		"choose", { "path": "/root/Filter", "text": "Orders" }
	)
	if took.get("type") != "chosen" or took.get("index") != 2:
		fail("an item sharing its heading's words should be the one chosen: %s" % str(took))

	var heading: Dictionary = await node._execute_command(
		"choose", { "path": "/root/Filter", "text": "The tasks" }
	)
	if not str(heading.get("message", "")).contains("item 4, The tasks, is a separator heading"):
		fail("a heading asked for alone should be refused as one: %s" % str(heading))

	var missing: Dictionary = await node._execute_command(
		"choose", { "path": "/root/Filter", "text": "Nothing like it" }
	)
	var listed: String = str(missing.get("message", ""))
	if not listed.contains(
		"0: Everything, 1: Orders (a heading), 2: Orders, 4: The tasks (a heading), 5: Staffing"
	):
		fail(
			"a refusal should list headings as headings and leave out a bare separator: %s" % listed
		)

	filter.free()


func _check_choosing_by_what_it_says(chosen: Array[int]) -> void:
	var took: Dictionary = await node._execute_command(
		"choose", { "path": "/root/Picker", "text": "Heard back" }
	)
	if took.get("type") != "chosen":
		fail("an option should be choosable by what it says: %s" % str(took))
		return
	if took.get("index") != 1 or took.get("id") != 20:
		fail("and answer with which one it was: %s" % str(took))
	if took.get("selected") != 1 or took.get("shows") != "Heard back":
		fail("and the button should be showing it: %s" % str(took))
	if chosen != [1]:
		fail("and the engine's own signal should have fired once: %s" % str(chosen))


func _check_choosing_by_where_it_is() -> void:
	var took: Dictionary = await node._execute_command(
		"choose", { "path": "/root/Picker", "index": 0 }
	)
	if took.get("type") != "chosen" or took.get("text") != "Everything":
		fail("an option should be choosable by where it is in the list: %s" % str(took))


func _check_a_menu_says_no() -> void:
	var greyed: Dictionary = await node._execute_command(
		"choose", { "path": "/root/Picker", "text": "Problems" }
	)
	if greyed.get("type") != "error" or not str(greyed.get("message", "")).contains("disabled"):
		fail("a disabled item should be refused and said to be: %s" % str(greyed))

	var missing: Dictionary = await node._execute_command(
		"choose", { "path": "/root/Picker", "text": "Nothing like it" }
	)
	if missing.get("type") != "error" or not str(missing.get("message", "")).contains("Everything"):
		fail(
			"an item that is not there should be refused with the ones that are: %s" % str(missing)
		)

	var unasked: Dictionary = await node._execute_command("choose", { "path": "/root/Picker" })
	if (
		unasked.get("type") != "error"
		or not str(unasked.get("message", "")).contains("by text or index")
	):
		fail("naming no item at all should say how to name one: %s" % str(unasked))


func _check_a_translated_menu() -> void:
	var words: Translation = Translation.new()
	words.locale = TranslationServer.get_locale()
	words.add_message("ACT_ENGAGE", "Hire")
	words.add_message("ACT_RELEASE", "Let go")
	words.add_message("ACT_FEE", "Bill")
	TranslationServer.add_translation(words)
	var orders: OptionButton = OptionButton.new()
	orders.name = "Orders"
	orders.position = Vector2(350, 200)
	orders.size = Vector2(160, 30)
	orders.add_item("ACT_ENGAGE", 10)
	orders.add_item("ACT_RELEASE", 20)
	orders.add_item("ACT_FEE", 30)
	orders.set_item_disabled(2, true)
	root.add_child(orders)
	await process_frame

	var took: Dictionary = await node._execute_command(
		"choose", { "path": "/root/Orders", "text": "Let go" }
	)
	if took.get("type") != "chosen" or took.get("index") != 1:
		fail("a translated item should be chosen by the words it shows: %s" % str(took))
	elif took.get("text") != "Let go" or took.get("shows") != "Let go":
		fail("and the answer should name it as shown: %s" % str(took))

	var by_key: Dictionary = await node._execute_command(
		"choose", { "path": "/root/Orders", "text": "ACT_ENGAGE" }
	)
	if by_key.get("type") != "chosen" or by_key.get("index") != 0:
		fail("and still by the key it holds: %s" % str(by_key))

	var missing: Dictionary = await node._execute_command(
		"choose", { "path": "/root/Orders", "text": "Nothing like it" }
	)
	if not str(missing.get("message", "")).contains("0: Hire, 1: Let go, 2: Bill"):
		fail("a refusal should list the items as shown: %s" % str(missing))

	var greyed: Dictionary = await node._execute_command(
		"choose", { "path": "/root/Orders", "text": "Bill" }
	)
	if not str(greyed.get("message", "")).contains("item 2, Bill, is disabled"):
		fail("a disabled item should be named as shown: %s" % str(greyed))

	orders.free()
	TranslationServer.remove_translation(words)
