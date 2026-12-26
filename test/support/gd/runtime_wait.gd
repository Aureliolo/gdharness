extends "runtime_stage.gd"

const GdhRead = preload("res://addons/gdharness_runtime/reading.gd")


func checks() -> void:
	await _check_frames()
	await _check_until()


func _check_frames() -> void:
	var before: int = frames_seen
	var waited: Dictionary = await node._execute_command("wait_frames", { "frames": 3 })
	if waited.get("frames") != 3 or frames_seen - before != 3:
		fail(
			(
				"wait_frames should let exactly that many frames pass: %s, saw %d"
				% [str(waited), frames_seen - before]
			)
		)

	var too_many: Dictionary = await node._execute_command("wait_frames", { "frames": 900 })
	if too_many.get("type") != "error" or not str(too_many.get("message", "")).contains("1 to 600"):
		fail(
			"more frames than it can wait for should be refused with the range: %s" % str(too_many)
		)
	var none: Dictionary = await node._execute_command("wait_frames", { "frames": 0 })
	if none.get("type") != "error":
		fail("a wait of no frames should be refused: %s" % str(none))


func _check_until() -> void:
	var late: Callable = func() -> void:
		await process_frame
		await process_frame
		button.visible = false
	late.call()
	var met: Dictionary = await node._execute_command(
		"wait_until", { "path": "/root/Panel/Go", "property": "visible", "value": false }
	)
	if met.get("met") != true or met.get("value") != false:
		fail("wait_until should see the property change: %s" % str(met))

	var unmet: Dictionary = await node._execute_command(
		"wait_until",
		{ "path": "/root/Panel/Go", "property": "visible", "value": true, "timeout_ms": 60 }
	)
	if unmet.get("met") != false or unmet.get("value") != false:
		fail("wait_until should report the last value when the time runs out: %s" % str(unmet))

	var no_value: Dictionary = await node._execute_command(
		"wait_until", { "path": "/root/Panel/Go", "property": "visible" }
	)
	if no_value.get("type") != "error":
		fail("wait_until without a value is refused: %s" % str(no_value))

	await _check_until_at_the_precision_kept()
	await _check_until_a_reference_is_let_go()
	await _check_until_something_says_it()


func _check_until_at_the_precision_kept() -> void:
	var lens: Camera3D = Camera3D.new()
	lens.name = "Lens"
	root.add_child(lens)
	var shifted: Callable = func() -> void:
		await process_frame
		lens.h_offset = -1.1
	shifted.call()
	var met: Dictionary = await node._execute_command(
		"wait_until",
		{ "path": "/root/Lens", "property": "h_offset", "value": -1.1, "timeout_ms": 1000 }
	)
	if met.get("met") != true:
		fail("a 32-bit float meets the value it was given: %s" % JSON.stringify(met))

	var lines: Label = Label.new()
	lines.name = "Lines"
	lines.max_lines_visible = 3
	root.add_child(lines)
	var whole: Dictionary = await node._execute_command(
		"wait_until",
		{ "path": "/root/Lines", "property": "max_lines_visible", "value": 3.0, "timeout_ms": 200 }
	)
	if whole.get("met") != true:
		fail("a whole number arriving as a float meets an int: %s" % JSON.stringify(whole))
	for cut: Variant in [3.5, "3.5"]:
		var refused: Dictionary = await node._execute_command(
			"wait_until",
			{
				"path": "/root/Lines",
				"property": "max_lines_visible",
				"value": cut,
				"timeout_ms": 200,
			}
		)
		var said: String = str(refused.get("message", ""))
		if (
			refused.get("type") != "error"
			or not said.contains("an int cannot hold without changing it")
		):
			fail(
				(
					"%s waited on an int is refused, not cut to 3: %s"
					% [str(cut), JSON.stringify(refused)]
				)
			)
	var truth: Dictionary = await node._execute_command(
		"wait_until",
		{ "path": "/root/Lines", "property": "visible", "value": 0.2, "timeout_ms": 200 }
	)
	var truth_said: String = str(truth.get("message", ""))
	if (
		truth.get("type") != "error"
		or not truth_said.contains("a bool cannot hold without changing it")
	):
		fail("0.2 waited on a bool is refused, not read as true: %s" % JSON.stringify(truth))
	lens.queue_free()
	lines.queue_free()


