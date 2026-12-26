extends "runtime_query/property_paths.gd"

const Checked = preload("checked.gd")
const HERO_SCRIPT: String = "res://query_hero.gd"
const HERO_SOURCE: String = """extends Node2D


class Deeper:
	extends Resource
	var depth: int = 7

	func deepen(by: int) -> int:
		depth += by
		return depth


class Kept:
	extends Resource
	var inner: Resource = Deeper.new()


class Person:
	extends RefCounted
	var called: String = ""

	func _init(name_given: String = "") -> void:
		called = name_given

	func _to_string() -> String:
		return "Person(%s)" % called

	func loudly() -> String:
		return called.to_upper()


var held: Kept = Kept.new()
var roster: Array = [Person.new("Ada"), Person.new("Bram")]
var tray: Dictionary = {"post": 3, "wages": 12}
var burden: int = 0:
	set(value):
		OS.delay_usec(15000)
		burden = value


func linger(usec: int) -> int:
	OS.delay_usec(usec)
	return usec


func keeper() -> Kept:
	return held


func first(index: int) -> Person:
	return roster[index]


func anyone(index: int = 0) -> Person:
	return roster[index]
"""

var directory: String


func _init() -> void:
	var file: FileAccess = FileAccess.open(HERO_SCRIPT, FileAccess.WRITE)
	Checked.worked(file.store_string(HERO_SOURCE), "writing the hero script")
	file.close()

	directory = OS.get_temp_dir().path_join("gdharness-query-%d" % OS.get_process_id())
	OS.set_environment("GDHARNESS_RUNTIME_DIR", directory)
	node = Runtime.new()
	root.add_child(node)
	Checked.done(
		process_frame.connect(_run, CONNECT_ONE_SHOT) as Error, "waiting for the next frame"
	)


func _run() -> void:
	await _check()
	node._cleanup()
	var _took_directory: Error = DirAccess.remove_absolute(directory)
	var _took_script: Error = DirAccess.remove_absolute(ProjectSettings.globalize_path(HERO_SCRIPT))

	if failures.is_empty():
		print(JSON.stringify({ "ok": true }))
		quit(0)
		return

	printerr("\n".join(failures))
	quit(1)


func _check() -> void:
	var level: Node2D = Node2D.new()
	level.name = "Level"
	root.add_child(level)

	var hero: Node2D = Node2D.new()
	hero.name = "Hero"
	hero.set_script(load(HERO_SCRIPT))
	hero.add_to_group("heroes")
	hero.position = Vector2(40, 60)
	level.add_child(hero)

	var heroine: Node2D = Node2D.new()
	heroine.name = "Heroine"
	heroine.add_to_group("heroes")
	level.add_child(heroine)

	var panel: Panel = Panel.new()
	panel.name = "Panel"
	panel.position = Vector2(10, 20)
	panel.size = Vector2(200, 100)
	root.add_child(panel)

	var button: Button = Button.new()
	button.name = "Go"
	button.position = Vector2(30, 40)
	button.size = Vector2(80, 30)
	panel.add_child(button)

	var ticket: Label = Label.new()
	ticket.name = "Ticket"
	ticket.text = "Sign the ticket"
	level.add_child(ticket)

	await check_finding_by_filters()
	await check_finding_by_what_is_said()
	await check_finding_limits_and_reading(panel)
	await _check_places_and_serialising(hero, button)
	panel.free()
	level.free()


func _check_places_and_serialising(hero: Node2D, button: Button) -> void:
	var rect: Dictionary = await node._execute_command("get_rect", { "path": "/root/Panel/Go" })
	var canvas: Dictionary = rect.get("canvas", {})
	var canvas_position: Dictionary = canvas.get("position", {})
	if (
		rect.get("type") != "rect"
		or canvas_position.get("x") != 40.0
		or canvas_position.get("y") != 60.0
	):
		fail("a Control's rect is its global rect: %s" % str(rect))
	var point: Dictionary = await node._execute_command("get_rect", { "path": "/root/Level/Hero" })
	var hero_canvas: Dictionary = point.get("canvas", {})
	if point.get("type") != "point" or hero_canvas.get("x") != 40.0 or hero_canvas.get("y") != 60.0:
		fail("a Node2D's place is its global position: %s" % str(point))
	var placeless: Dictionary = await node._execute_command("get_rect", { "path": "/root" })
	if placeless.get("type") != "error":
		fail("a node with no place on screen is refused: %s" % str(placeless))

	await check_reading_through_a_path()
	await check_calling_through_a_path()
	await check_the_time_work_takes()
	await check_writing_what_a_property_holds()
	await check_emptying_an_object_slot()
	await check_calling_a_step_along_the_path(hero, button)
	await check_a_node_path_that_reaches_past_a_node()

	var serialised: Variant = node.values.call(&"serialize", hero)
	if serialised != { "_type": "Node", "class": "Node2D", "path": "/root/Level/Hero" }:
		fail("a node in the tree serialises with its path: %s" % str(serialised))
	var loose: Node = Node.new()
	var loose_fields: Dictionary = node.values.call(&"serialize", loose)
	if loose_fields.get("_type") != "Object" or loose_fields.get("class") != "Node":
		fail("a node outside the tree serialises as a plain object: %s" % str(loose_fields))
	if loose_fields.has("path"):
		fail(
			(
				"a node outside the tree has no path to give, and must not invent one: %s"
				% str(loose_fields)
			)
		)
	if not loose_fields.has("id"):
		fail("a plain object carries an id, so two of them read as two: %s" % str(loose_fields))
	loose.free()
