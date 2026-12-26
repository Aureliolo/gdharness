extends "values.gd"

const GdhRead = preload("res://addons/gdharness_runtime/reading.gd")


func check_a_slot_that_takes_anything() -> void:
	var numbered: Dictionary = await write("shifting", 7)
	if numbered.get("type") != "property_set" or typeof(holder.get("shifting")) != TYPE_INT:
		fail("a Variant slot holding an int keeps a number an int: %s" % JSON.stringify(numbered))
	var worded: Dictionary = await write("shifting", "idle")
	if worded.get("type") != "property_set" or holder.get("shifting") != "idle":
		fail("and takes a word: %s" % JSON.stringify(worded))
	var back: Dictionary = await write("shifting", 5)
	if (
		back.get("type") != "property_set"
		or typeof(holder.get("shifting")) not in [TYPE_INT, TYPE_FLOAT]
	):
		fail("and a number back as a number, not its text: %s" % JSON.stringify(back))
	var ignored: Dictionary = await write("mood", "cheerful")
	if (
		ignored.get("type") != "error"
		or not str(ignored.get("message", "")).contains("reads 3 afterwards")
	):
		fail(
			(
				"a write the property ignores is refused whatever its kind: %s"
				% JSON.stringify(ignored)
			)
		)
	var counted: Dictionary = await write("counted", "idle")
	if (
		counted.get("type") != "error"
		or not str(counted.get("message", "")).contains("cannot become one")
	):
		fail("an int slot still refuses a word: %s" % JSON.stringify(counted))

	var emptied: Dictionary = await write("loose", "null")
	if (
		emptied.get("type") != "property_set"
		or holder.get("loose") != null
		or typeof(holder.get("loose")) != TYPE_NIL
	):
		fail(
			(
				"the text null leaves a Variant slot holding nothing, not the word: %s"
				% JSON.stringify(emptied)
			)
		)
	var worded_loose: Dictionary = await write("loose", "idle")
	if worded_loose.get("type") != "property_set" or holder.get("loose") != "idle":
		fail("and any other word is stored as the word: %s" % JSON.stringify(worded_loose))
	var met: Dictionary = await node._execute_command(
		"wait_until",
		{ "path": "/root/Holder", "property": "loose", "value": "idle", "timeout_ms": 1000 }
	)
	if met.get("met") != true:
		fail("a wait reads the same slot the same way: %s" % JSON.stringify(met))

	holder.set("loose", "waiting")
	var turn: Callable = func() -> void: holder.set("loose", 3)
	Checked.done(
		process_frame.connect(turn, CONNECT_ONE_SHOT) as Error, "turning the slot mid-wait"
	)
	var turned: Dictionary = await node._execute_command(
		"wait_until",
		{ "path": "/root/Holder", "property": "loose", "value": "done", "timeout_ms": 3000 }
	)
	if (
		turned.get("met") != false
		or turned.get("value") != 3
		or GdhRead.as_int(turned.get("elapsed_ms"), 0) >= 3000
	):
		fail("a wait on a slot that turns into a number ends there: %s" % JSON.stringify(turned))


func check_an_element_declared_as_an_object() -> void:
	var impossible: Dictionary = await node._execute_command(
		"wait_until",
		{ "path": "/root/Holder", "property": "nodes:0", "value": 5, "timeout_ms": 3000 }
	)
	if (
		impossible.get("type") != "error"
		or not str(impossible.get("message", "")).contains("declared to hold an object")
	):
		fail(
			"a wait for a number on an object element is refused: %s" % JSON.stringify(impossible)
		)
	var emptied: Dictionary = await node._execute_command(
		"wait_until",
		{ "path": "/root/Holder", "property": "nodes:0", "value": "null", "timeout_ms": 1000 }
	)
	if emptied.get("met") != true or emptied.get("frames") != 0:
		fail("and the text null meets the empty element at once: %s" % JSON.stringify(emptied))
	var recorded: Dictionary = await write("nodes", [{ "_type": "Node", "path": "/root/Plain" }])
	var written: Variant = recorded.get("new_value")
	if (
		recorded.get("type") != "property_set"
		or not written is Array
		or JSON.stringify(written).find('"path":"/root/Plain"') == -1
	):
		fail("a node's record names the node for an element: %s" % JSON.stringify(recorded))
	var identified: Dictionary = await write(
		"nodes", [{ "_type": "Object", "class": "Node3D", "id": 1 }]
	)
	if (
		identified.get("type") != "error"
		or not str(identified.get("message", "")).contains("named by its path")
	):
		fail(
			(
				"a record naming an object by its id is told how objects are named: %s"
				% JSON.stringify(identified)
			)
		)
	var _emptied_again: Dictionary = await write("nodes", ["null"])