func _check_until_a_reference_is_let_go() -> void:
	var walking: GDScript = GDScript.new()
	walking.source_code = "extends Node3D\n\nvar steps: int = 0\n"
	var _walker_compiled: Error = walking.reload()
	var written: FileAccess = FileAccess.open("res://probe_walker.gd", FileAccess.WRITE)
	var _stored: bool = written.store_string(walking.source_code)
	written.close()
	var holding: GDScript = GDScript.new()
	var declaring: String = 'extends Node3D\n\nconst Walker = preload("res://probe_walker.gd")\n\n'
	holding.source_code = declaring + "var quarrel: Walker = null\nvar loose: Variant = null\n"
	var compiled: Error = holding.reload()
	if compiled != OK:
		fail("the holder script should compile: %s" % error_string(compiled))
		return
	var holder: Node3D = Node3D.new()
	holder.name = "Holder"
	holder.set_script(holding)
	root.add_child(holder)

	var walker_script: GDScript = load("res://probe_walker.gd")
	for way: String in ["nulled", "freed", "queued"]:
		var target: Node3D = Node3D.new()
		target.set_script(walker_script)
		root.add_child(target)
		holder.set("quarrel", target)
		var let_go: Callable = func() -> void:
			await process_frame
			await process_frame
			if way == "nulled":
				holder.set("quarrel", null)
				target.free()
			elif way == "freed":
				target.free()
			else:
				target.queue_free()
		let_go.call()
		var met: Dictionary = await node._execute_command(
			"wait_until",
			{ "path": "/root/Holder", "property": "quarrel", "value": null, "timeout_ms": 1000 }
		)
		if (
			met.get("met") != true
			or met.get("value") != null
			or GdhRead.as_int(met.get("frames"), -1) > 5
		):
			fail(
				(
					"a reference %s meets a wait for null within frames: %s"
					% [way, JSON.stringify(met)]
				)
			)

	holder.set("quarrel", null)
	var as_text: Dictionary = await node._execute_command(
		"wait_until",
		{ "path": "/root/Holder", "property": "quarrel", "value": "null", "timeout_ms": 1000 }
	)
	if as_text.get("met") != true or GdhRead.as_int(as_text.get("frames"), -1) != 0:
		fail("the text null on a null object property meets at once: %s" % JSON.stringify(as_text))
	var untyped: Dictionary = await node._execute_command(
		"wait_until",
		{ "path": "/root/Holder", "property": "loose", "value": "null", "timeout_ms": 1000 }
	)
	if untyped.get("met") != true or GdhRead.as_int(untyped.get("frames"), -1) != 0:
		fail(
			(
				"the text null on an untyped slot holding null meets at once: %s"
				% JSON.stringify(untyped)
			)
		)

	var number: Dictionary = await node._execute_command(
		"wait_until",
		{ "path": "/root/Holder", "property": "quarrel", "value": 5, "timeout_ms": 1000 }
	)
	var said: String = str(number.get("message", ""))
	if number.get("type") != "error" or not said.contains("declared to hold an object"):
		fail("a value no object property can hold is refused while it holds null: %s" % said)

	var standing: Node3D = Node3D.new()
	standing.set_script(walker_script)
	root.add_child(standing)
	holder.set("quarrel", standing)
	var let_go_later: Callable = func() -> void:
		await process_frame
		holder.set("quarrel", null)
	let_go_later.call()
	var text_on_object: Dictionary = await node._execute_command(
		"wait_until",
		{ "path": "/root/Holder", "property": "quarrel", "value": "null", "timeout_ms": 1000 }
	)
	if text_on_object.get("met") != true:
		fail(
			"the text null is waited for on an object property: %s" % JSON.stringify(text_on_object)
		)
	standing.free()
	holder.free()
	var _removed: Error = DirAccess.remove_absolute(
		ProjectSettings.globalize_path("res://probe_walker.gd")
	)


