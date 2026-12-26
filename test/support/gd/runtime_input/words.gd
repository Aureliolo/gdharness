extends "covered.gd"


func check_a_click_by_words(input: GdhInputCommands) -> void:
	var screen: Control = Control.new()
	screen.size = Vector2(64, 64)
	root.add_child(screen)
	var new_shop: Button = small_button(screen, "New shop", Vector2(2, 2))
	var left: Control = Control.new()
	left.name = "Left"
	screen.add_child(left)
	var right: Control = Control.new()
	right.name = "Right"
	screen.add_child(right)
	var send_left: Button = small_button(left, "Send back", Vector2(2, 18))
	var send_right: Button = small_button(right, "Send back", Vector2(34, 18))
	var recruit: Button = small_button(screen, "", Vector2(2, 34))
	var words: Label = Label.new()
	words.text = "Recruit"
	words.clip_text = true
	words.size = Vector2(26, 12)
	recruit.add_child(words)
	var secret: Button = small_button(screen, "Secret", Vector2(34, 34))
	secret.visible = false
	await root.get_tree().process_frame

	var once: Dictionary = await input.click({ "says": "New shop" })
	var found: Dictionary = once.get("found", {})
	if once.get("type") != "clicked" or presses(new_shop) != 1 or once.get("landed") != true:
		fail("a click by words presses the one control saying them: %s" % JSON.stringify(once))
	elif (
		found.get("of") != 1
		or found.get("index") != 0
		or once.get("path") != str(new_shop.get_path())
	):
		fail("and says which match it pressed: %s" % JSON.stringify(once))

	var unclear: Dictionary = await input.click({ "says": "Send back" })
	var listed: String = str(unclear.get("message", ""))
	if (
		unclear.get("type") != "error"
		or not listed.contains('2 buttons on screen say exactly "Send back"')
		or not listed.contains('0 %s ("Send back")' % send_left.get_path())
		or not listed.contains('1 %s ("Send back")' % send_right.get_path())
	):
		fail(
			(
				"two controls saying the words are refused with an index for each: %s"
				% JSON.stringify(unclear)
			)
		)
	if presses(send_left) + presses(send_right) != 0:
		fail("and neither is pressed")

	var second: Dictionary = await input.click({ "says": "Send back", "index": 1 })
	if presses(send_right) != 1 or presses(send_left) != 0:
		fail("index 1 presses the second one listed: %s" % JSON.stringify(second))
	var narrowed: Dictionary = await input.click(
		{ "says": "Send back", "path": str(left.get_path()) }
	)
	if presses(send_left) != 1 or narrowed.get("type") != "clicked":
		fail("a path narrows where the words are looked for: %s" % JSON.stringify(narrowed))
	var beyond: Dictionary = await input.click({ "says": "Send back", "index": 2 })
	if (
		beyond.get("type") != "error"
		or not str(beyond.get("message", "")).contains(
			'index 2 picks nothing: the 2 matches on screen saying "Send back" are 0 to 1'
		)
	):
		fail("an index past the matches is refused: %s" % JSON.stringify(beyond))

	var through: Dictionary = await input.click({ "says": "Recruit" })
	if (
		presses(recruit) != 1
		or through.get("path") != str(recruit.get_path())
		or through.get("landed") != true
	):
		fail("words on a label press the button holding it: %s" % JSON.stringify(through))

	var globbed: Dictionary = await input.click({ "says": "New s*" })
	if presses(new_shop) != 2:
		fail("a glob in says is matched as a find matches one: %s" % JSON.stringify(globbed))

	var hidden: Dictionary = await input.click({ "says": "Secret" })
	var hidden_said: String = str(hidden.get("message", ""))
	if hidden.get("type") != "error" or not hidden_said.contains("1 hidden control says it"):
		fail(
			(
				"words only a hidden control says are refused and the hidden one counted: %s"
				% JSON.stringify(hidden)
			)
		)
	if presses(secret) != 0:
		fail("and the hidden control is not pressed")
	screen.queue_free()
	await root.get_tree().process_frame


