extends "typing.gd"


func check_a_click_scrolled_into_view_or_covered(input: GdhInputCommands) -> void:
	var scroll: ScrollContainer = ScrollContainer.new()
	scroll.size = Vector2(64, 32)
	root.add_child(scroll)
	var column: VBoxContainer = VBoxContainer.new()
	scroll.add_child(column)
	var spacer: Control = Control.new()
	spacer.custom_minimum_size = Vector2(40, 100)
	column.add_child(spacer)
	var far: Button = small_button(column, "Far", Vector2.ZERO)
	var footer: Panel = Panel.new()
	footer.position = Vector2(0, 32)
	footer.size = Vector2(64, 200)
	root.add_child(footer)
	await root.get_tree().process_frame
	var scrolled: Dictionary = await input.click({ "says": "Far" })
	if presses(far) != 1 or scrolled.get("scrolled_into_view") != true:
		fail(
			(
				"a button scrolled out of view is scrolled back and pressed: %s"
				% JSON.stringify(scrolled)
			)
		)

	var near: Button = small_button(column, "Far", Vector2.ZERO)
	column.move_child(near, 0)
	var over_all: Panel = Panel.new()
	over_all.size = Vector2(64, 64)
	root.add_child(over_all)
	scroll.scroll_vertical = 0
	await root.get_tree().process_frame
	var paged: Dictionary = await input.click({ "says": "Far" })
	if (
		paged.get("type") != "error"
		or not str(paged.get("message", "")).contains(
			"2 controls say it under what is drawn over them"
		)
		or presses(far) != 1
		or presses(near) != 0
	):
		fail(
			(
				(
					"a button below the fold of a container a page covers is covered, as the one "
					+ "in view is: %s"
				)
				% JSON.stringify(paged)
			)
		)
	over_all.queue_free()
	scroll.queue_free()
	footer.queue_free()
	await root.get_tree().process_frame

	var tray: ScrollContainer = ScrollContainer.new()
	tray.size = Vector2(64, 32)
	root.add_child(tray)
	var cards: VBoxContainer = VBoxContainer.new()
	tray.add_child(cards)
	var up: Button = small_button(cards, "Up", Vector2.ZERO)
	var sleeve: PanelContainer = PanelContainer.new()
	sleeve.clip_contents = true
	cards.add_child(sleeve)
	var sleeved: Button = small_button(sleeve, "Sleeved", Vector2.ZERO)
	var rest: Control = Control.new()
	rest.custom_minimum_size = Vector2(40, 100)
	cards.add_child(rest)
	for case: Array in [[up, "Up"], [sleeved, "Sleeved"]]:
		var wanted: Button = case[0]
		await root.get_tree().process_frame
		tray.scroll_vertical = 1000
		await root.get_tree().process_frame
		if wanted.get_global_rect().end.y > 0:
			fail("%s should start above the tray's view for this to mean anything" % case[1])
		var raised: Dictionary = await input.click({ "says": case[1] })
		if presses(wanted) != 1 or raised.get("scrolled_into_view") != true:
			fail(
				(
					"a button above the view is scrolled down to and pressed: %s"
					% JSON.stringify(raised)
				)
			)
	tray.scroll_vertical = 1000
	var lid: Panel = Panel.new()
	lid.size = Vector2(64, 32)
	root.add_child(lid)
	await root.get_tree().process_frame
	var lidded: Dictionary = await input.click({ "says": "Up" })
	if (
		presses(up) != 1
		or not str(lidded.get("message", "")).contains(
			"under %s, which is drawn over it" % lid.get_path()
		)
	):
		fail(
			(
				"and one above the view of a container a lid covers is covered: %s"
				% JSON.stringify(lidded)
			)
		)
	tray.queue_free()
	lid.queue_free()
	await root.get_tree().process_frame

	var overlay: CanvasLayer = CanvasLayer.new()
	overlay.layer = 5
	root.add_child(overlay)
	var veil: Panel = Panel.new()
	veil.size = Vector2(64, 64)
	overlay.add_child(veil)
	var below: Button = small_button(root, "Below", Vector2(2, 2))
	await root.get_tree().process_frame
	var veiled: Dictionary = await input.click({ "says": "Below" })
	if (
		presses(below) != 0
		or not str(veiled.get("message", "")).contains(
			"under %s, which is drawn over it" % veil.get_path()
		)
	):
		fail("a control under a higher canvas layer is covered by it: %s" % JSON.stringify(veiled))
	overlay.queue_free()
	below.queue_free()
	await root.get_tree().process_frame

	var behind: Button = small_button(root, "Behind", Vector2(2, 2))
	var dialog: Window = Window.new()
	dialog.position = Vector2i(0, 0)
	dialog.size = Vector2i(64, 64)
	root.add_child(dialog)
	await root.get_tree().process_frame
	var windowed: Dictionary = await input.click({ "says": "Behind" })
	if (
		not dialog.is_embedded()
		or presses(behind) != 0
		or not str(windowed.get("message", "")).contains(
			"under %s, which is drawn over it" % dialog.get_path()
		)
	):
		fail("a control under an embedded window is covered by it: %s" % JSON.stringify(windowed))
	dialog.queue_free()
	behind.queue_free()
	await root.get_tree().process_frame

	var exactly: Label = small_label(root, "Onward", Vector2(2, 2))
	var onward: Button = small_button(root, "Onward now", Vector2(34, 2))
	await root.get_tree().process_frame
	var over_text: Dictionary = await input.click({ "says": "Onward" })
	var over_found: Dictionary = over_text.get("found", {})
	var why: String = str(over_found.get("picked", ""))
	if presses(onward) != 1 or over_text.get("path") != str(onward.get_path()):
		fail(
			(
				(
					"a button saying the word as part of more is pressed over a label saying "
					+ "exactly it: %s"
				)
				% JSON.stringify(over_text)
			)
		)
	elif (
		why
		!= (
			'the one button on screen saying "Onward" as part of more,'
			+ " and the other one on screen is not an enabled button"
		)
	):
		fail("and says why, of the one it passed over: %s" % why)
	exactly.queue_free()
	onward.queue_free()
	await root.get_tree().process_frame
