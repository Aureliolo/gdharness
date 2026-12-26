extends "finding.gd"

const GdhRead = preload("res://addons/gdharness_runtime/reading.gd")


func check_reading_through_a_path() -> void:
	var through: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "held:inner:depth" }
	)
	if through.get("type") != "property" or through.get("value") != 7:
		fail("a property path reads through what it names: %s" % str(through))

	var plain: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "visible" }
	)
	if plain.get("type") != "property" or plain.get("value") != true:
		fail("a name with no colon in it is the node's own property: %s" % str(plain))

	var astray: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "held:nowhere:depth" }
	)
	var said: String = str(astray.get("message", ""))
	if astray.get("type") != "error" or not said.contains("nowhere"):
		fail("a step that is not there names the step rather than the path: %s" % str(astray))

	var flat: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "visible:deeper" }
	)
	if flat.get("type") != "error" or not str(flat.get("message", "")).contains("deeper"):
		fail("a step holding no object says so, naming what could not be read: %s" % str(flat))

	var written: Dictionary = await node._execute_command(
		"set_property", { "path": "/root/Level/Hero", "property": "held:inner:depth", "value": 9 }
	)
	if written.get("type") != "property_set" or written.get("new_value") != 9:
		fail(
			(
				"a path is written through as well, and read back off the same holder: %s"
				% str(written)
			)
		)

	var found: Dictionary = await node._execute_command(
		"find_nodes", { "name": "Hero", "property": "held:inner:depth" }
	)
	var entries: Array = found.get("nodes", [])
	var first: Dictionary = entries[0] if not entries.is_empty() else {}
	if first.get("has_property") != true or first.get("value") != 9:
		fail("a find reads a path off everything it matched: %s" % str(found))

	await _check_reading_into_a_list()


func _check_reading_into_a_list() -> void:
	var person: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "roster:0:called" }
	)
	if person.get("type") != "property" or person.get("value") != "Ada":
		fail("an index walks into a list the way a name walks into an object: %s" % str(person))

	var last: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "roster:-1:called" }
	)
	if last.get("value") != "Bram":
		fail(
			"a negative index counts from the end, so the last needs no count first: %s" % str(last)
		)

	var keyed: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "tray:wages" }
	)
	if keyed.get("value") != 12:
		fail("a key walks into a map: %s" % str(keyed))

	var past_end: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "roster:5:called" }
	)
	var said: String = str(past_end.get("message", ""))
	if past_end.get("type") != "error" or not said.contains("list of 2"):
		fail("an index a list has not got says how long the list is: %s" % str(past_end))

	var no_key: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "tray:rent" }
	)
	var missing: String = str(no_key.get("message", ""))
	if no_key.get("type") != "error" or not missing.contains("post"):
		fail("a key a map has not got says what it is keyed by: %s" % str(no_key))

	var written: Dictionary = await node._execute_command(
		"set_property", {
			"path": "/root/Level/Hero",
			"property": "roster:1:called",
			"value": "Cass",
		}
	)
	if written.get("type") != "property_set" or written.get("new_value") != "Cass":
		fail("an element is written through the same path it is read through: %s" % str(written))

	var called: Dictionary = await node._execute_command(
		"call_method", { "path": "/root/Level/Hero", "method": "roster:0:loudly" }
	)
	if called.get("result") != "ADA":
		fail("a method is called on an element of a list: %s" % str(called))

	var on_the_list: Dictionary = await node._execute_command(
		"call_method", { "path": "/root/Level/Hero", "method": "roster:loudly" }
	)
	var refused: String = str(on_the_list.get("message", ""))
	if (
		on_the_list.get("type") != "error"
		or not refused.contains("is a list")
		or not refused.contains("size()")
	):
		fail(
			(
				"a path stopping on a list says so in those terms, with what it answers: %s"
				% str(on_the_list)
			)
		)

	await _check_calling_a_list()


