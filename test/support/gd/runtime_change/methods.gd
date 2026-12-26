extends "script_classes.gd"

const MOODS_SCRIPT: String = "res://change_moods.gd"


func check_the_argument_count() -> void:
	var cases: Array = [
		["pair", [], "takes 1 to 2 arguments and was given 0"],
		["pair", [1, 2, 3], "takes 1 to 2 arguments and was given 3"],
		["many", [], "takes at least 1 argument and was given 0"],
		["take", [], "takes 1 argument and was given 0"],
	]
	for case: Array in cases:
		var method: String = case[0]
		var args: Array = case[1]
		var refused: Dictionary = await invoke(method, args)
		if (
			refused.get("type") != "error"
			or not str(refused.get("message", "")).ends_with(str(case[2]))
		):
			fail("%s with %s is refused: %s" % [method, str(args), JSON.stringify(refused)])
	for case: Array in [
		["pair", [1], 3], ["pair", [1, 5], 6], ["many", [1], 1], ["many", [1, 7, 7, 7], 4],
	]:
		var method: String = case[0]
		var args: Array = case[1]
		var ran: Dictionary = await invoke(method, args)
		if ran.get("type") != "method_result" or ran.get("result") != case[2]:
			fail("%s with %s runs: %s" % [method, str(args), JSON.stringify(ran)])
		if ran.has("errors"):
			fail("and reports nothing it did not raise: %s" % JSON.stringify(ran))
	await _check_what_a_method_reported()


func _check_what_a_method_reported() -> void:
	var noisy: Dictionary = await invoke("noisy", [])
	var raised: Array = noisy.get("errors", [])
	if noisy.get("type") != "method_result" or noisy.get("result") != 1:
		fail(
			(
				"a method that reports an error still answers what it returned: %s"
				% JSON.stringify(noisy)
			)
		)
	if raised.size() != 1 or not str(raised[0]).contains("noisy said so"):
		fail(
			(
				"with the error it reported, and no warning among the errors: %s"
				% JSON.stringify(noisy)
			)
		)
	var warned: Array = noisy.get("warnings", [])
	if warned.size() != 1 or str(warned[0]) != "noisy only warned":
		fail("and the warning under warnings: %s" % JSON.stringify(noisy))


func check_an_enum_given_by_name() -> void:
	for given: Array in [["ANGRY", 1], ["sleepy", 5], [5, 5]]:
		var felt: Dictionary = await invoke("feel", [given[0]])
		if felt.get("result") != given[1] or felt.has("outside_declared"):
			fail(
				"an enum argument takes %s: %s" % [JSON.stringify(given[0]), JSON.stringify(felt)]
			)
	var misspelt: Dictionary = await invoke("feel", ["ANGRYY"])
	if (
		str(misspelt.get("message", ""))
		!= (
			"/root/Holder.feel takes the enum Mood as argument 1, and ANGRYY is none of its "
			+ "values: send CALM (0), ANGRY (1), SLEEPY (5) by name or by number. The nearest is "
			+ "ANGRY."
		)
	):
		fail("a name the enum has not is refused naming its values: %s" % JSON.stringify(misspelt))
	var past: Dictionary = await invoke("feel", [7])
	if (
		past.get("result") != 7
		or (
			past.get("outside_declared")
			!= (
				"argument 1, 7, is none of the values Mood declares: CALM (0), ANGRY (1), "
				+ "SLEEPY (5)."
			)
		)
	):
		fail("a number the enum has not runs and is said: %s" % JSON.stringify(past))
	var mode: Dictionary = await invoke("mode_of", ["PROCESS_MODE_DISABLED"])
	if mode.get("result") != Node.PROCESS_MODE_DISABLED:
		fail("an engine enum takes its constant's name: %s" % JSON.stringify(mode))

	var file: FileAccess = FileAccess.open(MOODS_SCRIPT, FileAccess.WRITE)
	var source: PackedStringArray = [
		"extends Node",
		"",
		"enum Mood { CALM, ANGRY }",
		"",
		"",
		"func size_of(s: Inner.Size) -> int:",
		"\treturn s",
		"",
		"",
		"class Inner:",
		"\tenum Size { SMALL, BIG = 9 }",
		"",
	]
	Checked.worked(file.store_string("\n".join(source)), "writing the moods script")
	file.close()
	var moody: Node = Node.new()
	moody.name = "Moody"
	moody.set_script(load(MOODS_SCRIPT))
	root.add_child(moody)
	var sized: Dictionary = await node._execute_command(
		"call_method", { "path": "/root/Moody", "method": "size_of", "args": ["BIG"] }
	)
	if sized.get("result") != 9:
		fail("an inner class's enum takes its name: %s" % JSON.stringify(sized))
	moody.free()


func check_what_a_setter_reported() -> void:
	var below: Dictionary = await write("health", -1)
	if not str(below.get("message", "")).ends_with(
		"both look like. While it was written the game reported: health cannot go below zero"
	):
		fail("a setter keeping its value says what it reported: %s" % JSON.stringify(below))
	var healed: Dictionary = await write("health", 5)
	if healed.get("type") != "property_set" or healed.has("errors") or holder.get("health") != 5:
		fail("while one it takes reports nothing: %s" % JSON.stringify(healed))
	var high: Dictionary = await write("level", 12)
	if high.get("type") != "property_set" or high.get("warnings") != ["level is high"]:
		fail(
			(
				"and a warning from a setter that took the value is beside it: %s"
				% JSON.stringify(high)
			)
		)
