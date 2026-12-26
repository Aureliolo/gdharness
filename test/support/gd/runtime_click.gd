extends "runtime_click_base.gd"


func checks(_host: Node) -> Array[Callable]:
	return [
		_check_a_button_that_presses_nothing,
		_check_scrolling_to_a_control,
		_check_a_control_in_a_subviewport,
		_check_a_control_past_the_engine_viewport,
		_check_the_world_behind_the_interface,
	]


func _check_a_button_that_presses_nothing() -> void:
	var off: Button = button("Off", Vector2(2, 2), root, "Go")
	off.disabled = true
	var on: Button = button("On", Vector2(34, 2), root, "Go")
	await process_frame

	var refused: Dictionary = await input.click({ "path": "/root/Off" })
	if not says(refused, "is disabled") or presses("Off") != 0:
		fail("a disabled button is refused: %s" % JSON.stringify(refused))
	var by_words: Dictionary = await input.click({ "says": "Go" })
	if by_words.get("path") != "/root/On" or presses("On") != 1:
		fail(
			(
				"words on a disabled and an enabled button mean the enabled one: %s"
				% JSON.stringify(by_words)
			)
		)

	paused = true
	var held: Dictionary = await input.click({ "path": "/root/On" })
	paused = false
	if not says(held, "the game is paused") or presses("On") != 1:
		fail(
			(
				"a button that does not run while the game is paused is refused: %s"
				% JSON.stringify(held)
			)
		)
	var again: Dictionary = await input.click({ "path": "/root/On" })
	if again.get("landed") != true or presses("On") != 2:
		fail("and pressed once the game runs: %s" % JSON.stringify(again))
	on.process_mode = Node.PROCESS_MODE_DISABLED
	var stopped: Dictionary = await input.click({ "path": "/root/On" })
	on.process_mode = Node.PROCESS_MODE_INHERIT
	if (
		not says(stopped, "/root/On does not process (its process_mode is DISABLED)")
		or presses("On") != 2
	):
		fail("a button whose processing is off is refused as that: %s" % JSON.stringify(stopped))
	off.queue_free()
	on.queue_free()
	await process_frame


func _scroller(named: String, at: Vector2, size: Vector2, parent: Node) -> VBoxContainer:
	var scroll: ScrollContainer = ScrollContainer.new()
	scroll.name = named
	scroll.position = at
	scroll.size = size
	parent.add_child(scroll)
	var column: VBoxContainer = VBoxContainer.new()
	column.name = "Column"
	scroll.add_child(column)
	var spacer: Control = Control.new()
	spacer.custom_minimum_size = Vector2(10, 100)
	column.add_child(spacer)
	return column


func _check_scrolling_to_a_control() -> void:
	var column: VBoxContainer = _scroller("Scroll", Vector2(0, 0), Vector2(30, 30), root)
	put("Below", Vector2.ZERO, column)
	await process_frame
	var below: Dictionary = await input.click({ "path": "/root/Scroll/Column/Below" })
	if (
		below.get("scrolled_into_view") != true
		or below.get("landed") != true
		or presses("Below") != 1
	):
		fail("a control below the fold is scrolled to and pressed: %s" % JSON.stringify(below))
	var shown: Dictionary = await input.click({ "path": "/root/Scroll/Column/Below" })
	if shown.get("scrolled_into_view") != false or presses("Below") != 2:
		fail("and a second click scrolls nothing and says so: %s" % JSON.stringify(shown))
	root.get_node("Scroll").queue_free()

	var cut: VBoxContainer = _scroller("Cut", Vector2(40, 40), Vector2(40, 40), root)
	(cut.get_child(0) as Control).custom_minimum_size = Vector2(10, 25)
	put("Past", Vector2.ZERO, cut)
	await process_frame
	var past: Dictionary = await input.click({ "path": "/root/Cut/Column/Past" })
	if not says(past, "has no window") or says(past, "was scrolled"):
		fail(
			(
				"a control past the viewport is refused for the window, not the scroll: %s"
				% JSON.stringify(past)
			)
		)
	root.get_node("Cut").queue_free()

	var outer: VBoxContainer = _scroller("Outer", Vector2(0, 0), Vector2(40, 40), root)
	var inner: VBoxContainer = _scroller("Inner", Vector2.ZERO, Vector2(30, 30), outer)
	(inner.get_parent() as Control).custom_minimum_size = Vector2(30, 30)
	put("Deep", Vector2.ZERO, inner)
	var after: Control = Control.new()
	after.custom_minimum_size = Vector2(10, 300)
	outer.add_child(after)
	await process_frame
	var deep: Dictionary = await input.click({ "path": "/root/Outer/Column/Inner/Column/Deep" })
	if deep.get("landed") != true or presses("Deep") != 1:
		fail(
			(
				"a control in a list inside a list is scrolled to through both: %s"
				% JSON.stringify(deep)
			)
		)
	root.get_node("Outer").queue_free()

	var going: VBoxContainer = _scroller("Going", Vector2(0, 0), Vector2(30, 30), root)
	var doomed: Button = button("Doomed", Vector2.ZERO, going)
	var scroll_bar: VScrollBar = (going.get_parent() as ScrollContainer).get_v_scroll_bar()
	var held: Dictionary = { "node": doomed }
	var free_it: Callable = func(_value: float) -> void:
		if is_instance_valid(held["node"]):
			var node: Node = held["node"]
			node.queue_free()
	Checked.done(
		scroll_bar.value_changed.connect(free_it) as Error, "freeing the button as it scrolls"
	)
	await process_frame
	var vanished: Dictionary = await input.click({ "path": "/root/Going/Column/Doomed" })
	if not says(vanished, "was freed while it was being scrolled into view"):
		fail(
			(
				"a control freed while it is scrolled to is refused, not left unanswered: %s"
				% JSON.stringify(vanished)
			)
		)
	root.get_node("Going").queue_free()
	await process_frame