func _check_calling_a_list() -> void:
	var cases: Array[Array] = [
		["roster:size()", 2],
		["roster:is_empty()", false],
		["roster:back():called", "Cass"],
		["tray:keys()", ["post", "wages"]],
		["tray:size()", 2],
	]
	for case: Array in cases:
		var read: Dictionary = await node._execute_command(
			"get_property", { "path": "/root/Level/Hero", "property": case[0] }
		)
		if read.get("type") != "property" or read.get("value") != case[1]:
			fail("%s reads %s: %s" % [case[0], str(case[1]), str(read)])

	var counted: Dictionary = await node._execute_command(
		"call_method", { "path": "/root/Level/Hero", "method": "roster:size" }
	)
	if counted.get("type") != "method_result" or counted.get("result") != 2:
		fail("the call op makes the same call on a list: %s" % str(counted))

	var emptied: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "roster:clear()" }
	)
	var kept: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "roster:size()" }
	)
	if (
		emptied.get("type") != "error"
		or not str(emptied.get("message", "")).contains("not one of the calls")
	):
		fail("a call that changes the list is refused: %s" % str(emptied))
	if kept.get("value") != 2:
		fail("and the list is as it was: %s" % str(kept))

	var whole: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "roster" }
	)
	var people: Array = whole.get("value", [])
	var says: Array[String] = []
	for one: Dictionary in people:
		says.append(str(one.get("says", "")))
	if says != ["Person(Ada)", "Person(Cass)"]:
		fail("a list of objects is rendered so its elements can be told apart: %s" % str(whole))

	var absent: Dictionary = await node._execute_command(
		"find_nodes", { "name": "Heroine", "property": "held:inner:depth" }
	)
	var missed: Array = absent.get("nodes", [])
	var only: Dictionary = missed[0] if not missed.is_empty() else {}
	if only.get("has_property") != false or only.has("value"):
		fail("and a path that goes nowhere on one of them is not having it: %s" % str(absent))


func check_writing_what_a_property_holds() -> void:
	var camera: Camera3D = Camera3D.new()
	camera.name = "Eye"
	camera.h_offset = -1.1
	root.add_child(camera)
	var same: Dictionary = await node._execute_command(
		"set_property", { "path": "/root/Eye", "property": "h_offset", "value": -1.1 }
	)
	if same.get("type") != "property_set" or same.get("unchanged") != true:
		fail(
			(
				"a float written as the value it holds is unchanged, not refused: %s"
				% JSON.stringify(same)
			)
		)
	var moved: Dictionary = await node._execute_command(
		"set_property", { "path": "/root/Eye", "property": "h_offset", "value": -2.5 }
	)
	if (
		moved.get("type") != "property_set"
		or moved.has("unchanged")
		or moved.get("new_value") != -2.5
	):
		fail("a real change is made and not called unchanged: %s" % JSON.stringify(moved))
	camera.free()

	var ignoring: GDScript = GDScript.new()
	ignoring.source_code = "extends Node\n\nvar locked: float = 1.0:\n\tset(_given):\n\t\tpass\n"
	var _compiled: Error = ignoring.reload()
	var holder: Node = Node.new()
	holder.name = "Locked"
	holder.set_script(ignoring)
	root.add_child(holder)
	var refused: Dictionary = await node._execute_command(
		"set_property", { "path": "/root/Locked", "property": "locked", "value": 2.0 }
	)
	var seen: String = str(refused.get("message", ""))
	if (
		refused.get("type") != "error"
		or not seen.contains("reads 1.0 afterwards, as it did before")
	):
		fail("a write the setter ignores is still refused: %s" % JSON.stringify(refused))
	if seen.contains("will not write"):
		fail("and not put down to the engine: %s" % seen)
	var unasked: Dictionary = await node._execute_command(
		"set_property", { "path": "/root/Locked", "property": "locked", "value": 1.0 }
	)
	if unasked.get("type") != "property_set" or unasked.get("unchanged") != true:
		fail("and writing what it holds asked nothing of it: %s" % JSON.stringify(unasked))
	holder.free()


