extends "runtime_click_base.gd"

const GdhSays = preload("res://addons/gdharness_runtime/runtime_says.gd")


func checks(_host: Node) -> Array[Callable]:
	return [
		_check_words_nobody_can_click,
		_check_words_drawn_apart_from_a_clipping_container,
		_check_words_in_a_rich_label,
		_check_a_word_inside_a_sentence,
		_check_a_word_said_inside_other_words,
		_check_an_item_in_an_open_menu,
		_check_a_field_by_its_placeholder,
		_check_words_held_together_by_a_space_that_does_not_break,
		_check_a_dialog_over_a_dialog,
		_check_a_dialog_under_a_clipping_container,
	]


func _check_words_nobody_can_click() -> void:
	var layer: CanvasLayer = CanvasLayer.new()
	layer.name = "Paused"
	layer.visible = false
	root.add_child(layer)
	put("Quit", Vector2(2, 2), layer, "Quit")
	await process_frame
	var hidden: Dictionary = await input.click({ "says": "Quit" })
	if not says(hidden, "1 hidden control says it") or presses("Quit") != 0:
		fail("words under a hidden layer are hidden: %s" % JSON.stringify(hidden))
	layer.queue_free()

	put("Far", Vector2(200, 2), root, "Tucked")
	var fold: Control = Control.new()
	fold.name = "Fold"
	fold.clip_contents = true
	fold.position = Vector2(2, 40)
	fold.size = Vector2(20, 10)
	root.add_child(fold)
	put("Folded", Vector2(0, 12), fold, "Tucked")
	await process_frame
	var tucked: Dictionary = await input.click({ "says": "Tucked" })
	if not says(tucked, "2 controls say it outside what the screen shows"):
		fail("words off the screen or folded away are not on it: %s" % JSON.stringify(tucked))
	put("Near", Vector2(34, 2), root, "Tucked")
	await process_frame
	var near: Dictionary = await input.click({ "says": "Tucked" })
	if near.get("path") != "/root/Near" or presses("Near") != 1:
		fail("and the one on screen is clicked without a tie: %s" % JSON.stringify(near))
	for named: String in ["Far", "Fold", "Near"]:
		root.get_node(named).queue_free()
	await process_frame


func _check_words_drawn_apart_from_a_clipping_container() -> void:
	var desk: Control = Control.new()
	desk.name = "Desk"
	desk.clip_contents = true
	desk.position = Vector2(2, 40)
	desk.size = Vector2(20, 10)
	root.add_child(desk)
	var layer: CanvasLayer = CanvasLayer.new()
	layer.name = "Reader"
	desk.add_child(layer)
	put("OnLayer", Vector2(2, 2), layer, "Layered")
	var lifted: Button = button("Lifted", Vector2.ZERO, desk, "Lifted")
	lifted.top_level = true
	lifted.global_position = Vector2(14, 2)
	var plain: Node = Node.new()
	plain.name = "Plain"
	desk.add_child(plain)
	put("Apart", Vector2(26, 2), plain, "Apart")
	put("Inside", Vector2(38, -30), desk, "Inside")
	await process_frame
	for words: String in ["Layered", "Lifted", "Apart"]:
		var clicked: Dictionary = await input.click({ "says": words })
		if clicked.get("type") == "error":
			fail(
				(
					"a button drawn apart from a clipping container is on screen: %s"
					% JSON.stringify(clicked)
				)
			)
	if presses("OnLayer") != 1 or presses("Lifted") != 1 or presses("Apart") != 1:
		fail("and each is pressed: %s" % JSON.stringify(pressed))
	var clipped: Dictionary = await input.click({ "says": "Inside" })
	if not says(clipped, "outside what the screen shows") or presses("Inside") != 0:
		fail("a button drawn inside it is still clipped: %s" % JSON.stringify(clipped))
	desk.queue_free()
	await process_frame


