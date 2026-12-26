extends "methods.gd"


func check_a_value_given_by_its_fields() -> void:
	for point: Variant in [{ "x": 140, "y": 300 }, { "_type": "Vector2", "x": 140, "y": 300 }]:
		var pressed: Dictionary = await invoke("press", [point, true])
		if pressed.get("type") != "method_result" or pressed.get("result") != true:
			fail(
				"press takes %s as a Vector2: %s" % [JSON.stringify(point), JSON.stringify(pressed)]
			)
	var moved: Dictionary = await write("spot", { "x": 1.5, "y": -2 })
	if moved.get("type") != "property_set" or holder.get("spot") != Vector2(1.5, -2):
		fail(
			(
				"a write takes a Vector2 as its fields: %s, holding %s"
				% [JSON.stringify(moved), holder.get("spot")]
			)
		)
	var framed: Dictionary = await write(
		"area", { "position": { "x": 1, "y": 2 }, "size": { "x": 3, "y": 4 } }
	)
	if framed.get("type") != "property_set" or holder.get("area") != Rect2(1, 2, 3, 4):
		fail(
			(
				"and a Rect2 with its vectors as fields: %s, holding %s"
				% [JSON.stringify(framed), holder.get("area")]
			)
		)
	await _check_a_value_refused_by_its_fields()
	await _check_a_colour_by_its_code_or_fields()
	await _check_an_element_given_by_its_fields()


func _check_a_value_refused_by_its_fields() -> void:
	var short: Dictionary = await invoke("press", [{ "x": 140 }, true])
	var said: String = str(short.get("message", ""))
	if (
		short.get("type") != "error"
		or not said.ends_with('A Vector2 is sent as {"x": ..., "y": ...}.')
	):
		fail("one missing a field is refused naming the shape: %s" % JSON.stringify(short))
	var shape: String = 'A Vector2 is sent as {"x": ..., "y": ...}.'
	var deep: Dictionary = await write("spot", { "x": 7, "y": 8, "z": 9 })
	var deep_said: String = str(deep.get("message", ""))
	if not deep_said.ends_with(
		'A Vector2 has no field called "z", so the value is not read as one. ' + shape
	):
		fail(
			"one carrying a field a Vector2 has not is refused naming it: %s" % JSON.stringify(deep)
		)
	var deeper: Dictionary = await write("spot", { "x": 7, "y": 8, "z": 9, "w": 1 })
	if not str(deeper.get("message", "")).contains(
		'A Vector2 has no fields called "z" or "w", so the value'
	):
		fail("and two of them both: %s" % JSON.stringify(deeper))
	if holder.get("spot") != Vector2(1.5, -2):
		fail("and the slot keeps what it held: %s" % holder.get("spot"))
	var named: Dictionary = await write("spot", { "type": "Vector2", "x": 7, "y": 8 })
	var named_said: String = str(named.get("message", ""))
	if not (
		named_said
		.contains(
			(
				'A Vector2 has no field called "type", so the value is not read as one: a value '
				+ 'names its type under "_type". '
			)
		)
	):
		fail("a type named under type is refused saying where it goes: %s" % JSON.stringify(named))
	var tagged: Dictionary = await invoke(
		"press", [{ "_type": "Vector2", "x": 1, "y": 2, "w": 3 }, true]
	)
	if not str(tagged.get("message", "")).contains(
		'A Vector2 has no field called "w", so the value is not'
	):
		fail("and an argument tagged as one: %s" % JSON.stringify(tagged))
	var unshaped: Dictionary = await write("spot", "east")
	if not str(unshaped.get("message", "")).ends_with('A Vector2 is sent as {"x": ..., "y": ...}.'):
		fail("and so is a write of a word: %s" % JSON.stringify(unshaped))
	var counted: Dictionary = await write("counted", "many")
	if str(counted.get("message", "")).contains("is sent as"):
		fail("a number names no shape: %s" % JSON.stringify(counted))


func _check_a_colour_by_its_code_or_fields() -> void:
	var coded: Dictionary = await write("tint", "#00ff0080")
	if coded.get("type") != "property_set" or holder.get("tint") != Color.html("#00ff0080"):
		fail(
			(
				"a colour takes its html code: %s, holding %s"
				% [JSON.stringify(coded), holder.get("tint")]
			)
		)
	var alpha: Dictionary = await write("tint", { "r": 1, "g": 0, "b": 0, "alpha": 0.5 })
	var colour_shape: String = (
		'A Color is sent as {"r": ..., "g": ..., "b": ..., "a": ...} or as its html code'
	)
	if not str(alpha.get("message", "")).contains(
		'A Color has no field called "alpha", so the value is not read as one. ' + colour_shape
	):
		fail(
			(
				"one naming its alpha otherwise is refused with the key it goes under: %s"
				% JSON.stringify(alpha)
			)
		)
	var uncoded: Dictionary = await write("tint", "#00ff0")
	if uncoded.get("type") != "error" or holder.get("tint") != Color.html("#00ff0080"):
		fail("and a word that is no html code is refused: %s" % JSON.stringify(uncoded))


