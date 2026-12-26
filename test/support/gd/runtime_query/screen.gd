extends "base.gd"


func check_reading_the_screen(panel: Panel) -> void:
	var heading: Label = Label.new()
	heading.text = "  Your shop  "
	panel.add_child(heading)
	var quiet: Label = Label.new()
	quiet.text = "Nothing listed"
	quiet.visible = false
	panel.add_child(quiet)
	var blank: Label = Label.new()
	panel.add_child(blank)
	var press: Button = Button.new()
	press.text = "Sign"
	panel.add_child(press)
	var grade: SpinBox = SpinBox.new()
	grade.max_value = 9.0
	grade.value = 4.0
	panel.add_child(grade)
	var choices: OptionButton = OptionButton.new()
	choices.add_item("Everything")
	choices.add_item("A buyer walked away")
	panel.add_child(choices)
	await process_frame

	var said: Dictionary = await node._execute_command("read_text", { "root": "/root/Panel" })
	var lines: Array = said.get("lines", [])
	if lines != ["Your shop", "Sign", "4", "Everything"]:
		fail("the screen should read as what is drawn on it, in order: %s" % str(said))
	if said.get("count") != 4 or said.get("truncated") != false or said.get("omitted") != 0:
		fail("and say how many lines that was, and that none were left behind: %s" % str(said))

	var few: Dictionary = await node._execute_command(
		"read_text", { "root": "/root/Panel", "limit": 2 }
	)
	var first_lines: Array = few.get("lines", [])
	if first_lines != ["Your shop", "Sign"]:
		fail("a limit should be the first lines and no more: %s" % str(few))
	if few.get("count") != 2 or few.get("truncated") != true or few.get("omitted") != 2:
		fail("and should say how much was left: %s" % str(few))

	var exactly: Dictionary = await node._execute_command(
		"read_text", { "root": "/root/Panel", "limit": 4 }
	)
	if (
		exactly.get("count") != 4
		or exactly.get("truncated") != false
		or exactly.get("omitted") != 0
	):
		fail("a limit nothing overran should not read as cut short: %s" % str(exactly))

	var everything: Dictionary = await node._execute_command(
		"read_text", { "root": "/root/Panel", "include_hidden": true }
	)
	var every_line: Array = everything.get("lines", [])
	if not every_line.has("Nothing listed"):
		fail("and hidden text should be there for the asking: %s" % str(everything))

	var nowhere: Dictionary = await node._execute_command("read_text", { "root": "/root/Nowhere" })
	if nowhere.get("type") != "error":
		fail("a read from a root that is not there is refused: %s" % str(nowhere))

	heading.free()
	quiet.free()
	blank.free()
	press.free()
	grade.free()
	choices.free()


func check_a_label_past_a_plain_node() -> void:
	var menu: Control = Control.new()
	menu.name = "Menu"
	menu.visible = false
	root.add_child(menu)
	var group: Node = Node.new()
	group.name = "Popups"
	menu.add_child(group)
	var popped: Label = Label.new()
	popped.name = "Popped"
	popped.text = "a popup over the menu"
	group.add_child(popped)
	var tucked: Label = Label.new()
	tucked.name = "Tucked"
	tucked.text = "under the hidden menu itself"
	menu.add_child(tucked)
	var level: Node3D = Node3D.new()
	level.name = "World"
	level.visible = false
	root.add_child(level)
	var hud: Label = Label.new()
	hud.name = "Hud"
	hud.text = "a hud over the level"
	level.add_child(hud)
	await process_frame

	for from: String in ["/root/Menu", "/root/World"]:
		var read: Dictionary = await node._execute_command("read_text", { "root": from })
		var lines: Array = read.get("lines", [])
		var expected: Array = (
			["a popup over the menu"] if from == "/root/Menu" else ["a hud over the level"]
		)
		if lines != expected:
			fail("the words the engine draws past a hidden %s are read: %s" % [from, str(read)])
	var found: Dictionary = await node._execute_command(
		"find_nodes", { "class": "Label", "root": "/root/Menu", "include_hidden": false }
	)
	if paths_of(found) != ["/root/Menu/Popups/Popped"] or found.get("hidden") != 1:
		fail("and found as shown, with the one under the menu counted hidden: %s" % str(found))

	var layer: CanvasLayer = CanvasLayer.new()
	layer.name = "PauseLayer"
	layer.visible = false
	root.add_child(layer)
	var holder: Node = Node.new()
	layer.add_child(holder)
	var said: Label = Label.new()
	said.text = "paused"
	holder.add_child(said)
	var window: Window = Window.new()
	window.name = "Shut"
	window.visible = false
	root.add_child(window)
	window.add_child(Node3D.new())
	await process_frame
	var layered: Dictionary = await node._execute_command(
		"read_text",
		{ "root": "/root/PauseLayer" },
	)
	if layered.get("lines") != []:
		fail("a hidden layer hides what is drawn on it through a plain Node: %s" % str(layered))
	var shut: Dictionary = await node._execute_command(
		"find_nodes", { "class": "Node3D", "root": "/root/Shut", "include_hidden": false }
	)
	if shut.get("count") != 0 or shut.get("hidden") != 1:
		fail("a 3D node in a hidden window is hidden: %s" % str(shut))
	menu.queue_free()
	level.queue_free()
	layer.queue_free()
	window.queue_free()