func _check_words_in_a_rich_label() -> void:
	var line: RichTextLabel = RichTextLabel.new()
	line.name = "Dispatch"
	line.bbcode_enabled = true
	line.autowrap_mode = TextServer.AUTOWRAP_OFF
	line.add_theme_font_size_override("normal_font_size", 4)
	line.position = Vector2(0, 20)
	line.size = Vector2(64, 12)
	line.text = "[url=first]Ab[/url] and a great deal more [url=second]Cd[/url]"
	root.add_child(line)
	await process_frame
	await process_frame
	if line.get_line_count() != 1 or line.get_content_width() > line.size.x:
		fail(
			(
				(
					"the line should fit the label on one line for this to mean anything: %d "
					+ "lines, %d wide"
				)
				% [line.get_line_count(), line.get_content_width()]
			)
		)
	for case: Array in [["Ab", "first"], ["cd", "second"]]:
		var clicked: Dictionary = await input.click({ "says": case[0] })
		var found: Dictionary = clicked.get("found", {})
		if (
			clicked.get("link_pressed") != true
			or clicked.get("link_meta") != case[1]
			or found.get("pressedOn") != "the words"
		):
			fail(
				(
					"words in a rich label are pressed where they are drawn: %s"
					% JSON.stringify(clicked)
				)
			)
	var patterned: Dictionary = await input.click({ "says": "Ab*Cd" })
	var told: Dictionary = patterned.get("found", {})
	if (
		told.get("pressedOn") != "the middle of the label"
		or not str(told.get("note", "")).contains("so the press went to the label's middle")
		or patterned.get("link_pressed") != false
		or patterned.has("link_meta")
	):
		fail("a pattern is pressed in the middle and says so: %s" % JSON.stringify(patterned))
	line.text = "[url=]Ab[/url] and a great deal more [url=second]Cd[/url]"
	await process_frame
	var bare: Dictionary = await input.click({ "says": "Ab" })
	if bare.get("link_pressed") != true or bare.get("link_meta") != "":
		fail("a link with an empty meta is said to be pressed: %s" % JSON.stringify(bare))
	line.text = "[url=solo]Ab[/url]"
	await process_frame
	var whole: Dictionary = await input.click({ "says": "Ab" })
	var whole_found: Dictionary = whole.get("found", {})
	if (
		whole.get("link_pressed") != true
		or whole.get("link_meta") != "solo"
		or whole_found.get("pressedOn") != "the words"
	):
		fail("a wide label's whole text is pressed where it is drawn: %s" % JSON.stringify(whole))
	line.queue_free()
	await process_frame


func _check_a_word_inside_a_sentence() -> void:
	var tab: Button = button("Tab", Vector2(2, 2), root, "Away")
	tab.visible = false
	var line: Button = button("Line", Vector2(2, 20), root, "they fell away")
	line.size = Vector2(40, 10)
	await process_frame
	var refused: Dictionary = await input.click({ "says": "Away" })
	var said: String = str(refused.get("message", ""))
	if (
		not says(refused, 'no control on screen says exactly "Away"')
		or not said.contains("/root/Line")
		or not said.contains("/root/Tab, hidden")
		or not said.contains(". Pass index 0 to press /root/Line anyway")
		or presses("Line") != 0
	):
		fail(
			(
				"a word in a sentence is not pressed for a hidden control saying it: %s"
				% JSON.stringify(refused)
			)
		)
	var asked: Dictionary = await input.click({ "says": "Away", "index": 0 })
	var found: Dictionary = asked.get("found", {})
	if presses("Line") != 1 or found.get("partOf") != "they fell away":
		fail(
			(
				"and is pressed when asked for by index, said to be part of more: %s"
				% JSON.stringify(asked)
			)
		)
	tab.queue_free()
	await process_frame
	var alone: Dictionary = await input.click({ "says": "Away" })
	var alone_found: Dictionary = alone.get("found", {})
	if presses("Line") != 2 or alone_found.get("partOf") != "they fell away":
		fail(
			(
				(
					"with nothing else saying it, the sentence is pressed and said to be part of "
					+ "more: %s"
				)
				% JSON.stringify(alone)
			)
		)
	line.queue_free()
	await process_frame