func _check_an_element_given_by_its_fields() -> void:
	var shape: String = 'A Vector2 is sent as {"x": ..., "y": ...}.'
	var unread: String = (
		'which cannot become Vector2. A Vector2 has no field called "z", so the value'
	)
	var listed: Dictionary = await write("trail", [{ "x": 1, "y": 2 }, { "x": 3, "y": 4, "z": 5 }])
	var listed_said: String = str(listed.get("message", ""))
	if not listed_said.contains("element 1 is ") or not listed_said.contains(unread):
		fail("an element of a typed list carrying a field it has not is told it: %s" % listed_said)
	if not listed_said.ends_with(shape):
		fail("and ends on the shape, with one full stop: %s" % listed_said)
	var keyed: Dictionary = await write("marks", { "a": { "x": 3, "y": 4, "z": 5 } })
	var keyed_said: String = str(keyed.get("message", ""))
	if not keyed_said.contains("the value under a is ") or not keyed_said.contains(unread):
		fail("and so is a value of a typed map: %s" % JSON.stringify(keyed))
	var traced: Dictionary = await write("trail", [{ "x": 1, "y": 2 }])
	if traced.get("type") != "property_set" or holder.get("trail") != [Vector2(1, 2)]:
		fail(
			(
				"while a list of points is taken: %s, holding %s"
				% [JSON.stringify(traced), holder.get("trail")]
			)
		)


func check_packed_lists_enums_and_setters() -> void:
	var walked: Dictionary = await invoke("length_of", [[{ "x": 0, "y": 0 }, { "x": 3, "y": 4 }]])
	if walked.get("result") != 5.0:
		fail("a packed list of points takes each as its fields: %s" % JSON.stringify(walked))
	var stray: Dictionary = await invoke("length_of", [[{ "x": 0, "y": 0 }, "east"]])
	if (
		str(stray.get("message", ""))
		!= (
			'/root/Holder.length_of takes PackedVector2Array as argument 1: element 1 is "east", '
			+ 'which cannot become Vector2. A Vector2 is sent as {"x": ..., "y": ...}.'
		)
	):
		fail("and names the element that is no point: %s" % JSON.stringify(stray))
	var summed: Dictionary = await invoke("sum_ids", [[1, 2]])
	if summed.get("result") != 3:
		fail("a packed list of whole numbers is summed: %s" % JSON.stringify(summed))
	var cut: Dictionary = await invoke("sum_ids", [[1, 2.5]])
	if not str(cut.get("message", "")).ends_with(
		"element 1 is 2.5, which an int cannot hold without changing it."
	):
		fail("and a fraction in one is refused, not cut: %s" % JSON.stringify(cut))
	var counted: Dictionary = await invoke("add_counts", [[4.5]])
	if (
		str(counted.get("message", ""))
		!= (
			"/root/Holder.add_counts takes a typed list as argument 1: element 0 is 4.5, which an "
			+ "int cannot hold without changing it."
		)
	):
		fail("a fraction in a typed list of ints is refused: %s" % JSON.stringify(counted))
	var whole: Dictionary = await invoke("add_counts", [[4, 5]])
	if whole.get("result") != 2:
		fail("while whole numbers are taken: %s" % JSON.stringify(whole))
	var written_cut: Dictionary = await write("whole_counts", [2.5])
	if not str(written_cut.get("message", "")).ends_with(
		"element 0 is 2.5, which an int cannot hold without changing it."
	):
		fail("and so is one written into a typed list: %s" % JSON.stringify(written_cut))
	var drawn: Dictionary = await write("path_points", [{ "x": 1, "y": 2 }])
	if (
		drawn.get("type") != "property_set"
		or holder.get("path_points") != PackedVector2Array([Vector2(1, 2)])
	):
		fail("a packed list written takes points as their fields: %s" % JSON.stringify(drawn))
	var worded: Dictionary = await write("ids", [1, "x"])
	if (
		str(worded.get("message", ""))
		!= ('/root/Holder.ids holds PackedInt32Array: element 1 is "x", which cannot become int.')
	):
		fail("and refuses a word among whole numbers: %s" % JSON.stringify(worded))
	if holder.get("ids") != PackedInt32Array():
		fail("leaving the list as it was: %s" % str(holder.get("ids")))
	var huge: Dictionary = await invoke("add_counts", [[9_007_199_254_740_993.0]])
	var huge_said: String = str(huge.get("message", ""))
	if (
		not huge_said.contains("element 0 is too large to be sure of: ")
		or not huge_said.contains(
			" is 2^53 or more, where a JSON number holds a whole number only to the nearest"
		)
	):
		fail("a whole number past 2^53 in a typed list is refused: %s" % JSON.stringify(huge))
	await check_an_enum_given_by_name()
	await check_what_a_setter_reported()