func _check_until_something_says_it() -> void:
	var rebuilt: Label = Label.new()
	rebuilt.text = "Day 1, week 1"
	button.get_parent().add_child(rebuilt)
	var turning: Callable = func() -> void:
		await process_frame
		await process_frame
		rebuilt.get_parent().remove_child(rebuilt)
		rebuilt.queue_free()
		var fresh: Label = Label.new()
		fresh.text = "Day 2, week 1"
		button.get_parent().add_child(fresh)
	turning.call()

	var came: Dictionary = await node._execute_command(
		"wait_until", { "path": "/root/Panel", "says": "day 2" }
	)
	if came.get("met") != true or came.get("says") != "day 2":
		fail("a wait should see words arrive on a panel, whatever the case: %s" % str(came))

	var globbed: Dictionary = await node._execute_command(
		"wait_until", { "path": "/root/Panel", "says": "day 2*", "timeout_ms": 500 }
	)
	if globbed.get("met") != true:
		fail("a glob in says is matched as a find matches one: %s" % str(globbed))

	var either: Dictionary = await node._execute_command(
		"wait_until", { "path": "/root/Panel", "says": "*won*|day 2*|lost", "timeout_ms": 500 }
	)
	if either.get("met") != true:
		fail("any one of several alternatives in says meets a wait: %s" % str(either))
	var barred: Label = Label.new()
	barred.text = "left|right"
	button.get_parent().add_child(barred)
	var literal_bar: Dictionary = await node._execute_command(
		"wait_until", { "path": "/root/Panel", "says": "t\\|r", "timeout_ms": 500 }
	)
	if literal_bar.get("met") != true:
		fail("a bar written as \\| is a bar in the words: %s" % str(literal_bar))
	var not_split: Dictionary = await node._execute_command(
		"wait_until", { "path": "/root/Panel", "says": "zz\\|left", "timeout_ms": 60 }
	)
	if not_split.get("met") != false:
		fail(
			"a bar written as \\| does not split the words into alternatives: %s" % str(not_split)
		)
	var only_bars: Dictionary = await node._execute_command(
		"wait_until", { "path": "/root/Panel", "says": "|", "timeout_ms": 60 }
	)
	if only_bars.get("met") != false:
		fail(
			(
				"says with no alternative in it matches nothing rather than everything: %s"
				% str(only_bars)
			)
		)
	barred.free()

	var never: Dictionary = await node._execute_command(
		"wait_until", { "path": "/root/Panel", "says": "Day 9", "timeout_ms": 60 }
	)
	if never.get("met") != false or GdhRead.as_int(never.get("elapsed_ms", 0)) < 60:
		fail("and give up saying so when they never come: %s" % str(never))

	var nowhere: Dictionary = await node._execute_command(
		"wait_until", { "path": "/root/Nowhere", "says": "anything" }
	)
	if nowhere.get("type") != "error":
		fail("a wait on a screen that is not there is refused: %s" % str(nowhere))

	var unasked: Dictionary = await node._execute_command("wait_until", { "path": "/root/Panel" })
	if unasked.get("type") != "error" or not str(unasked.get("message", "")).contains("says"):
		fail("waiting for nothing in particular says what to ask for: %s" % str(unasked))

	await _check_words_on_a_hidden_node_are_not_yet_shown()


func _check_words_on_a_hidden_node_are_not_yet_shown() -> void:
	var keep_going: Button = Button.new()
	keep_going.name = "KeepGoing"
	keep_going.text = "Keep going"
	keep_going.visible = false
	button.get_parent().add_child(keep_going)

	var not_yet: Dictionary = await node._execute_command(
		"wait_until", { "path": "/root/Panel", "says": "keep going", "timeout_ms": 60 }
	)
	if not_yet.get("met") != false or not_yet.get("include_hidden") != false:
		fail("words on a hidden button are not shown yet: %s" % str(not_yet))

	var asked_for: Dictionary = await node._execute_command(
		"wait_until",
		{ "path": "/root/Panel", "says": "keep going", "include_hidden": true, "timeout_ms": 60 }
	)
	if asked_for.get("met") != true or asked_for.get("include_hidden") != true:
		fail("and count when hidden ones are asked for: %s" % str(asked_for))

	var showing: Callable = func() -> void:
		await process_frame
		await process_frame
		keep_going.visible = true
	showing.call()
	var shown: Dictionary = await node._execute_command(
		"wait_until", { "path": "/root/Panel", "says": "keep going" }
	)
	if shown.get("met") != true or GdhRead.as_int(shown.get("elapsed_ms", 0)) < 1:
		fail("the wait ends when the button is shown, and not before: %s" % str(shown))

	keep_going.queue_free()
	await process_frame