func _check_a_word_said_inside_other_words() -> void:
	var drawer: Button = button("DrawerAway", Vector2(2, 2), root)
	drawer.accessibility_name = "Away"
	drawer.visible = false
	var bar: Button = button("BarAway", Vector2(2, 2), root)
	bar.accessibility_name = "Open Away"
	var card: Button = button("Look", Vector2(20, 2), root, "Faraway, 90")
	var there: Label = Label.new()
	there.name = "There"
	there.text = "what is far away"
	there.add_theme_font_size_override("font_size", 4)
	there.position = Vector2(2, 30)
	root.add_child(there)
	await process_frame

	var refused: Dictionary = await input.click({ "says": "Away" })
	var said: String = str(refused.get("message", ""))
	if (
		not says(refused, 'no control on screen says exactly "Away"')
		or not said.contains("/root/BarAway")
		or not said.contains("/root/DrawerAway, hidden")
		or presses("BarAway") + presses("Look") != 0
	):
		fail(
			(
				"a picture named for part of the words stands in for the hidden one: %s"
				% JSON.stringify(refused)
			)
		)
	var asked: Dictionary = await input.click({ "says": "Away", "index": 0 })
	if presses("BarAway") != 1 or presses("Look") != 0:
		fail("and is pressed by index, not the card: %s" % JSON.stringify(asked))

	drawer.queue_free()
	await process_frame
	var named: Dictionary = await input.click({ "says": "Away" })
	var found: Dictionary = named.get("found", {})
	if presses("BarAway") != 2 or presses("Look") != 0 or found.get("partOf") != "Open Away":
		fail(
			(
				"with nothing else saying it, the picture named for it is pressed: %s"
				% JSON.stringify(named)
			)
		)

	bar.queue_free()
	await process_frame
	var through: Dictionary = await input.click({ "says": "Away" })
	if (
		not says(through, "lets the pointer through")
		or not str(through.get("message", "")).contains("/root/There")
	):
		fail(
			(
				"a line the pointer passes through is not clicked for a word in it: %s"
				% JSON.stringify(through)
			)
		)
	if presses("Look") != 0:
		fail("and the card saying Faraway is not pressed in its place")

	there.queue_free()
	await process_frame
	var buried: Dictionary = await input.click({ "says": "Away" })
	if (
		not says(buried, 'says "Away" as a word of its own')
		or not says(buried, '"Faraway, 90". Pass index 0 to press /root/Look anyway')
	):
		fail("words found only inside a longer word are refused: %s" % JSON.stringify(buried))
	var anyway: Dictionary = await input.click({ "says": "Away", "index": 0 })
	if presses("Look") != 1:
		fail("and pressed when asked for by index: %s" % JSON.stringify(anyway))
	card.queue_free()

	var heading: Label = Label.new()
	heading.name = "Heading"
	heading.text = "Away"
	heading.mouse_filter = Control.MOUSE_FILTER_STOP
	heading.position = Vector2(2, 30)
	root.add_child(heading)
	put("Beyond", Vector2(2, 2), root, "Away from here")
	await process_frame
	var beside: Dictionary = await input.click({ "says": "Away" })
	if not says(beside, 'no button on screen says exactly "Away"') or presses("Beyond") != 0:
		fail("an exact match on screen that is not a button is named: %s" % JSON.stringify(beside))
	heading.queue_free()
	root.get_node("Beyond").queue_free()

	put("Hire", Vector2(2, 2), root, "Recruits")
	await process_frame
	var plural: Dictionary = await input.click({ "says": "Recruit" })
	if presses("Hire") != 1:
		fail("words starting a longer word are pressed: %s" % JSON.stringify(plural))
	root.get_node("Hire").queue_free()
	await process_frame


func _check_an_item_in_an_open_menu() -> void:
	var shop: MenuButton = MenuButton.new()
	shop.name = "Shop"
	root.add_child(shop)
	var menu: PopupMenu = shop.get_popup()
	for item: String in ["Stay", "Leave the shop"]:
		menu.add_item(item)
	await process_frame
	shop.show_popup()
	await process_frame
	var refused: Dictionary = await input.click({ "says": "Leave the shop" })
	if not says(
		refused, 'choose it with runtime_input choose, path /root/Shop and text "Leave the shop"'
	):
		fail(
			(
				"an open menu's item is refused naming the menu and choose: %s"
				% JSON.stringify(refused)
			)
		)
	menu.hide()
	await process_frame
	var closed: Dictionary = await input.click({ "says": "Leave the shop" })
	if says(closed, "runtime_input choose"):
		fail("and a closed menu is not named: %s" % JSON.stringify(closed))
	shop.queue_free()
	await process_frame