func check_a_click_by_words_ranked(input: GdhInputCommands) -> void:
	var shop: Control = Control.new()
	shop.size = Vector2(64, 64)
	root.add_child(shop)
	var _sentence: Label = small_label(shop, "Heard back", Vector2(2, 2))
	var shop_back: Button = small_button(shop, "Back", Vector2(34, 2))
	var shop_only: Button = small_button(shop, "Drawer", Vector2(2, 18))
	var page: Panel = Panel.new()
	page.name = "Page"
	page.size = Vector2(64, 48)
	root.add_child(page)
	var page_back: Button = small_button(page, "Back", Vector2(34, 16))
	var _told: Label = small_label(page, "is back off a round", Vector2(2, 16))
	var partly: Button = small_button(root, "Back to shop", Vector2(2, 34))
	var caption: Label = small_label(root, "Title", Vector2(34, 26))
	var strip: Control = Control.new()
	strip.clip_contents = true
	strip.position = Vector2(0, 54)
	strip.size = Vector2(64, 10)
	root.add_child(strip)
	var beyond_strip: Panel = Panel.new()
	beyond_strip.position = Vector2(0, -30)
	beyond_strip.size = Vector2(64, 40)
	strip.add_child(beyond_strip)
	await root.get_tree().process_frame

	var back: Dictionary = await input.click({ "says": "Back" })
	var found: Dictionary = back.get("found", {})
	if back.get("type") != "clicked" or presses(page_back) != 1 or presses(shop_back) != 0:
		fail(
			(
				(
					"the button saying exactly the word is pressed over a button saying more, "
					+ "labels saying it in a sentence and a button covered by the page: %s"
				)
				% JSON.stringify(back)
			)
		)
	elif (
		not str(found.get("picked", "")).contains('the one button on screen saying exactly "Back"')
		or found.get("covered") != 2
		or found.get("of") != 3
	):
		fail("and says why it was picked and how many were covered: %s" % JSON.stringify(back))
	if presses(partly) != 0:
		fail("a button saying the word as part of more is passed over for one saying only it")

	var under: Dictionary = await input.click({ "says": "Drawer" })
	var refused: String = str(under.get("message", ""))
	if (
		under.get("type") != "error"
		or not refused.contains(
			"1 control says it under %s, which is drawn over it" % page.get_path()
		)
		or presses(shop_only) != 0
	):
		fail(
			(
				"a control the page covers is not on screen and is not pressed: %s"
				% JSON.stringify(under)
			)
		)

	page.visible = false
	await root.get_tree().process_frame
	var uncovered: Dictionary = await input.click({ "says": "Back" })
	if presses(shop_back) != 1 or uncovered.get("path") != str(shop_back.get_path()):
		fail(
			(
				"with the page gone the shop's button is on screen again: %s"
				% JSON.stringify(uncovered)
			)
		)
	for each: Node in [shop, page, partly, caption, strip]:
		each.queue_free()
	await root.get_tree().process_frame
	await _check_a_click_on_a_card_or_a_moved_cover(input)


func _check_a_click_on_a_card_or_a_moved_cover(input: GdhInputCommands) -> void:
	var glow: Button = small_button(root, "GLOW\nglows 3", Vector2(2, 2))
	var shade: Button = small_button(root, "GLOWSHADE\ntwo words", Vector2(34, 2))
	await root.get_tree().process_frame
	var titled: Dictionary = await input.click({ "says": "GLOW" })
	if presses(glow) != 1 or presses(shade) != 0:
		fail(
			(
				"a card whose title line is exactly the words is pressed over one saying more: %s"
				% JSON.stringify(titled)
			)
		)
	glow.queue_free()
	shade.queue_free()
	await root.get_tree().process_frame

	var aside: Button = small_button(root, "Aside", Vector2(34, 2))
	var side: Panel = Panel.new()
	side.position = Vector2(32, 0)
	side.size = Vector2(8, 12)
	side.scale = Vector2(4, 2)
	root.add_child(side)
	await root.get_tree().process_frame
	var beside: Dictionary = await input.click({ "says": "Aside" })
	if (
		presses(aside) != 0
		or not str(beside.get("message", "")).contains(
			"under %s, which is drawn over it" % side.get_path()
		)
	):
		fail(
			(
				"a control under a cover placed and scaled away from the origin is covered: %s"
				% JSON.stringify(beside)
			)
		)
	aside.queue_free()
	side.queue_free()
	await root.get_tree().process_frame
	await check_a_click_scrolled_into_view_or_covered(input)
