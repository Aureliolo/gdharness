extends "base.gd"

const WALKER_SCRIPT: String = "res://change_walker.gd"


func check_a_script_class_without_a_name() -> void:
	var walker: Node = root.get_node("Walker")
	await _check_a_nameless_class_list(walker)
	await _check_an_inner_class_list()
	await _check_a_nameless_class_slot_and_parameter(walker)


func _check_a_nameless_class_list(walker: Node) -> void:
	for stranger: String in ["/root/Plain", "/root/Other"]:
		var refused: Dictionary = await write("squad", [stranger])
		var said: String = str(refused.get("message", ""))
		if (
			refused.get("type") != "error"
			or not said.contains("not an instance of %s" % WALKER_SCRIPT)
		):
			fail(
				(
					"a list of Walker refuses %s by its script: %s"
					% [stranger, JSON.stringify(refused)]
				)
			)
		if holder.get("squad") != [walker]:
			fail("and the game's list is as it was: %s" % str(holder.get("squad")))
	var lax: Callable = func(_given: Variant, _declared: String, _script: Script) -> Dictionary:
		return { "object": root.get_node("Plain") }
	var built: Dictionary = node.values.call(
		&"typed_like", ["/root/Plain"], holder.get("squad"), lax
	)
	if not str(built.get("message", "")).contains("would not take its elements"):
		fail("a typed list the engine builds shorter is refused: %s" % str(built))
	var built_map: Dictionary = node.values.call(
		&"typed_like", { "a": "/root/Plain" }, holder.get("by_name"), lax
	)
	if not str(built_map.get("message", "")).contains("would not take its entries"):
		fail("and so is a typed map: %s" % str(built_map))
	var taken: Dictionary = await write("squad", ["/root/Walker", "null"])
	if taken.get("type") != "property_set" or holder.get("squad") != [walker, null]:
		fail("a list of Walker takes a Walker: %s" % JSON.stringify(taken))

	var mapped: Dictionary = await write("by_name", { "a": "/root/Plain" })
	if (
		mapped.get("type") != "error"
		or not str(mapped.get("message", "")).contains("not an instance of")
	):
		fail("a map of Walker refuses a Node3D by its script: %s" % JSON.stringify(mapped))
	var mapped_right: Dictionary = await write("by_name", { "a": "/root/Walker" })
	var by_name: Dictionary = holder.get("by_name")
	if mapped_right.get("type") != "property_set" or by_name.get("a") != walker:
		fail("and takes a Walker: %s" % JSON.stringify(mapped_right))


func _check_an_inner_class_list() -> void:
	var parts: Array = holder.get("parts")
	var part: Object = parts[0]
	var inner: Dictionary = await write("parts", ["/root/Holder:spare"])
	if (
		inner.get("type") != "error"
		or not str(inner.get("message", "")).contains("not an instance of an inner class")
	):
		fail("a list of an inner class refuses another RefCounted: %s" % JSON.stringify(inner))
	if holder.get("parts") != [part]:
		fail("and keeps the part it held: %s" % str(holder.get("parts")))


func _check_a_nameless_class_slot_and_parameter(walker: Node) -> void:
	var slot: Dictionary = await write("quarrel", "/root/Plain")
	var slot_said: String = str(slot.get("message", ""))
	if slot.get("type") != "error" or not slot_said.contains("script class with no class_name"):
		fail(
			(
				"a Walker slot given a plain Node3D says why it may be refused: %s"
				% JSON.stringify(slot)
			)
		)
	var slot_right: Dictionary = await write("quarrel", "/root/Walker")
	if slot_right.get("type") != "property_set" or holder.get("quarrel") != walker:
		fail("and takes a Walker: %s" % JSON.stringify(slot_right))
	var call_wrong: Dictionary = await invoke("take", ["/root/Plain"])
	var call_said: String = str(call_wrong.get("message", ""))
	if (
		call_wrong.get("type") != "error"
		or not call_said.contains("did not run: the engine refused the call")
	):
		fail(
			(
				"a call the engine refuses is not answered as one that returned null: %s"
				% JSON.stringify(call_wrong)
			)
		)
	if not call_said.contains("script class with no class_name"):
		fail("and says the parameter may be a script class: %s" % call_said)
	if call_said.contains(".."):
		fail("in one sentence ending once: %s" % call_said)
	var call_right: Dictionary = await invoke("take", ["/root/Walker"])
	if call_right.get("type") != "method_result" or call_right.get("result") != "took Walker":
		fail("the same call with a Walker runs: %s" % JSON.stringify(call_right))