func _check_a_field_by_its_placeholder() -> void:
	var search: LineEdit = LineEdit.new()
	search.name = "Search"
	search.placeholder_text = "Search the list"
	search.position = Vector2(2, 2)
	search.size = Vector2(60, 12)
	root.add_child(search)
	await process_frame
	var clicked: Dictionary = await input.click({ "says": "Search the list" })
	if clicked.get("path") != "/root/Search" or not search.has_focus():
		fail("an empty field is clicked by its placeholder: %s" % JSON.stringify(clicked))
	search.text = "shop"
	await process_frame
	var filled: Dictionary = await input.click({ "says": "Search the list" })
	if not says(filled, "no control on screen"):
		fail("and not once it holds text, which is drawn instead: %s" % JSON.stringify(filled))
	search.queue_free()
	await process_frame


func _check_words_held_together_by_a_space_that_does_not_break() -> void:
	for code: int in [0x00a0, 0x1680, 0x2000, 0x2007, 0x200a, 0x202f, 0x205f, 0x3000]:
		if not GdhSays.matches("Ab%sCd" % String.chr(code), "ab cd"):
			fail("a typed space matches U+%04X" % code)
	if GdhSays.matches("Ab%sCd" % String.chr(0x200b), "ab cd"):
		fail("and a zero-width space, which draws no space, is not one")
	var nbsp: String = String.chr(0x00a0)
	for case: Array in [
		["AbXCd", "ab cd", false],
		["Ab Cd", "ab cd", true],
		["Ab%sCd and more" % nbsp, "ab cd*", true],
		["AbXCd and more", "ab cd*", false],
		["first line\nsecond words", "second words", true],
		["Two\nlines", "two\\nlines", true],
		["We lost%sthe match" % nbsp, "won|lost the", true],
		["We lostXthe match", "won|lost the", false],
		["Été (1.5) [a]\\d", "éTÉ (?.5) [A]\\d", true],
		["Books", "book?", true],
		["Books", "book", true],
		["Books", "b*k", false],
		["abcab", "*c*ab", true],
		["abab", "ab*bab", false],
		["", "*", false],
		["ab cd ".repeat(20000), "*zz", false],
		["ab cd ".repeat(20000), "*a*b*c*d*a*b*zz*", false],
	]:
		var said: String = case[0]
		var wanted: String = case[1]
		var expected: bool = case[2]
		if GdhSays.matches(said, wanted) != expected:
			fail("%s says %s: %s" % [JSON.stringify(said), JSON.stringify(wanted), not expected])

	var line: RichTextLabel = RichTextLabel.new()
	line.name = "Ledger"
	line.bbcode_enabled = true
	line.autowrap_mode = TextServer.AUTOWRAP_OFF
	line.add_theme_font_size_override("normal_font_size", 4)
	line.position = Vector2(0, 20)
	line.size = Vector2(64, 12)
	line.text = "[url=named]Ab%sCd[/url] and a great deal more" % String.chr(0x00a0)
	root.add_child(line)
	await process_frame
	await process_frame
	var named: Dictionary = await input.click({ "says": "Ab Cd" })
	var found: Dictionary = named.get("found", {})
	if (
		named.get("link_pressed") != true
		or named.get("link_meta") != "named"
		or found.get("pressedOn") != "the words"
	):
		fail(
			(
				"a name held by a non-breaking space is found and pressed by its typed words: %s"
				% JSON.stringify(named)
			)
		)
	line.queue_free()

	var held: Button = button("Held", Vector2(2, 2), root, "Leave%snow" % String.chr(0x202f))
	put("Loose", Vector2(34, 2), root, "Leave now and then")
	await process_frame
	var exact: Dictionary = await input.click({ "says": "leave now" })
	if exact.get("path") != "/root/Held" or presses("Held") != 1:
		fail(
			(
				"and words held together say them exactly, over a button saying more: %s"
				% JSON.stringify(exact)
			)
		)
	held.queue_free()
	root.get_node("Loose").queue_free()
	await process_frame


func _check_a_dialog_over_a_dialog() -> void:
	var under: AcceptDialog = AcceptDialog.new()
	under.name = "Under"
	root.add_child(under)
	put("Proceed", Vector2(4, 4), under, "Proceed")
	var over: AcceptDialog = AcceptDialog.new()
	over.name = "Over"
	over.exclusive = false
	root.add_child(over)
	put("Proceed", Vector2(4, 4), over, "Proceed")
	under.popup(Rect2i(0, 0, 40, 40))
	over.popup(Rect2i(0, 0, 40, 40))
	await process_frame
	await process_frame
	var clicked: Dictionary = await input.click({ "says": "Proceed" })
	if clicked.get("path") != "/root/Over/Proceed":
		fail("the button of the dialog on top is the one meant: %s" % JSON.stringify(clicked))
	over.hide()
	under.hide()
	over.queue_free()
	under.queue_free()
	await process_frame


