extends "runtime_change/slots.gd"

const HOLDER_SOURCE: String = """extends Node

const Walker = preload("res://change_walker.gd")

var squad: Array[Walker] = []
var by_name: Dictionary[String, Walker] = {}
var parts: Array[Part] = [Part.new()]
var quarrel: Walker = null
var loose: Variant = null
var shifting: Variant = 3
var counted: int = 3
var nodes: Array[Node] = [null]
var by_id: Dictionary = {3: "three", 4.5: "four and a half", Vector2i(1, 2): "a pair"}
var counts: Dictionary[int, int] = {68: 6}
var weights: Dictionary[float, String] = {2.0: "two"}
var tagged: Dictionary[StringName, int] = {&"gold": 3}
var stock: Dictionary[String, int] = {"base:water": 1, "base:sand": 2, 'say "hi"': 3, "pick(1)": 4}
var named_stock: Dictionary = {&"base:water": 5}
var spare: RefCounted = RefCounted.new()
var spot: Vector2 = Vector2.ZERO
var area: Rect2 = Rect2()
var tint: Color = Color.WHITE
var trail: Array[Vector2] = []
var marks: Dictionary[String, Vector2] = {}
var path_points: PackedVector2Array = PackedVector2Array()
var ids: PackedInt32Array = PackedInt32Array()
var whole_counts: Array[int] = [1]
var health: int = 10:
	set(value):
		if value < 0:
			push_error("health cannot go below zero")
			return
		health = value
var level: int = 0:
	set(value):
		if value > 9:
			push_warning("level is high")
		level = value

enum Mood { CALM, ANGRY, SLEEPY = 5 }


func press(point: Vector2, forward: bool) -> bool:
	return forward and point == Vector2(140, 300)


func take(given: Walker) -> String:
	return "took " + str(given.name)


func pair(a: int, b: int = 2) -> int:
	return a + b


func many(first: int, ...rest: Array) -> int:
	return first + rest.size()


func length_of(points: PackedVector2Array) -> float:
	var length: float = 0.0
	for at: int in range(1, points.size()):
		length += points[at - 1].distance_to(points[at])
	return length


func sum_ids(given: PackedInt32Array) -> int:
	var sum: int = 0
	for one: int in given:
		sum += one
	return sum


func add_counts(more: Array[int]) -> int:
	return more.size()


func feel(how: Mood) -> int:
	return how


func mode_of(mode: Node.ProcessMode) -> int:
	return mode


func noisy() -> int:
	push_error("noisy said so")
	push_warning("noisy only warned")
	return 1


func _get_property_list() -> Array[Dictionary]:
	return [{"name": "mood", "type": TYPE_NIL, "usage": PROPERTY_USAGE_DEFAULT | PROPERTY_USAGE_NIL_IS_VARIANT}]


func _get(property: StringName) -> Variant:
	if property == &"mood":
		return 3
	return null


func _set(property: StringName, _value: Variant) -> bool:
	return property == &"mood"


class Part:
	extends RefCounted
"""

var directory: String


func _init() -> void:
	var file: FileAccess = FileAccess.open(WALKER_SCRIPT, FileAccess.WRITE)
	Checked.worked(file.store_string("extends Node3D\n"), "writing the walker script")
	file.close()
	directory = OS.get_temp_dir().path_join("gdharness-change-%d" % OS.get_process_id())
	OS.set_environment("GDHARNESS_RUNTIME_DIR", directory)
	node = Runtime.new()
	root.add_child(node)
	Checked.done(
		process_frame.connect(_run, CONNECT_ONE_SHOT) as Error, "waiting for the next frame"
	)


func _run() -> void:
	_build()
	await check_a_script_class_without_a_name()
	await check_the_argument_count()
	await check_a_slot_that_takes_anything()
	await check_an_element_declared_as_an_object()
	await check_a_map_keyed_by_numbers()
	await check_maps_typed_by_key()
	await check_a_key_holding_a_colon()
	await check_a_value_given_by_its_fields()
	await check_packed_lists_enums_and_setters()
	node._cleanup()
	var _took_directory: Error = DirAccess.remove_absolute(directory)
	var _took_script: Error = DirAccess.remove_absolute(
		ProjectSettings.globalize_path(WALKER_SCRIPT)
	)
	var _took_moods: Error = DirAccess.remove_absolute(ProjectSettings.globalize_path(MOODS_SCRIPT))

	if failures.is_empty():
		print(JSON.stringify({ "ok": true }))
		quit(0)
		return

	printerr("\n".join(failures))
	quit(1)


func _build() -> void:
	var walker_script: Script = load(WALKER_SCRIPT)
	var other: GDScript = GDScript.new()
	other.source_code = "extends Node3D\n"
	Checked.worked(other.reload() == OK, "compiling the other script")
	for named: String in ["Plain", "Walker", "Other"]:
		var made: Node3D = Node3D.new()
		made.name = named
		if named == "Walker":
			made.set_script(walker_script)
		elif named == "Other":
			made.set_script(other)
		root.add_child(made)
	var holding: GDScript = GDScript.new()
	holding.source_code = HOLDER_SOURCE
	Checked.worked(holding.reload() == OK, "compiling the holder")
	holder = Node.new()
	holder.name = "Holder"
	holder.set_script(holding)
	root.add_child(holder)
	var squad: Array = holder.get("squad")
	squad.append(root.get_node("Walker"))