func check_emptying_an_object_slot() -> void:
	var holding: GDScript = GDScript.new()
	holding.source_code = (
		"extends Node\n\nvar clock: Node = null\n\n\nfunc take(given: Node) -> String:\n"
		+ '\treturn "none" if given == null else str(given.name)\n'
	)
	var _compiled: Error = holding.reload()
	var holder: Node = Node.new()
	holder.name = "Holder"
	holder.set_script(holding)
	root.add_child(holder)

	for said: Variant in ["null", null]:
		var held: Dictionary = await node._execute_command(
			"set_property", { "path": "/root/Holder", "property": "clock", "value": "/root/Level" }
		)
		if held.get("type") != "property_set" or holder.get("clock") != root.get_node("Level"):
			fail("an object slot takes an object by its path: %s" % JSON.stringify(held))
		var emptied: Dictionary = await node._execute_command(
			"set_property", { "path": "/root/Holder", "property": "clock", "value": said }
		)
		if emptied.get("type") != "property_set" or holder.get("clock") != null:
			fail(
				(
					"an object slot is emptied by %s: %s"
					% [JSON.stringify(said), JSON.stringify(emptied)]
				)
			)

	var called: Dictionary = await node._execute_command(
		"call_method", { "path": "/root/Holder", "method": "take", "args": ["null"] }
	)
	if called.get("result") != "none":
		fail("an object parameter is given null by the text null: %s" % JSON.stringify(called))
	holder.free()


func check_the_time_work_takes() -> void:
	var slow: Dictionary = await node._execute_command(
		"call_method", { "path": "/root/Level/Hero", "method": "linger", "args": [30000] }
	)
	var slow_usec: int = GdhRead.as_int(slow.get("elapsed_usec", -1), -1)
	if slow.get("result") != 30000 or slow_usec < 30000 or slow_usec > 1_000_000:
		fail("a call says how long the method took inside the game: %s" % str(slow))

	var quick: Dictionary = await node._execute_command(
		"call_method", { "path": "/root/Level/Hero", "method": "linger", "args": [0] }
	)
	var quick_usec: int = GdhRead.as_int(quick.get("elapsed_usec", -1), -1)
	if quick_usec < 0 or quick_usec >= 30000:
		fail("and a quick one says it was quick: %s" % str(quick))

	var written: Dictionary = await node._execute_command(
		"set_property", { "path": "/root/Level/Hero", "property": "burden", "value": 5 }
	)
	var written_usec: int = GdhRead.as_int(written.get("elapsed_usec", -1), -1)
	if written.get("new_value") != 5 or written_usec < 15000 or written_usec > 1_000_000:
		fail("a write says how long it took, its setter included: %s" % str(written))


func check_calling_through_a_path() -> void:
	var before: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "held:inner:depth" }
	)
	var was: int = GdhRead.as_int(before.get("value", 0))

	var called: Dictionary = await node._execute_command(
		"call_method", { "path": "/root/Level/Hero", "method": "held:inner:deepen", "args": [3] }
	)
	if called.get("type") != "method_result" or called.get("result") != was + 3:
		fail("a method path calls what it names, with its arguments: %s" % str(called))

	var after: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "held:inner:depth" }
	)
	if after.get("value") != was + 3:
		fail("and it lands on the holder the path walked to: %s" % str(after))

	var astray: Dictionary = await node._execute_command(
		"call_method", { "path": "/root/Level/Hero", "method": "held:nowhere:deepen" }
	)
	if astray.get("type") != "error" or not str(astray.get("message", "")).contains("nowhere"):
		fail("a step that is not there names the step rather than the path: %s" % str(astray))

	var unknown: Dictionary = await node._execute_command(
		"call_method", { "path": "/root/Level/Hero", "method": "held:inner:shallow" }
	)
	var said: String = str(unknown.get("message", ""))
	if unknown.get("type") != "error" or not said.contains("held:inner has no method shallow. "):
		fail(
			"and a method the holder has not got names the holder it looked on: %s" % str(unknown)
		)