func check_hidden_nodes_can_be_left_out() -> void:
	var shelf: Control = Control.new()
	shelf.name = "Shelf"
	root.add_child(shelf)

	var shown_row: Label = Label.new()
	shown_row.name = "ShownRow"
	shown_row.text = "checked twice"
	shelf.add_child(shown_row)

	var hidden_row: Label = Label.new()
	hidden_row.name = "HiddenRow"
	hidden_row.text = "never checked"
	hidden_row.visible = false
	shelf.add_child(hidden_row)

	var closed: Control = Control.new()
	closed.name = "ClosedDrawer"
	closed.visible = false
	shelf.add_child(closed)

	var inside: Label = Label.new()
	inside.name = "InsideRow"
	inside.text = "set aside"
	closed.add_child(inside)

	var everything: Dictionary = await node._execute_command(
		"find_nodes", { "class": "Label", "root": "/root/Shelf" }
	)
	if (
		paths_of(everything)
		!= ["/root/Shelf/ShownRow", "/root/Shelf/HiddenRow", "/root/Shelf/ClosedDrawer/InsideRow"]
	):
		fail("a find answers with hidden nodes unless asked otherwise: %s" % str(everything))
	if everything.has("hidden"):
		fail("and counts nothing out when it left nothing out: %s" % str(everything))

	var on_screen: Dictionary = await node._execute_command(
		"find_nodes", { "class": "Label", "root": "/root/Shelf", "include_hidden": false }
	)
	if paths_of(on_screen) != ["/root/Shelf/ShownRow"]:
		fail("include_hidden false answers with what is on screen: %s" % str(on_screen))
	if on_screen.get("hidden") != 2:
		fail(
			"a node under a hidden parent is hidden too, and both are counted: %s" % str(on_screen)
		)
	if not str(on_screen.get("note", "")).contains("hidden and left out"):
		fail(
			"and the answer says so, so none does not read as an empty screen: %s" % str(on_screen)
		)

	var with_text: Dictionary = await node._execute_command(
		"find_nodes",
		{ "class": "Label", "root": "/root/Shelf", "include_hidden": false, "property": "text" }
	)
	var rows: Array = with_text.get("nodes", [])
	var values: Array[String] = []
	for row: Dictionary in rows:
		values.append(str(row.get("value", "")))
	if values != ["checked twice"]:
		fail("the property is still read off what is left: %s" % str(with_text))

	await _check_a_tree_reads_the_properties_named(shelf)

	shelf.queue_free()
	await node.get_tree().process_frame


func _check_a_tree_reads_the_properties_named(shelf: Control) -> void:
	var named: Dictionary = await node._execute_command(
		"get_tree", { "root": "/root/Shelf", "depth": 2, "properties": ["text", "visible"] }
	)
	var top: Dictionary = named.get("root", {})
	var top_properties: Dictionary = top.get("properties", {})
	if top_properties.keys() != ["visible"] or top_properties.get("visible") != true:
		fail("a control with no text carries only the property it has: %s" % str(top))
	var texts: Dictionary = {}
	for child: Dictionary in top.get("children", []):
		var child_properties: Dictionary = child.get("properties", {})
		if child_properties.has("text"):
			texts[str(child.get("name", ""))] = child_properties.get("text")
	if texts != { "ShownRow": "checked twice", "HiddenRow": "never checked" }:
		fail("each label carries its text and the drawer none: %s" % str(named))
	var whole: Dictionary = await node._execute_command(
		"get_tree", { "root": "/root/Shelf", "depth": 1 }
	)
	var whole_top: Dictionary = whole.get("root", {})
	if whole_top.has("properties"):
		fail("a tree asked for no properties carries none: %s" % str(whole))
	var alone: Dictionary = await node._execute_command(
		"get_tree", { "root": "/root/Shelf", "depth": 0 }
	)
	var alone_top: Dictionary = alone.get("root", {})
	if (alone_top.has("children")
			or alone_top.get("children_not_shown") != shelf.get_child_count(true)):
		fail("the node alone counts the children it leaves out: %s" % str(alone))
	for child: Dictionary in whole_top.get("children", []):
		var held: Node = shelf.get_node(NodePath(str(child.get("name", ""))))
		var below: int = held.get_child_count(true)
		if child.has("children") or child.get("children_not_shown", 0) != below:
			fail("the last level counts what is under each node: %s" % str(child))
		if below == 0 and child.has("children_not_shown"):
			fail("a node with nothing under it says nothing: %s" % str(child))
	var refused: Dictionary = await node._execute_command(
		"get_tree", { "root": "/root/Shelf", "properties": "text" }
	)
	if refused.get("type") != "error" or not str(refused.get("message", "")).contains("list"):
		fail("a properties that is not a list is refused: %s" % str(refused))
	if shelf.get_child_count() != 3:
		fail("the reads changed nothing: %d children" % shelf.get_child_count())