func check_maps_typed_by_key() -> void:
	for case: Array in [["counts:68", 6], ["weights:2", "two"], ["tagged:gold", 3]]:
		var read: Dictionary = await node._execute_command(
			"get_property", { "path": "/root/Holder", "property": case[0] }
		)
		if read.get("value") != case[1]:
			fail("%s reads its entry: %s" % [case[0], JSON.stringify(read)])
	var absent: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Holder", "property": "counts:1" }
	)
	if absent.get("type") != "error" or not str(absent.get("message", "")).contains("no key 1"):
		fail("a key a typed map has not got is refused: %s" % JSON.stringify(absent))
	var written: Dictionary = await write("counts:68", 7)
	var counts: Dictionary = holder.get("counts")
	if written.get("type") != "property_set" or counts.get(68) != 7 or counts.size() != 1:
		fail(
			"counts:68 is written under the number: %s, %s" % [JSON.stringify(written), str(counts)]
		)


func check_a_key_holding_a_colon() -> void:
	var read: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Holder", "property": 'stock:"base:water"' }
	)
	if read.get("value") != 1:
		fail('stock:"base:water" reads its entry: %s' % JSON.stringify(read))
	var written: Dictionary = await write('stock:"base:water"', 2)
	var stock: Dictionary = holder.get("stock")
	if written.get("type") != "property_set" or stock.get("base:water") != 2 or stock.size() != 4:
		fail(
			(
				'stock:"base:water" is written under its key: %s, %s'
				% [JSON.stringify(written), str(stock)]
			)
		)
	var met: Dictionary = await node._execute_command(
		"wait_until",
		{ "path": "/root/Holder", "property": 'stock:"base:water"', "value": 2, "timeout_ms": 1000 }
	)
	if met.get("met") != true or GdhRead.as_int(met.get("elapsed_ms"), 1000) >= 1000:
		fail('a wait on stock:"base:water" is met at once: %s' % JSON.stringify(met))
	var split: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Holder", "property": "stock:base:water" }
	)
	var listed: String = (
		'has no key base. It is keyed by "base:water", "base:sand", "say \\"hi\\"", "pick(1)"'
	)
	if split.get("type") != "error" or not str(split.get("message", "")).contains(listed):
		fail("the refusal writes each key as the step reaching it: %s" % JSON.stringify(split))
	for case: Array in [
		['stock:"say \\"hi\\""', 3],
		['stock:"pick(1)"', 4],
		['named_stock:"base:water"', 5],
		['by_id:"4.5"', "four and a half"],
	]:
		var reached: Dictionary = await node._execute_command(
			"get_property", { "path": "/root/Holder", "property": case[0] }
		)
		if reached.get("value") != case[1]:
			fail("%s reads its entry: %s" % [case[0], JSON.stringify(reached)])


func check_a_map_keyed_by_numbers() -> void:
	for case: Array in [["3", "three"], ["4.5", "four and a half"]]:
		var read: Dictionary = await node._execute_command(
			"get_property", { "path": "/root/Holder", "property": "by_id:" + str(case[0]) }
		)
		if read.get("value") != case[1]:
			fail("by_id:%s reads its entry: %s" % [case[0], JSON.stringify(read)])
	var written: Dictionary = await write("by_id:3", "drei")
	var map: Dictionary = holder.get("by_id")
	if written.get("type") != "property_set" or map.get(3) != "drei" or map.size() != 3:
		fail("by_id:3 is written under the number: %s, %s" % [JSON.stringify(written), str(map)])
	var paired: Dictionary = await node._execute_command(
		"get_property", { "path": "/root/Holder", "property": "by_id:(1, 2)" }
	)
	var said: String = str(paired.get("message", ""))
	if (
		paired.get("type") != "error"
		or not said.contains("has a key that reads (1, 2), but it is Vector2i")
	):
		fail("a key a step cannot spell is named by its type: %s" % JSON.stringify(paired))