func _check_a_dialog_under_a_clipping_container() -> void:
	var holder: ScrollContainer = ScrollContainer.new()
	holder.name = "Holder"
	holder.position = Vector2(50, 50)
	holder.size = Vector2(10, 10)
	root.add_child(holder)
	var inside: Control = Control.new()
	inside.name = "Inside"
	inside.custom_minimum_size = Vector2(10, 100)
	holder.add_child(inside)
	var asking: AcceptDialog = AcceptDialog.new()
	asking.name = "Asking"
	inside.add_child(asking)
	put("Later", Vector2(4, 4), asking, "Not now")
	asking.popup(Rect2i(0, 0, 40, 40))
	await process_frame
	await process_frame
	var clicked: Dictionary = await input.click({ "says": "Not now" })
	if clicked.get("path") != "/root/Holder/Inside/Asking/Later" or presses("Later") != 1:
		fail("a dialog's button is clicked wherever the dialog sits: %s" % JSON.stringify(clicked))
	if holder.scroll_vertical != 0:
		fail(
			"and the container the dialog sits under is not scrolled: %d" % holder.scroll_vertical
		)

	var list: ScrollContainer = ScrollContainer.new()
	list.name = "List"
	list.position = Vector2(2, 16)
	list.size = Vector2(30, 14)
	asking.add_child(list)
	var column: VBoxContainer = VBoxContainer.new()
	column.name = "Column"
	list.add_child(column)
	var spacer: Control = Control.new()
	spacer.custom_minimum_size = Vector2(10, 40)
	column.add_child(spacer)
	put("Further", Vector2.ZERO, column, "Further")
	holder.scroll_vertical = 40
	await process_frame
	await process_frame
	var further: Dictionary = await input.click({ "says": "Further" })
	if (
		further.get("path") != "/root/Holder/Inside/Asking/List/Column/Further"
		or presses("Further") != 1
	):
		fail("a button below the dialog's own fold is clicked: %s" % JSON.stringify(further))
	if list.scroll_vertical == 0 or holder.scroll_vertical != 40:
		var scrolls: Array[int] = [list.scroll_vertical, holder.scroll_vertical]
		fail("by scrolling the dialog's list and not the container outside: %d, %d" % scrolls)
	asking.hide()
	holder.queue_free()
	await process_frame

	var page: Control = Control.new()
	page.name = "Page"
	page.size = Vector2(64, 64)
	root.add_child(page)
	var confirm: ConfirmationDialog = ConfirmationDialog.new()
	confirm.name = "Confirm"
	confirm.borderless = true
	confirm.ok_button_text = "Continue"
	confirm.cancel_button_text = "Hold off"
	var small: Theme = Theme.new()
	small.default_font_size = 4
	confirm.theme = small
	page.add_child(confirm)
	confirm.popup_centered(Vector2i(40, 30))
	await process_frame
	await process_frame
	var cancelled: Array[int] = [0]
	var count_cancel: Callable = func() -> void: cancelled[0] += 1
	Checked.done(
		confirm.canceled.connect(count_cancel) as Error, "counting the confirmation's cancel"
	)
	var left: Dictionary = await input.click({ "says": "Hold off" })
	if cancelled[0] != 1:
		fail("the confirmation's own cancel is pressed by its words: %s" % JSON.stringify(left))
	page.queue_free()
	await process_frame

	var outer: Button = button("Outer", Vector2(50, 2), root, "")
	var note: AcceptDialog = AcceptDialog.new()
	note.name = "Note"
	outer.add_child(note)
	var words: Label = Label.new()
	words.name = "Words"
	words.text = "Answer me"
	words.mouse_filter = Control.MOUSE_FILTER_STOP
	words.position = Vector2(4, 4)
	words.size = Vector2(20, 10)
	note.add_child(words)
	note.popup(Rect2i(0, 0, 40, 40))
	await process_frame
	await process_frame
	var answered: Dictionary = await input.click({ "says": "Answer me" })
	if answered.get("path") != "/root/Outer/Note/Words" or presses("Outer") != 0:
		fail(
			(
				"words in a dialog a button holds do not press that button: %s"
				% JSON.stringify(answered)
			)
		)
	note.hide()
	outer.queue_free()
	await process_frame
