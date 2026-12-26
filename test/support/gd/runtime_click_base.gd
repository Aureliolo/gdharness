extends SceneTree

const Checked = preload("checked.gd")
const GdhInputCommands = preload("res://addons/gdharness_runtime/runtime_input.gd")
const GdhValues = preload("res://addons/gdharness_runtime/runtime_values.gd")

var failures: Array[String] = []
var pressed: Dictionary = {}
var input: GdhInputCommands = null
var _begun: bool = false


func _process(_delta: float) -> bool:
	if _begun:
		return false
	_begun = true
	_everything.call_deferred()
	return false


func checks(_host: Node) -> Array[Callable]:
	return []


func _everything() -> void:
	var host: Node = Node.new()
	root.add_child(host)
	input = GdhInputCommands.new(host, GdhValues.new())

	for check: Callable in checks(host):
		await check.call()

	host.queue_free()
	if failures.is_empty():
		print(JSON.stringify({ "ok": true }))
		quit(0)
		return
	printerr("\n".join(failures))
	quit(1)


func fail(message: String) -> void:
	failures.append(message)


func _count(named: String) -> void:
	var so_far: int = pressed.get(named, 0)
	pressed[named] = so_far + 1


func presses(named: String) -> int:
	return pressed.get(named, 0)


func button(named: String, at: Vector2, parent: Node, words: String = "") -> Button:
	var made: Button = Button.new()
	made.name = named
	made.text = words
	made.flat = true
	made.clip_text = true
	made.add_theme_font_size_override("font_size", 4)
	made.custom_minimum_size = Vector2(10, 10)
	made.position = at
	made.size = Vector2(10, 10)
	parent.add_child(made)
	Checked.done(
		made.pressed.connect(_count.bind(named)) as Error, "counting presses of %s" % named
	)
	return made


func put(named: String, at: Vector2, parent: Node, words: String = "") -> void:
	var _made: Button = button(named, at, parent, words)


func says(answer: Dictionary, words: String) -> bool:
	return answer.get("type") == "error" and str(answer.get("message", "")).contains(words)