func _check_a_control_in_a_subviewport() -> void:
	var shown: SubViewportContainer = SubViewportContainer.new()
	shown.name = "Shown"
	shown.size = Vector2(60, 60)
	root.add_child(shown)
	var inner: SubViewport = SubViewport.new()
	inner.name = "Inner"
	inner.size = Vector2i(60, 60)
	shown.add_child(inner)
	var aside: Button = button("Aside", Vector2(70, 5), inner)
	await process_frame
	var refused: Dictionary = await input.click({ "path": str(aside.get_path()) })
	if (
		not says(refused, "outside the viewport of %s" % inner.get_path())
		or says(refused, "window")
	):
		fail(
			"a control outside its SubViewport is refused naming it: %s" % JSON.stringify(refused)
		)
	var inside: Button = button("Within", Vector2(5, 5), inner)
	await process_frame
	var taken: Dictionary = await input.click({ "path": str(inside.get_path()) })
	if taken.get("landed") != true or presses("Within") != 1:
		fail("and one inside it is pressed: %s" % JSON.stringify(taken))
	shown.queue_free()
	await process_frame


func _check_a_control_past_the_engine_viewport() -> void:
	var overhang: Button = button("Overhang", Vector2(80, 5), root)
	var corner: Button = button("Corner", Vector2(5, 5), root)
	await process_frame
	var refused: Dictionary = await input.click({ "path": "/root/Overhang" })
	if (
		not says(refused, "a game with no window has a 64 by 64 viewport")
		or not says(refused, "run it with a window to reach this control")
		or presses("Overhang") != 0
	):
		fail(
			(
				"a control past the engine's 64 by 64 is refused naming the window: %s"
				% JSON.stringify(refused)
			)
		)
	var taken: Dictionary = await input.click({ "path": "/root/Corner" })
	if taken.get("landed") != true or presses("Corner") != 1:
		fail("and one inside it is pressed: %s" % JSON.stringify(taken))
	overhang.queue_free()
	corner.queue_free()
	await process_frame


func _room(parent: Node) -> MeshInstance3D:
	var world: Node3D = Node3D.new()
	world.name = "World"
	parent.add_child(world)
	var camera: Camera3D = Camera3D.new()
	camera.position = Vector3(0, 0, 5)
	world.add_child(camera)
	camera.make_current()
	var target: MeshInstance3D = MeshInstance3D.new()
	target.name = "Target"
	target.mesh = BoxMesh.new()
	world.add_child(target)
	return target


func _check_the_world_behind_the_interface() -> void:
	var target: MeshInstance3D = _room(root)
	var hud: Control = Control.new()
	hud.name = "Hud"
	hud.size = Vector2(64, 64)
	hud.mouse_filter = Control.MOUSE_FILTER_PASS
	root.add_child(hud)
	var game: Unhandled = Unhandled.new()
	root.add_child(game)
	await process_frame
	var passed: Dictionary = await input.click({ "path": str(target.get_path()) })
	if passed.get("landed") != true or game.presses != 1:
		fail("a click past a HUD letting the pointer pass lands: %s" % JSON.stringify(passed))
	hud.mouse_filter = Control.MOUSE_FILTER_STOP
	var stopped: Dictionary = await input.click({ "path": str(target.get_path()) })
	if stopped.get("landed") != false or game.presses != 1:
		fail("and one under a HUD stopping it does not: %s" % JSON.stringify(stopped))
	hud.queue_free()
	root.get_node("World").queue_free()

	var small: SubViewportContainer = SubViewportContainer.new()
	small.name = "Small"
	small.size = Vector2(60, 60)
	small.mouse_filter = Control.MOUSE_FILTER_IGNORE
	root.add_child(small)
	var view: SubViewport = SubViewport.new()
	view.size = Vector2i(60, 60)
	small.add_child(view)
	var hidden_target: MeshInstance3D = _room(view)
	await process_frame
	var missed: Dictionary = await input.click({ "path": str(hidden_target.get_path()) })
	if missed.get("landed") != false:
		fail(
			(
				"a click the container showing the room does not take does not land: %s"
				% JSON.stringify(missed)
			)
		)
	small.mouse_filter = Control.MOUSE_FILTER_STOP
	await process_frame
	var reached: Dictionary = await input.click({ "path": str(hidden_target.get_path()) })
	if reached.get("landed") != true:
		fail("and one inside it does: %s" % JSON.stringify(reached))
	small.position = Vector2(40, 40)
	await process_frame
	var off: Dictionary = await input.click({ "path": str(hidden_target.get_path()) })
	if not says(off, "on the screen, outside the viewport"):
		fail("a room drawn past the screen is refused: %s" % JSON.stringify(off))
	small.queue_free()
	game.queue_free()
	await process_frame


class Unhandled:
	extends Node

	var presses: int = 0

	func _unhandled_input(event: InputEvent) -> void:
		var button: InputEventMouseButton = event as InputEventMouseButton
		if button != null and button.pressed:
			presses += 1
