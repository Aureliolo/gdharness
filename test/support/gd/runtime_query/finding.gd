extends "screen.gd"


func _check_a_name_written_as_a_word() -> void:
	var partial: Dictionary = await node._execute_command("find_nodes", { "name": "ero" })
	if partial.get("count") != 0 or not str(partial.get("note", "")).contains("2 node names"):
		fail("a name with no wildcard says what a glob would have matched: %s" % str(partial))

	var nowhere: Dictionary = await node._execute_command("find_nodes", { "name": "Dragon" })
	if nowhere.get("count") != 0 or nowhere.has("note"):
		fail("and a name nothing is near stays a plain nothing: %s" % str(nowhere))

	var elsewhere: Dictionary = await node._execute_command(
		"find_nodes", { "name": "ero", "script": "query_hero.gd" }
	)
	if (
		elsewhere.get("count") != 0
		or not str(elsewhere.get("note", "")).contains("1 node name contains")
	):
		fail("the count is of what every other filter already matched: %s" % str(elsewhere))

	var matched: Dictionary = await node._execute_command("find_nodes", { "name": "Hero" })
	if paths_of(matched) != ["/root/Level/Hero"] or matched.has("note"):
		fail("and a whole name that matches is not a near miss: %s" % str(matched))


func check_finding_by_filters() -> void:
	var by_class: Dictionary = await node._execute_command(
		"find_nodes", { "class": "Node2D", "root": "/root/Level" }
	)
	if paths_of(by_class) != ["/root/Level", "/root/Level/Hero", "/root/Level/Heroine"]:
		fail("find by class: %s" % str(by_class))
	var by_subclass: Dictionary = await node._execute_command(
		"find_nodes",
		{ "class": "BaseButton" },
	)
	if paths_of(by_subclass) != ["/root/Panel/Go"]:
		fail("find by a base class should match subclasses: %s" % str(by_subclass))
	var by_script: Dictionary = await node._execute_command(
		"find_nodes", { "script": "query_hero.gd" }
	)
	if paths_of(by_script) != ["/root/Level/Hero"]:
		fail("find by script, with or without res://: %s" % str(by_script))
	var by_name: Dictionary = await node._execute_command("find_nodes", { "name": "hero*" })
	if paths_of(by_name) != ["/root/Level/Hero", "/root/Level/Heroine"]:
		fail("find by name glob, case-insensitive: %s" % str(by_name))
	await _check_a_name_written_as_a_word()
	var by_group: Dictionary = await node._execute_command(
		"find_nodes", { "group": "heroes", "name": "Heroine" }
	)
	if paths_of(by_group) != ["/root/Level/Heroine"]:
		fail("filters combine: %s" % str(by_group))


func check_finding_by_what_is_said() -> void:
	var by_words: Dictionary = await node._execute_command("find_nodes", { "says": "sign THE" })
	if paths_of(by_words) != ["/root/Level/Ticket"]:
		fail("find by what a node says, in part and whatever the case: %s" % str(by_words))
	var unsaid: Dictionary = await node._execute_command("find_nodes", { "says": "send off" })
	if unsaid.get("count") != 0:
		fail("and nothing at all when nothing says it: %s" % str(unsaid))
	var by_glob: Dictionary = await node._execute_command("find_nodes", { "says": "*THE tick*" })
	if paths_of(by_glob) != ["/root/Level/Ticket"]:
		fail("a pattern in says is a glob rather than characters to find: %s" % str(by_glob))
	var whole_thing: Dictionary = await node._execute_command("find_nodes", { "says": "ticket*" })
	if whole_thing.get("count") != 0:
		fail("and a glob is matched against the whole of what is said: %s" % str(whole_thing))
	if not str(whole_thing.get("note", "")).contains('"*ticket*" would find 1 node'):
		fail(
			"a glob that missed words further in says which glob finds them: %s" % str(whole_thing)
		)
	var either: Dictionary = await node._execute_command(
		"find_nodes", { "says": "send off|sign THE" }
	)
	if paths_of(either) != ["/root/Level/Ticket"]:
		fail("says finds what any one of its alternatives finds: %s" % str(either))
	var either_prefix: Dictionary = await node._execute_command(
		"find_nodes", { "says": "dragon|ticket*" }
	)
	if not str(either_prefix.get("note", "")).contains('"dragon|*ticket*" would find 1 node'):
		fail(
			"and a missed glob among alternatives is widened in the note: %s" % str(either_prefix)
		)
	var stray_bar: Dictionary = await node._execute_command("find_nodes", { "says": "dragon|" })
	if stray_bar.get("count") != 0 or stray_bar.has("note"):
		fail(
			"a stray bar names no alternative, and suggests no pattern for one: %s" % str(stray_bar)
		)
	var said_nowhere: Dictionary = await node._execute_command("find_nodes", { "says": "dragon*" })
	if said_nowhere.get("count") != 0 or said_nowhere.has("note"):
		fail("and a glob whose words are nowhere stays a plain nothing: %s" % str(said_nowhere))
	var its_own: Dictionary = await node._execute_command(
		"find_nodes", { "says": "sign the", "name": "Level" }
	)
	if its_own.get("count") != 0:
		fail("what a node says is its own, not what is said under it: %s" % str(its_own))


func check_finding_limits_and_reading(panel: Panel) -> void:
	await check_hidden_nodes_can_be_left_out()
	await check_a_label_past_a_plain_node()
	var limited: Dictionary = await node._execute_command(
		"find_nodes", { "class": "Node", "limit": 2 }
	)
	if limited.get("count") != 2 or limited.get("truncated") != true:
		fail("a limit truncates and says so: %s" % str(limited))
	var nothing: Dictionary = await node._execute_command("find_nodes", {})
	if nothing.get("type") != "error" or not str(nothing.get("message", "")).contains("says"):
		fail("a find with no filter is refused, naming every filter there is: %s" % str(nothing))
	var missing: Dictionary = await node._execute_command(
		"find_nodes", { "class": "Node", "root": "/root/Nowhere" }
	)
	if missing.get("type") != "error":
		fail("a find from a root that is not there is refused: %s" % str(missing))

	await check_reading_the_screen(panel)