func check_calling_a_step_along_the_path(hero: Node2D, button: Button) -> void:
	var before: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "held:inner:depth" }
	)
	var was: int = GdhRead.as_int(before.get("value", 0))

	var through: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "keeper():inner:depth" }
	)
	if through.get("type") != "property" or through.get("value") != was:
		fail("a step written as a call walks into what the method returned: %s" % str(through))

	button.grab_focus()
	var focused: Dictionary = await node._execute_command(
		"call_method", { "path": "/root/Panel/Go", "method": "get_viewport():gui_get_focus_owner" }
	)
	var owner: Dictionary = focused.get("result", {}) if focused.get("result") is Dictionary else {}
	if focused.get("type") != "method_result" or owner.get("path") != "/root/Panel/Go":
		fail("who holds the focus in the viewport a control is in is one call: %s" % str(focused))

	var bare: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "keeper:inner:depth" }
	)
	var hinted: String = str(bare.get("message", ""))
	if bare.get("type") != "error" or not hinted.contains("which a path calls as keeper()"):
		fail(
			(
				"a method spelled as a property is refused with the spelling that calls it: %s"
				% str(bare)
			)
		)

	for worked_out: String in ["minimum_size", "visible_in_tree"]:
		var getter: String = ("is_" if worked_out == "visible_in_tree" else "get_") + worked_out
		var unread: Dictionary = await node._execute_command(
			"get_property", { "path": "/root/Panel/Go", "property": worked_out }
		)
		var pointed: String = str(unread.get("message", ""))
		if (
			unread.get("type") != "error"
			or not pointed.contains(
				"has no property %s. It has the method %s, which a path calls as %s() to read it"
				% [worked_out, getter, getter]
			)
		):
			fail("a value the engine works out names its getter: %s" % str(unread))

	var needing: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "first():called" }
	)
	var refused: String = str(needing.get("message", ""))
	if needing.get("type") != "error" or not refused.contains("first is the game's own and a path"):
		fail("a method that needs an argument is refused as one: %s" % str(needing))

	var defaulted: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "anyone():called" }
	)
	if defaulted.get("value") != "Ada":
		fail("a method whose arguments all have defaults is called with none: %s" % str(defaulted))

	var no_such: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Level/Hero", "property": "nobody():called" }
	)
	if (
		no_such.get("type") != "error"
		or not str(no_such.get("message", "")).contains("nobody. Its script")
	):
		fail(
			"a call to a method the holder has not got says so, and what it has: %s" % str(no_such)
		)

	var written: Dictionary = await node._execute_command(
		"set_property",
		{ "path": "/root/Level/Hero", "property": "keeper():inner:depth", "value": was + 10 }
	)
	if written.get("type") != "property_set" or written.get("new_value") != was + 10:
		fail("a write walks through a call to the place it names: %s" % str(written))

	var onto_the_call: Dictionary = await node._execute_command(
		"set_property", { "path": "/root/Level/Hero", "property": "keeper()", "value": 1 }
	)
	if (
		onto_the_call.get("type") != "error"
		or not str(onto_the_call.get("message", "")).contains("not a place")
	):
		fail("a write onto the call itself is refused: %s" % str(onto_the_call))

	var called: Dictionary = await node._execute_command(
		"call_method",
		{ "path": "/root/Level/Hero", "method": "keeper():inner:deepen()", "args": [1] }
	)
	if called.get("type") != "method_result" or called.get("result") != was + 11:
		fail(
			(
				"a call is walked through by a method call, with or without its own brackets: %s"
				% str(called)
			)
		)

	var script: GDScript = hero.get_script()
	var kept: GDScript = script.get_script_constant_map()["Kept"]
	var swapped: Resource = kept.new()
	var inner: Resource = swapped.get("inner")
	inner.set("depth", 100)
	hero.set_deferred("held", swapped)
	var waited: Dictionary = await node._execute_command(
		"wait_until",
		{
			"path": "/root/Level/Hero",
			"property": "keeper():inner:depth",
			"value": 100,
			"timeout_ms": 2000,
		}
	)
	if waited.get("type") != "condition" or waited.get("met") != true or waited.get("value") != 100:
		fail(
			(
				"a wait walks the path again each frame, so a replaced holder is followed: %s"
				% str(waited)
			)
		)


func check_a_node_path_that_reaches_past_a_node() -> void:
	var asked: Array[Dictionary] = [
		{
			"command": "call_method",
			"params": { "path": "/root/Level/Hero:held:inner", "method": "deepen" },
		},
		{
			"command": "get_property",
			"params": { "path": "/root/Level/Hero:held", "property": "inner" },
		},
		{ "command": "get_rect", "params": { "path": "/root/Level/Hero:held" } },
		{ "command": "get_tree", "params": { "root": "/root/Level:held" } },
	]
	for one: Dictionary in asked:
		var command: String = str(one["command"])
		var params: Dictionary = one["params"]
		var answer: Dictionary = await node._execute_command(command, params)
		var said: String = str(answer.get("message", ""))
		if answer.get("type") != "error" or not said.contains("colons reach past one"):
			fail("%s reads a node path as a node: %s" % [one["command"], str(answer)])
		if not said.contains('"/root/Level'):
			fail("%s says which half is the node: %s" % [one["command"], str(answer)])
